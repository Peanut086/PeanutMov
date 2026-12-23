/**
 * HM-02A/B：源浏览与本地片库查询的状态隔离 + 本地分页的真实行为。
 *
 * A 批锁的三件事继续有效：
 * 1. 本地模式不会伪造 `libraryService` 查询，也不会把「尚未接入」说成「扫描后为空」；
 * 2. 源动作在本地模式下不会越过模式边界写源结果；
 * 3. 进入/退出本地模式会中止在途请求，迟到响应不能再污染当前视图。
 *
 * B 批把这些补成真的：`localAvailable` 由**投影状态**决定（不再是写死的 false），
 * 首页/续页走 `queryLocalLibrary` 的游标语义，投影就绪时自动补一次查询。
 * 投影服务在这里用替身：只把 `statuses` 换成可控的响应式快照，避免为了「索引就绪」
 * 去铺一整条扫描台账链路（那条链路在 `localWorksProjection.spec.ts` 单独钉）。
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  statuses: null as unknown as { value: Record<string, unknown> },
  requestRebuild: vi.fn(),
  ensureForKnownRoots: vi.fn(async () => {}),
  cancel: vi.fn(),
}));

vi.mock('@/services/localWorkProjectionService', async () => {
  const { shallowRef } = await import('vue');
  h.statuses = shallowRef<Record<string, unknown>>({});
  return {
    localWorkProjectionService: {
      statuses: h.statuses,
      stateOf: (rootId: string) => h.statuses.value[rootId] ?? null,
      isAvailable: () => Object.values(h.statuses.value).some((s) => (s as { state: string }).state === 'ready'),
      requestRebuild: h.requestRebuild,
      ensureForKnownRoots: h.ensureForKnownRoots,
      cancel: h.cancel,
      forget: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    },
  };
});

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
const queryMock = vi.hoisted(() => vi.fn());
const categoryMocks = vi.hoisted(() => {
  const listCategories = vi.fn(async () => []);
  return {
    listCategories,
    listCategoriesWithMeta: vi.fn(async () => ({
      categories: await listCategories(),
      fromCache: false,
      error: null,
    })),
  };
});

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: {
      ...mod.libraryService,
      browse: browseMock,
      queryLocalLibrary: queryMock,
      listCategories: categoryMocks.listCategories,
      listCategoriesWithMeta: categoryMocks.listCategoriesWithMeta,
      listAreas: vi.fn(async () => []),
      listRecent: vi.fn(async () => []),
      pickFallbackSource: vi.fn(async () => null),
    },
  };
});

import { libraryService } from '@/services/libraryService';
import { useLibraryStore } from '@/stores/libraryStore';
import { AppError } from '@/shared/errors';
import type { MediaItem } from '@/types';
import type { LocalWorkListItem } from '@/types/libraryQuery';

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

function makeWork(title: string, over: Partial<LocalWorkListItem> = {}): LocalWorkListItem {
  return {
    workId: `lw:${title}`,
    title,
    poster: null,
    mediaKind: null,
    year: null,
    rootIds: ['lr:a'],
    dirPath: '',
    parseConfidence: null,
    needsReviewCount: 0,
    episodeCount: null,
    fileCount: 1,
    versionCount: null,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    lastScannedAt: 100,
    totalSize: null,
    addedAt: null,
    lastWatchedAt: null,
    ...over,
  };
}

/** 把替身投影状态设成「某个根的索引已就绪」——`localAvailable` 唯一的真值来源 */
function markReady(rootId = 'lr:a', over: Record<string, unknown> = {}): void {
  h.statuses.value = {
    ...h.statuses.value,
    [rootId]: { rootId, state: 'ready', works: 3, builtAt: 1, lastSkipped: null, lastError: null, durationMs: 5, ...over },
  };
}

/**
 * 用例统一从这里取 store。
 *
 * 生产里库 store 是单例，测试里每条 `useLibraryStore()` 都注册一个 `watch(localIndexState)`；
 * 上一条用例的 store 不拆掉，就会跟着本条用例的 `markReady()` 一起发查询，把「发了几次」算歪
 * （表现是断言 1 次实际 4 次，且条数随前面的用例递增）。
 */
let active: ReturnType<typeof useLibraryStore> | null = null;
function newStore(): ReturnType<typeof useLibraryStore> {
  active = useLibraryStore();
  return active;
}

