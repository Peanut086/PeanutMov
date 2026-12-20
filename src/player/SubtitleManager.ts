/**
 * 字幕管理器（技术方案 9.2）
 *
 * - 轨道来源：`PlaybackSource.subtitles`（远程）+ 用户本地文件（`addLocal`）
 * - SRT 自动转 WebVTT 后解析为 cue 数组，**不依赖浏览器原生字幕渲染**
 * - `textAt(currentTime)` 用二分查找命中 cue；字偏移 `offsetSec` 只影响查找基准
 * - 失败不阻断播放：抛 `AppError('E_PARSE')` 由上层 Toast 提示（AC-46）
 * - 加载失败的轨道 id 记入 `failed` 集合，供字幕面板标记「不可用」（AC-46）；
 *   切集/切线路（`setTracks` 中 id 对应 url 变化）或重试成功即清除。
 * - 同一条 id 的地址变了，**这份字幕的所有会话状态一起作废**（MD-04 批次 C/D）：已解析的 cues、
 *   失败标记、手选字符集、独立偏移都算在内。缓存只认 id 的话，上游复用 id 就会让新一集顶着
 *   上一集的字幕——这种错比字幕没挂上更难被发现。
 * - 编码修正（MD-04 批次 D）：用户手选的字符集优先于 BOM 与一切探测，改档位等于重解重载。
 *   探测结论（含「没把握」那档）随 `getTracks()` 一起交出去，面板才答得出"凭什么说是 GBK"。
 */
import type { SubtitleCharsetState, SubtitleFormat, SubtitleTrack } from '@/types';
import { AppError, httpStatusToErrorCode } from '@/shared/errors';

import { parseVtt, srtToVtt, type ParsedCue } from '@/player/SrtConverter';
import { parseAss } from '@/player/AssConverter';
import type { AssDocument } from '@/player/assTypes';
import {
  convertAss,
  decodeSubtitleBytes,
  subtitleFormatOfName,
  type SubtitleCharset,
  type SubtitleDecodeEvidence,
} from '@/player/subtitleCodec';

export interface SubtitleManagerOptions {
  /**
   * 拉取远程字幕内容（默认用 fetch；可注入便于测试）。MD-04 起允许返回 `ass`，
   * 第二个参数是用户手选的字符集（`null` = 自动）；注入方不用它也不影响既有调用。
   *
   * 注入方自己解了码（侧车走 `localSubtitleService`）就把结论一并交上来：`charset` 缺省
   * 表示「我不知道」，面板据此说「编码未确认」而不是替它编一个 UTF-8。
   */
  fetchText?: (
    track: SubtitleTrack,
    charset: SubtitleCharset | null,
  ) => Promise<{
    text: string;
    format: SubtitleFormat;
    charset?: SubtitleCharset;
    confident?: boolean;
    evidence?: SubtitleDecodeEvidence;
  }>;
}

interface LoadedTrack {
  track: SubtitleTrack;
  cues: ParsedCue[];
  /** 解码实际采用的字符集（手选档也走这一格，面板据此区分"自动"与"你指定的"） */
  charset: SubtitleCharset;
  /** 自动判定的置信度；`false` = 兜底解码，界面要说「编码未能确认」 */
  confident: boolean;
  /** 结论依据，用于回答「凭什么说是这个编码」（`SubtitleDecodeResult.evidence`） */
  evidence: 'user' | 'bom' | 'nul' | 'strict' | 'fallback';
  /** ASS 降级挂载且该条含还原不了的样式；结构化渲染接管后恒为 `false` */
  styleLost: boolean;
  /**
   * ASS 结构化文档（决策 Y4）：非 `null` 时渲染层按样式表与覆盖标签画图。
   * 与 `cues` 并存而非替代——纯文本通道仍要工作（aria 播报、字幕偏移面板、非 ASS 轨同源）。
   */
  ass: AssDocument | null;
}

