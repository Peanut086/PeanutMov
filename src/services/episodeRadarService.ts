/**
 * F01：剧集更新雷达
 *
 * 一句话：把「用户主动追的剧」的新集发现做成一次**顺路**的后台聚合，而不是一个常驻服务。
 *
 * 三条硬约束决定了整个形态：
 * 1. **不做常驻定时器**（MVP 范围）：触发点只有冷启动、回前台、进「更新雷达」页三处，
 *    和 IM-01 本地目录核验、FIX-06 订阅自动刷新同一条路子——Android 上任何常驻轮询都会
 *    被 iAware/省电策略杀掉，还会把爬虫池长期占着，收益却只是「晚几分钟知道更新」。
 * 2. **必须给前台让路**：追更用的是和点播/搜索同一批爬虫实例（`SpiderAdapter` 的串行闸门），
 *    所以每部作品发起前重读一次闸门；原生池本身前台 32 / 后台 8 的分档只是第二层保险。
 * 3. **判重只看集号单调前进**：指纹里的源集合排序后参与，是为了「换一批源也能对上」；
 *    真正的更新判据是 `最大集号 > lastKnownEpisode`，所以源临时失败（读数变小）不会误报，
 *    源顺序变化（排序后同集合）也不会误报。
 *
 * 隐私口径同 F04：`lastError` 与事件文案只写固定中文成因，聚合/入队的原始报错文本
 * 可能带播放地址，一律不落库、不上界面、不进日志。
 */
