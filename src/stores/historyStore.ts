/**
 * 观看历史 Store（API-14）
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

import { historyService } from '@/services/historyService';
import { appEvents } from '@/services/events';
import { workHistoryService } from '@/services/workHistoryService';
import { resolveLatestPlaybackProgress, resolvePlaybackProgress } from '@/services/crossSourceProgressMatch';
import type { PlaybackProgressMatch, PlaybackProgressTarget } from '@/services/crossSourceProgressMatch';
import { toErrorShape } from '@/shared/errors';
import { historyIdOf } from '@/shared/id';
import type { AppErrorShape, HistoryRecord, LoadState, SaveProgressInput, WorkHistoryRecord } from '@/types';

export const useHistoryStore = defineStore('history', () => {
  const items = ref<HistoryRecord[]>([]);
  const continueWatching = ref<HistoryRecord[]>([]);
  /** HI-01：作品级投影的卡面（历史页专用；`items` 原样保留，首页「继续观看」不切——决策 W5） */
  const works = ref<WorkHistoryRecord[]>([]);
  const state = ref<LoadState>('idle');
  const error = ref<AppErrorShape | null>(null);

  let unsubscribe: (() => void) | null = null;
  /**
   * 在飞的刷新。
   *
   * 事件风暴（连续删除、并发落库）会连着发多个 `history:changed`，每个都要求重读全量。
   * 合并成一次读取；读完后若有折叠进来的调用，说明可能撞上了本轮事务快照之前的写，
   * 再补读一次——宁多多读一轮，也不漏掉写入。
   */
  let running: Promise<void> | null = null;
  let rerunRequested = false;
  /** 订阅在 emit 当时发起的那次刷新，供写完的 `save`/`remove` 直接等它 */
  let eventRefresh: Promise<void> | null = null;

  async function read(): Promise<void> {
    try {
      const { items: all, continueWatching: pending } = await historyService.listWithContinueWatching();
      items.value = all;
      continueWatching.value = pending;
      state.value = all.length === 0 ? 'empty' : 'success';
    } catch (e) {
      error.value = toErrorShape(e, 'E_DB');
      state.value = 'error';
    }
  }

  async function refresh(): Promise<void> {
    if (running) {
      rerunRequested = true;
      return running;
    }
    running = (async () => {
      do {
        rerunRequested = false;
        await read();
      } while (rerunRequested);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  /**
   * 等「本次写入之后」发起的刷新。
   *
   * 服务的写方法都是「落库 → 同步 emit `history:changed`」，订阅方已经发起了本轮唯一的
   * 读取，这里等它即可；此前 `save`/`remove` 又各自 `await refresh()`，于是播放期每次
   * 进度落库都要读两遍全量（500 条，每条都带 `mediaSnapshot`）。
   * 没有订阅（没调用过 `load()`）时退回自己读一次。
   */
  async function awaitPostWriteRefresh(): Promise<void> {
    const started = eventRefresh;
    eventRefresh = null;
    await (started ?? refresh());
  }

  async function load(): Promise<void> {
    state.value = 'loading';
    error.value = null;
    await refresh();
    if (!unsubscribe) {
      unsubscribe = appEvents.on('history:changed', () => {
        eventRefresh = refresh();
      });
    }
  }

  let worksUnsubscribe: (() => void) | null = null;
  let worksRunning: Promise<void> | null = null;
  let worksRerunRequested = false;
  /** 本会话是否已经补建过一次（`loadWorks` 只在第一次真正扫） */
  let worksEnsured = false;

  async function readWorks(): Promise<void> {
    try {
      works.value = await workHistoryService.listWorks();
    } catch {
      // 投影是派生表：读不到就维持上一次的样子，不该把历史页整页判成错误态
    }
  }

  /** 与 `refresh()` 同一套合并策略：播放期每 10s 一次写穿会连着发事件，只读一轮 */
  async function refreshWorks(): Promise<void> {
    if (worksRunning) {
      worksRerunRequested = true;
      return worksRunning;
    }
    worksRunning = (async () => {
      do {
        worksRerunRequested = false;
        await readWorks();
      } while (worksRerunRequested);
    })().finally(() => {
      worksRunning = null;
    });
    return worksRunning;
  }

  /**
   * 历史页的入口（只有它调，首页那类 `load()` 不碰投影）。
   *
   * 先过一次带闸门的补建再读：开机那道 `initWorkHistoryProjection` 是不 await 的，用户可能比它
   * 先走到这一页，那时表还是空的，页面会显示「还没有观看记录」。闸门让这一次补建几乎免费
   * （事实面没有更新的行就整段跳过），一个会话只补一次，之后的更新全靠写穿事件。
   */
  async function loadWorks(): Promise<void> {
    if (!worksEnsured) {
      worksEnsured = true;
      // 补建失败不改写页面的错误态：接着读，读到什么算什么，下一次开机还会再补
      await workHistoryService.rebuild().catch(() => undefined);
    }
    await refreshWorks();
    if (!worksUnsubscribe) {
      worksUnsubscribe = appEvents.on('work-history:changed', () => {
        void refreshWorks();
      });
    }
  }

  async function save(input: SaveProgressInput): Promise<HistoryRecord> {
    const record = await historyService.saveProgress(input);
    await awaitPostWriteRefresh();
    return record;
  }

  async function remove(id: string): Promise<void> {
    await historyService.remove(id);
    await awaitPostWriteRefresh();
  }

  async function clear(): Promise<void> {
    await historyService.clear();
    items.value = [];
    continueWatching.value = [];
    // HI-01 决策 W4：清空是三面一起清（服务层里连着投影表与重建标记），这里跟着落地
    works.value = [];
    state.value = 'empty';
  }

  function progressOf(sourceId: string, mediaId: string): HistoryRecord | null {
    const id = historyIdOf(sourceId, mediaId);
    return items.value.find((record) => record.id === id) ?? null;
  }

  /** 当前源精确续播优先；无精确记录时再解析其他源的同季同集候选。 */
  function resolveProgress(target: PlaybackProgressTarget): Promise<PlaybackProgressMatch | null> {
    return resolvePlaybackProgress(target, items.value);
  }

  function resolveLatestProgress(target: PlaybackProgressTarget): Promise<PlaybackProgressMatch | null> {
    return resolveLatestPlaybackProgress(target, items.value);
  }

  function $dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
    worksUnsubscribe?.();
    worksUnsubscribe = null;
    worksEnsured = false;
  }

  return {
    items,
    continueWatching,
    works,
    state,
    error,
    load,
    loadWorks,
    refreshWorks,
    save,
    remove,
    clear,
    progressOf,
    resolveProgress,
    resolveLatestProgress,
    $dispose,
  };
});

export type HistoryStore = ReturnType<typeof useHistoryStore>;
