import { effectScope, nextTick, ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  traceNote: vi.fn(),
  addressAgeMs: vi.fn(),
  ttlOf: vi.fn(),
  recordStale: vi.fn(),
}));

vi.mock('@/services/playTraceService', () => ({
  playTraceService: { note: h.traceNote },
}));

vi.mock('@/services/playUrlLifetimeService', () => ({
  playUrlLifetimeService: {
    addressAgeMs: h.addressAgeMs,
    ttlOf: h.ttlOf,
    recordStale: h.recordStale,
  },
}));

import {
  ONLINE_STALL_AUTO_LIMIT,
  useOnlineStallRecovery,
  type OnlineStallRecoveryDeps,
} from '@/composables/useOnlineStallRecovery';
import type { PlaybackSource } from '@/types';

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await nextTick();
}

function setup(overrides: {
  playback?: PlaybackSource | null;
  pageAlive?: () => boolean;
  isOnline?: () => boolean;
  resolveAndLoad?: () => Promise<boolean>;
  failoverRunning?: boolean;
  pendingFailoverNav?: boolean;
} = {}) {
  const mediaId = ref<string | null>('M1');
  const playback = ref<PlaybackSource | null>(
    overrides.playback === undefined
      ? ({ url: 'https://cdn.example.com/main.m3u8', isLocal: false } as PlaybackSource)
      : overrides.playback,
  );
  const stallSignal = ref<{ positionSec: number } | null>(null);
  const failoverRunning = ref(overrides.failoverRunning ?? false);
  const playing = ref(false);
  const waiting = ref(false);
  const hasError = ref(false);
  const seek = vi.fn();
  const getState = vi.fn(() => ({ currentTime: 10 }));
  const controller = {
    flushProgress: vi.fn(async () => undefined),
    getState,
    seek,
  };
  const resolveAndLoad = vi.fn(overrides.resolveAndLoad ?? (async () => true));
  const invalidatePlayCache = vi.fn();
  const toast = vi.fn();
  const pageAlive = vi.fn(overrides.pageAlive ?? (() => true));
  const isOnline = vi.fn(overrides.isOnline ?? (() => true));

  const deps = {
    mediaId,
    playback,
    stallSignal,
    failoverRunning,
    hasPendingFailoverNavigation: () => overrides.pendingFailoverNav ?? false,
    pageAlive,
    isOnline,
    resolveAndLoad,
    controller: () => controller,
    engineKind: () => 'video',
    library: { invalidatePlayCache },
    ui: { toast },
    playing: () => playing.value,
    waiting: () => waiting.value,
    hasError: () => hasError.value,
  } as unknown as OnlineStallRecoveryDeps;

  const recovery = useOnlineStallRecovery(deps);
  return {
    recovery,
    stallSignal,
    failoverRunning,
    playing,
    waiting,
    hasError,
    seek,
    getState,
    controller,
    resolveAndLoad,
    invalidatePlayCache,
    toast,
    playback,
    isOnline,
    pageAlive,
  };
}

async function stall(stallSignal: { value: { positionSec: number } | null }, positionSec: number): Promise<void> {
  stallSignal.value = { positionSec };
  await settle();
}

beforeEach(() => {
  h.traceNote.mockClear();
  h.addressAgeMs.mockReset().mockReturnValue(120_000);
  h.ttlOf.mockReset().mockReturnValue(60_000);
  h.recordStale.mockReset().mockReturnValue(120);
});