/**
 * ASS 文本能否走结构化渲染（决策 Y4）：一个事件都解不出来就退回降级挂载。
 *
 * 同一份内容解两次是有意的：`parseAss` 保留样式表、覆盖标签与定位，供渲染层逐帧求值；
 * `convertAss` 摊平成 VTT，喂 `textAt` 的纯文本通道。前者只在解出事件时才采纳，坏文件
 * 仍由后者的既有判空逻辑报错，不会因为多了条路径而把「解不出来」变成静默空白。
 */
function attachableAssDoc(content: string): AssDocument | null {
  const doc = parseAss(content);
  return doc.cues.length > 0 ? doc : null;
}

export class SubtitleManager {
  private loaded = new Map<string, LoadedTrack>();
  private tracks: SubtitleTrack[] = [];
  private activeId: string | null = null;
  /**
   * 双语副轨（X11）：与主轨共用同一套懒加载、编码修正与独立偏移（都按 id 存），只是**不参与
   * 面板的「当前字幕修正」**，也永不与主轨同一条——同一份字幕画两遍不是双语。
   */
  private secondaryId: string | null = null;
  private offsetSec = 0;
  private lastText = '';
  /** 加载失败的轨道 id（AC-46）：面板据此标记「不可用」 */
  private failed = new Set<string>();
  /** 用户手选的字符集（MD-04 批次 D），按会话内轨 id 存；持久化由上层按 `bindingKey` 负责 */
  private charsets = new Map<string, SubtitleCharset>();
  /** 单条轨道的独立偏移（MD-04 批次 D），同样按会话内轨 id 存，落盘键归上层 */
  private trackOffsets = new Map<string, number>();

  constructor(private readonly options: SubtitleManagerOptions = {}) {}

  setTracks(tracks: SubtitleTrack[]): void {
    const previous = new Map(this.tracks.map((t) => [t.id, t.url]));
    this.tracks = [...tracks];
    // 「这一条已经不是刚才那条」的判据只算一次：轨道没了，或同 id 换了地址（切集/换线路重载）。
    // 地址变了就必须连下手选编码与独立偏移一起作废——那份结论是关于旧字节的，留着就是拿上一集
    // 的判断解这一集（比字幕串集更难查，因为界面写着"你指定的 GB18030"）。
    const stale = new Set<string>();
    for (const id of new Set([
      ...this.loaded.keys(),
      ...this.failed,
      ...this.charsets.keys(),
      ...this.trackOffsets.keys(),
    ])) {
      const next = this.tracks.find((t) => t.id === id);
      const before = previous.get(id);
      if (!next || (before !== undefined && before !== next.url)) stale.add(id);
    }
    for (const id of stale) {
      this.loaded.delete(id);
      this.failed.delete(id);
      this.charsets.delete(id);
      this.trackOffsets.delete(id);
      // 宁可不显示，也不显示错的：激活的轨失效时连激活态一起清，让面板回到「未选择」，
      // 而不是顶着一个不再会有文本的名字。
      if (this.activeId === id) {
        this.activeId = null;
        this.lastText = '';
      }
      if (this.secondaryId === id) this.secondaryId = null;
    }
    if (this.activeId && !this.tracks.some((t) => t.id === this.activeId)) {
      this.activeId = null;
      this.lastText = '';
    }
    if (this.secondaryId && !this.tracks.some((t) => t.id === this.secondaryId)) {
      this.secondaryId = null;
    }
  }

