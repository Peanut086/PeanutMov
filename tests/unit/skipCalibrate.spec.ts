/**
 * 跨版本自动校准的编排层（P2）
 *
 * 抽帧/解码全部注入，这里只验编排该守的纪律——写库口径与"什么时候坚决不写"：
 * 1. 匹配上才写，且秒数必须落在正片范围内；一侧越界不连累另一侧；
 * 2. 置信由**较弱那侧**折算，且永远低于人工档；
 * 3. 没有指纹就没有落脚点，一行都不写；
 * 4. 队列串行 + 按版本去重，任何一集失败都不能把后面的集数带崩。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_CALIBRATE_DELTA_SEC,
  SAMPLE_SPAN_SEC,
  calibrateJob,
  enqueueCalibration,
  pendingCalibrations,
  resetCalibrationQueue,
  runCalibrationQueue,
  sampleTimes,
  type CalibrateDeps,
  type CalibrateJob,
} from '@/services/skipCalibrate';
import { MAX_FRAMES_PER_CALL } from '@/native/mediaToolPlugin';
import { skipMarkService } from '@/services/skipMarkService';
import { skipMarkIdOf, showRefOf } from '@/services/skipProjection';
import { logger } from '@/shared/logger';
import type { SkipCalibration, SkipMarkRecord } from '@/types';

const SHOW = 's:破刃之剑#2';
const ANCHOR_PATH = 'downloads/src1/item-a/ep1.ts';
const TARGET_PATH = 'downloads/src2/item-b/ep1.ts';
const DIGEST = 'sha256:target';

/** 确定性伪随机向量：同一场景号同一组数，不同场景号近乎正交 */
function scene(seed: number, dims = 24): number[] {
  let x = (seed + 1) * 2654435761;
  const out: number[] = [];
  for (let i = 0; i < dims; i += 1) {
    x = (x * 48271) % 2147483647;
    out.push(x / 2147483647);
  }
  return out;
}

/** 10s 一档的场景序列（采样步长 15s，落在同一格点上，偏移量才是精确的） */
function contentAt(sec: number): number[] {
  return scene(Math.floor(sec / 10));
}

function anchorRecord(patch: Partial<SkipMarkRecord> = {}): SkipMarkRecord {
  return {
    id: skipMarkIdOf(SHOW, 1),
    showKey: SHOW,
    season: 2,
    episodeNumber: 1,
    introEndSec: 90,
    creditsStartSec: 540,
    refDurationSec: 600,
    originMediaId: 'src1:item-a',
    originDigest: 'sha256:anchor',
    source: 'manual',
    verified: true,
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  } as SkipMarkRecord;
}

function jobOf(patch: Partial<CalibrateJob> = {}): CalibrateJob {
  return {
    showKey: SHOW,
    episodeNumber: 1,
    mediaId: 'src2:item-b',
    title: '破刃之剑 第二季 第1集',
    targetPath: TARGET_PATH,
    anchorPath: ANCHOR_PATH,
    durationSec: 700,
    digest: DIGEST,
    anchor: anchorRecord(),
    ...patch,
  };
}

interface Fake {
  deps: CalibrateDeps;
  put: ReturnType<typeof vi.fn>;
  reads: { path: string; timesMs: number[] }[];
}

/**
 * 假解码器：目标版开头多（少）塞 `delta` 秒，于是 `target(t)` 的画面等于 `anchor(t - delta)`。
 * 这正是校准要学的东西——把锚点秒数平移到新版上。
 */
function fakeDeps(opts: {
  delta?: number;
  framesAvailable?: boolean;
  putResult?: boolean;
  existing?: SkipCalibration | null;
  throwOnFirstRead?: boolean;
} = {}): Fake {
  const delta = opts.delta ?? 30;
  const reads: Fake['reads'] = [];
  const put = vi.fn(async () => opts.putResult !== false);
  let readCount = 0;
  const deps: CalibrateDeps = {
    sampleFrames: async (path, timesMs) => {
      readCount += 1;
      if (opts.throwOnFirstRead && readCount === 1) throw new Error('解码器挂了');
      reads.push({ path, timesMs });
      if (opts.framesAvailable === false) return null;
      return timesMs.map((t) => `${path}@${t}`);
    },
    decodeFrame: async (tag) => {
      const [path, ms] = tag.split('@');
      const sec = Number(ms) / 1000;
      return path === TARGET_PATH ? contentAt(sec - delta) : contentAt(sec);
    },
    get: async () => opts.existing ?? null,
    put,
  };
  return { deps, put, reads };
}

