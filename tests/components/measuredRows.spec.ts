/**
 * B2：测量式虚拟窗口的数学与接线。
 *
 * 纯函数那组钉住边界（越界滚动、列表已滚过一截、行数不满一屏）；挂载那组钉住三件
 * 只在真渲染里才暴露的事：
 *
 * 1. **账要平**：`padTop + 已渲染行实测高 + padBottom === totalHeight`——差一笔就意味着
 *    滚动条长度与内容对不上，滚到底会跳。
 * 2. **量不到的时候不许空白**：视口高为 0（容器还没挂上、外层不是滚动元素）时退回全量渲染。
 *    这条与 `useVirtualRows` 的取舍相反，内容是给用户看的，调试日志不是。
 * 3. **行高是量出来的不是估的**：中途改一行高度（展开层、徽标折行）要反映进总高与窗口。
 *
 * 夹具里的行高由 stub 的 `offsetHeight` 给出：`r3` 高 300，其余 100；列表顶在滚动内容里
 * 偏移 120px，视口 600px。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';

import { computeMeasuredWindow, useMeasuredRows } from '@/components/media/useMeasuredRows';

type Row = { id: string; tall?: boolean };

function rows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}`, tall: i === 3 }));
}

/** 行高：`tall` 的那一行 300，其余 100（与 stub 的 offsetHeight 同源） */
function heightFor(row: Row): number {
  return row.tall ? 300 : 100;
}

function offsetsOf(list: Row[], gap = 0): number[] {
  const out = [0];
  for (const row of list) out.push(out[out.length - 1]! + heightFor(row) + gap);
  return out;
}

describe('computeMeasuredWindow（变高行窗口数学）', () => {
  const list = rows(20);
  const offsets = offsetsOf(list);

  it('空列表给空窗口', () => {
    expect(computeMeasuredWindow([0], 0, 0, 600, 240)).toEqual({ start: 0, end: 0 });
  });

  it('顶部：从 0 开始，按视口下沿截断', () => {
    // 视口 600：r0..r2 各 100，r3 高 300 正好把 300..600 占满
    expect(computeMeasuredWindow(offsets, 20, 0, 600, 0)).toEqual({ start: 0, end: 4 });
  });

  it('中部：起点对齐"最后一行顶边不超过视口上沿"', () => {
    const w = computeMeasuredWindow(offsets, 20, 880, 600, 0);
    // offsets[6]=800 ≤ 880 < offsets[7]=900；下沿 1480 落在 offsets[13]=1500
    expect(w).toEqual({ start: 6, end: 13 });
  });

  it('overscan 让窗口上下各多留一段', () => {
    const w = computeMeasuredWindow(offsets, 20, 880, 600, 250);
    expect(w.start).toBeLessThan(6);
    expect(w.end).toBeGreaterThan(13);
  });

  it('滚到底：钳到最后一行，不越界（回弹瞬间 scrollTop 会超过总高）', () => {
    const w = computeMeasuredWindow(offsets, 20, 99_999, 600, 0);
    expect(w.end).toBe(20);
    expect(w.start).toBeGreaterThan(0);
    expect(w.start).toBeLessThan(w.end);
  });

  it('列表还没进视口就不渲染行，刚露头则只渲染露出来的那几行', () => {
    // viewportTop 是「视口上沿在列表坐标系里的位置」：负值 = 列表还在视口下方
    expect(computeMeasuredWindow(offsets, 20, -1000, 600, 0)).toEqual({ start: 0, end: 0 });
    // 上沿 -400 → 列表顶部往下 0..200 这一段在视口里，即 r0（0..100）与 r1（100..200）
    expect(computeMeasuredWindow(offsets, 20, -400, 600, 0)).toEqual({ start: 0, end: 2 });
  });

  it('行数不满一屏：全量渲染', () => {
    const small = offsetsOf(rows(3));
    expect(computeMeasuredWindow(small, 3, 0, 600, 0)).toEqual({ start: 0, end: 3 });
  });

  it('正控制：夹具的行高真的不等（变高行的 offsets 不是等差）', () => {
    expect(offsets[4] - offsets[3]).not.toBe(offsets[2] - offsets[1]);
  });
});

