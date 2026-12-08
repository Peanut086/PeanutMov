/**
 * 待确认清单的读写与确认落库（MD-01 批次 C）
 *
 * 判定全在 `localIdentityService`（纯函数），这里只做三件事：取一个目录的条目、
 * 把用户点出来的确认写下去、以及写完请投影重算一次。分成两个模块是因为纯那半
 * **必须**保持同步——投影走 IDB 游标，一旦聚合里混进 `await`，事务会在等待期自动提交。
 *
 * 三条口径：
 *
 * 1. **确认按 `fileId` 存，且把当时的 `revision` 一起抄进去**。改名/移动不换 `fileId`、
 *    也不加代次，所以确认照样生效；同路径换了内容会让 `revision` +1，那条确认说的就不是
 *    现在这个文件了，投影读到就判过期（行保留、重新进待确认队列）。
 * 2. **写确认与重建不共享事务**。投影拿到的是确认之前的快照是允许的（下一轮生效），
 *    代价是这里必须在写完请一次重建，否则卡片上的「N 个待确认」永远停在旧数。
 *    重建按整根折叠（万级文件实测百秒量级），所以只在**面板收起时**请一次，
 *    而不是每条确认都请——排队本身会合流，但一次会话点十条不该变成十条整根读。
 * 3. **面板只列视频**。字幕、nfo、海报是侧车，它们的命名规律属于视频那一侧，
 *    列出来只会让用户以为那片库多了几十条待确认。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { buildReviewItems, type LocalIdentityReviewResult } from '@/services/localIdentityService';
import { localWorkProjectionService } from '@/services/localWorkProjectionService';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import type { LocalFileEntry, LocalParseOverride, LocalParseOverridePatch } from '@/types';

/** 确认一条文件的识别结果：只把用户实际写过的格子存进 patch */
export interface LocalParseConfirmInput {
  rootId: string;
  fileId: string;
  title?: string | null;
  year?: number | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
}

/** 空串 = 用户明确说「没有」，与「这一格没动」在数据上必须区分得开 */
function textOrUndef(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 非法数字（空、非整数、越界）当作「没写这格」而不是存进去一个 NaN——存进去下一轮就再也算不明白。
 * 也不擅自取整：`1.5` 季不是「第 1 季」，把它圆成整数等于替用户改他写过的话。
 */
function numOrUndef(value: number | null | undefined, max: number): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Number.isInteger(value)) return undefined;
  return value >= 0 && value <= max ? value : undefined;
}

function yearOrUndef(value: number | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return Number.isInteger(value) && value >= 1000 && value <= 9999 ? value : undefined;
}

/**
 * 落一条确认。条目已经不在了（根被移除、下轮扫描前被清账）就放弃：
 * 确认只能钉在一个真实文件身份上，凭空留一行孤儿只会让下次重扫莫名多出结论。
 */
async function save(input: LocalParseConfirmInput): Promise<LocalParseOverride | null> {
  const entry = await localFileRepo.get(input.fileId);
  if (!entry || entry.rootId !== input.rootId) {
    logger.warn('识别结果确认被丢弃：条目已不在索引里', { fileId: input.fileId });
    return null;
  }
  const patch: LocalParseOverridePatch = {};
  const title = textOrUndef(input.title);
  if (title !== undefined) patch.title = title;
  const year = yearOrUndef(input.year);
  if (year !== undefined) patch.year = year;
  const season = numOrUndef(input.season, 99);
  if (season !== undefined) patch.season = season;
  const episode = numOrUndef(input.episode, 9999);
  if (episode !== undefined) patch.episode = episode;
  const episodeTitle = textOrUndef(input.episodeTitle);
  if (episodeTitle !== undefined) patch.episodeTitle = episodeTitle;

  // 一格都没写 = 用户点了「确认」但什么都没认：存一条空 patch 也是有意义的（这就是「按原样确认」），
  // 它把这条文件从待确认队列里摘出去，且 confidence 记为 `'user'`——比留着一堆 low 更诚实
  const row: LocalParseOverride = {
    fileId: entry.id,
    rootId: entry.rootId,
    relativePath: entry.relativePath,
    // 名字与路径只给面板念「你确认过的是这条」，判定一律不看它们
    name: entry.name,
    // 代次缺省按 1 读（IM-03 之前的存量行没这格），与 `isOverrideLive` 同一口径
    revision: entry.revision ?? 1,
    patch,
    confirmedAt: Date.now(),
  };
  await localParseOverrideRepo.save(row);
  return row;
}

async function reviewItemsOf(rootId: string, dirPath: string): Promise<LocalIdentityReviewResult> {
  const [{ entries, truncated }, overrides] = await Promise.all([
    localFileRepo.listDirEntries(rootId, dirPath),
    localParseOverrideRepo.listByDir(rootId, dirPath),
  ]);
  const videos = entries.filter((row: LocalFileEntry) => row.kind === 'video');
  return { items: buildReviewItems(videos, overrides), truncated };
}

export const localParseReviewService = {
  /**
   * 一个目录的待确认清单（面板打开时读一次）。
   *
   * `truncated` 来自条目读取的上限：触顶时面板要写「可能还有未列出的文件」，
   * 不能让用户把「列出来的这些」当成整目录（口径同片库查询）。
   */
  async listReviewItems(rootId: string, dirPath: string): Promise<LocalIdentityReviewResult> {
    try {
      return await reviewItemsOf(rootId, dirPath);
    } catch (e) {
      // 面板是增强入口，读不到就给它一个空清单 + 一句日志，不让整个片库页因为一次索引读失败而崩
      logger.warn('待确认清单读取失败', { rootId, dirPath, error: toErrorShape(e).message });
      return { items: [], truncated: false };
    }
  },

  /** 确认 / 修正一条文件（写单行，不与重建同事务，见文件门口径 2） */
  async confirm(input: LocalParseConfirmInput): Promise<boolean> {
    const row = await save(input);
    return row !== null;
  },

  /** 撤回一条确认（用户明确点「撤销我的修正」）；撤回后同样要请重建，否则徽标还停在旧数 */
  async undo(fileId: string): Promise<void> {
    await localParseOverrideRepo.remove(fileId);
  },

  /**
   * 面板收起时请一次重建，让卡片上的「N 个待确认」与 `'user'` 那档跟上新确认。
   *
   * 只在收起时调、不在每条确认时调：重建是整根折叠（万级文件百秒量级），
   * 一次会话点十条不该变成十次整根读。排队本身会合流，所以这里无需去重。
   */
  requestRefresh(rootId: string): void {
    localWorkProjectionService.requestRebuild(rootId);
  },
};
