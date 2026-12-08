/**
 * ASS / SSA 解析（MD-04 / 决策 Y4：完整样式支持）
 *
 * 产出**结构化 cue**（`assTypes` 里那份形状），由 `assRender.ts` 换算成 DOM 样式；
 * SRT / VTT 仍走 `SrtConverter` 的纯文本通道，两条通道在 `SubtitleManager` 里分流。
 *
 * 三条贯穿全文件的纪律：
 * - **不认的标签只忽略标签本身，文本一律保留**（验收标准 4）。一处 `\be` 不该让整句
 *   台词消失——那种"干净"比乱码更难排查。
 * - **任何一行坏掉都不抛**：坏行跳过、坏数值退默认。ASS 头部千奇百怪（Aegisub /
 *   Subtitle Edit / 压制工具各写一套），抛异常等于把整条字幕判死。
 * - `\p` 矢量画刷的内容不是文本，跳过并留 `hasDrawing` 痕迹；纯矢量事件本来没有可读
 *   文字，这里不能假装解析出了什么。
 *
 * 支持矩阵：`\an` `\a` `\pos` `\move` `\fad` `\fade` `\q` `\c` `\1c` `\2c` `\3c` `\4c`
 * `\alpha` `\bord`（含 `\xbord` `\ybord`）`\shad`（含 `\xshad` `\yshad`）`\blur` `\fn`
 * `\fs` `\fscx` `\fscy` `\fsp` `\frz`/`\fr` `\b` `\i` `\u` `\s` `\r` `\t` `\k` `\K`
 * `\kf` `\ko` `\ke` `\kt` `\N` `\n` `\h` `\\`。
 * 登记在方案实施实况里的不做项：`\frx` `\fry` 3D 变换、`\p` 矢量绘制、`\be` 各向异性
 * 模糊、`WrapStyle` 对 `\n` 的抑制、`\org` 旋转原点、`\ko`/`\ke` 的描边式填色（按填充近似）。
 */

import { parseAssColor, styleToSpanStyle } from '@/player/assTypes';
import type {
  AssAlignment,
  AssCue,
  AssDocument,
  AssKaraokeMode,
  AssSpan,
  AssSpanStyle,
  AssStyle,
  AssTransform,
} from '@/player/assTypes';

const DEFAULT_PLAY_RES_X = 384;
const DEFAULT_PLAY_RES_Y = 288;
const DEFAULT_STYLE_NAME = 'Default';

const DEFAULT_STYLE_FIELDS = [
  'Name',
  'Fontname',
  'Fontsize',
  'PrimaryColour',
  'SecondaryColour',
  'OutlineColour',
  'BackColour',
  'Bold',
  'Italic',
  'Underline',
  'StrikeThrough',
  'Kernel',
  'Spacing',
  'Angle',
  'BorderStyle',
  'Outline',
  'Shadow',
  'Alignment',
  'MarginL',
  'MarginR',
  'MarginV',
  'Encoding',
];

const DEFAULT_EVENT_FIELDS = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];

/**
 * 旧式 `\a`（SSA 网格，1=左上）→ 小键盘九宫格（1=左下）。
 * 两套编号上下相反，沿用会把整条字幕顶到屏幕另一头；表格比公式不容易读错。
 */
const LEGACY_ALIGN_MAP: Record<number, AssAlignment> = { 1: 7, 2: 8, 3: 9, 4: 1, 5: 2, 6: 3, 7: 4, 8: 5, 9: 6 };

/**
 * `\k` / `\kt` 的时长单位是**厘秒**（1/100 秒），与 `\t` `\fad` `\move` 的毫秒不同。
 * 按毫秒算会把整段卡拉 OK 压缩 10 倍——填色在歌词开始前就走完了，看起来像"字幕没跟上"。
 */
const KARAOKE_UNIT_SEC = 0.01;

/* ---------- 基础解析 ---------- */

function toNum(raw: string | undefined, fallback = 0): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (text.length === 0) return fallback;
  const v = Number(text);
  return Number.isFinite(v) ? v : fallback;
}

