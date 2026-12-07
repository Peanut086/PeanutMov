/**
 * 本地扫描台账仓储（`scanRuns` store，DB v10 / IM-02）
 *
 * 一条记录 = 「某个根的一次扫描」，含可恢复游标。这里只放读写，不放状态机：
 * 谁能写、写成什么样由 `localScanService` 决定，游标推进与文件落库必须在同一个
 * 事务里由调用方组合（见服务层说明），所以每个方法都接受可选 `tx`。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { LOCAL_SCAN_KEEP_RUNS } from '@/shared/constants';
import type { LocalScanRun, LocalScanState } from '@/types';

/** 未结束的状态：冷启动补标 `interrupted` 与「有没有在跑」都以此判定 */
export const LOCAL_SCAN_ACTIVE_STATES: readonly LocalScanState[] = ['queued', 'running', 'paused'];

/**
 * 写入前还原为纯值：`cursor.pendingDirs` 若来自响应式容器会是 Proxy，
 * 结构化克隆直接 DataCloneError（口径同 localRootRepo.toStorable）。
 */
function toStorable(run: LocalScanRun): LocalScanRun {
  return { ...run, cursor: { ...run.cursor, pendingDirs: [...run.cursor.pendingDirs] } };
}

async function saveVia(tx: CinemaTx, run: LocalScanRun): Promise<void> {
  await tx.objectStore(STORE_NAMES.scanRuns).put(toStorable(run));
}

async function latestByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalScanRun | null> {
  // by-root 的键只有 rootId，同键多条时按主键序返回，因此取回该根的 run 再按 startedAt 挑最新
  const rows = await tx.objectStore(STORE_NAMES.scanRuns).index('by-root').getAll(rootId);
  if (rows.length === 0) return null;
  return rows.reduce((a, b) => (a.startedAt >= b.startedAt ? a : b));
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalScanRun[]> {
  const rows = await tx.objectStore(STORE_NAMES.scanRuns).index('by-root').getAll(rootId);
  rows.sort((a, b) => b.startedAt - a.startedAt);
  return rows;
}

export const scanRunRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<LocalScanRun | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.scanRuns).get(id)) ?? null;
    return withTx(['scanRuns'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.scanRuns).get(id)) ?? null,
    );
  },

  async save(run: LocalScanRun, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await saveVia(tx, run);
      return;
    }
    await withTx(['scanRuns'], 'readwrite', (inner) => saveVia(inner, run));
  },

  /**
   * 某个根的台账（倒序，ScanView 的历史列表用）。
   * 给 `tx` 就并进调用方事务——扫描开新一轮时要在**同一个事务里**看到旧进行中记录并就地补标，
   * 自开事务会让补标和接管分成两次提交，中间插进来的第三个窗口就能两边都跑。
   */
  async listByRoot(rootId: string, limit?: number, tx?: CinemaReadTx): Promise<LocalScanRun[]> {
    const rows = tx
      ? await listByRootVia(tx, rootId)
      : await withTx(['scanRuns'], 'readonly', (inner) => listByRootVia(inner, rootId));
    return limit ? rows.slice(0, limit) : rows;
  },

  /** 某个根最近一次扫描（含终态）；没有则 null */
  async latestByRoot(rootId: string, tx?: CinemaReadTx): Promise<LocalScanRun | null> {
    if (tx) return latestByRootVia(tx, rootId);
    return withTx(['scanRuns'], 'readonly', (inner) => latestByRootVia(inner, rootId));
  },

  /** 全部未结束的 run（冷启动补标 interrupted、全局「有扫描在跑」判定共用） */
  async listActive(): Promise<LocalScanRun[]> {
    const rows = await withTx(['scanRuns'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.scanRuns).getAll(),
    );
    return rows
      .filter((r) => LOCAL_SCAN_ACTIVE_STATES.includes(r.state))
      .sort((a, b) => a.startedAt - b.startedAt);
  },

  /** 单个根的裁剪：保留最近 `keep` 条，返回删除条数 */
  async prune(rootId: string, keep = LOCAL_SCAN_KEEP_RUNS): Promise<number> {
    const rows = await withTx(['scanRuns'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.scanRuns).index('by-root').getAll(rootId),
    );
    rows.sort((a, b) => b.startedAt - a.startedAt);
    const doomed = rows.slice(keep);
    if (doomed.length === 0) return 0;
    await withTx(['scanRuns'], 'readwrite', (tx) =>
      Promise.all(doomed.map((r) => tx.objectStore(STORE_NAMES.scanRuns).delete(r.id))),
    );
    return doomed.length;
  },

  /** 根被移除时连带清账（与 localFiles 的 clearByRoot 同调用方事务内完成） */
  async clearByRoot(rootId: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      const store = tx.objectStore(STORE_NAMES.scanRuns);
      const keys = await store.index('by-root').getAllKeys(rootId);
      await Promise.all(keys.map((k) => store.delete(k)));
      return;
    }
    await withTx(['scanRuns'], 'readwrite', async (inner) => {
      const store = inner.objectStore(STORE_NAMES.scanRuns);
      const keys = await store.index('by-root').getAllKeys(rootId);
      await Promise.all(keys.map((k) => store.delete(k)));
    });
  },
};

export type ScanRunRepo = typeof scanRunRepo;
