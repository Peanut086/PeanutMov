/**
 * F03：字幕工作台的"身份 / 取数 / 落盘 / 导出"层。
 *
 * 这一层只做四件事，且都不碰播放器状态机：
 * 1. **把三条来源变成同一份 cue**（本地文件 / 同目录侧车 / 在线 provider）——解码复用
 *    `subtitleCodec` 与 `SrtConverter`，不重写编码识别（方案 §复用 + 验收"SRT/VTT/ASS/SSA
 *    编码识别不回归"）；
 * 2. **造一个跨会话稳定的轨道身份**（方案 §字幕轨道身份）。刻意不引入第三套键，而是照 MD-04
 *    批次 D 已经落地的形状来：id 带 revision、`bindingKey` 不带。于是 `subtitlePrefsService`
 *    的编码与偏移记忆**原样生效**在 AI 轨上，无需改那个服务一行；
 * 3. **台账 + 私有目录落盘**。长字幕写文件而不是写 IndexedDB 大字段（方案 §存储）；
 *    Web 端没有可用的应用私有目录，因此**不落盘、只导出**，界面按 `canSaveLocally()` 说实话；
 * 4. **导出**。原生走"写私有目录 → 系统分享面板"，Web 走浏览器下载（同明信片 / 接力包通路）。
 *
 * 源字幕文件从头到尾只读：`localSubtitleService` 本身不写任何东西（见其模块注释），
 * 本服务也不会往它旁边写——"生成新轨道，不覆盖原字幕"是这么落地的。
 */
import { SUBTITLE_WORKBENCH_DIR, SUBTITLE_WORKBENCH_LEDGER_LIMIT } from '@/shared/constants';
import { cueFingerprint, cuesToSrt, cuesToVtt, sanitizeCues, stripCueMarkup } from '@/shared/subtitleCues';
import { convertAss, decodeSubtitleBytes, subtitleFormatOfName, type SubtitleCharset } from '@/player/subtitleCodec';
import { parseVtt, srtToVtt } from '@/player/SrtConverter';
import { deleteFile, ensureDir, isFsAvailable, readTextFile, writeTextFile } from '@/native/fs';
import { isCastShareAvailable, shareFile } from '@/native/castPlugin';
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_SUBTITLE_WORKBENCH_INDEX } from '@/db/kvKeys';
import { fetchProviderSubtitleText } from '@/services/subtitleProviderService';
import { readSidecarTextForManager } from '@/services/localSubtitleService';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { LocalSubtitleCandidate } from '@/services/localSubtitleService';
import type { OnlineSubtitleHit, SavedSubtitleTrack, SubtitleCueLike, WorkbenchProvider } from '@/types';
import type { SubtitleFormat, SubtitleTrack } from '@/types';

/** 一份可进工作台的字幕来源：cue 已归一，附带解码结论与"丢了几条"的账 */
export interface WorkbenchSource {
  cues: SubtitleCueLike[];
  format: SubtitleFormat;
  charset: SubtitleCharset;
  /** 编码结论有没有把握（口径同 MD-04 决策 X5：没把握就带到界面，不冒充结论） */
  confident: boolean;
  /** ASS 的样式还原不了（决策 U5），界面要说明这是降级挂载 */
  styleLost: boolean;
  label: string;
  provider: WorkbenchProvider;
  /** 源本身的稳定修正键（侧车 = `sidecar:<fileId>`）；手动选择的文件没有 → null */
  sourceBindingKey: string | null;
  fileId?: string;
  revision?: number;
  /** 清洗掉的不合法 cue 计数：乱码 / 空正文 / 时间倒挂各有各的数（方案 §验收最后一条） */
  dropped: { nonFinite: number; empty: number; inverted: number };
  fingerprint: string;
}

/**
 * 字幕正文 → cue 列表。
 *
 * 与 `SubtitleManager.addLocal` 里那四行看起来一样，但语义不同：那一条要**保留 ASS 文档**
 * 给结构化渲染层（决策 Y4），这一条要的是"能翻译、能导出、能并排预览"的纯文本 cue。
 * 把两者抽成一个函数反而会让工作台的多解一份 ASS 文档，所以各留一份并说清差别。
 */
function textToCues(text: string, format: SubtitleFormat): { cues: SubtitleCueLike[]; styleLost: boolean } {
  if (format === 'ass') {
    const converted = convertAss(text);
    return { cues: parseVtt(converted.vtt), styleLost: converted.styleLost };
  }
  return { cues: parseVtt(format === 'srt' ? srtToVtt(text) : text), styleLost: false };
}