  /**
   * 轨道列表 + 面板要读的实况投影（MD-04 批次 D）：解析过的轨带上编码结论（含「没把握」那档）
   * 与样式丢失情况，每条都带上当前**生效**的偏移（独立档优先、回落全局）。
   * 没解析过的轨，编码那两格留空——面板要说「还没读」，不能编一个结论；偏移不依赖解析结果。
   */
  getTracks(): SubtitleTrack[] {
    return this.tracks.map((track) => {
      const offsetSec = this.effectiveOffset(track.id);
      const trackOffsetSec = this.trackOffsets.get(track.id);
      const state = this.getCharsetState(track.id);
      if (!state) return { ...track, offsetSec, trackOffsetSec };
      return {
        ...track,
        offsetSec,
        charsetState: state,
        // 结论站得住才占 `encoding`（宁缺毋滥，口径同决策 X5）；没把握那档由 `charsetState` 说
        encoding: state.confident ? state.charset : undefined,
        styleLost: this.loaded.get(track.id)?.styleLost ?? track.styleLost,
      };
    });
  }

  /**
   * 某条轨道的编码结论（面板的「当前编码 / 未确认 / 你指定的」那一行）。
   * 未加载过返回 null：那时确实还不知道，而不是知道但答案是 UTF-8。
   */
  getCharsetState(id: string): SubtitleCharsetState | null {
    const entry = this.loaded.get(id);
    if (!entry) return null;
    return {
      charset: entry.charset,
      confident: entry.confident,
      evidence: entry.evidence,
      manual: entry.evidence === 'user',
    };
  }

  /** 用户为某条轨道手选过的字符集（未选过 = null = 自动档） */
  getCharsetOverride(id: string): SubtitleCharset | null {
    return this.charsets.get(id) ?? null;
  }

  /**
   * 指定 / 还原某条轨道的字符集（MD-04 批次 D 的「编码修正」）。
   *
   * 改档即重解：旧 cues 是拿别的字符集解出来的，留着就是把乱码继续播下去。当前正显示这条
   * 时立即重载，让改动看得见。
   *
   * **解不动时撤销这一档并退回自动探测**：留着它，面板的「重试」与下次重进播放页都会再撞同一次
   * 失败，而唯一能改档的入口正在这次失败里被关掉（没有激活轨就没有修正区）——一次点错的代价就成了
   * 「字幕永久消失，除非退出播放页」。撤销后补一次自动重载，本来能显示的字幕不该被这次试错带走。
   */
  async setCharset(id: string, charset: SubtitleCharset | null): Promise<void> {
    if (charset === null) this.charsets.delete(id);
    else this.charsets.set(id, charset);
    this.loaded.delete(id);
    if (this.activeId !== id) return;
    this.activeId = null;
    this.lastText = '';
    try {
      await this.setActive(id);
    } catch (e) {
      if (charset === null) throw e;
      this.charsets.delete(id);
      let restored = false;
      try {
        await this.setActive(id);
        restored = true;
      } catch {
        // 自动档也解不动：那就是这份字节本身的问题，留手选那一次的判词（更具体）
      }
      if (e instanceof Error && restored) e.message = `${e.message}；已回到自动探测`;
      throw e;
    }
  }

  /** 加载失败的轨道 id 集合（AC-46，供字幕面板标记「不可用」） */
  get failedTrackIds(): ReadonlySet<string> {
    return new Set(this.failed);
  }

  /** 加载失败的轨道 id 列表（数组视图，便于直接作为 props 传入） */
  getFailedIds(): string[] {
    return [...this.failed];
  }

  isFailed(id: string): boolean {
    return this.failed.has(id);
  }

  getActiveId(): string | null {
    return this.activeId;
  }

  /**
   * 生效的副轨 id。副轨**依附主轨**（X11）：主轨是「关闭」时这里恒为 `null`。
   *
   * 收在一个读口而不是每条写口去补联动，是因为能让主轨消失的路径不止一条（`setTracks`
   * 的失效判定、编码修正重解失败的回滚、面板上的「关闭字幕」）。散落判断迟早漏一条，
   * 漏出来的就是「主轨关了、画面顶上还飘着一行字，而面板已经没有入口能关它」。
   */
  getSecondaryId(): string | null {
    return this.activeId ? this.secondaryId : null;
  }