function positiveOr(v: number, fallback: number): number {
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** ASS 的布尔：0 关、非 0 开（`\b-1` 这类写法在旧文件里真实存在） */
function toBool(raw: string): boolean {
  return toNum(raw, 0) !== 0;
}

function normalizeAlign(raw: number): AssAlignment {
  const v = Math.trunc(raw);
  return v >= 1 && v <= 9 ? (v as AssAlignment) : 2;
}

/** `0:00:01.25` / `0:01:25,5` → 秒；读不懂回 NaN，由调用方跳过该事件 */
export function parseAssTime(raw: string): number {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec((raw || '').trim());
  if (!m) return NaN;
  const frac = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
  return toNum(m[1], 0) * 3600 + toNum(m[2], 0) * 60 + toNum(m[3], 0) + frac / 1000;
}

/** 文件没有 `Default` 样式时的兜底：没有字号的字幕等于没有字幕 */
function defaultStyle(name = DEFAULT_STYLE_NAME): AssStyle {
  return {
    name,
    font: 'Arial',
    size: 24,
    primary: { r: 255, g: 255, b: 255, a: 0 },
    secondary: { r: 255, g: 255, b: 0, a: 0 },
    outline: { r: 0, g: 0, b: 0, a: 0 },
    back: { r: 0, g: 0, b: 0, a: 0 },
    bold: false,
    italic: false,
    underline: false,
    strikeThrough: false,
    spacing: 0,
    borderStyle: 1,
    outlineWidth: 2,
    shadowDepth: 2,
    alignment: 2,
    marginL: 20,
    marginR: 20,
    marginV: 20,
  };
}

/* ---------- 标签扫描 ---------- */

/** `\c&H…&` 与 `\1c&H…&` 必须整体匹配：只读一个字母会把 `\an2` 拆成 `\a` + `n2` */
const TAG_NAME_RE = /^\\(\d?[a-zA-Z]+)/;

interface ScanState {
  style: AssSpanStyle;
  /** 待附加给下一段的 `\t`（ASS 语义：变换作用于标签之后的文本） */
  transforms: AssTransform[];
  /** `\k` 累加指针（事件内相对秒） */
  cursorSec: number;
  pendingKaraoke: { startSec: number; endSec: number; mode: AssKaraokeMode } | null;
}

/** 事件级可变项：对齐 / 定位 / 淡变 / 换行不属于单个 span */
interface EventAccum {
  alignment: AssAlignment | null;
  pos: { x: number; y: number } | null;
  move: AssCue['move'];
  fade: AssCue['fade'];
  noWrap: boolean | null;
  hasDrawing: boolean;
}

/**
 * 无括号标签的参数终点。
 *
 * 关键是**别把正文吃成参数**：`\h一次` 的「一次」、`\N下` 的「下」都是台词，参数只能是一串
 * 数值（`,` 分隔多值、`.` 是小数）。颜色是唯一的例外——`&H0000FF&` 里的 `H` 和十六进制位
 * 不是数值字符，按配对的两个 `&` 整段取。
 */
function numericArgs(raw: string, from: number): [string, number] {
  if (raw[from] === '&') {
    const close = raw.indexOf('&', from + 1);
    const stop = close < 0 ? tagBoundary(raw, from) : close + 1;
    return [raw.slice(from, stop), stop];
  }
  let stop = from;
  while (stop < raw.length && /[0-9+\-. ]/.test(raw[stop] ?? '')) stop += 1;
  return [raw.slice(from, stop).trim(), stop];
}

/** 参数是自由文本而非数值的标签：`\fn` 给字体名、`\r` 给样式名，里面什么字符都可能有 */
const TEXT_ARG_TAGS = new Set(['fn', 'r']);

/** 从 `i`（指向 `\`）读一个标签 → [名字, 参数, 下一位置] */
function readTag(raw: string, i: number): [string, string, number] {
  const m = TAG_NAME_RE.exec(raw.slice(i));
  const name = m?.[1] ?? '';
  if (name.length === 0) return ['', '', i + 1];
  let next = i + 1 + name.length;
  let args: string;
  if (raw[next] === '(') {
    const close = matchParen(raw, next);
    args = raw.slice(next + 1, Math.min(close, raw.length));
    next = close < raw.length ? close + 1 : raw.length;
  } else if (TEXT_ARG_TAGS.has(name.toLowerCase())) {
    const stop = tagBoundary(raw, next);
    args = raw.slice(next, stop);
    next = stop;
  } else {
    [args, next] = numericArgs(raw, next);
  }
  return [name, args, next];
}

/** 返回与 `open` 处配对的右括号下标；没有配对退到行尾（脏文件不能卡住扫描） */
function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let j = open; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return text.length;
}

