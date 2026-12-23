/**
 * 本地侧车字幕的发现与读取（MD-04 批次 B）
 *
 * 两条口径决定了这里为什么没有更多"聪明"的代码：
 *
 * 1. **配对规则不另起一套**。字幕与视频是否同属一部，只用 `@/shared/localPaths` 的
 *    `subtitleStemMatchesVideo`（同主干，或「主干 + `.` + 后缀」）。首页 HM-01 的「含字幕」小标
 *    已经走这条规则；播放侧若再放宽（剥季集号、按相似度比），就会出现「片库说有字幕、播放器里
 *    找不到」——同一个文件在两个界面给矛盾答案，用户没有任何途径发现哪边错。
 * 2. **读不到就说读不到**。字节层面失败（授权没了 / 根拔了 / 过大 / 空文件）与内容层面失败
 *    （编码认不出、ASS 没有对白）分成不同 `reason` 交回界面。合成一句「字幕加载失败」等于把
 *    "文件是好的，只是我不认得它的编码"也说成了用户的文件坏了（MD-04 验收第 1 条）。
 *
 * 分层：本文件在 `@/services`，可以依赖 `@/native`（取字节）与 `@/player`（解码/转换纯函数），
 * 但不碰视图，也不自己开 IndexedDB 事务——`localFiles` 的读一律走 `localFileRepo`。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { convertAss, decodeSubtitleBytes, subtitleFormatOfName, type SubtitleCharset } from '@/player/subtitleCodec';
import { parseVtt, srtToVtt } from '@/player/SrtConverter';
import { getLocalFsProvider } from '@/native/localFs';
import { availabilityOf, localFileCacheKey, revisionOf } from '@/services/localFingerprint';
import { localRootService } from '@/services/localRootService';
import { AppError } from '@/shared/errors';
import { LOCAL_SUBTITLE_MAX_BYTES } from '@/shared/constants';
import { dirOfPath, stemOfPath, subtitleStemMatchesVideo } from '@/shared/localPaths';
import { logger } from '@/shared/logger';
import type { LocalFileEntry, SubtitleFormat } from '@/types';

/** 一条可挂载的侧车字幕：只说明"存在且像字幕"，不代表读得动 */
export interface LocalSubtitleCandidate {
  /** `localFiles.id`（决策 V2：只随内容走不随路径走） */
  fileId: string;
  rootId: string;
  relativePath: string;
  /** 原生 = SAF documentId，Web 为 null；透给桥层定位文件，缺了只能按路径找 */
  documentId: string | null;
  /** 文件名叶子，界面直接当标签——用户认得自己起的名字，不需要我们替他编一个 */
  name: string;
  format: SubtitleFormat;
  /**
   * 从「视频主干之后那段后缀」推出来的语言标记（`movie.zh.srt` → `zh`），判不出为 null。
   * 刻意不翻译成语言名：`chs`/`繁中`/`zho` 写法不一，猜错就是替用户编内容。
   */
  langHint: string | null;
  size: number | null;
  revision: number;
  /** 主干与视频完全相同（无后缀），排序时优先 */
  exactStem: boolean;
  /** 按索引里的 stat 预判超限；桥层仍会复核（stat 会过期，信它就是拿截断内容当好内容） */
  tooLarge: boolean;
}

/** 失败分档，每档对应界面上不同的一句话 */
export type LocalSubtitleFailureReason = 'too_large' | 'permission' | 'unavailable' | 'empty' | 'no_cues';

export type LocalSubtitleLoadResult =
  | {
      ok: true;
      /** 已归一成 WebVTT 文本，可直接喂 `SubtitleManager` */
      vtt: string;
      /** 实际生效的字符集；`confident` 为假时它只是兜底用的那一个，不是结论 */
      charset: SubtitleCharset;
      /** 编码判定站不站得住；批次 D 只在它为真时把字符集落盘成"这个文件的编码" */
      confident: boolean;
      /** ASS 里有还原不了的样式（决策 U5：降级要明说） */
      styleLost: boolean;
      cueCount: number;
      /** 本次是否命中内存缓存（排查"改了文件还是旧字幕"第一眼看这格） */
      fromCache: boolean;
    }
  | { ok: false; reason: LocalSubtitleFailureReason; detail: string };

