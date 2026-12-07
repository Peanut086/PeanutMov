/**
 * 无限滚动的失活收口（HM-03A）
 *
 * 库页在 `App.vue` 的 KeepAlive 名单里：进详情/播放页不会卸载它，观察器和
 * 「加载结束后 400ms 补触发」定时器都活着。补触发这条尤其隐蔽——它不看页面在不在屏上，
 * 只看哨兵是否仍在视口，于是离开页面后 App 会一页一页自己往下拉。
 *
 * 这里钉死四件事：
 * - `pause()` 之后挂起的补触发不再起跑，恢复后由观察器重新判断；
 * - 请求在途时失活，回包后那一次补触发同样作废；
 * - 失活期间的滚动（观察器回调）不能触发起页；
 * - `resume()` 会重新观察当前 sentinel，页面回来还能继续翻页。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, type VNodeRef } from 'vue';
import { mount } from '@vue/test-utils';

import { useInfiniteScroll, type InfiniteScrollController } from '@/composables/useInfiniteScroll';

/** 可驱动的 IntersectionObserver：记录实例，测试自己触发「哨兵进视口」 */
class ObserverStub {
  static instances: ObserverStub[] = [];
  targets: Element[] = [];
  disconnected = 0;

  constructor(private readonly cb?: (entries: Array<{ isIntersecting: boolean }>) => void) {
    ObserverStub.instances.push(this);
  }

  observe(el: Element): void {
    this.targets.push(el);
  }
  unobserve(): void {}
  disconnect(): void {
    this.disconnected += 1;
    this.targets = [];
  }
  takeRecords(): never[] {
    return [];
  }
  enter(): void {
    this.cb?.([{ isIntersecting: true }]);
  }
}

function setup(options: { hasMore?: boolean } = {}): {
  load: ReturnType<typeof vi.fn>;
  isTriggered: { value: boolean };
  resolveLoads: () => Promise<void>;
  setHasMore: (value: boolean) => void;
  pause: () => void;
  resume: () => void;
  /** 模拟一次「哨兵进入视口」的滚动 */
  scrollIntoView: () => void;
  observer: () => ObserverStub;
  unmount: () => void;
} {
  let hasMore = options.hasMore ?? true;
  let inFlight = 0;
  const gates: Array<() => void> = [];
  const load = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        inFlight += 1;
        gates.push(() => {
          inFlight -= 1;
          resolve();
        });
      }),
  );

  let controller!: InfiniteScrollController;
  const setSentinel: VNodeRef = (instance) => {
    controller.sentinelRef.value = instance as HTMLElement | null;
  };
  const wrapper = mount(
    defineComponent({
      setup() {
        controller = useInfiniteScroll({
          hasMore: () => hasMore,
          loading: () => inFlight > 0,
          onLoadMore: () => load(),
        });
        return () => h('div', { ref: setSentinel });
      },
    }),
    { attachTo: document.body },
  );
  const ctrl = controller;

  return {
    load,
    isTriggered: ctrl.isTriggered,
    async resolveLoads() {
      const pending = gates.splice(0, gates.length);
      pending.forEach((release) => release());
      await nextTick();
      // 让 `onLoadMore().finally(...)` 里挂 400ms 定时器那一跳真正跑完，
      // 否则定时器可能排在推进之后，测的就不是「补触发被撤销」而是「还没排上」
      for (let i = 0; i < 3; i += 1) await Promise.resolve();
    },
    setHasMore: (value) => {
      hasMore = value;
    },
    pause: ctrl.pause,
    resume: ctrl.resume,
    scrollIntoView: () => {
      ObserverStub.instances[ObserverStub.instances.length - 1]!.enter();
    },
    observer: () => ObserverStub.instances[ObserverStub.instances.length - 1]!,
    unmount: () => wrapper.unmount(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  ObserverStub.instances = [];
  vi.stubGlobal('IntersectionObserver', ObserverStub);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useInfiniteScroll 失活收口（HM-03A）', () => {
  it('失活后挂起的 400ms 补触发不再起跑', async () => {
    const app = setup();
    app.scrollIntoView();
    expect(app.load).toHaveBeenCalledTimes(1);
    await app.resolveLoads();

    app.pause();
    // 补触发被 pause 撤销：即便哨兵仍在视口、还有下一页，也不该自己续页
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.load).toHaveBeenCalledTimes(1);
    expect(app.isTriggered.value).toBe(false);
  });

  it('失活时断开观察器，期间滚动不触发起页', () => {
    const app = setup();
    const observer = app.observer();
    expect(observer.targets).toHaveLength(1);

    app.pause();
    expect(observer.disconnected).toBe(1);
    observer.enter();
    expect(app.load).not.toHaveBeenCalled();
  });

  it('请求在途时失活：回包后不补触发，恢复后重新观察并能继续翻页', async () => {
    const app = setup();
    app.scrollIntoView();
    expect(app.load).toHaveBeenCalledTimes(1);

    app.pause();
    await app.resolveLoads();
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.load).toHaveBeenCalledTimes(1);
    expect(app.isTriggered.value).toBe(false);

    app.resume();
    app.scrollIntoView();
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it('哨兵持续在视口时补触发把下一页拉完，hasMore 转假即停', async () => {
    const app = setup();
    app.scrollIntoView();
    await app.resolveLoads();
    await vi.advanceTimersByTimeAsync(400);
    expect(app.load).toHaveBeenCalledTimes(2);

    app.setHasMore(false);
    await app.resolveLoads();
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.load).toHaveBeenCalledTimes(2);
  });

  it('卸载即暂停：组件没了就不会再有补触发', async () => {
    const app = setup();
    app.scrollIntoView();
    await app.resolveLoads();
    const observer = app.observer();

    app.unmount();
    expect(observer.disconnected).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(app.load).toHaveBeenCalledTimes(1);
  });
});