function tagBoundary(text: string, from: number): number {
  for (let j = from; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\\' || ch === '{' || ch === '}') return j;
  }
  return text.length;
}

/**
 * 纯样式类标签。
 *
 * 事件级标签（`\an` `\pos` `\move` `\fad` `\fade` `\q` `\r` `\p` `\k*` `\t`）与排版转义
 * 由 `parseEventText` 处理，落到这里的 `default` 什么都不做——不支持的标签、`{注释}` 里
 * 的东西，都统一是"忽略标签、保留文本"。
 */
function applyStyleTag(state: ScanState, name: string, rawArgs: string, hadParen: boolean): void {
  const args = rawArgs.trim();
  const st = state.style;
  switch (name.toLowerCase()) {
    case 'b':
      st.bold = args.length === 0 ? true : toBool(args);
      break;
    case 'i':
      st.italic = args.length === 0 ? true : toBool(args);
      break;
    case 'u':
      st.underline = args.length === 0 ? true : toBool(args);
      break;
    case 's':
      st.strikeThrough = args.length === 0 ? true : toBool(args);
      break;
    case 'fn':
      if (args.length > 0) st.font = args;
      break;
    case 'fs': {
      const v = toNum(args, st.size);
      if (v > 0) st.size = v;
      break;
    }
    case 'fscx': {
      const v = toNum(args, 100);
      st.scaleX = v > 0 ? v / 100 : 1;
      break;
    }
    case 'fscy': {
      const v = toNum(args, 100);
      st.scaleY = v > 0 ? v / 100 : 1;
      break;
    }
    case 'fsp':
      st.spacing = toNum(args, 0);
      break;
    case 'frz':
    case 'fr':
      st.rotation = toNum(args, 0);
      break;
    case 'c':
    case '1c':
      st.color = parseAssColor(args, st.color);
      break;
    case '2c':
      st.secondary = parseAssColor(args, st.secondary);
      break;
    case '3c':
      st.outlineColor = parseAssColor(args, st.outlineColor);
      break;
    case '4c':
      st.backColor = parseAssColor(args, st.backColor);
      break;
    case 'alpha':
      st.color = { ...st.color, a: parseAssColor(args, st.color).a };
      break;
    case 'bord': {
      const pair = hadParen ? args.split(',') : [];
      if (pair.length >= 2) {
        st.outlineX = Math.max(0, toNum(pair[0], st.outlineX));
        st.outlineY = Math.max(0, toNum(pair[1], st.outlineY));
      } else {
        const v = Math.max(0, toNum(args, 0));
        st.outlineX = v;
        st.outlineY = v;
      }
      break;
    }
    case 'xbord':
      st.outlineX = Math.max(0, toNum(args, st.outlineX));
      break;
    // `\borderstyle`：1=描边+阴影、3=不透明底框。压制工具用它给字幕垫一块底板，
    // 漏掉这个标签就会把「一块黑底白字」渲染成「一圈描边」，形状差得比颜色错更明显。
    case 'borderstyle':
      st.borderStyle = toNum(args, st.borderStyle) === 3 ? 3 : 1;
      break;
    case 'ybord':
      st.outlineY = Math.max(0, toNum(args, st.outlineY));
      break;
    case 'shad': {
      const pair = hadParen ? args.split(',') : [];
      if (pair.length >= 2) {
        st.shadowX = toNum(pair[0], st.shadowX);
        st.shadowY = toNum(pair[1], st.shadowY);
      } else {
        const v = Math.max(0, toNum(args, 0));
        st.shadowX = v;
        st.shadowY = v;
      }
      break;
    }
    case 'xshad':
      st.shadowX = toNum(args, st.shadowX);
      break;
    case 'yshad':
      st.shadowY = toNum(args, st.shadowY);
      break;
    case 'blur':
      st.blur = Math.max(0, toNum(args, 0));
      break;
    default:
      break;
  }
}

/* ---------- \t 的目标值 ---------- */

const NUMERIC_KEYS = ['size', 'scaleX', 'scaleY', 'spacing', 'rotation', 'outlineX', 'outlineY', 'shadowX', 'shadowY', 'blur'] as const;
const COLOR_KEYS = ['color', 'secondary', 'outlineColor', 'backColor'] as const;
const BOOL_KEYS = ['bold', 'italic', 'underline', 'strikeThrough'] as const;