function describeDropped(dropped: WorkbenchSource['dropped'], total: number): string | null {
  const sum = dropped.nonFinite + dropped.empty + dropped.inverted;
  if (sum === 0) return null;
  const parts: string[] = [];
  if (dropped.nonFinite) parts.push(`${dropped.nonFinite} 条时间码不合法`);
  if (dropped.inverted) parts.push(`${dropped.inverted} 条结束早于开始`);
  if (dropped.empty) parts.push(`${dropped.empty} 条正文是空的`);
  return `已丢弃 ${sum}/${total} 条：${parts.join('、')}`;
}

/**
 * 文件有没有"自己声明是这个格式"的形状：VTT 头、ASS 段头、SRT 的序号 + 时间轴行。
 *
 * 这一格决定 0 条字幕时该说哪句话——带 `WEBVTT` 头的文件读不出 cue 是内容问题，
 * 此时把用户指向"编码不对"是让他去查一个不存在的问题。
 */
function declaresFormat(text: string, format: SubtitleFormat): boolean {
  const head = (text ?? '').trim();
  if (format === 'vtt') return /^WEBVTT/i.test(head);
  if (format === 'ass') return /\[events\]/i.test(head) || /\[v4\+?\s*styles\]/i.test(head);
  return /^\s*1\s*\r?\n\s*\d{1,2}:\d{2}/.test(head) || head.includes('-->');
}

function assertUsable(
  cues: SubtitleCueLike[],
  total: number,
  format: SubtitleFormat,
  confident: boolean,
  dropped: WorkbenchSource['dropped'],
  text: string,
): void {
  if (cues.length > 0) return;
  // 0 条的原因分三类，各有各的人话：把"编码认不出"说成"文件是空的"会让用户去查一个不存在的问题
  const allDropped = total > 0 && dropped.nonFinite + dropped.empty + dropped.inverted >= total;
  const hint = !declaresFormat(text, format) && !confident
    ? '读不出正文，可能是编码不对——可以指定编码再试一次'
    : allDropped
      ? `这份 ${format.toUpperCase()} 里没有一条时间码和正文都成立的字幕`
      : `这份 ${format.toUpperCase()} 是空的`;
  throw new AppError('E_LOCAL_CORRUPT', hint);
}

function sourceOf(
  text: string,
  format: SubtitleFormat,
  charset: SubtitleCharset,
  confident: boolean,
  over: Pick<WorkbenchSource, 'label' | 'provider' | 'sourceBindingKey'> & Partial<Pick<WorkbenchSource, 'fileId' | 'revision'>>,
): WorkbenchSource {
  const { cues: raw, styleLost } = textToCues(text, format);
  const { cues, dropped } = sanitizeCues(raw);
  assertUsable(cues, raw.length, format, confident, dropped, text);
  const message = describeDropped(dropped, raw.length);
  if (message) logger.info('字幕清洗', { ...over, ...dropped, kept: cues.length });
  return {
    cues,
    format,
    charset,
    confident,
    styleLost,
    label: over.label,
    provider: over.provider,
    sourceBindingKey: over.sourceBindingKey,
    fileId: over.fileId,
    revision: over.revision,
    dropped,
    fingerprint: cueFingerprint(cues),
  };
}

/** 手动选择的字幕文件（播放面板那一路的同一个入口形状：`File` 进、cue 出） */
export async function loadFromLocalFile(file: File, charset?: SubtitleCharset | null): Promise<WorkbenchSource> {
  const format = subtitleFormatOfName(file.name);
  if (!format) throw new AppError('E_PARSE', '只支持 .srt / .ass / .ssa / .vtt 字幕文件');
  if (format === 'sub') throw new AppError('E_UNSUPPORTED_FORMAT', '.sub 是位图字幕（VobSub），本工作台不能处理');
  const decoded = decodeSubtitleBytes(await file.arrayBuffer(), charset ?? null);
  return sourceOf(decoded.text, format, decoded.charset, decoded.confident, {
    label: file.name.replace(/\.(srt|vtt|ass|ssa)$/i, ''),
    provider: 'local',
    sourceBindingKey: null,
  });
}

/** 同目录侧车字幕：字节走 `localSubtitleService` 的只读取数面，清洗与身份在这里补 */
export async function loadFromSidecar(candidate: LocalSubtitleCandidate, charset?: SubtitleCharset | null): Promise<WorkbenchSource> {
  const raw = await readSidecarTextForManager(candidate, charset ?? null);
  return sourceOf(raw.text, raw.format, raw.charset, raw.confident, {
    label: candidate.name.replace(/\.(srt|vtt|ass|ssa)$/i, ''),
    provider: 'local',
    sourceBindingKey: `sidecar:${candidate.fileId}`,
    fileId: candidate.fileId,
    revision: candidate.revision,
  });
}

