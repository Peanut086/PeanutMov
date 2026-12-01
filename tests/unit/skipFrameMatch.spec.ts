/**
 * 跨版本画面模板匹配（P2 纯函数层）
 *
 * 校准的唯一价值是"别把边界算歪"，所以这里最要紧的四条：
 * 1. 单帧巧合不算数，必须有足够多的帧对互相印证；
 * 2. 结论取中位数——个别错配帧不该把整条边界拖走；
 * 3. 判定只看画面结构，压制过黑/整体偏亮这类编码差异不能拉低相似度；
 * 4. 对不上就返回 null，越界的换算结果也一律丢回去。
 */
import { describe, expect, it } from 'vitest';

import {
  MAX_ABS_DELTA_SEC,
  MIN_PAIRS,
  MIN_SCORE,
  boundaryFromMatch,
  frameSimilarity,
  matchOffset,
  type FrameSample,
} from '@/services/skipFrameMatch';

/** 确定性伪随机向量：同一场景号必得同一组数，不同场景号之间近乎正交 */
function scene(seed: number, dims = 32): number[] {
  let x = (seed + 1) * 2654435761;
  const out: number[] = [];
  for (let i = 0; i < dims; i += 1) {
    x = (x * 48271) % 2147483647;
    out.push(x / 2147483647);
  }
  return out;
}

/**
 * 场景序列取 10s 一档：采样格点也按 10s 铺，偏移量才能整除，断言不必容忍 ±5s 量化误差。
 */
function frames(times: number[], shift: number, brokenAt: number[] = []): FrameSample[] {
  return times.map((sec) => ({
    sec,
    vector: brokenAt.includes(sec) ? scene(sec * 7919 + 13) : scene(Math.floor((sec - shift) / 10)),
  }));
}

const LATTICE = [40, 50, 60, 70, 80, 90, 100, 110, 120, 130];

describe('skipFrameMatch · 相似度', () => {
  it('同一帧自比得满分，长度不符或全黑帧没有可比性', () => {
    expect(frameSimilarity(scene(1), scene(1))).toBeCloseTo(1, 6);
    expect(frameSimilarity(scene(1), scene(1).slice(0, 8))).toBe(0);
    expect(frameSimilarity([], [])).toBe(0);
    expect(frameSimilarity(new Array(16).fill(0.5), scene(3))).toBe(0);
  });

  it('整体加亮/压暗不影响判定：只看画面结构', () => {
    const base = scene(7);
    const brighter = base.map((v) => Math.min(1, v * 0.3 + 0.6));
    const darker = base.map((v) => v * 0.25);
    expect(frameSimilarity(base, brighter)).toBeGreaterThan(0.99);
    expect(frameSimilarity(base, darker)).toBeGreaterThan(0.99);
    expect(frameSimilarity(scene(7), scene(8))).toBeLessThan(MIN_SCORE);
  });
});

describe('skipFrameMatch · 偏移量投票', () => {
  it('逐字节同一素材：偏移为 0，全部帧对互相印证', () => {
    const match = matchOffset(frames(LATTICE, 0), frames(LATTICE, 0));
    expect(match).not.toBeNull();
    expect(match!.deltaSec).toBe(0);
    expect(match!.pairs).toBe(LATTICE.length);
    expect(match!.score).toBeGreaterThan(0.99);
  });

  it('目标多塞 20s 前情提要：结论是 +20，而不是逐帧各说各话', () => {
    const match = matchOffset(frames(LATTICE, 0), frames(LATTICE, 20));
    expect(match!.deltaSec).toBe(20);
  });

  it('个别帧巧合（黑场/台标）改不动中位数', () => {
    const ref = frames(LATTICE, 0);
    // 60s 与 100s 两帧换成无关内容：剩下 8 帧仍然投 +20
    const cand = frames(LATTICE, 20, [60, 100]);
    const match = matchOffset(ref, cand);
    expect(match!.deltaSec).toBe(20);
    expect(match!.pairs).toBeLessThanOrEqual(LATTICE.length - 1);
  });

  it('对不上就是不写：内容毫无关系时 pairs 或 score 一定不够', () => {
    const ref = frames(LATTICE, 0);
    const cand = frames(LATTICE, 0, LATTICE);
    expect(matchOffset(ref, cand)).toBeNull();
  });

  it('帧对不足 MIN_PAIRS 时不出结论', () => {
    const ref = frames([40, 50], 0);
    const cand = frames([60, 70], 20);
    expect(matchOffset(ref, cand)).toBeNull();
    expect(ref.length).toBeLessThan(MIN_PAIRS);
  });

  it('窗口外的偏移不参与投票：两版差得太远就当不是同一集', () => {
    const ref = frames(LATTICE, 0);
    const cand = frames(LATTICE.map((t) => t + MAX_ABS_DELTA_SEC + 60), 0);
    expect(matchOffset(ref, cand)).toBeNull();
  });

  it('maxDelta 可以收紧：窗口 30s 时 +50 的偏移搜不到', () => {
    const ref = frames([40, 50, 60, 70, 80], 0);
    const cand = frames([90, 100, 110, 120, 130], 50);
    expect(matchOffset(ref, cand)!.deltaSec).toBe(50);
    expect(matchOffset(ref, cand, { maxDelta: 30 })).toBeNull();
  });
});

describe('skipFrameMatch · 边界换算', () => {
  const match = { deltaSec: 20, pairs: 6, score: 0.95 };

  it('匹配上就把锚点秒数平移到目标版本', () => {
    expect(boundaryFromMatch(90, match, 700, { minSec: 3, maxSec: 640 })).toBe(110);
  });

  it('没匹配上返回 null（保持投影值，不动标记）', () => {
    expect(boundaryFromMatch(90, null, 700, { minSec: 3, maxSec: 640 })).toBeNull();
  });

  it('越出正片范围就丢弃：宁可不校准也不能让胶囊卡在片头片尾', () => {
    // 片头：往回挪 100s 会落到 0 之前
    expect(boundaryFromMatch(90, { ...match, deltaSec: -100 }, 700, { minSec: 3, maxSec: 640 })).toBeNull();
    // 片尾：超出 duration - MIN_CREDITS_TAIL_SEC
    expect(boundaryFromMatch(600, { ...match, deltaSec: 120 }, 700, { minSec: 3, maxSec: 640 })).toBeNull();
    // maxSec 放宽到没用：仍然受 duration - MIN_INTRO_SEC 兜底
    expect(boundaryFromMatch(600, { ...match, deltaSec: 100 }, 700, { minSec: 3, maxSec: 999 })).toBeNull();
  });

  it('时长不可信（0/NaN）时不做换算', () => {
    expect(boundaryFromMatch(90, match, 0, { minSec: 3, maxSec: 640 })).toBeNull();
    expect(boundaryFromMatch(Number.NaN, match, 700, { minSec: 3, maxSec: 640 })).toBeNull();
  });
});