function rowOf(fake: Fake): SkipCalibration {
  return fake.put.mock.calls[0]![0] as SkipCalibration;
}

beforeEach(() => {
  resetCalibrationQueue();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('skipCalibrate · 采样窗口', () => {
  it('按步长铺满边界邻域', () => {
    expect(sampleTimes(90, 600)).toEqual([45, 60, 75, 90, 105, 120, 135]);
  });

  it('贴近开头的边界不收负数时刻，贴近末尾的不越出时长', () => {
    expect(sampleTimes(10, 600)).toEqual([0, 15, 30, 45]);
    expect(sampleTimes(590, 600)).toEqual([545, 560, 575, 590]);
  });

  it('中心点已在时长之外时退化成单点', () => {
    expect(sampleTimes(1000, 600)).toEqual([599]);
  });
});

describe('skipCalibrate · 单集校准', () => {
  it('两侧都对上：写一行按指纹的边界，秒数平移量与画面偏移一致', async () => {
    const fake = fakeDeps({ delta: 30 });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    expect(outcome.saved).toBe(true);
    expect(outcome.reason).toBeUndefined();
    expect(outcome.introDeltaSec).toBe(30);
    expect(outcome.creditsDeltaSec).toBe(30);
    expect(rowOf(fake)).toMatchObject({
      digest: DIGEST,
      showKey: SHOW,
      episodeNumber: 1,
      introEndSec: 120,
      creditsStartSec: 570,
      refDurationSec: 700,
      confidence: 0.84,
    });
    expect(rowOf(fake).score).toBeGreaterThan(0.99);
    expect(rowOf(fake).pairs).toBeGreaterThanOrEqual(3);
    // 机器量出来的永远低于人工档（0.85），进度条才画虚线、胶囊才写「沿用」
    expect(rowOf(fake).confidence).toBeLessThan(0.85);
  });

  it('目标比锚点短 30s：偏移为负，两侧照样落笔', async () => {
    const fake = fakeDeps({ delta: -30 });
    const outcome = await calibrateJob(jobOf({ durationSec: 640 }), fake.deps);
    expect(outcome.saved).toBe(true);
    expect(outcome.introDeltaSec).toBe(-30);
    expect(rowOf(fake).introEndSec).toBe(60);
    expect(rowOf(fake).creditsStartSec).toBe(510);
  });

  it('一侧越界不连累另一侧：片头被推出正片就丢片头，片尾仍写', async () => {
    const fake = fakeDeps({ delta: -30 });
    const job = jobOf({ durationSec: 640, anchor: anchorRecord({ introEndSec: 20 }) });
    const outcome = await calibrateJob(job, fake.deps);
    expect(outcome.saved).toBe(true);
    expect(outcome.introDeltaSec).toBeNull();
    expect(outcome.creditsDeltaSec).toBe(-30);
    expect(rowOf(fake).introEndSec).toBeNull();
    expect(rowOf(fake).creditsStartSec).toBe(510);
  });

  it('锚点两侧都没数：不动库，原因写清 no-boundary', async () => {
    const fake = fakeDeps();
    const job = jobOf({ anchor: anchorRecord({ introEndSec: null, creditsStartSec: null }) });
    const outcome = await calibrateJob(job, fake.deps);
    expect(outcome).toMatchObject({ episodeNumber: 1, saved: false, reason: 'no-boundary' });
    expect(fake.reads).toHaveLength(0);
    expect(fake.put).not.toHaveBeenCalled();
  });

  it('抽不到帧（插件不可用/文件被清）：no-frames 且不写', async () => {
    const fake = fakeDeps({ framesAvailable: false });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    expect(outcome).toMatchObject({ saved: false, reason: 'no-frames' });
    expect(fake.put).not.toHaveBeenCalled();
  });

  it('偏移超出搜索窗就当不是同一集：no-match 且不写', async () => {
    const fake = fakeDeps({ delta: MAX_CALIBRATE_DELTA_SEC + 60 });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    expect(outcome).toMatchObject({ saved: false, reason: 'no-match' });
    expect(fake.put).not.toHaveBeenCalled();
  });

  it('没有指纹就没有落脚点：匹配得再好也不写', async () => {
    const fake = fakeDeps({ delta: 30 });
    const outcome = await calibrateJob(jobOf({ digest: null }), fake.deps);
    expect(outcome).toMatchObject({ saved: false, reason: 'no-match' });
    expect(fake.put).not.toHaveBeenCalled();
  });

  it('重算只更新时间，createdAt 留住', async () => {
    const existing: SkipCalibration = {
      digest: DIGEST,
      showKey: SHOW,
      episodeNumber: 1,
      introEndSec: 1,
      creditsStartSec: 2,
      refDurationSec: 700,
      score: 0.8,
      pairs: 3,
      confidence: 0.6,
      createdAt: 111,
      updatedAt: 222,
    };
    const fake = fakeDeps({ delta: 30, existing });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    expect(outcome.saved).toBe(true);
    expect(rowOf(fake).createdAt).toBe(111);
    expect(rowOf(fake).updatedAt).toBeGreaterThan(111);
  });

  it('写库被拒（put 返回 false）时如实报未落笔', async () => {
    const fake = fakeDeps({ delta: 30, putResult: false });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    expect(outcome.saved).toBe(false);
    expect(outcome.reason).toBeUndefined();
    expect(fake.put).toHaveBeenCalledTimes(1);
  });

  it('锚点没有分母（refDurationSec=0）时按新版时长当基准，仍可校准', async () => {
    const fake = fakeDeps({ delta: 30 });
    const job = jobOf({ anchor: anchorRecord({ refDurationSec: 0 }) });
    const outcome = await calibrateJob(job, fake.deps);
    expect(outcome.saved).toBe(true);
    expect(rowOf(fake).introEndSec).toBe(120);
  });
});

describe('skipCalibrate · 串行队列', () => {
  it('整季通用锚点与无集号不入队', () => {
    expect(enqueueCalibration(jobOf({ episodeNumber: 0 }))).toBe(false);
    expect(enqueueCalibration(jobOf({ episodeNumber: -1 }))).toBe(false);
    expect(pendingCalibrations()).toBe(0);
  });

  it('同集同版本重复入队会被去掉，同集不同版本各跑一遍', () => {
    expect(enqueueCalibration(jobOf())).toBe(true);
    expect(enqueueCalibration(jobOf())).toBe(false);
    // 换指纹 = 换素材，边界本来就该各算各的
    expect(enqueueCalibration(jobOf({ mediaId: 'src3:item-c', digest: 'sha256:other' }))).toBe(true);
    expect(enqueueCalibration(jobOf({ mediaId: 'src3:item-c', digest: 'sha256:other' }))).toBe(false);
    expect(pendingCalibrations()).toBe(2);
  });

  it('排空后队列为空，并把结果标成"立刻生效"', async () => {
    const invalidate = vi.spyOn(skipMarkService, 'invalidateCalibration').mockResolvedValue(undefined);
    enqueueCalibration(jobOf());
    enqueueCalibration(jobOf({ episodeNumber: 2, mediaId: 'm2', digest: 'sha256:ep2' }));
    await runCalibrationQueue(fakeDeps({ delta: 30 }).deps);
    expect(pendingCalibrations()).toBe(0);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(invalidate.mock.calls.map((c) => c[0])).toEqual([DIGEST, 'sha256:ep2']);
  });

  it('未落笔的集数不去刷新播放层', async () => {
    const invalidate = vi.spyOn(skipMarkService, 'invalidateCalibration').mockResolvedValue(undefined);
    enqueueCalibration(jobOf({ anchor: anchorRecord({ introEndSec: null, creditsStartSec: null }) }));
    await runCalibrationQueue(fakeDeps({ delta: 30 }).deps);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('同一时刻只跑一路：并发调用共用同一次排空', async () => {
    vi.spyOn(skipMarkService, 'invalidateCalibration').mockResolvedValue(undefined);
    const fake = fakeDeps({ delta: 30 });
    let inFlight = 0;
    let peak = 0;
    const deps: CalibrateDeps = {
      ...fake.deps,
      sampleFrames: async (path, timesMs) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const out = await fake.deps.sampleFrames(path, timesMs);
        inFlight -= 1;
        return out;
      },
    };
    enqueueCalibration(jobOf({ episodeNumber: 1 }));
    enqueueCalibration(jobOf({ episodeNumber: 2, mediaId: 'm2', digest: 'd2' }));
    enqueueCalibration(jobOf({ episodeNumber: 3, mediaId: 'm3', digest: 'd3' }));
    await Promise.all([runCalibrationQueue(deps), runCalibrationQueue(deps)]);
    expect(peak).toBe(1);
    expect(pendingCalibrations()).toBe(0);
  });

  it('某一集抛错不影响后面的集数', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(skipMarkService, 'invalidateCalibration').mockResolvedValue(undefined);
    const fake = fakeDeps({ delta: 30, throwOnFirstRead: true });
    enqueueCalibration(jobOf({ episodeNumber: 1 }));
    enqueueCalibration(jobOf({ episodeNumber: 2, mediaId: 'm2', digest: 'd2' }));
    await runCalibrationQueue(fake.deps);
    expect(pendingCalibrations()).toBe(0);
    expect(fake.put).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });

  it('窗口口径：锚点只看边界邻域，目标铺开一个偏移窗', async () => {
    const fake = fakeDeps({ delta: 30 });
    await calibrateJob(jobOf(), fake.deps);
    const timesOf = (path: string) => fake.reads.filter((r) => r.path === path).flatMap((r) => r.timesMs);
    const anchor = timesOf(ANCHOR_PATH);
    const target = timesOf(TARGET_PATH);
    const introSpan = SAMPLE_SPAN_SEC * 1000;
    const inIntro = (list: number[]) => list.filter((ms) => ms <= 300_000);
    expect(Math.max(...inIntro(anchor))).toBeLessThanOrEqual(90_000 + introSpan);
    expect(Math.max(...inIntro(target))).toBeGreaterThanOrEqual(90_000 + introSpan + MAX_CALIBRATE_DELTA_SEC * 1000);
    expect(Math.min(...target)).toBe(0);
  });
});

/**
 * 原生 `MediaToolPlugin.MAX_FRAMES` 只收 24 点，超了是整条请求被拒（`E_INVALID_INPUT`），
 * 不是截断。真机踩过一次：两侧边界都标过的集，目标侧要 40+ 点，结果一帧没取到，
 * 校准整条链路静默失效——所以分片必须测住。
 */
describe('skipCalibrate · 原生抽帧上限', () => {
  it('目标侧点数超过原子上限时切片请求，一次都不越界', async () => {
    const fake = fakeDeps({ delta: 30 });
    const outcome = await calibrateJob(jobOf(), fake.deps);
    const target = fake.reads.filter((r) => r.path === TARGET_PATH);
    const merged = target.flatMap((r) => r.timesMs);

    expect(merged.length).toBeGreaterThan(MAX_FRAMES_PER_CALL);
    expect(target.length).toBeGreaterThan(1);
    expect(fake.reads.every((r) => r.timesMs.length <= MAX_FRAMES_PER_CALL)).toBe(true);
    // 切片不能丢点、重排或重复：合起来仍是那份升序时刻表
    expect(merged).toEqual([...merged].sort((a, b) => a - b));
    expect(new Set(merged).size).toBe(merged.length);
    expect(outcome.saved).toBe(true);
  });

  it('一帧都取不到时写 warn（生产包看得见），只是对不上画面仍按 debug 降级', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(skipMarkService, 'invalidateCalibration').mockResolvedValue(undefined);
    const fake = fakeDeps({ framesAvailable: false });
    enqueueCalibration(jobOf({ episodeNumber: 1 }));
    await runCalibrationQueue(fake.deps);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(debug).not.toHaveBeenCalled();
  });
});

describe('skipCalibrate · 作品键口径', () => {
  it('记录按作品身份键落库，不是拿 mediaId 冒充标题或键', async () => {
    const fake = fakeDeps({ delta: 30 });
    const job = jobOf({ showKey: showRefOf('破刃之剑 第二季 第1集', 'src2:item-b').showKey });
    await calibrateJob(job, fake.deps);
    expect(rowOf(fake).showKey).toBe(SHOW);
    expect(rowOf(fake).showKey).not.toContain('src2:item-b');
  });
});
