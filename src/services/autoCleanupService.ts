/**
 * B6 看完自动清理。
 *
 * 计划原文的判据是「history 与 downloads 关联且**该集**进度 ≥ 95%」，但本仓的
 * `HistoryRecord` 每剧只有一条（主键 `sourceId:mediaId`），`progress` / `finished` 说的都是
 * **最后看的那一集**——看第 8 集会盖掉第 7 集的进度，所以逐集完成度在旧数据里推不出来。
 * 这里按 §B6 风险行的「按集判定不按剧」补一个记账点：`historyService.saveProgress` 判完播时
 * 把「集号 → 时刻」写进 `finishedEpisodes`（见该字段注释），本服务只消费它。
 * 代价是**只认得到本版本起记的账**：`historyService.saveProgress` 判完播时把「集号 → 时刻」
 * 写进 `finishedEpisodes`（见该字段注释），本服务消费它，并对没有该字段的旧行做一条兜底
 * （`finished` + `episodeNumber` 视为看完，时刻取 `updatedAt`）。兜底后不回溯的残留面收窄为
 * 「旧记录最后看的那一集之外、更早看完结的集」——那种信息在整剧一条记录里已被盖掉，推不出来。
 *
 * 三个刻意的设计：
 * 1. **只删产物，不删进度**：走 `downloadService.remove(id, {deleteFile:true})`，它删文件与任务
 *    记录但从不碰 `history`，所以撤销后观看位置还在。
 * 2. **撤销记录存的是重建入参**：`remove()` 连记录一起删，`redownload()` 便无从复用原行，
 *    因此快照 `CreateDownloadInput`，撤销 = 再调一次 `create()`（语义就是计划里的「重下」）。
 * 3. **拿不准就不删**：本地文件桥的坏行（P0-3，删了就再也建不回来）、正在播放或被转封装占用的
 *    任务、集号为 null 的记录、没记账或没到期的集——全部跳过。误删的代价远大于少删一轮。
 */
