/**
 * A-B 复读的控制器接线（X9）
 *
 * 区间合法性在 `tests/unit/abLoop.spec.ts` 里钉，这份钉的是**运行时那三句**：
 * 1. 越过 B 的那一帧回 A，落点就是 A 的原样秒数（验收口径「落点恒在区间内」，
 *    这里连 5 轮都数得出来）；
 * 2. 一次定位没落地之前不叠第二次——原生侧 1s 才回报一次，不挡就会在 B 点上叠一堆 seek；
 * 3. 换线路把时长改了、区间被顶过完播线时，**撤掉循环并说出来**：继续循环等于每轮往历史
 *    写一条「看完这集」，还会连带触发连播与自动清理删成品。
 *
 * 走的是真实链路：原生引擎轮询 `ExoPlayer.progress()` → `onTimeUpdate` → 控制器，
 * 断言落在 `ExoPlayer.seek({ positionMs })` 上——那是用户真正能感知的落点。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const h = vi.hoisted(() => {
  const stateListeners = new Set<(data: Record<string, unknown>) => void>();
  const fakes = {
    prepare: vi.fn(async (_opts: unknown) => undefined),
    setRect: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    seek: vi.fn(async (_opts: { positionMs: number }) => undefined),
    setRate: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setResizeMode: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    progress: vi.fn(async () => ({ positionMs: 1_000, durationMs: 600_000, droppedFrames: 0 })),
  };
  return { stateListeners, fakes };
});

vi.mock('@/native/exoPlayerPlugin', () => ({
  ExoPlayer: {
    ...h.fakes,
    addListener: vi.fn(async (_event: string, cb: (data: Record<string, unknown>) => void) => {
      h.stateListeners.add(cb);
      return { remove: async () => h.stateListeners.delete(cb) };
    }),
  },
  exoHeadersOf: (headers: Record<string, string>) =>
    Object.entries(headers).map(([key, value]) => ({ key, value })),
  isExoPlayerAvailable: vi.fn(async () => true),
  getExoPlayerStatus: vi.fn(async () => ({
    available: true,
    supported: true,
    safeMode: false,
    reason: null,
  })),
}));

import type { PlaybackSource } from '@/types';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';

function emitState(data: Record<string, unknown>): void {
  for (const cb of [...h.stateListeners]) cb(data);
}

function makeSource(format: PlaybackSource['format'] = 'mp4'): PlaybackSource {
  return {
    url: `file:///data/user/0/com.qoder.cinema/files/downloads/media-1/ep-1.${format}`,
    localPath: `downloads/media-1/ep-1.${format}`,
    format,
    headers: {},
    subtitles: [],
    lineId: 'local',
    quality: null,
    expiresAt: null,
    isLocal: true,
  };
}

function makeOptions(durationMs = 600_000, episodeId = 'episode-1'): PlayerLoadOptions {
  h.fakes.progress.mockImplementation(async () => ({
    positionMs: 1_000,
    durationMs,
    droppedFrames: 0,
  }));
  return {
    mediaId: 'media-1',
    episodeId,
    lineId: 'local',
    title: '测试影片',
    posterUrl: null,
    playback: makeSource(),
    startPositionSec: 0,
    totalEpisodes: 1,
    episodes: [{ episodeId, number: 1, title: '第 1 集' }],
    preferLocal: true,
    preferNativeEngine: true,
  };
}

function mount(ctl: PlayerController): void {
  const el = document.createElement('div');
  document.body.appendChild(el);
  ctl.mount(el);
}

/** 起播并把播放头放到指定秒（走真实轮询，不碰私有方法） */
async function boot(ctl: PlayerController, positionMs: number, durationMs = 600_000): Promise<void> {
  const running = ctl.load(makeOptions(durationMs));
  await vi.advanceTimersByTimeAsync(0);
  emitState({ state: 'ready', duration: durationMs, positionMs });
  emitState({ state: 'firstframe', positionMs });
  await running;
  h.fakes.progress.mockImplementation(async () => ({ positionMs, durationMs, droppedFrames: 0 }));
  await vi.advanceTimersByTimeAsync(1_000);
}

/** 下一帧引擎报这个位置 */
async function tick(positionMs: number, durationMs = 600_000): Promise<void> {
  h.fakes.progress.mockImplementation(async () => ({ positionMs, durationMs, droppedFrames: 0 }));
  await vi.advanceTimersByTimeAsync(1_000);
}

