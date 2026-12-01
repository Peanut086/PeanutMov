/**
 * 校准取材：从"刚下完的这一版"找出可比对的那一版（P2 · 触发层）
 *
 * 单独立一个文件，是为了让 `skipCalibrate` 保持零仓储依赖：队列只管"两个路径 + 一个锚点 →
 * 要不要写库"，而"哪个集号有锚点、参照产物还在不在、时长从哪儿取"是下载侧的知识。
 *
 * 入队的硬前提有三个，缺一个就直接放弃，不去白跑一轮解码：
 * - 新版有 `contentDigest`：校准结果按指纹落 kv，没指纹就无处落脚；
 * - 本集有锚点记录且至少一侧有数：没边界就没有参照系；
 * - 锚点那一份的本地产物还在：抽帧只能读本地容器，缺参照等于瞎猜。
 *
 * 时长几乎相同（`NEAR_SAME_DURATION_SEC` 内）的版本也不入队——那种情况投影本就逐秒对齐，
 * 再跑一遍匹配只是给同一批帧多解一次码。
 */
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { verifyRemuxedMedia } from '@/native/mediaToolPlugin';
import { nativeFilePathOf } from '@/services/downloadSink';
import { showRefOf } from '@/services/skipProjection';
import { skipMarkService } from '@/services/skipMarkService';
import { enqueueCalibration, runCalibrationQueue, type CalibrateJob } from '@/services/skipCalibrate';
import { logger } from '@/shared/logger';
import type { DownloadTask, SkipMarkRecord } from '@/types';

/** 时长差在此以内不校准：没有偏移要学 */
const NEAR_SAME_DURATION_SEC = 1;

/** blob sink 没有容器可开，抽帧插件读不到；这类版本走不了校准链路 */
function artifactPathOf(task: DownloadTask): string | null {
  if (task.sink !== 'filesystem') return null;
  return task.filePath ?? nativeFilePathOf(task);
}

function isLocalArtifact(task: DownloadTask): boolean {
  return task.status === 'completed' && artifactPathOf(task) !== null;
}

/**
 * 新版时长（秒）：下载记账的分片时长求和优先，没索引（直链下载 / 老任务）才探一次容器。
 *
 * `verifyRemuxedMedia` 的名字是"复检交付件"，但它顺手回的就是 `MediaExtractor` 读到的真实时长，
 * 原生没有更便宜的时长入口；这里只取时长，不判合格与否。
 */
async function durationSecOf(task: DownloadTask, path: string): Promise<number> {
  const summed = (task.hlsIndex?.segments ?? []).reduce((acc, seg) => acc + (seg.duration ?? 0), 0);
  if (summed > 0) return Math.round(summed);
  try {
    const probed = await verifyRemuxedMedia(path);
    const us = probed?.durationUs ?? 0;
    return us > 0 ? Math.round(us / 1_000_000) : 0;
  } catch (e) {
    logger.debug('校准取时长失败（跳过该版本）', { taskId: task.id, error: (e as Error)?.message ?? String(e) });
    return 0;
  }
}

/** 同集的锚点：只挑有数、且量的不是这一版、且时长确实有差的那条 */
function pickAnchor(
  records: SkipMarkRecord[],
  episodeNumber: number,
  digest: string,
  durationSec: number,
): SkipMarkRecord | null {
  const hits = records.filter(
    (row) =>
      row.episodeNumber === episodeNumber &&
      (row.introEndSec !== null || row.creditsStartSec !== null) &&
      row.originDigest !== digest &&
      Math.abs(row.refDurationSec - durationSec) > NEAR_SAME_DURATION_SEC,
  );
  return hits.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/**
 * 锚点那一份的本地路径。
 *
 * 优先指纹对得上 `originDigest` 的那条——秒数是在那一份素材上量的，换一份就不是同一坐标系。
 * 老记录没有指纹（`originDigest` 为 null）时退而取同集最新的成品：参照系可能不准，
 * 但匹配不上就不写库，最坏是"没校准"，不会把边界算歪。
 */
async function referencePathOf(
  anchor: SkipMarkRecord,
  excludeTaskId: string,
  excludeDigest: string | null,
): Promise<string | null> {
  const tasks = await downloadRepo.listByMedia(anchor.originMediaId);
  const pool = tasks
    .filter(
      (t) =>
        t.id !== excludeTaskId &&
        t.episodeNumber === anchor.episodeNumber &&
        isLocalArtifact(t) &&
        (excludeDigest === null || t.contentDigest !== excludeDigest),
    )
    .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt));
  if (pool.length === 0) return null;
  const exact = anchor.originDigest
    ? pool.filter((t) => t.contentDigest === anchor.originDigest)
    : pool;
  return artifactPathOf(exact[0] ?? pool[0]!);
}

/**
 * 下载完成时调：能凑齐参照就入队，凑不齐静默返回 null。
 *
 * 不 await 队列——校准要解码几十帧，等它等于让下载回调挂住。
 */
export async function scheduleSkipCalibration(task: DownloadTask): Promise<CalibrateJob | null> {
  const episodeNumber = task.episodeNumber ?? 0;
  const digest = task.contentDigest ?? null;
  const targetPath = artifactPathOf(task);
  if (episodeNumber <= 0 || !digest || !targetPath) return null;

  const showKey = showRefOf(task.title, task.mediaId).showKey;
  const durationSec = await durationSecOf(task, targetPath);
  if (durationSec <= 0) return null;
  const anchor = pickAnchor(await skipMarkService.recordsByShow(showKey), episodeNumber, digest, durationSec);
  if (!anchor) return null;
  const anchorPath = await referencePathOf(anchor, task.id, digest);
  if (!anchorPath) return null;

  const job: CalibrateJob = {
    showKey,
    episodeNumber,
    mediaId: task.mediaId,
    title: task.title,
    targetPath,
    anchorPath,
    durationSec,
    digest,
    anchor,
  };
  if (!enqueueCalibration(job)) return null;
  void runCalibrationQueue();
  return job;
}

/**
 * 管理页「批量重算整季」：把本机所有已完成版本按同一口径重新入队一遍。
 *
 * 复用 `scheduleSkipCalibration` 而不是另写一套取材逻辑，这样手动重算与下载完成自动触发
 * 共用同一组放弃条件（没指纹 / 没锚点 / 参照已删 / 时长本来就一样），行为不会分叉。
 * 返回入队的版本数；0 通常意味着本机只剩一个版本。
 */
export async function recalibrateShow(showKey: string): Promise<number> {
  const tasks = await downloadRepo.listByStatus(['completed']);
  let enqueued = 0;
  for (const task of tasks) {
    if (showRefOf(task.title, task.mediaId).showKey !== showKey) continue;
    // 队列在跑也不打断：入队即返回，drain 循环会继续吃新任务
    const job = await scheduleSkipCalibration(task);
    if (job) enqueued += 1;
  }
  return enqueued;
}
