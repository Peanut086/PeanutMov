/**
 * 台词卡片（X6）
 *
 * 把搜到的一句台词连同片名与时间码排成一张可保存的卡。与明信片同规格（1080×1350）：
 * 两类卡会落在同一个相册里，尺寸不同只会显得随意。
 *
 * 两条硬口径，与成就卡同源：
 * - **不取任何外部图**：不 `loadPosterImage`、不抽帧、整卡零 `drawImage`。台词卡的主体是那句话，
 *   海报与画面只是装饰，去掉它换来的是「导出天然离线」——无网络、无跨域、无抽帧降级分支。
 * - **时间码按 cue 的真实起点**：卡上印 `formatPlayerClock` 的整秒读法，但跳转落点留在数据里
 *   （`positionSec` 原值），印出来的秒数与跳过去的秒数不会因为四舍五入而各说各话。
 */
import {
  POSTCARD_H,
  POSTCARD_W,
  PostcardError,
  STACK_BASE,
  STACK_NUM,
  drawToPng,
  font,
  hsla,
  inkOf,
  shareImageBlob,
  shrinkToFit,
  traceRoundRect,
  wrapText,
  type ImageExportTarget,
  type Ink,
  type PostcardFailReason,
} from '@/services/postcardService';
import { formatPlayerClock } from '@/shared/time';

export const LINE_W = POSTCARD_W;
export const LINE_H = POSTCARD_H;

const PAD = 84;
/** 正文可用的横向宽度 */
const BODY_W = LINE_W - PAD * 2;
/** 正文最多占掉的高度：上面留给标签与引号，下面留给片名与时间码 */
const BODY_TOP = 300;
const BODY_BOTTOM = 980;

export interface LineCardContent {
  /** 片名（卡上署名那行，必填要素之一） */
  title: string;
  /** `1998 · 美国 · 动作`，缺项自动跳过 */
  meta: string | null;
  /** `第 3 集`；电影传 null，版式上不留空槽 */
  episodeLabel: string | null;
  /** 台词原文（卡上主体，必填要素之一） */
  line: string;
  /** 这句话的开始时刻（秒）——卡上印它，跳转也用同一把尺 */
  positionSec: number;
  durationSec: number;
}

/** 卡上三要素之一：时间码。时长未知时只印当前位置，不编一个「/ 00:00」 */
export function lineTimecode(content: LineCardContent): string {
  const at = formatPlayerClock(content.positionSec);
  if (!(content.durationSec > 0)) return at;
  return `${at} / ${formatPlayerClock(content.durationSec)}`;
}

/**
 * 字号随台词长度降档：短句要大气，长句要还能排进那截高度。
 * 档位是量出来的，不是猜的——`maxLines` 与字号同时变，容量才真的变大。
 */
function lineStyle(text: string): { size: number; weight: number; lineHeight: number; maxLines: number } {
  const len = [...text].length;
  if (len <= 24) return { size: 66, weight: 600, lineHeight: 96, maxLines: 7 };
  if (len <= 60) return { size: 54, weight: 500, lineHeight: 80, maxLines: 8 };
  if (len <= 120) return { size: 44, weight: 500, lineHeight: 66, maxLines: 10 };
  return { size: 36, weight: 400, lineHeight: 54, maxLines: 12 };
}

type Ctx = CanvasRenderingContext2D;

function drawTag(ctx: Ctx, ink: Ink, text: string, x: number, y: number): void {
  ctx.font = font(26, 600, STACK_BASE);
  const w = ctx.measureText(text).width + 38;
  ctx.fillStyle = ink.plate;
  traceRoundRect(ctx, x, y, w, 48, 24);
  ctx.fill();
  ctx.fillStyle = ink.accent;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 19, y + 25);
  ctx.textBaseline = 'alphabetic';
}

/** 大引号只是标点：压在场底右上角，不跟标签和正文抢注意力 */
function drawQuoteMark(ctx: Ctx): void {
  ctx.font = font(230, 700, STACK_NUM);
  ctx.fillStyle = hsla(214, 0.5, 0.86, 0.1);
  ctx.fillText('“', LINE_W - PAD - 210, BODY_TOP + 120);
}

/** 台词所在位置的那条细刻度：让人一眼知道这句话在整集的哪儿 */
function drawMeter(ctx: Ctx, ink: Ink, content: LineCardContent, y: number): void {
  traceRoundRect(ctx, PAD, y, BODY_W, 6, 3);
  ctx.fillStyle = ink.hairline;
  ctx.fill();
  if (!(content.durationSec > 0)) return;
  const ratio = Math.min(1, Math.max(0, content.positionSec / content.durationSec));
  if (ratio <= 0) return;
  ctx.fillStyle = ink.accent;
  traceRoundRect(ctx, PAD, y, Math.max(6, BODY_W * ratio), 6, 3);
  ctx.fill();
}

