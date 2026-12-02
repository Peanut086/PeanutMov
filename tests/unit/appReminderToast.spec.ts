/**
 * EXT-06 P2-11：到点提醒的页内提示按提醒身份去重
 *
 * `reconcile` 的到点判定与原生 `localNotificationReceived` 订阅互不知晓，同一条提醒可能在
 * 极短时间内回调两次（系统通知已由 P1-04 在前台撤销，剩下的只是页内提示的视觉重复）。
 * 这里断言 App 侧兜底：同一 `nativeId` 在 60s 窗口内只提示一次，不同提醒各自成一条/合并计数，
 * 卸载后去重表清空（既避免长跑进程里 Map 无限增长，也避免重进 App 后「永远不再提示」）。
 *
 * 测法：挂载真实 `App.vue`（与 `tests/scaffold.spec.ts` 同一口径：真 router +
 * `mockSettingsService` 过合规门），把 `reminderService.startAutoReconcile` 换成捕获回调的桩，
 * 于是能从外部直接驱动「对账产出一批到点提醒」这个入口，不必真等一个节目到点。
 * 断言读 `uiStore.toasts`：`useToast()` 每次调用返回新对象，spy 它拦不到 App 里的调用。
 */
import { createPinia, type Pinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reminderMocks = vi.hoisted(() => ({
  // 带签名声明：无类型时 `mock.calls` 推成空元组，取不到回调参数
  startAutoReconcile: vi.fn(
    (..._args: [cb: (items: unknown[]) => void]): (() => void) => vi.fn(),
  ),
}));

vi.mock('@/services/reminderService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/reminderService')>();
  return {
    ...actual,
    reminderService: {
      ...actual.reminderService,
      startAutoReconcile: reminderMocks.startAutoReconcile,
    },
  };
});

import App from '@/App.vue';
import router, { setComplianceGate } from '@/router';
import { useUiStore } from '@/stores/uiStore';
import { mockSettingsService } from '@/mocks/mockServices';
import { COMPLIANCE_VERSION } from '@/shared/constants';
import type { Reminder } from '@/types';

