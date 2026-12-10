/**
 * 本地作品元数据仓储（`workMetadata` store，DB v12 / MD-02）
 *
 * 一行 = 「这个目录的 `.nfo` 里确实写了这些声明 + 每个字段的出处」。与 `localWorks` 分表
 * 的理由写在 `LocalWorkMetadata` 的注释里（投影行只陈述事实、且只有整根替换一个写入口）。
 *
 * 能力面刻意窄，三条规矩：
 *
 * 1. **写只有整根替换**（`replaceRoot`）。理由与 `localWorksRepo` 同源：一行的内容完全由
 *    「这一轮在该目录读到了什么」决定，单行改写下一轮会被无声覆盖。
 *    但**不删旧行的语义与投影不同**：目录没有 nfo 时本轮根本不该有这一行，整根替换天然把它清掉。
 * 2. **不提供跨根操作**。采集资格、失败隔离都按根算（沿用 HM-02B 批次 B）。
 * 3. **读侧给两种**：按 workId 集合点查（分页后的行只需自己那一格的出处）与
 *    带上限的整表流读（`year` 排序必须在排序前拿到全量元数据）。两者都不 `getAll` 无上限的表。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { LOCAL_METADATA_SCAN_CAP, LOCAL_WORKS_REBUILD_BATCH } from '@/shared/constants';
import type { LocalWorkMetadata } from '@/types';

/** 写前还原成纯值（同 `localWorksRepo.toStorable`）：`provenance` 若来自响应式容器会 DataCloneError */
function toStorable(row: LocalWorkMetadata): LocalWorkMetadata {
  return { ...row, provenance: { ...row.provenance } };
}

async function putBatchVia(tx: CinemaTx, rows: LocalWorkMetadata[]): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.workMetadata);
  await Promise.all(rows.map((row) => store.put(toStorable(row))));
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.workMetadata);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

async function countByRootVia(tx: CinemaReadTx, rootId: string): Promise<number> {
  return tx.objectStore(STORE_NAMES.workMetadata).index('by-root').count(rootId);
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalWorkMetadata[]> {
  return tx.objectStore(STORE_NAMES.workMetadata).index('by-root').getAll(rootId);
}

/** 按 workId 点查（一次事务，不逐条开事务）：读不到的键直接不出现在结果里 */
async function pickVia(tx: CinemaReadTx, workIds: string[]): Promise<LocalWorkMetadata[]> {
  const store = tx.objectStore(STORE_NAMES.workMetadata);
  const hits = await Promise.all(workIds.map((id) => store.get(id)));
  return hits.filter((row): row is LocalWorkMetadata => Boolean(row));
}

export const workMetadataRepo = {
  async get(workId: string, tx?: CinemaReadTx): Promise<LocalWorkMetadata | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.workMetadata).get(workId)) ?? null;
    return withTx(['workMetadata'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.workMetadata).get(workId)) ?? null,
    );
  },

  /** 一批 workId 的元数据（详情弹层/列表页取出处用），返回 workId → 行 */
  async pickFor(workIds: string[]): Promise<Map<string, LocalWorkMetadata>> {
    if (workIds.length === 0) return new Map();
    const rows = await withTx(['workMetadata'], 'readonly', (inner) => pickVia(inner, workIds));
    return new Map(rows.map((row) => [row.workId, row]));
  },

  async countByRoot(rootId: string, tx?: CinemaReadTx): Promise<number> {
    if (tx) return countByRootVia(tx, rootId);
    return withTx(['workMetadata'], 'readonly', (inner) => countByRootVia(inner, rootId));
  },

  /**
   * 某根的既有元数据行（采集前置读，用来做「内容没变就别刷 `updatedAt`」的幂等判断）。
   * 一个根里有 nfo 的目录数量级远小于 `localFiles`，且受 `LOCAL_METADATA_SCAN_CAP` 兜底。
   */
  async listByRoot(rootId: string, tx?: CinemaReadTx): Promise<LocalWorkMetadata[]> {
    if (tx) return listByRootVia(tx, rootId);
    return withTx(['workMetadata'], 'readonly', (inner) => listByRootVia(inner, rootId));
  },

  /**
   * 按 `workId` 批量删（BK-02 撤销 apply 用）。
   *
   * 为什么不用 `replaceRoot`：撤销只该减掉日志里那批行，而整根替换要求调用方**已经看完整个根**
   * （见上面那段纪律），拿一份可能不全的行集去替换等于无中生有地删数据。
   */
  async removeMany(workIds: string[], tx?: CinemaTx): Promise<number> {
    if (workIds.length === 0) return 0;
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.workMetadata);
      for (const id of workIds) await store.delete(id);
      return workIds.length;
    };
    if (tx) return run(tx);
    return withTx(['workMetadata'], 'readwrite', run);
  },

  /**
   * 整根替换：一个事务内先删该根旧行再写新行，返回删掉的旧行数。
   *
   * 调用方**只在本轮没有触预算上限时**才有权调它：触顶意味着「还没看完这个根」，
   * 整根替换会把没轮到采的目录说成「没有 nfo」，那是无中生有的删数据
   * （闸门在 `localMetadataService.collectOnce`，与 HM-02B 的「半根不写」同一口径）。
   */
  async replaceRoot(
    rootId: string,
    rows: LocalWorkMetadata[],
    tx?: CinemaTx,
  ): Promise<number> {
    if (tx) {
      const removed = await deleteByRootVia(tx, rootId);
      for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
        await putBatchVia(tx, rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH));
      }
      return removed;
    }
    return withTx(['workMetadata'], 'readwrite', async (inner) => {
      const removed = await deleteByRootVia(inner, rootId);
      for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
        await putBatchVia(inner, rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH));
      }
      return removed;
    });
  },

  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['workMetadata'], 'readwrite', (inner) => deleteByRootVia(inner, rootId));
  },

  /**
   * 排序前置读：整表流式载入一个 `workId → 行` 的映射，最多 `limit` 行。
   *
   * 为什么不是按页点查：`year` 排序发生在分页之前，只握得住当前这 20 行的元数据就没法排全库。
   * 上限是必须的——触顶时调用方要**把年代维度关掉并说明**，而不是拿半截数据排出一个看似
   * 全局的顺序（与 `LOCAL_SCAN_MAX_ENTRIES` 那条「触顶不算完整」的口径同源）。
   */
  async loadMap(limit = LOCAL_METADATA_SCAN_CAP): Promise<{
    byWork: Map<string, LocalWorkMetadata>;
    truncated: boolean;
  }> {
    return withTx(['workMetadata'], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.workMetadata);
      const byWork = new Map<string, LocalWorkMetadata>();
      let cursor = await store.openCursor();
      while (cursor) {
        if (byWork.size >= limit) return { byWork, truncated: true };
        byWork.set(cursor.value.workId, cursor.value);
        cursor = await cursor.continue();
      }
      return { byWork, truncated: false };
    });
  },
};

export type WorkMetadataRepo = typeof workMetadataRepo;
