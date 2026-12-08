import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProgressSnapshot } from '@/player/ProgressReporter';
import { ProgressReporter } from '@/player/ProgressReporter';

/**
 * ProgressReporter 测试（AC-50 / AC-51 / 技术方案 9.4）
 *
 * 断言：
 * - 最小写库间隔 4s（避免 5s 采样产生双写）
 * - pause / flush 立即写入
 * - duration <= 0 不写入
 * - ≥95% 视为完结：positionSec=0, finished=true
 * - resumePosition 仅在 5%~95% 之间续播
 */
describe('ProgressReporter', () => {
  let clock = 0;
  let saved: ProgressSnapshot[];

  function make(overrides: Partial<ConstructorParameters<typeof ProgressReporter>[0]> = {}): ProgressReporter {
    saved = [];
    return new ProgressReporter({
      save: (snapshot) => {
        saved.push(snapshot);
      },
      now: () => clock,
      ...overrides,
    });
  }

  beforeEach(() => {
    clock = 1_000_000;
    saved = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('duration 无效时不写入', async () => {
    const reporter = make();
    reporter.update(30, 0);
    await reporter.flush();
    reporter.update(30, Number.NaN);
    await reporter.flush();
    expect(saved).toHaveLength(0);
    reporter.dispose();
  });

  it('flush 立即写入当前位置与时长', async () => {
    const reporter = make();
    reporter.update(300, 1000);
    await reporter.flush();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.positionSec).toBe(300);
    expect(saved[0]?.durationSec).toBe(1000);
    expect(saved[0]?.progress).toBeCloseTo(0.3, 5);
    expect(saved[0]?.finished).toBe(false);
    reporter.dispose();
  });

  it('位置未变化时 flush 不重复写库（避免与 5s 采样双写）', async () => {
    const reporter = make();
    reporter.update(100, 1000);
    await reporter.flush();
    expect(saved).toHaveLength(1);

    clock += 1000;
    await reporter.flush();
    expect(saved).toHaveLength(1);
    reporter.dispose();
  });

  it('位置变化时 flush 不受 4s 间隔限制（退出必须反映最新位置）', async () => {
    const reporter = make();
    reporter.update(100, 1000);
    await reporter.flush();
    expect(saved).toHaveLength(1);

    clock += 1000;
    reporter.update(110, 1000);
    await reporter.flush();
    expect(saved).toHaveLength(2);
    expect(saved[1]?.positionSec).toBe(110);
    reporter.dispose();
  });

  it('周期采样：每 5s 触发一次，且受 4s 最小间隔约束', async () => {
    const reporter = make();
    reporter.update(50, 1000);
    await reporter.flush(); // 建立 lastWriteAt 基线
    expect(saved).toHaveLength(1);

    reporter.update(55, 1000);
    clock += 2000; // 距上次写库仅 2s → tick 应跳过
    await reporter.tick();
    expect(saved).toHaveLength(1);

    reporter.update(80, 1000);
    clock += 4000; // 累计 6s → 允许写
    await reporter.tick();
    expect(saved).toHaveLength(2);
    expect(saved[1]?.positionSec).toBe(80);
    reporter.dispose();
  });

  it('start() 后按 5s 周期自动采样并写入', async () => {
    const reporter = make();
    reporter.update(50, 1000);
    reporter.start();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    clock += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(saved.length).toBeGreaterThanOrEqual(1);
    expect(saved[0]?.positionSec).toBe(50);
    reporter.dispose();
  });

  it('结束（finish）：≥95% 写 finished=true 且 position=0', async () => {
    const reporter = make();
    reporter.update(960, 1000);
    await reporter.finish();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.finished).toBe(true);
    expect(saved[0]?.positionSec).toBe(0);
    expect(saved[0]?.progress).toBe(1);
    reporter.dispose();
  });

  it('flush 在 95% 以上同样按完结落库（AC-51：进度 96% 重进从头）', async () => {
    const reporter = make();
    reporter.update(960, 1000);
    await reporter.flush();
    expect(saved[0]?.finished).toBe(true);
    expect(saved[0]?.positionSec).toBe(0);
    reporter.dispose();
  });

  it('95% 以下 flush 保留真实位置', async () => {
    const reporter = make();
    reporter.update(940, 1000);
    await reporter.flush();
    expect(saved[0]?.finished).toBe(false);
    expect(saved[0]?.positionSec).toBe(940);
    reporter.dispose();
  });

  it('snapshot 不做取整，progress 为 0~1', () => {
    const reporter = make();
    reporter.update(250.5, 1000);
    const snap = reporter.snapshot();
    expect(snap.positionSec).toBe(250.5);
    expect(snap.progress).toBeCloseTo(0.2505, 5);
    reporter.dispose();
  });

  it('resumePosition：5%~95% 内续播，边界与越界从 0 开始', () => {
    expect(ProgressReporter.resumePosition(300, 1000)).toBe(300);
    expect(ProgressReporter.resumePosition(50, 1000)).toBe(0); // 恰好 5% → 不续播
    expect(ProgressReporter.resumePosition(20, 1000)).toBe(0);
    expect(ProgressReporter.resumePosition(950, 1000)).toBe(0); // 恰好 95% → 完结
    expect(ProgressReporter.resumePosition(960, 1000)).toBe(0);
    expect(ProgressReporter.resumePosition(1200, 1000)).toBe(0);
    expect(ProgressReporter.resumePosition(100, 0)).toBe(0);
    expect(ProgressReporter.resumePosition(Number.NaN, 1000)).toBe(0);
  });

  it('save 抛错不阻断后续写入', async () => {
    let calls = 0;
    const reporter = new ProgressReporter({
      save: () => {
        calls += 1;
        throw new Error('db down');
      },
      now: () => clock,
    });
    reporter.update(100, 1000);
    await reporter.flush();
    expect(calls).toBe(1);

    clock += 5000;
    reporter.update(200, 1000);
    await reporter.flush();
    expect(calls).toBe(2);
    reporter.dispose();
  });

  it('dispose 后不再写入', async () => {
    const reporter = make();
    reporter.update(100, 1000);
    reporter.dispose();
    await reporter.flush();
    expect(saved).toHaveLength(0);
  });
});

