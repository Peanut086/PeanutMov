/**
 * 字幕字节 → 文本的编码判定，以及 ASS/SSA → WebVTT 的降级转换（MD-04 批次 A）
 *
 * 与 `SrtConverter` 的分工要说清：那一份管「文本 → cue」，这一份管「字节 → 文本」和
 * 「ASS 文本 → VTT 文本」。依赖方向只能是 SrtConverter → 本文件（它的 `decodeSubtitle`
 * 委托到这里），反过来就成了循环引用，所以本文件**自带**换行归一而不 import 那边。
 *
 * 三条硬口径：
 * 1. **宁说「认不出」不说「坏文件」**。判定失败时照样返回可用文本（宽容兜底），但
 *    `confident: false`，界面据此念「编码未能确认，可手动指定」而不是「内容无法解析」——
 *    后者会把一份编码没认出来的字幕说成用户的文件坏了（MD-04 验收第 1 条）。
 * 2. **UTF-16 必须在 UTF-8 之前被判掉**。UTF-16LE 的 ASCII 段（`30 00 30 00 …`）是
 *    **合法 UTF-8**，严格校验会成功并产出夹着 `\u0000` 的假文本；旧实现因此把 UTF-16
 *    字幕读成「0 条字幕」。这里先按 BOM、再按 NUL 分布判 UTF-16。
 * 3. **GB18030 排在 UTF-8 之后**（它对任意字节几乎都能严格成功，先试会把 UTF-8 判成中文），
 *    并且每一档都要过「结构命中」这一关——见 `SUBTITLE_MARKERS`。
 */

/** 判定得出 / 可手动指定的字符集 */
export type SubtitleCharset = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'gbk' | 'big5';

/** 判定依据：手选 / BOM / NUL 分布 / 严格解码命中 / 兜底 */
export type SubtitleDecodeEvidence = 'user' | 'bom' | 'nul' | 'strict' | 'fallback';

export interface SubtitleDecodeResult {
  text: string;
  /** 最终采用的字符集；`confident` 为假时它只是「兜底用的那一个」，不是结论 */
  charset: SubtitleCharset;
  /** 结论是否站得住：BOM / 用户指定 / 严格解码且结构命中 才为真 */
  confident: boolean;
  /** 判定依据，界面用它回答「凭什么说是 GB18030」 */
  evidence: SubtitleDecodeEvidence;
}

/**
 * 字幕文件必然含的结构锚点。这一条不是锦上添花：UTF-8 严格解码成功却找不到锚点，说明这份
 * 字节根本不是按 UTF-8 写的（典型是中文密集的 UTF-16，NUL 分布那条判不出来），于是换下一个
 * 字符集再判。锚点都是 ASCII，**任何正确的解码都必须把它们原样露出来**；ASS 用不上 `-->`，
 * 所以它的 `Dialogue:` / `[Events]` 也在列——否则一份 GBK 的 ASS 会被冤枉成「编码未确认」。
 */
const SUBTITLE_MARKERS = ['-->', 'Dialogue:', '[Events]'] as const;

/** NUL 分布探测最多看前多少个字节（字幕开头必有时间轴行，取样够判且代价恒定） */
const NUL_PROBE_BYTES = 4096;
/** 某个奇偶位上 NUL 的占比阈值：低于它就不敢断言 UTF-16 */
const NUL_RATIO = 0.4;

/**
 * `TextDecoder` 是否支持某字符集（构造即知，结果缓存，避免每次解码都试错）。
 *
 * 同时是字幕面板「可手选档位」的唯一判据（MD-04 批次 D）：探测候选与界面能给的档位必须
 * 同一口径，否则面板会列出一个选了照样乱码的选项。
 */
const supportCache = new Map<string, boolean>();

export function charsetSupported(label: string): boolean {
  const cached = supportCache.get(label);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    new TextDecoder(label);
    ok = true;
  } catch {
    ok = false;
  }
  supportCache.set(label, ok);
  return ok;
}

function decodeWith(bytes: Uint8Array, label: string, fatal: boolean): string | null {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    return null;
  }
}

function hasMarker(text: string): boolean {
  return SUBTITLE_MARKERS.some((marker) => text.includes(marker));
}

/** 换行归一（自带，理由见文件头） */
function normalizeNewlines(input: string): string {
  return input.replace(/\r\n?/g, '\n');
}

