/**
 * 本地作品投影仓储（`localWorks` store，DB v11 / HM-02B）
 *
 * 这张表是 `localFiles` 的**派生投影**：一行 = 一个目录（本批的「作品」口径，决策 U1）。
 * 因此仓储的能力面刻意很窄，三件事不提供，都在这里的注释里钉着：
 *
 * 1. **不提供 `getAll`**。投影存在的意义就是「不必把整根文件读进内存」，
 *    自己再把它按全表读回来等于把省下的那份内存原样花掉。读只有游标流 `scanWorks`，
 *    加上一个**由调用方给定有界候选集**的主键点查 `pickFor`（SE-03 批次 C）。
 * 2. **不提供单行改写**。一行里的计数、字幕、可用性全是目录内容的函数，
 *    单独改一格就会和 `localFiles` 不一致，而下一轮重建会无声覆盖——
 *    只有「整根重算并整体替换」（`replaceRoot`）这一个写入口。
 * 3. **不提供跨根操作**。重建资格、失败隔离都按根算（批次 B），
 *    一次清全库的按钮迟早会让人在半个片库上按下。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { LOCAL_WORKS_PICK_MAX, LOCAL_WORKS_REBUILD_BATCH } from '@/shared/constants';
import type { LocalWorkRecord } from '@/types';

/**
 * 写前还原成纯值：投影行由服务层在内存里算好，若调用方从响应式容器取行，
 * 结构化克隆会 DataCloneError（口径同 `localRootRepo.toStorable` / `scanRunRepo.toStorable`）。
 */
function toStorable(row: LocalWorkRecord): LocalWorkRecord {
  return { ...row };
}

async function putBatchVia(tx: CinemaTx, rows: LocalWorkRecord[]): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.localWorks);
  await Promise.all(rows.map((row) => store.put(toStorable(row))));
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.localWorks);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

async function countVia(tx: CinemaReadTx): Promise<number> {
  return tx.objectStore(STORE_NAMES.localWorks).count();
}

async function countByRootVia(tx: CinemaReadTx, rootId: string): Promise<number> {
  return tx.objectStore(STORE_NAMES.localWorks).index('by-root').count(rootId);
}

async function maxBuiltAtVia(tx: CinemaReadTx): Promise<number> {
  // 不建 by-built（见 schema.ts）：取「最近一次重建时刻」只能整表倒一遍游标。
  // 投影行数量级是「目录数」，且这只是界面副标题用的一次观测性读取，不为它升版本。
  const store = tx.objectStore(STORE_NAMES.localWorks);
  let max = 0;
  let cursor = await store.openCursor();
  while (cursor) {
    if (cursor.value.builtAt > max) max = cursor.value.builtAt;
    cursor = await cursor.continue();
  }
  return max;
}

