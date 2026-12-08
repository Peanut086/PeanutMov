/**
 * ASS 结构化 cue → DOM 样式（MD-04 / 决策 Y4）
 *
 * 刻意做成**纯函数**而不是组件里的散装计算：样式换算（PlayRes → 视口、alpha、描边、
 * 卡拉 OK 进度）是这套渲染最容易错的部分，纯函数才能逐条钉住测试，不必起浏览器。
 * `AssSubtitleLayer.vue` 只负责把结果映射成 `:style`。
 *
 * 缩放口径与 libass 一致：**横向按 `width / PlayResX`、纵向按 `height / PlayResY`，
 * 字号跟纵向比例**（`\fscx` 再叠一层水平倍率）。PlayRes 是脚本作者的虚拟画布而不是设备
 * 像素——不做这层换算，同一条字幕在 1080p 上像字幕条、在手机上像水印。
 *
 * 字幕面板的三个设置在这里是**叠加**而不是忽略：字号当倍率、"黄色"覆盖主色、"半透明黑"
 * 补一块底。ASS 自带样式仍然生效，否则"能选字号却没反应"比不支持 ASS 更让人困惑。
 *
 * 键名约定：标准属性用 camelCase，厂商前缀属性用带连字符的原样写法
 * （`-webkit-text-stroke-width`）——Vue 的 `setStyle` 会把它 camelize 成
 * `WebkitTextStrokeWidth`，而小写开头的 `webkitTextStrokeWidth` 在 CSSOM 上不存在。
 */

import type { AssColor, AssCue, AssDocument, AssSpan, AssSpanStyle, AssTransform } from '@/player/assTypes';
import { cssRgba } from '@/player/assTypes';
import type { SubtitleSettings } from '@/types';

/** 视口尺寸（CSS 像素）：字幕叠加层实际占到的那块矩形 */
export interface AssViewport {
  width: number;
  height: number;
}

/** 卡拉 OK 填充层：底字（未唱色）+ 按比例覆盖的前字（已唱色） */
export interface RenderedKaraoke {
  /** 0~1，已唱比例 */
  progress: number;
  /** 前字层的颜色（主色） */
  fillColor: string;
}

export interface RenderedSpan {
  text: string;
  style: Record<string, string>;
  /** 仅 `\kf` / `\K` / `\ko` / `\ke` 且未到 100% 时非空 */
  karaoke: RenderedKaraoke | null;
}

export interface RenderedCue {
  /** v-for 的 key：层号 + 起播时刻在同一份文档里唯一 */
  key: string;
  box: Record<string, string>;
  spans: RenderedSpan[];
}

/** 面板三档字号对 ASS 的倍率（ASS 自己给了 px 字号，这里只做相对缩放） */
export const ASS_USER_SIZE_SCALE: Record<SubtitleSettings['size'], number> = {
  small: 0.8,
  medium: 1,
  large: 1.25,
};

const YELLOW_OVERRIDE: AssColor = { r: 255, g: 224, b: 66, a: 0 };
const FONT_FALLBACK = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
/** 9 宫格 → CSS 的三档对齐 + 锚点位移 */
const TEXT_ALIGN = ['left', 'center', 'right'] as const;
const TRANSLATE_X = ['0%', '-50%', '-100%'] as const;
const TRANSLATE_Y = ['0%', '-50%', '-100%'] as const;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function lerp(a: number, b: number, p: number): number {
  return a + (b - a) * p;
}

function lerpColor(a: AssColor, b: AssColor, p: number): AssColor {
  return {
    r: Math.round(lerp(a.r, b.r, p)),
    g: Math.round(lerp(a.g, b.g, p)),
    b: Math.round(lerp(a.b, b.b, p)),
    a: Math.round(lerp(a.a, b.a, p)),
  };
}

/**
 * 依次作用 `\t`：每个变换从**它开始时**的状态补间到目标态，所以多个 `\t` 串联能接上。
 *
 * accel 按 libass 语义当幂次（`p^accel`）；离散量（粗体、字体名）在变换结束时一次切换。
 */
