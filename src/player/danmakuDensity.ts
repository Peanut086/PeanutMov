/**
 * 进度条「弹幕密度」带的算法层（X7）
 *
 * 原料就是渲染层那份已过屏蔽词的弹幕（`danmakuComments`）：它们自带相对视频起点的秒数，
 * 与进度条同一把尺，所以这条带子不必再开取样路、也不碰引擎。
 *
 * 与 G-C05 节奏带的两处不同是有意的，都收在这层而不是散进 UI：
 * - **0 是有意义的读数**（这一格确实没人发），所以没有节奏带那个「还没看过」的 NaN 档——
 *   「整片最冷的那几分钟」本身就是用户要找的信息，画成空洞只会被读成漏画；
 * - 格数与节奏带同取 60：两条带子叠在同一条留白里时格与格必须上下对齐，
 *   否则读不出「这一段又碎又热闹」。
 *
 * 阈值都是启发式（没有逐机型标定），集中成常量便于真机调。
 */
import type { DanmakuComment } from '@/types';

/** 密度带格数：与节奏带同档，再多就是一堵墙，太少读不出疏密 */
export const DENSITY_BINS = 60;
/** 少于这么多条不画带子：三五条聚不出「哪里热闹」，只会立一根孤峰骗人 */
export const DENSITY_MIN_COMMENTS = 12;
/** 相对全片最密那一格到这个比例才算「值得跳」 */
export const DENSITY_PEAK_AT = 0.6;
/** 相邻峰值至少隔这么多格，否则密到数不清等于没标 */
export const DENSITY_PEAK_MIN_SPACING = 3;

export interface DanmakuDensityBand {
  /** 每格相对高度 0~1，按全片最密那一格归一（它铺满） */
  values: number[];
  /** 每格条数：界面那句「弹幕 N 条」念它，不念归一后的高度 */
  counts: number[];
  /** 峰值格号（升序，已按最小间距去密） */
  peaks: number[];
  /** 最密那一格的格号（-1 = 一格都没落上）：标签与验收都锚它 */
  topBin: number;
}

/**
 * 某一秒落在第几格；时长未知或负数返回 -1（不记账，也不显示）。
 *
 * 越过片尾的秒数（用户把偏移调大就会有一批）折进最后一格而不是丢掉：它们确实属于
 * 「结尾那一段」，丢掉等于让密度条在最该说话的地方少一截。
 */
export function densityBinOf(sec: number, durationSec: number): number {
  if (!(durationSec > 0) || !Number.isFinite(sec) || sec < 0) return -1;
  const ratio = Math.min(0.999999, sec / durationSec);
  return Math.floor(ratio * DENSITY_BINS);
}

/**
 * 一批弹幕 → 带子。时长未知、条数太少、一条都没落进区间，一律给 `null`——
 * 一条空带子比没有带子更误导，用户会读成「这片没人发弹幕」。
 */
export function densityBandOf(
  comments: readonly DanmakuComment[],
  durationSec: number,
): DanmakuDensityBand | null {
  if (!(durationSec > 0) || comments.length < DENSITY_MIN_COMMENTS) return null;
  const counts = new Array<number>(DENSITY_BINS).fill(0);
  for (const comment of comments) {
    const bin = densityBinOf(comment.time, durationSec);
    if (bin < 0) continue;
    counts[bin] = (counts[bin] ?? 0) + 1;
  }
  let topBin = -1;
  let max = 0;
  for (let bin = 0; bin < DENSITY_BINS; bin += 1) {
    const count = counts[bin] ?? 0;
    if (count > max) {
      max = count;
      topBin = bin;
    }
  }
  if (max <= 0) return null;
  return {
    values: counts.map((count) => count / max),
    counts,
    peaks: pickPeaks(counts, max),
    topBin,
  };
}

/** 够响才标，太挤只留最响那个：同一片高潮不该标两遍 */
function pickPeaks(counts: number[], max: number): number[] {
  const out: number[] = [];
  for (let bin = 0; bin < counts.length; bin += 1) {
    const count = counts[bin] ?? 0;
    if (count / max < DENSITY_PEAK_AT) continue;
    const last = out[out.length - 1];
    if (last !== undefined && bin - last < DENSITY_PEAK_MIN_SPACING) {
      if (count > (counts[last] ?? 0)) out[out.length - 1] = bin;
      continue;
    }
    out.push(bin);
  }
  return out;
}