export const localWorksRepo = {
  async get(workId: string, tx?: CinemaReadTx): Promise<LocalWorkRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.localWorks).get(workId)) ?? null;
    return withTx(['localWorks'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.localWorks).get(workId)) ?? null,
    );
  },

  /**
   * 一次事务点查一批 `workId`（BK-02 导出用，口径同 `localFileRepo.getMany`）。
   *
   * 投影行可能已经不存在（整根重扫过、目录被删），所以返回的 Map 允许比入参少——
   * 少掉的那些由调用方按「没有投影行」处理，不在仓储里替业务补默认值。
   */
  async getMany(workIds: string[]): Promise<Map<string, LocalWorkRecord>> {
    const unique = [...new Set(workIds)];
    if (unique.length === 0) return new Map();
    const rows = await withTx(['localWorks'], 'readonly', (tx) => {
      const store = tx.objectStore(STORE_NAMES.localWorks);
      return Promise.all(unique.map((id) => store.get(id)));
    });
    const out = new Map<string, LocalWorkRecord>();
    for (const row of rows) if (row) out.set(row.workId, row);
    return out;
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return countVia(tx);
    return withTx(['localWorks'], 'readonly', (inner) => countVia(inner));
  },

  /**
   * 一批 workId 的投影行（SE-03 批次 C：倒排给了候选后按主键点查，跳过全表游标）。
   *
   * 与「不提供 getAll」不矛盾：这里的上界是调用方给的**候选数**（倒排每档 `topK`），
   * 不是表的大小。超过 `LOCAL_WORKS_PICK_MAX` 的行不取，靠 `truncated` 如实回报，
   * 由调用方退回游标——宁可慢，不能说「没有」。
   */
  async pickFor(
    workIds: readonly string[],
  ): Promise<{ rows: LocalWorkRecord[]; truncated: boolean }> {
    if (workIds.length === 0) return { rows: [], truncated: false };
    const truncated = workIds.length > LOCAL_WORKS_PICK_MAX;
    const ids = truncated ? workIds.slice(0, LOCAL_WORKS_PICK_MAX) : [...workIds];
    const rows = await withTx(['localWorks'], 'readonly', async (inner) => {
      const store = inner.objectStore(STORE_NAMES.localWorks);
      return Promise.all(ids.map((id) => store.get(id)));
    });
    return { rows: rows.filter((row): row is LocalWorkRecord => Boolean(row)), truncated };
  },

  async countByRoot(rootId: string, tx?: CinemaReadTx): Promise<number> {
    if (tx) return countByRootVia(tx, rootId);
    return withTx(['localWorks'], 'readonly', (inner) => countByRootVia(inner, rootId));
  },

  /** 某根当前有没有投影行（冷启动判断「要不要补建一次」用，比数全表轻） */
  async hasAnyFor(rootId: string, tx?: CinemaReadTx): Promise<boolean> {
    return (await localWorksRepo.countByRoot(rootId, tx)) > 0;
  },

  /**
   * 整根替换：先删该根旧行，再写新行，**一个事务内完成**。
   *
   * 刻意不提供「只写不删」的口子——重建的语义是「这个根现在长这样」，
   * 留着上一轮的目录行会让界面念出已经被用户删掉的专辑。
   * 给 `tx` 就并进调用方事务（代次闸门必须与写在同一次提交里，同 `reconcileLocalFiles`）。
   * 返回删掉的旧行数。
   */
  async replaceRoot(rootId: string, rows: LocalWorkRecord[], tx?: CinemaTx): Promise<number> {
    if (tx) {
      const removed = await deleteByRootVia(tx, rootId);
      for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
        await putBatchVia(tx, rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH));
      }
      return removed;
    }
    return withTx(['localWorks'], 'readwrite', async (inner) => {
      const removed = await deleteByRootVia(inner, rootId);
      for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
        await putBatchVia(inner, rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH));
      }
      return removed;
    });
  },

  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['localWorks'], 'readwrite', (inner) => deleteByRootVia(inner, rootId));
  },

  /**
   * 流式遍历投影行。`rootId` 传 null = 整表（跨根查询），传值 = 只走该根的 `by-root` 区间。
   *
   * 与 `localFileRepo.scanEntries` 同一条纪律：**回调必须同步**。`onBatch` 里一旦 await
   * 非 IDB 的 Promise，事务会在等待期间自动提交，游标就废了——所以分类、过滤、缓冲
   * 都由调用方在自己的同步逻辑里做。`onBatch` 返回 `false` 主动收工（分页触顶时用）。
   */
  async scanWorks(
    rootId: string | null,
    onBatch: (rows: LocalWorkRecord[]) => boolean | void,
    batchSize = LOCAL_WORKS_REBUILD_BATCH,
  ): Promise<{ scanned: number; stoppedEarly: boolean }> {
    return withTx(['localWorks'], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.localWorks);
      // 分成两条 openCursor 调用而不是 `store.index() ?? store`：idb 的泛型把
      // IDBPObjectStore 与 IDBPIndex 的 openCursor 签名并成不可调用的联合
      const first = rootId
        ? await store.index('by-root').openCursor(rootId)
        : await store.openCursor();
      const buffer: LocalWorkRecord[] = [];
      let scanned = 0;
      let cursor = first;
      while (cursor) {
        buffer.push(cursor.value);
        scanned += 1;
        if (buffer.length >= batchSize) {
          if (onBatch(buffer.splice(0, buffer.length)) === false) {
            return { scanned, stoppedEarly: true };
          }
        }
        cursor = await cursor.continue();
      }
      if (buffer.length > 0 && onBatch(buffer) === false) return { scanned, stoppedEarly: true };
      return { scanned, stoppedEarly: false };
    });
  },

  /** 全库最近一次重建时刻；没有投影行时回 0（调用方按「从未重建」处理，不当时间戳用） */
  async maxBuiltAt(): Promise<number> {
    return withTx(['localWorks'], 'readonly', (inner) => maxBuiltAtVia(inner));
  },
};

export type LocalWorksRepo = typeof localWorksRepo;
