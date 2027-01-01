/**
 * B2：可变行高的虚拟滚动（测量式窗口）。
 *
 * 与 `useVirtualRows`（日志页那种严格等高）的三点差别，都是被这三张列表的形状逼出来的：
 *
 * 1. **行高靠量不靠公式**：历史卡会展开「各源进度」层，本地作品行的徽标会折行，下载任务行
 *    的副标题随状态变——固定步长在这些地方都会错位。未测量的行用 `estimate` 垫位，量到真实
 *    高度后写进缓存（按业务 key，不按索引——翻页与筛选会让同一行换位置）。
 * 2. **滚动容器在列表外面**：这三处滚的都是页面主体（`data-scroll="page"`），不是列表自己。
 *    把列表改成内层滚动条会得到「两套滚动 + 顶部导航不再随页收起」，所以窗口按
 *    「列表顶在滚动内容里的偏移 + scrollTop」算，每次同步顺带重读一次锚点。
 *    但列表页没给宿主封顶高度（`#app` 是视口，`.app-root` 只有 `min-height:100%`），内容
 *    把宿主撑到比视口高，宿主就永远不溢出、`scrollTop` 恒 0，真正在滚的是文档——12-26 真机
 *    实测 `.search-body` 与 `.history-body` 都是 `clientHeight === scrollHeight`。这种宿主
 *    当视口用会把「整列高度」量成视口高，窗口恒等于全量，虚拟化形同不存在，所以宿主不溢出
 *    时回退 `document.scrollingElement`（与 `router/index.ts` 的 `isInnerScroller` 同一判据）。
 * 3. **量不到视口宁可全量渲染**：内容页空白比多渲染几十行糟得多，所以 `active` 要求
 *    `viewportH > 0`；这与 `useVirtualRows` 在容器缺失时给空窗口的取舍相反（那边是调试页）。
 *
 * 缓存的高度只增不减：条目从列表里消失后它的读数还留着，最多是一次重新出现的行不必再量一遍。
 */
import { computed, nextTick, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

import { VIRTUALIZE_MIN_ROWS } from './useVirtualGrid';

/** 宿主自己有没有在滚：内容没超出高度时它只是被撑高，滚动发生在文档上 */
function overflows(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + 1;
}

function isDocumentScroller(el: HTMLElement): boolean {
  return el === document.scrollingElement || el === document.documentElement || el === document.body;
}

/** 滚动的实际归属：会溢出的 `data-scroll="page"` 宿主 → 文档 → 列表自己 */
function resolveScroller(el: HTMLElement): HTMLElement {
  const host = el.closest('[data-scroll="page"]') as HTMLElement | null;
  if (host && overflows(host)) return host;
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement ?? host ?? el;
}

/**
 * 由「每行顶部 y（长度 count+1，末位是总高）」算可见窗口。
 *
 * `viewportTop` 是视口上沿在列表坐标系里的位置（可以为负，表示列表已滚过一截）。
 * 二分找边界：`start` 是最后一个「底边还在视口上沿之上就算出界」的行，
 * `end` 是第一个「顶边已到视口下沿之外」的行。
 */
export function computeMeasuredWindow(
  offsets: number[],
  count: number,
  viewportTop: number,
  viewportH: number,
  overscan: number,
): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 };
  const total = offsets[count] ?? 0;
  const top = Math.max(0, viewportTop - overscan);
  const bottom = Math.min(total, viewportTop + viewportH + overscan);
  if (bottom <= 0) return { start: 0, end: 0 };
  // start：最后一个 offsets[i] <= top 的 i
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] ?? 0) <= top) lo = mid;
    else hi = mid - 1;
  }
  const start = Math.max(0, lo);
  // end：第一个 offsets[i] >= bottom 的 i（没有则到最后一行）
  let l2 = start;
  let h2 = count;
  while (l2 < h2) {
    const mid = (l2 + h2) >> 1;
    if ((offsets[mid] ?? 0) < bottom) l2 = mid + 1;
    else h2 = mid;
  }
  return { start, end: Math.max(start + 1, Math.min(count, l2)) };
}