export function resolveSpanStyle(base: AssSpanStyle, transforms: AssTransform[], relSec: number): AssSpanStyle {
  if (transforms.length === 0) return base;
  let cur: AssSpanStyle = {
    ...base,
    color: { ...base.color },
    secondary: { ...base.secondary },
    outlineColor: { ...base.outlineColor },
    backColor: { ...base.backColor },
  };
  for (const tf of transforms) {
    if (relSec <= tf.startSec) break;
    const raw = tf.endSec <= tf.startSec ? 1 : clamp01((relSec - tf.startSec) / (tf.endSec - tf.startSec));
    const p = tf.accel === 1 ? raw : Math.pow(raw, tf.accel);
    const to = tf.to;
    cur = {
      ...cur,
      size: to.size !== undefined ? lerp(cur.size, to.size, p) : cur.size,
      scaleX: to.scaleX !== undefined ? lerp(cur.scaleX, to.scaleX, p) : cur.scaleX,
      scaleY: to.scaleY !== undefined ? lerp(cur.scaleY, to.scaleY, p) : cur.scaleY,
      spacing: to.spacing !== undefined ? lerp(cur.spacing, to.spacing, p) : cur.spacing,
      rotation: to.rotation !== undefined ? lerp(cur.rotation, to.rotation, p) : cur.rotation,
      outlineX: to.outlineX !== undefined ? lerp(cur.outlineX, to.outlineX, p) : cur.outlineX,
      outlineY: to.outlineY !== undefined ? lerp(cur.outlineY, to.outlineY, p) : cur.outlineY,
      shadowX: to.shadowX !== undefined ? lerp(cur.shadowX, to.shadowX, p) : cur.shadowX,
      shadowY: to.shadowY !== undefined ? lerp(cur.shadowY, to.shadowY, p) : cur.shadowY,
      blur: to.blur !== undefined ? lerp(cur.blur, to.blur, p) : cur.blur,
      color: to.color ? lerpColor(cur.color, to.color, p) : cur.color,
      secondary: to.secondary ? lerpColor(cur.secondary, to.secondary, p) : cur.secondary,
      outlineColor: to.outlineColor ? lerpColor(cur.outlineColor, to.outlineColor, p) : cur.outlineColor,
      backColor: to.backColor ? lerpColor(cur.backColor, to.backColor, p) : cur.backColor,
      bold: to.bold !== undefined ? (p >= 1 ? to.bold : cur.bold) : cur.bold,
      italic: to.italic !== undefined ? (p >= 1 ? to.italic : cur.italic) : cur.italic,
      underline: to.underline !== undefined ? (p >= 1 ? to.underline : cur.underline) : cur.underline,
      strikeThrough: to.strikeThrough !== undefined ? (p >= 1 ? to.strikeThrough : cur.strikeThrough) : cur.strikeThrough,
      font: to.font !== undefined ? (p >= 1 ? to.font : cur.font) : cur.font,
      borderStyle: to.borderStyle !== undefined ? (p >= 1 ? to.borderStyle : cur.borderStyle) : cur.borderStyle,
    };
  }
  return cur;
}

/** 淡变（事件内相对秒）→ 0~1 不透明度 */
export function cueOpacityAt(cue: AssCue, relSec: number): number {
  const fade = cue.fade;
  if (!fade) return 1;
  const inP =
    fade.inEnd <= fade.inStart
      ? relSec >= fade.inEnd
        ? 1
        : 0
      : clamp01((relSec - fade.inStart) / (fade.inEnd - fade.inStart));
  const outP =
    fade.outEnd <= fade.outStart
      ? relSec >= fade.outEnd
        ? 0
        : 1
      : 1 - clamp01((relSec - fade.outStart) / (fade.outEnd - fade.outStart));
  return clamp01(Math.min(inP, outP));
}

/** `\move` 在 t 时刻的锚点（PlayRes 空间） */
function movePointAt(cue: AssCue, relSec: number): { x: number; y: number } | null {
  const move = cue.move;
  if (!move) return null;
  const p = move.endSec <= move.startSec ? 1 : clamp01((relSec - move.startSec) / (move.endSec - move.startSec));
  if (p <= 0) return { x: move.from[0], y: move.from[1] };
  if (p >= 1) return { x: move.to[0], y: move.to[1] };
  return { x: lerp(move.from[0], move.to[0], p), y: lerp(move.from[1], move.to[1], p) };
}

/**
 * 九宫格 → 列（0 左 / 1 中 / 2 右）与行（**0 上 / 1 中 / 2 下**）。
 *
 * 小键盘编号的 1~3 在**底部**，而 CSS 的直觉是从上往下，所以行号要反一次；
 * 这里反过来就会把整条字幕顶到屏幕上沿。
 */
