/**
 * F04 智能离线片单
 *
 * 一句话：把「给我装满 6 小时的离线内容」变成一份**可核对的计划**，用户点头才入队。
 *
 * 本服务不实现任何下载能力，只做四件编排：
 * 1. 取集（`libraryService.ensureEpisodes`，缓存空时它自己拉详情）；
 * 2. 剔除已下完与在飞的集（`downloadRepo.listAll` 一次读全，队列占用同批算出）；
 * 3. 按「续播锚点 → 集号」排序，用本地 `durationSec` 累加收口时长预算（**不必联网**）；
 * 4. 只对最终候选付一次取址（`libraryService.toDownloadInputs`）+ 一次体积预检
 *    （`downloadPreflight.preflight`），把「预计多大 / 几集体积未知 / 空间够不够」摊到确认页。
 *
 * 三条硬边界：
 * - **未确认不入队**：`confirmPlan` 是唯一写 `downloads` 的出口，`buildDraft` 全程只读；
 * - **地址不落库、不进日志**：解析出的 URL/headers 只活在内存草稿里，落库的是 id 清单，
 *   报错文本进门处统一抹址（同 F05 在 `step()` 单点抹址的口径）；
 * - **进度不存第二份真相**：片单状态每次从 `downloads` 现算，`batchIds` 只作来源留痕。
 */
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { offlinePlanRepo } from '@/db/repositories/offlinePlanRepo';
import { appEvents } from '@/services/events';
import { countOccupied, resolveQueueCapacity } from '@/services/downloadBatch';
import { downloadPreflight, type PreflightItem } from '@/services/downloadPreflight';
import { downloadService } from '@/services/downloadService';
import { historyService } from '@/services/historyService';
import { libraryService } from '@/services/libraryService';
import { lineQualityService } from '@/services/lineQualityService';
import { mediaMergeService } from '@/services/mediaMerge';
import { listEpisodeProgressMarks, showKeyOf } from '@/services/playbackProgressService';
import { settingsService } from '@/services/settingsService';
import { workKeyOf } from '@/services/workKey';
import { isOnline } from '@/native/network';
import { logger } from '@/shared/logger';
import {
  DOWNLOAD_BATCH_MAX,
  OFFLINE_PLAN_DEFAULT_COUNT,
  OFFLINE_PLAN_DEFAULT_HOURS,
  OFFLINE_PLAN_MAX_HOURS,
  OFFLINE_PLAN_MAX_PLANS,
  OFFLINE_PLAN_MOVIE_FALLBACK_SEC,
  OFFLINE_PLAN_UNKNOWN_EPISODE_SEC,
} from '@/shared/constants';
import { AppError, toErrorShape } from '@/shared/errors';
import { newId } from '@/shared/id';
import type {
  CreateDownloadInput,
  DownloadTask,
  Episode,
  HlsQuality,
  MediaItem,
  OfflinePlanConfirmResult,
  OfflinePlanDraft,
  OfflinePlanItem,
  OfflinePlanMiss,
  OfflinePlanMode,
  OfflinePlanRecord,
  OfflinePlanStatus,
} from '@/types';

export interface OfflinePlanProgress {
  stage: 'episodes' | 'resolving' | 'preflight' | 'done';
  /** 本阶段已处理数。`resolving` 由 `toDownloadInputs` 内部循环完成，只有进入/完成两拍 */
  done: number;
  total: number;
}

export interface BuildDraftParams {
  mediaId: string;
  mode: OfflinePlanMode;
  targetHours?: number | null;
  requestedCount?: number | null;
  quality?: HlsQuality;
  /** 体积上限（字节）：预检后按估算值裁尾，`null` = 不设上限 */
  maxBytes?: number | null;
  /** 指定线路；缺省由 `resolvePlay` 自行择优 */
  lineId?: string | null;
  /** `custom` 模式的手工选集 */
  episodeIds?: string[];
  onProgress?: (progress: OfflinePlanProgress) => void;
  signal?: AbortSignal;
}

/**
 * 成因文案进门处抹址 + 压平 + 截断。
 *
 * 两条来源都要过这一道：`toDownloadInputs` 的失败项里带着 `detail: play.url`，
 * `createBatch` 的 `rejected[].message` 里会拼队列/空间的原始报错（也可能含地址）。
 * 这些文本要写进 `lastError`、要上界面——只留成因，不留地址。
 */
