/**
 * 观影里程碑「成就卡」（X5）
 *
 * 把一枚徽章画成一张可保存的卡：左边是称号与达成读数，右边是那枚印章（盖章 = 已达成）。
 * 尺寸与票根卡同规格（1080×540）——两张卡会出现在同一个相册里，尺寸不同只会显得随意。
 *
 * 三条硬口径：
 * - **不取任何外部图**：不调 `loadPostcardAssets`、不 `drawImage`。成就说的是「你看了多少」，
 *   跟某张海报没有绑定关系，而且这样导出天然离线（验收口径：0 外部请求）。
 * - **估算就是估算**：时长那几档在卡上直接印「观影时长为估算」，不因为做了成就要包装成精确数。
 * - **未达成也画得出来**：同一张版式，印章是空圈、读数条走到当前比例——这卡不只用于炫耀，
 *   也用于「差多少」。
 *
 * 画布基元（配色 / 断行 / 圆角 / 导出通路）全部复用明信片那一套，与票根卡一致。
 */
import type { PaletteSeed } from '@/services/paletteService';
import {
  STACK_BASE,
  STACK_NUM,
  drawToPng,
  font,
  hsla,
  inkOf,
  shareImageBlob,
  shrinkToFit,
  traceRoundRect,
  type ImageExportTarget,
  type Ink,
  type PostcardFailReason,
} from '@/services/postcardService';
import { TICKET_H, TICKET_W } from '@/services/ticketCardService';
import { formatDateStamp } from '@/shared/time';
import type { MilestoneMetric } from '@/shared/milestones';

export const ACHIEVEMENT_W = TICKET_W;
export const ACHIEVEMENT_H = TICKET_H;

const PAD = 64;
/** 印章圆心与半径：右联那一块归它 */
const SEAL_X = 858;
const SEAL_R = 118;

/** 每个量族一个色系：整套卡放在一起像一套东西，而不是随机配色 */
const METRIC_HUE: Record<MilestoneMetric, number> = {
  episodes: 214,
  hours: 268,
  days: 32,
};

export interface AchievementCardContent {
  /** 徽章称号（卡上大字） */
  label: string;
  /** 一句说明：这枚认的是什么 */
  caption: string;
  /** 达成读数，如 `127` / `12.5` */
  valueText: string;
  /** 读数单位：`集` / `小时` / `天` */
  unitText: string;
  /** 达标线原文，如 `100 集` */
  targetText: string;
  /** 0~1，画读数条；非法值按 0 收 */
  ratio: number;
  reached: boolean;
  /** 达成时刻；未达成传 null，卡上不印日期 */
  earnedAt: number | null;
  metric: MilestoneMetric;
  /** 已集齐枚数（卡角那行「成就 3 / 8」） */
  earnedCount: number;
  /** 阶梯总档数 */
  totalCount: number;
}

/** 卡上那句读数：达成与未达成是两句话，不共用一个「/」式写法糊过去 */
export function achievementReadout(content: AchievementCardContent): string {
  const value = `${content.valueText} ${content.unitText}`;
  return content.reached ? `达成于 ${value}` : `当前 ${value} · 达标 ${content.targetText}`;
}

type Ctx = CanvasRenderingContext2D;

function inkFor(metric: MilestoneMetric): Ink {
  // 只有 h/s 会进 `inkOf`，`l` 是给 `PaletteSeed` 的形状补位
  const seed: PaletteSeed = { h: METRIC_HUE[metric] ?? 214, s: 0.42, l: 0.55 };
  return inkOf(seed);
}

