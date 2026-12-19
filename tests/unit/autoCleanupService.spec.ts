import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KV_KEY_AUTO_CLEANUP_UNDO } from '@/db/kvKeys';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { beginPhase, endPhase, __resetDownloadPhases } from '@/services/downloadPhaseRegistry';
import { appEvents } from '@/services/events';
import { downloadService } from '@/services/downloadService';
import { markOfflineFileInUse } from '@/services/offlineRemuxMigration';
import { settingsService } from '@/services/settingsService';
import {
  AUTO_CLEANUP_UNDO_RETENTION_MS,
  inputOfTask,
  isEpisodeDue,
  listCleanedEntries,
  restoreCleaned,
  runAutoCleanup,
} from '@/services/autoCleanupService';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { mergeFinishedLedger } from '@/shared/watchLedger';
import type { CleanupUndoEntry, DownloadTask, HistoryRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * B6 看完自动清理。
 *
 * 判定链是这里唯一真正新写的东西（删除与重建都复用 `downloadService`），所以用例围绕
 * 「什么情况下敢删」展开：到期才删、按集不按剧、拿不准一律跳过。误删的代价（用户少一集
 * 离线片，还得重下）明显高于少删一轮，因此跳过分支比删除分支更需要钉住。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
/**
 * 判定时刻取真实时钟：`listCleanedEntries` 内部用 `Date.now()` 算 7 天保留期，
 *  fixture 若用一个固定的历史时间戳，撤销台账一写进去就"已过期"，用例会在错的理由下通过。
 */
const NOW = Date.now();

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 10 * MB,
    downloadedBytes: 10 * MB,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: false,
    sink: 'filesystem',
    filePath: 'downloads/m1/m1-e1.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

function history(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: 'demo:demo:m1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    episodeTitle: '第 1 集',
    lineId: null,
    title: '士兵突击',
    posterUrl: null,
    positionSec: 0,
    durationSec: 1000,
    progress: 1,
    finished: true,
    totalEpisodes: 30,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function setCleanupDays(days: 0 | 3 | 7 | 30): Promise<void> {
  await settingsService.update({ download: { autoCleanupAfterDays: days } });
}

/** 台账读回来做断言（kv 里存的是整份数组） */
async function readUndo(): Promise<CleanupUndoEntry[]> {
  return (await kvRepo.get<CleanupUndoEntry[]>(KV_KEY_AUTO_CLEANUP_UNDO)) ?? [];
}

const removeSpy = vi.spyOn(downloadService, 'remove');
const createSpy = vi.spyOn(downloadService, 'create');

describe('B6 看完自动清理', () => {
  beforeEach(async () => {
    await resetAll();
    __resetDownloadPhases();
    // 模块级单值：用不存在的 id 覆盖掉上一个用例留下的「正在播放」标记
    markOfflineFileInUse('__none__');
    removeSpy.mockReset().mockImplementation(async (id: string) => {
      await downloadRepo.remove(id);
      return { fileLeftBehind: false };
    });
    createSpy.mockReset().mockImplementation(async (input) => ({
      task: task({ id: 're-created', mediaId: input.mediaId, episodeId: input.episodeId }),
      existed: false,
    }));
  });

  describe('纯判据', () => {
    it('到期口径是「满 N 天」：恰好整点算到期，差 1ms 不算', () => {
      expect(isEpisodeDue(NOW - 7 * DAY_MS, NOW, 7)).toBe(true);
      expect(isEpisodeDue(NOW - 7 * DAY_MS + 1, NOW, 7)).toBe(false);
      expect(isEpisodeDue(NOW, NOW, 0)).toBe(true);
    });

    it('跨源台账并表且同集取最晚时刻（重看要顺延倒计时）', () => {
      const ledger = mergeFinishedLedger([
        history({ id: 'a:demo:m1', sourceId: 'a', finishedEpisodes: { 3: NOW - 10 * DAY_MS, 4: NOW - DAY_MS } }),
        history({ id: 'b:demo:m1', sourceId: 'b', finishedEpisodes: { 3: NOW - 2 * DAY_MS } }),
        history({ id: 'c:demo:m2', sourceId: 'c', finished: false, finishedEpisodes: undefined }),
      ]);

      expect([...ledger.keys()]).toEqual(['demo:m1']);
      expect(ledger.get('demo:m1')?.get(3)).toBe(NOW - 2 * DAY_MS);
      expect(ledger.get('demo:m1')?.get(4)).toBe(NOW - DAY_MS);
      // 既没记账又没标记看完的历史行不产生空桶：调用方按 `?.get(集号)` 取值，有键反而更容易误判
      expect(ledger.has('demo:m2')).toBe(false);
    });

    it('老记录兜底：整条标记看完但没有逐集台账 → 按 updatedAt 补出最后那一集', () => {
      const ledger = mergeFinishedLedger([
        history({ finished: true, episodeNumber: 7, updatedAt: NOW - 20 * DAY_MS, finishedEpisodes: undefined }),
      ]);

      expect(ledger.get('demo:m1')?.get(7)).toBe(NOW - 20 * DAY_MS);
      // 一条旧记录只补得出「最后看的那一集」：更早看完结的集已被整剧一条记录盖掉，推不出来
      expect([...(ledger.get('demo:m1')?.keys() ?? [])]).toEqual([7]);
    });

    it('兜底条件收紧：没看完、集号为 null、时刻不是数都不补', () => {
      expect(mergeFinishedLedger([history({ finished: false })]).size).toBe(0);
      expect(mergeFinishedLedger([history({ episodeNumber: null })]).size).toBe(0);
      expect(mergeFinishedLedger([history({ updatedAt: Number.NaN })]).size).toBe(0);
    });

    it('台账已有该集时以台账为准，不被更晚的 updatedAt 顶掉', () => {
      const ledger = mergeFinishedLedger([
        history({ finishedEpisodes: { 1: NOW - 8 * DAY_MS }, episodeNumber: 1, finished: true, updatedAt: NOW }),
      ]);

      expect(ledger.get('demo:m1')?.get(1)).toBe(NOW - 8 * DAY_MS);
    });

    it('同一行里台账与兜底可以并存：记过账的集按账，没记的集按 updatedAt 补', () => {
      const ledger = mergeFinishedLedger([
        history({
          finishedEpisodes: { 2: NOW - 30 * DAY_MS },
          episodeNumber: 5,
          finished: true,
          updatedAt: NOW - 10 * DAY_MS,
        }),
      ]);

      expect(ledger.get('demo:m1')?.get(2)).toBe(NOW - 30 * DAY_MS);
      expect(ledger.get('demo:m1')?.get(5)).toBe(NOW - 10 * DAY_MS);
    });

    it('坏台账键（非数字集号 / 非数字时刻）不参与判定', () => {
      const ledger = mergeFinishedLedger([
        { mediaId: 'm', finishedEpisodes: { nan: NOW, 5: Number.NaN } as unknown as Record<number, number> },
      ]);

      expect([...(ledger.get('m')?.keys() ?? [])]).toEqual([]);
    });

    it('本地文件桥坏行与老数据（无 http 直链）不给重建入参', () => {
      expect(inputOfTask(task({ url: '' }))).toBeNull();
      expect(inputOfTask(task({ url: 'downloads/m1/m1-e1.mp4' }))).toBeNull();
      expect(inputOfTask(task({ url: 'capacitor://local/a.mp4' }))).toBeNull();
      expect(inputOfTask(task())?.url).toBe('https://cdn.example.com/a.mp4');
    });
  });

  describe('扫描与删除', () => {
    it('关闭状态（默认 0 天）完全不碰任务', async () => {
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 90 * DAY_MS } }));
      await downloadRepo.save(task());

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ enabled: false, days: 0, scanned: 0, removed: 0 });
      expect(removeSpy).not.toHaveBeenCalled();
      expect(await downloadRepo.get('task-1')).not.toBeNull();
    });

    it('到期即删：走 deleteFile、写台账、发 cleanup:auto，并落「看完自动清理」日志', async () => {
      await setCleanupDays(7);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 8 * DAY_MS } }));
      await downloadRepo.save(task());
      const events: Array<{ removed: number; freedBytes: number }> = [];
      const off = appEvents.on('cleanup:auto', (payload) => events.push(payload));
      const infoSpy = vi.spyOn(logger, 'info');

      const report = await runAutoCleanup({ nowMs: NOW });
      off();

      expect(removeSpy).toHaveBeenCalledWith('task-1', { deleteFile: true });
      expect(await downloadRepo.get('task-1')).toBeNull();
      expect(report).toMatchObject({
        enabled: true, days: 7, scanned: 1, removed: 1, skipped: 0, errored: 0, filesLeftBehind: 0,
        freedBytes: 10 * MB, pruned: 0,
      });
      expect(events).toEqual([{ removed: 1, freedBytes: 10 * MB }]);

      const [entry] = await readUndo();
      expect(entry).toMatchObject({
        taskId: 'task-1', title: '士兵突击', episodeTitle: '第 1 集',
        finishedAt: NOW - 8 * DAY_MS, removedAt: NOW, freedBytes: 10 * MB, fileDeleted: true,
      });
      expect(entry.input).toMatchObject({ sourceId: 'demo', mediaId: 'demo:m1', episodeId: 'demo:m1:e1' });
      expect(infoSpy.mock.calls.some(([msg]) => msg === '看完自动清理')).toBe(true);
      expect(infoSpy.mock.calls.find(([msg]) => msg === '看完自动清理完成')?.[1]).toMatchObject({
        days: 7, scanned: 1, removed: 1,
      });
      infoSpy.mockRestore();
    });

    it('老记录兜底真能回收：没有逐集台账但标记看完的集，到期一样被删并留下撤销记录', async () => {
      await setCleanupDays(7);
      // 模拟 B6 之前落库的行：没有 finishedEpisodes，只能靠 finished + updatedAt
      await historyRepo.save(history({ episodeNumber: 3, updatedAt: NOW - 9 * DAY_MS, finishedEpisodes: undefined }));
      await downloadRepo.save(task({ id: 'legacy', episodeId: 'demo:m1:e3', episodeNumber: 3 }));

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 1, removed: 1, freedBytes: 10 * MB });
      expect(await downloadRepo.get('legacy')).toBeNull();
      const [entry] = await readUndo();
      expect(entry.finishedAt).toBe(NOW - 9 * DAY_MS);
      expect(entry.input.episodeNumber).toBe(3);
    });

    it('老记录但没标记看完：兜底不生效，产物留着', async () => {
      await setCleanupDays(7);
      await historyRepo.save(history({
        finished: false, progress: 0.4, episodeNumber: 3, updatedAt: NOW - 9 * DAY_MS, finishedEpisodes: undefined,
      }));
      await downloadRepo.save(task({ id: 'watching', episodeId: 'demo:m1:e3', episodeNumber: 3 }));

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 1, removed: 0, skipped: 1 });
      expect(await downloadRepo.get('watching')).not.toBeNull();
      expect(await readUndo()).toEqual([]);
    });

    it('按集判定不按剧：同剧里到期的那集被删，没到期与没看完的集留着', async () => {
      await setCleanupDays(7);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 8 * DAY_MS, 2: NOW - DAY_MS } }));
      await downloadRepo.save(task({ id: 'e1', episodeId: 'demo:m1:e1', episodeNumber: 1 }));
      await downloadRepo.save(task({ id: 'e2', episodeId: 'demo:m1:e2', episodeNumber: 2 }));
      await downloadRepo.save(task({ id: 'e3', episodeId: 'demo:m1:e3', episodeNumber: 3 }));

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 3, removed: 1, skipped: 2 });
      expect(await downloadRepo.get('e1')).toBeNull();
      expect(await downloadRepo.get('e2')).not.toBeNull();
      expect(await downloadRepo.get('e3')).not.toBeNull();
    });

    it('观看进度不受影响：只删下载记录，history 行原样留着', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 4 * DAY_MS } }));
      await downloadRepo.save(task());

      await runAutoCleanup({ nowMs: NOW });

      const kept = await historyRepo.get('demo:demo:m1');
      expect(kept?.finishedEpisodes?.[1]).toBe(NOW - 4 * DAY_MS);
      expect(kept?.progress).toBe(1);
    });

    it('集号为 null 的任务不参与（无法与台账对齐，宁可不删）', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task({ episodeNumber: null }));

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 1, removed: 0, skipped: 1 });
      expect(await downloadRepo.get('task-1')).not.toBeNull();
    });

    it('正在播放与后处理中的任务跳过，等下一轮', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS, 2: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task({ id: 'playing' }));
      await downloadRepo.save(task({ id: 'post', episodeId: 'demo:m1:e2', episodeNumber: 2 }));
      markOfflineFileInUse('playing');
      // beginPhase 用真实 Date.now() 记 since，这里让判定时刻跟上
      beginPhase('post', 'postprocess', '转封装中', 600_000);
      const realNow = Date.now();

      const report = await runAutoCleanup({ nowMs: realNow });
      endPhase('post');

      expect(report).toMatchObject({ scanned: 2, removed: 0, skipped: 2 });
      expect(await downloadRepo.get('playing')).not.toBeNull();
      expect(await downloadRepo.get('post')).not.toBeNull();
    });

    it('本地文件桥坏行（无直链）跳过：删了就无法重建，留着人工处理', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task({ url: 'downloads/m1/m1-e1.mp4' }));

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 1, removed: 0, skipped: 1 });
      expect(await readUndo()).toEqual([]);
    });

    it('单条删除抛错只跳过自己：计入 errored，其余照常，整轮不抛', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS, 2: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task({ id: 'boom' }));
      await downloadRepo.save(task({ id: 'fine', episodeId: 'demo:m1:e2', episodeNumber: 2 }));
      removeSpy.mockImplementationOnce(async () => {
        throw new AppError('E_STORAGE_QUOTA', '文件正被占用');
      });
      const warnSpy = vi.spyOn(logger, 'warn');

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ scanned: 2, removed: 1, errored: 1 });
      expect(await downloadRepo.get('boom')).not.toBeNull();
      expect(await readUndo()).toHaveLength(1);
      expect(warnSpy.mock.calls.some(([msg]) => msg === '看完自动清理跳过任务')).toBe(true);
      warnSpy.mockRestore();
    });

    it('记录删了但文件没删掉：台账标 fileDeleted=false 并计入 filesLeftBehind', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task());
      removeSpy.mockResolvedValueOnce({ fileLeftBehind: true });

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ removed: 1, filesLeftBehind: 1 });
      expect((await readUndo())[0].fileDeleted).toBe(false);
    });

    it('第二轮不再命中（幂等）', async () => {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 30 * DAY_MS } }));
      await downloadRepo.save(task());

      const first = await runAutoCleanup({ nowMs: NOW });
      const second = await runAutoCleanup({ nowMs: NOW });

      expect(first.removed).toBe(1);
      expect(second).toMatchObject({ scanned: 0, removed: 0, pruned: 0 });
      expect(await readUndo()).toHaveLength(1);
    });
  });

  describe('撤销台账', () => {
    async function seedRemoved(): Promise<void> {
      await setCleanupDays(3);
      await historyRepo.save(history({ finishedEpisodes: { 1: NOW - 4 * DAY_MS } }));
      await downloadRepo.save(task());
      await runAutoCleanup({ nowMs: NOW });
    }

    it('撤销 = 按快照重新入队，并摘掉该条记录、发 downloads:changed', async () => {
      await seedRemoved();
      const changed: Array<{ id: string | null }> = [];
      const off = appEvents.on('downloads:changed', (payload) => changed.push(payload));

      const restored = await restoreCleaned('task-1');
      off();

      expect(createSpy.mock.calls[0][0]).toMatchObject({
        sourceId: 'demo', mediaId: 'demo:m1', episodeId: 'demo:m1:e1', url: 'https://cdn.example.com/a.mp4',
      });
      expect(restored.id).toBe('re-created');
      expect(changed).toEqual([{ id: 're-created' }]);
      expect(await listCleanedEntries()).toEqual([]);
    });

    it('记录已过期（或从未清过）→ E_NOT_FOUND，由 UI 说话', async () => {
      await expect(restoreCleaned('nope')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('create 抛错（源已下线）时保留台账，用户可以再试', async () => {
      await seedRemoved();
      createSpy.mockRejectedValueOnce(new AppError('E_NOT_FOUND', '源不存在'));

      await expect(restoreCleaned('task-1')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });

      expect(await listCleanedEntries()).toHaveLength(1);
    });

    it('过 7 天保留期：listCleanedEntries 不再返回，扫描时顺带剪掉并计入 pruned', async () => {
      await seedRemoved();
      await kvRepo.set(KV_KEY_AUTO_CLEANUP_UNDO, [
        ...(await readUndo()).map((entry) => ({ ...entry, removedAt: NOW - AUTO_CLEANUP_UNDO_RETENTION_MS - 1 })),
      ]);

      const report = await runAutoCleanup({ nowMs: NOW });
      const entries = await listCleanedEntries();

      expect(report.pruned).toBe(1);
      expect(entries).toEqual([]);
    });

    it('关掉开关也照样收口过期记录（关的是「要不要删」，不是「账还挂不挂」）', async () => {
      await seedRemoved();
      await kvRepo.set(KV_KEY_AUTO_CLEANUP_UNDO, [
        ...(await readUndo()).map((entry) => ({ ...entry, removedAt: NOW - AUTO_CLEANUP_UNDO_RETENTION_MS - 1 })),
      ]);
      await setCleanupDays(0);

      const report = await runAutoCleanup({ nowMs: NOW });

      expect(report).toMatchObject({ enabled: false, scanned: 0, pruned: 1 });
      expect(await readUndo()).toEqual([]);
    });

    it('手改坏的台账行逐条丢弃，不把整轮清理带崩', async () => {
      await kvRepo.set(KV_KEY_AUTO_CLEANUP_UNDO, [
        { taskId: 'ok-1', removedAt: NOW, input: { url: 'https://cdn.example.com/a.mp4' } },
        { taskId: 123, removedAt: NOW },
        { taskId: 'no-url', removedAt: NOW, input: {} },
        null,
        'string',
      ] as unknown as CleanupUndoEntry[]);

      const entries = await listCleanedEntries();

      expect(entries.map((e) => e.taskId)).toEqual(['ok-1']);
    });
  });
});