const VIEWPORT_H = 600;
const LIST_TOP = 120;

const Harness = defineComponent({
  props: { count: { type: Number, default: 20 } },
  setup(props) {
    const items = ref<Row[]>(rows(props.count));
    const api = useMeasuredRows(items, {
      keyOf: (row) => row.id,
      estimate: 100,
      overscan: 0,
      minCount: 5,
    });
    return { items, ...api };
  },
  template: `
    <div class="scroller" data-scroll="page">
      <div class="head">页头</div>
      <ul
        ref="listRef"
        class="list"
        :style="{ paddingTop: padTop + 'px', paddingBottom: padBottom + 'px' }"
      >
        <li
          v-for="row in rows"
          :key="row.id"
          :data-vrow="row.id"
          :data-tall="row.tall ? '1' : ''"
        >{{ row.id }}</li>
      </ul>
    </div>
  `,
});

const wrappers: ReturnType<typeof mount>[] = [];
let frames: FrameRequestCallback[] = [];
/** 外层滚动容器当前的 scrollTop：`getBoundingClientRect` 要跟着它走，否则锚点算不出来 */
let scrollerTop = 0;
/** 宿主的内容总高：默认比视口高（宿主自己在滚），置 0 模拟「被内容撑高所以不溢出」 */
let hostScrollH = 2400;

function tickFrames(): void {
  const pending = frames;
  frames = [];
  pending.forEach((cb) => cb(0));
}

function mountHarness(count = 20) {
  const wrapper = mount(Harness, { props: { count }, attachTo: document.body });
  wrappers.push(wrapper);
  return wrapper;
}

function setScrollerTop(scroller: HTMLElement, value: number): void {
  scrollerTop = value;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => value });
}

function renderedIds(wrapper: ReturnType<typeof mountHarness>): string[] {
  return Array.from(
    (wrapper.find('.list').element as HTMLElement).querySelectorAll<HTMLElement>('[data-vrow]'),
  ).map((el) => el.dataset.vrow!);
}

beforeEach(() => {
  frames = [];
  scrollerTop = 0;
  hostScrollH = 2400;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('ResizeObserver', undefined);
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      return this.classList.contains('scroller') ? VIEWPORT_H : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      return this.classList.contains('scroller') ? hostScrollH : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      if (!this.dataset?.vrow) return 0;
      return this.dataset.tall ? 300 : 100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function (this: HTMLElement) {
      // 视口是固定的，列表跟着 scrollTop 上移——漏掉这一条，锚点会随滚动越算越偏
      const top = this.classList.contains('list') ? LIST_TOP - scrollerTop : 0;
      return { top, bottom: top + 10, left: 0, right: 0, width: 10, height: 10, x: 0, y: top };
    },
  });
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.unstubAllGlobals();
  for (const prop of ['clientHeight', 'scrollHeight', 'offsetHeight', 'getBoundingClientRect'] as const) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
  }
  delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
  delete (document.documentElement as unknown as Record<string, unknown>).scrollTop;
});