function page(items: LocalWorkListItem[], nextCursor: string | null = null) {
  return {
    items,
    nextCursor,
    hasMore: Boolean(nextCursor),
    scanTruncated: false,
    metadataPartial: false,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  browseMock.mockReset();
  browseMock.mockResolvedValue({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
  queryMock.mockReset();
  queryMock.mockResolvedValue(page([makeWork('甲'), makeWork('乙')]));
  h.statuses.value = {};
  h.requestRebuild.mockReset();
  h.ensureForKnownRoots.mockReset();
  h.ensureForKnownRoots.mockResolvedValue(undefined);
  h.cancel.mockReset();
});

afterEach(() => {
  // 拆掉本轮的 store：它的 `watch(localIndexState)` 会跨用例存活（见 `newStore()` 的注释）
  active?.$dispose();
  active = null;
});

describe('libraryStore HM-02A 双模式隔离', () => {
  it('进入本地模式只建立查询契约，不请求本地服务也不伪造条目', async () => {
    const library = newStore();
    await library.openSource('src-1');

    await library.applyLocalLibraryState({ mediaKind: 'movie', sort: { by: 'title' } });

    expect(library.localMode).toBe(true);
    expect(library.localAvailable).toBe(false);
    expect(library.localIndexState).toBe('none');
    expect(library.localQuery.mediaKind).toBe('movie');
    expect(library.localQuery.sort).toEqual({ by: 'title', direction: 'desc' });
    expect(library.localItems).toEqual([]);
    // `idle` 而不是 `empty`：投影没就绪时这一屏是「还没查」，不是「查了没有」
    expect(library.localState).toBe('idle');
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('本地模式下源筛选与分页动作保持源状态，不发起 browse', async () => {
    const library = newStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.setFilters({ type: 'series' });
    await library.loadNextPage();

    expect(library.filters.type).toBe('series');
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
  });

  it('源条件地址恢复会退回源模式并应用分类与筛选', async () => {
    const library = newStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.applyLibraryState({ filters: { area: '日本' } });

    expect(library.localMode).toBe(false);
    expect(library.filters.area).toBe('日本');
    expect(browseMock).toHaveBeenCalledTimes(2);
    expect(vi.mocked(browseMock).mock.calls[1]?.[0]).toMatchObject({ filters: { area: '日本' } });
  });

  it('进入本地模式会中止在途源请求，迟到响应不能覆盖本地模式', async () => {
    const library = newStore();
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
    const library = newStore();
    await library.openSource('src-1');
    await library.applyLocalLibraryState();

    await library.setMode(false);

    expect(library.localMode).toBe(false);
    expect(library.items).toHaveLength(1);
    expect(browseMock).toHaveBeenCalledTimes(1);
    expect(libraryService.browse).toBe(browseMock);
  });
});

describe('libraryStore HM-02B 本地分页', () => {
  it('投影就绪才发查询，并把游标与截断标记原样带出', async () => {
    markReady();
    queryMock.mockResolvedValueOnce(page([makeWork('甲')], '100|lw:甲'));
    const library = newStore();

    await library.applyLocalLibraryState({ sort: { by: 'title', direction: 'asc' } });

    expect(library.localAvailable).toBe(true);
    expect(library.localState).toBe('success');
    expect(library.localItems.map((i) => i.title)).toEqual(['甲']);
    expect(library.localHasMore).toBe(true);
    expect(library.localNextCursor).toBe('100|lw:甲');
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0]?.[0]).toMatchObject({ sort: { by: 'title', direction: 'asc' }, cursor: null });
    expect(queryMock.mock.calls[0]?.[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('续页用游标而不是页号，并按 workId 去重后追加', async () => {
    markReady();
    const library = newStore();
    queryMock
      .mockResolvedValueOnce(page([makeWork('甲'), makeWork('乙')], '9|lw:乙'))
      .mockResolvedValueOnce(page([makeWork('乙'), makeWork('丙')], null));

    await library.applyLocalLibraryState();
    await library.loadLocalNextPage();

    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(queryMock.mock.calls[1]?.[0]).toMatchObject({ cursor: '9|lw:乙' });
    expect(library.localItems.map((i) => i.title)).toEqual(['甲', '乙', '丙']);
    expect(library.localHasMore).toBe(false);
    expect(library.localNextCursor).toBeNull();
  });

  it('续页返回 0 条新内容时强制停住，不让无限滚动反复取同一页', async () => {
    markReady();
    const library = newStore();
    queryMock
      .mockResolvedValueOnce(page([makeWork('甲')], '9|lw:甲'))
      .mockResolvedValueOnce(page([makeWork('甲')], '9|lw:甲'));

    await library.applyLocalLibraryState();
    await library.loadLocalNextPage();

    expect(library.localItems).toHaveLength(1);
    expect(library.localHasMore).toBe(false);
  });

  it('没有更多或没有游标时续页是空操作（不消费查询）', async () => {
    markReady();
    const library = newStore();
    await library.applyLocalLibraryState({});

    expect(library.localHasMore).toBe(false);
    await library.loadLocalNextPage();

    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('改筛选条件回首页并清掉旧游标（游标只对当轮排序有效）', async () => {
    markReady();
    const library = newStore();
    queryMock.mockResolvedValueOnce(page([makeWork('甲')], '9|lw:甲'));
    await library.applyLocalLibraryState();
    expect(library.localNextCursor).toBe('9|lw:甲');

    queryMock.mockResolvedValueOnce(page([makeWork('乙')], null));
    await library.setLocalQuery({ hasSubtitle: true });

    expect(library.localQuery.hasSubtitle).toBe(true);
    expect(queryMock.mock.calls[1]?.[0]).toMatchObject({ cursor: null, hasSubtitle: true });
    expect(library.localItems.map((i) => i.title)).toEqual(['乙']);
    expect(library.localNextCursor).toBeNull();
  });

  it('查询为空 → empty；查询失败 → error 并留下可读原因', async () => {
    markReady();
    const library = newStore();
    queryMock.mockResolvedValueOnce(page([], null));
    await library.applyLocalLibraryState();
    expect(library.localState).toBe('empty');
    expect(library.localItems).toEqual([]);

    queryMock.mockRejectedValueOnce(new AppError('E_DB', '投影读不动'));
    await library.loadLocalFirstPage(true);
    expect(library.localState).toBe('error');
    // 带码的错误原文留给界面；裸 `new Error()` 会被 `toErrorShape` 统一成「操作失败，请重试」
    expect(library.localError?.message).toBe('投影读不动');
    expect(library.localError?.code).toBe('E_DB');
  });

  it('离场中止在途本地查询：不写错误态，回来再补一次首页', async () => {
    markReady();
    const library = newStore();
    let release: ((value: unknown) => void) | undefined;
    queryMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const pending = library.applyLocalLibraryState();
    library.cancelPendingBrowse();
    release?.(page([makeWork('迟到')], null));
    await pending;

    expect(library.localState).toBe('idle');
    expect(library.localItems).toEqual([]);
    expect(library.localError).toBeNull();

    queryMock.mockResolvedValueOnce(page([makeWork('回来')], null));
    await library.resumePendingBrowse();
    expect(library.localItems.map((i) => i.title)).toEqual(['回来']);
  });

  it('投影从 pending 变 ready 时自动补一次查询，用户不用再点一遍', async () => {
    const library = newStore();
    h.statuses.value = {
      'lr:a': { rootId: 'lr:a', state: 'pending', works: 0, builtAt: 0, lastSkipped: null, lastError: null, durationMs: 0 },
    };

    await library.applyLocalLibraryState();
    expect(queryMock).not.toHaveBeenCalled();
    expect(library.localIndexState).toBe('pending');

    markReady();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalledTimes(1));
    expect(library.localItems.map((i) => i.title)).toEqual(['甲', '乙']);
  });

  it('未处于本地模式时投影就绪不抢跑查询', async () => {
    const library = newStore();
    await library.openSource('src-1');

    markReady();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(queryMock).not.toHaveBeenCalled();
  });

  it('本地查询不受源态影响：源请求在途时切本地，迟到源响应不覆盖本地结果', async () => {
    markReady();
    const library = newStore();
    let releaseBrowse: ((value: unknown) => void) | undefined;
    browseMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseBrowse = resolve;
        }),
    );

    const sourcePending = library.openSource('src-1');
    await library.applyLocalLibraryState();
    releaseBrowse?.({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
    await sourcePending;

    expect(library.localItems.map((i) => i.title)).toEqual(['甲', '乙']);
    expect(library.items).toEqual([]);
  });
});

describe('libraryStore HM-02B 索引入口与脏维度披露', () => {
  it('指定了根就只排队那个根，没指定则整库核对补建', async () => {
    const library = newStore();

    await library.rebuildLocalIndex();
    expect(h.ensureForKnownRoots).toHaveBeenCalledTimes(1);
    expect(h.requestRebuild).not.toHaveBeenCalled();

    await library.setLocalQuery({ rootId: 'lr:b' });
    await library.rebuildLocalIndex();
    expect(h.requestRebuild).toHaveBeenCalledWith('lr:b');
  });

  it('取消重建转交给投影服务（与扫描侧同一口径）', () => {
    const library = newStore();
    library.cancelLocalRebuild();
    expect(h.cancel).toHaveBeenCalledTimes(1);
  });

  it('地址里带着仍给不出真值的维度时，Store 把它们列出来而不是静默丢掉', async () => {
    markReady();
    const library = newStore();

    // 年代、「电影 / 剧集」与版本数都给得出真值，只有动漫/综艺/其他仍没有可信来源
    await library.applyLocalLibraryState({ mediaKind: 'anime', versionCount: 'multi' });

    expect(library.localIgnoredFilters).toEqual(['mediaKind']);
    // 查询照发（其它维度是真话），条件由服务层不参与：normalize 后仍在 query 里
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(queryMock.mock.calls[0]?.[0]).toMatchObject({ mediaKind: 'anime', yearRange: { from: null, to: null } });

    // 年代有真值后不该出现在披露里（同一条断言在 MD-01 与 MD-02 之间必须继续成立）
    await library.setLocalQuery({ versionCount: null, mediaKind: null, yearRange: { from: 1990, to: 2000 } });
    expect(library.localIgnoredFilters).toEqual([]);

    // PL-01 批次 C 起版本数由投影算出，按版本数筛与按版本数排都不再是「未生效」维度
    await library.setLocalQuery({ sort: { by: 'versionCount' }, mediaKind: 'anime' });
    expect(library.localIgnoredFilters).toEqual(['mediaKind']);
  });

  it('年代与电影/剧集类型已接入，不再算「未生效」', async () => {
    markReady();
    const library = newStore();

    await library.applyLocalLibraryState({ yearRange: { from: 1990, to: 2000 }, mediaKind: 'movie' });

    expect(library.localIgnoredFilters).toEqual([]);
    expect(library.localQuery.yearRange).toEqual({ from: 1990, to: 2000 });
  });

  it('元数据触顶的 metadataPartial 透到 store 上，换查询后回落', async () => {
    markReady();
    const library = newStore();
    queryMock.mockResolvedValueOnce({ ...page([makeWork('甲')]), metadataPartial: true });

    await library.setLocalQuery({ sort: { by: 'year' } });
    expect(library.localMetadataPartial).toBe(true);

    await library.setLocalQuery({ sort: { by: 'title' } });
    expect(library.localMetadataPartial).toBe(false);
  });

  it('干净查询没有需要披露的维度', async () => {
    markReady();
    const library = newStore();
    await library.applyLocalLibraryState({ sort: { by: 'fileCount' } });
    expect(library.localIgnoredFilters).toEqual([]);
  });

  it('按根筛选时只看那个根的投影状态，别的根不能替它说话', async () => {
    const library = newStore();
    markReady('lr:a');
    h.statuses.value = {
      ...h.statuses.value,
      'lr:b': { rootId: 'lr:b', state: 'none', works: 0, builtAt: 0, lastSkipped: null, lastError: null, durationMs: 0 },
    };

    await library.setLocalQuery({ rootId: 'lr:b' });
    expect(library.localIndexState).toBe('none');
    expect(library.localAvailable).toBe(false);

    await library.setLocalQuery({ rootId: 'lr:a' });
    expect(library.localIndexState).toBe('ready');
    expect(library.localAvailable).toBe(true);
  });

  it('有一个根就绪就认为可查，失败的那个根留在逐根明细里', () => {
    const library = newStore();
    h.statuses.value = {
      'lr:a': { rootId: 'lr:a', state: 'failed', works: 0, builtAt: 0, lastSkipped: null, lastError: '桥挂了', durationMs: 0 },
      'lr:b': { rootId: 'lr:b', state: 'ready', works: 2, builtAt: 1, lastSkipped: null, lastError: null, durationMs: 1 },
    };

    expect(library.localIndexState).toBe('ready');
    expect(library.localAvailable).toBe(true);
  });

  it('全库没有投影时是「未接入」，不是「本地没有内容」', async () => {
    const library = newStore();

    await library.applyLocalLibraryState({});

    expect(library.localIndexState).toBe('none');
    expect(library.localState).toBe('idle');
    expect(queryMock).not.toHaveBeenCalled();
  });
});
