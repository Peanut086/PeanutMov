/**
 * F03：字幕工作台的取数、身份、台账与导出。
 *
 * 这里钉的是三条"错了不报错、只是悄悄不对"的边界：
 * - **身份形状**：`id` 带 revision、`bindingKey` 不带（照 MD-04 批次 D 的侧车口径）。
 *   于是编码/偏移记忆原样覆盖 AI 产物，回挂与重挂键位稳定——这一步错了只会表现为"每次都失忆"；
 * - **落盘失败不留台账行**：一条指不到内容的记录比没有记录更误导；删台账必须同轮删文件；
 * - **源字幕只读**：所有写与删都落在 `subtitle-workbench/` 之内，绝不写到用户片库旁边。
 *   这条用 `writeTextFile` 的实际调用参数来钉，而不是靠注释自觉。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_SUBTITLE_WORKBENCH_INDEX } from '@/db/kvKeys';
import { parseVtt, srtToVtt } from '@/player/SrtConverter';
import { ERROR_MESSAGES, AppError } from '@/shared/errors';
import { SUBTITLE_WORKBENCH_DIR } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { cueFingerprint } from '@/shared/subtitleCues';

import { resetAll } from '../unit/helpers';

const h = vi.hoisted(() => ({
  fsAvailable: { value: true },
  writeFails: { value: false },
  deleteFails: { value: false },
  shareAvailable: { value: true },
  files: new Map<string, string>(),
  ensureDir: vi.fn(),
  writeTextFile: vi.fn(),
  readTextFile: vi.fn(),
  deleteFile: vi.fn(),
  shareFile: vi.fn(),
  readSidecar: vi.fn(),
  fetchHit: vi.fn(),
}));

vi.mock('@/native/fs', () => ({
  isFsAvailable: () => h.fsAvailable.value,
  ensureDir: h.ensureDir,
  writeTextFile: h.writeTextFile,
  readTextFile: h.readTextFile,
  deleteFile: h.deleteFile,
}));

vi.mock('@/native/castPlugin', () => ({
  isCastShareAvailable: async () => h.shareAvailable.value,
  shareFile: h.shareFile,
}));

vi.mock('@/services/localSubtitleService', () => ({ readSidecarTextForManager: h.readSidecar }));
vi.mock('@/services/subtitleProviderService', () => ({ fetchProviderSubtitleText: h.fetchHit }));

const SRT = '1\n00:00:01,000 --> 00:00:03,500\n第一句\n\n2\n00:00:04,000 --> 00:00:06,000\n第二句\n';
const ASS = [
  '[Script Info]',
  'Title: x',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\an8\\pos(320,40)}居中台词',
].join('\n');

function subFile(name: string, body: string | Uint8Array): File {
  return new File([body], name);
}

/** 「中文」的 GBK 字节：证明工作台的编码识别走的是既有解码面，而不是自己按 UTF-8 硬解 */
function gbkSrt(): Uint8Array {
  const head = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:03,000\n');
  const tail = new TextEncoder().encode('\n');
  const mid = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]);
  const out = new Uint8Array(head.length + mid.length + tail.length);
  out.set(head, 0);
  out.set(mid, head.length);
  out.set(tail, head.length + mid.length);
  return out;
}

const hit = {
  refId: 'a1',
  title: '影片 简中',
  season: 1,
  episode: 1,
  language: 'zh',
  format: 'srt' as const,
  url: 'https://subs.test/a.srt',
  note: null,
};