/** 在线 provider 命中 → 来源（`provider` 标成 `online`，与本地/ AI 产物分档） */
export async function loadFromOnlineHit(hit: OnlineSubtitleHit): Promise<WorkbenchSource> {
  const fetched = await fetchProviderSubtitleText(hit);
  const format = hit.format as SubtitleFormat;
  return sourceOf(fetched.text, format, fetched.charset as SubtitleCharset, fetched.confident, {
    label: hit.title,
    provider: 'online',
    sourceBindingKey: null,
  });
}

/* ---------- 轨道身份（方案 §字幕轨道身份） ---------- */

/** AI 轨的会话内 id：带 revision，内容一变 id 就变（形状同 `sidecarTrackId`） */
export function workbenchTrackId(contentHash: string, revision: number): string {
  return `ai:${contentHash}:r${Math.max(0, Math.floor(revision))}`;
}

/**
 * AI 轨的跨会话修正键：刻意**不含 revision**（形状同 `sidecarBindingKey`）。
 *
 * 有了它，`subtitlePrefsService` 那套编码/偏移记忆不用改一行就能覆盖 AI 产物——
 * 它本来就按 `bindingKey` 落盘，而"没有稳定 bindingKey 就不持久化"的闸门正好把
 * 手动选择那一路的 `local:<Date.now()>` 挡在外面。
 */
export function workbenchBindingKey(contentHash: string): string {
  return `ai:${contentHash}`;
}

/**
 * 工作台产物 → 可挂载轨道元数据。
 *
 * 文本已经是 WebVTT：`SubtitleManager` 的远程/本地轨都吃 VTT，因此这一路**不需要新的挂载口**，
 * 也不碰播放器的加载状态机（硬门禁）。`fileId` / `revision` 留空：那不是本地索引里的文件。
 */
export function cuesToTrack(cues: SubtitleCueLike[], input: { label: string; lang: string; contentHash?: string; revision?: number }): SubtitleTrack {
  const hash = input.contentHash ?? cueFingerprint(cues);
  const revision = input.revision ?? 1;
  return {
    id: workbenchTrackId(hash, revision),
    label: input.label,
    lang: input.lang,
    url: `inline:vtt/${hash}`,
    format: 'vtt',
    source: 'ai',
    encoding: 'utf-8',
    bindingKey: workbenchBindingKey(hash),
  };
}

/* ---------- 台账（有界，KV 单键） ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function rowFrom(value: unknown): SavedSubtitleTrack | null {
  if (!isRecord(value)) return null;
  const contentHash = typeof value.contentHash === 'string' ? value.contentHash : '';
  const language = typeof value.language === 'string' ? value.language : '';
  if (!contentHash || !language) return null;
  const provider = value.provider;
  return {
    contentHash,
    revision: Number.isFinite(Number(value.revision)) ? Math.max(0, Math.floor(Number(value.revision))) : 1,
    provider: provider === 'local' || provider === 'online' || provider === 'ai' ? provider : 'ai',
    language,
    targetLang: typeof value.targetLang === 'string' ? value.targetLang : null,
    workKey: typeof value.workKey === 'string' ? value.workKey : '',
    episodeNumber: Number.isFinite(Number(value.episodeNumber)) ? Math.floor(Number(value.episodeNumber)) : null,
    label: typeof value.label === 'string' ? value.label.slice(0, 120) : '未命名字幕',
    cueCount: Number.isFinite(Number(value.cueCount)) ? Math.max(0, Math.floor(Number(value.cueCount))) : 0,
    fileName: typeof value.fileName === 'string' ? value.fileName : null,
    createdAt: Number.isFinite(Number(value.createdAt)) ? Number(value.createdAt) : 0,
    updatedAt: Number.isFinite(Number(value.updatedAt)) ? Number(value.updatedAt) : 0,
  };
}

export async function listSaved(): Promise<SavedSubtitleTrack[]> {
  const raw = await kvRepo.get(KV_KEY_SUBTITLE_WORKBENCH_INDEX);
  if (!Array.isArray(raw)) return [];
  return raw.map(rowFrom).filter((row): row is SavedSubtitleTrack => row !== null).slice(0, SUBTITLE_WORKBENCH_LEDGER_LIMIT);
}

/** 台账写队列：与设置服务同一口径，整份读改写必须串行，否则并发保存会互相盖掉 */
let ledgerQueue: Promise<unknown> = Promise.resolve();

