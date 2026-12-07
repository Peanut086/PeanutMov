/**
 * 无限滚动（IntersectionObserver + 分页）
 *
 * 用法：
 * ```ts
 * const { sentinelRef, isTriggered, pause, resume } = useInfiniteScroll({
 *   hasMore: () => lib.hasMore,
 *   loading: () => lib.state === 'refreshing',
 *   onLoadMore: () => lib.loadNextPage(),
 * });
 * ```
 * sentinel 元素放到列表底部，进入视口（下边距 300px）即触发下一页。
 *
 * `pause()` / `resume()` 是给 KeepAlive 页面用的（HM-03A）：库页进详情不会卸载，
 * 失活期间那个 400ms 补触发定时器照样能把下一页请求发出去——页面都不在屏幕上，
 * 请求却在占源。暂停时断开观察器并丢弃挂起的补触发。
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import { INFINITE_SCROLL_THRESHOLD_PX } from '@/shared/constants';

export interface InfiniteScrollOptions {
  hasMore: () => boolean;
  loading: () => boolean;
  onLoadMore: () => void | Promise<void>;
  /** 视口下方提前触发的距离，默认 300px */
  rootMarginPx?: number;
}

export interface InfiniteScrollController {
  sentinelRef: Ref<HTMLElement | null>;
  isTriggered: Ref<boolean>;
  /** 停用（页面失活/卸载）：断开观察器并作废挂起的补触发 */
  pause: () => void;
  /** 恢复（页面重新激活）：重新观察当前 sentinel */
  resume: () => void;
}

export function useInfiniteScroll(options: InfiniteScrollOptions): InfiniteScrollController {
  const sentinelRef = ref<HTMLElement | null>(null);
  const isTriggered = ref(false);
  let observer: IntersectionObserver | null = null;
  /** 哨兵当前是否在视口内（含 rootMargin）——加载结束后补触发用（CHG-14） */
  let sentinelVisible = false;
  /** 挂起的补触发定时器：必须可撤销，否则失活后仍会自己续页 */
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let paused = false;

  const tryLoad = (): void => {
    if (paused || !options.hasMore() || options.loading()) return;
    isTriggered.value = true;
    void Promise.resolve(options.onLoadMore()).finally(() => {
      // 页面在这期间被卸载时 onBeforeUnmount 已清掉 timer；这里再判一次 paused
      // 是为了覆盖「失活但仍在途」——KeepAlive 只触发 deactivated，不触发 unmount。
      if (paused) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (paused) return;
        isTriggered.value = false;
        // 加载结束后哨兵仍在视口内（大屏/短页/新增条目不足以推出视口）时，
        // IntersectionObserver 不会产生新的状态转换回调，需主动补触发下一页。
        // 终止条件：哨兵滚出视口 / hasMore 变 false / loading 中。
        if (sentinelVisible && options.hasMore() && !options.loading()) tryLoad();
      }, 400);
    });
  };

  const connect = (el: HTMLElement | null): void => {
    observer?.disconnect();
    observer = null;
    if (!el || paused || typeof IntersectionObserver === 'undefined') return;
    const margin = options.rootMarginPx ?? INFINITE_SCROLL_THRESHOLD_PX;
    observer = new IntersectionObserver(
      (entries) => {
        sentinelVisible = entries.some((e) => e.isIntersecting);
        if (sentinelVisible) tryLoad();
      },
      { rootMargin: `0px 0px ${margin}px 0px`, threshold: 0 },
    );
    observer.observe(el);
  };

  const pause = (): void => {
    paused = true;
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    observer?.disconnect();
    observer = null;
    isTriggered.value = false;
  };

  const resume = (): void => {
    paused = false;
    connect(sentinelRef.value);
  };

  watch(sentinelRef, (el) => connect(el), { flush: 'post' });

  onMounted(() => connect(sentinelRef.value));

  onBeforeUnmount(pause);

  return { sentinelRef, isTriggered, pause, resume };
}
