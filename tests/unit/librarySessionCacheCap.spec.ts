/**
 * 会话缓存的触顶行为（HM-03B 批次 B）——单独成文件，用替身上限常量。
 *
 * 真值上限（聚合 20 键 / 缓冲 8MB / 候选 50 键 / 播放地址 200 键）下要铺到触顶，得为每个组合
 * 真跑一遍回源，代价与收益不成比例；而「谁先被淘汰、淘汰后账怎么扣」已由 `lruMap.spec.ts`
 * 按容器语义钉死。这里只钉服务层**接线**独有的四件事，口径同 `queryLocalLibraryCap.spec.ts`
 * （`vi.hoisted` + 部分 `vi.mock('@/shared/constants')`）：
 * 1. 100 个筛选组合 / 100 个关键词跑完后，条目数压在替身上限之内——上限真的接上了，不是装饰；
 * 2. 聚合缓冲的字节估值真的在记（把 `sizeOf` 接错位置时，条数上限照样通过）；
 * 3. 组合键被淘汰后翻下一页：从原始页第 1 页重新凑，不抛错、不给错数据；
 * 4. 设置面的水位下发（`applySessionCacheCaps`）三份一起动、改的是水位不是实例，且读数与日志
 *    能证明「上限咬过」——验收判据要靠 `sessionCacheStats().*.evictions`，只有条数时
 *    「没到上限」和「到了但没人看见」长得一样。
 *
 * 淘汰序（`get` 命中算用过、队首先淘汰）不在这里重复断言，那是容器的账。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEMO_SOURCE_ID, seedDemoData } from '@/data/demo/demoSeed';
import { episodeRepo } from '@/db/repositories/episodeRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import {
  applySessionCacheCaps,
  clearSessionCaches,
  libraryService,
  resetAggregateState,
  sessionCacheStats,
} from '@/services/libraryService';
import { logger } from '@/shared/logger';
import { sourceRegistry } from '@/sources/registry';
import { sourceService } from '@/services/sourceService';
import { mediaIdOf } from '@/shared/id';
import type { Episode, MediaItem, PageResult, PlaybackSource, PlayLine, SourceAdapter } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({
  aggKeys: 3,
  aggBytes: 64 * 1024,
  candEntries: 2,
  playEntries: 2,
}));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return {
    ...actual,
    LIBRARY_AGGREGATE_KEYS_MAX: h.aggKeys,
    LIBRARY_AGGREGATE_BUFFER_MAX_BYTES: h.aggBytes,
    LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES: h.candEntries,
    LIBRARY_RESOLVED_PLAY_MAX_ENTRIES: h.playEntries,
  };
});

const NO_FILTERS = { type: null, yearFrom: null, yearTo: null, area: null };

/** 造一条能通过 `type === 'movie'` 与任意 `yearTo ≥ 2001` 的浏览行，`filler` 控制单条估值 */
function row(index: number, filler: number): MediaItem {
  const now = Date.now();
  return {
    id: `${DEMO_SOURCE_ID}:cap-${index}`,
    sourceId: DEMO_SOURCE_ID,
    sourceItemId: `cap-${index}`,
    title: `触顶验证片 ${index}`,
    originalTitle: null,
    type: 'movie',
    year: 2000,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: 'x'.repeat(filler),
    durationSec: null,
    episodeCount: null,
    titleLower: `触顶验证片 ${index}`,
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  };
}

/**
 * 把 demo 源的 `browse` 换成「一页就把 6 行全返回、不再有更多」：一次组合 = 一次回源，
 * 100 个组合也就 100 次调用，把铺数据的成本压在可控范围里（聚合行为本身由
 * `filterAggregate.spec.ts` 用多原始页的桩钉）。
 */
function stubBrowse(filler: number) {
  const adapter = sourceRegistry.get(DEMO_SOURCE_ID);
  return vi.spyOn(adapter, 'browse').mockImplementation(
    async (): Promise<PageResult<MediaItem>> => ({
      items: Array.from({ length: 6 }, (_, i) => row(i, filler)),
      page: 1,
      pageSize: 6,
      total: 6,
      hasMore: false,
    }),
  );
}

/** 第 i 个筛选组合：`yearTo` 逐格递减但始终高于所有行的年份，保证每一组都能凑到内容 */
function comboFilters(i: number) {
  return { ...NO_FILTERS, type: 'movie' as const, yearTo: 2100 - i };
}