beforeEach(async () => {
  h.fsAvailable.value = true;
  h.writeFails.value = false;
  h.deleteFails.value = false;
  h.shareAvailable.value = true;
  h.files.clear();
  for (const fn of [h.ensureDir, h.shareFile, h.readSidecar, h.fetchHit, h.writeTextFile, h.readTextFile, h.deleteFile]) fn.mockReset();
  h.writeTextFile.mockImplementation(async (path: string, text: string) => {
    if (h.writeFails.value) throw new AppError('E_STORAGE_QUOTA', ERROR_MESSAGES.E_STORAGE_QUOTA);
    h.files.set(path, text);
  });
  h.readTextFile.mockImplementation(async (path: string) => {
    const text = h.files.get(path);
    if (text === undefined) throw new AppError('E_FILE_MISSING', ERROR_MESSAGES.E_FILE_MISSING);
    return text;
  });
  h.deleteFile.mockImplementation(async (path: string) => {
    if (h.deleteFails.value) throw new AppError('E_UNKNOWN', ERROR_MESSAGES.E_UNKNOWN);
    h.files.delete(path);
  });
  h.shareFile.mockResolvedValue(undefined);
  vi.spyOn(logger, 'info').mockClear();
  vi.spyOn(logger, 'warn').mockClear();
  await resetAll();
});

import {
  cuesToTrack,
  deleteSaved,
  exportSubtitle,
  listSaved,
  loadFromLocalFile,
  loadFromOnlineHit,
  loadFromSidecar,
  readSavedText,
  safeFileName,
  savedTrackOf,
  saveTrack,
  subtitleWorkbenchService,
  workbenchBindingKey,
  workbenchTrackId,
} from '@/services/subtitleWorkbenchService';

describe('轨道身份（方案 §字幕轨道身份）', () => {
  it('id 带 revision、bindingKey 不带——改一版不会让用户记忆归零', () => {
    expect(workbenchTrackId('abc123', 1)).toBe('ai:abc123:r1');
    expect(workbenchTrackId('abc123', 2)).toBe('ai:abc123:r2');
    expect(workbenchBindingKey('abc123')).toBe('ai:abc123');
  });

  it('负的与小数 revision 都收进整数档，不写出 r-1 这种没人认的键', () => {
    expect(workbenchTrackId('h', -3)).toBe('ai:h:r0');
    expect(workbenchTrackId('h', 2.9)).toBe('ai:h:r2');
  });

  it('产物轨道是 VTT + source=ai，挂载面沿用既有的那一条', () => {
    const cues = [{ startSec: 1, endSec: 3, text: '甲' }];
    const hash = cueFingerprint(cues);
    const track = cuesToTrack(cues, { label: '译文字幕', lang: 'zh' });
    expect(track).toMatchObject({
      id: `ai:${hash}:r1`,
      label: '译文字幕',
      lang: 'zh',
      format: 'vtt',
      source: 'ai',
      encoding: 'utf-8',
      url: `inline:vtt/${hash}`,
      bindingKey: `ai:${hash}`,
    });
  });

  it('不传指纹时用内容指纹：同一内容换标签换语言都还是同一条轨', () => {
    const cues = [{ startSec: 0, endSec: 1, text: '稳定' }];
    expect(cuesToTrack(cues, { label: 'a', lang: 'zh' }).bindingKey).toBe(cuesToTrack(cues, { label: 'b', lang: 'en' }).bindingKey);
  });

  it('与侧车那套键互不撞车（ai: 前缀独占）', () => {
    const track = cuesToTrack([{ startSec: 0, endSec: 1, text: 'x' }], { label: 'a', lang: 'zh' });
    expect(track.id.startsWith('ai:')).toBe(true);
    expect(track.bindingKey ?? '').toMatch(/^ai:/);
    expect(track.id).not.toContain('sidecar:');
  });
});