describe('useMeasuredRows 的窗口账', () => {
  it('顶部一拍：只渲染视口内的行，上下垫高把总高补平', async () => {
    const wrapper = mountHarness();
    await nextTick();

    expect(wrapper.vm.active).toBe(true);
    expect(renderedIds(wrapper)).toEqual(['r0', 'r1', 'r2', 'r3']);
    expect(wrapper.vm.padTop).toBe(0);
    // 总高 2200（19×100 + 300），已渲染到 600
    expect(wrapper.vm.totalHeight).toBe(2200);
    expect(wrapper.vm.padBottom).toBe(1600);
  });

  it('正控制：垫高 + 实测行高 + 下方垫高 = 总高，滚到哪一拍都成立', async () => {
    const wrapper = mountHarness();
    const scroller = wrapper.find('.scroller').element as HTMLElement;
    for (const top of [0, 1000, 1620, 2320]) {
      setScrollerTop(scroller, top);
      scroller.dispatchEvent(new Event('scroll'));
      await nextTick();
      const list = wrapper.find('.list').element as HTMLElement;
      const rendered = Array.from(list.querySelectorAll<HTMLElement>('[data-vrow]')).reduce(
        (sum, el) => sum + (el.dataset.tall ? 300 : 100),
        0,
      );
      expect(wrapper.vm.padTop + rendered + wrapper.vm.padBottom).toBe(wrapper.vm.totalHeight);
    }
  });

  it('滚到中段：窗口跟着平移，视口里那一行一定在渲染集里', async () => {
    const wrapper = mountHarness();
    const scroller = wrapper.find('.scroller').element as HTMLElement;
    // 列表坐标系里的视口上沿 = 1000 - 120 = 880 → 窗口 [6, 13)
    setScrollerTop(scroller, 1000);
    scroller.dispatchEvent(new Event('scroll'));
    await nextTick();

    expect(renderedIds(wrapper)).toEqual(['r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12']);
    expect(wrapper.vm.padTop).toBe(800);
    expect(wrapper.vm.padBottom).toBe(700);
  });

  it('真实滚动合到每帧一次，手工派发当帧算完', async () => {
    const wrapper = mountHarness();
    const scroller = wrapper.find('.scroller').element as HTMLElement;
    await nextTick();

    setScrollerTop(scroller, 1120);
    const trusted = new Event('scroll');
    Object.defineProperty(trusted, 'isTrusted', { value: true });
    scroller.dispatchEvent(trusted);
    expect(frames).toHaveLength(1);
    expect(renderedIds(wrapper)[0]).toBe('r0');

    tickFrames();
    await nextTick();
    // 视口上沿 1000 正好压在 r8 的顶边上
    expect(renderedIds(wrapper)[0]).toBe('r8');
  });

  it('条目数不到阈值：全量渲染且不宣称生效', async () => {
    const wrapper = mountHarness(4);
    await nextTick();
    expect(wrapper.vm.active).toBe(false);
    expect(wrapper.vm.rows).toHaveLength(4);
    expect(wrapper.vm.padTop).toBe(0);
    expect(wrapper.vm.padBottom).toBe(0);
  });

  it('正控制：行高能改账——把 r0 变成高行之后总高涨 200', async () => {
    const wrapper = mountHarness();
    await nextTick();
    const before = wrapper.vm.totalHeight;
    const first = (wrapper.find('.list').element as HTMLElement).querySelector<HTMLElement>('[data-vrow]')!;
    first.dataset.tall = '1';
    wrapper.vm.measure();
    await nextTick();
    expect(wrapper.vm.totalHeight).toBe(before + 200);
  });
});

describe('useMeasuredRows 的降级路径', () => {
  it('量不到视口高时退回全量渲染：内容页不能因为测不出尺寸而空白', async () => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 0,
    });
    const wrapper = mountHarness();
    await nextTick();

    expect(wrapper.vm.active).toBe(false);
    expect(wrapper.vm.rows).toHaveLength(20);
  });

  it('scrollToIndex 写的是外层滚动容器，不是列表自己', async () => {
    const wrapper = mountHarness();
    const scroller = wrapper.find('.scroller').element as HTMLElement;
    let written = -1;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => Math.max(0, written),
      set: (value: number) => {
        written = value;
      },
    });
    await nextTick();

    wrapper.vm.scrollToIndex(5);
    // r5 的顶 = 700（r3 那行占 300），再加列表在滚动内容里的偏移 120
    expect(written).toBe(700 + LIST_TOP);
  });

  it('scrollToKey 按业务 key 对齐到指定视口位置，追加行后仍能找回原锚点', async () => {
    const wrapper = mountHarness();
    const scroller = wrapper.find('.scroller').element as HTMLElement;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollerTop,
      set: (value: number) => {
        scrollerTop = Math.max(0, value);
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: function (this: HTMLElement) {
        if (this.dataset?.vrow && this.parentElement?.classList.contains('list')) {
          const siblings = Array.from(this.parentElement.children).filter(
            (child) => (child as HTMLElement).dataset?.vrow,
          ) as HTMLElement[];
          const index = siblings.indexOf(this);
          const padTop = Number.parseFloat(this.parentElement.style.paddingTop || '0') || 0;
          const preceding = siblings
            .slice(0, index)
            .reduce((sum, child) => sum + (child.dataset.tall ? 300 : 100), 0);
          const top = LIST_TOP - scrollerTop + padTop + preceding;
          return { top, bottom: top + (this.dataset.tall ? 300 : 100), left: 0, right: 0, width: 10, height: 100, x: 0, y: top };
        }
        const top = this.classList.contains('list') ? LIST_TOP - scrollerTop : 0;
        return { top, bottom: top + 10, left: 0, right: 0, width: 10, height: 10, x: 0, y: top };
      },
    });
    await nextTick();

    expect(wrapper.vm.scrollToKey('r5', 40)).toBe(true);
    // r5 在内容里的顶 = 120 + 700；对齐到视口 40 → scrollTop = 780
    expect(scrollerTop).toBe(780);
    await nextTick();
    const row = wrapper.find('.list').element.querySelector<HTMLElement>('[data-vrow="r5"]')!;
    expect(Math.round(row.getBoundingClientRect().top)).toBe(40);
    expect(wrapper.vm.scrollToKey('missing', 40)).toBe(false);
  });
});

