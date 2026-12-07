/**
 * 本地扫描 Store（IM-02 批次 C）
 *
 * 存在的理由只有一件：**界面不该自己订事件、自己判在途**。`localScanService` 是纯逻辑 +
 * IndexedDB，响应式快照在它身上；本 Store 把它变成视图可直接用的三样东西——
 * 每根的最新一轮、"有没有在跑"、以及操作后的错误文案。
 *
 * 刻意不复制一份 run 列表：再存一份就会有"谁先更新"的双写歧义（进度事件每秒可能来好几次）。
 * 所以 getters 一律现读 `localScanService.runs`，订阅只用于触发别处刷新（`refreshedAt`）。
 */
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref } from 'vue';

import { appEvents } from '@/services/events';
import { localScanService } from '@/services/localScanService';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { LocalScanRun, LocalScanState } from '@/types';

/** 界面用得上的两档：进行中（要转圈）与可续（要给「继续」按钮） */
const RUNNING_STATES: readonly LocalScanState[] = ['queued', 'running'];

export const useScanStore = defineStore('scan', () => {
  /** 事件节拍器：订阅到进度/状态变化就 +1，视图用它做「顺带刷新别的表」的钩子 */
  const tick = ref(0);
  const busyRoot = ref<string | null>(null);
  const error = ref<string | null>(null);

  let offProgress: (() => void) | null = null;
  let offChanged: (() => void) | null = null;

  /** 订阅扫描事件。重复调用无副作用；作用域销毁时自动解绑 */
  function bind(): void {
    if (offProgress) return;
    offProgress = appEvents.on('localScan:progress', () => {
      tick.value += 1;
    });
    offChanged = appEvents.on('localScan:changed', () => {
      tick.value += 1;
    });
    onScopeDispose(() => unbind());
  }

  function unbind(): void {
    offProgress?.();
    offChanged?.();
    offProgress = null;
    offChanged = null;
  }

  /** 首屏对账：把各根最近一轮从库里读进服务快照（内存里没有时 getters 会显示空白） */
  async function load(rootIds: string[]): Promise<void> {
    bind();
    try {
      await localScanService.loadLatest(rootIds);
    } catch (e) {
      error.value = toErrorShape(e).message;
      logger.warn('读取本地扫描台账失败', e);
    }
  }

  function runOf(rootId: string): LocalScanRun | null {
    void tick.value;
    return localScanService.get(rootId);
  }

  function isRunning(rootId: string): boolean {
    const run = runOf(rootId);
    return !!run && RUNNING_STATES.includes(run.state);
  }

  /** 任意一根正在扫（首页卡片与扫描页顶栏共用） */
  const anyRunning = computed(() => {
    void tick.value;
    return Object.values(localScanService.runs.value).some(
      (run) => run && RUNNING_STATES.includes(run.state),
    );
  });

  /** 需要用户处理的轮次：失败/中断/取消都算，暂停算「可续」不算「需处理」 */
  const attentionCount = computed(() => {
    void tick.value;
    return Object.values(localScanService.runs.value).filter(
      (run) => run && (run.state === 'failed' || run.state === 'interrupted'),
    ).length;
  });

  /** 包一层错误文案：扫描是后台动作，抛到界面会变成红 toast，这里统一转成一行提示 */
  async function runAction<T>(rootId: string, action: () => Promise<T>): Promise<T | null> {
    if (busyRoot.value) return null;
    busyRoot.value = rootId;
    error.value = null;
    try {
      return await action();
    } catch (e) {
      error.value = toErrorShape(e).message;
      logger.warn('本地扫描操作失败', { rootId, error: error.value });
      return null;
    } finally {
      busyRoot.value = null;
    }
  }

  const scan = (rootId: string) => runAction(rootId, () => localScanService.scan(rootId));
  const resume = (rootId: string) => runAction(rootId, () => localScanService.resume(rootId));
  const pause = (rootId: string) => runAction(rootId, () => localScanService.pause(rootId));
  const cancel = (rootId: string) => runAction(rootId, () => localScanService.cancel(rootId));
  const history = (rootId: string, limit?: number): Promise<LocalScanRun[]> =>
    localScanService.history(rootId, limit);

  return { tick, busyRoot, error, anyRunning, attentionCount, load, runOf, isRunning, scan, resume, pause, cancel, history, bind, unbind };
});
