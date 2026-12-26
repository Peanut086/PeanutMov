/**
 * SE-STOP / SE-SORT：搜索的中途停止与用户排序（store 层 + 展示层纯函数）
 *
 * 停止的口径：
 * - 已出的结果当终态收下，`searchState` 必须离开 loading（否则进度行永远挂着）；
 * - 剩余源 = 本轮候选 − 已结算，写进 `searchSkippedIds`，交给既有「继续搜索剩余源」；
 * - 代次不递增：递增会连补搜那一路一起作废，按钮点了没反应；
 * - 在途轮次收口时不得改写这个终态（`isCurrentSearch` 靠 aborted 判过期）。
 *
 * 排序的口径（`sortResultsForDisplay`）：
 * - `relevance` 返回原数组本身，默认态不产生新引用；
 * - F6 的非正片沉底压过一切排序模式；
 * - 缺失值沉底，平局回落到既有顺序（稳定）。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { libraryService } from '@/services/libraryService';
import { sortResultsForDisplay } from '@/services/searchAggregate';
import { settingsService } from '@/services/settingsService';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { MediaItem, SearchSortMode, SearchResult, Source } from '@/types';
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

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    items: [],
    sourceIds: [],
    failed: [],
    candidates: 3,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
    ...overrides,
  };
}

function makeSource(id: string): Source {
  return {
    id,
    key: id,
    name: id,
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: 'https://example.com/api.php',
    pathPrefix: null,
    auth: {},
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as Source;
}

/** 一直在途、只在被掐时以 AbortError 收口的假扇出 */
function neverSettles(params: { signal?: AbortSignal | null }): Promise<SearchResult> {
  return new Promise<SearchResult>((_resolve, reject) => {
    params.signal?.addEventListener('abort', () => {
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
}

describe('libraryStore 中途停止搜索（SE-STOP）', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
    setActivePinia(createPinia());
    useSourceStore().sources = [makeSource('s1'), makeSource('s2'), makeSource('s3')];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('扇出在途点停止：结果收下、进度收口，没结算的源进 skipped', async () => {
    const store = useLibraryStore();
    // 放在对象里而不是局部变量：闭包内的赋值不会被 TS 认作收窄解除，读 `.aborted` 直接报 never
    const captured: { signal: AbortSignal | null } = { signal: null };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const spy = vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      captured.signal = params.signal ?? null;
      params.onCandidates?.({ sourceIds: ['s1', 's2', 's3'] });
      params.onPartial?.({ sourceId: 's1', items: [makeItem('s1', '庆余年')], error: null, done: 1, total: 3 });
      await gate;
      return result({ items: [] });
    });

    const pending = store.search('庆余年');
    await vi.waitFor(() => expect(store.searchResultsAll).toHaveLength(1), { timeout: 2000 });
    expect(store.searchState).toBe('loading');

    store.stopSearch();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(store.searchState).toBe('success');
    expect(store.searchProgress).toBeNull();
    expect(store.searchCandidates).toBe(3);
    // s1 已结算，s2/s3 还在队列里没发出去
    expect(store.searchSkippedIds).toEqual(['s2', 's3']);
    expect(captured.signal?.aborted).toBe(true);

    // 在途那一轮收口：一个字都不该改写已经收下的终态
    release();
    await pending;
    await vi.waitFor(() => expect(store.searchState).toBe('success'), { timeout: 2000 });
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['庆余年']);
    expect(store.searchSkippedIds).toEqual(['s2', 's3']);
  });

  it('停止后「继续搜索剩余源」还能跑，并把缺口清零', async () => {
    const store = useLibraryStore();
    const calls: Array<Record<string, unknown>> = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(libraryService, 'search')
      .mockImplementationOnce(async (params) => {
        calls.push(params as unknown as Record<string, unknown>);
        params.onCandidates?.({ sourceIds: ['s1', 's2', 's3'] });
        params.onPartial?.({ sourceId: 's1', items: [makeItem('s1', '庆余年')], error: null, done: 1, total: 3 });
        await gate;
        return result({ items: [] });
      })
      .mockImplementationOnce(async (params) => {
        calls.push(params as unknown as Record<string, unknown>);
        return result({ items: [makeItem('s2', '庆余年 第二季')] });
      });

    const pending = store.search('庆余年');
    await vi.waitFor(() => expect(store.searchResultsAll).toHaveLength(1), { timeout: 2000 });
    store.stopSearch();
    release();
    await pending;

    await store.continueSearchSkipped();

    expect(calls).toHaveLength(2);
    // 继续那一趟只带停止时剩下的源，且跳过体检结论过滤
    expect(calls[1]!.sourceIds).toEqual(['s2', 's3']);
    expect(calls[1]!.forceAll).toBe(true);
    expect(store.searchSkippedIds).toEqual([]);
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['庆余年', '庆余年 第二季']);
  });

  it('自动补搜那一轮在跑时停止：标记随收口落下，不留在「正在自动补搜」', async () => {
    const store = useLibraryStore();
    vi.spyOn(libraryService, 'search')
      .mockResolvedValueOnce(result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] }))
      .mockImplementationOnce(async (params) => neverSettles(params));

    await store.search('庆余年');
    await vi.waitFor(() => expect(store.searchAutoSkipped).toBe(true), { timeout: 2000 });

    store.stopSearch();
    await vi.waitFor(() => expect(store.searchAutoSkipped).toBe(false), { timeout: 2000 });
    expect(store.searchRetrying).toBe(false);
    expect(store.searchState).toBe('success');
    expect(store.searchResultsAll).toHaveLength(1);
  });

  it('没有在飞的轮次时停止是 no-op：状态与结果都不动', async () => {
    const store = useLibraryStore();
    const spy = vi.spyOn(libraryService, 'search').mockResolvedValueOnce(
      result({ items: [makeItem('s1', '庆余年')] }),
    );
    await store.search('庆余年');
    expect(spy).toHaveBeenCalledTimes(1);
    const before = store.searchResultsAll.length;

    store.stopSearch();

    expect(store.searchState).toBe('success');
    expect(store.searchResultsAll).toHaveLength(before);
    expect(store.searchSkippedIds).toEqual([]);
  });

  it('0 结果时停止落空态而不是停在 loading', async () => {
    const store = useLibraryStore();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      params.onCandidates?.({ sourceIds: ['s1'] });
      return neverSettles(params);
    });

    const pending = store.search('庆余年');
    await vi.waitFor(() => expect(store.searchState).toBe('loading'), { timeout: 2000 });
    store.stopSearch();
    expect(store.searchState).toBe('empty');
    expect(store.searchSkippedIds).toEqual(['s1']);
    await expect(pending).resolves.toBeUndefined();
  });

  /**
   * 披露文案的归因开关（SE-STOP）。
   *
   * 只钉「标记跟着轮次走」：停止落下、补搜收回、新一轮搜索与清空收回。
   * 屏幕上的句子在 `tests/components/SearchSkippedDisclosureAuto.spec.ts` 里钉。
   */
  it('停止归因标记随轮次生命周期落下，不会挂在下一轮头上', async () => {
    const store = useLibraryStore();
    const spy = vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      params.onCandidates?.({ sourceIds: ['s1', 's2'] });
      return neverSettles(params);
    });

    const pending = store.search('庆余年');
    await vi.waitFor(() => expect(store.searchState).toBe('loading'), { timeout: 2000 });
    expect(store.searchStopped).toBe(false);

    store.stopSearch();
    expect(store.searchStopped).toBe(true);
    await expect(pending).resolves.toBeUndefined();
    // 在途轮次的 reject 收口不该把归因抹掉，否则披露卡会从「已停止」翻回「因超时」
    expect(store.searchStopped).toBe(true);
    expect(store.searchSkippedIds).toEqual(['s1', 's2']);

    // 没有在飞的轮次时停止是 no-op，也不该顺手改写归因
    store.stopSearch();
    expect(store.searchStopped).toBe(true);

    // 用户点了「继续搜索剩余」：之后的缺口就是超时口径
    spy.mockImplementationOnce(async () => result({ items: [] }));
    await store.continueSearchSkipped();
    expect(store.searchStopped).toBe(false);
  });

  it('新一轮搜索与清空输入都收回上一轮的停止归因', async () => {
    const store = useLibraryStore();
    vi.spyOn(libraryService, 'search').mockImplementationOnce(async (params) => {
      params.onCandidates?.({ sourceIds: ['s1', 's2'] });
      return neverSettles(params);
    });
    const first = store.search('庆余年');
    await vi.waitFor(() => expect(store.searchState).toBe('loading'), { timeout: 2000 });
    store.stopSearch();
    await expect(first).resolves.toBeUndefined();
    expect(store.searchStopped).toBe(true);

    vi.spyOn(libraryService, 'search').mockImplementationOnce(async () =>
      result({ items: [makeItem('s1', '庆余年 第二季')], skippedSourceIds: ['s9'] }),
    );
    await store.search('庆余年 第二季');
    // 缺口还在，但成因已经是这一轮的超时，不是上一轮的用户动作
    expect(store.searchSkippedIds).toEqual(['s9']);
    expect(store.searchStopped).toBe(false);

    store.clearSearch();
    expect(store.searchStopped).toBe(false);
  });
});