import { notificationScheduler, REMINDER_CHANNEL_ID } from '@/native/notificationScheduler';
import { isOnline } from '@/native/network';
import { onAppStateChange, type AppLifecycleState } from '@/native/appLifecycle';
import { updateRadarRepo } from '@/db/repositories/updateRadarRepo';
import { downloadService } from '@/services/downloadService';
import { appEvents } from '@/services/events';
import { hasSearchInFlight, libraryService } from '@/services/libraryService';
import { mediaMergeService } from '@/services/mediaMerge';
import { isPlaybackDemandInFlight, isPrewarmThrottled } from '@/services/prewarmState';
import { nativeIdOf } from '@/services/reminderService';
import { showRefOf } from '@/services/skipProjection';
import { unifiedEpisodeService, type UnifiedEpisodeAggregate } from '@/services/UnifiedEpisodeService';
import { workKeyOf } from '@/services/workKey';
import {
  RADAR_AUTO_DOWNLOAD_MAX,
  RADAR_BUSY_RETRY_MS,
  RADAR_CHECK_TTL_MS,
  RADAR_CONCURRENCY,
  RADAR_DETAIL_LIMIT,
  RADAR_DOWNLOAD_BUSY_AT,
  RADAR_ERROR_RETRY_MS,
  RADAR_MAX_EVENTS,
  RADAR_MAX_SOURCES,
  RADAR_MAX_WORKS,
  RADAR_WORK_TIMEOUT_MS,
} from '@/shared/constants';
import { toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { RadarCheckOutcome, RadarCheckResult, RadarEvent, RadarRoundResult, RadarTrackInput, UpdateRadarRecord } from '@/types';

/** 轮次触发来源：只用于日志与排查（口径同订阅自动刷新） */
export type RadarTrigger = 'startup' | 'resume' | 'page';

/** 单部作品检查的可选覆盖（手动「立即检查」用） */
export interface RadarCheckOptions {
  force?: boolean;
  signal?: AbortSignal;
}

/** 固定成因表：原始报错只进 debug 日志，界面读的是这一档 */
function causeOf(error: unknown): string {
  const code = toAppError(error, 'E_UNKNOWN').code;
  if (code === 'E_TIMEOUT') return '检查超时（源响应过慢）';
  if (code === 'E_NETWORK') return '网络不可用';
  if (code === 'E_DB') return '本地记录读写失败';
  if (code === 'E_ABORTED') return '本轮检查已取消';
  return '检查未完成';
}

/**
 * 作品键：与片单、观看投影同一套身份口径（HI-01 决策 W1），不另起公式。
 * 合并边表在算键时读一次——用户手动合并过别名后，雷达里那两条应该并成一条。
 */
function identityOf(input: RadarTrackInput): { workKey: string; season: number | null } {
  const fallback = input.mediaId?.trim() || `${input.title.trim().toLowerCase()}:${input.year ?? '-'}`;
  const ref = showRefOf(input.title, fallback);
  const fromTitle = ref.season ?? input.season ?? null;
  return { workKey: workKeyOf(ref.showKey, mediaMergeService.table.value), season: fromTitle };
}

/**
 * 源集合指纹：排序后拼接，因此「同一批源换个顺序命中」不会改变指纹。
 * 它不参与更新判定（判定靠集号单调），只作为排查证据留在行里。
 */
function fingerprintOf(season: number | null, maxEpisode: number, sourceIds: string[]): string {
  return `${season ?? '-'}:${maxEpisode}:${[...sourceIds].sort().join(',')}`;
}

/** 事件与原生通知共用的一一对应键：同一部剧同一集号，永远算同一个通知 id */
function radarReminderId(workKey: string, episode: number): string {
  return `radar:${workKey}:${episode}`;
}

function pushEvents(events: RadarEvent[], event: RadarEvent): RadarEvent[] {
  return [event, ...events].slice(0, RADAR_MAX_EVENTS);
}

/** 从聚合结果读出「最大集号 + 有产出的源」，空结果即 null */
function readAggregate(aggregate: UnifiedEpisodeAggregate): { maxEpisode: number | null; sourceIds: string[] } {
  const sourceIds = new Set<string>();
  let maxEpisode: number | null = null;
  for (const episode of aggregate.episodes) {
    if (maxEpisode === null || episode.number > maxEpisode) maxEpisode = episode.number;
    for (const ref of episode.sources) sourceIds.add(ref.source.id);
  }
  return { maxEpisode, sourceIds: [...sourceIds] };
}

/** 到点时间：成功/无变化走 TTL，失败退避更短，让路推后一点点 */
function nextCheckAtOf(now: number, outcome: RadarCheckOutcome): number {
  if (outcome === 'failed') return now + RADAR_ERROR_RETRY_MS;
  if (outcome === 'skipped-busy') return now + RADAR_BUSY_RETRY_MS;
  return now + RADAR_CHECK_TTL_MS;
}

/** 让路判定：点播在途 / 搜索在途 / 下载高峰 / 爬虫熔断，任一命中本轮就不打源 */
async function yieldReason(): Promise<string | null> {
  if (isPlaybackDemandInFlight()) return '点播在途';
  if (hasSearchInFlight()) return '搜索在途';
  if (await isPrewarmThrottled()) return '爬虫已熔断';
  try {
    const busy = await downloadService.list({ statuses: ['downloading', 'queued'] });
    if (busy.length >= RADAR_DOWNLOAD_BUSY_AT) return `下载队列拥挤（${busy.length} 条）`;
  } catch (e) {
    // 读队列只是给让路判断提供依据，读不到就按「不让路」处理：不能因为侧路查询失败把追更卡死
    logger.debug('雷达读取下载队列失败（按不拥挤处理）', e);
  }
  return null;
}

/** 单条结果占位（跳过档位共用，避免每个分支手抄一遍字段） */
function resultOf(workKey: string, outcome: RadarCheckOutcome, detail: string | null = null): RadarCheckResult {
  return { workKey, outcome, episode: null, added: 0, notified: false, batchId: null, detail };
}

let radarRoundInFlight: Promise<RadarRoundResult> | null = null;
let radarUnbind: (() => void) | null = null;
/** 上一次生命周期状态；null = 尚未收到过事件（首次 active 视为一次回前台） */
let lastAppState: AppLifecycleState | null = null;

export const episodeRadarService = {
  /** 全部追更记录（最近更新在前） */
  async listRecords() {
    return updateRadarRepo.list();
  },

  /**
   * 追一部剧（幂等 upsert）。
   *
   * 同作品键重复追更不会长出第二行，也不会把已积累的 `lastKnownEpisode` 冲掉——
   * 否则用户从另一个源再点一次「追更」，下一轮就把整部剧当成新集刷屏。
   * 行数超过 `RADAR_MAX_WORKS` 时拒绝并说明上限（不静默淘汰：被淘汰的那部剧用户并不知道）。
   */
  async track(input: RadarTrackInput): Promise<UpdateRadarRecord> {
    const title = input.title?.trim() ?? '';
    if (!title) throw toAppError(new Error('片名不能为空'), 'E_INVALID_INPUT');
    const { workKey, season } = identityOf(input);
    const now = Date.now();
    const existing = await updateRadarRepo.get(workKey);
    if (existing) {
      const merged: UpdateRadarRecord = {
        ...existing,
        title,
        year: input.year ?? existing.year,
        mediaId: input.mediaId ?? existing.mediaId,
        season: season ?? existing.season,
        enabled: true,
        notify: input.notify ?? existing.notify,
        autoDownload: input.autoDownload ?? existing.autoDownload,
        updatedAt: now,
      };
      await updateRadarRepo.save(merged);
      appEvents.emit('update-radar:changed', { id: workKey });
      return merged;
    }
    if ((await updateRadarRepo.count()) >= RADAR_MAX_WORKS) {
      throw toAppError(new Error(`追更最多 ${RADAR_MAX_WORKS} 部，请先删除不追的`), 'E_INVALID_INPUT');
    }
    const known = input.knownEpisode ?? null;
    const record: UpdateRadarRecord = {
      workKey,
      title,
      year: input.year ?? null,
      season,
      mediaId: input.mediaId ?? null,
      sourceIds: [],
      enabled: true,
      notify: input.notify !== false,
      autoDownload: input.autoDownload === true,
      lastKnownEpisode: known,
      // 一行都还没查过就没有「上次判定用的指纹」：拿 knownEpisode 拼一个假指纹会让下一轮的
      // 源集合对比看起来像做过，实际证据只存在于事件里
      lastFingerprint: null,
      // 带着已知集号进来就直接过 TTL 起算，免得刚追完立刻再打一轮源
      nextCheckAt: known === null ? now : now + RADAR_CHECK_TTL_MS,
      lastCheckedAt: null,
      lastError: null,
      seenAt: now,
      events: [],
      createdAt: now,
      updatedAt: now,
    };
    await updateRadarRepo.save(record);
    appEvents.emit('update-radar:changed', { id: workKey });
    return record;
  },

  /** 改开关（关掉总开关即保留记录与事件，不再发起检查） */
  async setFlags(
    workKey: string,
    patch: Partial<Pick<UpdateRadarRecord, 'enabled' | 'notify' | 'autoDownload'>>,
  ): Promise<UpdateRadarRecord | null> {
    const existing = await updateRadarRepo.get(workKey);
    if (!existing) return null;
    const next: UpdateRadarRecord = { ...existing, ...patch, updatedAt: Date.now() };
    // 关掉自动下载不追溯已建任务：删用户已经排上的下载是破坏性操作，界面里该由他自己删
    await updateRadarRepo.save(next);
    appEvents.emit('update-radar:changed', { id: workKey });
    return next;
  },

  /**
   * 取消追更：删行，并把它发出去过的系统通知一并撤掉。
   *
   * 通知 id 由「作品键 + 集号」推导（`radarReminderId`），所以事件里那几条新集记录足够复原，
   * 不需要额外存一份原生 id 数组。已入队的下载任务保留：那是用户已经拿到的东西。
   */
  async untrack(workKey: string): Promise<{ removed: boolean; canceled: number }> {
    const existing = await updateRadarRepo.get(workKey);
    if (!existing) return { removed: false, canceled: 0 };
    const ids = existing.events.flatMap((event) =>
      event.kind === 'new-episodes' && event.episode !== null ? [nativeIdOf(radarReminderId(workKey, event.episode))] : [],
    );
    await updateRadarRepo.remove(workKey);
    const { canceled } = await notificationScheduler.cancel(ids);
    appEvents.emit('update-radar:changed', { id: workKey });
    return { removed: true, canceled };
  },

  /**
   * 进页时调用：把当前所有未读新集事件标记为已读（红点消失的口径只有这一处）。
   *
   * `seenAt` 取调用时刻，因此「看页面期间到的更新」也会被算作已读——红点是「这条我看过了」，
   * 不是「此刻还有没有新集」。
   */
  async markSeen(): Promise<number> {
    const now = Date.now();
    const rows = await updateRadarRepo.list();
    let touched = 0;
    for (const row of rows) {
      if (row.seenAt !== null && row.updatedAt <= row.seenAt) continue;
      await updateRadarRepo.save({ ...row, seenAt: now });
      touched += 1;
    }
    if (touched > 0) appEvents.emit('update-radar:changed', { id: null });
    return touched;
  },

  /**
   * 检查一部作品。
   *
   * 更新判定：`最大集号 > lastKnownEpisode`。首次追更（`lastKnownEpisode === null`）只写基线，
   * 既不通知也不自动下载——把整部剧当「更新」是纯噪音。
   * 全部源失败（`episodes` 为空）记 `failed`，`lastKnownEpisode` 原地不动，
   * 这样源抖动不会被读成「删集」或「更新」。
   */
  async checkOne(workKey: string, options: RadarCheckOptions = {}): Promise<RadarCheckResult> {
    const record = await updateRadarRepo.get(workKey);
    if (!record) return resultOf(workKey, 'failed', '记录已不存在');
    const now = Date.now();
    if (!record.enabled) return resultOf(workKey, 'skipped-disabled', '已关闭自动检查');
    if (options.force !== true && now < record.nextCheckAt) {
      return resultOf(workKey, 'skipped-ttl', null);
    }
    if (!isOnline()) {
      await updateRadarRepo.save({
        ...record,
        nextCheckAt: now + RADAR_BUSY_RETRY_MS,
        lastCheckedAt: now,
        lastError: '离线，本轮未发起请求',
        updatedAt: now,
      });
      appEvents.emit('update-radar:changed', { id: workKey });
      return resultOf(workKey, 'skipped-offline', '离线');
    }
    const reason = await yieldReason();
    if (reason !== null) {
      await updateRadarRepo.save({ ...record, nextCheckAt: now + RADAR_BUSY_RETRY_MS, updatedAt: now });
      appEvents.emit('update-radar:changed', { id: workKey });
      return resultOf(workKey, 'skipped-busy', reason);
    }

    // 后台侧路给前台留余量：源数与每源比对条数都收到最小档（默认是 6 源 × 2 条）
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RADAR_WORK_TIMEOUT_MS);
    const onOuterAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onOuterAbort);
    let aggregate: UnifiedEpisodeAggregate;
    try {
      aggregate = await unifiedEpisodeService.getUnifiedEpisodes(record.mediaId ?? '', record.title, {
        year: record.year,
        force: true,
        signal: controller.signal,
        maxSources: RADAR_MAX_SOURCES,
        detailLimit: RADAR_DETAIL_LIMIT,
      });
    } catch (error) {
      logger.debug('更新雷达单作品检查失败', workKey, error);
      const detail = causeOf(error);
      await updateRadarRepo.save({
        ...record,
        nextCheckAt: nextCheckAtOf(now, 'failed'),
        lastCheckedAt: now,
        lastError: detail,
        updatedAt: now,
      });
      appEvents.emit('update-radar:changed', { id: workKey });
      return resultOf(workKey, 'failed', detail);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onOuterAbort);
    }

    const { maxEpisode, sourceIds } = readAggregate(aggregate);
    const base: Pick<
      UpdateRadarRecord,
      'sourceIds' | 'lastFingerprint' | 'lastCheckedAt' | 'lastError' | 'mediaId' | 'updatedAt'
    > = {
      sourceIds: [...sourceIds].sort(),
      lastFingerprint: maxEpisode === null ? record.lastFingerprint : fingerprintOf(record.season, maxEpisode, sourceIds),
      lastCheckedAt: now,
      lastError: maxEpisode === null ? '所有源都没有返回集数' : null,
      // 聚合命中了别的条目（同名换源）时跟着走，否则点进去还是老那一条
      mediaId: aggregate.episodes[0]?.sources[0]?.item.id ?? record.mediaId,
      updatedAt: now,
    };
    if (maxEpisode === null) {
      // 一次空结果不是「更新」也不是「删集」：只记 `lastError` 与退避，不进事件流
      await updateRadarRepo.save({ ...record, ...base, nextCheckAt: now + RADAR_ERROR_RETRY_MS });
      appEvents.emit('update-radar:changed', { id: workKey });
      return resultOf(workKey, 'failed', '所有源都没有返回集数');
    }

    const previous = record.lastKnownEpisode;
    if (previous === null) {
      await updateRadarRepo.save({
        ...record,
        ...base,
        lastKnownEpisode: maxEpisode,
        nextCheckAt: nextCheckAtOf(now, 'baseline'),
        events: pushEvents(record.events, {
          at: now,
          kind: 'no-change',
          episode: maxEpisode,
          text: `已记录基线：更新至第 ${maxEpisode} 集`,
          batchId: null,
        }),
      });
      appEvents.emit('update-radar:changed', { id: workKey });
      return { ...resultOf(workKey, 'baseline'), episode: maxEpisode };
    }
    if (maxEpisode <= previous) {
      // 例行「没新集」不进事件流：每 12 小时一条无变化，20 条窗口十天就把真正的更新记录挤了出去，
      // 而取消追更撤回通知、卡片红点都靠那些 `new-episodes` 记录复原
      await updateRadarRepo.save({ ...record, ...base, nextCheckAt: nextCheckAtOf(now, 'no-change') });
      appEvents.emit('update-radar:changed', { id: workKey });
      return { ...resultOf(workKey, 'no-change'), episode: maxEpisode };
    }

    const added = maxEpisode - previous;
    const notified = record.notify ? await episodeRadarService.notifyNewEpisodes(record, maxEpisode, added) : false;
    let batchId: string | null = null;
    let downloadNote = '';
    if (record.autoDownload) {
      batchId = await episodeRadarService.enqueueNewEpisodes(record, aggregate, previous, controller.signal);
      downloadNote = batchId ? '，已自动加入下载' : '，自动下载未成功';
    }
    await updateRadarRepo.save({
      ...record,
      ...base,
      lastKnownEpisode: maxEpisode,
      nextCheckAt: nextCheckAtOf(now, 'updated'),
      events: pushEvents(record.events, {
        at: now,
        kind: 'new-episodes',
        episode: maxEpisode,
        text: `更新 ${added} 集（至第 ${maxEpisode} 集）${downloadNote}`,
        batchId,
      }),
    });
    appEvents.emit('update-radar:changed', { id: workKey });
    return {
      ...resultOf(workKey, 'updated'),
      episode: maxEpisode,
      added,
      notified,
      batchId,
    };
  },

  /**
   * 发一条「有更新」系统通知。返回是否真的交出去。
   *
   * 通知 id 由作品键 + 集号推导，所以第二轮检查到同一集号时是**替换**而不是追加——
   * 这是「同一剧重复检查不重复通知」的实现手段，不靠额外记状态。
   * 权限被拒时返回 false，事件与页内红点照写（验收口径：拒绝授权仍有页内提示）。
   * 非原生侧同样返回 false：`ensurePermission` 在没有本地通知通道时答 `unsupported`，
   * 雷达不再自己判一次端——MX-01 要收敛的正是「界面层复述桥层的答案」。
   */
  async notifyNewEpisodes(record: UpdateRadarRecord, episode: number, added: number): Promise<boolean> {
    try {
      const permission = await notificationScheduler.ensurePermission();
      if (permission !== 'granted') return false;
      return await notificationScheduler.notifyNow({
        id: nativeIdOf(radarReminderId(record.workKey, episode)),
        title: `《${record.title}》更新了`,
        body: added > 1 ? `新增 ${added} 集，已更新至第 ${episode} 集` : `第 ${episode} 集可看`,
        channelId: REMINDER_CHANNEL_ID,
        group: 'update-radar',
      });
    } catch (error) {
      logger.debug('更新雷达通知发送失败（静默）', record.workKey, error);
      return false;
    }
  },

  /**
   * 把新集排进下载队列，返回批次 id（没排上就 null）。
   *
   * 只排「比基线新」的那几集，且一次最多 `RADAR_AUTO_DOWNLOAD_MAX` 集：一次更新二十集的
   * 长篇不能把队列灌满，把用户正在排队的东西挤掉。
   * WiFi 闸门不在这里做——`download.wifiOnly` 由下载引擎统一执法（`enforceWifiOnlyOnCellular`），
   * 重复实现一遍只会得到两套口径。
   */
  async enqueueNewEpisodes(
    record: UpdateRadarRecord,
    aggregate: UnifiedEpisodeAggregate,
    previous: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const fresh = aggregate.episodes
      .filter((episode) => episode.number > previous)
      .sort((a, b) => a.number - b.number)
      .slice(0, RADAR_AUTO_DOWNLOAD_MAX);
    const refs = fresh
      .map((episode) => episode.sources[0])
      .filter((ref): ref is NonNullable<typeof ref> => Boolean(ref?.episodeId && ref?.item?.id));
    if (refs.length === 0) return null;
    const mediaId = refs[0].item.id;
    try {
      const { inputs, failed } = await libraryService.toDownloadInputs({
        mediaId,
        episodeIds: refs.map((ref) => ref.episodeId),
        signal,
      });
      if (inputs.length === 0) {
        logger.debug('更新雷达自动下载取不到下载输入', record.workKey, failed.length);
        return null;
      }
      // 清晰度档位不传：自动下载跟随全局默认，雷达不自作主张挑档
      const batch = await downloadService.createBatch(inputs);
      return batch.created.length > 0 ? batch.batchId : null;
    } catch (error) {
      logger.debug('更新雷达自动下载入队失败（静默）', record.workKey, error);
      return null;
    }
  },

  /**
   * 一轮检查（启动 / 回前台 / 进页）。并发 ≤ `RADAR_CONCURRENCY` 部作品，在途合并不并发两轮。
   *
   * 闸门先落再执行：两次连续回前台只会跑一趟；失败也不回退闸门，否则每次切前台都重试，
   * 后台侧路就会变成请求风暴（与订阅自动刷新同一套取舍）。
   * 让路判定在**每部作品发起前**重读一次——一轮可能有好几部，起播恰好发生在中途时不能让后面的继续打源。
   */
  async checkDue(trigger: RadarTrigger, options: { force?: boolean } = {}): Promise<RadarRoundResult> {
    const empty: RadarRoundResult = { checked: 0, updated: 0, failed: 0, deferred: 0, skipped: null, results: [] };
    if (radarRoundInFlight) {
      logger.debug('更新雷达并入在途轮次', trigger);
      return { ...(await radarRoundInFlight), skipped: 'inflight' };
    }
    const run = (async (): Promise<RadarRoundResult> => {
      const rows = await updateRadarRepo.list();
      if (rows.length === 0) return { ...empty, skipped: 'empty' };
      if (!isOnline()) {
        return { ...empty, deferred: rows.length, skipped: 'offline' };
      }
      const now = Date.now();
      const due = options.force === true ? rows : await updateRadarRepo.listDue(now, rows.length);
      if (due.length === 0) return { ...empty, deferred: rows.length - due.length, skipped: 'ttl' };
      let roundYield: string | null = await yieldReason();
      if (roundYield !== null) {
        logger.debug('更新雷达本轮让路', trigger, roundYield);
        return { ...empty, deferred: due.length, skipped: 'busy' };
      }
      const results: RadarCheckResult[] = [];
      let cursor = 0;
      let stopped = false;
      await Promise.all(
        Array.from({ length: Math.min(RADAR_CONCURRENCY, due.length) }, async () => {
          while (cursor < due.length && !stopped) {
            const record = due[cursor];
            cursor += 1;
            if (!record) break;
            const result = await episodeRadarService.checkOne(record.workKey, options);
            results.push(result);
            // 让路原因一出现就收手：剩下的留给下次触发，别把爬虫池占满
            roundYield = await yieldReason();
            if (roundYield !== null) stopped = true;
          }
        }),
      );
      return {
        checked: results.filter((r) => r.outcome !== 'skipped-ttl' && r.outcome !== 'skipped-disabled').length,
        updated: results.filter((r) => r.outcome === 'updated').length,
        failed: results.filter((r) => r.outcome === 'failed').length,
        deferred: rows.length - results.length,
        skipped: roundYield !== null ? 'busy' : null,
        results,
      };
    })().finally(() => {
      if (radarRoundInFlight === run) radarRoundInFlight = null;
    });
    radarRoundInFlight = run;
    return run;
  },

  /**
   * 接线「回前台补一次检查」。启动触发由 `bootstrap` 直接调 `checkDue('startup')`。
   *
   * 只注册一次（重复调用返回同一个 unbind），返回取消订阅函数——测试与热更新必须能摘掉它，
   * 否则 `lifecycleGuards` 那条守卫会红。
   */
  bindLifecycle(): () => void {
    if (radarUnbind) return radarUnbind;
    lastAppState = null;
    const unbindBase = onAppStateChange((state: AppLifecycleState) => {
      if (state === lastAppState) return;
      lastAppState = state;
      if (state !== 'active') return;
      void episodeRadarService.checkDue('resume');
    });
    const unbind = (): void => {
      unbindBase();
      lastAppState = null;
      if (radarUnbind === unbind) radarUnbind = null;
    };
    radarUnbind = unbind;
    return unbind;
  },

  /** 测试辅助：摘掉生命周期订阅（在途轮次由各自的 finally 收口） */
  __resetRadarState(): void {
    const unbind = radarUnbind;
    radarUnbind = null;
    lastAppState = null;
    unbind?.();
  },
};
