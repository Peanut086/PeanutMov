/**
 * BUG-01：迁移向导的总线订阅要随组件释放
 *
 * 这一页以前在 `onMounted` 里裸调 `appEvents.on('relink:pending', …)`，取消函数没人接住：
 * 每进出一次就多留一个 `load()` 闭包，从备份页导入完再切回来，一次导入会并发触发多份刷新。
 *
 * `tests/arch/lifecycleGuards.spec.ts` 的规则 ⑤ 只看源码形态，这里补运行时读数：真挂载、
 * 真卸载、真计数（`appEvents.listenerCount`），并且用「发一次事件后刷新调用了几次」把
 * 重复订阅这个后果本身钉住——守卫红不代表界面不重复刷。
 */
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { appEvents } from '@/services/events';
import MigrationWizard from '@/views/MigrationWizard.vue';

/** `load()` 的落地读数：每刷新一次会话，`currentRelinkSessionId` 被调一次 */
const loadCalls = vi.hoisted(() => ({ n: 0 }));

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/services/backupService', () => ({ backupService: {} }));
vi.mock('@/services/localRootService', () => ({
  localRootService: { list: () => Promise.resolve([]), add: () => Promise.resolve(null) },
}));
vi.mock('@/services/backupRelinkService', () => {
  const noop = vi.fn();
  return {
    applyRelinkRoot: noop,
    bindRoot: noop,
    buildPlan: noop,
    countMissingProgressByRoot: noop,
    currentRelinkSessionId: vi.fn(() => {
      loadCalls.n += 1;
      return Promise.resolve(null);
    }),
    discardRelinkSession: noop,
    estimateRootOverlap: noop,
    getRelinkReport: noop,
    listBindableRoots: vi.fn(() => Promise.resolve([])),
    listRelinkRoots: vi.fn(() => Promise.resolve([])),
    loadApplyJournal: noop,
    loadSessionItems: noop,
    matchRoot: noop,
    undoRelinkApply: noop,
  };
});

async function mountWizard(): Promise<{ unmount: () => void }> {
  const wrapper = shallowMount(MigrationWizard, { global: { plugins: [createPinia()] } });
  await flushPromises();
  return wrapper;
}

describe('迁移向导的 relink:pending 订阅（BUG-01）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    appEvents.clear();
    loadCalls.n = 0;
  });

  it('挂载订上一条，卸载后归零', async () => {
    expect(appEvents.listenerCount('relink:pending')).toBe(0);
    const wrapper = await mountWizard();
    expect(appEvents.listenerCount('relink:pending')).toBe(1);
    wrapper.unmount();
    expect(appEvents.listenerCount('relink:pending')).toBe(0);
  });

  it('反复进出三条也不留一条（旧写法每轮各 +1）', async () => {
    for (let i = 0; i < 3; i += 1) {
      const wrapper = await mountWizard();
      wrapper.unmount();
    }
    expect(appEvents.listenerCount()).toBe(0);
  });

  it('别处导入完成时只刷一次：一条事件对一个在场实例', async () => {
    const wrapper = await mountWizard();
    loadCalls.n = 0;
    appEvents.emit('relink:pending', { sessionId: 'sess-1', items: 3, dropped: 0 });
    await flushPromises();
    expect(loadCalls.n).toBe(1);
    wrapper.unmount();
    loadCalls.n = 0;
    appEvents.emit('relink:pending', { sessionId: 'sess-2', items: 5, dropped: 1 });
    await flushPromises();
    expect(loadCalls.n).toBe(0);
  });

  it('正控制：计数口径真的会随订阅涨跌，不会恒为 0（防永真断言）', () => {
    const off = appEvents.on('relink:pending', () => undefined);
    expect(appEvents.listenerCount('relink:pending')).toBe(1);
    expect(appEvents.listenerCount()).toBe(1);
    off();
    expect(appEvents.listenerCount('relink:pending')).toBe(0);
  });
});
