/**
 * 更新雷达 Store（F01）
 *
 * 与 `offlinePlanStore` 同形：一面镜子，只握台账行。新集读数、事件流、未读红点全在
 * `updateRadar` 那一张表里，由 `episodeRadarService` 落库后 emit `update-radar:changed`；
 * 这里再抄一份就是第二个真相源——检查是后台发起的，抄件没人负责更新。
 *
 * 两条口径沿用 `collectionStore` / `offlinePlanStore`：
 * 1. **写一律走服务，刷新走事件**，写完等订阅那一趟重取；没订阅过时才自己读。
 * 2. **只认最后一次读取**（`seq` 闸门）：连续取消追会连着发事件，晚到的旧快照会把已删的行盖回来。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

import { appEvents } from '@/services/events';
import { episodeRadarService, type RadarTrigger } from '@/services/episodeRadarService';
import { toErrorShape } from '@/shared/errors';
import type { AppErrorShape, LoadState, RadarCheckResult, RadarRoundResult, RadarTrackInput, UpdateRadarRecord } from '@/types';

export const useUpdateRadarStore = defineStore('updateRadar', () => {
  const records = ref<UpdateRadarRecord[]>([]);
  const state = ref<LoadState>('idle');
  const error = ref<AppErrorShape | null>(null);
  /** 一轮检查是否在飞（页面用它禁用按钮并显示「检查中」） */
  const checking = ref(false);
  const lastRound = ref<RadarRoundResult | null>(null);

  let unsubscribe: (() => void) | null = null;
  let eventRefresh: Promise<void> | null = null;
  let seq = 0;

  async function read(): Promise<void> {
    const mine = ++seq;
    try {
      const rows = await episodeRadarService.listRecords();
      if (mine !== seq) return;
      records.value = rows;
      state.value = rows.length === 0 ? 'empty' : 'success';
      error.value = null;
    } catch (e) {
      if (mine !== seq) return;
      error.value = toErrorShape(e, 'E_DB');
      state.value = 'error';
    }
  }

  async function awaitPostWriteRefresh(): Promise<void> {
    const started = eventRefresh;
    eventRefresh = null;
    await (started ?? read());
  }

  function subscribeOnce(): void {
    if (unsubscribe) return;
    // 载荷里的 id 用不上：列表按更新时间倒序，任何一行变动都可能换位置
    unsubscribe = appEvents.on('update-radar:changed', () => {
      eventRefresh = read();
    });
  }

  async function load(): Promise<void> {
    state.value = 'loading';
    error.value = null;
    await read();
    subscribeOnce();
  }

  async function track(input: RadarTrackInput): Promise<UpdateRadarRecord> {
    const record = await episodeRadarService.track(input);
    await awaitPostWriteRefresh();
    return record;
  }

  async function untrack(workKey: string): Promise<{ removed: boolean; canceled: number }> {
    const result = await episodeRadarService.untrack(workKey);
    await awaitPostWriteRefresh();
    return result;
  }

  async function setFlags(
    workKey: string,
    patch: Partial<Pick<UpdateRadarRecord, 'enabled' | 'notify' | 'autoDownload'>>,
  ): Promise<void> {
    await episodeRadarService.setFlags(workKey, patch);
    await awaitPostWriteRefresh();
  }

  /**
   * 手动/页面触发一轮检查。服务层已做在途合并，重复点只会并入同一轮。
   * 结果里的 `skipped` 说明整轮没发起的原因（离线 / 让路 / 没到点），页面照实念。
   */
  async function check(trigger: RadarTrigger, options: { force?: boolean } = {}): Promise<RadarRoundResult> {
    checking.value = true;
    try {
      const result = await episodeRadarService.checkDue(trigger, options);
      lastRound.value = result;
      await awaitPostWriteRefresh();
      return result;
    } finally {
      checking.value = false;
    }
  }

  /**
   * 单部作品立即检查（卡片上的「立即检查」）。
   *
   * 不复用 `check`：强制整轮会把别的剧一起打到源上，而用户点的是这一张卡。
   */
  async function checkOne(workKey: string): Promise<RadarCheckResult> {
    const result = await episodeRadarService.checkOne(workKey, { force: true });
    await awaitPostWriteRefresh();
    return result;
  }

  /** 进页即清红点：未读口径只有这一处，卡片不自己算 */
  async function markSeen(): Promise<void> {
    await episodeRadarService.markSeen();
    await awaitPostWriteRefresh();
  }

  function $dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
    eventRefresh = null;
    seq += 1;
    records.value = [];
    state.value = 'idle';
    checking.value = false;
    lastRound.value = null;
    error.value = null;
  }

  return { records, state, error, checking, lastRound, load, read, track, untrack, setFlags, check, checkOne, markSeen, $dispose };
});

export type UpdateRadarStore = ReturnType<typeof useUpdateRadarStore>;
