/**
 * 观看历史服务（API-07）
 *
 * 规则：
 * - `durationSec > 0` 才写入；`positionSec` 收敛到 [0, duration]；
 * - `progress >= 0.95` 或调用方显式 `finished: true` → `finished = true`，`positionSec` 归零（下次从头）；
 * - B6：判完播的那一刻把「集号 → 时刻」写进 `finishedEpisodes` 逐集台账（整剧一条记录盖不住
 *   每集的完播状态，而「看完自动清理」要的是逐集判定）；
 * - 同一 `sourceId:mediaId` 只保留一条（主键覆盖，`createdAt` 保持不变）；
 * - HI-03 决策 U1：调用方带 `takenAt`（采样时刻）时走条件写——库内行比它新即整笔拒掉，
 *   迟到的旧采样覆盖不了新进度；不带则按落库时刻，行为与本条加入前一致；
 * - HI-01 决策 W2：`saveProgress` / `restore` / `remove` / `clear` 都在事实落库、事件发出之后才写穿作品卡投影
 *   （高频那一跳 `void` 不 await，被陈旧闸门拒掉的读数不写穿）——投影是派生表，绝不领先于真相；
 * - 上限 500 条，超出按 `updatedAt` 淘汰；
 * - 不节流（节流由 PlayerController 负责）。
 */
import { toRaw } from 'vue';

import { historyRepo, type HistorySaveOutcome } from '@/db/repositories/historyRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { appEvents } from '@/services/events';
import { settingsService } from '@/services/settingsService';
import {
  clearAllWorks,
  dropHistoryRecord,
  touchHistoryRecord,
} from '@/services/workHistoryService';
import { CONTINUE_WATCHING_LIMIT, HISTORY_MAX, PROGRESS_FINISHED_THRESHOLD } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { historyIdOf } from '@/shared/id';
import type { HistoryRecord, SaveProgressInput } from '@/types';

/** 历史那一跳的结论（HI-03 决策 V3 的 `history` 侧，供统一编排点与用例断言） */
export interface HistorySaveResult {
  record: HistoryRecord;
  outcome: HistorySaveOutcome | 'skipped_privacy';
}