/** 两份样式的差集——`\t` 只补间真正变了的那几项 */
function diffStyle(a: AssSpanStyle, b: AssSpanStyle): Partial<AssSpanStyle> {
  const to: Partial<AssSpanStyle> = {};
  for (const key of NUMERIC_KEYS) {
    if (a[key] !== b[key]) to[key] = b[key];
  }
  for (const key of COLOR_KEYS) {
    const x = a[key];
    const y = b[key];
    if (x.r !== y.r || x.g !== y.g || x.b !== y.b || x.a !== y.a) to[key] = { ...y };
  }
  for (const key of BOOL_KEYS) {
    if (a[key] !== b[key]) to[key] = b[key];
  }
  if (a.font !== b.font) to.font = b.font;
  if (a.borderStyle !== b.borderStyle) to.borderStyle = b.borderStyle;
  return to;
}

function sameSpanStyle(a: AssSpanStyle, b: AssSpanStyle): boolean {
  return Object.keys(diffStyle(a, b)).length === 0;
}

/** 解析 `\t(...)` 尾部的命令串，得到目标样式（只支持纯样式标签，事件级标签忽略） */
function collectTargets(from: AssSpanStyle, commands: string): Partial<AssSpanStyle> {
  const holder: ScanState = { style: { ...from }, transforms: [], cursorSec: 0, pendingKaraoke: null };
  let i = 0;
  while (i < commands.length) {
    if (commands[i] !== '\\') {
      i += 1;
      continue;
    }
    const [name, args, next] = readTag(commands, i);
    if (name.length === 0) {
      i += 1;
      continue;
    }
    applyStyleTag(holder, name, args, commands[i + 1 + name.length] === '(');
    i = next;
  }
  return diffStyle(from, holder.style);
}

/** `\t(t1,t2,accel,命令)` / `\t(t1,t2,命令)` / `\t(命令)`（整段时长） */
function parseTransform(args: string, duration: number, current: AssSpanStyle): AssTransform | null {
  const { nums, rest } = splitLeadingNumbers(args, 3);
  if (rest.trim().length === 0) return null;
  const to = collectTargets(current, rest);
  if (Object.keys(to).length === 0) return null;
  const timed = nums.length >= 2;
  const startSec = timed ? Math.max(0, (nums[0] ?? 0) / 1000) : 0;
  const rawEnd = timed ? (nums[1] ?? 0) / 1000 : duration;
  const endSec = Math.max(startSec, rawEnd);
  const accel = nums.length >= 3 ? (nums[2] ?? 1) : 1;
  return { startSec, endSec: endSec > startSec ? endSec : startSec + 0.001, accel: accel > 0 ? accel : 1, to };
}

function splitLeadingNumbers(body: string, max: number): { nums: number[]; rest: string } {
  const nums: number[] = [];
  let i = 0;
  while (i < body.length && nums.length < max) {
    const comma = body.indexOf(',', i);
    const token = (comma < 0 ? body.slice(i) : body.slice(i, comma)).trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) break;
    nums.push(Number(token));
    if (comma < 0) {
      i = body.length;
      break;
    }
    i = comma + 1;
  }
  return { nums, rest: body.slice(i) };
}

/* ---------- 事件正文 ---------- */

function pushSpan(spans: AssSpan[], state: ScanState, text: string): void {
  if (text.length === 0) return;
  const prev = spans[spans.length - 1];
  const karaoke = state.pendingKaraoke;
  if (
    prev &&
    !karaoke &&
    !prev.karaoke &&
    prev.transforms.length === 0 &&
    state.transforms.length === 0 &&
    sameSpanStyle(prev.style, state.style)
  ) {
    prev.text += text;
    return;
  }
  spans.push({ text, style: { ...state.style }, transforms: [...state.transforms], karaoke });
  state.pendingKaraoke = null;
  state.transforms = [];
}

/**
 * 扫描一条事件的正文。
 *
 * 边界规则：任何会改样式或改布局的标签之前先 `flush()`，于是"标签前后的文字属于不同
 * span"——渲染层因此不必知道标签存在过。
 */
