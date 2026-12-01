/**
 * 元数据缓存按源 LRU 上限（B2② / O3）
 *
 * 浏览第 1 页、翻页、搜索即时落库、详情保存都会 `upsertMany` 进 `media`，
 * 之前没有任何上限：源目录越大、搜得越多，IndexedDB 行数只增不减，
 * 直到 `clearMetadataCache` 被手动触发。这里补上自动水位。
 *
 * 口径（与计划的偏离，均在案）：
 * - 复用 `media` 已有的复合索引 `by-source-updated`，**不加 v9 时间索引**——
 *   `PlayLine` 没有 `updatedAt` 字段（`src/types/index.ts:231-239`），给 lines 补时间索引
 *   只会让存量行全部落在索引外，反而永久漏淘汰；
 * - 淘汰单位是「媒体条目」，lines/episodes 随所属媒体级联删除（`removeByMedia`），
 *   所以三张表的行峰值由同一个水位约束；
 * - 与 `cacheStore.clearMetadataCache` 同一条保护规则：被历史/收藏/下载引用的媒体不删，
 *   否则刚浏览过的内容会变成 404（PlayerView 依赖 `mediaRepo.get`）。
 */
import { withTx } from '@/db/index';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { episodeRepo } from '@/db/repositories/episodeRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { STORE_NAMES } from '@/db/schema';
import {
  METADATA_CACHE_MAX_PER_SOURCE,
  METADATA_CACHE_TRIM_BATCH,
  METADATA_CACHE_TRIM_TO,
} from '@/shared/constants';
import { logger } from '@/shared/logger';
import type { MediaItem } from '@/types';

export interface CacheTrimResult {
  sourceId: string;
  /** 淘汰前的该源媒体条数 */
  total: number;
  removed: number;
  /** 命中最旧序列但因收藏/历史/下载被保护而跳过的条数 */
  retained: number;
  /** 游标实际走过的条数（≤ removed + retained） */
  scanned: number;
  cap: number;
  trimTo: number;
  /** 走完游标或撞到单事务上限仍未落到水位：存量里有条目缺 updatedAt */
  underTarget: boolean;
}

/** 同一源并发只跑一轮（写入点密集时上一轮还没落库就又被触发） */
const inFlight = new Map<string, Promise<CacheTrimResult | null>>();

async function trimSource(
  sourceId: string,
  cap: number,
  trimTo: number,
  maxDelete: number,
): Promise<CacheTrimResult | null> {
  const total = await mediaRepo.countBySource(sourceId);
  if (total <= cap) return null;

  // 事务外先取引用集合：与 cacheStore 同一口径，避免在 readwrite 事务里嵌套只读事务
  const [historyRows, favorites, downloads] = await Promise.all([
    historyRepo.listAllRaw(),
    favoriteRepo.listAll(),
    downloadRepo.listAll(),
  ]);
  const pinned = new Set<string>();
  for (const row of historyRows) pinned.add(row.mediaId);
  for (const fav of favorites) pinned.add(fav.mediaId);
  for (const task of downloads) pinned.add(task.mediaId);

  const need = total - trimTo;
  let removed = 0;
  let retained = 0;
  let scanned = 0;

  await withTx(['media', 'lines', 'episodes'], 'readwrite', async (tx) => {
    const mediaStore = tx.objectStore(STORE_NAMES.media);
    const range = IDBKeyRange.bound([sourceId, -Infinity], [sourceId, Infinity]);
    let cursor = await mediaStore.index('by-source-updated').openCursor(range, 'next');
    while (cursor && removed < need && removed < maxDelete) {
      scanned += 1;
      const item = cursor.value as MediaItem;
      if (pinned.has(item.id)) {
        retained += 1;
        cursor = await cursor.continue();
        continue;
      }
      // 事务内串行删除：同事务并发请求会让 idb 提前判定事务结束
      await mediaStore.delete(item.id);
      await lineRepo.removeByMedia(item.id, tx);
      await episodeRepo.removeByMedia(item.id, tx);
      removed += 1;
      cursor = await cursor.continue();
    }
  });

  const result: CacheTrimResult = {
    sourceId,
    total,
    removed,
    retained,
    scanned,
    cap,
    trimTo,
    underTarget: removed < need,
  };
  logger.info('元数据缓存按源淘汰', {
    sourceId,
    total,
    removed,
    retained,
    scanned,
    cap,
    trimTo,
  });
  if (result.underTarget && scanned >= maxDelete) {
    logger.warn('元数据缓存淘汰受单事务上限截断', { sourceId, need, removed, maxDelete });
  } else if (result.underTarget) {
    logger.warn('元数据缓存未落到水位（存在缺 updatedAt 的存量条目）', { sourceId, need, removed });
  }
  return result;
}

/**
 * 浏览/搜索写入后调用：越线才开事务，未越线只有一次索引计数。
 * 返回 `null` 表示本次没到上限、无事可做。
 */
export function enforceSourceCacheCap(
  sourceId: string,
  opts?: { cap?: number; trimTo?: number; maxDelete?: number },
): Promise<CacheTrimResult | null> {
  const running = inFlight.get(sourceId);
  if (running) return running;
  const settled = trimSource(
    sourceId,
    opts?.cap ?? METADATA_CACHE_MAX_PER_SOURCE,
    opts?.trimTo ?? METADATA_CACHE_TRIM_TO,
    opts?.maxDelete ?? METADATA_CACHE_TRIM_BATCH,
  ).finally(() => {
    if (inFlight.get(sourceId) === settled) inFlight.delete(sourceId);
  });
  inFlight.set(sourceId, settled);
  return settled;
}

/** 设置页/日志页读态：该源当前缓存条数（不做裁决） */
export function sourceCacheSize(sourceId: string): Promise<number> {
  return mediaRepo.countBySource(sourceId);
}

/** 单测复位并发表 */
export function __resetCacheQuotaInFlight(): void {
  inFlight.clear();
}