const seekTargets = (): number[] =>
  h.fakes.seek.mock.calls.map((call) => (call[0] as { positionMs: number }).positionMs);

describe('PlayerController · A-B 复读（X9）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    h.stateListeners.clear();
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('越过 B 的那一帧跳回 A：五轮循环，落点全是 10.000s', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    await boot(ctl, 1_000);
    expect(ctl.setAbLoop({ startSec: 10, endSec: 20 })).toBe(true);
    h.fakes.seek.mockClear();

    // 五轮：上一次定位落地 → 区间内走两步 → 越过 B 回 A
    for (let round = 0; round < 5; round += 1) {
      await tick(10_200);
      await tick(14_000);
      await tick(19_500);
      await tick(20_400);
    }
    expect(seekTargets()).toEqual([10_000, 10_000, 10_000, 10_000, 10_000]);
    expect(ctl.getAbLoop()).toEqual({ startSec: 10, endSec: 20 });
    await ctl.destroy();
  });

  it('一次定位没落地之前不叠第二次 seek', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    await boot(ctl, 15_000);
    ctl.setAbLoop({ startSec: 10, endSec: 20 });
    h.fakes.seek.mockClear();

    // 原生 1s 一轮：连报两帧仍在 B 之外（那次 seek 还没回报），只该起跳一次
    await tick(20_400);
    await tick(20_400);
    expect(seekTargets()).toEqual([10_000]);
    await ctl.destroy();
  });

  it('取消后不回跳：清除区间，播放头继续往前走', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    await boot(ctl, 15_000);
    ctl.setAbLoop({ startSec: 10, endSec: 20 });
    await tick(20_400);
    expect(seekTargets()).toEqual([10_000]);

    expect(ctl.setAbLoop(null)).toBe(true);
    h.fakes.seek.mockClear();
    await tick(24_000);
    await tick(30_000);
    expect(seekTargets()).toEqual([]);
    expect(ctl.getAbLoop()).toBeNull();
    await ctl.destroy();
  });

  it('时长后到把区间顶过完播线：撤掉循环并说清原因，不再 seek', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const notices = vi.fn();
    mount(ctl);
    // 起播时时长未知（原生常见），区间先按用户点的两个位置挂着
    const running = ctl.load(makeOptions(0));
    await vi.advanceTimersByTimeAsync(0);
    emitState({ state: 'ready', duration: 0, positionMs: 1_000 });
    emitState({ state: 'firstframe', positionMs: 1_000 });
    await running;
    ctl.on('notice', notices);
    h.fakes.seek.mockClear();
    // 300s 的片子把 B 定在 290s：越过 0.95 那条线，循环每轮都会写成完播
    expect(ctl.setAbLoop({ startSec: 280, endSec: 290 })).toBe(true);
    expect(ctl.getAbLoop()).toEqual({ startSec: 280, endSec: 290 });

    // 引擎报出真实时长 → 下一帧就该撤，而不是等到 B 点再撤
    await tick(281_000, 300_000);
    expect(ctl.getAbLoop()).toBeNull();
    expect(seekTargets()).toEqual([280_000]);
    expect(notices).toHaveBeenCalledWith({ message: '复读区间越过完播线，已停止循环' });
    await ctl.destroy();
  });

  it('换集作废：新集不顶着旧集的两个点循环', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    await boot(ctl, 15_000);
    ctl.setAbLoop({ startSec: 10, endSec: 20 });
    expect(ctl.getAbLoop()).toEqual({ startSec: 10, endSec: 20 });

    // 切集是同一个控制器再 load 一次（路由参数变更，播放页不重建）
    const running = ctl.load(makeOptions(600_000, 'episode-2'));
    await vi.advanceTimersByTimeAsync(0);
    emitState({ state: 'ready', duration: 600_000, positionMs: 2_000 });
    emitState({ state: 'firstframe', positionMs: 2_000 });
    await running;
    expect(ctl.getAbLoop()).toBeNull();

    h.fakes.seek.mockClear();
    await tick(21_000);
    expect(seekTargets()).toEqual([]);
    await ctl.destroy();
  });

  it('没有激活字幕轨时台词代理给空数组（X6 的「没有文本」就长这样）', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    expect(ctl.getSubtitleCues()).toEqual([]);
    await ctl.destroy();
  });
});
