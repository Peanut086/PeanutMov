import 'fake-indexeddb/auto';

import { enableAutoUnmount } from '@vue/test-utils';
import { afterEach, vi } from 'vitest';

/**
 * Vitest 全局初始化（SCF 交付，两包共用）
 *
 * 1. `fake-indexeddb/auto` 注册全局 IndexedDB，使 `idb` 可在 Node 中运行
 * 2. 补齐 happy-dom 缺失的浏览器 API：`matchMedia`、`ResizeObserver`、
 *    `IntersectionObserver`、`scrollTo`、`URL.createObjectURL`、`MediaError`
 * 3. 静默 Vue 的 warn（组件测试关注断言，不关注噪音）
 * 4. 每个用例后清理 DOM，并自动卸载该用例挂载的根组件（见文件末尾 `enableAutoUnmount`）
 */

/* ---------- matchMedia ---------- */
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string): MediaQueryList => {
      const listeners = new Set<(ev: MediaQueryListEvent) => void>();
      const mql = {
        matches: false,
        media: query,
        onchange: null,
        addListener: (cb: (ev: MediaQueryListEvent) => void) => listeners.add(cb),
        removeListener: (cb: (ev: MediaQueryListEvent) => void) => listeners.delete(cb),
        addEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => listeners.add(cb),
        removeEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => listeners.delete(cb),
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
      return mql;
    },
  });
}

/* ---------- ResizeObserver ---------- */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
}

/* ---------- IntersectionObserver（海报懒加载用） ---------- */
class IntersectionObserverStub {
  readonly root = null;
  readonly rootMargin = '0px';
  readonly thresholds: number[] = [];
  constructor(private readonly cb?: IntersectionObserverCallback) {}
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  /** 测试辅助：手动触发回调 */
  trigger(entries: Partial<IntersectionObserverEntry>[]): void {
    this.cb?.(entries as IntersectionObserverEntry[], this as unknown as IntersectionObserver);
  }
}

if (typeof globalThis.IntersectionObserver === 'undefined') {
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = IntersectionObserverStub;
}

/* ---------- 其它 DOM API ---------- */
if (typeof window !== 'undefined') {
  if (typeof window.scrollTo !== 'function') {
    Object.defineProperty(window, 'scrollTo', { writable: true, value: () => {} });
  }
  if (typeof window.HTMLElement.prototype.scrollIntoView !== 'function') {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
}

/**
 * Blob URL 台账（MD-04 批次 C）。
 *
 * 原来的桩把 `revokeObjectURL` 写成空函数，于是「离开播放页不许留悬空 Blob URL」这条验收
 * 无论怎么测都是绿的——测的是桩，不是产品代码。这里包一层计数器：转调真实实现（happy-dom 有就给，
 * 没有就用自增串），同时把还活着的地址记进 `__blobUrlLedger`，用例据此断言收支平衡。
 *
 * happy-dom 的实现只认它自己的 `Blob`，IndexedDB 取回的是 Node `Blob`，会抛 `ERR_INVALID_ARG_TYPE`。
 * 真实浏览器两种都收，所以这里按环境差异退化成自增串：账要记，环境不配合也不能让用例误判成泄漏。
 */
if (typeof URL !== 'undefined') {
  const created = typeof URL.createObjectURL === 'function' ? URL.createObjectURL.bind(URL) : null;
  const revoked = typeof URL.revokeObjectURL === 'function' ? URL.revokeObjectURL.bind(URL) : null;
  let counter = 0;
  const ledger = new Set<string>();
  URL.createObjectURL = ((blob: Blob) => {
    let url: string;
    try {
      url = created ? created(blob) : `blob:test/${(counter += 1)}`;
    } catch {
      url = `blob:test/${(counter += 1)}`;
    }
    ledger.add(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    ledger.delete(url);
    if (revoked) revoked(url);
  }) as typeof URL.revokeObjectURL;
  (globalThis as Record<string, unknown>).__blobUrlLedger = ledger;
}

/* ---------- MediaError（happy-dom 不提供，VideoEngine 的错误码映射依赖它） ---------- */
if (typeof globalThis.MediaError === 'undefined') {
  (globalThis as { MediaError?: unknown }).MediaError = {
    MEDIA_ERR_ABORTED: 1,
    MEDIA_ERR_NETWORK: 2,
    MEDIA_ERR_DECODE: 3,
    MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
  };
}

/* ---------- 静默 Vue 生产提示噪音 ---------- */
if (typeof console !== 'undefined') {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

afterEach(() => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
  }
});

/**
 * B7：全局卸载（原先靠各 spec 自觉 `unmount()`，实测 627 个文件里 93 个从不卸载）。
 *
 * 用例跑完不卸载，组件的 effect 就一直挂在环境里：环境销毁后那些仍在排队的 watcher 作业
 * 还会被 flush 一拍，撞上已失效的模块桩（`.then` of undefined）或已被上面
 * `document.body.innerHTML = ''` 抽走的 DOM（`removeFragment → hostNextSibling(null)`），
 * 表现为「用例全绿但整轮报 unhandled rejection」。`a7035b2` 手收了踩中的两个文件，
 * 这一笔收掉整类。
 *
 * 注册顺序决定成败：Vitest 的 `afterEach` 按注册的**反序**执行，本钩子必须在上面的 DOM
 * 清空之后注册，才能在节点还在的时候卸载；反了就是给每个用例造一个新崩溃。
 * VTU 的 `enableAutoUnmount` 只允许注册一次（重复调用直接抛），所以只写在这一个入口。
 */
enableAutoUnmount(afterEach);
