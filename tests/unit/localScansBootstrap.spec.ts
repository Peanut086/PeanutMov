/**
 * IM-02 批次 C：本地扫描的启动装配（决策 V5）
 *
 * 要钉住的是「什么时候动台账」这一件事：
 * 1. 冷启动补标一次 `interrupted`——进程被杀时没人有机会写终态，不补标台账就永远"在跑"；
 * 2. 回后台自动停在批边界、回前台只继续"因回后台而暂停"的那些根（用户手动暂停的不代他决定）；
 * 3. 全程不挂常驻定时器（决策 U3 的口径延续到 IM-02），且补标失败只记日志不挡启动。
 *
 * 只 spy 服务层方法，状态机本身由 `tests/unit/localScanService.spec.ts` 覆盖。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listenerCount, resetLifecycleState } from '@/native/appLifecycle';
import { localScanService } from '@/services/localScanService';
import { __resetLocalScansBinding, initLocalScans } from '@/stores/bootstrap';

/** 让 fire-and-forget 的动态 import 与补标链路落地 */
async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

function emitVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

let recover: ReturnType<typeof vi.spyOn>;
let pauseForBackground: ReturnType<typeof vi.spyOn>;
let resumeFromForeground: ReturnType<typeof vi.spyOn>;
let listenersBefore = 0;

beforeEach(async () => {
  resetLifecycleState();
  __resetLocalScansBinding();
  await flush();
  listenersBefore = listenerCount().state;
  recover = vi.spyOn(localScanService, 'recoverInterrupted').mockResolvedValue(0);
  pauseForBackground = vi.spyOn(localScanService, 'pauseForBackground').mockReturnValue(undefined);
  resumeFromForeground = vi.spyOn(localScanService, 'resumeFromForeground').mockResolvedValue(undefined);
  vi.spyOn(globalThis, 'setInterval');
});

describe('initLocalScans', () => {
  it('冷启动补标一次中断态，且没为此挂上常驻定时器', async () => {
    initLocalScans();
    await flush();

    expect(recover).toHaveBeenCalledTimes(1);
    expect(globalThis.setInterval).not.toHaveBeenCalled();
    expect(listenerCount().state - listenersBefore).toBe(1);
  });

  it('进后台停在批边界，回前台续跑', async () => {
    initLocalScans();
    await flush();
    pauseForBackground.mockClear();
    resumeFromForeground.mockClear();

    emitVisibility('hidden');
    await flush();
    expect(pauseForBackground).toHaveBeenCalledTimes(1);
    expect(resumeFromForeground).not.toHaveBeenCalled();

    emitVisibility('visible');
    await flush();
    expect(resumeFromForeground).toHaveBeenCalledTimes(1);
  });

  it('重复装配不叠第二份监听（启动路径被重入时只补标一次）', async () => {
    initLocalScans();
    initLocalScans();
    await flush();

    expect(recover).toHaveBeenCalledTimes(1);
    expect(listenerCount().state - listenersBefore).toBe(1);

    emitVisibility('hidden');
    emitVisibility('visible');
    await flush();
    expect(pauseForBackground).toHaveBeenCalledTimes(1);
    expect(resumeFromForeground).toHaveBeenCalledTimes(1);
  });

  it('补标抛错只记日志，生命周期照常接上（后台暂停这条链路不能因此失效）', async () => {
    recover.mockRejectedValueOnce(new Error('db down'));
    initLocalScans();
    await flush();

    emitVisibility('hidden');
    await flush();
    expect(pauseForBackground).toHaveBeenCalledTimes(1);
  });
});