export interface MeasuredRowsOptions<T> {
  /** 行元素的 key（业务 id，不用索引：筛选与翻页会让同一行换位置） */
  keyOf: (item: T, index: number) => string;
  /** 未测量行的估高（含行间距）：越接近实况，滚动条越不跳 */
  estimate: number;
  /** 行间距（flex `gap` / `margin`），会计进每行的步长 */
  gap?: number;
  /** 视口上下各多留的缓冲（px） */
  overscan?: number;
  /** 少于该行数直接全量渲染：小列表虚拟化只会带来抖动 */
  minCount?: number;
}

export function useMeasuredRows<T>(items: Ref<T[]>, options: MeasuredRowsOptions<T>) {
  const estimate = Math.max(1, options.estimate);
  const gap = Math.max(0, options.gap ?? 0);
  const overscan = Math.max(0, options.overscan ?? 240);
  const minCount = Math.max(1, options.minCount ?? VIRTUALIZE_MIN_ROWS);

  const listRef = ref<HTMLElement | null>(null);
  const heights = ref<Record<string, number>>({});
  const scrollTop = ref(0);
  // 首帧先按窗口高度猜一个视口：`onMounted` 之前读不到滚动容器，不猜就得先把整列提交一次再收窗口。
  // `measure()` 会用容器实测覆盖它；猜不到（无 window / 高度 0）时保持 0，走「量不到宁可全量」的降级。
  const viewportH = ref(
    typeof globalThis.window !== 'undefined' ? Math.max(0, globalThis.window.innerHeight ?? 0) : 0,
  );
  const anchorTop = ref(0);

  /** 每行步长 = 量到的高度（没有则估高）+ 行间距 */
  const strides = computed(() =>
    items.value.map((item, index) => (heights.value[options.keyOf(item, index)] ?? estimate) + gap),
  );
  const offsets = computed(() => {
    const out = new Array<number>(strides.value.length + 1);
    out[0] = 0;
    for (let i = 0; i < strides.value.length; i += 1) out[i + 1] = out[i]! + strides.value[i]!;
    return out;
  });
  /** 末行多算了一次行间距，总高与下方垫高都按它收回来 */
  const totalHeight = computed(() =>
    Math.max(0, (offsets.value[offsets.value.length - 1] ?? 0) - (items.value.length > 0 ? gap : 0)),
  );
  const active = computed(() => items.value.length >= minCount && viewportH.value > 0);

  const win = computed(() => {
    const count = items.value.length;
    if (!active.value) return { start: 0, end: count };
    return computeMeasuredWindow(
      offsets.value,
      count,
      scrollTop.value - anchorTop.value,
      viewportH.value,
      overscan,
    );
  });
  const rows = computed(() => items.value.slice(win.value.start, win.value.end));
  const startIndex = computed(() => win.value.start);
  const padTop = computed(() => offsets.value[win.value.start] ?? 0);
  const padBottom = computed(() =>
    Math.max(0, totalHeight.value - (offsets.value[win.value.end] ?? totalHeight.value)),
  );

  /**
   * 量一次真实几何：视口高、列表在滚动内容里的偏移、以及当前渲染出来的每一行高度。
   *
   * 行高只在 DOM 里读得到，所以「渲染了什么」决定「量到什么」；窗口变了要在下一拍再量一次。
   * 同值不写回，否则 measure → offsets 变 → 窗口变 → 再 measure 会自激。
   */
  function measure(): void {
    const el = listRef.value;
    if (!el) return;
    const scroller = resolveScroller(el);
    bindScroller(scroller);
    viewportH.value = scroller === el ? el.clientHeight : scroller.clientHeight;
    const listRect = el.getBoundingClientRect();
    scrollTop.value = scroller.scrollTop;
    if (scroller === el) {
      anchorTop.value = 0;
    } else if (isDocumentScroller(scroller)) {
      // 滚动发生在文档上时 html 的 rect 已经随滚动上移，再减一次会把滚动量算两遍
      anchorTop.value = Math.max(0, listRect.top + scroller.scrollTop);
    } else {
      const scRect = scroller.getBoundingClientRect();
      anchorTop.value = listRect.top - scRect.top + scroller.scrollTop;
    }
    for (const child of Array.from(el.children)) {
      const row = child as HTMLElement;
      const key = row.dataset?.vrow;
      if (!key) continue; // 上下垫高层不参与
      const h = row.offsetHeight;
      if (h > 0 && heights.value[key] !== h) heights.value[key] = h;
    }
  }

  /**
   * 滚动合并到每帧一次（与 A3 同一口径）：一帧能来十几个 scroll 事件，逐个执行就是反复
   * 读几何量逼样式回算。非 `isTrusted` 的手工派发必须当帧算完——派发方下一句就要读窗口。
   */
  let frame = 0;
  function onScroll(event: Event): void {
    if (!event.isTrusted) {
      measure();
      return;
    }
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      measure();
    });
  }

  let rowObserver: ResizeObserver | null = null;
  let listObserver: ResizeObserver | null = null;
  let scrollerTarget: EventTarget | null = null;

  /**
   * 滚动监听跟着 `resolveScroller` 的结论走。
   *
   * 归属会随内容变化：条目少的时候宿主刚好不溢出（读文档），加载多了之后宿主自己溢出
   * （读宿主），所以每次量几何都重新对齐一次，而不是挂载时定死。
   * 文档态必须绑 `document`：Chrome/WebView 的文档滚动事件 target 是 `document`，而 `scroll`
   * 不冒泡，绑在 `<html>`（即 `document.scrollingElement`）上永远收不到真实滚动。
   */
  function bindScroller(scroller: HTMLElement): void {
    const target: EventTarget = isDocumentScroller(scroller) ? document : scroller;
    if (target === scrollerTarget) return;
    scrollerTarget?.removeEventListener('scroll', onScroll);
    scrollerTarget = target;
    target.addEventListener('scroll', onScroll, { passive: true });
  }

  function observeRows(): void {
    const el = listRef.value;
    rowObserver?.disconnect();
    rowObserver = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    rowObserver = new ResizeObserver(() => {
      // 图片/字体到货、展开层收起都会改行高，但不改条目数组：只能靠 RO 补量
      measure();
    });
    for (const child of Array.from(el.children)) {
      if ((child as HTMLElement).dataset?.vrow) rowObserver.observe(child);
    }
  }

  function teardown(): void {
    if (frame !== 0) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    scrollerTarget?.removeEventListener('scroll', onScroll);
    scrollerTarget = null;
    rowObserver?.disconnect();
    rowObserver = null;
    listObserver?.disconnect();
    listObserver = null;
  }

  function setup(): void {
    const el = listRef.value;
    if (!el) return;
    if (typeof ResizeObserver !== 'undefined' && !listObserver) {
      // 列表自己变高说明「上面有块改了高度」或条目增删：锚点得重读
      listObserver = new ResizeObserver(() => measure());
      listObserver.observe(el);
    }
    measure();
    observeRows();
  }

  watch(listRef, (el, prev) => {
    if (prev && prev !== el) teardown();
    if (el) setup();
  });
  watch(
    () => [items.value.length, win.value.start, win.value.end] as const,
    () => {
      void nextTick(() => {
        measure();
        observeRows();
      });
    },
  );

  onMounted(setup);
  onUnmounted(teardown);

  /** 把某一行滚到列表顶部对齐处（外部定位、深链落点用） */
  function scrollToIndex(index: number): void {
    const el = listRef.value;
    if (!el) return;
    const scroller = resolveScroller(el);
    const target = (scroller === el ? 0 : anchorTop.value) + (offsets.value[Math.max(0, index)] ?? 0);
    scroller.scrollTop = target;
  }

  /** 把指定业务 key 的行对齐到视口 top（结果追加后恢复锚点用），渲染跟上后再校正一次 */
  function scrollToKey(key: string, viewportTop: number): boolean {
    const el = listRef.value;
    if (!el) return false;
    const index = items.value.findIndex((item, i) => options.keyOf(item, i) === key);
    if (index < 0) return false;
    const scroller = resolveScroller(el);
    measure();
    const viewportOffset = isDocumentScroller(scroller) ? 0 : scroller.getBoundingClientRect().top;
    const rowTop = viewportOffset + anchorTop.value + (offsets.value[index] ?? 0);
    scroller.scrollTop = Math.max(0, rowTop - viewportTop);
    measure();
    void nextTick(() => {
      const row = Array.from(el.children).find(
        (child) => (child as HTMLElement).dataset?.vrow === key,
      ) as HTMLElement | undefined;
      if (!row) return;
      const delta = row.getBoundingClientRect().top - viewportTop;
      if (Math.abs(delta) > 0.5) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        measure();
      }
    });
    return true;
  }

  return {
    listRef,
    rows,
    win,
    startIndex,
    active,
    padTop,
    padBottom,
    totalHeight,
    scrollToIndex,
    scrollToKey,
    measure,
  };
}