/**
 * 排版主入口：只管画，不管取数。单独导出是为了让几何能被测试钉住
 * （坐标 NaN 在画布上只是静默不画，肉眼看不出来）。
 */
export function composeLineCard(ctx: Ctx, content: LineCardContent): void {
  const ink = inkOf(null);
  ctx.save();
  ctx.clearRect(0, 0, LINE_W, LINE_H);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const gradient = ctx.createLinearGradient(0, 0, 0, LINE_H);
  gradient.addColorStop(0, ink.bgTop);
  gradient.addColorStop(1, ink.bgBottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, LINE_W, LINE_H);

  drawTag(ctx, ink, '台词', PAD, 104);
  drawQuoteMark(ctx);

  const style = lineStyle(content.line);
  ctx.font = font(style.size, style.weight, STACK_BASE);
  const lines = wrapText(ctx, content.line.trim() || '（这条没有文本）', BODY_W, style.maxLines);
  // 正文顶在 BODY_TOP，但整块不许越过 BODY_BOTTOM：排不下时往上收，不压到片名那一栏
  let cursor = Math.max(
    PAD + 40,
    Math.min(BODY_TOP, BODY_BOTTOM - lines.length * style.lineHeight),
  );
  ctx.fillStyle = ink.text;
  for (const line of lines) {
    ctx.fillText(line, PAD, cursor);
    cursor += style.lineHeight;
  }

  ctx.strokeStyle = ink.hairline;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(PAD, BODY_BOTTOM - 40);
  ctx.lineTo(LINE_W - PAD, BODY_BOTTOM - 40);
  ctx.stroke();

  const tail = [content.meta, content.episodeLabel].filter(Boolean).join(' · ');
  ctx.font = font(46, 600, STACK_BASE);
  ctx.fillStyle = ink.text;
  ctx.fillText(shrinkToFit(ctx, content.title || '未命名', BODY_W), PAD, BODY_BOTTOM + 30);
  if (tail) {
    ctx.font = font(30, 400, STACK_BASE);
    ctx.fillStyle = ink.textDim;
    ctx.fillText(shrinkToFit(ctx, tail, BODY_W), PAD, BODY_BOTTOM + 82);
  }

  ctx.font = font(58, 600, STACK_NUM);
  ctx.fillStyle = ink.accent;
  ctx.fillText(lineTimecode(content), PAD, 1160);
  ctx.font = font(28, 400, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  ctx.fillText('这句台词的位置', PAD, 1206);
  drawMeter(ctx, ink, content, 1240);

  ctx.font = font(26, 600, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  ctx.textAlign = 'center';
  ctx.fillText('PEANUTMOV', LINE_W / 2, LINE_H - 60);
  ctx.textAlign = 'left';

  ctx.restore();
}

export async function renderLineCard(content: LineCardContent): Promise<Blob> {
  return drawToPng(LINE_W, LINE_H, (ctx) => composeLineCard(ctx, content));
}

/**
 * 与票根、明信片、成就卡各占一个目录：台词覆盖台词，绝不覆盖用户刚存的别的卡。
 */
const LINE_TARGET: ImageExportTarget = {
  dir: 'lines',
  path: 'lines/line.png',
  fileName: 'line.png',
};

export function shareLineCard(
  blob: Blob,
  title: string,
): Promise<{ ok: boolean; reason?: PostcardFailReason; message?: string }> {
  return shareImageBlob(blob, title, LINE_TARGET);
}

/**
 * 画卡 + 交出去的一条路，失败原因换成一句人话。
 *
 * 之所以收在服务层而不是播放页：播放页在测试里从不挂载（架构守卫只扫它的源码形态），
 * 写在那儿的分支等于没人钉；这儿有组件级测试兜着。
 */
export async function exportLineCard(
  content: LineCardContent,
): Promise<{ ok: boolean; message: string }> {
  let blob: Blob;
  try {
    blob = await renderLineCard(content);
  } catch (e) {
    const message = e instanceof PostcardError ? e.message : (e as Error)?.message ?? '未知错误';
    return { ok: false, message: `没能画出台词卡：${message}` };
  }
  const shared = await shareLineCard(blob, content.title || '台词卡');
  if (!shared.ok) return { ok: false, message: shared.message ?? '台词卡没能交出去' };
  return { ok: true, message: '台词卡已交给分享面板' };
}
