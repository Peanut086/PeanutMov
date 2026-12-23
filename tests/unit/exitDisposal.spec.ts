/**
 * 退出收口的可达性（HM-03B 复验，2026-12-10 真机暴露的失效形态）
 *
 * 上一轮把「应用根部接线」记成已完成，真机实测证明它在 Android 上从不执行：整轮 logcat
 * `媒体库会话缓存已收口` 命中 0 条。根因是接线只挂在根组件 `onUnmounted`，而 Capacitor 退出走
 * `App.exitApp()`（activity finish），根组件从不卸载——单测直接调 `disposeAllStores()` 才让它看起来是绿的。
 *
 * 这里钉的是「触发点真的通向收口」这件事，四件：
 * 1. Web 真卸载（`pagehide` 且 `persisted === false`）触发，进 bfcache 不触发；
 * 2. 原生 `exitApp()` 在调插件**之前**触发一次（顺序反了就没有执行窗口）；
 * 3. 通知与卸载钩子共用幂等出口，两次触发只留一条收口日志；
 * 4. 触发确实把模块作用域那三份缓存清零。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn(async () => ({ remove: vi.fn() })), exitApp: vi.fn(async () => undefined) },
}));
vi.mock('@/shared/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/platform')>();
  return { ...actual, isNative: vi.fn(() => false) };
});

import { App } from '@capacitor/app';

import { seedDemoData } from '@/data/demo/demoSeed';
import { libraryService, resetAggregateState, sessionCacheStats } from '@/services/libraryService';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import { exitApp, onAppExit, resetLifecycleState } from '@/native/appLifecycle';
import { __resetExitDisposalGuard, runExitDisposal } from '@/stores/storeDisposal';

import { resetAll } from './helpers';

const TARGET = { title: '士兵突击', year: 2006 as number | null };
const EMPTY_SEARCH = { items: [], failed: [], skipped: [] } as never;

/** 只挑收口/下发这两类日志，别把无关 info 混进计数 */
function logHits(infoSpy: { mock: { calls: unknown[][] } }, label: string): unknown[][] {
  return infoSpy.mock.calls.filter((call) => call[0] === label);
}

beforeEach(async () => {
  await resetAll();
  resetAggregateState();
  await seedDemoData();
  setActivePinia(createPinia());
  resetLifecycleState();
  __resetExitDisposalGuard();
  vi.mocked(isNative).mockReturnValue(false);
  vi.mocked(App.exitApp).mockClear();
});

describe('「应用正在退场」的两个触发点', () => {
  it('Web 真卸载触发，进 bfcache 不触发（回来还在原页，清了缓冲等于白扔）', () => {
    const cb = vi.fn();
    const off = onAppExit(cb);

    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    expect(cb).not.toHaveBeenCalled();

    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
    expect(cb).toHaveBeenCalledTimes(1);
    off();
  });

  it('原生 exitApp 先派发收口再调插件（顺序反了页面已在销毁，来不及跑）', async () => {
    vi.mocked(isNative).mockReturnValue(true);
    const order: string[] = [];
    vi.mocked(App.exitApp).mockImplementation(async () => {
      order.push('native-exit');
    });
    const off = onAppExit(() => order.push('notify'));

    await exitApp();

    expect(order).toEqual(['notify', 'native-exit']);
    off();
  });

  it('取消订阅后不再触发（HMR / 组件替换不留第二次收口）', () => {
    const cb = vi.fn();
    const off = onAppExit(cb);
    off();
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('收口出口本身（幂等 + 真的清账）', () => {
  it('触发点通向收口：退场通知一次就把三份会话缓存清零', async () => {
    const searchSpy = vi.spyOn(libraryService, 'search').mockResolvedValue(EMPTY_SEARCH);
    await libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    expect(sessionCacheStats().candidate.entries).toBe(1);
    searchSpy.mockRestore();

    onAppExit(() => runExitDisposal());
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }));

    const stats = sessionCacheStats();
    expect(stats.candidate.entries).toBe(0);
    expect(stats.aggregate.entries).toBe(0);
    expect(stats.resolvedPlay.entries).toBe(0);
  });

  it('两个触发点连着命中只履行一次，收口日志只有一条', () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const first = runExitDisposal();
    const second = runExitDisposal();
    const third = runExitDisposal();

    // 登记表是 10 个 store（HI-02 起含 `collection`，F04 起含 `offlinePlan`，F01 起含 `updateRadar`）：
    // 数量写死是有意的，新增 store 必须在这里显式认账
    expect(first?.disposed).toHaveLength(10);
    expect(first?.failed).toEqual([]);
    expect(first?.missing).toEqual([]);
    expect(second).toBeNull();
    expect(third).toBeNull();
    expect(logHits(infoSpy, '媒体库会话缓存已收口')).toHaveLength(1);
    infoSpy.mockRestore();
  });

  it('幂等标记复位后能再收一次（测试与 HMR 的入口，不是运行期路径）', () => {
    expect(runExitDisposal()).not.toBeNull();
    __resetExitDisposalGuard();
    expect(runExitDisposal()).not.toBeNull();
  });
});