  setOffset(offsetSec: number): void {
    this.offsetSec = Number.isFinite(offsetSec) ? offsetSec : 0;
    this.lastText = '';
  }

  /**
   * 单条轨道的独立偏移（MD-04 批次 D）：`null` = 跟随全局。
   * 全局档位是「看什么都差 0.5s」，独立档是「这一条字幕整片早了 40s」——外挂字幕常见的是后者，
   * 拿全局档去修会把别的轨一起带偏。
   */
  setTrackOffset(id: string, offsetSec: number | null): void {
    if (offsetSec === null || !Number.isFinite(offsetSec)) this.trackOffsets.delete(id);
    else this.trackOffsets.set(id, offsetSec);
    this.lastText = '';
  }

  /** 该轨当前生效的偏移：独立档优先，没有则回落到全局值 */
  effectiveOffset(id: string | null): number {
    if (!id) return this.offsetSec;
    return this.trackOffsets.get(id) ?? this.offsetSec;
  }

  getOffset(): number {
    return this.offsetSec;
  }

  /**
   * 切换字幕轨道；`null` 表示关闭。
   * 首次使用某轨道时才拉取并解析，避免起播时串行等待。
   */
  async setActive(id: string | null): Promise<void> {
    if (id === null) {
      this.activeId = null;
      this.lastText = '';
      return;
    }
    const track = this.tracks.find((t) => t.id === id);
    if (!track) throw new AppError('E_NOT_FOUND', '字幕轨道不存在');
    await this.ensureLoaded(track);
    this.activeId = id;
    // 主轨换成原来那条副轨：同一份字幕不该同时占画面上下两个条带
    if (this.secondaryId === id) this.secondaryId = null;
    this.lastText = '';
  }

  /**
   * 双语副轨（X11）：`null` = 关闭。与主轨同一套懒加载，所以第二次选中同一条不再重新拉取。
   *
   * 三种情况都按「关闭副轨」处理而不报错：没主轨（副轨依附主轨）、选的就是主轨那条
   * （同一份字幕画两遍不是双语）、`null`。面板本来就不会给出这两种入口，这里只是不让
   * 状态机收到越界的选择。
   */
  async setSecondary(id: string | null): Promise<void> {
    if (id === null || id === this.activeId || !this.activeId) {
      this.secondaryId = null;
      return;
    }
    const track = this.tracks.find((t) => t.id === id);
    if (!track) throw new AppError('E_NOT_FOUND', '字幕轨道不存在');
    await this.ensureLoaded(track);
    this.secondaryId = id;
  }

  /** 首次使用某条轨时才拉取并解析；失败记入 `failed` 供面板标记「不可用」（AC-46） */
  private async ensureLoaded(track: SubtitleTrack): Promise<void> {
    if (this.loaded.has(track.id)) return;
    let loaded: LoadedTrack;
    try {
      loaded = await this.loadTrack(track);
    } catch (e) {
      // 记录失败轨道供面板标记「不可用」，再把错误交给上层 Toast（播放不中断）
      this.failed.add(track.id);
      throw e;
    }
    this.failed.delete(track.id);
    this.loaded.set(track.id, loaded);
  }

  /**
   * 重试加载一条失败轨道（AC-46）：成功后从失败集合移除并可立即激活。
   * 非失败轨道调用时等价于 `setActive`（已加载则直接激活）。
   */
  async retry(id: string): Promise<void> {
    this.failed.delete(id);
    this.loaded.delete(id);
    await this.setActive(id);
  }