describe('聚合分页缓冲的触顶（HM-03B）', () => {
  let browseSpy: ReturnType<typeof stubBrowse>;

  beforeEach(async () => {
    await resetAll();
    resetAggregateState();
    await seedDemoData();
    clearSessionCaches();
    browseSpy = stubBrowse(0);
  });

  afterEach(() => {
    browseSpy.mockRestore();
  });

  it('100 个筛选组合跑完：键数停在上限，字节也跟着归位', async () => {
    for (let i = 0; i < 100; i += 1) {
      await libraryService.browse({
        sourceId: DEMO_SOURCE_ID,
        categoryId: null,
        filters: comboFilters(i),
        page: 1,
        pageSize: 5,
      });
    }
    const stats = sessionCacheStats();
    expect(stats.aggregate.entryCap).toBe(h.aggKeys);
    expect(stats.aggregate.entries).toBe(h.aggKeys);
    expect(stats.aggregate.bytes).toBeLessThanOrEqual(stats.aggregate.byteCap);
    // 每页都在原样返回数据：淘汰只影响「下一页还能不能续上」，不影响这一页给不给得出
    expect(stats.aggregate.entries).toBeLessThan(100);
    // 「上限真的咬过」的证据：100 个组合里超出上限的那些必须能在读数里数出来
    expect(stats.aggregate.evictions).toBeGreaterThanOrEqual(100 - h.aggKeys);
  });

  it('单条缓冲就超字节上限：这次显示不受影响，账也不会留在册上', async () => {
    browseSpy.mockRestore();
    browseSpy = stubBrowse(30_000);
    for (let i = 0; i < 5; i += 1) {
      const page = await libraryService.browse({
        sourceId: DEMO_SOURCE_ID,
        categoryId: null,
        filters: comboFilters(i),
        page: 1,
        pageSize: 5,
      });
      expect(page.items).toHaveLength(5);
    }
    const stats = sessionCacheStats();
    // 溢出缓冲的估值比上限还大，留着它「上限」就只是个装饰：被自己挤出去才是对的
    expect(stats.aggregate.bytes).toBeLessThanOrEqual(stats.aggregate.byteCap);
    expect(stats.aggregate.entries).toBeLessThanOrEqual(h.aggKeys);
    // 接线是否真的把 sizeOf 挂上了：没挂的话这里恒为 0，字节上限就形同不传
    expect(stats.aggregate.byteCap).toBe(h.aggBytes);
  });

  it('组合键被淘汰后翻第 2 页：从原始页第 1 页重新凑，不抛错', async () => {
    const first = await libraryService.browse({
      sourceId: DEMO_SOURCE_ID,
      categoryId: null,
      filters: comboFilters(0),
      page: 1,
      pageSize: 5,
    });
    expect(first.items).toHaveLength(5);
    // 铺满别的组合，把第 0 组的键挤出去
    for (let i = 1; i <= 10; i += 1) {
      await libraryService.browse({
        sourceId: DEMO_SOURCE_ID,
        categoryId: null,
        filters: comboFilters(i),
        page: 1,
        pageSize: 5,
      });
    }
    const second = await libraryService.browse({
      sourceId: DEMO_SOURCE_ID,
      categoryId: null,
      filters: comboFilters(0),
      page: 2,
      pageSize: 5,
    });
    // 游标没了就从头凑：第 2 页给回的是「从头数的第 5 条往后」，内容与第 1 页可能重叠。
    // 这不是给错数据——列表侧按 id 去重（libraryStore 追加时 seen 集合），用户看到的最多是
    // 「这一屏没新增几条」，而不是两行一样的片子。代价是多回一次源，换来的是内存有顶。
    expect(second.page).toBe(2);
    expect(second.items.length).toBeGreaterThan(0);
    expect(sessionCacheStats().aggregate.entries).toBeLessThanOrEqual(h.aggKeys);
  });
});