function parseEventText(
  base: AssSpanStyle,
  raw: string,
  duration: number,
  resolveStyle: (name: string) => AssSpanStyle | null,
  accum: EventAccum,
): AssSpan[] {
  const state: ScanState = { style: { ...base }, transforms: [], cursorSec: 0, pendingKaraoke: null };
  const spans: AssSpan[] = [];
  let buf = '';
  let drawing = false;
  let i = 0;

  const flush = (): void => {
    if (buf.length === 0) return;
    if (drawing) accum.hasDrawing = true;
    else pushSpan(spans, state, buf);
    buf = '';
  };

  /**
   * 读一个反斜杠标签并落到状态上，返回下一个待读下标。
   *
   * `emitText` 分清"正文里的标签"与"覆盖块 `{...}` 里的标签"：只有前者产出 `\N` 换行、
   * `\h` 硬空格、`\{` 花括号这类文本。块内标签一样要 `flush()`，否则同一行里块前块后的
   * 文字会并进同一个 span，样式改动也就没有生效点了。
   */
  const readTagAt = (pos: number, emitText: boolean): number => {
    if (raw[pos + 1] === '\\') {
      // `\\` 是转义的反斜杠，不是标签开头
      if (emitText) buf += '\\';
      return pos + 2;
    }
    if (raw[pos + 1] === '{') {
      // `\{` 是字面花括号：不转义的话它按"覆盖块开始"算，整段文本会被吞掉
      if (emitText) buf += '{';
      return pos + 2;
    }
    const [name, args, next] = readTag(raw, pos);
    if (name.length === 0) {
      // 反斜杠后面不是标签名（`\_` 之类）：当普通字符留着，绝不吞文本
      if (emitText) buf += '\\';
      return pos + 1;
    }
    const key = name.toLowerCase();
    const hadParen = raw[pos + 1 + name.length] === '(';

    if (key === 'n') {
      // `\N` 与 `\n` 都算换行（WrapStyle 不实现，见文件头不做项）
      if (emitText) buf += '\n';
      return next;
    }
    if (key === 'h' && args.trim().length === 0) {
      if (emitText) buf += '\u00a0';
      return next;
    }

    switch (key) {
      case 'an':
        flush();
        accum.alignment = normalizeAlign(toNum(args, 2));
        break;
      case 'a': {
        flush();
        const v = Math.trunc(toNum(args, 2));
        accum.alignment = LEGACY_ALIGN_MAP[v] ?? normalizeAlign(v);
        break;
      }
      case 'pos': {
        flush();
        const parts = args.split(',');
        const x = toNum(parts[0], NaN);
        const y = toNum(parts[1], NaN);
        if (Number.isFinite(x) && Number.isFinite(y)) accum.pos = { x, y };
        break;
      }
      case 'move': {
        flush();
        const parts = args.split(',');
        const x1 = toNum(parts[0], NaN);
        const y1 = toNum(parts[1], NaN);
        const x2 = toNum(parts[2], NaN);
        const y2 = toNum(parts[3], NaN);
        if ([x1, y1, x2, y2].every((n) => Number.isFinite(n))) {
          const start = Math.max(0, toNum(parts[4], 0) / 1000);
          // t2 与 t1 同为毫秒；漏除 1000 会让移动在事件开始后 25 分钟才走完
          const rawEnd = toNum(parts[5], NaN) / 1000;
          accum.move = {
            from: [x1, y1],
            to: [x2, y2],
            startSec: start,
            endSec: Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : duration,
          };
        }
        break;
      }
      case 'fad': {
        flush();
        const parts = args.split(',');
        const inSec = Math.max(0, toNum(parts[0], 0) / 1000);
        const outSec = Math.max(0, toNum(parts[1], 0) / 1000);
        // outStart 用负数表示"距事件结尾"，交给 normalizeFade 换成绝对秒
        accum.fade = { inStart: 0, inEnd: inSec, outStart: -outSec, outEnd: 0 };
        break;
      }
      case 'fade': {
        flush();
        const parts = args.split(',');
        // `\fade(t1,t2,t3,t4,·)`：t1→t2 淡入，t3→t4 淡出（相对事件起点，秒）
        accum.fade = {
          inStart: Math.max(0, toNum(parts[0], 0) / 1000),
          inEnd: Math.max(0, toNum(parts[1], 0) / 1000),
          outStart: Math.max(0, toNum(parts[2], 0) / 1000),
          outEnd: Math.max(0, toNum(parts[3], 0) / 1000),
        };
        break;
      }
      case 'q':
        flush();
        accum.noWrap = Math.trunc(toNum(args, 0)) === 2;
        break;
      case 'r': {
        flush();
        const reset = resolveStyle(args.replace(/[[\]]/g, '').trim());
        if (reset) state.style = reset;
        break;
      }
      case 't': {
        flush();
        const tf = parseTransform(args, duration, state.style);
        if (tf) state.transforms.push(tf);
        break;
      }
      case 'p':
        flush();
        drawing = Math.trunc(toNum(args, 1)) > 0;
        if (drawing) accum.hasDrawing = true;
        break;
      case 'kt':
        flush();
        state.cursorSec = Math.max(0, toNum(args, 0) * KARAOKE_UNIT_SEC);
        break;
      case 'k': {
        flush();
        // 大小写只在 `\k` vs `\K` 上有意义：`\K` 是 `\kf` 的别名
        const durSec = Math.max(0, toNum(args, 0) * KARAOKE_UNIT_SEC);
        const start = state.cursorSec;
        state.cursorSec += durSec;
        const mode: AssKaraokeMode = name === 'K' ? 'fill' : 'step';
        state.pendingKaraoke = { startSec: start, endSec: state.cursorSec, mode };
        break;
      }
      case 'kf':
      case 'ko':
      case 'ke': {
        flush();
        const durSec = Math.max(0, toNum(args, 0) * KARAOKE_UNIT_SEC);
        const start = state.cursorSec;
        state.cursorSec += durSec;
        // `\ko` / `\ke` 的描边式填色按填充近似（不做项已登记）
        state.pendingKaraoke = { startSec: start, endSec: state.cursorSec, mode: 'fill' };
        break;
      }
      default:
        flush();
        applyStyleTag(state, name, args, hadParen);
        break;
    }
    return next;
  };

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '{') {
      // 覆盖块：块内是标签流，不是台词。第一个 `}` 收尾（libass 同样不做嵌套）
      const close = raw.indexOf('}', i);
      const end = close < 0 ? raw.length : close;
      let j = i + 1;
      while (j < end) {
        j = raw[j] === '\\' ? readTagAt(j, false) : j + 1;
      }
      i = close < 0 ? raw.length : close + 1;
      continue;
    }
    if (ch !== '\\') {
      buf += ch;
      i += 1;
      continue;
    }
    i = readTagAt(i, true);
  }
  flush();
  return spans;
}

