import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appEvents } from '@/services/events';
import { AppError } from '@/shared/errors';
import type { LocalScanRun } from '@/types';

/**
 * IM-02 批次 C：扫描 Store 的订阅与错误面
 *
 * 视图不该自己订事件、也不该被服务层抛错打断（扫描是后台动作，抛到界面就是红 toast + 断链）。
 * 这里把服务整体替掉，只验三件事：事件把快照刷新到位、错误转成一行文案、同一根的操作不并发重入。
 */

const svc = vi.hoisted(() => ({
  // 服务侧的 runs 是 shallowRef，Store 读的是 .value，替身要保住这个形状
  table: {} as Record<string, LocalScanRun | null>,
  runs: { value: {} as Record<string, LocalScanRun | null> },
  get: vi.fn(),
  loadLatest: vi.fn(),
  history: vi.fn(),
  scan: vi.fn(),
  resume: vi.fn(),
  pause: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('@/services/localScanService', () => ({
  localScanService: svc,
}));

import { useScanStore } from '@/stores/scanStore';

function runOf(rootId: string, state: LocalScanRun['state']): LocalScanRun {
  return {
    id: `run-${rootId}`,
    rootId,
    generation: 1,
    state,
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: { seen: 0, written: 0, skippedByExt: 0, dirs: 0, failedDirs: 0, skippedByDepth: 0 },
    currentDir: null,
    startedAt: 1,
    updatedAt: 1,
    finishedAt: null,
    errorCode: null,
    errorMessage: null,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  svc.table = {};
  svc.runs.value = {};
  vi.clearAllMocks();
  svc.get.mockImplementation((rootId: string) => svc.table[rootId] ?? null);
  svc.loadLatest.mockImplementation(async (ids: string[]) => {
    for (const id of ids) svc.table[id] = runOf(id, 'completed');
    svc.runs.value = { ...svc.table };
    return svc.runs.value;
  });
});

afterEach(() => {
  appEvents.clear();
});

describe('useScanStore', () => {
  it('load 会订阅事件，进度与状态变化都刷新到 getters', async () => {
    const store = useScanStore();
    await store.load(['r1']);
    expect(store.runOf('r1')?.state).toBe('completed');
    expect(store.anyRunning).toBe(false);

    svc.table.r1 = runOf('r1', 'running');
    svc.runs.value = { ...svc.table };
    appEvents.emit('localScan:progress', {
      rootId: 'r1',
      runId: 'run-r1',
      state: 'running',
      stats: runOf('r1', 'running').stats,
      currentDir: 'MovieA',
    });
    expect(store.anyRunning).toBe(true);
    expect(store.isRunning('r1')).toBe(true);

    svc.table.r1 = runOf('r1', 'failed');
    svc.runs.value = { ...svc.table };
    appEvents.emit('localScan:changed', { rootId: 'r1', runId: 'run-r1', state: 'failed' });
    expect(store.anyRunning).toBe(false);
    expect(store.attentionCount).toBe(1);
  });

  it('unbind 之后事件不再影响快照节拍', async () => {
    const store = useScanStore();
    await store.load(['r1']);
    const before = store.tick;
    store.unbind();
    appEvents.emit('localScan:changed', { rootId: 'r1', runId: null, state: null });
    expect(store.tick).toBe(before);
  });

  it('操作失败转成一行文案，不把异常抛给点击', async () => {
    const store = useScanStore();
    svc.scan.mockRejectedValueOnce(new AppError('E_INVALID_STATE', '当前端暂不支持读取本地目录'));
    const out = await store.scan('r1');
    expect(out).toBeNull();
    expect(store.error).toContain('暂不支持');

    svc.scan.mockResolvedValueOnce(runOf('r1', 'running'));
    expect(await store.scan('r1')).not.toBeNull();
    expect(store.error).toBeNull();
  });

  it('一根操作在途时不受理第二根（避免按钮连点）', async () => {
    const store = useScanStore();
    const gate: { release: ((v: LocalScanRun) => void) | null } = { release: null };
    svc.pause.mockImplementationOnce(
      () => new Promise<LocalScanRun>((resolve) => { gate.release = resolve; }),
    );
    const first = store.pause('r1');
    expect(store.busyRoot).toBe('r1');
    const second = await store.cancel('r2');
    expect(second).toBeNull();
    expect(svc.cancel).not.toHaveBeenCalled();
    gate.release?.(runOf('r1', 'paused'));
    await first;
    expect(store.busyRoot).toBeNull();
  });

  it('台账查询直接透传服务层', async () => {
    const store = useScanStore();
    svc.history.mockResolvedValueOnce([runOf('r1', 'canceled')]);
    expect(await store.history('r1', 5)).toEqual([expect.objectContaining({ state: 'canceled' })]);
    expect(svc.history).toHaveBeenCalledWith('r1', 5);
  });
});