function alignParts(alignment: number): { column: 0 | 1 | 2; row: 0 | 1 | 2 } {
  const v = Math.trunc(alignment);
  const safe = v >= 1 && v <= 9 ? v : 2;
  return {
    column: ((safe - 1) % 3) as 0 | 1 | 2,
    row: (2 - Math.trunc((safe - 1) / 3)) as 0 | 1 | 2,
  };
}

/**
 * 定位盒。
 *
 * `\pos` / `\move` 走"锚点 + transform"（宽高由内容撑开），其余走"左右边距之间的一块 +
 * 上/中/下"——这两种在 libass 里本就是不同的排版分支，混算会让 `\pos` 字幕凭空多吃一层边距。
 */
function cueBox(cue: AssCue, doc: AssDocument, viewport: AssViewport, relSec: number, layerIndex: number): Record<string, string> {
  const sx = viewport.width / doc.playResX;
  const sy = viewport.height / doc.playResY;
  const { column, row } = alignParts(cue.alignment);
  const anchor = cue.pos ?? movePointAt(cue, relSec);

  if (anchor) {
    return {
      position: 'absolute',
      left: `${(anchor.x * sx).toFixed(2)}px`,
      top: `${(anchor.y * sy).toFixed(2)}px`,
      transform: `translate(${TRANSLATE_X[column]}, ${TRANSLATE_Y[row]})`,
      textAlign: TEXT_ALIGN[column],
      whiteSpace: cue.noWrap ? 'pre' : 'pre-line',
      zIndex: String(10 + layerIndex),
      maxWidth: `${Math.max(0, viewport.width).toFixed(0)}px`,
    };
  }

  const box: Record<string, string> = {
    position: 'absolute',
    left: `${(cue.marginL * sx).toFixed(2)}px`,
    right: `${(cue.marginR * sx).toFixed(2)}px`,
    textAlign: TEXT_ALIGN[column],
    whiteSpace: cue.noWrap ? 'pre' : 'pre-line',
    zIndex: String(10 + layerIndex),
  };
  if (row === 0) box.top = `${(cue.marginV * sy).toFixed(2)}px`;
  else if (row === 2) box.bottom = `${(cue.marginV * sy).toFixed(2)}px`;
  else {
    // 居中行：上下都贴 0 再 flex 居中，比 `top:50%` 配一个未知高度稳
    box.top = '0px';
    box.bottom = '0px';
    box.display = 'flex';
    box.flexDirection = 'column';
    box.justifyContent = 'center';
    box.alignItems = column === 0 ? 'flex-start' : column === 2 ? 'flex-end' : 'center';
  }
  return box;
}

/** 卡拉 OK 进度：`step` 到点整段翻色，`fill` 在窗口内按比例推进 */
function karaokeProgress(span: AssSpan, relSec: number): number | null {
  const k = span.karaoke;
  if (!k) return null;
  if (k.mode === 'step' || k.endSec <= k.startSec) return relSec >= k.endSec ? 1 : 0;
  return clamp01((relSec - k.startSec) / (k.endSec - k.startSec));
}