/** 按 BOM 判定字符集并返回**去掉 BOM 之后**的字节切片 */
function bomHit(bytes: Uint8Array): { charset: SubtitleCharset; offset: number } | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { charset: 'utf-8', offset: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { charset: 'utf-16le', offset: 2 };
  }
  // UTF-32LE 的 BOM 前两字节与 UTF-16LE 相同。UTF-32 的字幕在实践里罕见，而按 UTF-16 解
  // 一定会在结构命中这一关露馅（时间轴行解不出 ASCII），所以这里不必为它加判分支。
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { charset: 'utf-16be', offset: 2 };
  }
  return null;
}

/**
 * 无 BOM 的 UTF-16：ASCII 段会把一半的字节变成 `0x00`，看奇偶位的 NUL 占比即可定性。
 * 返回 null = 判不出来（纯中文 UTF-16 确实判不出，那种靠结构命中兜）。
 */
function nulPattern(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (bytes.length < 16 || bytes.length % 2 !== 0) return null;
  const limit = Math.min(bytes.length, NUL_PROBE_BYTES) - (Math.min(bytes.length, NUL_PROBE_BYTES) % 2);
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < limit; i += 2) {
    if (bytes[i] === 0) evenZero += 1;
    if (bytes[i + 1] === 0) oddZero += 1;
  }
  const pairs = limit / 2;
  if (pairs === 0) return null;
  // 两侧都高 = 大量 NUL 但方向不明（UTF-16 中文 + 空行），不敢断言，交给结构命中那一关
  if (evenZero / pairs >= NUL_RATIO && evenZero > oddZero) return 'utf-16be';
  if (oddZero / pairs >= NUL_RATIO && oddZero > evenZero) return 'utf-16le';
  return null;
}

/** 按用户指定的字符集解码（宽容：他都这么说了，就照他说的解，不再判可信度） */
function decodeAs(bytes: Uint8Array, charset: SubtitleCharset): string | null {
  if (charset === 'gb18030' && !charsetSupported('gb18030')) {
    return decodeWith(bytes, 'gbk', false) ?? decodeWith(bytes, 'utf-8', false);
  }
  return decodeWith(bytes, charset, false);
}

/**
 * 字节 → 字幕文本。
 *
 * `override` 是用户在面板里手选的编码（MD-04 批次 D），**优先于 BOM 与一切探测**：
 * 那是一次明确表态，比文件头三字节更接近他的意图，而「带 UTF-8 BOM 但正文混 GBK」的
 * 坏文件在实测里确实存在。BOM 只在自动档里生效。
 */
export function decodeSubtitleBytes(
  input: ArrayBuffer | Uint8Array,
  override?: SubtitleCharset | null,
): SubtitleDecodeResult {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bom = bomHit(bytes);
  // 后续解码一律按「剥掉 BOM 的正文」进行：BOM 是声明不是内容，留着它按别的字符集解会让
  // 双字节家族的配对整体错位一位（GBK 实测如此）——用户明明选对了编码却满屏乱码，比不剥更糟。
  const body = bom ? bytes.subarray(bom.offset) : bytes;

  if (override) {
    const text = decodeAs(body, override);
    if (text !== null) return { text, charset: override, confident: true, evidence: 'user' };
  }

  if (bom) {
    // BOM 是文件自己的声明，这里按**严格**解码验收：解得动且露出字幕结构，声明才算成立。
    const strict = decodeWith(body, bom.charset, true);
    if (strict !== null && hasMarker(strict)) {
      return { text: strict, charset: bom.charset, confident: true, evidence: 'bom' };
    }
    // 声明与内容对不上（实测存在「带 UTF-8 BOM 但正文混 GBK」的坏文件）时**不去猜别的字符集**：
    // GB18030 对这种字节流几乎总能严格解动，猜出来就是把文件的自我声明改成另一个结论。
    // 直接落兜底，让界面如实说「编码未能确认，可手动指定」，手动档位才是这类文件的正解。
  } else {
    const nul = nulPattern(bytes);
    if (nul) {
      const text = decodeWith(bytes, nul, false);
      if (text !== null && hasMarker(text)) {
        return { text, charset: nul, confident: true, evidence: 'nul' };
      }
    }

    // 探测列：严格按序，且必须「严格解码成功 + 露出结构锚点」才算结论。
    // gb18030 排最后正是这个原因——它几乎对任意字节都能严格成功，先试等于把 UTF-8 让给它。
    const candidates: SubtitleCharset[] = charsetSupported('gb18030')
      ? ['utf-8', 'utf-16le', 'utf-16be', 'gb18030']
      : ['utf-8', 'utf-16le', 'utf-16be', 'gbk'];
    for (const charset of candidates) {
      const strict = decodeWith(bytes, charset, true);
      if (strict !== null && hasMarker(strict)) {
        return { text: strict, charset, confident: true, evidence: 'strict' };
      }
    }
  }

  // 一路都没命中：可能真是字幕但编码不在这几档里，也可能压根不是字幕文件。
  // 两种情况都不该把「我不知道」说成「你的文件坏了」，所以给兜底文本 + confident: false。
  const utf8 = decodeWith(body, 'utf-8', true);
  if (utf8 !== null) return { text: utf8, charset: 'utf-8', confident: false, evidence: 'fallback' };
  const gbkLabel = charsetSupported('gb18030') ? 'gb18030' : 'gbk';
  const gbk = decodeWith(body, gbkLabel, true);
  if (gbk !== null) {
    return {
      text: gbk,
      charset: gbkLabel === 'gb18030' ? 'gb18030' : 'gbk',
      confident: false,
      evidence: 'fallback',
    };
  }
  return {
    text: new TextDecoder('utf-8', { fatal: false }).decode(body),
    charset: 'utf-8',
    confident: false,
    evidence: 'fallback',
  };
}