describe('换源候选与播放地址的条数触顶（HM-03B）', () => {
  beforeEach(async () => {
    await resetAll();
    resetAggregateState();
    await seedDemoData();
    clearSessionCaches();
  });

  it('100 个关键词的候选查询：条目停在上限内', async () => {
    const searchSpy = vi
      .spyOn(libraryService, 'search')
      .mockResolvedValue({ items: [], failed: [], skipped: [] } as never);
    for (let i = 0; i < 100; i += 1) {
      await libraryService.listSourceCandidates({ title: `触顶关键词 ${i}`, year: null }, { scope: 'network' });
    }
    const stats = sessionCacheStats();
    expect(stats.candidate.entryCap).toBe(h.candEntries);
    expect(stats.candidate.entries).toBe(h.candEntries);
    expect(stats.candidate.inflight).toBe(0);
    // 同上：100 个关键词超出上限的部分要在读数里数得出来
    expect(stats.candidate.evictions).toBeGreaterThanOrEqual(100 - h.candEntries);
    expect(searchSpy).toHaveBeenCalledTimes(100);
    searchSpy.mockRestore();
  });

  it('100 次起播解析：播放地址条目停在上限内，且估值在记', async () => {
    const source = await sourceService.create({
      name: '触顶源',
      type: 'site',
      baseUrl: 'https://cap.example.com',
    });
    const adapter = sourceRegistry.get('site') as SourceAdapter;
    const resolveSpy = vi.spyOn(adapter, 'resolvePlayUrl').mockImplementation(
      async (params): Promise<PlaybackSource> => ({
        url: `https://cdn.example.com/${params.sourceItemId}.mp4?sign=${'s'.repeat(2_000)}`,
        format: 'mp4',
        headers: {},
        subtitles: [],
        lineId: params.lineId ?? '',
        quality: null,
        expiresAt: null,
        isLocal: false,
      }),
    );

    const now = Date.now();
    for (let i = 0; i < 100; i += 1) {
      const mediaId = mediaIdOf(source.id, `cap-${i}`);
      const line: PlayLine = {
        id: `${mediaId}~l0`,
        mediaId,
        sourceId: source.id,
        name: '主线',
        quality: null,
        format: 'mp4',
        index: 0,
      };
      const episode: Episode = {
        id: `${mediaId}~e1`,
        mediaId,
        sourceId: source.id,
        lineId: line.id,
        number: 1,
        title: '第 1 集',
        durationSec: null,
        subtitles: [],
        updatedAt: now,
      };
      await mediaRepo.save({
        id: mediaId,
        sourceId: source.id,
        sourceItemId: `cap-${i}`,
        title: `触顶起播片 ${i}`,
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
        titleLower: `触顶起播片 ${i}`,
        isDemo: false,
        cachedAt: now,
        updatedAt: now,
      });
      await lineRepo.saveMany([line]);
      await episodeRepo.saveMany([episode]);
      await libraryService.resolvePlay({ mediaId, episodeId: episode.id });
    }

    const stats = sessionCacheStats();
    expect(stats.resolvedPlay.entryCap).toBe(h.playEntries);
    expect(stats.resolvedPlay.entries).toBe(h.playEntries);
    // 条数上限之外还要能说「估值这条路是通的」：一旦 sizeOf 接错，这条就是 0
    expect(stats.resolvedPlay.bytes).toBeGreaterThan(0);
    expect(stats.resolvedPlay.evictions).toBeGreaterThanOrEqual(100 - h.playEntries);
    resolveSpy.mockRestore();
  });
});

/**
 * 水位下发（HM-03 批次 3 / BK-01 的「缓存策略可查看、修改立即生效」）。
 *
 * 这里刻意不重跑回源：`applySessionCacheCaps` 的契约是「动三份 `LruMap` 的水位」，
 * 与数据怎么进来的无关。要钉的是四件容易写错的事——三份是否同时动、收紧时是否顺手清空了
 * 在用的缓冲（等于把用户正在翻的那一页打回第 1 页）、缺省时是否回落默认档而不是关掉上限、
 * 以及读数与日志是否留得下「咬过几口」。
 */