function scrub(text: string): string {
  return text
    .replace(/\b(?:https?|ftp|ws|wss|file):\/\/\S+/gi, '（地址已隐去）')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function causeOf(error: unknown): string {
  return scrub(toErrorShape(error).message ?? '');
}

/** 单集时长：源没给就退回兜底档，并标成「估」——预算是靠它累出来的，不能假装是已知 */
function durationOf(episode: Episode, item: MediaItem): { sec: number; guessed: boolean } {
  if (typeof episode.durationSec === 'number' && episode.durationSec > 0) {
    return { sec: Math.round(episode.durationSec), guessed: false };
  }
  if (typeof item.durationSec === 'number' && item.durationSec > 0) {
    return { sec: Math.round(item.durationSec), guessed: true };
  }
  return {
    sec: item.type === 'movie' ? OFFLINE_PLAN_MOVIE_FALLBACK_SEC : OFFLINE_PLAN_UNKNOWN_EPISODE_SEC,
    guessed: true,
  };
}

function clampHours(value: number | null | undefined): number {
  const raw = value ?? OFFLINE_PLAN_DEFAULT_HOURS;
  if (!Number.isFinite(raw) || raw <= 0) return OFFLINE_PLAN_DEFAULT_HOURS;
  return Math.min(OFFLINE_PLAN_MAX_HOURS, Math.max(0.5, raw));
}

function clampCount(value: number | null | undefined): number {
  const raw = value ?? OFFLINE_PLAN_DEFAULT_COUNT;
  if (!Number.isFinite(raw) || raw <= 0) return OFFLINE_PLAN_DEFAULT_COUNT;
  return Math.min(DOWNLOAD_BATCH_MAX, Math.max(1, Math.round(raw)));
}

/** 已下完的集排掉（排进去只会变成 skipped），在飞的集也排掉（占着预算又是重复任务） */
function existingOf(tasks: DownloadTask[], mediaId: string): { done: Set<string>; busy: Set<string> } {
  const done = new Set<string>();
  const busy = new Set<string>();
  for (const task of tasks) {
    if (task.mediaId !== mediaId) continue;
    if (task.status === 'completed') done.add(task.episodeId);
    else if (task.status !== 'canceled' && task.status !== 'failed') busy.add(task.episodeId);
  }
  return { done, busy };
}

/**
 * 续播锚点之后的集排前面，锚点之前的排后面（不删——想重看是用户的自由），同档按集号升序。
 * 锚点取历史表的集号；进度读失败就退回纯集号序，不该让整张片单出不来。
 */
function orderPool(pool: Episode[], anchorNumber: number): Episode[] {
  return [...pool].sort((a, b) => {
    const rankA = a.number > anchorNumber ? 0 : 1;
    const rankB = b.number > anchorNumber ? 0 : 1;
    return rankA - rankB || a.number - b.number;
  });
}

/** 片单状态从任务行现算：`draft` 表示一条任务都还没建 */
function statusOf(tasks: DownloadTask[]): OfflinePlanStatus {
  if (tasks.length === 0) return 'draft';
  const settled = tasks.filter(
    (task) => task.status === 'completed' || task.status === 'failed' || task.status === 'canceled',
  );
  if (settled.length < tasks.length) return 'queued';
  const done = tasks.filter((task) => task.status === 'completed').length;
  if (done === tasks.length) return 'completed';
  return done > 0 ? 'partial' : 'failed';
}

async function confirmResult(
  record: OfflinePlanRecord,
  result: Omit<OfflinePlanConfirmResult, 'planId'>,
): Promise<OfflinePlanConfirmResult> {
  const next: OfflinePlanRecord = {
    ...record,
    ...(result.batchId ? { batchIds: [...record.batchIds, result.batchId] } : {}),
    status: result.status,
    lastError: result.rejectedMessage,
    updatedAt: Date.now(),
  };
  await offlinePlanRepo.save(next);
  appEvents.emit('offline-plans:changed', { id: next.id });
  return { planId: record.id, ...result };
}

/**
 * W3：把预检已经拿到的清单高度补进画质记忆。
 *
 * 预检只认 `CreateDownloadInput`（里面是本地 `mediaId` / `lineId`），而画质记忆的键与线路
 * 健康同口径（`sourceId|sourceItemId|lineName`），所以补键这件事放在持有片单身份的调用方：
 * 线路名从 `lineRepo` 反查，查不到就跳过该集——拿 `lineId` 冒充线路名只会写进一条永远读
 * 不到的记录。整批失败也只是少一份证据，不影响下载本身。
 */
async function recordPreflightQuality(
  item: MediaItem,
  inputs: CreateDownloadInput[],
  items: PreflightItem[],
): Promise<void> {
  try {
    const heights = new Map<string, number>();
    for (const row of items) {
      let height = 0;
      for (const variant of row.variants) height = Math.max(height, variant.height ?? 0);
      if (height > 0) heights.set(row.episodeId, height);
    }
    if (heights.size === 0) return;
    const lines = await lineRepo.listByMedia(item.id);
    const nameById = new Map(lines.map((line) => [line.id, line.name]));
    for (const input of inputs) {
      const height = heights.get(input.episodeId);
      const lineName = input.lineId ? nameById.get(input.lineId) : undefined;
      if (!height || !lineName) continue;
      lineQualityService.recordMeasured(item.sourceId, item.sourceItemId, lineName, height);
    }
  } catch (error) {
    logger.debug('离线片单画质记忆写入失败', causeOf(error));
  }
}

export const offlinePlanService = {
  /**
   * 生成一份计划草稿（只读，不建任务）。
   *
   * 预算收口发生在取址**之前**：时长是本地字段，先把「要下哪几集」定下来，再只为这几集
   * 付取址与预检的成本——否则 50 集逐条解析会把「点一下」变成几分钟的等待。
   */
  async buildDraft(params: BuildDraftParams): Promise<OfflinePlanDraft> {
    const startedAt = Date.now();
    if (!isOnline()) {
      throw new AppError('E_NETWORK', '当前离线，离线片单无法取址与估算体积');
    }
    const item = await libraryService.getItem(params.mediaId);
    if (!item) throw new AppError('E_NOT_FOUND', '这部作品不在本地库里，先从搜索结果打开一次');

    const settings = await settingsService.get();
    const quality: HlsQuality = params.quality ?? settings.download.hlsQuality ?? 'max';
    const lineId = params.lineId ?? null;
    const mode = params.mode;
    const report = (stage: OfflinePlanProgress['stage'], done = 0, total = 0) =>
      params.onProgress?.({ stage, done, total });

    report('episodes');
    const pool = await libraryService.ensureEpisodes(params.mediaId, lineId);
    if (pool.length === 0) throw new AppError('E_NOT_FOUND', '这部作品没有可下载的分集');

    const allTasks = await downloadRepo.listAll();
    const { done: downloadedIds, busy: activeIds } = existingOf(allTasks, params.mediaId);
    const capacity = resolveQueueCapacity(settings.download);
    const queueRemaining = Math.max(0, capacity - (await countOccupied(allTasks)));

    let anchorNumber = 0;
    let finishedNumbers = new Set<number>();
    try {
      const series = await historyService.getSeriesProgress(item.sourceId, item.id);
      anchorNumber = series?.episodeNumber ?? 0;
      const marks = await listEpisodeProgressMarks({
        origin: 'web',
        sourceId: item.sourceId,
        mediaId: item.id,
        title: item.title,
      });
      finishedNumbers = new Set(marks.filter((mark) => mark.finished).map((mark) => mark.episodeNumber));
    } catch (error) {
      logger.warn('离线片单读取观看进度失败', causeOf(error));
    }

    const misses: OfflinePlanMiss[] = [];
    const byId = new Map(pool.map((episode) => [episode.id, episode]));
    let candidates: Episode[];
    let limit: number;
    let hours: number | null;
    if (mode === 'custom') {
      const wanted = params.episodeIds ?? [];
      candidates = wanted.map((id) => byId.get(id)).filter((episode): episode is Episode => Boolean(episode));
      limit = DOWNLOAD_BATCH_MAX;
      hours = null;
      if (candidates.length !== wanted.length) {
        misses.push({ episodeId: '', episodeNumber: null, message: `${wanted.length - candidates.length} 集已不在本线路选集里` });
      }
    } else {
      hours = mode === 'hours' ? clampHours(params.targetHours) : null;
      limit = mode === 'hours' ? DOWNLOAD_BATCH_MAX : clampCount(params.requestedCount);
      candidates = orderPool(
        pool.filter((episode) => {
          if (downloadedIds.has(episode.id)) {
            return false;
          }
          if (finishedNumbers.has(episode.number)) return false;
          return true;
        }),
        anchorNumber,
      );
    }

    const inPlan = new Set<string>();
    const chosen: Episode[] = [];
    for (const episode of candidates) {
      if (activeIds.has(episode.id)) {
        if (mode === 'custom') {
          misses.push({ episodeId: episode.id, episodeNumber: episode.number, message: '该集已在下载队列中' });
        }
        continue;
      }
      if (downloadedIds.has(episode.id)) {
        misses.push({ episodeId: episode.id, episodeNumber: episode.number, message: '该集已下载完成，未重复入队' });
        continue;
      }
      // 队列余数是**先决条件**：一个不存在的槽位不能被"排进去再被 createBatch 拒掉"。
      // 放在 push 之前，队列满时得到空选择集 → 报 E_INVALID_STATE，而不是排出 1 集的假草稿。
      if (chosen.length >= queueRemaining) break;
      chosen.push(episode);
      inPlan.add(episode.id);
      if (chosen.length >= limit) break;
      if (hours !== null) {
        const seconds = chosen.reduce((sum, row) => sum + durationOf(row, item).sec, 0);
        if (seconds >= hours * 3600) break;
      }
    }

    if (chosen.length === 0) {
      throw new AppError(
        queueRemaining === 0 ? 'E_INVALID_STATE' : 'E_NOT_FOUND',
        queueRemaining === 0
          ? `下载队列已满(${capacity})，先清理再生成`
          : mode === 'custom'
            ? '所选剧集都已下载或正在下载'
            : '这部剧没有需要新下载的集（已下完或已看完）',
      );
    }
    const truncatedByQueue = candidates.filter((episode) => !inPlan.has(episode.id) && !activeIds.has(episode.id) && !downloadedIds.has(episode.id)).length;

    report('resolving', 0, chosen.length);
    const { inputs, failed } = await libraryService.toDownloadInputs({
      mediaId: params.mediaId,
      episodeIds: chosen.map((episode) => episode.id),
      lineId,
      signal: params.signal,
    });
    report('resolving', inputs.length, chosen.length);
    for (const failure of failed) {
      misses.push({
        episodeId: failure.episodeId,
        episodeNumber: byId.get(failure.episodeId)?.number ?? null,
        message: causeOf(failure.error) || '取址失败',
      });
    }
    if (inputs.length === 0) {
      throw new AppError('E_SOURCE_UNAVAILABLE', '所选剧集暂无可用的播放地址', {
        detail: misses.slice(0, 3).map((miss) => miss.message).join(' / '),
      });
    }

    report('preflight', 0, inputs.length);
    const preflight = await downloadPreflight.preflight(inputs, { hlsQuality: quality, signal: params.signal });
    report('preflight', preflight.items.length, inputs.length);
    const bytesById = new Map(preflight.items.map((row) => [row.episodeId, row]));
    // W3：预检已经把这些集的清单变体读回来了，顺手记档（不阻塞草稿返回）
    void recordPreflightQuality(item, inputs, preflight.items);

    const maxBytes = typeof params.maxBytes === 'number' && params.maxBytes > 0 ? params.maxBytes : null;
    const items: OfflinePlanItem[] = [];
    let runningBytes = 0;
    let stoppedByBytes = false;
    for (const episode of chosen) {
      const row = bytesById.get(episode.id);
      if (!row || !row.ok) {
        misses.push({
          episodeId: episode.id,
          episodeNumber: episode.number,
          message: row?.notes[0] === 'unsupported-format' ? '该线路的格式不支持下载' : '预检未通过，未纳入计划',
        });
        continue;
      }
      const bytes = row.estimatedBytes;
      // 估不出体积的集不进总额，也就拦不住它——只能带着「体积未知」的标记放行并披露
      if (maxBytes !== null && bytes !== null && runningBytes + bytes > maxBytes) {
        stoppedByBytes = true;
        break;
      }
      if (bytes !== null) runningBytes += bytes;
      const duration = durationOf(episode, item);
      items.push({
        episodeId: episode.id,
        episodeNumber: episode.number,
        title: episode.title,
        durationSec: duration.sec,
        durationGuessed: duration.guessed,
        estimatedBytes: bytes,
        bytesUnknown: bytes === null,
      });
    }

    if (stoppedByBytes) {
      misses.push({ episodeId: '', episodeNumber: null, message: '已达设定的体积上限，后面的集未纳入' });
    }
    const unknownBytesCount = items.filter((row) => row.bytesUnknown).length;
    if (maxBytes !== null && unknownBytesCount > 0) {
      misses.push({
        episodeId: '',
        episodeNumber: null,
        message: `${unknownBytesCount} 集体积估不出，实际占用可能超出设定上限`,
      });
    }
    const totalDurationSec = items.reduce((sum, row) => sum + (row.durationSec ?? 0), 0);
    if (hours !== null && items.length > 0 && totalDurationSec < hours * 3600 * 0.9) {
      misses.push({
        episodeId: '',
        episodeNumber: null,
        message: `可下的集只凑到 ${Math.round(totalDurationSec / 60)} 分钟，未达 ${hours} 小时`,
      });
    }

    const draft: OfflinePlanDraft = {
      id: newId(),
      mediaId: item.id,
      sourceId: item.sourceId,
      workKey: workKeyOf(
        showKeyOf({ origin: 'web', sourceId: item.sourceId, mediaId: item.id, title: item.title }),
        mediaMergeService.table.value,
      ),
      title: item.title,
      mode,
      targetHours: hours,
      requestedCount: hours === null ? items.length || limit : null,
      quality,
      maxBytes,
      items,
      misses,
      totalDurationSec,
      // 一条都没估出来时是 `null` 而不是 0：0 会被读成「几乎不占空间」
      estimatedBytes: items.some((row) => row.estimatedBytes !== null)
        ? items.reduce((sum, row) => sum + (row.estimatedBytes ?? 0), 0)
        : null,
      unknownBytesCount,
      guessedDurationCount: items.filter((row) => row.durationGuessed).length,
      storage: preflight.storage,
      wifiOnlyBlocked: preflight.network.wifiOnlyBlocked,
      truncatedByQueue,
      elapsedMs: Date.now() - startedAt,
    };
    report('done', items.length, items.length);
    return draft;
  },

  /** 草稿落库（状态 `draft`）：只写 id 清单与核算结论，地址一条都不留 */
  async savePlan(draft: OfflinePlanDraft): Promise<OfflinePlanRecord> {
    const now = Date.now();
    const record: OfflinePlanRecord = {
      id: draft.id,
      workKey: draft.workKey,
      mediaId: draft.mediaId,
      sourceId: draft.sourceId,
      title: draft.title,
      mode: draft.mode,
      targetHours: draft.targetHours,
      requestedCount: draft.requestedCount,
      quality: draft.quality,
      maxBytes: draft.maxBytes,
      episodeIds: draft.items.map((row) => row.episodeId),
      estimatedBytes: draft.estimatedBytes,
      unknownBytesCount: draft.unknownBytesCount,
      batchIds: [],
      status: 'draft',
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    await offlinePlanRepo.save(record);
    await offlinePlanService.prunePlans();
    appEvents.emit('offline-plans:changed', { id: record.id });
    return record;
  },

  /**
   * 确认入队——本服务唯一会创建下载任务的出口。
   *
   * 每次都重新取址：草稿存活期间地址可能已过期，用旧地址建任务就是造「进度永远 0」的死任务
   * （P0-1 / AC-70 同一条理由）。失败一律返回结构化结论并写进 `lastError`，不整批崩。
   */
  async confirmPlan(planId: string, options: { signal?: AbortSignal } = {}): Promise<OfflinePlanConfirmResult> {
    const record = await offlinePlanRepo.get(planId);
    if (!record) throw new AppError('E_NOT_FOUND', '片单不存在');
    if (record.episodeIds.length === 0) throw new AppError('E_INVALID_INPUT', '片单里没有待下载的集');
    if (!isOnline()) {
      return confirmResult(record, {
        batchId: null,
        created: 0,
        skipped: 0,
        rejected: record.episodeIds.length,
        rejectedMessage: '当前离线，未发起入队',
        status: record.status,
      });
    }

    const { inputs, failed } = await libraryService.toDownloadInputs({
      mediaId: record.mediaId,
      episodeIds: record.episodeIds,
      signal: options.signal,
    });
    if (inputs.length === 0) {
      return confirmResult(record, {
        batchId: null,
        created: 0,
        skipped: 0,
        rejected: record.episodeIds.length,
        rejectedMessage: failed[0] ? causeOf(failed[0].error) : '所选剧集暂无可用的播放地址',
        status: 'failed',
      });
    }

    let preflight: Awaited<ReturnType<typeof downloadPreflight.preflight>> | undefined;
    try {
      // 摘要注入任务行（下载页的预计体积、DRM 标记都读它）；预检本身失败不阻断入队
      preflight = await downloadPreflight.preflight(inputs, { hlsQuality: record.quality, signal: options.signal });
    } catch (error) {
      logger.debug('离线片单入队前预检未完成，按无摘要继续', causeOf(error));
    }
    if (preflight) {
      const item = await libraryService.getItem(record.mediaId);
      if (item) void recordPreflightQuality(item, inputs, preflight.items);
    }

    try {
      // `allowOverCapacity`：装不下的集进 `rejected` 返回，而不是让整批抛错
      const result = await downloadService.createBatch(inputs, {
        hlsQuality: record.quality,
        allowOverCapacity: true,
        ...(preflight ? { preflight } : {}),
      });
      const rejectedMessage = result.rejected.length > 0 ? scrub(result.rejected[0].message) : null;
      return confirmResult(record, {
        batchId: result.batchId,
        created: result.created.length,
        skipped: result.skipped.length,
        rejected: result.rejected.length,
        rejectedMessage,
        status: result.created.length + result.skipped.length > 0 ? 'queued' : 'failed',
      });
    } catch (error) {
      logger.warn('离线片单入队失败', { planId, message: causeOf(error) });
      return confirmResult(record, {
        batchId: null,
        created: 0,
        skipped: 0,
        rejected: record.episodeIds.length,
        rejectedMessage: causeOf(error),
        status: 'failed',
      });
    }
  },

  /** 片单台账（最近生成在前）。`queued` / `partial` 的行回查一次任务表现算状态，其余不白读库 */
  async listPlans(): Promise<OfflinePlanRecord[]> {
    const rows = await offlinePlanRepo.list();
    // 「还会自己变」的行才重算：状态在飞的两档，以及**建过任务的任何行**——入队失败(failed)的
    // 行后来可能被用户单独重下、部分完成(partial)会长成 completed，只按状态筛会把它们钉死在旧结论上。
    // draft（一条任务都没建）永远不变，跳过它就是跳过一次全表 `listAll`。
    const mutable = rows.filter((row) => row.status !== 'draft' && row.batchIds.length > 0);
    if (mutable.length === 0) return rows;
    const tasks = await downloadRepo.listAll();
    let changed = false;
    const next = rows.map((row) => {
      if (!mutable.includes(row)) return row;
      const wanted = new Set(row.episodeIds);
      const status = statusOf(tasks.filter((task) => wanted.has(task.episodeId)));
      if (status === row.status) return row;
      changed = true;
      return { ...row, status };
    });
    if (changed) await Promise.all(next.map((row) => offlinePlanRepo.save(row)));
    return next;
  },

  async deletePlan(id: string): Promise<void> {
    await offlinePlanRepo.remove(id);
    appEvents.emit('offline-plans:changed', { id });
  },

  /** 台账只留最近 `OFFLINE_PLAN_MAX_PLANS` 张：片单是出发前用的，攒着没有意义 */
  async prunePlans(): Promise<number> {
    const rows = await offlinePlanRepo.list();
    if (rows.length <= OFFLINE_PLAN_MAX_PLANS) return 0;
    const stale = rows.slice(OFFLINE_PLAN_MAX_PLANS);
    for (const row of stale) await offlinePlanRepo.remove(row.id);
    return stale.length;
  },

  /** 给「清空全部数据」用：片单行整表清（口径同其它域服务） */
  async clearAll(tx?: Parameters<typeof offlinePlanRepo.remove>[1]): Promise<void> {
    await offlinePlanRepo.clear(tx);
  },
};

