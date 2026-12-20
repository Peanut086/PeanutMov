/**
 * 固定行高虚拟滚动（日志列表专用）。
 *
 * 与 useVirtualGrid（网格、可变列数）不同：日志行等高（单行截断，全文看详情抽屉），
 * 所以窗口计算是纯乘除，不需要高度测量与前缀和。窗口数学抽成纯函数便于单测。
 *
 * A7②：入参从「行数」改成「行数组」，命中数与渲染切片必然同一个 computed 源；
 * 容器挂在 `v-if` 下时随元素出现重挂监听并重测视口高，见 attach()。
 * A3：真实滚动合并到每帧一次，见 onScroll()。
 */
import { computed, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

/** 由 scrollTop / 视口高 / 总行数算出可见行窗口（含上下 overscan） */
export function computeWindow(
  scrollTop: number,
  viewportH: number,
  count: number,
  rowHeight: number,
  overscan: number,
): { start: number; end: number } {
  if (count <= 0 || rowHeight <= 0 || viewportH <= 0) return { start: 0, end: 0 };
  // start 必须有上界：overscroll/回弹会让 scrollTop 短暂超过内容总高，
  // 不钳制则 padTop 越界、最后几行反而渲染不出。
  // 钳到 count-可见行 = 正常滚到底的窗口，而不是退回 0（那会全量渲染，虚拟滚动失效）。
  const maxStart = Math.max(0, count - Math.ceil(viewportH / rowHeight));
  const start = Math.min(Math.max(0, Math.floor(scrollTop / rowHeight) - overscan), maxStart);
  const end = Math.min(count, Math.ceil((scrollTop + viewportH) / rowHeight) + overscan);
  return { start, end };
}

export function useVirtualRows<T>(items: Ref<T[]>, rowHeight = 22, overscan = 10) {
  const containerRef = ref<HTMLElement | null>(null);
  const scrollTop = ref(0);
  const viewportH = ref(0);

  const count = computed(() => items.value.length);
  const win = computed(() =>
    computeWindow(scrollTop.value, viewportH.value, count.value, rowHeight, overscan),
  );
  /** 当前该渲染的行——与 `count` 同源，命中几条就在窗口里出现几条 */
  const rows = computed(() => items.value.slice(win.value.start, win.value.end));
  const totalHeight = computed(() => count.value * rowHeight);
  const padTop = computed(() => win.value.start * rowHeight);
  const padBottom = computed(() => (count.value - win.value.end) * rowHeight);

  function syncScrollTop(): void {
    if (containerRef.value) scrollTop.value = containerRef.value.scrollTop;
  }

  /**
   * 滚动事件合并到每帧一次，与 `useVirtualGrid` 同一口径。
   *
   * 滑动时一帧能来十几个 scroll 事件，逐个执行就是反复读 `scrollTop` 逼一次样式回算，并把
   * `win` / `rows` / 两个 pad 各作废十几遍。
   *
   * 只合并**真实**滚动：恢复滚动位置那类手工 `new Event('scroll')` 必须当帧算完，否则派发方
   * 下一句读到的窗口还是旧的（`isTrusted` 是唯一能区分两者的判据）。
   */
  let scrollFrame = 0;

  function onScroll(event: Event): void {
    if (!event.isTrusted) {
      syncScrollTop();
      return;
    }
    if (scrollFrame !== 0) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      syncScrollTop();
    });
  }

  function measure(): void {
    if (containerRef.value) viewportH.value = containerRef.value.clientHeight;
  }

  let ro: ResizeObserver | null = null;

  /**
   * 容器换了元素就重挂监听并重测一次。
   *
   * 滚动容器常挂在 `v-if` 下（日志页无命中/在崩溃 tab 时它压根不存在）：只在 onMounted
   * 测一次会拿到 null，`viewportH` 恒为 0，`computeWindow` 直接返回空窗口——有命中也
   * 渲染不出行。flush: 'post' 保证测到的是已插入文档、已完成布局的元素。
   */
  function attach(el: HTMLElement | null, prev: HTMLElement | null): void {
    // 容器已经不在了就别再补一次同步：新元素的滚动位置 attach 下面几行刚按 DOM 现状读过
    if (scrollFrame !== 0) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
    }
    prev?.removeEventListener('scroll', onScroll);
    ro?.disconnect();
    ro = null;
    if (!el) {
      scrollTop.value = 0;
      viewportH.value = 0;
      return;
    }
    el.addEventListener('scroll', onScroll, { passive: true });
    // 元素可能是带着滚动位置插进来的，两个量都以 DOM 现状为准
    scrollTop.value = el.scrollTop;
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    }
  }

  watch(containerRef, attach, { flush: 'post' });

  onMounted(() => attach(containerRef.value, null));
  onUnmounted(() => attach(null, containerRef.value));

  /**
   * 以下三个方法直接读 DOM 的 scrollTop（不是 `scrollTop` ref）：赋值会触发 scroll 事件，
   * 事件里再同步回 ref，窗口自然跟上。
   */
  function scrollToIndex(index: number): void {
    if (!containerRef.value) return;
    containerRef.value.scrollTop = Math.max(0, index) * rowHeight;
  }

  function scrollToBottom(): void {
    if (!containerRef.value) return;
    containerRef.value.scrollTop = containerRef.value.scrollHeight;
  }

  function scrollToTop(): void {
    if (!containerRef.value) return;
    containerRef.value.scrollTop = 0;
  }

  /** 行顶部的 y 坐标（用于命中测试：点击行反查索引） */
  function indexOfClientY(clientY: number): number {
    if (!containerRef.value) return 0;
    const rect = containerRef.value.getBoundingClientRect();
    return Math.max(0, Math.floor((clientY - rect.top + scrollTop.value) / rowHeight));
  }

  return {
    containerRef,
    count,
    rows,
    win,
    totalHeight,
    padTop,
    padBottom,
    scrollToIndex,
    scrollToBottom,
    scrollToTop,
    indexOfClientY,
    scrollTop,
    viewportH,
  };
}
