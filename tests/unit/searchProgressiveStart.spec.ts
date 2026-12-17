import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEMO_SOURCE_ID, seedDemoData } from '@/data/demo/demoSeed';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { sourceRegistry } from '@/sources/registry';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { AppErrorShape, LocalSearchScan, MediaItem, SearchResult, Source } from '@/types';
import { resetAll, tick } from './helpers';

function setOnline(online: boolean): void {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => online,
  });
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

function makeItem(sourceId: string, title: string, isDemo = false): MediaItem {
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
    isDemo,
    cachedAt: now,
    updatedAt: now,
  } as MediaItem;
}

function makeSource(id: string, enabled = true): Source {
  return {
    id,
    key: id,
    name: id,
    type: 'site',
    enabled,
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

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    items: [],
    sourceIds: [],
    failed: [],
    candidates: 1,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
    ...overrides,
  };
}

function err(code: string): AppErrorShape {
  return { code, message: '搜索失败', detail: null, retryable: true, httpStatus: null } as AppErrorShape;
}

interface Call {
  keyword: string;
  onPartial?: (payload: {
    sourceId: string;
    items: MediaItem[];
    error: AppErrorShape | null;
    done: number;
    total: number;
  }) => void;
  onLocalResults?: (event: { items: MediaItem[]; truncated: boolean }) => void;
}

const createdStores: Array<ReturnType<typeof useLibraryStore>> = [];

function createStore(): ReturnType<typeof useLibraryStore> {
  const store = useLibraryStore();
  createdStores.push(store);
  return store;
}

function disposeStores(): void {
  for (const store of createdStores.splice(0)) store.$dispose();
}