export interface HistoryService {
  saveProgress(input: SaveProgressInput): Promise<HistoryRecord>;
  /** 带陈旧结论的写：统一编排点用它区分「落了库」与「被库里更新的行挡住」 */
  saveProgressWithOutcome(input: SaveProgressInput): Promise<HistorySaveResult>;
  get(sourceId: string, mediaId: string): Promise<HistoryRecord | null>;
  list(opts?: { limit?: number; offset?: number }): Promise<HistoryRecord[]>;
  listContinueWatching(limit?: number): Promise<HistoryRecord[]>;
  listWithContinueWatching(
    limit?: number,
  ): Promise<{ items: HistoryRecord[]; continueWatching: HistoryRecord[] }>;
  getSeriesProgress(
    sourceId: string,
    mediaId: string,
  ): Promise<{ episodeNumber: number | null; positionSec: number; finished: boolean } | null>;
  remove(id: string): Promise<void>;
  restore(record: HistoryRecord): Promise<void>;
  clear(): Promise<void>;
  count(): Promise<number>;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * B6：把本次完播的那一集并进逐集台账，时间戳取**最近一次**看完。
 *
 * 重看要刷新：N 天倒计时按「最后一次看完」算才符合「看完 N 天后删除」的直觉——用第一次
 * 的时间戳会导致刚看完就被删（40 天前看过、今天重看到 95%，下一轮清扫就动手）。
 * 集号为 null 的记录不参与：没有能与下载记录对齐的键，宁可不删也不按整剧推断。
 */
function mergeFinishedEpisodes(
  previous: Record<number, number> | undefined,
  episodeNumber: number | null,
  finished: boolean,
  at: number,
): Record<number, number> | undefined {
  if (!finished || episodeNumber === null || !Number.isFinite(episodeNumber)) return previous;
  return { ...(previous ?? {}), [episodeNumber]: at };
}

/**
 * 从一份历史全量里筛「继续观看」。
 *
 * 单独抽出来，是为了让 `listWithContinueWatching` 能复用同一次读取——
 * 之前 `list()` 与 `listContinueWatching()` 各扫一遍 500 条（每条都带 `mediaSnapshot`），
 * 播放期每 10s 落一次进度就要付两遍。
 */
async function pendingFrom(all: HistoryRecord[], limit: number): Promise<HistoryRecord[]> {
  const pending = all.filter(
    (record) => !record.finished && record.progress > 0.05 && record.progress < PROGRESS_FINISHED_THRESHOLD,
  );

  // 「隐藏演示内容」必须同时作用于继续观看（AC-98 / REV-24）。
  // `HistoryRecord` 不含 `isDemo`，按 mediaId 回查 `media` 表取 isDemo；
  // 媒体缓存已被清理（查不到条目）时按"非演示"处理，避免把真实历史误隐藏。
  const settings = await settingsService.get();
  if (!settings.hideDemoContent) return pending.slice(0, limit);

  // 去重后一次事务取全：此前逐条 `mediaRepo.get`，几百条待看记录就是几百个独立事务。
  const mediaIds = [...new Set(pending.map((record) => record.mediaId))];
  const rows = await mediaRepo.getMany(mediaIds);
  const demoIds = new Set(rows.filter((item) => item.isDemo).map((item) => item.id));
  return pending.filter((record) => !demoIds.has(record.mediaId)).slice(0, limit);
}

export const historyService: HistoryService = {
  async saveProgress(input: SaveProgressInput): Promise<HistoryRecord> {
    return (await this.saveProgressWithOutcome(input)).record;
  },

  async saveProgressWithOutcome(input: SaveProgressInput): Promise<HistorySaveResult> {
    // 功能扩展-9：隐私开关——暂停记录时不写入
    const settings = await settingsService.get();
    if (settings.pauseHistoryRecording) {
      // 返回一条"假记录"，不写库，让调用方以为成功（避免播放页报错）
      const id = historyIdOf(input.sourceId, input.mediaId);
      const durationSec = Number(input.durationSec);
      const position = clamp(Number(input.positionSec) || 0, 0, durationSec);
      return {
        outcome: 'skipped_privacy',
        record: {
          id,
          sourceId: input.sourceId,
          mediaId: input.mediaId,
          episodeId: input.episodeId,
          episodeNumber: input.episodeNumber,
          episodeTitle: input.episodeTitle ?? null,
          lineId: input.lineId ?? null,
          title: input.title,
          posterUrl: input.posterUrl,
          positionSec: position,
          durationSec,
          progress: durationSec > 0 ? position / durationSec : 0,
          finished: false,
          totalEpisodes: input.totalEpisodes,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          // REV-24：媒体快照
          mediaSnapshot: input.mediaSnapshot,
        },
      };
    }

    const durationSec = Number(input.durationSec);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new AppError('E_INVALID_INPUT', '时长必须大于 0');
    }
    const position = clamp(Number(input.positionSec) || 0, 0, durationSec);
    const progress = position / durationSec;
    // 播放器给了结论就以它为准：`ProgressReporter` 判完播时会把 positionSec 归零（AC-51），
    // 此时 progress = 0，只按进度反推会把「看完」写成「没开始看」。
    const finished = input.finished === true || progress >= PROGRESS_FINISHED_THRESHOLD;
    const id = historyIdOf(input.sourceId, input.mediaId);
    const existing = await historyRepo.get(id);
    /**
     * 行上的时间戳用**采样时刻**而不是落库时刻（HI-03 决策 U1，与版本表 `stampOf(takenAt)` 同口径）：
     * 两个播放器实例交错写时，落库先后是随机的，只有采样时刻能说明「哪份观察更新」。
     * 没传采样时刻的调用点（`PlayerView` 的完播/退页直写）落回 `Date.now()`，行为与本条加入前一致。
     */
    const taken = typeof input.takenAt === 'number' && Number.isFinite(input.takenAt) ? input.takenAt : Date.now();
    const now = Date.now();

    const record: HistoryRecord = {
      id,
      sourceId: input.sourceId,
      mediaId: input.mediaId,
      episodeId: input.episodeId,
      episodeNumber: input.episodeNumber,
      episodeTitle: input.episodeTitle ?? null,
      lineId: input.lineId ?? existing?.lineId ?? null,
      title: input.title,
      posterUrl: input.posterUrl,
      positionSec: finished ? 0 : position,
      durationSec,
      progress: finished ? 1 : progress,
      finished,
      totalEpisodes: input.totalEpisodes,
      createdAt: existing?.createdAt ?? now,
      updatedAt: taken,
      // REV-24：媒体快照
      mediaSnapshot: input.mediaSnapshot,
      // B6：逐集完播台账（未完播时原样带过旧值，不产生空对象）
      finishedEpisodes: mergeFinishedEpisodes(
        existing?.finishedEpisodes,
        input.episodeNumber,
        finished,
        taken,
      ),
    };

    // 单事务「读判写」：上面那次 `get` 只为拼行（`createdAt` / `lineId` / 台账合并），
    // 陈旧判定不看它——判定必须在写事务里重读，否则两次写照样会交叉。
    const outcome = await historyRepo.saveGuarded(record, input.takenAt);
    if (outcome === 'rejected_stale') {
      // 拒写不发事件（库没变），把库里那份更新的行还给调用方
      return { record: (await historyRepo.get(id)) ?? record, outcome };
    }
    appEvents.emit('history:changed', { id });
    // HI-01 写穿：不 await（每 10s 一次的落盘路径），投影内部自捕异常。
    // 排在被拒分支之后：陈旧闸门挡下的读数没进库，卡片也不该为它重算。
    void touchHistoryRecord(record);
    return { record, outcome };
  },