async function upsertRow(row: SavedSubtitleTrack): Promise<void> {
  const task = async () => {
    const current = await listSaved();
    const next = [row, ...current.filter((item) => !(item.contentHash === row.contentHash && item.language === row.language))];
    next.sort((a, b) => b.updatedAt - a.updatedAt);
    await kvRepo.set(KV_KEY_SUBTITLE_WORKBENCH_INDEX, next.slice(0, SUBTITLE_WORKBENCH_LEDGER_LIMIT));
  };
  ledgerQueue = ledgerQueue.then(task, task);
  return ledgerQueue as Promise<void>;
}

/** 原生 = 应用私有目录可写；Web = 只能导出文件，界面据此说实话 */
export function canSaveLocally(): boolean {
  return isFsAvailable();
}

function fileNameOf(contentHash: string, lang: string, format: 'srt' | 'vtt'): string {
  const safe = lang.replace(/[^a-z0-9-]/gi, '').slice(0, 16) || 'und';
  return `${SUBTITLE_WORKBENCH_DIR}/${contentHash}.${safe}.${format}`;
}

export interface SaveTrackInput {
  cues: SubtitleCueLike[];
  /** 台账与重挂都按语言码分档（同名不同语言要共存，方案 §验收第 4 条） */
  language: string;
  targetLang?: string | null;
  label: string;
  workKey?: string;
  episodeNumber?: number | null;
  provider?: WorkbenchProvider;
  revision?: number;
  format?: 'srt' | 'vtt';
}

/**
 * 保存成"下次还能用"的字幕：写私有目录文件 + 台账一行。
 *
 * 写文件失败**不留台账行**——一条指不到内容的记录比没有记录更误导（同 F04 悬空行的取舍：
 * 那里是刻意允许并有原因说明，这里没有任何理由让用户对着一个打不开的文件名）。
 */
