/**
 * 扫描逐条证据仓储（`localScanIssues` store，DB v18 / IM-04 批次 B）
 *
 * 这张表只回答一个问题：**「这一轮扫到的那些问题，具体是哪几条路径」**。
 * 三条纪律决定了它的形状：
 *
 * 1. **派生数据，可整根重算**。证据来自扫描本身，重扫一遍就能再攒出来，所以它不进备份，
 *    新一轮开跑时整根清一次（`localScanService.beginRun`）——留着上一轮的失败说「本轮失败」是骗人。
 * 2. **主键不含 `runId`**。续扫会另起一轮 id，把轮次钉进键里，续扫前攒下的证据就查不到了，
 *    而那条失败仍是真的。同一路径再撞一次是覆盖写（`put` 天然幂等），只有 `runId` 这格更新。
 * 3. **它不是计数口径**。界面上的「N 条」取台账的 `skippedByExt` / `failedDirs`，本表只提供
 *    样本；受 `LOCAL_SCAN_ISSUE_CAP` 约束，触顶后不再写行，明细因此可能少于总数——
 *    这个差额由报告层的 `truncated` 说清，仓储不参与判定。
 *
 * 读只有一个口子：按根整取（一个根 ≤ 2000 行，族过滤与排序在调用方内存里做）。
 * 不建 `by-run`、也不建 `[rootId, kind]` 复合键——没有消费面（升级规则 1：索引建了删不掉）。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { LocalScanIssue, LocalScanIssueKind } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `localParseOverrideRepo.toStorable`） */
function toStorable(row: LocalScanIssue): LocalScanIssue {
  return { ...row };
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalScanIssue[]> {
  return tx.objectStore(STORE_NAMES.localScanIssues).index('by-root').getAll(rootId);
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.localScanIssues);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

/**
 * 按族清账。与 `deleteByRoot` 同形：只取这一族的键，族过滤在内存里做——
 * 一个根 ≤ `LOCAL_SCAN_ISSUE_CAP` 行，不值得为它加 `[rootId, kind]` 复合索引
 * （升级规则 1：索引建了删不掉）。
 */
async function deleteByKindVia(tx: CinemaTx, rootId: string, kind: LocalScanIssueKind): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.localScanIssues);
  const rows = await store.index('by-root').getAll(rootId);
  const doomed = rows.filter((row) => row.kind === kind);
  await Promise.all(doomed.map((row) => store.delete(row.id)));
  return doomed.length;
}

export const localScanIssueRepo = {
  /** 一个根的样本（报告与修复队列共用一次读取，族过滤在调用方做） */
  async listByRoot(rootId: string, tx?: CinemaReadTx): Promise<LocalScanIssue[]> {
    if (tx) return listByRootVia(tx, rootId);
    return withTx(['localScanIssues'], 'readonly', (inner) => listByRootVia(inner, rootId));
  },

  /**
   * 批写。**没有自开事务的重载**，这是刻意的：证据必须和「这一批的代次闸门」同事务落库，
   * 闸门已经把这一批丢掉了，事后另开事务补写就会把上一轮的失败记到本轮头上。
   */
  async putBatch(rows: LocalScanIssue[], tx: CinemaTx): Promise<void> {
    if (rows.length === 0) return;
    const store = tx.objectStore(STORE_NAMES.localScanIssues);
    await Promise.all(rows.map((row) => store.put(toStorable(row))));
  },

  /** 新一轮开跑 / 根被移除时清账（由调用方在同一事务内调用） */
  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['localScanIssues'], 'readwrite', (inner) =>
      deleteByRootVia(inner, rootId),
    );
  },

  /**
   * 只清某一族（BUG-04 批次 C）。`rematch_unmatched` 是**本轮结论**：上一轮认不出的配对，
   * 这一轮可能已经接上，留着就是拿旧答案占着修复队列。另两族是逐路径的既有事实，
   * 换轮仍然成立，所以它们只跟 `beginRun` 的整根清账走（续扫带 carry 时不清）。
   */
  async deleteByKind(rootId: string, kind: LocalScanIssueKind, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByKindVia(tx, rootId, kind);
    return withTx(['localScanIssues'], 'readwrite', (inner) =>
      deleteByKindVia(inner, rootId, kind),
    );
  },
};

export type LocalScanIssueRepo = typeof localScanIssueRepo;