  /**
   * 新增本地字幕文件（拖入/文件选择）；自动设为激活轨道。
   *
   * 认 `.srt / .vtt / .ass / .ssa`（MD-04 批次 D 起 ASS 也能挂）；`.sub` 是 VobSub 位图字幕，
   * 本层解不了，**如实报错**而不是硬当文本解出 0 条再判用户文件坏了。
   * `charset` 是用户的编码修正，优先于 BOM 与探测（同一口径贯穿远程轨与本地轨）。
   */
  async addLocal(file: File, label?: string, charset?: SubtitleCharset | null): Promise<SubtitleTrack> {
    const format = subtitleFormatOfName(file.name);
    if (!format) {
      throw new AppError('E_PARSE', '只支持 .srt / .ass / .ssa / .vtt 字幕文件');
    }
    if (format === 'sub') {
      throw new AppError('E_PARSE', '.sub 是位图字幕（VobSub），本播放器暂不能挂载');
    }
    const decoded = decodeSubtitleBytes(await file.arrayBuffer(), charset ?? null);
    const ass = format === 'ass' ? attachableAssDoc(decoded.text) : null;
    const converted = format === 'ass' ? convertAss(decoded.text) : null;
    const text = converted
      ? converted.vtt
      : format === 'srt'
        ? srtToVtt(decoded.text)
        : decoded.text;
    const cues = parseVtt(text);
    if (cues.length === 0 && !ass) {
      throw new AppError('E_PARSE', emptyParseHint(format, decoded.confident, decoded.evidence === 'user'));
    }

    const id = `local:${Date.now()}`;
    const track: SubtitleTrack = {
      id,
      label: label ?? file.name.replace(/\.(srt|vtt|ass|ssa)$/i, ''),
      lang: guessLang(file.name),
      url: `blob:local/${id}`,
      format,
      source: 'local',
    };
    this.tracks = [...this.tracks, track];
    this.loaded.set(id, {
      track,
      cues,
      charset: decoded.charset,
      confident: decoded.confident,
      evidence: decoded.evidence,
      styleLost: ass ? false : (converted?.styleLost ?? false),
      ass,
    });
    this.activeId = id;
    this.lastText = '';
    // 交回投影后的那条（带编码结论与生效偏移），而不是裸元数据——调用方拿到的和面板看到的是同一份
    return this.getTracks().find((t) => t.id === id) ?? track;
  }

  /**
   * 返回当前时刻应显示的字幕文本（无则空串）。
   * `id` 缺省主轨；双语副轨显式传自己的 id（X11）——偏移仍按各自那条生效，
   * 所以记忆里存过独立档的副轨不会因为不是主轨就丢掉修正。
   */
  textAt(currentTimeSec: number, id: string | null = this.activeId): string {
    if (!id) return '';
    const entry = this.loaded.get(id);
    if (!entry || entry.cues.length === 0) return '';
    const t = currentTimeSec + this.effectiveOffset(id);
    const idx = findCueIndex(entry.cues, t);
    const text = idx >= 0 ? (entry.cues[idx]?.text ?? '') : '';
    if (text !== this.lastText) this.lastText = text;
    return text;
  }

  /** 当前激活轨道的 cue 列表（测试/调试用） */
  getCues(id: string = this.activeId ?? ''): ParsedCue[] {
    return [...(this.loaded.get(id)?.cues ?? [])];
  }

  /**
   * 当前激活轨道的 ASS 文档；`null` 表示该轨走纯文本通道（决策 Y4）。
   *
   * 交给渲染层的是整份文档而不是"当前这一帧的样式"：`\t` 补间和 `\kf` 卡拉 OK 要按帧求值，
   * 而 `subtitlechange` 只在文本变化时发——用事件驱动动画，字不变的那段就冻住了。
   */
  getActiveAssDoc(): AssDocument | null {
    return this.activeId ? (this.loaded.get(this.activeId)?.ass ?? null) : null;
  }

  clear(): void {
    this.loaded.clear();
    this.tracks = [];
    this.activeId = null;
    this.secondaryId = null;
    this.lastText = '';
    this.offsetSec = 0;
    this.failed.clear();
    this.charsets.clear();
    this.trackOffsets.clear();
  }