/* ---------------- ASS / SSA ---------------- */

export type SubtitleFileFormat = 'srt' | 'vtt' | 'ass' | 'sub';

/** 按文件名认格式；`sub` 是位图字幕（VobSub），本批只认不解析 */
export function subtitleFormatOfName(name: string): SubtitleFileFormat | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.srt')) return 'srt';
  if (lower.endsWith('.vtt')) return 'vtt';
  if (lower.endsWith('.ass') || lower.endsWith('.ssa')) return 'ass';
  if (lower.endsWith('.sub')) return 'sub';
  return null;
}

/**
 * 事件行的列位置（V4+ 默认序：Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text）。
 *
 * 时间轴**必须按列名查**，不能拿 `Text` 往前数两列：默认列序里 `Start`/`End` 在 1/2，
 * 而 `Text` 在 9，数两列取到的是 `MarginV`/`Effect`（常量 `0`）——那样每行的时间都判非法，
 * 整份 ASS 会变成 0 条字幕，而且失败得很安静。文件自带 `Format:` 时以它的列名为准，
 * 查不到才退回默认位置（有些残缺文件只声明前面几列）。
 */
interface AssEventCols {
  start: number;
  end: number;
  text: number;
  fieldCount: number;
}

const DEFAULT_COLS: AssEventCols = { start: 1, end: 2, text: 9, fieldCount: 10 };

function colsOfFormat(list: string[]): AssEventCols {
  const lower = list.map((f) => f.trim().toLowerCase());
  const start = lower.indexOf('start');
  const end = lower.indexOf('end');
  const text = lower.indexOf('text');
  return {
    start: start >= 0 ? start : DEFAULT_COLS.start,
    end: end >= 0 ? end : DEFAULT_COLS.end,
    // 没声明 Text 就取最后一列：ASS 的作者习惯把正文放末尾，比按默认下标瞎猜更接近实况
    text: text >= 0 ? text : Math.max(0, list.length - 1),
    fieldCount: list.length,
  };
}

/** 只保留粗体/斜体/下划线三样，其余覆盖标签一律视为「样式能力丢失」 */
const KEPT_TAGS = new Set(['b', 'i', 'u']);

function tagNamesOf(chunk: string): string[] {
  const names: string[] = [];
  const re = /\\([a-zA-Z]+)/g;
  let m = re.exec(chunk);
  while (m) {
    if (m[1]) names.push(m[1].toLowerCase());
    m = re.exec(chunk);
  }
  return names;
}

/** `0:01:02.35` → 秒；不合法返回 NaN */
export function assTimeToSeconds(raw: string): number {
  const value = raw.trim();
  const m = /^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/.exec(value);
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const s = Number(m[3]);
  const frac = Number(m[4]);
  if (![h, min, s, frac].every((n) => Number.isFinite(n))) return NaN;
  // 小数点后面是**秒的十进制小数**，不是定长厘秒字段：`.50` = 0.5 秒、`.5` = 0.5 秒、
  // `.500` = 0.5 秒。写成常量 /100 会把 `.500` 读成 5 秒（差一个数量级），
  // 手工修过时间轴、或从别的格式转出来的文件确实这么写。
  return h * 3600 + min * 60 + s + frac / Math.pow(10, m[4].length);
}

function secondsToVttTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const ms = Math.round((clamped % 1) * 1000);
  const total = Math.floor(clamped);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