describe('三条来源归一为同一份 cue', () => {
  it('本地 SRT：label 用文件名去掉扩展，来源是 local 且没有稳定修正键', async () => {
    const out = await loadFromLocalFile(subFile('漫长的季节.S01E01.zh.srt', SRT));
    expect(out.cues).toEqual([
      { startSec: 1, endSec: 3.5, text: '第一句' },
      { startSec: 4, endSec: 6, text: '第二句' },
    ]);
    expect(out).toMatchObject({
      format: 'srt',
      charset: 'utf-8',
      confident: true,
      styleLost: false,
      provider: 'local',
      sourceBindingKey: null,
      label: '漫长的季节.S01E01.zh',
    });
    expect(out.fingerprint).toBe(cueFingerprint(out.cues));
  });

  it('空正文与时间倒挂都不进结果，且丢掉的每条都记在账上', async () => {
    const messy =
      '1\n00:00:05,000 --> 00:00:01,000\n倒着来\n\n2\n00:00:06,000 --> 00:00:08,000\n   \n\n3\n00:00:09,000 --> 00:00:10,000\n留着\n';
    const out = await loadFromLocalFile(subFile('a.srt', messy));
    const raw = parseVtt(srtToVtt(messy));
    expect(out.cues.map((row) => row.text)).toEqual(['留着']);
    // 一条都不许"凭空消失"：留下的 + 三档丢弃数 = 解析出来的条数
    expect(out.cues.length + out.dropped.empty + out.dropped.nonFinite + out.dropped.inverted).toBe(raw.length);
  });

  it('GBK 字幕照解（编码识别不回归），手选编码能盖过判定', async () => {
    const out = await loadFromLocalFile(subFile('a.srt', gbkSrt()));
    expect(out.charset).toBe('gb18030');
    expect(out.confident).toBe(true);
    expect(out.cues[0].text).toBe('中文');

    const forced = await loadFromLocalFile(subFile('a.srt', gbkSrt()), 'big5');
    expect(forced.confident).toBe(true);
    expect(forced.cues[0].text).not.toBe('中文');
  });

  it('ASS 取对白并如实标"样式未还原"（决策 U5）', async () => {
    const out = await loadFromLocalFile(subFile('a.ass', ASS));
    expect(out.cues[0].text).toBe('居中台词');
    expect(out.styleLost).toBe(true);
    expect(out.format).toBe('ass');
  });

  it('位图字幕与不认识的扩展名在解码前就拒，别解出一片乱码当字幕', async () => {
    await expect(loadFromLocalFile(subFile('a.sub', SRT))).rejects.toThrow('.sub 是位图字幕');
    await expect(loadFromLocalFile(subFile('a.txt', SRT))).rejects.toThrow('只支持 .srt / .ass / .ssa / .vtt');
    expect(h.files.size).toBe(0);
  });

  it('"空文件"、"全是不合法 cue"、"认不出编码"三句话各说各的', async () => {
    await expect(loadFromLocalFile(subFile('a.vtt', 'WEBVTT\n\n'))).rejects.toThrow('这份 VTT 是空的');
    // 形状是对的（SRT 序号 + 时间轴），只是每条都站不住：这不能推给"编码不对"
    await expect(loadFromLocalFile(subFile('b.srt', '1\n00:00:05,000 --> 00:00:01,000\n倒着来\n'))).rejects.toThrow(
      '没有一条时间码和正文都成立的字幕',
    );
    await expect(loadFromLocalFile(subFile('a.srt', '这不是字幕\n也没有时间轴\n'))).rejects.toThrow('可能是编码不对');
  });

  it('侧车来源：修正键用 sidecar:<fileId>，并把 fileId/revision 带着走', async () => {
    h.readSidecar.mockResolvedValue({ text: SRT, format: 'srt', charset: 'utf-8', confident: true, evidence: 'strict' });
    const candidate = {
      fileId: 'f9',
      rootId: 'r1',
      relativePath: 'movie.zh.srt',
      documentId: null,
      name: 'movie.zh.srt',
      format: 'srt' as const,
      langHint: 'zh',
      size: 120,
      revision: 4,
      exactStem: false,
      tooLarge: false,
    };
    const out = await loadFromSidecar(candidate);
    expect(out).toMatchObject({ provider: 'local', sourceBindingKey: 'sidecar:f9', fileId: 'f9', revision: 4, label: 'movie.zh' });
    expect(out.cues).toHaveLength(2);
  });

  it('在线命中：来源标 online，标签用命中标题，不谎称是本地的东西', async () => {
    h.fetchHit.mockResolvedValue({ text: SRT, charset: 'utf-8', confident: true });
    const out = await loadFromOnlineHit(hit);
    expect(out).toMatchObject({ provider: 'online', label: '影片 简中', sourceBindingKey: null, format: 'srt' });
  });

  it('取文失败原样上抛，不在工作台这层换成一句"连不上"', async () => {
    h.fetchHit.mockRejectedValue(new Error('端点回了 404'));
    await expect(loadFromOnlineHit(hit)).rejects.toThrow('端点回了 404');
  });
});

