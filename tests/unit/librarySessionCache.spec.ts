/**
 * 媒体库会话缓存的账目（HM-03B 批次 B）
 *
 * 钉两件在真实上限值下就能说清的事：
 * 1. **在飞登记的摘除**——原来只在成功路径 `delete`，一次失败就把那个已拒绝的 promise
 *    永驻 Map，此后同键永远拿到它，换源候选对这部片重启前再也不会重试；
 * 2. **快照与收口**——验收要的是「条目有上限」这个可读判据，`sessionCacheStats()` 就是那把尺，
 *    `clearSessionCaches()` 是应用根部的收口入口（批次 C 接进 `storeDisposal`）。
 * 上限数值下的淘汰行为在 `librarySessionCacheCap.spec.ts`（替身常量）里钉，容器语义在
 * `lruMap.spec.ts` 里钉——三处各管一层，不重复铺数据。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { DEMO_ITEMS } from '@/data/demo/demoCatalog';
import { DEMO_SOURCE_ID, seedDemoData } from '@/data/demo/demoSeed';
import {
  clearSessionCaches,
  libraryService,
  resetAggregateState,
  sessionCacheStats,
} from '@/services/libraryService';
import { disposeAllStores } from '@/stores/storeDisposal';
import { sourceRegistry } from '@/sources/registry';
import type { MediaItem, PageResult } from '@/types';

import { resetAll } from './helpers';

const TARGET = { title: '士兵突击', year: 2006 as number | null };
const EMPTY_SEARCH = { items: [], failed: [], skipped: [] } as never;

/** 让「动态 import 之后才落账」的在飞登记先跑完：一个微任务不够，用宏任务等稳 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('换源候选的在飞登记（HM-03B 缺陷修复）', () => {
  beforeEach(async () => {
    await resetAll();
    resetAggregateState();
    await seedDemoData();
  });

  it('失败后同键能重新发起：登记表不再永驻那个已拒绝的 promise', async () => {
    const searchSpy = vi.spyOn(libraryService, 'search').mockRejectedValueOnce(new Error('第一轮就炸'));
    await expect(libraryService.listSourceCandidates(TARGET, { scope: 'network' })).rejects.toThrow('第一轮就炸');
    await flush();
    expect(sessionCacheStats().candidate.inflight).toBe(0);
    expect(sessionCacheStats().candidate.entries).toBe(0);

    searchSpy.mockResolvedValue(EMPTY_SEARCH);
    await expect(libraryService.listSourceCandidates(TARGET, { scope: 'network' })).resolves.toEqual([]);
    // 两次都真的发出了请求（而不是第二次拿到旧的拒绝）
    expect(searchSpy).toHaveBeenCalledTimes(2);
    searchSpy.mockRestore();
  });

  it('成功路径平账并写入候选缓存；cache scope 再来一次不再发扇出请求', async () => {
    const searchSpy = vi.spyOn(libraryService, 'search').mockResolvedValue(EMPTY_SEARCH);
    await libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    await flush();
    const stats = sessionCacheStats();
    expect(stats.candidate.inflight).toBe(0);
    expect(stats.candidate.entries).toBe(1);

    await libraryService.listSourceCandidates(TARGET, { scope: 'cache' });
    expect(searchSpy).toHaveBeenCalledTimes(1);
    searchSpy.mockRestore();
  });

  it('并发同键共享同一趟请求，收尾时只摘自己这一条', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const searchSpy = vi.spyOn(libraryService, 'search').mockImplementation(async () => {
      await gate;
      return EMPTY_SEARCH;
    });

    const first = libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    const second = libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    await flush();
    expect(sessionCacheStats().candidate.inflight).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    await flush();
    expect(sessionCacheStats().candidate.inflight).toBe(0);
    searchSpy.mockRestore();
  });
});

describe('会话缓存快照与收口（HM-03B）', () => {
  beforeEach(async () => {
    await resetAll();
    resetAggregateState();
    await seedDemoData();
    clearSessionCaches();
  });

  it('收口后三份缓存归零，且快照把上限一并给出（验收判据要能自证）', async () => {
    const searchSpy = vi.spyOn(libraryService, 'search').mockResolvedValue(EMPTY_SEARCH);
    await libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    expect(sessionCacheStats().candidate.entries).toBe(1);

    clearSessionCaches();
    const stats = sessionCacheStats();
    expect(stats.aggregate.entries).toBe(0);
    expect(stats.aggregate.bytes).toBe(0);
    expect(stats.candidate.entries).toBe(0);
    expect(stats.candidate.bytes).toBe(0);
    expect(stats.resolvedPlay.entries).toBe(0);
    expect(stats.resolvedPlay.bytes).toBe(0);
    // 上限是接线的一部分：读数里没有上限，「条目 ≤ 上限」这句验收就无处落地
    expect(stats.aggregate.entryCap).toBeGreaterThan(0);
    expect(stats.aggregate.byteCap).toBeGreaterThan(0);
    expect(stats.candidate.entryCap).toBeGreaterThan(0);
    expect(stats.resolvedPlay.entryCap).toBeGreaterThan(0);
    searchSpy.mockRestore();
  });

  it('应用根部收口顺带带走服务层缓存：$dispose 管不到模块作用域那三份', async () => {
    // 运行期入口是 `runExitDisposal()`（「应用正在退场」+ 根组件卸载两个触发点共用，见
    // `exitDisposal.spec.ts`）；这里直接调未加幂等门的 `disposeAllStores()`，断言它真的把
    // `clearSessionCaches()` 履行了：只写出口不接线，等于上限治理白做一半。
    const searchSpy = vi.spyOn(libraryService, 'search').mockResolvedValue(EMPTY_SEARCH);
    await libraryService.listSourceCandidates(TARGET, { scope: 'network' });
    expect(sessionCacheStats().candidate.entries).toBe(1);

    setActivePinia(createPinia());
    const report = disposeAllStores();
    expect(sessionCacheStats().candidate.entries).toBe(0);
    expect(sessionCacheStats().aggregate.entries).toBe(0);
    expect(sessionCacheStats().resolvedPlay.entries).toBe(0);
    // 10 个 store 的收口结论不受这一步影响：登记表仍是 store 全集，没混进服务层的名字
    //（F04 起含 `offlinePlan`，F01 起含 `updateRadar`）
    expect(report.disposed).toHaveLength(10);
    expect(report.failed).toEqual([]);
    expect(report.missing).toEqual([]);
    searchSpy.mockRestore();
  });

  it('在飞登记不受收口影响：清掉它只会让同一请求重复发出', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const searchSpy = vi.spyOn(libraryService, 'search').mockImplementation(async () => {
      await gate;
      return EMPTY_SEARCH;
    });
    const pending = libraryService.listSourceCandidates({ title: '收口时还在飞的片', year: null }, { scope: 'network' });
    await flush();
    clearSessionCaches();
    expect(sessionCacheStats().candidate.inflight).toBe(1);
    release();
    await pending;
    await flush();
    expect(sessionCacheStats().candidate.inflight).toBe(0);
    searchSpy.mockRestore();
  });

  it('聚合分页第 1 页总是从头凑：同一组合重复取第 1 页结果一致', async () => {
    const adapter = sourceRegistry.get(DEMO_SOURCE_ID);
    const RAW_PAGE = 3;
    const spy = vi.spyOn(adapter, 'browse').mockImplementation(
      async (params): Promise<PageResult<MediaItem>> => {
        const start = (params.page - 1) * RAW_PAGE;
        const slice = DEMO_ITEMS.slice(start, start + RAW_PAGE);
        const now = Date.now();
        return {
          items: slice.map((seed) => ({
            id: `${DEMO_SOURCE_ID}:${seed.itemId}`,
            sourceId: DEMO_SOURCE_ID,
            sourceItemId: seed.itemId,
            title: seed.title,
            originalTitle: null,
            type: seed.type,
            year: seed.year,
            area: seed.area,
            genres: [],
            tags: [],
            rating: null,
            posterUrl: null,
            backdropUrl: null,
            description: null,
            durationSec: null,
            episodeCount: null,
            titleLower: seed.title.toLowerCase(),
            isDemo: true,
            cachedAt: now,
            updatedAt: now,
          })),
          page: params.page,
          pageSize: RAW_PAGE,
          total: DEMO_ITEMS.length,
          hasMore: start + RAW_PAGE < DEMO_ITEMS.length,
        };
      },
    );

    const query = {
      sourceId: DEMO_SOURCE_ID,
      categoryId: null,
      filters: { type: 'movie' as const, yearFrom: null, yearTo: null, area: null },
      pageSize: 5,
    };
    const page1 = await libraryService.browse({ ...query, page: 1 });
    const again = await libraryService.browse({ ...query, page: 1 });
    expect(page1.items.length).toBeGreaterThan(0);
    expect(again.items.map((i) => i.id)).toEqual(page1.items.map((i) => i.id));
    // 每轮第 1 页都从头重建这一组，不会把上一轮的溢出缓冲接在新第 1 页前面
    expect(sessionCacheStats().aggregate.entries).toBe(1);
    spy.mockRestore();
  });
});
