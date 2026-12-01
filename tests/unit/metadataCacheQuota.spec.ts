import { beforeEach, describe, expect, it, vi } from 'vitest';

import { episodeRepo } from '@/db/repositories/episodeRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import {
  __resetCacheQuotaInFlight,
  enforceSourceCacheCap,
} from '@/services/metadataCacheQuota';
import { logger } from '@/shared/logger';
import type { Episode, FavoriteRecord, HistoryRecord, MediaItem, PlayLine } from '@/types';

import { resetAll } from './helpers';

/**
 * B2②：元数据缓存按源 LRU 上限
 *
 * 缺陷：浏览/搜索/详情每次都往 `media` 表 upsert，条数只增不减——`clearMetadataCache`
 * 是手动动作，没人天天点。真机上 IndexedDB 行数无界，`searchByTitle` 的子串扫描
 * （OPT-21 已带时间预算）和 `listAreas`（读 2000 行）都会随存量变慢。
 *
 * 这里验的是自动水位：越线才删、删最旧、保护被引用条目、级联清 lines/episodes。
 */

const BASE = 1_700_000_000_000;
const SOURCE = 'sx';

function mediaOf(index: number, updatedAt = BASE + index * 1000): MediaItem {
  const id = `${SOURCE}:m${index}`;
  return {
    id,
    sourceId: SOURCE,
    sourceItemId: `m${index}`,
    title: `影片 ${index}`,
    originalTitle: null,
    type: 'movie',
    year: 2020,
    area: '大陆',
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: `影片 ${index}`,
    isDemo: false,
    cachedAt: updatedAt,
    updatedAt,
  };
}

function lineOf(mediaId: string): PlayLine {
  return {
    id: `${mediaId}:0`,
    mediaId,
    sourceId: SOURCE,
    name: '默认线路',
    quality: null,
    format: 'hls',
    index: 0,
  };
}

function episodeOf(mediaId: string): Episode {
  const lineId = `${mediaId}:0`;
  return {
    id: `${mediaId}:${lineId}:1`,
    mediaId,
    sourceId: SOURCE,
    lineId,
    number: 1,
    title: '第1集',
    durationSec: null,
    subtitles: [],
    updatedAt: BASE,
  };
}

function favoriteOf(mediaId: string): FavoriteRecord {
  return {
    id: `${SOURCE}:${mediaId}`,
    sourceId: SOURCE,
    mediaId,
    title: mediaId,
    posterUrl: null,
    type: 'movie',
    year: null,
    sourceRemoved: false,
    createdAt: BASE,
  };
}

function historyOf(mediaId: string): HistoryRecord {
  return {
    id: `${SOURCE}:${mediaId}`,
    sourceId: SOURCE,
    mediaId,
    episodeId: `${mediaId}:e1`,
    episodeNumber: 1,
    title: mediaId,
    posterUrl: null,
    positionSec: 30,
    durationSec: 100,
    progress: 0.3,
    finished: false,
    totalEpisodes: 1,
    createdAt: BASE,
    updatedAt: BASE,
  };
}

/** 灌 count 条媒体（每条一线路一集），updatedAt 递增 → 下标越大越新 */
async function seed(count: number): Promise<void> {
  const items: MediaItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const item = mediaOf(i);
    items.push(item);
    await lineRepo.saveMany([lineOf(item.id)]);
    await episodeRepo.saveMany([episodeOf(item.id)]);
  }
  await mediaRepo.upsertMany(items);
}

describe('B2② 元数据缓存按源 LRU 上限', () => {
  beforeEach(async () => {
    __resetCacheQuotaInFlight();
    await resetAll();
    vi.restoreAllMocks();
  });

  it('未越线：返回 null，一行都不动', async () => {
    await seed(4);
    const result = await enforceSourceCacheCap(SOURCE, { cap: 5, trimTo: 3, maxDelete: 10 });
    expect(result).toBeNull();
    expect(await mediaRepo.countBySource(SOURCE)).toBe(4);
    expect(await lineRepo.count()).toBe(4);
  });

  it('越线：删最旧、留最新，落到 trimTo 水位', async () => {
    await seed(10);
    const result = await enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 5, maxDelete: 100 });
    expect(result?.removed).toBe(5);
    expect(await mediaRepo.countBySource(SOURCE)).toBe(5);
    // 剩下的必须是最新的 5 条（下标 5..9）
    const left = (await mediaRepo.listBySource(SOURCE, { limit: 50 })).map((m) => m.sourceItemId).sort();
    expect(left).toEqual(['m5', 'm6', 'm7', 'm8', 'm9']);
  });

  it('级联删除：被淘汰媒体的线路与剧集一起清掉，保留的不动', async () => {
    await seed(10);
    await enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 6, maxDelete: 100 });
    expect(await lineRepo.count()).toBe(6);
    expect(await episodeRepo.count()).toBe(6);
    expect(await lineRepo.listByMedia(`${SOURCE}:m0`)).toEqual([]);
    expect(await episodeRepo.listByMedia(`${SOURCE}:m9`)).toHaveLength(1);
  });

  it('保护被引用条目：收藏/历史指向的媒体即便最旧也不删', async () => {
    await seed(6);
    await favoriteRepo.save(favoriteOf(`${SOURCE}:m0`));
    await historyRepo.save(historyOf(`${SOURCE}:m1`));

    const result = await enforceSourceCacheCap(SOURCE, { cap: 5, trimTo: 3, maxDelete: 100 });
    // 需要删 3 条，但最旧的 m0/m1 被保护 → 实际删 m2/m3/m4
    expect(result?.retained).toBe(2);
    expect(result?.removed).toBe(3);
    expect(await mediaRepo.get(`${SOURCE}:m0`)).not.toBeNull();
    expect(await mediaRepo.get(`${SOURCE}:m1`)).not.toBeNull();
    expect(await mediaRepo.get(`${SOURCE}:m2`)).toBeNull();
    expect(await mediaRepo.get(`${SOURCE}:m5`)).not.toBeNull();
  });

  it('单事务上限截断：underTarget 报出来，不假装已到水位', async () => {
    await seed(10);
    const result = await enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 2, maxDelete: 3 });
    expect(result?.removed).toBe(3);
    expect(result?.underTarget).toBe(true);
    expect(await mediaRepo.countBySource(SOURCE)).toBe(7);
  });

  it('同源并发共用一轮淘汰（不会重复开事务）', async () => {
    await seed(10);
    const first = enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 5, maxDelete: 100 });
    const second = enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 5, maxDelete: 100 });
    expect(first).toBe(second);
    const result = await first;
    expect(result?.removed).toBe(5);
    expect(await mediaRepo.countBySource(SOURCE)).toBe(5);
  });

  it('淘汰落一条 info 日志（真机取证靠它）', async () => {
    await seed(10);
    const spy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    await enforceSourceCacheCap(SOURCE, { cap: 8, trimTo: 6, maxDelete: 100 });
    const line = spy.mock.calls.find(([msg]) => msg === '元数据缓存按源淘汰');
    expect(line?.[1]).toMatchObject({ sourceId: SOURCE, total: 10, removed: 4 });
  });
});
