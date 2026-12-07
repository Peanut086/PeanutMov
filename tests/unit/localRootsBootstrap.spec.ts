/**
 * IM-01 批次 C：本地目录根的核验接线（冷启动 + 回前台，决策 U3）
 *
 * 要钉住的是「什么时候打探针」这一件事：
 * 1. 冷启动跑一遍 `refreshAll`，让首页/设置页一进来看到的就是本轮核验结果；
 * 2. 回前台再跑一遍——Android 没有「持久授权被撤销」的广播，探针是唯一可信判定，
 *    而用户离开再回来正是授权最可能已经变了的时候；
 * 3. 全程不挂常驻定时器：10 个根 × 每根最多 200 条枚举的代价不该由后台轮询长期付（U3）。
 *
 * 只 spy `refreshAll`，不碰 IndexedDB 与原生桥——逐根的探针分岔由
 * `tests/unit/localRootService.spec.ts` 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listenerCount, resetLifecycleState } from '@/native/appLifecycle';
import { localRootService } from '@/services/localRootService';
import { __resetLocalRootsBinding, initLocalRoots } from '@/stores/bootstrap';

/** 让 fire-and-forget 的动态 import 与探针链路落地 */
async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

function emitVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

let refreshAll: ReturnType<typeof vi.spyOn>;
let listenersBefore = 0;

beforeEach(async () => {
  resetLifecycleState();
  __resetLocalRootsBinding();
  await flush();
  listenersBefore = listenerCount().state;
  refreshAll = vi.spyOn(localRootService, 'refreshAll').mockResolvedValue([]);
  // 探针不常驻：直接盯全局函数本身，避免为一份断言引入 spy 类型标注
  vi.spyOn(globalThis, 'setInterval');
});

describe('initLocalRoots', () => {
  it('冷启动核验一遍，且没有为此挂上常驻定时器', async () => {
    initLocalRoots();
    await flush();

    expect(refreshAll).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(listenerCount().state - listenersBefore).toBe(1);
  });

  it('回前台再核验一遍，进后台本身不打探针', async () => {
    initLocalRoots();
    await flush();
    refreshAll.mockClear();

    emitVisibility('hidden');
    await flush();
    expect(refreshAll).not.toHaveBeenCalled();

    emitVisibility('visible');
    await flush();
    expect(refreshAll).toHaveBeenCalledTimes(1);
  });

  it('重复装配不叠第二份监听（启动路径被重入时只核验一遍）', async () => {
    initLocalRoots();
    initLocalRoots();
    await flush();

    expect(refreshAll).toHaveBeenCalledTimes(1);
    expect(listenerCount().state - listenersBefore).toBe(1);

    emitVisibility('hidden');
    emitVisibility('visible');
    await flush();
    expect(refreshAll).toHaveBeenCalledTimes(2);
  });
});
