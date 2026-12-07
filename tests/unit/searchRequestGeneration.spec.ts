/**
 * HM-03A：搜索侧的「请求代次」收口（store 层）
 *
 * 中止信号只解决「别再发请求」，解决不了「已经发出去的回调认不出自己过期」——
 * 服务层可以在 abort 之后仍然把最后一批 onPartial 递上来，也可以让在途 promise
 * 正常 resolve。所以每次写入前都要拿代次 + 关键词再判一次（`isCurrentSearch`）。
 *
 * 这里钉死五条：
 * - 旧一轮的迟到响应/渐进回调，一个字都不能进新关键词的列表；
 * - 旧一轮收口时不能清掉新一轮的进度标记（`searchProgress`）；
 * - 旧一轮抛错不能把新一轮打成错误态；
 * - 扩展扇出（SO-ALIAS）跟着新一轮搜索/清空输入一起作废；
 * - 补搜（重试失败源 / 继续搜索剩余源）过期后既不写结果，也不落下别人的标记位。
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { AppErrorShape, MediaItem, SearchResult, Source } from '@/types';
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
    candidates: 0,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
    ...overrides,
  };
}

function err(code: string, message = '搜索失败'): AppErrorShape {
  return { code, message, detail: null, retryable: true, httpStatus: null } as AppErrorShape;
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

interface Call {
  keyword: string;
  signal?: AbortSignal;
  sourceIds?: string[];
  forceAll?: boolean;
  onPartial?: (payload: {
    sourceId: string;
    items: MediaItem[];
    error: AppErrorShape | null;
    done: number;
    total: number;
  }) => void;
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

describe('libraryStore 搜索代次收口（HM-03A）', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
    setActivePinia(createPinia());
    useSourceStore().sources = [makeSource('s1'), makeSource('s2')];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('旧一轮的渐进回调与迟到响应都不写进新关键词', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gate = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      return calls.length === 1 ? gate.promise : result({ items: [makeItem('s1', '士兵突击')] });
    });

    const first = store.search('庆余年');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    await store.search('士兵突击');

    // 在途那一轮「以为」自己还有效：递一批旧词的结果过来
    calls[0]!.onPartial!({
      sourceId: 's1',
      items: [makeItem('s1', '庆余年')],
      error: null,
      done: 1,
      total: 2,
    });
    gate.resolve(result({ items: [makeItem('s1', '庆余年')] }));
    await first;
    await new Promise((r) => setTimeout(r, 120));

    expect(store.searchKeyword).toBe('士兵突击');
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['士兵突击']);
    expect(store.searchState).toBe('success');
  });

  it('旧一轮收口时不清掉新一轮的进度，新一轮自己收口才归零', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gateA = deferred<SearchResult>();
    const gateB = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      return calls.length === 1 ? gateA.promise : gateB.promise;
    });

    const a = store.search('庆余年');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    const b = store.search('士兵突击');
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });
    calls[1]!.onPartial!({ sourceId: 's1', items: [], error: err('E_TIMEOUT'), done: 1, total: 5 });
    expect(store.searchProgress).toEqual({ done: 1, total: 5 });

    gateA.resolve(result({ items: [makeItem('s1', '庆余年')] }));
    await a;
    // 旧轮的 finally 不能替新轮收尾
    expect(store.searchProgress).toEqual({ done: 1, total: 5 });

    calls[1]!.onPartial!({ sourceId: 's2', items: [makeItem('s2', '士兵突击')], error: null, done: 2, total: 5 });
    gateB.resolve(result({ items: [makeItem('s2', '士兵突击')] }));
    await b;
    expect(store.searchProgress).toBeNull();
  });

  it('旧一轮抛错不会把新一轮打成错误态', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gateA = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      return calls.length === 1 ? gateA.promise : result({ items: [makeItem('s1', '士兵突击')] });
    });

    const a = store.search('庆余年');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    await store.search('士兵突击');

    gateA.reject(err('E_NETWORK', '全都挂了'));
    await a;
    await new Promise((r) => setTimeout(r, 60));

    expect(store.searchState).toBe('success');
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['士兵突击']);
  });

  it('新一轮搜索作废在途的扩展扇出：迟到结果不进列表也不改状态', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gate = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      if (params.keyword === '庆余年 第八季') return result();
      if (params.keyword === '士兵突击') return result({ items: [makeItem('s1', '士兵突击')] });
      return gate.promise; // 扩展词那一轮
    });

    await store.search('庆余年 第八季');
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });
    const expansionSignal = calls[1]!.signal!;

    await store.search('士兵突击');
    expect(expansionSignal.aborted).toBe(true);

    gate.resolve(result({ items: [makeItem('s2', '庆余年 第8季')] }));
    await new Promise((r) => setTimeout(r, 120));

    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['士兵突击']);
    expect(store.searchExpandedNote).toBeNull();
    expect(store.searchState).toBe('success');
  });

  it('清空输入同样作废扩展扇出，在途结果落地后不留残余标记', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gate = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      if (params.keyword === '庆余年 第八季') return result();
      return gate.promise;
    });

    await store.search('庆余年 第八季');
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });
    expect(store.searchState).toBe('empty');

    store.clearSearch();
    expect(calls[1]!.signal!.aborted).toBe(true);

    gate.resolve(result({ items: [makeItem('s1', '庆余年 第8季')] }));
    await new Promise((r) => setTimeout(r, 120));

    expect(store.searchResultsAll).toEqual([]);
    expect(store.searchExpandedNote).toBeNull();
    expect(store.searchState).toBe('idle');
  });

  it('重试失败源期间换词：过期结果不并进列表，也不清退避', async () => {
    const store = useLibraryStore();
    const calls: Call[] = [];
    const gate = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      if (params.keyword === '庆余年' && !params.forceAll) {
        // 三轮连击把 s1 打进会话退避，再让它挂在失败列表里
        for (let i = 0; i < 3; i += 1) {
          params.onPartial!({ sourceId: 's1', items: [], error: err('E_TIMEOUT'), done: 1, total: 2 });
        }
        return result({ failed: [{ sourceId: 's1', error: err('E_TIMEOUT') }] });
      }
      if (params.forceAll) return gate.promise;
      return result({ items: [makeItem('s2', '士兵突击')] });
    });

    await store.search('庆余年');
    expect(store.searchFailed.map((f) => f.sourceId)).toEqual(['s1']);

    const retry = store.retryFailedSources();
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });
    expect(calls[1]!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.keyword).toBe('庆余年');

    store.searchKeyword = '士兵突击';
    gate.resolve(result({ items: [makeItem('s1', '庆余年 第二季')] }));
    await retry;
    await new Promise((r) => setTimeout(r, 80));

    // 过期那一轮：结果、失败表都不动
    expect(store.searchResultsAll).toEqual([]);
    expect(store.searchFailed.map((f) => f.sourceId)).toEqual(['s1']);
    expect(store.searchRetrying).toBe(false);
    // 退避计数也没被过期重试清掉：下一轮搜索仍然跳过 s1
    await store.search('士兵突击');
    expect(calls[2]!.sourceIds).toEqual(['s2']);
  });

  it('后一次补搜在跑时，前一次收口不能把 searchRetrying 假清', async () => {
    const store = useLibraryStore();
    store.searchKeyword = '庆余年';
    store.searchState = 'success';
    store.searchResultsAll = [makeItem('s1', '庆余年')];
    store.searchFailed = [{ sourceId: 's2', error: err('E_TIMEOUT') }];
    const gates = [deferred<SearchResult>(), deferred<SearchResult>()];
    let round = 0;
    vi.spyOn(libraryService, 'search').mockImplementation(() => {
      const current = gates[round]!;
      round += 1;
      return current.promise;
    });

    const first = store.retryFailedSources();
    await vi.waitFor(() => expect(round).toBe(1), { timeout: 3000 });
    expect(store.searchRetrying).toBe(true);
    // 模拟「用户在上一轮还在途时又点了一次」：上一轮已被 abort，但 promise 仍会回来
    store.searchRetrying = false;
    const second = store.retryFailedSources();
    await vi.waitFor(() => expect(round).toBe(2), { timeout: 3000 });

    gates[0]!.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    await first;
    expect(store.searchRetrying).toBe(true);
    expect(store.searchResultsAll).toHaveLength(1);

    gates[1]!.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    await second;
    expect(store.searchRetrying).toBe(false);
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['庆余年', '庆余年 第二季']);
  });

  it('手动「继续搜索剩余源」的在途轮次被新搜索作废后不写结果', async () => {
    const store = useLibraryStore();
    store.searchKeyword = '庆余年';
    store.searchState = 'success';
    store.searchResultsAll = [makeItem('s1', '庆余年')];
    store.searchSkippedIds = ['s2'];
    const gate = deferred<SearchResult>();
    const calls: Call[] = [];
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      return calls.length === 1 ? gate.promise : result({ items: [makeItem('s2', '士兵突击')] });
    });

    const manual = store.continueSearchSkipped();
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    const signal = calls[0]!.signal!;

    await store.search('士兵突击');
    expect(signal.aborted).toBe(true);

    gate.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    await manual;
    await new Promise((r) => setTimeout(r, 80));

    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['士兵突击']);
    expect(store.searchSkippedIds).toEqual([]);
    expect(store.searchRetrying).toBe(false);
  });
});
