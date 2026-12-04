/**
 * B1：被全局截止的源自动追加一轮（store 层）
 *
 * 口径（与计划 §B1 一致）：
 * - 一轮搜索收口后 `skippedSourceIds` 非空 → 系统自动补一轮，只带这批没启动的源；
 * - 只补一轮：第二轮之后仍有缺口就交回手动入口，不无限追加；
 * - 自动轮失败是静默的（没人点过按钮，不该弹「继续搜索未成功」）；
 * - 新搜索 / 清空输入必须掐掉在跑的自动轮，过期结果不能进当前关键词；
 * - SO-ALIAS 的扩展扇出排在自动补搜之后，两路不同时打爬虫池。
 */
import { createPinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import { appEvents } from '@/services/events';
import { AppError } from '@/shared/errors';
import type { MediaItem, SearchResult, Source } from '@/types';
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

/** 手动可控的「补搜那一轮」：测试据此在轮次还在途时断言中间态 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('libraryStore 被截止源自动补搜（B1）', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
    setActivePinia(createPinia());
    useSourceStore().sources = [makeSource('s1'), makeSource('s2'), makeSource('s3')];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('一轮留下 skipped：自动追加一轮，只带没启动的源且 forceAll', async () => {
    const store = useLibraryStore();
    const calls: Array<Record<string, unknown>> = [];
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Record<string, unknown>);
      return calls.length === 1
        ? result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2', 's3'] })
        : result({ items: [makeItem('s2', '庆余年 第二季')] });
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });

    const auto = calls[1]!;
    expect(auto.sourceIds).toEqual(['s2', 's3']);
    expect(auto.forceAll).toBe(true);
    expect(auto.keyword).toBe('庆余年');
    expect(auto.onPartial).toBeUndefined();
    expect(auto.signal).toBeInstanceOf(AbortSignal);
  });

  it('补搜结果并入当前列表，缺口清零后不再报 skipped', async () => {
    const store = useLibraryStore();
    vi.spyOn(libraryService, 'search')
      .mockResolvedValueOnce(result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] }))
      .mockResolvedValueOnce(result({ items: [makeItem('s2', '庆余年 第二季')] }));

    await store.search('庆余年');
    await vi.waitFor(() => expect(store.searchSkippedIds).toEqual([]), { timeout: 3000 });

    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['庆余年', '庆余年 第二季']);
    expect(store.searchAutoSkipped).toBe(false);
  });

  it('只自动追加一轮：第二轮仍有缺口时不再自动跑第三轮，手动入口照旧', async () => {
    const store = useLibraryStore();
    let calls = 0;
    vi.spyOn(libraryService, 'search').mockImplementation(async () => {
      calls += 1;
      return result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: [`s${calls + 1}`] });
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 2000 });
    // 给「错误的递归触发」留出时间：再等一会仍然只有两轮
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(2);
    // 第二轮的缺口留在 skipped 里，用户还能手动继续
    expect(store.searchSkippedIds).toEqual(['s3']);
  });

  it('补搜期间打标记并占用重试闸门，结束后一起清掉', async () => {
    const store = useLibraryStore();
    const gate = deferred<SearchResult>();
    const spy = vi.spyOn(libraryService, 'search')
      .mockResolvedValueOnce(result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] }))
      .mockImplementationOnce(() => gate.promise);

    await store.search('庆余年');
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(store.searchAutoSkipped).toBe(true);
    expect(store.searchRetrying).toBe(true);

    gate.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    await vi.waitFor(() => expect(store.searchAutoSkipped).toBe(false), { timeout: 3000 });
    expect(store.searchRetrying).toBe(false);
  });

  it('补搜抛错时静默：不弹 toast，缺口与手动入口都留着', async () => {
    const store = useLibraryStore();
    const toasts: string[] = [];
    const off = appEvents.on('toast', (payload) => {
      toasts.push((payload as { text: string }).text);
    });
    vi.spyOn(libraryService, 'search')
      .mockResolvedValueOnce(result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] }))
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'E_NETWORK' }));

    await store.search('庆余年');
    await vi.waitFor(() => expect(store.searchAutoSkipped).toBe(false), { timeout: 3000 });
    off();

    expect(toasts).toEqual([]);
    expect(store.searchSkippedIds).toEqual(['s2']);
    expect(store.searchState).toBe('success');
  });

  it('用户手动点「继续搜索剩余源」时仍然 toast（静默只属于自动那一轮）', async () => {
    const store = useLibraryStore();
    const toasts: string[] = [];
    const off = appEvents.on('toast', (payload) => {
      toasts.push((payload as { text: string }).text);
    });
    store.searchKeyword = '庆余年';
    store.searchState = 'success';
    store.searchSkippedIds = ['s2'];
    vi.spyOn(libraryService, 'search').mockRejectedValueOnce(new Error('boom'));

    await store.continueSearchSkipped();
    off();

    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('继续搜索未成功');
  });

  it('新一轮搜索中止上一轮在跑的补搜，其结果不进新关键词的列表', async () => {
    const store = useLibraryStore();
    const gate = deferred<SearchResult>();
    let round = 0;
    let autoSignal: AbortSignal | undefined;
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      round += 1;
      if (round === 1) return result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] });
      if (round === 2) {
        autoSignal = params.signal ?? undefined;
        return gate.promise;
      }
      return result({ items: [makeItem('s3', '士兵突击')] });
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(round).toBe(2), { timeout: 3000 });

    await store.search('士兵突击');
    expect(autoSignal?.aborted).toBe(true);

    gate.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    // 迟到的旧结果不能污染新关键词：既不并进列表，也不改状态
    await new Promise((r) => setTimeout(r, 150));
    expect(store.searchKeyword).toBe('士兵突击');
    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['士兵突击']);
  });

  it('清空输入同样掐掉在跑的补搜', async () => {
    const store = useLibraryStore();
    const gate = deferred<SearchResult>();
    let round = 0;
    let autoSignal: AbortSignal | undefined;
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      round += 1;
      if (round === 1) return result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] });
      autoSignal = params.signal ?? undefined;
      return gate.promise;
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(round).toBe(2), { timeout: 3000 });

    store.clearSearch();
    expect(autoSignal?.aborted).toBe(true);
    expect(store.searchAutoSkipped).toBe(true); // 中止要等在途 promise 收口才落标记，不能提前假清

    gate.resolve(result());
    await vi.waitFor(() => expect(store.searchAutoSkipped).toBe(false), { timeout: 3000 });
  });

  it('没有截止缺口时不多打一次请求', async () => {
    const store = useLibraryStore();
    const spy = vi.spyOn(libraryService, 'search').mockResolvedValue(result({ items: [makeItem('s1', '庆余年')] }));

    await store.search('庆余年');
    await new Promise((r) => setTimeout(r, 80));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(store.searchAutoSkipped).toBe(false);
  });

  it('全源失败走抛错那一支：不自动补搜（错误态留给诊断卡），缺口仍可从 meta 拿回', async () => {
    const store = useLibraryStore();
    const spy = vi.spyOn(libraryService, 'search').mockRejectedValue(
      new AppError('E_NETWORK', '全部源搜索失败', {
        meta: { skippedSourceIds: ['s2', 's3'], candidates: 3, filteredOut: 0, localTruncated: false },
      }),
    );

    await store.search('庆余年');
    await new Promise((r) => setTimeout(r, 120));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(store.searchState).toBe('error');
    expect(store.searchSkippedIds).toEqual(['s2', 's3']);
    expect(store.searchAutoSkipped).toBe(false);
  });

  it('空结果时扩展扇出排在自动补搜之后：补搜救回结果就不再扩展', async () => {
    const store = useLibraryStore();
    const keywords: string[] = [];
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      keywords.push(params.keyword);
      return keywords.length === 1
        ? result({ skippedSourceIds: ['s2'] })
        : result({ items: [makeItem('s2', '庆余年 第二季')] });
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(store.searchState).toBe('success'), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 150));

    expect(keywords).toEqual(['庆余年', '庆余年']);
    expect(store.searchExpandedNote).toBeNull();
  });

  it('补搜空手而归时扩展才起跑：两路不会同时占爬虫池', async () => {
    const store = useLibraryStore();
    const gate = deferred<SearchResult>();
    const keywords: string[] = [];
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      keywords.push(params.keyword);
      if (params.keyword === '庆余年 第八季') {
        return keywords.length === 1 ? result({ skippedSourceIds: ['s2'] }) : gate.promise;
      }
      if (params.keyword === '庆余年第8季') {
        return result({ items: [makeItem('s2', '庆余年 第8季')] });
      }
      return result();
    });

    await store.search('庆余年 第八季');
    await vi.waitFor(() => expect(keywords.length).toBe(2), { timeout: 3000 });
    // 补搜还挂在天上，扩展扇出必须没起跑（否则 8 线程池被两路同时占满）
    await new Promise((r) => setTimeout(r, 200));
    expect(keywords).toEqual(['庆余年 第八季', '庆余年 第八季']);

    gate.resolve(result());
    await vi.waitFor(() => expect(store.searchExpandedNote).toBe('庆余年第8季'), { timeout: 3000 });
    expect(keywords.indexOf('庆余年第8季')).toBe(2);
  });

  it('补搜在途时关键词被改写（不经 search 的中止路径）：过期结果仍不进当前列表', async () => {
    const store = useLibraryStore();
    const gate = deferred<SearchResult>();
    let round = 0;
    vi.spyOn(libraryService, 'search').mockImplementation(async () => {
      round += 1;
      if (round === 1) return result({ items: [makeItem('s1', '庆余年')], skippedSourceIds: ['s2'] });
      return gate.promise;
    });

    await store.search('庆余年');
    await vi.waitFor(() => expect(round).toBe(2), { timeout: 3000 });

    // 关键词来源不止 search()（deep link、外部写入 store），信号没断也要按关键词作废
    store.searchKeyword = '别的词';
    gate.resolve(result({ items: [makeItem('s2', '庆余年 第二季')] }));
    await new Promise((r) => setTimeout(r, 150));

    expect(store.searchResultsAll.map((item) => item.title)).toEqual(['庆余年']);
    expect(store.searchSkippedIds).toEqual(['s2']);
  });

  it('视图接线（源码级守卫）：三处披露卡都把 store 的自动轮标记传给组件', () => {
    const view = readFileSync(join(process.cwd(), 'src/views/SearchView.vue'), 'utf8');
    const skippedSites = view.split(':skipped-count="library.searchSkippedIds.length"').length - 1;
    expect(skippedSites).toBe(3);
    expect(view.split(':auto-running="library.searchAutoSkipped"').length - 1).toBe(3);
  });
});