/* ---------- 行解析 ---------- */

function fieldNames(formatLine: string, fallback: string[]): string[] {
  const fields = formatLine
    .slice(formatLine.indexOf(':') + 1)
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0);
  return fields.length >= 3 ? fields : fallback;
}

/** `Text` 是最后一列，必须整段留下：正文里的逗号不是列分隔符 */
function splitRow(body: string, fieldCount: number): string[] {
  const parts: string[] = [];
  let rest = body;
  for (let n = 0; n < fieldCount - 1; n += 1) {
    const comma = rest.indexOf(',');
    if (comma < 0) {
      parts.push(rest);
      rest = '';
      continue;
    }
    parts.push(rest.slice(0, comma));
    rest = rest.slice(comma + 1);
  }
  parts.push(rest);
  return parts.map((p, idx) => (idx === parts.length - 1 ? p : p.trim()));
}

/** 字段在 `Format` 里的下标；-1 = 该 Format 没声明这一列 */
function fieldIndex(fields: string[], wanted: string): number {
  return fields.findIndex((f) => f.toLowerCase() === wanted.toLowerCase());
}

function fieldAt(fields: string[], wanted: string, values: string[]): string {
  const idx = fields.findIndex((f) => f.toLowerCase() === wanted.toLowerCase());
  return idx >= 0 ? (values[idx] ?? '') : '';
}

interface AssEventRow {
  layer: number;
  startSec: number;
  endSec: number;
  styleName: string;
  marginL: number;
  marginR: number;
  marginV: number;
  text: string;
}

