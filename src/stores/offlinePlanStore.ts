/**
 * 离线片单 Store（F04）
 *
 * 一面镜子，不是缓存：只握台账行。进度与完成度都不在这里另存一份——
 * `offlinePlanService.listPlans()` 每次按 `downloads` 现算状态，这里再抄一遍就是第二个真相源，
 * 而下载任务被用户单独取消时这份抄件没人负责更新。
 *
 * 两条口径沿用 `collectionStore`：
 * 1. **写一律走服务，刷新走事件**。服务的每个写方法落库后同步 emit `offline-plans:changed`，
 *    订阅会发起本轮唯一的重取；写完自己再读一遍等于每写一次读两遍。没订阅过时退回自己读。
 * 2. **只认最后一次读取**（`seq` 闸门）。连续删除会连着发事件，两次全量读的完成顺序不确定，
 *    晚到的旧快照会把刚删掉的行盖回列表里。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

import { appEvents } from '@/services/events';
import { offlinePlanService } from '@/services/offlinePlanService';
import { toErrorShape } from '@/shared/errors';
import type {
  AppErrorShape,
  LoadState,
  OfflinePlanConfirmResult,
  OfflinePlanDraft,
  OfflinePlanRecord,
} from '@/types';

export const useOfflinePlanStore = defineStore('offlinePlan', () => {
  const plans = ref<OfflinePlanRecord[]>([]);
  const state = ref<LoadState>('idle');
  const error = ref<AppErrorShape | null>(null);

  let unsubscribe: (() => void) | null = null;
  /** 订阅在 emit 当时发起的那次刷新，供写完的包装方法直接等它 */
  let eventRefresh: Promise<void> | null = null;
  let seq = 0;

  async function read(): Promise<void> {
    const mine = ++seq;
    try {
      const rows = await offlinePlanService.listPlans();
      if (mine !== seq) return;
      plans.value = rows;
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
    // 载荷里的 id 在这面镜子上用不上：台账是整表倒序读，任何一行变动都可能换位置
    unsubscribe = appEvents.on('offline-plans:changed', () => {
      eventRefresh = read();
    });
  }

  async function load(): Promise<void> {
    state.value = 'loading';
    error.value = null;
    await read();
    subscribeOnce();
  }

  /**
   * 生成后落一张未入队的行。
   *
   * 「生成 ≠ 入队」不等于「生成不留痕」：用户算完就关面板，第二天还想从台账点入队，
   * 所以这一步必须落库；而它不建任何下载任务（任务只在 `confirm` 里产生）。
   */
  async function save(draft: OfflinePlanDraft): Promise<OfflinePlanRecord> {
    const record = await offlinePlanService.savePlan(draft);
    await awaitPostWriteRefresh();
    return record;
  }

  /** 确认入队：结果原样交给调用方处置（`rejected` 的集数与原因都要念给用户） */
  async function confirm(
    planId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<OfflinePlanConfirmResult> {
    const result = await offlinePlanService.confirmPlan(planId, options);
    await awaitPostWriteRefresh();
    return result;
  }

  async function remove(planId: string): Promise<void> {
    await offlinePlanService.deletePlan(planId);
    await awaitPostWriteRefresh();
  }

  function $dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
    eventRefresh = null;
    seq += 1;
    plans.value = [];
    state.value = 'idle';
    error.value = null;
  }

  return { plans, state, error, load, read, save, confirm, remove, $dispose };
});

export type OfflinePlanStore = ReturnType<typeof useOfflinePlanStore>;
