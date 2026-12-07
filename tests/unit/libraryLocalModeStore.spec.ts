/**
 * HM-02A：源浏览与本地片库查询的状态隔离。
 *
 * v9 本地数据域尚未落地，因此本批只验证三件事：
 * 1. 本地模式不会伪造 `libraryService` 查询，也不会把「尚未接入」说成「扫描后为空」；
 * 2. 源动作在本地模式下不会越过模式边界写源结果；
 * 3. 进入/退出本地模式会中止在途请求，迟到响应不能再污染当前视图。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/sourceService', () => ({
  sourceService: {
    list: vi.fn(async () => [
      {
        id: 'src-1',
        key: 'src-1',
        name: '测试源',
        type: 'site',
        enabled: true,
        builtin: false,
        sort: 0,
        baseUrl: 'https://example.test',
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
      },
    ]),
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

const browseMock = vi.hoisted(() => vi.fn());

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: {
      ...mod.libraryService,
      browse: browseMock,
      listCategories: vi.fn(async () => []),
      listAreas: vi.fn(async () => []),
      listRecent: vi.fn(async () => []),
      pickFallbackSource: vi.fn(async () => null),
    },
  };
});

import { libraryService } from '@/services/libraryService';
import { useLibraryStore } from '@/stores/libraryStore';
import type { MediaItem } from '@/types';

function makeItem(): MediaItem {
  return {
    id: 'src-1:item',
    sourceId: 'src-1',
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
    cachedAt: 1,
    updatedAt: 1,
  };
}

describe('libraryStore HM-02A 双模式隔离', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    browseMock.mockReset();
    browseMock.mockResolvedValue({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
  });

  it('进入本地模式只建立查询契约，不请求本地服务也不伪造条目', async () => {
    const library = useLibraryStore();
    await library.openSource('src-1');

    await library.applyLocalLibraryState({ mediaKind: 'movie', sort: { by: 'title' } });

    expect(library.localMode).toBe(true);
    expect(library.localAvailable).toBe(false);
    expect(library.localQuery.mediaKind).toBe('movie');
    expect(library.localQuery.sort).toEqual({ by: 'title', direction: 'desc' });
    expect(library.localItems).toEqual([]);
    expect(library.localState).toBe('empty');
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
  });

  it('本地模式下源筛选与分页动作保持源状态，不发起 browse', async () => {
    const library = useLibraryStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.setFilters({ type: 'series' });
    await library.loadNextPage();

    expect(library.filters.type).toBe('series');
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
  });

  it('源条件地址恢复会退回源模式并应用分类与筛选', async () => {
    const library = useLibraryStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.applyLibraryState({ filters: { area: '日本' } });

    expect(library.localMode).toBe(false);
    expect(library.filters.area).toBe('日本');
    expect(browseMock).toHaveBeenCalledTimes(2);
    expect(vi.mocked(browseMock).mock.calls[1]?.[0]).toMatchObject({ filters: { area: '日本' } });
  });

  it('进入本地模式会中止在途源请求，迟到响应不能覆盖本地模式', async () => {
    const library = useLibraryStore();
    let releaseBrowse: ((value: unknown) => void) | undefined;
    browseMock.mockImplementation(
      (_input: unknown) =>
        new Promise((resolve) => {
          releaseBrowse = resolve;
        }),
    );

    const pending = library.openSource('src-1');
    await library.applyLocalLibraryState();
    releaseBrowse?.({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
    await pending;

    expect(library.localMode).toBe(true);
    expect(library.items).toEqual([]);
    expect(library.state).not.toBe('success');
  });

  it('本地模式切回在线源后继续消费已有源结果，不重复拉首页', async () => {
    const library = useLibraryStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.setMode(false);

    expect(library.localMode).toBe(false);
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
    expect(libraryService.browse).toBe(browseMock);
  });
});