function parseStyleRow(line: string, fields: string[]): AssStyle | null {
  const values = splitRow(line.slice(line.indexOf(':') + 1), fields.length);
  const get = (name: string) => fieldAt(fields, name, values);
  const name = get('Name');
  if (name.length === 0) return null;
  const style = defaultStyle(name);
  style.font = get('Fontname') || style.font;
  style.size = positiveOr(toNum(get('Fontsize'), style.size), style.size);
  style.primary = parseAssColor(get('PrimaryColour'), style.primary);
  style.secondary = parseAssColor(get('SecondaryColour'), style.secondary);
  style.outline = parseAssColor(get('OutlineColour'), style.outline);
  style.back = parseAssColor(get('BackColour'), style.back);
  // SSA v4 只有一份 Colour，没有 Secondary / Outline 之分
  if (get('PrimaryColour').length === 0 && get('Colour').length > 0) {
    style.primary = parseAssColor(get('Colour'), style.primary);
  }
  style.bold = toBool(get('Bold'));
  style.italic = toBool(get('Italic'));
  style.underline = toBool(get('Underline'));
  style.strikeThrough = toBool(get('StrikeThrough'));
  style.spacing = toNum(get('Spacing'), 0);
  style.borderStyle = Math.trunc(toNum(get('BorderStyle'), 1)) === 3 ? 3 : 1;
  style.outlineWidth = Math.max(0, toNum(get('Outline'), style.outlineWidth));
  style.shadowDepth = Math.max(0, toNum(get('Shadow'), style.shadowDepth));
  style.alignment = normalizeAlign(toNum(get('Alignment'), 2));
  style.marginL = Math.max(0, toNum(get('MarginL'), style.marginL));
  style.marginR = Math.max(0, toNum(get('MarginR'), style.marginR));
  style.marginV = Math.max(0, toNum(get('MarginV'), style.marginV));
  return style;
}

function parseEventRow(line: string, fields: string[]): AssEventRow | null {
  const values = splitRow(line.slice(line.indexOf(':') + 1), fields.length);
  const get = (name: string) => fieldAt(fields, name, values);
  const startSec = parseAssTime(get('Start'));
  const endSec = parseAssTime(get('End'));
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) return null;
  return {
    layer: toNum(get('Layer'), 0),
    startSec,
    endSec,
    styleName: get('Style'),
    marginL: Math.max(0, toNum(get('MarginL'), 0)),
    marginR: Math.max(0, toNum(get('MarginR'), 0)),
    marginV: Math.max(0, toNum(get('MarginV'), 0)),
    // 正文不 trim：ASS 用行首空格与 `\h` 表达缩进。
    // 取 `Format` 声明的 Text 列，而不是"最后一列"：两者只在 Text 排最后时重合，
    // 遇到把 Text 写在中间的自制 Format 行，取最后一列会把 Style 当成台词念。
    text: (() => {
      const idx = fieldIndex(fields, 'Text');
      return idx >= 0 ? (values[idx] ?? '') : (values[values.length - 1] ?? '');
    })(),
  };
}

/** `\fad` 的负 outStart 表示"距事件结尾"，统一换成事件内绝对秒 */
function normalizeFade(fade: AssCue['fade'], duration: number): AssCue['fade'] {
  if (!fade) return null;
  const inStart = Math.max(0, fade.inStart);
  const inEnd = Math.max(inStart, fade.inEnd);
  const outStart = fade.outStart < 0 ? Math.max(inEnd, duration + fade.outStart) : Math.max(inEnd, fade.outStart);
  const outEndRaw = fade.outEnd <= 0 ? duration : fade.outEnd;
  return { inStart, inEnd, outStart, outEnd: Math.max(outStart, outEndRaw) };
}

function buildCue(
  ev: AssEventRow,
  style: AssStyle,
  styles: Record<string, AssStyle>,
): AssCue | null {
  const base = styleToSpanStyle(style);
  const resolveStyle = (name: string): AssSpanStyle | null => {
    if (name.length === 0) return { ...base };
    if (name.toLowerCase() === style.name.toLowerCase()) return { ...base };
    if (name.toLowerCase() === DEFAULT_STYLE_NAME.toLowerCase()) {
      return styleToSpanStyle(styles[DEFAULT_STYLE_NAME.toLowerCase()] ?? defaultStyle());
    }
    const target = styles[name.toLowerCase()];
    return target ? styleToSpanStyle(target) : null;
  };
  const accum: EventAccum = { alignment: null, pos: null, move: null, fade: null, noWrap: null, hasDrawing: false };
  const spans = parseEventText(base, ev.text, ev.endSec - ev.startSec, resolveStyle, accum);
  if (spans.length === 0 && !accum.hasDrawing) return null;
  return {
    startSec: ev.startSec,
    endSec: ev.endSec,
    layer: ev.layer,
    alignment: accum.alignment ?? style.alignment,
    // ASS 语义：事件边距为 0 表示"用样式的"
    marginL: ev.marginL > 0 ? ev.marginL : style.marginL,
    marginR: ev.marginR > 0 ? ev.marginR : style.marginR,
    marginV: ev.marginV > 0 ? ev.marginV : style.marginV,
    pos: accum.pos,
    move: accum.move,
    fade: normalizeFade(accum.fade, ev.endSec - ev.startSec),
    noWrap: accum.noWrap ?? false,
    spans,
    hasDrawing: accum.hasDrawing,
    text: spans
      .map((s) => s.text)
      .join('')
      .trim(),
  };
}

