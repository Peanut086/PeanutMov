/**
 * A3：真实滚动合并到每帧一次（`useVirtualRows` 此前逐个 scroll 事件同步一次）。
 *
 * 手指滑动一帧能来十几个 `scroll`，逐个执行就是反复读 `scrollTop` 逼一次样式回算，并把
 * `win` / `rows` / 两个 pad 各作废十几遍。合并的代价是"晚一帧"，所以两条边界都要钉住：
 * - 手工派发（恢复滚动位置、测试注入）必须当帧算完，否则派发方下一句读到的窗口是旧的；
 * - 容器换掉/卸载时排在帧里的那一拍要撤销，不给已经不存在的容器补一次无谓同步。
 *
 * 与 `virtualGridTextRows.spec.ts` 同一口径：`isTrusted` 是唯一的区分判据，帧驱动自己接管。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';

import { useVirtualRows } from '@/components/media/useVirtualRows';

const ROW_H = 24;
const VIEWPORT_H = 600;

type Row = { id: string };

function rows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));
}

/** 容器挂 `v-if`：日志页就是这么用的，也是「换容器」那条撤销路径的入口 */
const Harness = defineComponent({
  setup() {
    const items = ref<Row[]>(rows(1000));
    const api = useVirtualRows(items, ROW_H, 10);
    return { items, ...api };
  },
  template: `
    <div v-if="items.length > 0" ref="containerRef" class="box">
      <div :style="{ paddingTop: padTop + 'px' }">
        <div v-for="r in rows" :key="r.id" class="row">{{ r.id }}</div>
      </div>
    </div>
    <div v-else class="empty">无命中</div>
  `,
});

let frames: FrameRequestCallback[] = [];
let cancelCount = 0;
const wrappers: ReturnType<typeof mount>[] = [];

function tick(): void {
  const pending = frames;
  frames = [];
  pending.forEach((cb) => cb(0));
}

function setScrollTop(el: Element, value: number): void {
  Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => value });
}

/** 派发一个「手指滑动」产生的 scroll（isTrusted = true） */
function dispatchTrustedScroll(el: Element, scrollTop: number): void {
  setScrollTop(el, scrollTop);
  const event = new Event('scroll');
  Object.defineProperty(event, 'isTrusted', { value: true });
  el.dispatchEvent(event);
}

function mountHarness() {
  const wrapper = mount(Harness, { attachTo: document.body });
  wrappers.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  frames = [];
  cancelCount = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    cancelCount += 1;
  });
  // 不需要尺寸观测：视口高直接给常量，避免测到 happy-dom 的 0
  vi.stubGlobal('ResizeObserver', undefined);
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => VIEWPORT_H,
  });
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
});

describe('useVirtualRows 的滚动合帧（A3）', () => {
  it('同一帧内连续滑动只排一拍，帧没到之前窗口不动', async () => {
    const wrapper = mountHarness();
    await nextTick();
    const el = wrapper.find('.box').element;

    dispatchTrustedScroll(el, 1200);
    expect(frames).toHaveLength(1);
    expect(wrapper.vm.scrollTop).toBe(0);

    // 同帧再滑两次：不各排一拍，也不提前把中间位置写进窗口
    dispatchTrustedScroll(el, 1800);
    dispatchTrustedScroll(el, 2400);
    expect(frames).toHaveLength(1);
    expect(wrapper.vm.scrollTop).toBe(0);

    tick();
    await nextTick();
    expect(wrapper.vm.scrollTop).toBe(2400);
    expect(wrapper.vm.rows[0].id).toBe('r90');
  });

  it('手工派发的 scroll 当帧同步，不进帧（恢复滚动位置不能被推后一帧）', async () => {
    const wrapper = mountHarness();
    await nextTick();
    const el = wrapper.find('.box').element;

    setScrollTop(el, 480);
    el.dispatchEvent(new Event('scroll'));
    await nextTick();

    expect(frames).toHaveLength(0);
    expect(wrapper.vm.scrollTop).toBe(480);
  });

  it('容器随 v-if 撤下时撤销在途那一拍，旧位置不会补写给后来的容器', async () => {
    const wrapper = mountHarness();
    await nextTick();

    dispatchTrustedScroll(wrapper.find('.box').element, 2400);
    expect(frames).toHaveLength(1);

    wrapper.vm.items = [];
    await nextTick();
    expect(cancelCount).toBe(1);
    expect(wrapper.vm.scrollTop).toBe(0);

    // 队列里那拍仍然会跑（cancel 只通知浏览器，我们自己排的记录不清空）：此时容器已不存在，
    // 回调必须是空转而不是把 2400 写回去
    tick();
    await nextTick();
    expect(wrapper.vm.scrollTop).toBe(0);
    expect(wrapper.vm.rows).toHaveLength(0);
  });
});