describe('搜索首屏提前：本地扫描并行与缓存先行', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
    setOnline(true);
  });

  afterEach(() => {
    setOnline(true);
    disposeStores();
    vi.restoreAllMocks();
  });

  describe('libraryService', () => {
    beforeEach(async () => {
      await seedDemoData();
    });

    it('本地扫描尚未完成时远程源已经启动', async () => {
      const localGate = deferred<LocalSearchScan>();
      vi.spyOn(mediaRepo, 'searchByTitle').mockReturnValue(localGate.promise);
      const remoteGate = deferred<MediaItem[]>();
      let remoteStarts = 0;
      const searchSpy = vi.spyOn(sourceRegistry.get('demo'), 'search').mockImplementation(() => {
        remoteStarts += 1;
        return remoteGate.promise;
      });
      const local = makeItem(DEMO_SOURCE_ID, '并行本地命中');

      const pending = libraryService.search({ keyword: '并行验证', sourceIds: [DEMO_SOURCE_ID] });
      const startedBeforeLocal = await vi
        .waitFor(() => expect(remoteStarts).toBe(1), { timeout: 1000 })
        .then(() => true)
        .catch(() => false);

      localGate.resolve({ items: [local], visited: 1, truncated: false });
      remoteGate.resolve([]);
      const final = await pending;

      expect(startedBeforeLocal).toBe(true);
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(final.items.map((item) => item.id)).toContain(local.id);
    });

    it('本地缓存扫描完成后立即回调，隐藏演示内容口径与最终结果一致', async () => {
      await settingsService.update({ hideDemoContent: true });
      const visible = makeItem(DEMO_SOURCE_ID, '缓存命中');
      const demo = makeItem(DEMO_SOURCE_ID, '演示缓存命中', true);
      vi.spyOn(mediaRepo, 'searchByTitle').mockResolvedValue({
        items: [visible, demo],
        visited: 2,
        truncated: true,
      });
      const remoteGate = deferred<MediaItem[]>();
      vi.spyOn(sourceRegistry.get('demo'), 'search').mockReturnValue(remoteGate.promise);
      const localEvents: Array<{ items: MediaItem[]; truncated: boolean }> = [];

      const pending = libraryService.search({
        keyword: '缓存先行',
        sourceIds: [DEMO_SOURCE_ID],
        onLocalResults: (event) => localEvents.push(event),
      });
      const gotEarly = await vi
        .waitFor(() => expect(localEvents).toHaveLength(1), { timeout: 1000 })
        .then(() => true)
        .catch(() => false);
      const early = [...localEvents];

      remoteGate.resolve([]);
      const final = await pending;

      expect(gotEarly).toBe(true);
      expect(early[0]?.items.map((item) => item.id)).toEqual([visible.id]);
      expect(early[0]?.truncated).toBe(true);
      expect(final.localTruncated).toBe(true);
      expect(final.items.map((item) => item.id)).toEqual([visible.id]);
    });
  });

  describe('libraryStore', () => {
    beforeEach(() => {
      setActivePinia(createPinia());
      useSourceStore().sources = [makeSource('s1'), makeSource('s2', false)];
    });

    it('本地缓存结果先合并上屏，过滤不可用来源并和远程结果按 ID 去重', async () => {
      const store = createStore();
      const calls: Call[] = [];
      const gate = deferred<SearchResult>();
      vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
        calls.push(params as unknown as Call);
        return gate.promise;
      });

      const pending = store.search('庆余年');
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
      const localHit = makeItem('s1', '庆余年');
      const second = makeItem('s1', '庆余年 第二季');

      calls[0]!.onLocalResults?.({
        items: [localHit, makeItem('s2', '禁用源命中'), makeItem('s9', '已删除源命中')],
        truncated: true,
      });
      await tick();

      expect(store.searchState).toBe('loading');
      expect(store.searchResultsAll.map((item) => item.id)).toEqual([localHit.id]);
      expect(store.searchResults.map((item) => item.id)).toEqual([localHit.id]);
      expect(store.searchLocalTruncated).toBe(true);

      calls[0]!.onPartial?.({
        sourceId: 's1',
        items: [localHit, second],
        error: null,
        done: 1,
        total: 2,
      });
      await tick();
      expect(store.searchResultsAll.map((item) => item.id)).toEqual([localHit.id, second.id]);

      gate.resolve(
        result({
          items: [localHit, second, makeItem('s2', '禁用源命中'), makeItem('s9', '已删除源命中')],
        }),
      );
      await pending;

      expect(store.searchResultsAll.map((item) => item.id)).toEqual([localHit.id, second.id]);
      expect(store.searchState).toBe('success');
    });

    it('旧一轮的本地缓存回调不写进新关键词，也不改截断标记', async () => {
      const store = createStore();
      const calls: Call[] = [];
      const gateA = deferred<SearchResult>();
      const gateB = deferred<SearchResult>();
      vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
        calls.push(params as unknown as Call);
        return calls.length === 1 ? gateA.promise : gateB.promise;
      });

      const first = store.search('庆余年');
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
      const second = store.search('士兵突击');
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 3000 });

      calls[0]!.onLocalResults?.({
        items: [makeItem('s1', '庆余年')],
        truncated: true,
      });
      await tick();
      expect(store.searchResultsAll).toEqual([]);
      expect(store.searchLocalTruncated).toBe(false);

      calls[1]!.onLocalResults?.({
        items: [makeItem('s1', '士兵突击')],
        truncated: false,
      });
      await tick();
      expect(store.searchResultsAll.map((item) => item.id)).toEqual([makeItem('s1', '士兵突击').id]);

      gateA.resolve(result());
      gateB.resolve(result({ items: [makeItem('s1', '士兵突击')] }));
      await Promise.all([first, second]);
      expect(store.searchState).toBe('success');
    });
  });
});

describe('搜索首屏提前：源失败不覆盖已上屏缓存', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
    setActivePinia(createPinia());
    useSourceStore().sources = [makeSource('s1')];
  });

  afterEach(() => {
    disposeStores();
    vi.restoreAllMocks();
  });

  it('远程失败信息只记录失败来源，不把本地回调已上屏的条目清空', async () => {
    const store = createStore();
    const calls: Call[] = [];
    const gate = deferred<SearchResult>();
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      calls.push(params as unknown as Call);
      return gate.promise;
    });

    const pending = store.search('庆余年');
    await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 3000 });
    const localHit = makeItem('s1', '庆余年');
    calls[0]!.onLocalResults?.({ items: [localHit], truncated: false });
    calls[0]!.onPartial?.({
      sourceId: 's1',
      items: [],
      error: err('E_TIMEOUT'),
      done: 1,
      total: 1,
    });
    gate.resolve(result({ failed: [{ sourceId: 's1', error: err('E_TIMEOUT') }] }));
    await pending;

    expect(store.searchFailed).toHaveLength(1);
    expect(store.searchResultsAll.map((item) => item.id)).toEqual([localHit.id]);
    expect(store.searchState).toBe('success');
  });
});