/**
 * 12-26 真机实测：`.search-body` / `.history-body` 的 `clientHeight === scrollHeight`
 * 且 `scrollTop` 恒 0——宿主没封顶，真正在滚的是文档。把这种宿主当视口会把整列高度量成
 * 视口高（窗口 = 全量，虚拟化形同不存在），所以归属必须回退文档。
 *
 * 文档态的滚动事件一律派发在 `document` 上（不是 `document.documentElement`）：浏览器里
 * 文档滚动的 target 就是 `document`，且 `scroll` 不冒泡——绑在 `<html>` 上的监听收不到
 * 真实滚动，同形状的测试派发会一起漏掉这个缺陷（12-26 真机翻车的根因）。
 */
describe('useMeasuredRows 的滚动归属', () => {
  function trustedScroll(): Event {
    const event = new Event('scroll');
    Object.defineProperty(event, 'isTrusted', { value: true });
    return event;
  }

  /** 文档几何仍然挂在 `<html>` 上（`resolveScroller` 读的是 `document.scrollingElement`） */
  function fakeDocumentViewport(): HTMLElement {
    const docEl = document.documentElement;
    Object.defineProperty(docEl, 'clientHeight', { configurable: true, get: () => VIEWPORT_H });
    return docEl;
  }

  it('宿主不溢出时按文档滚动算窗口', async () => {
    hostScrollH = VIEWPORT_H;
    const docEl = fakeDocumentViewport();
    const wrapper = mountHarness();
    await nextTick();

    expect(wrapper.vm.active).toBe(true);
    expect(renderedIds(wrapper)).toEqual(['r0', 'r1', 'r2', 'r3']);

    // 列表坐标系里的视口上沿 = 1000 - 120 = 880 → 窗口 [6, 13)
    setScrollerTop(docEl, 1000);
    document.dispatchEvent(new Event('scroll'));
    await nextTick();

    expect(renderedIds(wrapper)).toEqual(['r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12']);
    expect(wrapper.vm.padTop).toBe(800);
    expect(wrapper.vm.padBottom).toBe(700);
  });

  it('宿主被内容撑溢出后，滚动监听从文档搬回宿主', async () => {
    hostScrollH = VIEWPORT_H;
    fakeDocumentViewport();
    const wrapper = mountHarness();
    const host = wrapper.find('.scroller').element as HTMLElement;
    await nextTick();

    host.dispatchEvent(trustedScroll());
    expect(frames).toHaveLength(0); // 监听还在文档上
    document.dispatchEvent(trustedScroll());
    expect(frames).toHaveLength(1);
    tickFrames();

    hostScrollH = 2400; // 条目变多把宿主撑溢出：归属翻回宿主
    wrapper.vm.measure();
    document.dispatchEvent(trustedScroll());
    expect(frames).toHaveLength(0);
    host.dispatchEvent(trustedScroll());
    expect(frames).toHaveLength(1);
  });
});
