/**
 * 进度条「弹幕密度」带的算法层单测（X7）
 *
 * 这条带子的全部承诺都在这个文件里，界面只是把它画出来：
 * 1. **注入固定时刻的夹具，峰值秒位必须对齐**（验收口径），偏一格就是分母用错了；
 * 2. **0 是有意义的读数**——不像节奏带那样有「还没看过」那一档，所以整份数据里不许出现 NaN；
 * 3. 三个「宁可不画」的门槛：时长未知、条数太少、一条都没落进区间。
 *
 * 还有一条对齐契约：格数必须与 G-C05 节奏带相等，否则两条带子叠在同一段留白里时
 * 格与格对不上，「这一段又碎又热闹」就读不出来了。
 */
import { describe, expect, it } from 'vitest';

import { RHYTHM_BINS } from '@/player/cutRhythm';
import {
  DENSITY_BINS,
  DENSITY_MIN_COMMENTS,
  DENSITY_PEAK_AT,
  DENSITY_PEAK_MIN_SPACING,
  densityBandOf,
  densityBinOf,
} from '@/player/danmakuDensity';
import type { DanmakuComment } from '@/types';

const DURATION = 600;

/** 夹具只关心秒数：其余字段是给类型看的，不参与算法 */
function at(times: number[]): DanmakuComment[] {
  return times.map((time, i) => ({
    time,
    text: `#${i}`,
    color: 16777215,
    mode: 'scroll',
  })) as unknown as DanmakuComment[];
}

/** 造一份「指定格各有 N 条」的夹具：每格取中点秒，避免压线 */
function byBin(perBin: Record<number, number>, duration = DURATION): DanmakuComment[] {
  const times: number[] = [];
  for (const [bin, count] of Object.entries(perBin)) {
    const sec = ((Number(bin) + 0.5) / DENSITY_BINS) * duration;
    times.push(...Array<number>(count).fill(sec));
  }
  return at(times);
}

describe('densityBinOf · 秒与格的换算', () => {
  it('与节奏带同取 60 格：两条带子叠放时格与格必须上下对齐', () => {
    expect(DENSITY_BINS).toBe(RHYTHM_BINS);
  });

  it('整片均分，压线秒归下一格', () => {
    expect(densityBinOf(0, DURATION)).toBe(0);
    expect(densityBinOf(10, DURATION)).toBe(1);
    expect(densityBinOf(DURATION / 2, DURATION)).toBe(30);
  });

  it('时长未知、负数、非有限值一律不给格号（不记账，也不显示）', () => {
    expect(densityBinOf(30, 0)).toBe(-1);
    expect(densityBinOf(-1, DURATION)).toBe(-1);
    expect(densityBinOf(Number.NaN, DURATION)).toBe(-1);
    expect(densityBinOf(Number.POSITIVE_INFINITY, DURATION)).toBe(-1);
  });

  it('越过片尾的秒折进最后一格，而不是丢掉：偏移调大时就靠这条不塌尾', () => {
    expect(densityBinOf(DURATION, DURATION)).toBe(DENSITY_BINS - 1);
    expect(densityBinOf(DURATION * 4, DURATION)).toBe(DENSITY_BINS - 1);
  });
});

describe('densityBandOf · 峰值秒位对齐（验收口径）', () => {
  it('夹具集中在 300s，峰值格就是 300s 所在那一格', () => {
    const band = densityBandOf(
      at([...Array<number>(24).fill(300), ...Array<number>(12).fill(50)]),
      DURATION,
    );
    expect(band).not.toBeNull();
    const density = band!;
    expect(density.topBin).toBe(densityBinOf(300, DURATION));
    expect(density.peaks).toEqual([30]);
    expect(density.counts[30]).toBe(24);
    // 次热闹那格只有最密格的 0.5 倍，够不上「值得跳」，只画柱子不标点
    expect(density.peaks).not.toContain(densityBinOf(50, DURATION));
  });

  it('峰值格中点回到夹具那一秒的误差不到一格宽', () => {
    const density = densityBandOf(at(Array<number>(40).fill(412)), DURATION)!;
    const center = ((density.topBin + 0.5) / DENSITY_BINS) * DURATION;
    expect(Math.abs(center - 412)).toBeLessThan(DURATION / DENSITY_BINS);
  });

  it('高度按最密那一格归一：它铺满，其余按比例，最冷那格是 0 而不是 NaN', () => {
    const density = densityBandOf(byBin({ 10: 40, 11: 20 }), DURATION)!;
    expect(density.values[density.topBin]).toBe(1);
    expect(density.values[11]).toBeCloseTo(0.5, 5);
    expect(density.values.every(Number.isFinite)).toBe(true);
    expect(density.values.filter((v) => v === 0)).toHaveLength(DENSITY_BINS - 2);
    expect(density.counts).toHaveLength(DENSITY_BINS);
  });
});

describe('densityBandOf · 宁可不画的三个门槛', () => {
  it('时长还没报出来 → null（没有分母就没有带子）', () => {
    expect(densityBandOf(at(Array<number>(200).fill(30)), 0)).toBeNull();
  });

  it(`少于 ${DENSITY_MIN_COMMENTS} 条 → null：三五条聚不出「哪里热闹」，只会立一根孤峰骗人`, () => {
    expect(densityBandOf(at(Array<number>(DENSITY_MIN_COMMENTS - 1).fill(300)), DURATION)).toBeNull();
    expect(densityBandOf(at(Array<number>(DENSITY_MIN_COMMENTS).fill(300)), DURATION)).not.toBeNull();
  });

  it('条数够但一条都没落进区间 → null（空带子会被读成「这片没人发弹幕」）', () => {
    const junk = at(Array<number>(60).fill(Number.NaN));
    expect(densityBandOf(junk, DURATION)).toBeNull();
    expect(densityBandOf(at(Array<number>(60).fill(-5)), DURATION)).toBeNull();
  });
});

describe('densityBandOf · 峰值去密', () => {
  it(`相邻峰值至少隔 ${DENSITY_PEAK_MIN_SPACING} 格，太挤只留更响那个`, () => {
    const density = densityBandOf(
      byBin({ 10: 20, 11: 30, 14: 25 }),
      DURATION,
    )!;
    // 10 与 11 是同一处高潮：11 更响，于是 10 被顶掉；14 刚好够间距，另立一峰
    expect(density.peaks).toEqual([11, 14]);
  });

  it(`达到 ${DENSITY_PEAK_AT} 这条线才算峰，差一点点只画柱子`, () => {
    const threshold = Math.round(DENSITY_PEAK_AT * 10);
    const density = densityBandOf(
      byBin({ 3: 10, 20: threshold, 40: threshold - 1 }),
      DURATION,
    )!;
    expect(density.values[20]).toBeCloseTo(DENSITY_PEAK_AT, 5);
    expect(density.peaks).toEqual([3, 20]);
  });

  it('全片一样密时每格都过线，去密后仍然标得开（不是只标第一个）', () => {
    const density = densityBandOf(byBin({ 0: 20, 6: 20, 12: 20 }), DURATION)!;
    expect(density.peaks).toEqual([0, 6, 12]);
  });
});