describe('台账与私有目录落盘', () => {
  const cues = [
    { startSec: 1, endSec: 3, text: '甲' },
    { startSec: 4, endSec: 6, text: '乙' },
  ];

  it('原生：一次保存 = 一个私有目录文件 + 一行台账', async () => {
    const out = await saveTrack({ cues, language: 'ZH', label: '士兵突击 中文字幕' });
    expect(out.ok).toBe(true);
    expect(out.row).toMatchObject({ language: 'zh', cueCount: 2, provider: 'ai', revision: 1, targetLang: null });
    expect(out.row?.fileName?.startsWith(`${SUBTITLE_WORKBENCH_DIR}/`)).toBe(true);
    expect(h.files.get(out.row!.fileName!)).toContain('甲');
    expect(await listSaved()).toHaveLength(1);
  });

  it('Web 端没有私有目录：明说"只能导出"，且不写台账（否则下次点开是空的）', async () => {
    h.fsAvailable.value = false;
    const out = await saveTrack({ cues, language: 'zh', label: 'x' });
    expect(out).toMatchObject({ ok: false, row: null });
    expect(out.message).toContain('Web 端只能导出文件');
    expect(await listSaved()).toHaveLength(0);
    expect(h.writeTextFile).not.toHaveBeenCalled();
    expect(subtitleWorkbenchService.canSaveLocally()).toBe(false);
  });

  it('写文件失败 ⇒ 不留台账行，并把原因回出来', async () => {
    h.writeFails.value = true;
    const warn = vi.spyOn(logger, 'warn');
    const out = await saveTrack({ cues, language: 'zh', label: 'x' });
    expect(out).toMatchObject({ ok: false, row: null, message: '存储空间不足' });
    expect(await listSaved()).toHaveLength(0);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('甲');
  });

  it('同一份内容两种语言 ⇒ 两行共存（方案的"别互相覆盖"那条）', async () => {
    await saveTrack({ cues, language: 'zh', label: '中文版' });
    await saveTrack({ cues, language: 'en', label: 'English' });
    const rows = await listSaved();
    expect(rows.map((row) => row.language).sort()).toEqual(['en', 'zh']);
    expect(new Set(rows.map((row) => row.fileName)).size).toBe(2);
    expect(rows[0].contentHash).toBe(rows[1].contentHash);
  });

  it('同内容同语言重存 = 覆盖那一行，创建时刻保留', async () => {
    const first = await saveTrack({ cues, language: 'zh', label: '第一版' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const again = await saveTrack({ cues, language: 'zh', label: '改名了' });
    const rows = await listSaved();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label: '改名了', createdAt: first.row!.createdAt });
    expect(rows[0].updatedAt).toBeGreaterThanOrEqual(again.row!.createdAt);
  });

  it('台账有界：超过 100 行只留最新的 100', async () => {
    for (let i = 0; i < 103; i += 1) {
      await saveTrack({ cues: [{ startSec: i, endSec: i + 1, text: `第${i}句` }], language: `l${i}`, label: `x${i}` });
    }
    const rows = await listSaved();
    expect(rows).toHaveLength(100);
    expect(rows.some((row) => row.language === 'l102')).toBe(true);
    expect(await kvRepo.get<string[]>(KV_KEY_SUBTITLE_WORKBENCH_INDEX)).toHaveLength(100);
  });

  it('语言里的路径成分被抹掉，台账文件名永远留在字幕目录内', async () => {
    const out = await saveTrack({ cues, language: '../../etc', label: 'x' });
    const fileName = out.row!.fileName!;
    expect(fileName.startsWith(`${SUBTITLE_WORKBENCH_DIR}/`)).toBe(true);
    expect(fileName).not.toContain('..');
  });

  it('删除 = 行与文件同轮清掉，不留孤儿', async () => {
    const saved = await saveTrack({ cues, language: 'zh', label: 'x' });
    const result = await deleteSaved(saved.row!.contentHash, 'ZH');
    expect(result.ok).toBe(true);
    expect(await listSaved()).toHaveLength(0);
    expect(h.files.size).toBe(0);
    expect(h.deleteFile).toHaveBeenCalledWith(saved.row!.fileName);
  });

  it('文件删不掉也要把行清掉，并把"文件没删掉"说实话', async () => {
    const saved = await saveTrack({ cues, language: 'zh', label: 'x' });
    h.deleteFails.value = true;
    const result = await deleteSaved(saved.row!.contentHash, 'zh');
    expect(result.ok).toBe(true);
    expect(result.message).toContain('文件没删掉');
    expect(await listSaved()).toHaveLength(0);
  });

  it('台账里没有的条目不谎报成功', async () => {
    expect(await deleteSaved('没有这个指纹', 'zh')).toEqual({ ok: false, message: '台账里没有这一条' });
  });

  it('脏台账行读不出来就丢掉，不让一行半残数据毒掉整个列表', async () => {
    await kvRepo.set(KV_KEY_SUBTITLE_WORKBENCH_INDEX, [
      { contentHash: 'ok1', language: 'zh', label: '好的' },
      { contentHash: '', language: 'zh' },
      { contentHash: 'ok2', language: '' },
      null,
      '不是对象',
    ] as never);
    const rows = await listSaved();
    expect(rows.map((row) => row.contentHash)).toEqual(['ok1']);
    expect(rows[0]).toMatchObject({ revision: 1, provider: 'ai', cueCount: 0, label: '好的' });
  });

  it('保存之外不碰别的目录：所有写入都落在字幕目录内', async () => {
    await saveTrack({ cues, language: 'zh', label: 'x' });
    await saveTrack({ cues, language: 'ja', label: 'y', format: 'vtt' });
    await deleteSaved(cueFingerprint(cues), 'zh');
    expect(h.writeTextFile.mock.calls.length).toBeGreaterThan(0);
    expect(h.writeTextFile.mock.calls.every(([path]) => String(path).startsWith(`${SUBTITLE_WORKBENCH_DIR}/`))).toBe(true);
    expect(h.deleteFile.mock.calls.every(([path]) => String(path).startsWith(`${SUBTITLE_WORKBENCH_DIR}/`))).toBe(true);
  });
});

