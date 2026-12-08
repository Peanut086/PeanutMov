/**
 * ASS / SSA 的渲染数据模型（MD-04 / 决策 Y4）
 *
 * 单独成文件的理由：`AssConverter` 负责"读懂文本"，`assRender` 负责"算出样式"，
 * 两边都要这份形状。放在任何一侧都会让另一侧反向依赖实现。
 *
 * 坐标一律在 **PlayRes 空间**（脚本声明的虚拟分辨率），换算成视口像素是渲染层的事——
 * 同一份 cue 在 1080p 与手机上要等比缩放，不能在解析时就把尺寸焊死。
 */

/** ASS 的 `&HAABBGGRR&`。`a` 保持 ASS 语义：**0 = 不透明，255 = 全透明** */
export interface AssColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** 小键盘九宫格：1=左下、2=下中、3=右下、4=左中、5=正中、6=右中、7=左上、8=上中、9=右上 */
export type AssAlignment = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

/** `[V4+ Styles]` 的一行 */
export interface AssStyle {
  name: string;
  font: string;
  size: number;
  primary: AssColor;
  secondary: AssColor;
  outline: AssColor;
  back: AssColor;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeThrough: boolean;
  spacing: number;
  /** 1=描边+阴影，3=不透明底框 */
  borderStyle: 1 | 3;
  outlineWidth: number;
  shadowDepth: number;
  alignment: AssAlignment;
  marginL: number;
  marginR: number;
  marginV: number;
}

/** 覆盖标签能改的那一份样式——渲染层按时间求值的基线 */
export interface AssSpanStyle {
  font: string;
  size: number;
  /** `\fscx` / `\fscy`：百分比换算成的倍率 */
  scaleX: number;
  scaleY: number;
  spacing: number;
  color: AssColor;
  secondary: AssColor;
  outlineColor: AssColor;
  backColor: AssColor;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeThrough: boolean;
  /** `\frz` 角度（ASS 逆时针为正，CSS 顺时针为正，取负在渲染层做） */
  rotation: number;
  borderStyle: 1 | 3;
  outlineX: number;
  outlineY: number;
  shadowX: number;
  shadowY: number;
  blur: number;
}

/** `\t(t1,t2,accel,命令)`：按事件内相对秒求值的补间 */
export interface AssTransform {
  startSec: number;
  endSec: number;
  /** 幂次（libass 语义）；1 = 线性 */
  accel: number;
  to: Partial<AssSpanStyle>;
}

/**
 * 卡拉 OK 的两种进度语义。
 *
 * `step` = `\k`：到点整段翻色；`fill` = `\kf` / `\K`：在窗口内逐渐填色。
 * `\ko` / `\ke`（描边式）按 `fill` 近似——逐字形描边需要另一套绘制层，本批不做。
 */
export type AssKaraokeMode = 'step' | 'fill';

export interface AssSpan {
  text: string;
  style: AssSpanStyle;
  /** 作用到本段及其后的 `\t` */
  transforms: AssTransform[];
  /** 卡拉 OK 窗口（事件内相对秒）；null = 普通文本 */
  karaoke: { startSec: number; endSec: number; mode: AssKaraokeMode } | null;
}

export interface AssCue {
  startSec: number;
  endSec: number;
  layer: number;
  alignment: AssAlignment;
  marginL: number;
  marginR: number;
  marginV: number;
  /** `\pos`：锚点坐标，此时边距不参与定位 */
  pos: { x: number; y: number } | null;
  /** `\move`：from→to，时间窗为事件内相对秒 */
  move: { from: [number, number]; to: [number, number]; startSec: number; endSec: number } | null;
  /** 淡变区间（事件内相对秒）。`normalizeFade` 之后保证 0 ≤ inStart ≤ inEnd ≤ outStart ≤ outEnd */
  fade: { inStart: number; inEnd: number; outStart: number; outEnd: number } | null;
  /** `\q2`：关闭自动换行 */
  noWrap: boolean;
  spans: AssSpan[];
  /** 事件里出现过 `\p` 矢量画刷（其内容不进 spans/text） */
  hasDrawing: boolean;
  /** 拼平的纯文本：给无障碍、明信片取词等只吃字符串的通道 */
  text: string;
}

export interface AssDocument {
  playResX: number;
  playResY: number;
  styles: Record<string, AssStyle>;
  cues: AssCue[];
}

/* ---------- 供两侧复用的换算 ---------- */

export function clampChannel(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function colorFromDecimal(value: number): AssColor {
  // ASS 的 24 位色值是 **BBGGRR**（蓝在最左、红在最右），与 CSS 的 #RRGGBB 正好反了；
  // 按 RRGGBB 解会把 `&H0000FF&` 的红变成蓝，整部片子的字幕颜色全错位。
  const bgr = value & 0xffffff;
  return {
    r: clampChannel(bgr & 0xff),
    g: clampChannel((bgr >> 8) & 0xff),
    b: clampChannel((bgr >> 16) & 0xff),
    a: clampChannel((value >>> 24) & 0xff),
  };
}

/**
 * `&HAABBGGRR&` / `&HBBGGRR` / 裸十六进制 / 十进制 → 颜色。
 *
 * 读不懂就回 `fallback`：ASS 文件里 `&H00FFFFFF&（手误）` 这类脏值不少，
 * 为一个颜色毁掉整条字幕不划算。
 */
export function parseAssColor(raw: string, fallback: AssColor): AssColor {
  let text = (raw || '').trim();
  if (text.length === 0) return { ...fallback };
  if (/^-?\d+$/.test(text)) return colorFromDecimal(Number(text));
  text = text.replace(/^&H/i, '').replace(/&$/i, '');
  if (!/^[0-9a-fA-F]+$/.test(text)) return { ...fallback };
  return colorFromDecimal(parseInt(text, 16));
}

/** ASS alpha（0=不透明）→ CSS 不透明度 */
export function cssOpacity(color: AssColor, extra = 1): number {
  const base = 1 - Math.max(0, Math.min(255, color.a)) / 255;
  return Math.max(0, Math.min(1, base * extra));
}

export function cssRgba(color: AssColor, alphaMultiplier = 1): string {
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${cssOpacity(color, alphaMultiplier).toFixed(3)})`;
}

export function styleToSpanStyle(s: AssStyle): AssSpanStyle {
  return {
    font: s.font,
    size: s.size,
    scaleX: 1,
    scaleY: 1,
    spacing: s.spacing,
    color: { ...s.primary },
    secondary: { ...s.secondary },
    outlineColor: { ...s.outline },
    backColor: { ...s.back },
    bold: s.bold,
    italic: s.italic,
    underline: s.underline,
    strikeThrough: s.strikeThrough,
    rotation: 0,
    borderStyle: s.borderStyle,
    outlineX: s.outlineWidth,
    outlineY: s.outlineWidth,
    shadowX: s.shadowDepth,
    shadowY: s.shadowDepth,
    blur: 0,
  };
}