/* ---------------- 发现 ---------------- */

/**
 * 后缀那段是不是语言标记：只认 ASCII 字母加可选地区码（`zh` / `zh-cn` / `chi`）。
 * `movie.1080p.srt` 的 `1080p`、`movie.未删减.srt` 的中文描述都不算——把它们当语言填进 `lang`
 * 会让「按首选语言自动挂字幕」错挂，而错挂的字幕比没字幕更糟。
 */
function langHintOfSuffix(suffix: string): string | null {
  const value = suffix.trim().toLowerCase();
  if (!/^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(value)) return null;
  return value;
}

function toCandidate(videoStem: string, entry: LocalFileEntry): LocalSubtitleCandidate | null {
  const format = subtitleFormatOfName(entry.name);
  // `.sub` 是 VobSub 位图字幕，本批只认不解（决策 U6）：不列成候选，由界面按"不支持的格式"说明
  if (!format || format === 'sub') return null;
  const stem = stemOfPath(entry.relativePath);
  if (!subtitleStemMatchesVideo(stem, videoStem)) return null;
  const suffix = stem === videoStem ? '' : stem.slice(videoStem.length + 1);
  return {
    fileId: entry.id,
    rootId: entry.rootId,
    relativePath: entry.relativePath,
    documentId: entry.documentId ?? null,
    name: entry.name,
    format,
    langHint: suffix ? langHintOfSuffix(suffix) : null,
    size: entry.size ?? null,
    revision: revisionOf(entry),
    exactStem: suffix === '',
    tooLarge: typeof entry.size === 'number' && entry.size > LOCAL_SUBTITLE_MAX_BYTES,
  };
}

/**
 * 某个视频在同目录里有哪些可挂载的字幕（只读索引，不碰桥）。
 *
 * 目录列举的条数上限由 `localFileRepo.listDirEntries` 兜着；触顶时这里不额外报
 * `truncated`：侧车是锦上添花，且真触顶时用户看得见的现象是"字幕没列出来"，
 * 与"这个目录根本没扫全"是同一句话，交由片库侧的 `scanTruncated` 统一说。
 */
export async function listSidecarsForVideo(
  rootId: string,
  videoFileId: string,
): Promise<LocalSubtitleCandidate[]> {
  const video = await localFileRepo.get(videoFileId);
  if (!video || video.kind !== 'video') return [];
  if (availabilityOf(video) !== 'available') return [];
  const videoStem = stemOfPath(video.relativePath);
  const { entries } = await localFileRepo.listDirEntries(rootId, dirOfPath(video.relativePath));
  const out: LocalSubtitleCandidate[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'subtitle') continue;
    if (availabilityOf(entry) !== 'available') continue;
    const candidate = toCandidate(videoStem, entry);
    if (candidate) out.push(candidate);
  }
  // 无后缀的那条优先（它就是"这部片的字幕"），其余按文件名，保证每次打开顺序一致
  out.sort((a, b) => (a.exactStem === b.exactStem ? a.name.localeCompare(b.name) : a.exactStem ? -1 : 1));
  return out;
}

/**
 * 只知道视频 `fileId` 时的同一件事：归属根从索引里读出来，不要求调用方自己带 `rootId`。
 *
 * 存在的理由是深链：播放器与片库的行手里有 `fileId`，`rootId` 在一次播放的上下文里未必留着
 * （多根时它属于命中的那个文件，不属于页面）。让每个入口自己去补 `rootId`，等于把索引的
 * 主键结构漏给界面，且漏了也只会静默列出另一根的同名目录。
 */