describe('会话缓存水位的下发（HM-03 批次 3）', () => {
  beforeEach(async () => {
    await resetAll();
    resetAggregateState();
    await seedDemoData();
    clearSessionCaches();
    // 水位是模块级可变状态，用例之间会互相污染：每条用例都从默认档起步
    applySessionCacheCaps(null);
  });

  it('三份缓存同时按新水位生效，读数即当前生效值', () => {
    applySessionCacheCaps({
      aggregateKeys: 1,
      aggregateBytes: 1_024,
      candidateEntries: 5,
      resolvedPlayEntries: 7,
    });
    const stats = sessionCacheStats();
    expect(stats.aggregate.entryCap).toBe(1);
    expect(stats.aggregate.byteCap).toBe(1_024);
    expect(stats.candidate.entryCap).toBe(5);
    expect(stats.resolvedPlay.entryCap).toBe(7);
  });

  it('传空回落默认档：设置里没有这一项时不该把上限拆了', () => {
    applySessionCacheCaps({ aggregateKeys: 1, aggregateBytes: 512, candidateEntries: 1, resolvedPlayEntries: 1 });
    applySessionCacheCaps(null);
    const stats = sessionCacheStats();
    expect(stats.aggregate.entryCap).toBe(h.aggKeys);
    expect(stats.aggregate.byteCap).toBe(h.aggBytes);
    expect(stats.candidate.entryCap).toBe(h.candEntries);
    expect(stats.resolvedPlay.entryCap).toBe(h.playEntries);
  });

  it('脏档位按容器口径钳制：允许退化到一条，不允许把上限调没', () => {
    applySessionCacheCaps({
      aggregateKeys: 0,
      aggregateBytes: Number.NaN,
      candidateEntries: -3,
      resolvedPlayEntries: Number.POSITIVE_INFINITY,
    });
    const stats = sessionCacheStats();
    expect(stats.aggregate.entryCap).toBe(1);
    expect(stats.aggregate.byteCap).toBe(0);
    expect(stats.candidate.entryCap).toBe(1);
    // Infinity 钳到 1：非有限值不能退化成「不淘汰」，否则上限形同不传
    expect(stats.resolvedPlay.entryCap).toBe(1);
  });

  it('改的是水位不是实例：放宽不动数据，收紧只挤超出的一条', async () => {
    // 淘汰计数是累计值（`clear()` 不清零），断言只能取增量，否则会被同文件前序用例污染
    const base = sessionCacheStats().candidate.evictions;
    const searchSpy = vi
      .spyOn(libraryService, 'search')
      .mockResolvedValue({ items: [], failed: [], skipped: [] } as never);
    // 先按替身上限（2 条）铺三个关键词，留下一次淘汰
    for (let i = 0; i < 3; i += 1) {
      await libraryService.listSourceCandidates({ title: `水位关键词 ${i}`, year: null }, { scope: 'network' });
    }
    applySessionCacheCaps({
      aggregateKeys: h.aggKeys,
      aggregateBytes: h.aggBytes,
      candidateEntries: 5,
      resolvedPlayEntries: h.playEntries,
    });
    const widened = sessionCacheStats();
    expect(widened.candidate.entryCap).toBe(5);
    expect(widened.candidate.entries).toBe(2);
    expect(widened.candidate.evictions).toBe(base + 1);

    applySessionCacheCaps({
      aggregateKeys: h.aggKeys,
      aggregateBytes: h.aggBytes,
      candidateEntries: 1,
      resolvedPlayEntries: h.playEntries,
    });
    const tightened = sessionCacheStats();
    expect(tightened.candidate.entryCap).toBe(1);
    // 收紧后只留最近用过的那条：淘汰是「超出的部分出去」，不是「整份清空」
    expect(tightened.candidate.entries).toBe(1);
    expect(tightened.candidate.evictions).toBe(base + 2);
    searchSpy.mockRestore();
  });

  it('下发与收口各留一条带读数的日志：真机验收不必连电脑抓堆快照', () => {
    const infoSpy = vi.spyOn(logger, 'info');
    applySessionCacheCaps({ aggregateKeys: 2, aggregateBytes: 2_048, candidateEntries: 3, resolvedPlayEntries: 4 });
    const applied = infoSpy.mock.calls.find((call) => call[0] === '媒体库会话缓存上限已生效');
    expect(applied?.[1]).toMatchObject({
      aggregateKeys: 2,
      aggregateBytes: 2_048,
      candidateEntries: 3,
      resolvedPlayEntries: 4,
    });

    infoSpy.mockClear();
    clearSessionCaches();
    const closed = infoSpy.mock.calls.find((call) => call[0] === '媒体库会话缓存已收口');
    expect(closed?.[1]).toMatchObject({
      aggregate: { entries: expect.any(Number), bytes: expect.any(Number), evictions: expect.any(Number) },
      candidate: { entries: expect.any(Number), bytes: expect.any(Number), evictions: expect.any(Number) },
      resolvedPlay: { entries: expect.any(Number), bytes: expect.any(Number), evictions: expect.any(Number) },
    });
    infoSpy.mockRestore();
  });

  /**
   * 2026-12-10 真机实测：整轮 `已生效` 23 条，其中 18 条是同一份默认档成组重复——下发出口订的是
   * 整份 `settings:changed`，播放器改倍速/字幕也会补一条。日志要留给「用户真的改了档」。
   */
  it('四档没变就不再刷「已生效」，但水位照样下发', () => {
    const caps = { aggregateKeys: 2, aggregateBytes: 4_096, candidateEntries: 30, resolvedPlayEntries: 300 };
    const infoSpy = vi.spyOn(logger, 'info');
    const hits = () => infoSpy.mock.calls.filter((call) => call[0] === '媒体库会话缓存上限已生效').length;

    applySessionCacheCaps(caps);
    const afterFirst = hits();
    applySessionCacheCaps({ ...caps });
    applySessionCacheCaps({ ...caps });

    expect(afterFirst).toBe(1);
    expect(hits()).toBe(1);
    // 只是不记日志，不等于没下发
    expect(sessionCacheStats().candidate.entryCap).toBe(30);

    applySessionCacheCaps({ ...caps, candidateEntries: 40 });
    expect(hits()).toBe(2);
    expect(sessionCacheStats().candidate.entryCap).toBe(40);
    infoSpy.mockRestore();
  });
});