  async get(sourceId: string, mediaId: string): Promise<HistoryRecord | null> {
    return historyRepo.get(historyIdOf(sourceId, mediaId));
  },

  async list(opts): Promise<HistoryRecord[]> {
    const limit = Math.min(opts?.limit ?? HISTORY_MAX, HISTORY_MAX);
    const offset = Math.max(opts?.offset ?? 0, 0);
    const all = await historyRepo.listAll(limit + offset);
    return all.slice(offset, offset + limit);
  },

  async listContinueWatching(limit = CONTINUE_WATCHING_LIMIT): Promise<HistoryRecord[]> {
    return pendingFrom(await historyRepo.listAll(HISTORY_MAX), limit);
  },

  async listWithContinueWatching(
    limit = CONTINUE_WATCHING_LIMIT,
  ): Promise<{ items: HistoryRecord[]; continueWatching: HistoryRecord[] }> {
    const all = await historyRepo.listAll(HISTORY_MAX);
    return { items: all, continueWatching: await pendingFrom(all, limit) };
  },

  async getSeriesProgress(
    sourceId: string,
    mediaId: string,
  ): Promise<{ episodeNumber: number | null; positionSec: number; finished: boolean } | null> {
    const record = await this.get(sourceId, mediaId);
    if (!record) return null;
    return {
      episodeNumber: record.episodeNumber,
      positionSec: record.positionSec,
      finished: record.finished,
    };
  },

  async remove(id: string): Promise<void> {
    // HI-01：删之前先把这条捞出来。整组重算要的是「这行属于哪张卡、卡里还有哪些行」，
    // 删完再查就没了输入，卡片会一直停在被删掉的那一集。
    const record = await historyRepo.get(id);
    await historyRepo.remove(id);
    appEvents.emit('history:changed', { id });
    if (record) await dropHistoryRecord(record);
  },

  /**
   * 撤销删除：整条原样写回（含 `positionSec` / `mediaSnapshot`），不走 saveProgress 重算进度。
   * `toRaw`：视图传进来的是列表里的响应式代理，Proxy 进不了 IndexedDB。
   */
  async restore(record: HistoryRecord): Promise<void> {
    const raw = toRaw(record);
    await historyRepo.save(raw);
    appEvents.emit('history:changed', { id: record.id });
    // HI-01：撤销要连作品卡一起回——整组删除（`removeWorks`）是把三张表一起清掉的
    await touchHistoryRecord(raw);
  },

  async clear(): Promise<void> {
    await historyRepo.clear();
    appEvents.emit('history:changed', { id: null });
    // HI-01 第三面：事实表空了，投影不能留着旧卡（否则历史页清空后卡片还在）
    await clearAllWorks();
  },

  async count(): Promise<number> {
    return historyRepo.count();
  },
};

export type { HistoryService as HistoryServiceContract };