/**
 * 身份令牌绑定（PL-02 批次 C）
 *
 * 「这一笔属于哪一集哪一版」必须在**采样那一刻**定下来：写库发生在 await 之后，
 * 届时 View 侧的身份可能已经翻到下一集。本组用例锁的就是令牌的原样带下，
 * 以及换内容时采样状态必须清零（否则旧集的位置会被写成新集的进度）。
 */
describe('ProgressReporter 身份令牌', () => {
  let clock = 0;

  function makeWithMeta() {
    const writes: Array<{ snapshot: ProgressSnapshot; meta: { takenAt: number; identity: unknown } }> = [];
    const reporter = new ProgressReporter({
      save: (snapshot, meta) => {
        writes.push({ snapshot, meta });
      },
      now: () => clock,
    });
    return { reporter, writes };
  }

  beforeEach(() => {
    clock = 1_000_000;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('bind 的令牌原样随快照带下，换绑后拿新的', async () => {
    const { reporter, writes } = makeWithMeta();
    reporter.bind({ origin: 'download', taskId: 'task-8' });
    reporter.update(300, 1000);
    await reporter.flush();
    expect(writes[0]?.meta.identity).toEqual({ origin: 'download', taskId: 'task-8' });

    reporter.bind({ origin: 'download', taskId: 'task-9' });
    clock += 5000;
    reporter.update(320, 1000);
    await reporter.flush();
    expect(writes[1]?.meta.identity).toEqual({ origin: 'download', taskId: 'task-9' });
    reporter.dispose();
  });

  it('takenAt 是这一次采样的时刻（陈旧判定要用它，不能用写库时刻）', async () => {
    const { reporter, writes } = makeWithMeta();
    reporter.update(300, 1000);
    await reporter.flush();
    expect(writes[0]?.meta.takenAt).toBe(clock);
    clock += 4000;
    reporter.update(340, 1000);
    await reporter.flush();
    expect(writes[1]?.meta.takenAt).toBe(clock);
    reporter.dispose();
  });

  it('resetForLoad 后任何一次 flush 都不会把旧集位置写出去', async () => {
    const { reporter, writes } = makeWithMeta();
    reporter.bind({ taskId: 'task-8' });
    reporter.update(300, 1000);
    await reporter.flush();
    expect(writes).toHaveLength(1);

    reporter.resetForLoad();
    reporter.bind({ taskId: 'task-9' });
    await reporter.flush();
    expect(writes).toHaveLength(1);
    reporter.dispose();
  });

  it('resetForLoad 清掉「与上次相同就跳过」的判据：新一集同一个起点仍会落第一笔', async () => {
    const { reporter, writes } = makeWithMeta();
    reporter.update(100, 1000);
    await reporter.flush();
    expect(writes).toHaveLength(1);

    reporter.resetForLoad();
    reporter.update(100, 1000);
    await reporter.flush();
    expect(writes).toHaveLength(2);
    expect(writes[1]?.snapshot.positionSec).toBe(100);
    expect(writes[1]?.meta.identity).toBeNull();
    reporter.dispose();
  });

  it('resetForLoad 停掉周期采样（换内容后由 finishLoad 重新 start）', async () => {
    const { reporter, writes } = makeWithMeta();
    reporter.update(100, 1000);
    reporter.start();
    reporter.resetForLoad();
    clock += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(writes).toHaveLength(0);
    reporter.dispose();
  });

  it('在飞的写没落完就换了内容：迟到的那一笔不许拿空快照写成新集进度', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocking = true;
    const writes: Array<{ snapshot: ProgressSnapshot; meta: { takenAt: number; identity: unknown } }> = [];
    const reporter = new ProgressReporter({
      save: async (snapshot, meta) => {
        writes.push({ snapshot, meta });
        if (blocking) await gate;
      },
      now: () => clock,
    });

    reporter.bind({ taskId: 'task-8' });
    reporter.update(100, 1000);
    const first = reporter.flush();
    await vi.advanceTimersByTimeAsync(0); // 让第一笔进到 await save
    blocking = false;

    clock += 6000;
    reporter.update(140, 1000);
    const second = reporter.flush();
    await vi.advanceTimersByTimeAsync(0); // 第二笔此刻卡在 await this.writing

    // 换内容：清采样状态 + 换新令牌，而第二笔还挂在上面
    reporter.resetForLoad();
    reporter.bind({ taskId: 'task-9' });
    release();
    await Promise.all([first, second]);

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ snapshot: { positionSec: 100, durationSec: 1000 }, meta: { identity: { taskId: 'task-8' } } });
    reporter.dispose();
  });
});