  private async loadTrack(track: SubtitleTrack): Promise<LoadedTrack> {
    let content: string;
    let format: SubtitleFormat;
    let charset: SubtitleCharset;
    let confident = true;
    let evidence: LoadedTrack['evidence'] = 'user';
    const override = this.charsets.get(track.id) ?? null;
    try {
      if (this.options.fetchText) {
        const result = await this.options.fetchText(track, override);
        content = result.text;
        format = result.format;
        // 注入方自己解好了码（本地侧车走 `localSubtitleService`），字符集结论以它报的为准；
        // 它什么都没说时按「自动档、未确认」处理，面板才不会把未知说成 UTF-8。
        charset = result.charset ?? track.encoding ?? override ?? 'utf-8';
        confident = result.charset != null ? result.confident !== false : track.encoding != null;
        evidence = override ? 'user' : result.evidence ?? (confident ? 'strict' : 'fallback');
      } else {
        const res = await fetch(track.url);
        if (!res.ok) {
          throw new AppError(httpStatusToErrorCode(res.status), `字幕加载失败(${res.status})`, {
            httpStatus: res.status,
          });
        }
        const buffer = await res.arrayBuffer();
        const decoded = decodeSubtitleBytes(buffer, override);
        content = decoded.text;
        charset = decoded.charset;
        confident = decoded.confident;
        evidence = decoded.evidence;
        format = track.format;
      }
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('E_NETWORK', '字幕加载失败，可稍后重试', { detail: String(e) });
    }

    const ass = format === 'ass' ? attachableAssDoc(content) : null;
    const converted = format === 'ass' ? convertAss(content) : null;
    const vtt = converted
      ? converted.vtt
      : format === 'srt'
        ? srtToVtt(content)
        : content;
    const cues = parseVtt(vtt);
    if (cues.length === 0 && !ass) {
      throw new AppError('E_PARSE', emptyParseHint(format, confident, evidence === 'user'));
    }
    return {
      track,
      cues,
      charset,
      confident,
      evidence,
      styleLost: ass ? false : (converted?.styleLost ?? false),
      ass,
    };
  }
}

/**
 * 解出 0 条时的分档文案（MD-04 验收第 1 条）：
 * - 编码没把握 → 说「编码未确认」并给出手动指定的出路。把"我不确定"说成"你的文件坏了"，
 *   用户就会去重下字幕，而真正该点的开关就在面板上；
 * - 用户已经手选过编码 → 别再让他"去指定编码"，要说清是这个档位对不上（换一档或确认文件）；
 * - ASS 且编码有结论 → 多半是纯特效字幕（只有 `\pos` 卡拉 OK，没有对白）；
 * - 其余才是真的内容无法解析。
 */
function emptyParseHint(
  format: SubtitleFormat,
  confident: boolean,
  manual: boolean,
): string {
  if (!confident) return '编码未能确认，字幕解析不出来；请在面板手动指定编码再试';
  if (manual) return '按你指定的编码没解出对白，请换一个编码试试，或确认文件是否为字幕';
  return format === 'ass'
    ? 'ASS 字幕未解析到对白，可能是特效字幕或编码未确认'
    : '字幕内容无法解析';
}

/**
 * 二分查找：返回 `time` 落在哪个 cue（`startSec <= t < endSec`），未命中返回 -1。
 * cues 需按 startSec 升序（`parseVtt` 已排序）。
 */
export function findCueIndex(cues: ParsedCue[], time: number): number {
  if (cues.length === 0) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (!cue) break;
    if (cue.startSec <= time) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate < 0) return -1;
  const hit = cues[candidate];
  if (!hit) return -1;
  return time < hit.endSec ? candidate : -1;
}

function guessLang(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.includes('zh') || lower.includes('chs') || lower.includes('cht') || lower.includes('中')) return 'zh';
  if (lower.includes('en')) return 'en';
  if (lower.includes('ja') || lower.includes('jp')) return 'ja';
  return 'und';
}