export async function saveTrack(input: SaveTrackInput): Promise<{ ok: boolean; row: SavedSubtitleTrack | null; message: string }> {
  if (!canSaveLocally()) {
    return { ok: false, row: null, message: '这台机器没有可用的本机字幕目录（Web 端只能导出文件）' };
  }
  const language = input.language.trim().toLowerCase() || 'und';
  const format = input.format ?? 'srt';
  const text = format === 'vtt' ? cuesToVtt(input.cues, input.label) : `${cuesToSrt(input.cues)}`;
  const hash = cueFingerprint(input.cues);
  const fileName = fileNameOf(hash, language, format);
  try {
    await ensureDir(SUBTITLE_WORKBENCH_DIR);
    await writeTextFile(fileName, text);
  } catch (e) {
    const message = e instanceof AppError ? e.message : '没能写到本机';
    logger.warn('字幕工作台落盘失败', { hash, message });
    return { ok: false, row: null, message };
  }
  const now = Date.now();
  const previous = (await listSaved()).find((item) => item.contentHash === hash && item.language === language);
  const row: SavedSubtitleTrack = {
    contentHash: hash,
    revision: input.revision ?? previous?.revision ?? 1,
    provider: input.provider ?? 'ai',
    language,
    targetLang: input.targetLang?.trim().toLowerCase() || null,
    workKey: input.workKey ?? '',
    episodeNumber: input.episodeNumber ?? null,
    label: input.label.slice(0, 120),
    cueCount: input.cues.length,
    fileName,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
  await upsertRow(row);
  return { ok: true, row, message: '已存到本机字幕目录' };
}

/** 删台账行与它的文件：同轮清账，不留孤儿（口径同删除下载产物时连带删侧车） */
export async function deleteSaved(contentHash: string, language: string): Promise<{ ok: boolean; message: string }> {
  const lang = language.trim().toLowerCase();
  const rows = await listSaved();
  const target = rows.find((row) => row.contentHash === contentHash && row.language === lang);
  if (!target) return { ok: false, message: '台账里没有这一条' };
  let fileMessage = '';
  if (target.fileName) {
    try {
      await deleteFile(target.fileName);
    } catch (e) {
      fileMessage = e instanceof AppError ? `（文件没删掉：${e.message}）` : '（文件没删掉）';
    }
  }
  const next = rows.filter((row) => !(row.contentHash === contentHash && row.language === lang));
  await ledgerQueue.then(() => kvRepo.set(KV_KEY_SUBTITLE_WORKBENCH_INDEX, next), () => kvRepo.set(KV_KEY_SUBTITLE_WORKBENCH_INDEX, next));
  return { ok: true, message: `已从台账移除${fileMessage}` };
}

/** 读回一份已保存的字幕正文（播放页回挂与工作台续用都走这里） */
export async function readSavedText(fileName: string): Promise<string> {
  if (!canSaveLocally()) throw new AppError('E_UNSUPPORTED_FORMAT', '这台机器没有本机字幕目录');
  if (!fileName.startsWith(`${SUBTITLE_WORKBENCH_DIR}/`)) throw new AppError('E_INVALID_INPUT', '台账里的文件名不在字幕目录内');
  return readTextFile(fileName);
}

/** 台账里的产物 → 可挂载轨道（编码固定 UTF-8：是我们自己写出去的） */
export async function savedTrackOf(row: SavedSubtitleTrack): Promise<{ track: SubtitleTrack; cues: SubtitleCueLike[] }> {
  if (!row.fileName) throw new AppError('E_FILE_MISSING', '这条记录没有对应的本机文件（可能是 Web 端存的旧行）');
  const text = await readSavedText(row.fileName);
  const format: SubtitleFormat = row.fileName.endsWith('.vtt') ? 'vtt' : 'srt';
  const cues = sanitizeCues(textToCues(text, format).cues).cues;
  if (cues.length === 0) throw new AppError('E_LOCAL_CORRUPT', '本机那份字幕文件读不出内容');
  return { track: cuesToTrack(cues, { label: row.label, lang: row.language, contentHash: row.contentHash, revision: row.revision }), cues };
}

/* ---------- 导出 ---------- */

function downloadText(text: string, fileName: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  // 立刻 revoke 会让部分 WebView 取消下载，留一个宏任务（同明信片导出）
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 文件名安全化：台账单/片名会直接进文件名，路径分隔符、保留字符与点号都抹掉（不给 `..` 留形状） */
export function safeFileName(raw: string): string {
  const cleaned = stripCueMarkup(raw)
    .replace(/[\\/:*?"<>|\s.]+/g, ' ')
    .trim();
  return (cleaned || 'subtitle').slice(0, 60);
}

/**
 * 导出字幕：原生落私有目录后交系统分享面板，Web 退回浏览器下载。
 *
 * 分享失败不改写"文件已写到本机"这个事实（口径同接力包），所以 `message` 说的是分享那一步。
 */
export async function exportSubtitle(
  cues: SubtitleCueLike[],
  input: { language: string; label: string; format: 'srt' | 'vtt' },
): Promise<{ ok: boolean; message: string }> {
  const text = input.format === 'vtt' ? cuesToVtt(cues, input.label) : cuesToSrt(cues);
  const base = `${safeFileName(input.label)}.${input.language.trim().toLowerCase() || 'und'}.${input.format}`;
  if (!canSaveLocally()) {
    try {
      downloadText(text, base, input.format === 'vtt' ? 'text/vtt' : 'application/x-subrip');
      return { ok: true, message: '已通过浏览器下载' };
    } catch (e) {
      return { ok: false, message: `浏览器没能保存：${e instanceof AppError ? e.message : '未知原因'}` };
    }
  }
  const path = `${SUBTITLE_WORKBENCH_DIR}/${base}`;
  try {
    await ensureDir(SUBTITLE_WORKBENCH_DIR);
    await writeTextFile(path, text);
  } catch (e) {
    return { ok: false, message: `没能写到本机：${e instanceof AppError ? e.message : '未知原因'}` };
  }
  try {
    if (!(await isCastShareAvailable())) {
      return { ok: true, message: '文件已写到本机，但这台机器没有分享面板' };
    }
    await shareFile({ path, mime: input.format === 'vtt' ? 'text/vtt' : 'application/x-subrip', title: 'PeanutMov 字幕' });
    return { ok: true, message: '已交给系统分享面板' };
  } catch (e) {
    return { ok: true, message: `文件已写到本机，分享没走通：${e instanceof AppError ? e.message : '未知原因'}` };
  }
}

export const subtitleWorkbenchService = {
  loadFromLocalFile,
  loadFromSidecar,
  loadFromOnlineHit,
  workbenchTrackId,
  workbenchBindingKey,
  cuesToTrack,
  listSaved,
  saveTrack,
  deleteSaved,
  readSavedText,
  savedTrackOf,
  exportSubtitle,
  canSaveLocally,
  safeFileName,
};