/**
 * 解析 ASS / SSA 全文。永不抛异常：读不懂的事件跳过，读不懂的字段退默认值。
 *
 * 事件缺 `Style` 或指向不存在的样式时落到 `Default`（没有 `Default` 就用内置兜底），
 * 这跟 libass 一致——把字幕判死从来不是降级。
 */
export function parseAss(input: string): AssDocument {
  const text = (input || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const styles: Record<string, AssStyle> = {};
  let playResX = DEFAULT_PLAY_RES_X;
  let playResY = DEFAULT_PLAY_RES_Y;
  let section: 'info' | 'styles' | 'events' | 'other' = 'other';
  let styleFields = DEFAULT_STYLE_FIELDS;
  let eventFields = DEFAULT_EVENT_FIELDS;
  const rows: (AssEventRow & { commented: boolean })[] = [];

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('[')) {
      const lower = trimmed.toLowerCase();
      if (lower.includes('script info')) section = 'info';
      else if (lower.includes('styles')) section = 'styles';
      else if (lower.includes('events')) section = 'events';
      else section = 'other';
      continue;
    }
    if (section === 'info') {
      const idx = trimmed.indexOf(':');
      if (idx < 0) continue;
      const key = trimmed.slice(0, idx).trim().toLowerCase();
      const value = trimmed.slice(idx + 1).trim();
      if (key === 'playresx' || key === 'minwindowwidth') playResX = positiveOr(toNum(value, playResX), playResX);
      else if (key === 'playresy' || key === 'minwindowheight') playResY = positiveOr(toNum(value, playResY), playResY);
      continue;
    }
    if (section === 'styles') {
      if (/^format\s*:/i.test(trimmed)) {
        styleFields = fieldNames(trimmed, styleFields);
        continue;
      }
      if (!/^(style|sty)\s*:/i.test(trimmed)) continue;
      const parsed = parseStyleRow(trimmed, styleFields);
      if (parsed) styles[parsed.name.toLowerCase()] = parsed;
      continue;
    }
    if (section !== 'events') continue;
    if (/^format\s*:/i.test(trimmed)) {
      eventFields = fieldNames(trimmed, eventFields);
      continue;
    }
    const isDialogue = /^dialogue\s*:/i.test(trimmed);
    if (!isDialogue && !/^comment\s*:/i.test(trimmed)) continue;
    const row = parseEventRow(trimmed, eventFields);
    if (row) rows.push({ ...row, commented: !isDialogue });
  }

  const cues: AssCue[] = [];
  for (const row of rows) {
    if (row.commented) continue;
    const style = styles[(row.styleName || DEFAULT_STYLE_NAME).toLowerCase()] ?? styles[DEFAULT_STYLE_NAME.toLowerCase()] ?? defaultStyle();
    const cue = buildCue(row, style, styles);
    if (cue) cues.push(cue);
  }
  cues.sort((a, b) => a.startSec - b.startSec || a.layer - b.layer);
  return { playResX, playResY, styles, cues };
}

/** 当前时刻应显示的事件（叠放的多条一起给，按 layer 升序） */
export function activeAssCues(doc: AssDocument, timeSec: number, offsetSec = 0): AssCue[] {
  const t = timeSec + offsetSec;
  if (!Number.isFinite(t)) return [];
  return doc.cues.filter((c) => c.startSec <= t && t < c.endSec).sort((a, b) => a.layer - b.layer || a.startSec - b.startSec);
}