/** 一条 ASS 文本 → VTT 文本；顺带回答「这条丢了多少样式」 */
function assTextToVtt(raw: string): { text: string; styleLost: boolean } {
  let styleLost = false;

  // 先剥 `{...}` 覆盖块：里面的样式名/字体/颜色一概不还原
  const blocks = raw.match(/\{[^}]*\}/g) ?? [];
  const rest = raw.replace(/\{[^}]*\}/g, ' ');
  for (const block of blocks) {
    if (tagNamesOf(block).some((n) => !KEPT_TAGS.has(n))) styleLost = true;
  }

  let text = rest.replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ');
  // 行内标签只有粗体/斜体/下划线三样能映射进 VTT（`\b1` / `\i0` 这种带开关的写法）
  text = text.replace(/\\([biu])([01])/gi, (_m, name: string, flag: string) => {
    const key = name.toLowerCase() as 'b' | 'i' | 'u';
    return flag === '0' ? `</${key}>` : `<${key}>`;
  });
  // 剩下的反斜杠标签（`\pos` `\move` `\fr` `\c` `\fad` `\r` …）一概剥掉，
  // 但剥掉就是丢了表现——出现过即算样式丢失，界面上要说得出这句话
  text = text.replace(/\\([a-zA-Z]+)(\([^)]*\))?/g, (_m, name: string) => {
    if (!KEPT_TAGS.has(name.toLowerCase())) styleLost = true;
    return '';
  });

  // 收尾补齐未闭合的行内标签：半截的 `<i>` 交给 VTT 解析器会变成屏幕上的字面尖括号
  for (const tag of ['b', 'i', 'u'] as const) {
    const opens = (text.match(new RegExp(`<${tag}>`, 'g')) ?? []).length;
    const closes = (text.match(new RegExp(`</${tag}>`, 'g')) ?? []).length;
    if (opens > closes) text += `</${tag}>`.repeat(opens - closes);
  }

  return { text: text.trim(), styleLost };
}

export interface AssConversion {
  vtt: string;
  cueCount: number;
  /** 有 cue 含本层还原不了的样式（位置/旋转/颜色/淡入淡出…） */
  styleLost: boolean;
  /** 时间轴不合法或文本为空而被丢掉的行 */
  dropped: number;
}

/**
 * ASS / SSA → WebVTT。
 *
 * **刻意不做完整渲染**：ASS 的定位、旋转、卡拉 OK、特效字幕需要一个渲染引擎，体积与风险都
 * 超出 MD-04 的范围（决策 U5）。这里只取对白文本 + 粗斜下划线，其余降级，并且通过
 * `styleLost` 把「降级了」这件事如实交上去——界面上要说得出「样式未还原」。
 */
export function convertAss(input: string): AssConversion {
  const lines = normalizeNewlines(input ?? '').split('\n');
  let section = '';
  let cols = DEFAULT_COLS;
  const cues: Array<{ start: number; end: number; text: string }> = [];
  let styleLost = false;
  let dropped = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).toLowerCase();
      if (section === 'events') cols = DEFAULT_COLS;
      continue;
    }
    if (section !== 'events') continue;

    if (/^format\s*:/i.test(trimmed)) {
      const list = trimmed.slice(trimmed.indexOf(':') + 1).split(',').map((f) => f.trim());
      if (list.length > 0) cols = colsOfFormat(list);
      continue;
    }
    if (!/^dialogue\s*:/i.test(trimmed)) continue;

    const body = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    const parts = body.split(',');
    if (parts.length < cols.text + 1) {
      dropped += 1;
      continue;
    }
    // Text 是最后一列时才允许把剩余逗号原样带上——自定义 Format 把 Text 放中间时，
    // 后面的字段属于别人，拼进来就是替文件编内容。
    const isLast = cols.text >= cols.fieldCount - 1;
    const start = assTimeToSeconds(parts[cols.start] ?? '');
    const end = assTimeToSeconds(parts[cols.end] ?? '');
    const rawText = isLast ? parts.slice(cols.text).join(',') : (parts[cols.text] ?? '');
    const converted = assTextToVtt(rawText);
    if (converted.styleLost) styleLost = true;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !converted.text) {
      dropped += 1;
      continue;
    }
    cues.push({ start, end, text: converted.text });
  }

  cues.sort((a, b) => a.start - b.start);
  const blocks = cues.map(
    (cue, i) => `${i + 1}\n${secondsToVttTime(cue.start)} --> ${secondsToVttTime(cue.end)}\n${cue.text}`,
  );
  return {
    vtt: `WEBVTT\n\n${blocks.join('\n\n')}${blocks.length > 0 ? '\n' : ''}`,
    cueCount: cues.length,
    styleLost,
    dropped,
  };
}

export function assToVtt(input: string): string {
  return convertAss(input).vtt;
}
