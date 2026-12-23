/**
 * 批次 B：媒体库的分类状态、缓存来源与手动选源策略。
 *
 * 目标是把三条容易混在一起的事实拆开：
 * - 分类坏了不等于内容页坏了，列表仍可成功；
 * - 缓存内容必须明确携带真实故障，不能伪装成本次源数据；
 * - 用户明确选中的源失败时只记录健康状态，不悄悄换到另一个源。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listCategoriesWithMeta = vi.fn();
  return {
    browse: vi.fn(),
    listCategories: vi.fn(async () => []),
    listCategoriesWithMeta,
    listAreas: vi.fn(async () => []),
    listRecent: vi.fn(async () => []),
    pickFallbackSource: vi.fn(),
    markSourceFailedByError: vi.fn(async () => undefined),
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
import type { AppErrorShape, Category, MediaItem, PageResult } from '@/types';
import { resetAll } from './helpers';

function item(sourceId = 'src-1'): MediaItem {
  const now = Date.now();
  return {
    id: `${sourceId}:item`,
    sourceId,
    sourceItemId: 'item',
    title: '测试条目',
    originalTitle: null,
    type: 'movie',
    year: 2026,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: '测试条目',
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  };
}

function errorShape(code: 'E_PARSE' | 'E_HTTP_5XX', message: string): AppErrorShape {
  return { code, message, detail: null, retryable: false, httpStatus: null };
}

function category(): Category {
  return { id: 'src-1:category', sourceId: 'src-1', name: '分类', value: 'category', order: 0 };
}

function page(overrides: Partial<PageResult<MediaItem>> = {}): PageResult<MediaItem> {
  return {
    items: [item()],
    total: 1,
    page: 1,
    pageSize: 20,
    hasMore: false,
    ...overrides,
  };
}

describe('libraryStore 分类状态、缓存来源与换源策略（批次 B）', () => {
  beforeEach(async () => {
    await resetAll();
    setActivePinia(createPinia());
    mocks.browse.mockReset();
    mocks.listCategories.mockReset();
    mocks.listCategoriesWithMeta.mockReset();
    mocks.listCategoriesWithMeta.mockResolvedValue({ categories: [], fromCache: false, error: null });
    mocks.pickFallbackSource.mockReset();
    mocks.markSourceFailedByError.mockReset();
    mocks.markSourceFailedByError.mockResolvedValue(undefined);
  });

  it('分类加载失败不覆盖内容页成功状态', async () => {
    mocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [],
      fromCache: false,
      error: errorShape('E_PARSE', '分类响应不是合法 JSON'),
    });
    mocks.browse.mockResolvedValueOnce(page());
    const store = useLibraryStore();

    await store.openSource('src-1');

    expect(store.categoryState).toBe('error');
    expect(store.categoryError).toMatchObject({ code: 'E_PARSE' });
    expect(store.categoriesFromCache).toBe(false);
    expect(store.state).toBe('success');
    expect(store.items).toHaveLength(1);
    expect(store.error).toBeNull();
  });

  it('分类退回缓存时同时保留缓存来源和真实故障', async () => {
    mocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [category()],
      fromCache: true,
      error: errorShape('E_HTTP_5XX', '分类接口异常'),
    });
    mocks.browse.mockResolvedValueOnce(page());
    const store = useLibraryStore();

    await store.openSource('src-1');

    expect(store.categoryState).toBe('success');
    expect(store.categoriesFromCache).toBe(true);
    expect(store.categoryError).toMatchObject({ code: 'E_HTTP_5XX' });
    expect(store.categories).toHaveLength(1);
  });

  it('内容页使用缓存时把故障原文透出给界面', async () => {
    mocks.browse.mockResolvedValueOnce(
      page({
        fromCache: true,
        cacheError: errorShape('E_HTTP_5XX', '列表接口异常'),
      }),
    );
    const store = useLibraryStore();

    await store.openSource('src-1');

    expect(store.state).toBe('success');
    expect(store.itemsFromCache).toBe(true);
    expect(store.itemsCacheError).toMatchObject({ code: 'E_HTTP_5XX' });
  });

  it('手动选源只记录故障，不自动切换', async () => {
    mocks.browse.mockRejectedValueOnce(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'));
    mocks.pickFallbackSource.mockResolvedValueOnce({
      id: 'src-2',
      key: 'src-2',
      name: 'src-2 源',
      type: 'site',
      enabled: true,
    });
    const toasts: string[] = [];
    const off = appEvents.on('toast', (payload) => toasts.push((payload as { text: string }).text));
    const store = useLibraryStore();

    await store.openSource('src-1', undefined, { allowFallback: false });
    off();

    expect(store.fallbackPolicy).toBe('manual');
    expect(mocks.markSourceFailedByError).toHaveBeenCalledWith('src-1', expect.any(AppError));
    expect(mocks.pickFallbackSource).not.toHaveBeenCalled();
    expect(useSourceStore().currentSource?.id).toBe('src-1');
    expect(toasts).toEqual([]);
    expect(store.state).toBe('error');
    expect(store.error).toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
  });

  it('默认自动策略仍保留一次换源止血', async () => {
    mocks.browse
      .mockRejectedValueOnce(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'))
      .mockResolvedValueOnce(page({ items: [item('src-2')] }));
    mocks.pickFallbackSource.mockResolvedValueOnce({
      id: 'src-2',
      key: 'src-2',
      name: 'src-2 源',
      type: 'site',
      enabled: true,
    });
    const toasts: string[] = [];
    const off = appEvents.on('toast', (payload) => toasts.push((payload as { text: string }).text));
    const store = useLibraryStore();

    await store.openSource('src-1');
    off();

    expect(store.fallbackPolicy).toBe('auto');
    expect(mocks.pickFallbackSource).toHaveBeenCalledWith('src-1');
    expect(useSourceStore().currentSource?.id).toBe('src-2');
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('已自动切换');
    expect(store.items.map((entry) => entry.sourceId)).toEqual(['src-2']);
  });
});