/** `showReminderToasts` 只读 id / nativeId / channelName / programmeTitle，其余给合法占位值 */
function reminder(over: Partial<Reminder> & Pick<Reminder, 'id'>): Reminder {
  return {
    liveSourceId: 'live-1',
    epgSourceId: null,
    channelKey: 'id:cctv1',
    channelName: 'CCTV-1 综合',
    programmeKey: `p-${over.id}`,
    programmeTitle: '新闻联播',
    startAt: 1_764_000_000_000,
    endAt: 1_764_003_600_000,
    leadMinutes: 5,
    notifyAt: 1_763_999_700_000,
    state: 'fired',
    nativeId: 900_001,
    lastError: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

let ui: ReturnType<typeof useUiStore>;
let pinia: Pinia;
let wrappers: VueWrapper[] = [];

/** App 注册给 reminderService 的到点回调（`startAutoReconcile(cb)` 的第一个参数） */
function firedCallback(): (items: Reminder[]) => void {
  const cb = reminderMocks.startAutoReconcile.mock.calls.at(-1)?.[0];
  if (typeof cb !== 'function') throw new Error('App 未把到点回调交给 reminderService');
  return cb as (items: Reminder[]) => void;
}

/** 取本次新增的页内提示并清空队列，让下一步的计数只反映「这一次回调」 */
function collect(): string[] {
  const texts = ui.toasts.filter((item) => item.type === 'info').map((item) => item.text);
  ui.reset();
  return texts;
}

async function mountApp(): Promise<VueWrapper> {
  await mockSettingsService.acceptCompliance(COMPLIANCE_VERSION);
  const wrapper = mount(App, { global: { plugins: [pinia, router] } });
  wrappers.push(wrapper);
  await router.isReady();
  // onMounted 的自检是异步的，等几个宏任务确保 startAutoReconcile 已注册
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return wrapper;
}

/** 只改 `Date.now`，不动真实定时器（fake timers 会卡住 App 的异步启动自检） */
function setNow(ms: number): void {
  vi.spyOn(Date, 'now').mockReturnValue(ms);
}

const T0 = Date.parse('2026-11-07T19:55:00+08:00');

beforeEach(async () => {
  setComplianceGate(mockSettingsService);
  mockSettingsService.__reset();
  reminderMocks.startAutoReconcile.mockClear();
  wrappers = [];
  // 显式把 store 绑到本轮挂载用的 pinia 实例上：靠 activePinia 解析会在第二个用例起
  // 读到上一个 App 实例的 store，于是「提示」写进了没人看的队列（实测过一次全红）。
  pinia = createPinia();
  setNow(T0);
  await mountApp();
  ui = useUiStore(pinia);
  ui.reset();
});

afterEach(() => {
  wrappers.forEach((wrapper) => wrapper.unmount());
  vi.restoreAllMocks();
});

describe('P2-11：到点提醒页内提示去重', () => {
  it('同一提醒连续回调两次 → 只提示一次', () => {
    const cb = firedCallback();
    const item = reminder({ id: 'r-1' });

    cb([item]);
    const first = collect();
    cb([item]);
    const second = collect();

    expect(first).toHaveLength(1);
    expect(first[0]).toContain('新闻联播');
    expect(second).toEqual([]);
  });

  it('提醒 id 变了但 nativeId 相同（重建记录）仍视为同一条', () => {
    const cb = firedCallback();
    cb([reminder({ id: 'r-1', nativeId: 777 })]);
    collect();
    cb([reminder({ id: 'r-1-again', nativeId: 777 })]);

    expect(collect()).toEqual([]);
  });

  it('两条不同提醒一起到达 → 合并成一条「2 个节目即将开始」，而不是各弹一次', () => {
    firedCallback()([
      reminder({ id: 'r-1', nativeId: 111, channelName: 'CCTV-1 综合', programmeTitle: '新闻联播' }),
      reminder({ id: 'r-2', nativeId: 222, channelName: '湖南卫视', programmeTitle: '歌手' }),
    ]);

    const texts = collect();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('2 个节目即将开始');
    expect(texts[0]).toContain('新闻联播');
    expect(texts[0]).toContain('歌手');
  });

  it('批次里重复项被剔掉后，提示按「新增条数」措辞（不会报「3 个节目」却只列了新的一条）', () => {
    const cb = firedCallback();
    const a = reminder({ id: 'r-1', nativeId: 111 });
    const b = reminder({ id: 'r-2', nativeId: 222 });
    cb([a, b]);
    collect();
    // a、b 已提示过，本批只有 r-3 是新的 → 退回单条播报口径
    cb([a, b, reminder({ id: 'r-3', nativeId: 333, programmeTitle: '晚间新闻' })]);

    const texts = collect();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toBe('CCTV-1 综合 · 晚间新闻 即将开始');
    expect(texts[0]).not.toContain('3 个节目');
  });

  it('超过 60s 释放去重键：同一提醒再次到点仍能提示', () => {
    const cb = firedCallback();
    const item = reminder({ id: 'r-1', nativeId: 555 });
    cb([item]);
    expect(collect()).toHaveLength(1);

    setNow(T0 + 61_000);
    cb([item]);
    expect(collect()).toHaveLength(1);
  });

  it('卸载 App 后重新进入，去重表已清空（不会静默丢掉后续提示）', async () => {
    const cb = firedCallback();
    const item = reminder({ id: 'r-1', nativeId: 666 });
    cb([item]);
    expect(collect()).toHaveLength(1);

    wrappers.forEach((wrapper) => wrapper.unmount());
    wrappers = [];
    await mountApp();

    firedCallback()([item]);
    expect(collect()).toHaveLength(1);
  });
});