describe('读回与回挂', () => {
  const cues = [{ startSec: 1, endSec: 3, text: '甲' }];

  it('目录外的文件名一律不读（台账是 KV，可被旧数据或手工改动污染）', async () => {
    await expect(readSavedText('Android/data/x.srt')).rejects.toThrow('不在字幕目录内');
    h.fsAvailable.value = false;
    await expect(readSavedText(`${SUBTITLE_WORKBENCH_DIR}/a.srt`)).rejects.toThrow('没有本机字幕目录');
  });

  it('台账行 → 轨道时沿用行里的指纹与 revision，修正键不漂', async () => {
    const saved = await saveTrack({ cues, language: 'zh', label: 'x', revision: 3 });
    const { track, cues: back } = await savedTrackOf(saved.row!);
    expect(back[0].text).toBe('甲');
    expect(track.id).toBe(`ai:${saved.row!.contentHash}:r3`);
    expect(track.bindingKey).toBe(`ai:${saved.row!.contentHash}`);
    expect(track.source).toBe('ai');
  });

  it('没有文件名 / 文件读成空 / 文件不在，三种各有各的一句话', async () => {
    const saved = await saveTrack({ cues, language: 'zh', label: 'x' });
    await expect(savedTrackOf({ ...saved.row!, fileName: null })).rejects.toThrow('没有对应的本机文件');
    h.files.set(saved.row!.fileName!, 'WEBVTT\n\n');
    await expect(savedTrackOf(saved.row!)).rejects.toThrow('读不出内容');
    h.files.clear();
    await expect(savedTrackOf(saved.row!)).rejects.toThrow();
  });
});

