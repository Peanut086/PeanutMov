/**
 * MX-01 批次 A：能力探测的启动装配（冷启动一遍 + 回前台重探，决策 U3）
 *
 * 要钉住的是「什么时候探」这一件事，三条与 `initLocalRoots` 同型：
 * 1. 冷启动探一遍，让首屏消费者（源卡片的 appOnly 角标）尽快拿到结论；
 * 2. 回前台再探——桥会随 App 升级出现或消失，读数停在安装那一刻就等于重新把容器当能力；
 * 3. 不挂常驻定时器：探测要摸原生桥，代价不该由后台轮询长期付。
 *
 * 只 spy 注册表的 `init` / `refresh`，不碰原生桥——逐项探针的分岔由
 * `tests/unit/capabilityService.spec.ts` 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listenerCount, resetLifecycleState } from '@/native/appLifecycle';
import { capabilityService } from '@/services/capabilityService';
import { __resetCapabilitiesBinding, initCapabilities } from '@/stores/bootstrap';

/** 让 fire-and-forget 的动态 import 与探测链路落地 */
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

let initProbe: ReturnType<typeof vi.spyOn>;
let refreshProbe: ReturnType<typeof vi.spyOn>;
let listenersBefore = 0;

beforeEach(() => {
  resetLifecycleState();
  __resetCapabilitiesBinding();
  capabilityService.__clear();
  listenersBefore = listenerCount().state;
  initProbe = vi.spyOn(capabilityService, 'init').mockResolvedValue(undefined);
  refreshProbe = vi.spyOn(capabilityService, 'refresh').mockResolvedValue(undefined);
  // 每个用例自己从 0 数起：`vi.spyOn` 对同一方法重复打桩会复用那个 spy
  initProbe.mockClear();
  refreshProbe.mockClear();
  vi.spyOn(globalThis, 'setInterval').mockClear();
});

describe('initCapabilities', () => {
  it('冷启动探一遍，且没有为此挂上常驻定时器', async () => {
    initCapabilities();
    await flush();

    expect(initProbe).toHaveBeenCalledTimes(1);
    expect(refreshProbe).not.toHaveBeenCalled();
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(listenerCount().state - listenersBefore).toBe(1);
  });

  it('回前台重探一遍，进后台本身不打桥', async () => {
    initCapabilities();
    await flush();
    initProbe.mockClear();
    refreshProbe.mockClear();

    emitVisibility('hidden');
    await flush();
    expect(refreshProbe).not.toHaveBeenCalled();

    emitVisibility('visible');
    await flush();
    expect(refreshProbe).toHaveBeenCalledTimes(1);
  });

  it('重复装配不叠第二份监听（启动路径被重入时只探一遍）', async () => {
    initCapabilities();
    initCapabilities();
    await flush();

    expect(initProbe).toHaveBeenCalledTimes(1);
    expect(listenerCount().state - listenersBefore).toBe(1);

    emitVisibility('hidden');
    emitVisibility('visible');
    await flush();
    expect(refreshProbe).toHaveBeenCalledTimes(1);
  });

  it('同一状态连续重复上报只探一次（Web 的 pageshow 与 visibilitychange 会连着发 active）', async () => {
    initCapabilities();
    await flush();
    refreshProbe.mockClear();

    // 装配后还没报过任何状态，第一次 visible 是「null → active」的翻转，该探
    emitVisibility('visible');
    await flush();
    expect(refreshProbe).toHaveBeenCalledTimes(1);

    emitVisibility('visible');
    window.dispatchEvent(new Event('pageshow'));
    await flush();
    expect(refreshProbe).toHaveBeenCalledTimes(1);

    emitVisibility('hidden');
    emitVisibility('visible');
    await flush();
    expect(refreshProbe).toHaveBeenCalledTimes(2);
  });
});