interface SortRow {
  key: string;
  title: string;
  year: number | null;
  rating: number | null;
  quality: number;
}

function row(key: string, overrides: Partial<SortRow> = {}): SortRow {
  return { key, title: `庆余年 ${key}`, year: null, rating: null, quality: 0, ...overrides };
}

const accessors = {
  titleOf: (r: SortRow) => r.title,
  yearOf: (r: SortRow) => r.year,
  ratingOf: (r: SortRow) => r.rating,
  qualityOf: (r: SortRow) => r.quality,
};

function orderOf(rows: SortRow[], mode: SearchSortMode): string[] {
  return sortResultsForDisplay(rows, mode, '庆余年', accessors).map((r) => r.key);
}

describe('sortResultsForDisplay 的展示层排序（SE-SORT）', () => {
  it('相关度模式返回原数组本身，默认态不多一次重渲染的引用变化', () => {
    const rows = [row('a'), row('b')];
    expect(sortResultsForDisplay(rows, 'relevance', '庆余年', accessors)).toBe(rows);
  });

  it('年份/评分/画质都按降序排，缺失值沉底', () => {
    const byYear = [row('old', { year: 2008 }), row('new', { year: 2024 }), row('none')];
    expect(orderOf(byYear, 'year')).toEqual(['new', 'old', 'none']);

    const byRating = [row('low', { rating: 6.4 }), row('high', { rating: 9.1 }), row('none')];
    expect(orderOf(byRating, 'rating')).toEqual(['high', 'low', 'none']);

    const byQuality = [row('sd', { quality: 2 }), row('hd', { quality: 4 }), row('unknown')];
    expect(orderOf(byQuality, 'quality')).toEqual(['hd', 'sd', 'unknown']);
  });

  it('非正片在任何排序模式下都沉底（F6 压过用户偏好）', () => {
    const rows = [
      // 年份/评分/画质三项全赢，只有形态是解说——排序模式都不许把它抬回第一屏
      row('bonus', { title: '一口气看完庆余年 解说', year: 2030, rating: 10, quality: 5 }),
      row('feature', { year: 2010, rating: 7, quality: 1 }),
    ];
    for (const mode of ['year', 'rating', 'quality'] as SearchSortMode[]) {
      expect(orderOf(rows, mode)).toEqual(['feature', 'bonus']);
    }
  });

  it('排序值相同时回落到既有相关度顺序（稳定，可复现）', () => {
    const rows = [row('a', { year: 2020 }), row('b', { year: 2020 }), row('c', { year: 2020 })];
    expect(orderOf(rows, 'year')).toEqual(['a', 'b', 'c']);
  });

  it('少于两行不重排，也不产生新数组', () => {
    const rows = [row('a')];
    expect(sortResultsForDisplay(rows, 'rating', '庆余年', accessors)).toBe(rows);
    expect(sortResultsForDisplay([], 'year', '庆余年', accessors)).toEqual([]);
  });

  it('用户主动搜「解说」时不再把这些内容压底（沿用 F6 的关键词自卫）', () => {
    const rows = [row('bonus', { title: '庆余年 解说', year: 2030 }), row('feature', { year: 2010 })];
    expect(sortResultsForDisplay(rows, 'year', '庆余年 解说', accessors).map((r) => r.key)).toEqual([
      'bonus',
      'feature',
    ]);
  });
});