describe('导出（原生分享 / Web 下载）', () => {
  const cues = [{ startSec: 1, endSec: 3, text: '甲' }];

  it('原生：写私有目录后交给系统分享面板，带上正确 mime', async () => {
    const out = await exportSubtitle(cues, { language: 'zh', label: '士兵突击', format: 'vtt' });
    expect(out.ok).toBe(true);
    expect(out.message).toContain('分享面板');
    const [arg] = h.shareFile.mock.calls[0];
    expect(arg).toMatchObject({ mime: 'text/vtt', title: 'PeanutMov 字幕' });
    expect(arg.path).toBe(`${SUBTITLE_WORKBENCH_DIR}/士兵突击.zh.vtt`);
  });

  it('没有分享面板仍算成功：文件确实在本机，别把"分享不出去"说成"没生成"', async () => {
    h.shareAvailable.value = false;
    const out = await exportSubtitle(cues, { language: 'zh', label: 'x', format: 'srt' });
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toContain('没有分享面板');
    expect(h.shareFile).not.toHaveBeenCalled();
    expect([...h.files.keys()][0]).toMatch(/\.zh\.srt$/);
  });

  it('分享那一步失败（含用户取消）不改写"已写到本机"这个事实', async () => {
    h.shareFile.mockRejectedValue(new AppError('E_UNKNOWN', '没有可用的应用'));
    const out = await exportSubtitle(cues, { language: 'zh', label: 'x', format: 'srt' });
    expect(out.ok).toBe(true);
    expect(out.message).toContain('分享没走通');
    expect(out.message).toContain('没有可用的应用');
  });

  it('写不进本机才是真失败', async () => {
    h.writeFails.value = true;
    const out = await exportSubtitle(cues, { language: 'zh', label: 'x', format: 'srt' });
    expect(out.ok).toBe(false);
    expect(out.message).toContain('没能写到本机');
    expect(h.shareFile).not.toHaveBeenCalled();
  });

  it('Web 端走浏览器下载，且对象 URL 延后释放（立刻 revoke 会让部分 WebView 取消下载）', async () => {
    vi.useFakeTimers();
    h.fsAvailable.value = false;
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:subtitle');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const realCreate = document.createElement.bind(document);
    // 只在 createElement 的回调里赋值，控制流分析看不到；用定身断言让类型保持在元素本身
    let anchor!: HTMLAnchorElement;
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = realCreate(tag) as HTMLElement;
      if (tag === 'a') {
        anchor = el as HTMLAnchorElement;
        el.click = () => undefined;
      }
      return el;
    });

    const out = await exportSubtitle(cues, { language: 'zh', label: 'x', format: 'vtt' });
    expect(out).toMatchObject({ ok: true, message: '已通过浏览器下载' });
    expect(anchor.download).toBe('x.zh.vtt');
    expect(create).toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(revoke).toHaveBeenCalledWith('blob:subtitle');
    expect(h.writeTextFile).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe('文件名安全化与导出面', () => {
  it('路径分隔符、保留字符与点号都换成空格，空串兜底成 subtitle', () => {
    expect(safeFileName(' ../../etc/passwd ')).toBe('etc passwd');
    expect(safeFileName('a*b?c"d|e')).toBe('a b c d e');
    expect(safeFileName('   ')).toBe('subtitle');
    expect(safeFileName('<i>带标记的片名</i>')).toBe('带标记的片名');
    expect(safeFileName('漫长的季节.第1集.S01E01')).toBe('漫长的季节 第1集 S01E01');
    expect(safeFileName('长'.repeat(200))).toHaveLength(60);
  });

  it('工作台对外只暴露这一层该有的东西（没有挂载、没有播放器状态）', () => {
    expect(Object.keys(subtitleWorkbenchService).sort()).toEqual([
      'canSaveLocally',
      'cuesToTrack',
      'deleteSaved',
      'exportSubtitle',
      'listSaved',
      'loadFromLocalFile',
      'loadFromOnlineHit',
      'loadFromSidecar',
      'readSavedText',
      'safeFileName',
      'saveTrack',
      'savedTrackOf',
      'workbenchBindingKey',
      'workbenchTrackId',
    ]);
  });
});