function quoteFont(font: string): string {
  const cleaned = font.replace(/["']/g, '');
  return /[^a-zA-Z0-9 _-]/.test(cleaned) || cleaned.length === 0 ? `"${cleaned || 'Arial'}"` : cleaned;
}

function spanCss(
  span: AssSpan,
  doc: AssDocument,
  viewport: AssViewport,
  relSec: number,
  cueOpacity: number,
  settings: SubtitleSettings,
): { style: Record<string, string>; karaoke: RenderedKaraoke | null } {
  const sx = viewport.width / doc.playResX;
  const sy = viewport.height / doc.playResY;
  const userScale = ASS_USER_SIZE_SCALE[settings.size] ?? 1;
  const base = resolveSpanStyle(span.style, span.transforms, relSec);
  const progress = karaokeProgress(span, relSec);
  const primary = settings.color === 'yellow' ? { ...YELLOW_OVERRIDE, a: base.color.a } : base.color;

  const style: Record<string, string> = {
    fontSize: `${(base.size * base.scaleY * userScale * sy).toFixed(2)}px`,
    fontFamily: `${quoteFont(base.font)}, ${FONT_FALLBACK}`,
    fontWeight: base.bold ? '700' : '400',
    color: cssRgba(primary, cueOpacity),
    whiteSpace: 'pre-wrap',
  };
  if (base.italic) style.fontStyle = 'italic';
  const decorations = [base.underline ? 'underline' : '', base.strikeThrough ? 'line-through' : ''].filter(Boolean);
  if (decorations.length > 0) style.textDecorationLine = decorations.join(' ');
  if (base.spacing !== 0) style.letterSpacing = `${(base.spacing * sx).toFixed(2)}px`;

  const transforms: string[] = [];
  if (base.rotation !== 0) transforms.push(`rotate(${(-base.rotation).toFixed(2)}deg)`);
  if (base.scaleX !== 1) transforms.push(`scaleX(${base.scaleX.toFixed(3)})`);
  if (transforms.length > 0 || progress !== null) {
    // transform 对纯 inline 元素无效；卡拉 OK 的双层覆盖也要一个能定位的盒子
    style.display = 'inline-block';
    style.position = progress !== null ? 'relative' : 'static';
    if (transforms.length > 0) style.transform = transforms.join(' ');
  }

  let karaoke: RenderedKaraoke | null = null;
  if (progress !== null && progress < 1) {
    if (span.karaoke?.mode === 'step') {
      // `\k` 是整段跳色，直接改主色即可，不需要覆盖层
      style.color = cssRgba(settings.color === 'yellow' ? YELLOW_OVERRIDE : base.secondary, cueOpacity);
    } else {
      // 双层模型：底层是「未唱」的 secondary，覆盖层按进度裁出「已唱」的 primary。
      // 主色留在底层会让两层同色——卡拉 OK 看起来就是普通字幕。
      style.color = cssRgba(base.secondary, cueOpacity);
      karaoke = { progress, fillColor: cssRgba(primary, cueOpacity) };
    }
  }

  if (base.borderStyle === 3) {
    style.backgroundColor = cssRgba(base.backColor, cueOpacity);
    style.padding = '0.05em 0.25em';
  } else {
    const stroke = Math.max(0, Math.max(base.outlineX, base.outlineY) * sy * userScale);
    if (stroke > 0) {
      style['-webkit-text-stroke-width'] = `${stroke.toFixed(2)}px`;
      style['-webkit-text-stroke-color'] = cssRgba(base.outlineColor, cueOpacity);
      const paintOrder = 'stroke fill text';
      style.paintOrder = paintOrder;
    }
    if (stroke > 0 && (base.shadowX !== 0 || base.shadowY !== 0)) {
      const dx = (base.shadowX * sy * userScale).toFixed(2);
      const dy = (base.shadowY * sy * userScale).toFixed(2);
      style.textShadow = `${dx}px ${dy}px 0px ${cssRgba(base.backColor, cueOpacity)}`;
    }
  }
  if (base.blur > 0) style.filter = `blur(${(base.blur * sy).toFixed(2)}px)`;
  if (settings.background === 'black' && base.borderStyle !== 3 && !style.backgroundColor) {
    style.backgroundColor = `rgba(0, 0, 0, ${(0.45 * cueOpacity).toFixed(3)})`;
    style.padding = '0.05em 0.25em';
  }
  return { style, karaoke };
}

/** 单条 cue → 可直接绑到 DOM 的盒 + 段 */
export function renderAssCue(
  cue: AssCue,
  doc: AssDocument,
  timeSec: number,
  viewport: AssViewport,
  settings: SubtitleSettings,
  layerIndex = 0,
): RenderedCue {
  const relSec = timeSec - cue.startSec;
  const opacity = cueOpacityAt(cue, relSec);
  return {
    key: `l${cue.layer}@${cue.startSec}`,
    box: cueBox(cue, doc, viewport, relSec, layerIndex),
    spans: cue.spans.map((span) => {
      const { style, karaoke } = spanCss(span, doc, viewport, relSec, opacity, settings);
      return { text: span.text, style, karaoke };
    }),
  };
}

/**
 * 当前时刻的全部可见事件。
 *
 * `viewport` 宽高为 0（组件还没量到尺寸）时回空表：算出 0px 字号的字幕比晚一帧出现更难看，
 * 而这一刻通常只有一帧。
 */
export function renderActiveAssCues(
  doc: AssDocument,
  cues: AssCue[],
  timeSec: number,
  viewport: AssViewport,
  settings: SubtitleSettings,
): RenderedCue[] {
  if (viewport.width <= 0 || viewport.height <= 0) return [];
  return cues.map((cue, idx) => renderAssCue(cue, doc, timeSec, viewport, settings, idx));
}