describe('在线流停滞自动恢复（P1）', () => {
  it('连续两次自动重取址后额度用尽：第三次保留位置并交还用户，不再发请求', async () => {
    const c = setup();
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 305);

    expect(c.resolveAndLoad).toHaveBeenCalledTimes(ONLINE_STALL_AUTO_LIMIT);
    expect(c.invalidatePlayCache).toHaveBeenCalledWith('M1');
    expect(c.toast).toHaveBeenCalledWith('播放中断，正在重新获取地址', 'info', 2200);
    expect(c.seek).toHaveBeenCalledWith(300);
    expect(c.recovery.stallExhausted.value).toBe(false);
    const rounds = h.traceNote.mock.calls
      .filter((call) => call[0] === 'stall')
      .map((call) => (call[2] as { round: number }).round);
    expect(rounds).toEqual([1, 2]);

    await stall(c.stallSignal, 310);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(2);
    expect(c.recovery.stallExhausted.value).toBe(true);
    expect(c.recovery.stalledPositionSec.value).toBe(310);
  });

  it('重取址后位置偏差 ≤ 2s 不再额外 seek；resolveAndLoad 失败也不 seek', async () => {
    const c = setup();
    c.getState.mockReturnValue({ currentTime: 299 });
    await stall(c.stallSignal, 300);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(1);
    expect(c.seek).not.toHaveBeenCalled();

    // 第二次仍在额度内，但加载失败：不 seek，且这次失败仍占自动额度
    c.resolveAndLoad.mockResolvedValueOnce(false);
    await stall(c.stallSignal, 320);
    expect(c.seek).not.toHaveBeenCalled();
    await stall(c.stallSignal, 330);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(2);
    expect(c.recovery.stallExhausted.value).toBe(true);
  });

  it('本地播放、离线、兜底进行中、待换线跳转、页面不活跃均不触发自动重取址', async () => {
    const local = setup({ playback: { url: 'file:///a.mp4', isLocal: true } as PlaybackSource });
    await stall(local.stallSignal, 300);
    expect(local.resolveAndLoad).not.toHaveBeenCalled();
    expect(local.toast).not.toHaveBeenCalled();

    const offline = setup({ isOnline: () => false });
    await stall(offline.stallSignal, 300);
    expect(offline.resolveAndLoad).not.toHaveBeenCalled();

    const dead = setup({ pageAlive: () => false });
    await stall(dead.stallSignal, 300);
    expect(dead.resolveAndLoad).not.toHaveBeenCalled();

    const failingOver = setup({ failoverRunning: true });
    await stall(failingOver.stallSignal, 300);
    expect(failingOver.resolveAndLoad).not.toHaveBeenCalled();

    const pendingNav = setup({ pendingFailoverNav: true });
    await stall(pendingNav.stallSignal, 300);
    expect(pendingNav.resolveAndLoad).not.toHaveBeenCalled();
  });

  it('面板主操作：离线时提示且保留面板；在线时重置额度并从原位置重试', async () => {
    const c = setup();
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    expect(c.recovery.stallExhausted.value).toBe(true);

    c.isOnline.mockReturnValue(false);
    await expect(c.recovery.retryStalledPlayback()).resolves.toBe(false);
    expect(c.toast).toHaveBeenCalledWith('当前处于离线状态，无法重新获取地址', 'info');
    expect(c.recovery.stallExhausted.value).toBe(true);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(2);

    c.isOnline.mockReturnValue(true);
    const toastCallsBeforeManual = c.toast.mock.calls.length;
    await expect(c.recovery.retryStalledPlayback()).resolves.toBe(true);
    expect(c.recovery.stallExhausted.value).toBe(false);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(3);
    expect(c.seek).toHaveBeenLastCalledWith(300);
    expect(c.toast.mock.calls.length).toBe(toastCallsBeforeManual);
    expect(h.traceNote).toHaveBeenLastCalledWith(
      'stall',
      '用户手动重新获取播放地址',
      expect.objectContaining({ positionSec: 300 }),
    );

    // 手动重试后自动额度重新可用
    await stall(c.stallSignal, 320);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(4);
    expect(c.recovery.stallExhausted.value).toBe(false);
  });

  it('没有停滞面板时手动重试直接返回 false', async () => {
    const c = setup();
    await expect(c.recovery.retryStalledPlayback()).resolves.toBe(false);
    expect(c.resolveAndLoad).not.toHaveBeenCalled();
  });

  it('画面自行恢复只撤面板、不返还自动额度：下一次停滞直接进入交还态', async () => {
    const c = setup();
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    expect(c.recovery.stallExhausted.value).toBe(true);

    c.playing.value = true;
    await settle();
    expect(c.recovery.stallExhausted.value).toBe(false);

    await stall(c.stallSignal, 350);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(2);
    expect(c.recovery.stallExhausted.value).toBe(true);
    expect(c.recovery.stalledPositionSec.value).toBe(350);
  });

  it('resetStallRecovery 清面板并重置额度（换集/换片复用）', async () => {
    const c = setup();
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    await stall(c.stallSignal, 300);
    c.recovery.resetStallRecovery();
    expect(c.recovery.stallExhausted.value).toBe(false);
    expect(c.recovery.stalledPositionSec.value).toBeNull();

    await stall(c.stallSignal, 301);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(3);
    expect(c.recovery.stallExhausted.value).toBe(false);
  });

  it('作用域销毁时复位，卸载后不再响应停滞信号', async () => {
    const scope = effectScope();
    const mediaId = ref<string | null>('M1');
    const playback = ref<PlaybackSource | null>({
      url: 'https://cdn.example.com/main.m3u8',
      isLocal: false,
    } as PlaybackSource);
    const stallSignal = ref<{ positionSec: number } | null>(null);
    const seek = vi.fn();
    const controller = {
      flushProgress: vi.fn(async () => undefined),
      getState: () => ({ currentTime: 10 }),
      seek,
    };
    const resolveAndLoad = vi.fn(async () => true);
    const recovery = scope.run(() =>
      useOnlineStallRecovery({
        mediaId,
        playback,
        stallSignal,
        failoverRunning: ref(false),
        hasPendingFailoverNavigation: () => false,
        pageAlive: () => true,
        isOnline: () => true,
        resolveAndLoad,
        controller: () => controller as never,
        engineKind: () => 'video',
        library: { invalidatePlayCache: vi.fn() },
        ui: { toast: vi.fn() },
        playing: () => false,
        waiting: () => false,
        hasError: () => false,
      } as unknown as OnlineStallRecoveryDeps),
    )!;
    await stall(stallSignal, 300);
    await stall(stallSignal, 300);
    await stall(stallSignal, 300);
    expect(recovery.stallExhausted.value).toBe(true);
    expect(resolveAndLoad).toHaveBeenCalledTimes(2);

    scope.stop();
    expect(recovery.stallExhausted.value).toBe(false);
    await stall(stallSignal, 310);
    expect(resolveAndLoad).toHaveBeenCalledTimes(2);
  });
});