import { KV_KEY_AUTO_CLEANUP_UNDO } from '@/db/kvKeys';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { appEvents } from '@/services/events';
import { downloadService } from '@/services/downloadService';
import { isInTrackedPostProcess } from '@/services/downloadPhaseRegistry';
import { isOfflineFileInUse } from '@/services/offlineRemuxMigration';
import { settingsService } from '@/services/settingsService';
import { HISTORY_MAX } from '@/shared/constants';
import { recordedBytesOf } from '@/shared/downloadIntegrity';
import { AppError, toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { isLocalArtifactUrl } from '@/player/sourceGuard';
import type { CleanupUndoEntry, CreateDownloadInput, DownloadTask } from '@/types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 撤销记录保留期（§B6 口径 7 天），到期只丢记录，不影响已删除的产物 */
export const AUTO_CLEANUP_UNDO_RETENTION_MS = 7 * DAY_MS;
/** 启动后延迟一轮再扫：避开首屏渲染、队列恢复与 B5 字节自检的桥调用高峰 */
export const AUTO_CLEANUP_FIRST_RUN_DELAY_MS = 20_000;
/** 撤销记录条数上限——它整份存在 kv 的一行里，不能无界增长 */
const UNDO_MAX_ENTRIES = 50;

export interface AutoCleanupReport {
  enabled: boolean;
  /** 设置里的天数（0 = 关闭） */
  days: number;
  /** 参与判定的已完成任务数 */
  scanned: number;
  removed: number;
  skipped: number;
  /** 单条抛错计数：坏记录只跳过自己，绝不截断整轮 */
  errored: number;
  /** 删完才发现文件没删掉的条数（只读目录 / 权限被撤） */
  filesLeftBehind: number;
  freedBytes: number;
  /** 本轮丢掉的过期撤销记录条数 */
  pruned: number;
  elapsedMs: number;
}

/** 该集是否已到期（纯函数，便于把边界口径钉在用例里） */
export function isEpisodeDue(finishedAt: number, nowMs: number, days: number): boolean {
  return nowMs - finishedAt >= days * DAY_MS;
}

/**
 * 把所有历史行的逐集台账并成 `mediaId → 集号 → 完播时刻`。
 *
 * 并表而不是只认一条：下载记录只带 `mediaId`，而同一部剧可能在不同源各有一条历史
 * （`id = sourceId:mediaId`），任一源看完过就该认看完过。同一集取**最晚**的时刻，
 * 与 `historyService` 里「重看刷新倒计时」的口径一致。
 *
 * **老记录兜底**：`finishedEpisodes` 是 B6 才加的字段，本版本之前看完的集没有账。这类行按
 * `finished` 认「记录当前停着的那一集」看完过，时刻取 `updatedAt`。依据是 `saveProgress` 里
 * `finished` 每次写入都重算，且判完播时 `finished` / `episodeNumber` / `updatedAt` / 台账出自
 * 同一个 `now`（`historyService.ts:126-156`）——所以 `finished` 为真时 `episodeNumber` 那集确实
 * 看完过，而 `updatedAt` 只会等于或晚于完播时刻，兜底因此只把倒计时**推后**、不会提早删。
 * 覆盖面有上限：一条旧记录只补得出最后那一集。台账里已有该集时以台账为准，不被 `updatedAt` 覆盖。
 */
export function mergeFinishedLedger(
  rows: Array<{
    mediaId: string;
    episodeNumber?: number | null;
    finished?: boolean;
    updatedAt?: number;
    finishedEpisodes?: Record<number, number>;
  }>,
): Map<string, Map<number, number>> {
  const ledger = new Map<string, Map<number, number>>();
  const remember = (mediaId: string, number: number, at: number): void => {
    const bucket = ledger.get(mediaId) ?? new Map<number, number>();
    const previous = bucket.get(number);
    if (previous === undefined || at > previous) bucket.set(number, at);
    ledger.set(mediaId, bucket);
  };

  for (const row of rows) {
    for (const [key, at] of Object.entries(row.finishedEpisodes ?? {})) {
      const number = Number(key);
      if (!Number.isFinite(number) || !Number.isFinite(at)) continue;
      remember(row.mediaId, number, at);
    }

    const number = row.episodeNumber;
    if (!row.finished || number === null || number === undefined || !Number.isFinite(number)) continue;
    if (ledger.get(row.mediaId)?.has(number)) continue;
    const at = row.updatedAt;
    if (typeof at === 'number' && Number.isFinite(at)) remember(row.mediaId, number, at);
  }
  return ledger;
}

/** 任务 → 重建入参。缺 http(s) 直链的（老数据 / 本地桥坏行）返回 null，即不可撤销。 */
export function inputOfTask(task: DownloadTask): CreateDownloadInput | null {
  if (!task.url || !/^https?:\/\//i.test(task.url) || isLocalArtifactUrl(task.url)) return null;
  return {
    sourceId: task.sourceId,
    mediaId: task.mediaId,
    episodeId: task.episodeId,
    episodeNumber: task.episodeNumber,
    ...(task.lineId ? { lineId: task.lineId } : {}),
    title: task.title,
    episodeTitle: task.episodeTitle,
    posterUrl: task.posterUrl,
    url: task.url,
    headers: task.headers,
    format: task.format,
    quality: task.quality,
    ...(task.batchId ? { batchId: task.batchId } : {}),
    ...(task.hlsQuality ? { hlsQuality: task.hlsQuality } : {}),
    ...(task.pendingSubtitleUrls ? { subtitleUrls: task.pendingSubtitleUrls } : {}),
    ...(task.pendingCoverUrl ? { coverUrl: task.pendingCoverUrl } : {}),
  };
}

async function readEntries(): Promise<CleanupUndoEntry[]> {
  const stored = await kvRepo.get<unknown>(KV_KEY_AUTO_CLEANUP_UNDO);
  if (!Array.isArray(stored)) return [];
  // 手改/老版本写坏的 kv 行：逐条验形状后丢弃，不能让它把整轮清理带崩
  return stored.filter(
    (item): item is CleanupUndoEntry =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as CleanupUndoEntry).taskId === 'string' &&
      typeof (item as CleanupUndoEntry).removedAt === 'number' &&
      !!(item as CleanupUndoEntry).input?.url,
  );
}

async function writeEntries(entries: CleanupUndoEntry[]): Promise<void> {
  await kvRepo.set(KV_KEY_AUTO_CLEANUP_UNDO, entries.slice(0, UNDO_MAX_ENTRIES));
}

/** 当前可撤销的清理记录（新的在前），已过期的不返回 */
export async function listCleanedEntries(): Promise<CleanupUndoEntry[]> {
  const now = Date.now();
  return (await readEntries()).filter((entry) => now - entry.removedAt < AUTO_CLEANUP_UNDO_RETENTION_MS);
}

/**
 * 撤销一条清理：按快照重新入队。
 *
 * 源或线路可能已经没了，`create()` 会抛——这里原样抛出交给 UI 说话，不吞。
 */
export async function restoreCleaned(taskId: string): Promise<DownloadTask> {
  const entries = await readEntries();
  const entry = entries.find((item) => item.taskId === taskId);
  if (!entry) throw new AppError('E_NOT_FOUND', '该清理记录已过期');
  const { task } = await downloadService.create(entry.input);
  await writeEntries(entries.filter((item) => item.taskId !== taskId));
  appEvents.emit('downloads:changed', { id: task.id });
  logger.info('看完自动清理已撤销', { taskId, mediaId: entry.input.mediaId });
  return task;
}

/**
 * 跑一轮自动清理。幂等：删掉的行不再是 `completed`，下一轮自然不再命中。
 * 失败只记日志——它跑在启动链路上，抛出去会连累后续初始化（同 FIX-D8 的教训）。
 */
export async function runAutoCleanup(opts?: { nowMs?: number }): Promise<AutoCleanupReport> {
  const now = opts?.nowMs ?? Date.now();
  const started = Date.now();
  const settings = await settingsService.get();
  const days = settings.download.autoCleanupAfterDays ?? 0;

  // 过期记录无论开关如何都先收掉：关掉功能不该让台账永远挂着
  const stored = await readEntries();
  const kept = stored.filter((entry) => now - entry.removedAt < AUTO_CLEANUP_UNDO_RETENTION_MS);
  const pruned = stored.length - kept.length;
  if (pruned > 0) await writeEntries(kept);

  const report: AutoCleanupReport = {
    enabled: days > 0,
    days,
    scanned: 0,
    removed: 0,
    skipped: 0,
    errored: 0,
    filesLeftBehind: 0,
    freedBytes: 0,
    pruned,
    elapsedMs: 0,
  };
  if (days <= 0) return { ...report, elapsedMs: Date.now() - started };

  const rows = await historyRepo.listAll(HISTORY_MAX);
  const ledger = mergeFinishedLedger(rows);
  const tasks = await downloadRepo.listByStatus(['completed']);
  const fresh = [...kept];

  for (const task of tasks) {
    report.scanned += 1;
    try {
      // 重建入参拿不出来 = 老数据的本地文件桥坏行（P0-3）。删了就没有恢复余地，留着人工处理。
      const input = inputOfTask(task);
      const episodeNumber = task.episodeNumber;
      const finishedAt =
        episodeNumber === null ? undefined : ledger.get(task.mediaId)?.get(episodeNumber);
      if (
        input === null ||
        finishedAt === undefined ||
        !isEpisodeDue(finishedAt, now, days) ||
        isOfflineFileInUse(task.id) ||
        isInTrackedPostProcess(task.id, now)
      ) {
        report.skipped += 1;
        continue;
      }

      const entry: CleanupUndoEntry = {
        taskId: task.id,
        input,
        title: task.title,
        episodeTitle: task.episodeTitle,
        posterUrl: task.posterUrl,
        finishedAt,
        removedAt: now,
        // 记录字节：删完之后盘上已无对象可量，完成结算时这两个字段就是产物大小
        freedBytes: recordedBytesOf(task),
        fileDeleted: true,
      };
      const { fileLeftBehind } = await downloadService.remove(task.id, { deleteFile: true });
      entry.fileDeleted = !fileLeftBehind;
      fresh.unshift(entry);

      report.removed += 1;
      report.freedBytes += entry.freedBytes;
      if (fileLeftBehind) report.filesLeftBehind += 1;
      logger.info('看完自动清理', {
        taskId: task.id,
        mediaId: task.mediaId,
        episodeNumber,
        finishedAt,
        days,
        freedBytes: entry.freedBytes,
        fileLeftBehind,
      });
    } catch (e: unknown) {
      report.errored += 1;
      logger.warn('看完自动清理跳过任务', { taskId: task.id, message: toAppError(e).message });
    }
  }

  if (report.removed > 0) {
    await writeEntries(fresh);
    appEvents.emit('cleanup:auto', { removed: report.removed, freedBytes: report.freedBytes });
  }
  report.elapsedMs = Date.now() - started;
  logger.info('看完自动清理完成', {
    days: report.days,
    scanned: report.scanned,
    removed: report.removed,
    skipped: report.skipped,
    errored: report.errored,
    filesLeftBehind: report.filesLeftBehind,
    freedBytes: report.freedBytes,
    pruned: report.pruned,
    elapsedMs: report.elapsedMs,
  });
  return report;
}