export async function listSidecarsForFile(videoFileId: string): Promise<LocalSubtitleCandidate[]> {
  const video = await localFileRepo.get(videoFileId);
  if (!video) return [];
  return listSidecarsForVideo(video.rootId, videoFileId);
}

/* ---------------- 读取 ---------------- */

/**
 * 转码产物的内存缓存（决策 W7 里 `localFileCacheKey` 的首个消费者）。
 *
 * 不进 IndexedDB：字幕文本只在"这一集这次播放"里有价值，跨会话留着既占用户存储又要管清理，
 * 重读的代价只是几十毫秒。键里带 `revision`，扫描发现内容变了自然换键，不需要失效逻辑。
 */
interface CacheEntry {
  vtt: string;
  charset: SubtitleCharset;
  confident: boolean;
  styleLost: boolean;
  cueCount: number;
}
const CACHE_MAX_ENTRIES = 8;
/** 按字符数计预算（VTT 是 UTF-16 文本，字符数上限即内存上限的保守下界） */
const CACHE_MAX_CHARS = 8 * 1024 * 1024;
const cache = new Map<string, CacheEntry>();

/** 超预算从最早插入的那条开始丢，不做 LRU：字幕一次播放通常只读一遍，记账换不来命中率 */
function cachePut(key: string, entry: CacheEntry): void {
  cache.set(key, entry);
  let total = 0;
  for (const value of cache.values()) total += value.vtt.length;
  while (cache.size > CACHE_MAX_ENTRIES || total > CACHE_MAX_CHARS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    total -= cache.get(oldest)?.vtt.length ?? 0;
    cache.delete(oldest);
  }
}

/**
 * PL-01：给 `SubtitleManager.fetchText` 用的**未转码**读取。
 *
 * 与 `loadSidecarSubtitle` 的区别是刻意的：那一个交出已转好的 VTT（给只需要文本的调用方），
 * 这一个必须交出原格式——ASS 的结构化渲染层要的是原始脚本，提前 `convertAss` 就把样式丢了。
 * 编码结论一并交回，`SubtitleManager` 据此决定面板说「自动判定」还是「未能确认」。
 */
export async function readSidecarTextForManager(
  candidate: LocalSubtitleCandidate,
  charset: SubtitleCharset | null,
): Promise<{
  text: string;
  format: SubtitleFormat;
  charset: SubtitleCharset;
  confident: boolean;
  evidence: ReturnType<typeof decodeSubtitleBytes>['evidence'];
}> {
  if (candidate.tooLarge) {
    throw new AppError('E_LOCAL_CORRUPT', '这条字幕超过可挂载上限，已跳过');
  }
  const root = await localRootService.get(candidate.rootId);
  if (!root) throw new AppError('E_ROOT_UNAVAILABLE', '字幕所在的本地目录已移除');
  let bytes: Uint8Array;
  try {
    const provider = await getLocalFsProvider();
    bytes = await provider.readFileBytes(
      { uri: root.uri, handle: root.handle ?? null },
      { documentId: candidate.documentId, relativePath: candidate.relativePath, size: candidate.size },
      { maxBytes: LOCAL_SUBTITLE_MAX_BYTES },
    );
  } catch (e) {
    const detail = String((e as { message?: string })?.message ?? e ?? '');
    const reason = reasonOfError(detail);
    throw new AppError(
      reason === 'permission' ? 'E_PERMISSION_REQUIRED' : 'E_ROOT_UNAVAILABLE',
      reason === 'permission' ? '字幕目录的授权已失效，请重新授权' : '这条字幕读不到',
      { detail },
    );
  }
  const decoded = decodeSubtitleBytes(bytes, charset);
  return {
    text: decoded.text,
    format: candidate.format,
    charset: decoded.charset,
    confident: decoded.confident,
    evidence: decoded.evidence,
  };
}

/** 测试/换账号用：清掉字幕缓存（口径同仓内其它 `__reset*`） */
export function __resetLocalSubtitleCache(): void {
  cache.clear();
}

