/**
 * 年度报告卡（F07A）
 *
 * 把当前选中的自然年画成一张可分享的卡。尺寸沿用成就卡与票根卡，避免同一个相册里出现
 * 多种比例；卡片不读取海报、不请求网络，源数据只有报告已经算出的本地统计。
 */
import type { AnnualReportCardContent } from '@/shared/annualReportCard';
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

export const ANNUAL_REPORT_W = TICKET_W;
export const ANNUAL_REPORT_H = TICKET_H;

const PAD = 64;
const HUE = 32;
const PANEL_X = 612;
const PANEL_Y = 80;
const PANEL_W = 404;
const PANEL_H = 380;
const LEFT_W = PANEL_X - PAD * 2;

type Ctx = CanvasRenderingContext2D;

function ink(): Ink {
  return inkOf({ h: HUE, s: 0.42, l: 0.55 });
}

function drawTag(ctx: Ctx, inkColor: Ink, text: string): void {
  ctx.font = font(24, 600, STACK_BASE);
  const width = ctx.measureText(text).width + 34;
  ctx.fillStyle = inkColor.plate;
  traceRoundRect(ctx, PAD, 56, width, 44, 22);
  ctx.fill();
  ctx.fillStyle = inkColor.accent;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, PAD + 17, 79);
  ctx.textBaseline = 'alphabetic';
}

function drawPanel(ctx: Ctx, inkColor: Ink): void {
  ctx.fillStyle = hsla(HUE, 0.42, 0.58, 0.08);
  traceRoundRect(ctx, PANEL_X, PANEL_Y, PANEL_W, PANEL_H, 26);
  ctx.fill();
  ctx.strokeStyle = inkColor.hairline;
  ctx.lineWidth = 2;
  traceRoundRect(ctx, PANEL_X, PANEL_Y, PANEL_W, PANEL_H, 26);
  ctx.stroke();
}

function drawStat(ctx: Ctx, inkColor: Ink, index: number, label: string, value: string): void {
  const labelY = PANEL_Y + 52 + index * 80;
  ctx.font = font(23, 500, STACK_BASE);
  ctx.fillStyle = inkColor.textDim;
  ctx.fillText(shrinkToFit(ctx, label, PANEL_W - 68), PANEL_X + 34, labelY);
  ctx.font = font(40, 700, STACK_NUM);
  ctx.fillStyle = inkColor.text;
  ctx.fillText(
    shrinkToFit(ctx, value, PANEL_W - 68),
    PANEL_X + 34,
    labelY + 42,
  );
}

export function composeAnnualReportCard(ctx: Ctx, content: AnnualReportCardContent): void {
  const inkColor = ink();
  ctx.save();
  ctx.clearRect(0, 0, ANNUAL_REPORT_W, ANNUAL_REPORT_H);
  ctx.textBaseline = 'alphabetic';

  const gradient = ctx.createLinearGradient(0, 0, ANNUAL_REPORT_W * 0.65, ANNUAL_REPORT_H);
  gradient.addColorStop(0, inkColor.bgTop);
  gradient.addColorStop(1, inkColor.bgBottom);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, ANNUAL_REPORT_W, ANNUAL_REPORT_H);

  ctx.strokeStyle = hsla(HUE, 0.5, 0.86, 0.05);
  ctx.lineWidth = 26;
  for (let x = -320; x < ANNUAL_REPORT_W + 320; x += 120) {
    ctx.beginPath();
    ctx.moveTo(x, ANNUAL_REPORT_H);
    ctx.lineTo(x + 320, 0);
    ctx.stroke();
  }

  drawTag(ctx, inkColor, '年度观影报告');

  ctx.font = font(66, 700, STACK_NUM);
  ctx.fillStyle = inkColor.text;
  ctx.fillText(shrinkToFit(ctx, `${content.year} 年`, LEFT_W), PAD, 194);

  ctx.font = font(104, 700, STACK_NUM);
  ctx.fillStyle = inkColor.accent;
  const hoursText = shrinkToFit(ctx, content.hoursText, LEFT_W - 124);
  ctx.fillText(hoursText, PAD, 330);
  ctx.font = font(30, 500, STACK_BASE);
  ctx.fillStyle = inkColor.textDim;
  ctx.fillText('小时', PAD + ctx.measureText(hoursText).width + 18, 330);

  let textY = 392;
  if (content.topTitle) {
    ctx.font = font(25, 500, STACK_BASE);
    ctx.fillStyle = inkColor.text;
    ctx.fillText(shrinkToFit(ctx, `投入最多 《${content.topTitle}》`, LEFT_W), PAD, textY);
    textY += 36;
  }
  if (content.tasteSummary) {
    ctx.font = font(23, 400, STACK_BASE);
    ctx.fillStyle = inkColor.textDim;
    ctx.fillText(shrinkToFit(ctx, content.tasteSummary, LEFT_W), PAD, textY);
  }

  ctx.font = font(20, 400, STACK_BASE);
  ctx.fillStyle = inkColor.textDim;
  ctx.fillText('时长为估算，月份按最后观看归月', PAD, 470);

  ctx.font = font(20, 500, STACK_BASE);
  ctx.fillStyle = inkColor.textDim;
  ctx.fillText('PEANUTMOV', PAD, 510);
  ctx.textAlign = 'right';
  ctx.fillText(`${formatDateStamp()} 生成`, ANNUAL_REPORT_W - PAD, 510);
  ctx.textAlign = 'left';

  drawPanel(ctx, inkColor);
  drawStat(ctx, inkColor, 0, '观看作品', `${content.titleCount} 部`);
  drawStat(ctx, inkColor, 1, '看完', `${content.finishedCount} 部`);
  drawStat(ctx, inkColor, 2, '活跃天数', `${content.activeDays} 天`);
  drawStat(ctx, inkColor, 3, '最长连续', `${content.streakDays} 天`);

  ctx.restore();
}

export async function renderAnnualReportCard(content: AnnualReportCardContent): Promise<Blob> {
  return drawToPng(ANNUAL_REPORT_W, ANNUAL_REPORT_H, (ctx) => composeAnnualReportCard(ctx, content));
}

const ANNUAL_REPORT_TARGET: ImageExportTarget = {
  dir: 'reports',
  path: 'reports/annual-report.png',
  fileName: 'annual-report.png',
};

export function shareAnnualReportCard(
  blob: Blob,
  title: string,
): Promise<{ ok: boolean; reason?: PostcardFailReason; message?: string }> {
  return shareImageBlob(blob, title, ANNUAL_REPORT_TARGET);
}