/** 印章：外圈 + 内圈 + 中心读数。未达成只描边，不填满——盖下去才算数 */
function drawSeal(ctx: Ctx, ink: Ink, content: AchievementCardContent): void {
  const reached = content.reached;
  ctx.lineWidth = reached ? 8 : 4;
  ctx.strokeStyle = reached ? ink.accent : ink.hairline;
  ctx.beginPath();
  ctx.arc(SEAL_X, 236, SEAL_R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(SEAL_X, 236, SEAL_R - 20, 0, Math.PI * 2);
  ctx.stroke();

  if (reached) {
    ctx.fillStyle = hsla(METRIC_HUE[content.metric] ?? 214, 0.5, 0.5, 0.14);
    ctx.beginPath();
    ctx.arc(SEAL_X, 236, SEAL_R - 24, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.textAlign = 'center';
  ctx.font = font(64, 700, STACK_NUM);
  ctx.fillStyle = reached ? ink.text : ink.textDim;
  ctx.fillText(shrinkToFit(ctx, content.valueText, (SEAL_R - 40) * 2), SEAL_X, 246);
  ctx.font = font(24, 500, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  ctx.fillText(shrinkToFit(ctx, content.unitText, (SEAL_R - 44) * 2), SEAL_X, 286);

  ctx.font = font(22, 600, STACK_BASE);
  ctx.fillStyle = reached ? ink.accent : ink.textDim;
  ctx.fillText(reached ? '已达成' : '未达成', SEAL_X, 392);
  ctx.textAlign = 'left';
}

/** 读数条：满格 = 达标，未达标按 ratio 走。比「还差多少」更直观的是看到它在走 */
function drawMeter(ctx: Ctx, ink: Ink, ratio: number, y: number): void {
  const w = 604;
  const safe = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  ctx.fillStyle = ink.hairline;
  traceRoundRect(ctx, PAD, y, w, 8, 4);
  ctx.fill();
  if (safe > 0) {
    ctx.fillStyle = ink.accent;
    traceRoundRect(ctx, PAD, y, Math.max(8, w * safe), 8, 4);
    ctx.fill();
  }
}

function drawTag(ctx: Ctx, ink: Ink, text: string, x: number, y: number): void {
  ctx.font = font(24, 600, STACK_BASE);
  const w = ctx.measureText(text).width + 34;
  ctx.fillStyle = ink.plate;
  traceRoundRect(ctx, x, y, w, 44, 22);
  ctx.fill();
  ctx.fillStyle = ink.accent;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 17, y + 23);
  ctx.textBaseline = 'alphabetic';
}

/**
 * 排版主入口：只管画，不管取数。单独导出是为了让几何能被测试钉住
 * （坐标 NaN 在画布上只会静默不画，肉眼看不出来）。
 */
export function composeAchievementCard(ctx: Ctx, content: AchievementCardContent): void {
  const ink = inkFor(content.metric);
  ctx.save();
  ctx.clearRect(0, 0, ACHIEVEMENT_W, ACHIEVEMENT_H);
  ctx.textBaseline = 'alphabetic';

  const gradient = ctx.createLinearGradient(0, 0, ACHIEVEMENT_W * 0.6, ACHIEVEMENT_H);
  gradient.addColorStop(0, ink.bgTop);
  gradient.addColorStop(1, ink.bgBottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, ACHIEVEMENT_W, ACHIEVEMENT_H);
  // 无海报可铺，用同色斜纹当氛围，免得卡面左半边空得发慌
  ctx.strokeStyle = hsla(METRIC_HUE[content.metric] ?? 214, 0.5, 0.86, 0.05);
  ctx.lineWidth = 26;
  for (let x = -320; x < ACHIEVEMENT_W + 320; x += 120) {
    ctx.beginPath();
    ctx.moveTo(x, ACHIEVEMENT_H);
    ctx.lineTo(x + 320, 0);
    ctx.stroke();
  }

  drawTag(ctx, ink, content.reached ? '观影成就' : '成就进度', PAD, 56);

  // 称号只给一行：卡面右联的印章已经占了竖向空间，两行标题会把读数条挤到印章脚下去
  ctx.fillStyle = ink.text;
  ctx.font = font(74, 700, STACK_BASE);
  ctx.fillText(shrinkToFit(ctx, content.label || '未命名成就', 620), PAD, 196);

  ctx.font = font(27, 400, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  ctx.fillText(shrinkToFit(ctx, content.caption, 620), PAD, 246);

  drawMeter(ctx, ink, content.reached ? 1 : content.ratio, 286);

  ctx.font = font(29, 600, STACK_BASE);
  ctx.fillStyle = ink.accent;
  ctx.fillText(shrinkToFit(ctx, achievementReadout(content), 620), PAD, 352);

  if (content.metric === 'hours') {
    ctx.font = font(21, 400, STACK_BASE);
    ctx.fillStyle = ink.textDim;
    ctx.fillText('观影时长为估算，非精确统计', PAD, 396);
  }

  ctx.font = font(22, 500, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  const foot = content.earnedAt
    ? `${formatDateStamp(content.earnedAt)} · 成就 ${content.earnedCount} / ${content.totalCount}`
    : `成就 ${content.earnedCount} / ${content.totalCount}`;
  ctx.fillText(foot, PAD, ACHIEVEMENT_H - 56);

  drawSeal(ctx, ink, content);

  ctx.font = font(22, 600, STACK_BASE);
  ctx.fillStyle = ink.textDim;
  ctx.textAlign = 'center';
  ctx.fillText('PEANUTMOV', SEAL_X, 456);
  ctx.textAlign = 'left';

  ctx.restore();
}

export async function renderAchievementCard(content: AchievementCardContent): Promise<Blob> {
  return drawToPng(ACHIEVEMENT_W, ACHIEVEMENT_H, (ctx) => composeAchievementCard(ctx, content));
}

/**
 * 与票根、明信片各占一个目录：成就覆盖成就，绝不覆盖用户刚存的票根或明信片。
 */
const ACHIEVEMENT_TARGET: ImageExportTarget = {
  dir: 'achievements',
  path: 'achievements/achievement.png',
  fileName: 'achievement.png',
};

export function shareAchievementCard(
  blob: Blob,
  title: string,
): Promise<{ ok: boolean; reason?: PostcardFailReason; message?: string }> {
  return shareImageBlob(blob, title, ACHIEVEMENT_TARGET);
}
