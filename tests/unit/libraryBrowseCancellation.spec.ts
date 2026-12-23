/**
 * HM-03A：库页离场的请求收口（store 层）
 *
 * `LibraryView` 在 KeepAlive 名单里，进详情/播放页只失活不卸载；不主动掐的话，
 * 一次没人看的 `browse` 会一路占着爬虫线程池和源锁到底。收口口径：
 * - 作废是「主动取消」而不是失败：不写 error、不把状态打成 error/offline；
 * - 首屏被取消 → 记一笔待补发，回到库页重发第 1 页；没有旧数据时保持骨架屏；
 * - 下一页被取消 → 已上屏条目与 `hasMore` 原样留着，续页交给哨兵；
 * - 换源（CHG-05）途中的取消：源侧故障照常落库，但不切源、不弹 Toast、
 *   也不烧掉「本次会话同一组合只切一次」的名额。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listCategories = vi.fn(async () => []);
  return {
    browse: vi.fn(),
    listCategories,
    listCategoriesWithMeta: vi.fn(async () => ({
      categories: await listCategories(),
      fromCache: false,
      error: null,
    })),
    listAreas: vi.fn(async () => []),
    listRecent: vi.fn(async () => []),
    pickFallbackSource: vi.fn(),
    markSourceFailedByError: vi.fn(async () => {}),
  };
});

vi.mock('@/services/sourceService', () => ({
  sourceService: {
    list: vi.fn(async () =>
      ['src-1', 'src-2'].map((id) => ({
        id,
        key: id,
        name: `${id} 源`,
        type: 'site',
        enabled: true,
        builtin: false,
        sort: 0,
        baseUrl: `https://${id}.test`,
        pathPrefix: null,
        auth: { mode: 'none', username: null, password: null, token: null },
        headers: {},
        ext: null,
        subscriptionId: null,
        warning: null,
        health: 'unknown',
        healthCheckedAt: null,
        lastErrorCode: null,
        createdAt: 1,
        updatedAt: 1,
      })),
    ),
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    markSourceFailedByError: mocks.markSourceFailedByError,
    libraryService: { ...mod.libraryService, ...mocks },
  };
});

import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import { appEvents } from '@/services/events';
import { AppError } from '@/shared/errors';
import type { MediaItem, PageResult } from '@/types';
import { resetAll } from './helpers';

function makeItem(sourceId: string, title: string): MediaItem {
  const now = Date.now();
  return {
    id: `${sourceId}:${title}`,
    sourceId,
    sourceItemId: title,
    title,
    originalTitle: null,
    type: 'series',
    year: 2024,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: title.toLowerCase(),
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  } as MediaItem;
}

function page(items: MediaItem[], hasMore = false): PageResult<MediaItem> {
  return { items, total: items.length, page: 1, pageSize: 20, hasMore };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('libraryStore 库页离场取消与返程补发（HM-03A）', () => {
  beforeEach(async () => {
    await resetAll();
    setActivePinia(createPinia());
    mocks.browse.mockReset();
    mocks.pickFallbackSource.mockReset();
    mocks.markSourceFailedByError.mockReset();
    mocks.markSourceFailedByError.mockResolvedValue(undefined);
  });

  it('首屏在飞时离场：迟到响应不写条目与状态，返程补发一次', async () => {
    const store = useLibraryStore();
    const gate = deferred<PageResult<MediaItem>>();
    let signal: AbortSignal | undefined;
    mocks.browse.mockImplementation((input: { signal?: AbortSignal }) => {
      signal = input.signal;
      return gate.promise;
    });

    const opening = store.openSource('src-1');
    await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalledTimes(1), { timeout: 3000 });

    store.cancelPendingBrowse();
    expect(signal?.aborted).toBe(true);
    // 用户离开时看到的就是骨架屏，回来前不该改成空态/错误态
    expect(store.state).toBe('loading');
    expect(store.items).toEqual([]);
    expect(store.error).toBeNull();

    gate.resolve(page([makeItem('src-1', '过期条目')]));
    await opening;
    await new Promise((r) => setTimeout(r, 60));
    expect(store.items).toEqual([]);
    expect(store.state).toBe('loading');

    await store.resumePendingBrowse();
    expect(mocks.browse).toHaveBeenCalledTimes(2);
    expect(mocks.browse.mock.calls[1]?.[0]).toMatchObject({ page: 1 });
    expect(store.items.map((item) => item.title)).toEqual(['过期条目']);
    expect(store.state).toBe('success');

    // 补发标记已消费：再次激活不会重复拉
    await store.resumePendingBrowse();
    expect(mocks.browse).toHaveBeenCalledTimes(2);
  });

  it('离场期间真正重拉过首页（切筛选），返程不再补发第二遍', async () => {
    const store = useLibraryStore();
    const gate = deferred<PageResult<MediaItem>>();
    mocks.browse.mockImplementationOnce(() => gate.promise);
    mocks.browse.mockResolvedValue(page([makeItem('src-1', '新页')]));

    const opening = store.openSource('src-1');
    await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalledTimes(1), { timeout: 3000 });
    store.cancelPendingBrowse();

    await store.setFilters({ type: 'movie' });
    gate.resolve(page([makeItem('src-1', '过期条目')]));
    await opening;
    await new Promise((r) => setTimeout(r, 60));

    expect(store.items.map((item) => item.title)).toEqual(['新页']);
    expect(mocks.browse).toHaveBeenCalledTimes(2);

    await store.resumePendingBrowse();
    expect(mocks.browse).toHaveBeenCalledTimes(2);
  });

  it('下一页在飞时离场：已有条目与 hasMore 留着，迟到响应不追加', async () => {
    const store = useLibraryStore();
    mocks.browse.mockResolvedValueOnce(page([makeItem('src-1', '第一页')], true));
    await store.openSource('src-1');
    expect(store.hasMore).toBe(true);

    const gate = deferred<PageResult<MediaItem>>();
    let signal: AbortSignal | undefined;
    mocks.browse.mockImplementation((input: { signal?: AbortSignal }) => {
      signal = input.signal;
      return gate.promise;
    });
    const loading = store.loadNextPage();
    await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(store.state).toBe('refreshing');

    store.cancelPendingBrowse();
    expect(signal?.aborted).toBe(true);
    expect(store.state).toBe('success');
    expect(store.items.map((item) => item.title)).toEqual(['第一页']);
    expect(store.hasMore).toBe(true);
    expect(store.page).toBe(1);

    gate.resolve(page([makeItem('src-1', '迟到条目')], false));
    await loading;
    await new Promise((r) => setTimeout(r, 60));

    expect(store.items.map((item) => item.title)).toEqual(['第一页']);
    expect(store.hasMore).toBe(true);
    expect(store.page).toBe(1);
    expect(store.error).toBeNull();
    // 下一页交给哨兵自己续，返程不抢跑首屏
    await store.resumePendingBrowse();
    expect(mocks.browse).toHaveBeenCalledTimes(2);
  });

  it('没有在飞请求时取消是空操作，不伪造状态也不触发请求', async () => {
    const store = useLibraryStore();
    mocks.browse.mockResolvedValue(page([makeItem('src-1', '第一页')], true));
    await store.openSource('src-1');
    const before = mocks.browse.mock.calls.length;

    store.cancelPendingBrowse();
    await store.resumePendingBrowse();

    expect(mocks.browse).toHaveBeenCalledTimes(before);
    expect(store.state).toBe('success');
    expect(store.items).toHaveLength(1);
  });

  it('首页响应报错时取消：不把页面打成错误态', async () => {
    const store = useLibraryStore();
    const gate = deferred<PageResult<MediaItem>>();
    mocks.browse.mockImplementation(() => gate.promise);
    const opening = store.openSource('src-1');
    await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalledTimes(1), { timeout: 3000 });

    store.cancelPendingBrowse();
    gate.reject(new AppError('E_NETWORK', '网络不可用'));
    await opening;
    await new Promise((r) => setTimeout(r, 60));

    expect(store.state).toBe('loading');
    expect(store.error).toBeNull();
    expect(store.items).toEqual([]);
  });

  it('换源途中的取消：故障仍落库，但不切源、不弹 Toast、不烧掉换源名额', async () => {
    const store = useLibraryStore();
    // 故障落库期间用户离场：cancel 就发生在这一个 await 之内
    mocks.markSourceFailedByError.mockImplementationOnce(() => {
      store.cancelPendingBrowse();
      return Promise.resolve();
    });
    mocks.pickFallbackSource.mockResolvedValue({
      id: 'src-2',
      key: 'src-2',
      name: 'src-2 源',
      type: 'site',
      enabled: true,
    });
    mocks.browse
      .mockRejectedValueOnce(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'))
      .mockRejectedValueOnce(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'))
      .mockResolvedValueOnce(page([makeItem('src-2', '替代源条目')]));

    const toasts: string[] = [];
    const off = appEvents.on('toast', (payload) => toasts.push((payload as { text: string }).text));
    const opening = store.openSource('src-1');
    await opening;

    expect(mocks.markSourceFailedByError).toHaveBeenCalledTimes(1);
    expect(mocks.pickFallbackSource).not.toHaveBeenCalled();
    expect(toasts).toEqual([]);
    expect(useSourceStore().currentSource?.id).toBe('src-1');
    expect(store.state).toBe('loading');
    expect(store.error).toBeNull();

    // (src-1 → src-2) 组合没被烧掉：返程补发时换源照常生效，且只提示一次
    await store.resumePendingBrowse();
    off();
    expect(mocks.pickFallbackSource).toHaveBeenCalledTimes(1);
    expect(useSourceStore().currentSource?.id).toBe('src-2');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('已自动切换');
    expect(store.items.map((item) => item.title)).toEqual(['替代源条目']);
  });

  it('本地模式下离场只掐本地请求，不设首屏补发标记', async () => {
    const store = useLibraryStore();
    mocks.browse.mockResolvedValue(page([makeItem('src-1', '第一页')], true));
    await store.openSource('src-1');
    await store.applyLocalLibraryState();
    const before = mocks.browse.mock.calls.length;

    store.cancelPendingBrowse();
    await store.resumePendingBrowse();

    expect(mocks.browse).toHaveBeenCalledTimes(before);
    expect(store.localMode).toBe(true);
    expect(store.items.map((item) => item.title)).toEqual(['第一页']);
  });

  it('$dispose 收口在飞请求：迟到响应不写状态，标记位与待补发都落下', async () => {
    const store = useLibraryStore();
    const gate = deferred<PageResult<MediaItem>>();
    let signal: AbortSignal | undefined;
    mocks.browse.mockImplementation((input: { signal?: AbortSignal }) => {
      signal = input.signal;
      return gate.promise;
    });
    const opening = store.openSource('src-1');
    await vi.waitFor(() => expect(mocks.browse).toHaveBeenCalledTimes(1), { timeout: 3000 });
    store.searchRetrying = true;
    store.searchAutoSkipped = true;
    store.searchProgress = { done: 1, total: 3 };

    store.$dispose();
    expect(signal?.aborted).toBe(true);
    expect(store.searchRetrying).toBe(false);
    expect(store.searchAutoSkipped).toBe(false);
    expect(store.searchProgress).toBeNull();

    gate.resolve(page([makeItem('src-1', '迟到条目')]));
    await opening;
    await new Promise((r) => setTimeout(r, 60));

    expect(store.items).toEqual([]);
    expect(store.state).toBe('loading');
    // 待补发标记也一起清掉：应用都要卸载了，不该在重装后又发一次没人看的请求
    await store.resumePendingBrowse();
    expect(mocks.browse).toHaveBeenCalledTimes(1);
  });
});