/** 侧车轨的会话内 id：带 revision，内容一变 id 就变，`SubtitleManager` 的已加载态自然失效 */
export function sidecarTrackId(fileId: string, revision: number): string {
  return `sidecar:${fileId}:r${revision}`;
}

/**
 * 侧车修正值（编码、偏移）的落盘键。
 *
 * 刻意**不含 revision**：用户说"这份按 GB18030"是对这个文件的判断，内容变了也不该把他的选择
 * 清空重来；真变坏了，面板上的「编码未确认」会说出来，他再改一次即可。
 */
export function sidecarBindingKey(fileId: string): string {
  return `sidecar:${fileId}`;
}

/** 桥层前缀 → 失败分档；三种前缀之外一律按「根到不了」处理，不替未知错误编一个原因 */
function reasonOfError(message: string): LocalSubtitleFailureReason {
  if (message.startsWith('E_TOO_LARGE:')) return 'too_large';
  if (message.startsWith('E_PERMISSION_REQUIRED:')) return 'permission';
  return 'unavailable';
}

/**
 * 读一条侧车字幕并归一成 WebVTT。
 *
 * `encodingOverride` 是面板上用户手选的编码（批次 D 落盘，本批先接住）：传了就直接用，不再探测。
 * 不传时**不把兜底结果当结论**——`confident: false` 一路带到界面，那里说的是
 * 「编码未能确认，可手动指定」，而不是「字幕文件已损坏」。
 */
export async function loadSidecarSubtitle(
  candidate: LocalSubtitleCandidate,
  options?: { encodingOverride?: SubtitleCharset | null },
): Promise<LocalSubtitleLoadResult> {
  const override = options?.encodingOverride ?? null;
  const key = `${localFileCacheKey(candidate.fileId, candidate.revision)}:${override ?? 'auto'}`;
  const hit = cache.get(key);
  if (hit) return { ok: true, ...hit, fromCache: true };

  const root = await localRootService.get(candidate.rootId);
  if (!root) return { ok: false, reason: 'unavailable', detail: 'local_root_record_missing' };

  let bytes: Uint8Array;
  try {
    const provider = await getLocalFsProvider();
    bytes = await provider.readFileBytes(
      { uri: root.uri, handle: root.handle ?? null },
      { documentId: candidate.documentId, relativePath: candidate.relativePath, size: candidate.size },
      { maxBytes: LOCAL_SUBTITLE_MAX_BYTES },
    );
  } catch (e) {
    const detail = String((e as { message?: string })?.message ?? e ?? '');
    // debug 而非 warn：失败原文已经在返回值里交给界面说话了，再进告警面就是同一件事报两遍（P3-9 口径）
    logger.debug('侧车字幕读取失败', { file: candidate.relativePath, detail });
    return { ok: false, reason: reasonOfError(detail), detail };
  }

  if (bytes.length === 0) return { ok: false, reason: 'empty', detail: 'zero_byte_file' };

  const decoded = decodeSubtitleBytes(bytes, override);
  let vtt: string;
  let styleLost = false;
  if (candidate.format === 'ass') {
    const converted = convertAss(decoded.text);
    vtt = converted.vtt;
    styleLost = converted.styleLost;
  } else if (candidate.format === 'srt') {
    vtt = srtToVtt(decoded.text);
  } else {
    vtt = decoded.text;
  }
  const cueCount = parseVtt(vtt).length;
  if (cueCount === 0) {
    return {
      ok: false,
      reason: 'no_cues',
      detail: candidate.format === 'ass' ? 'ass_without_dialogue' : 'no_parsed_cues',
    };
  }

  const entry: CacheEntry = {
    vtt,
    charset: decoded.charset,
    confident: decoded.confident,
    styleLost,
    cueCount,
  };
  cachePut(key, entry);
  return { ok: true, ...entry, fromCache: false };
}
