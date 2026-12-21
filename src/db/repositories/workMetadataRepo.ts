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
import { LOCAL_METADATA_MAP_CACHE_TTL_MS, LOCAL_METADATA_SCAN_CAP, LOCAL_WORKS_REBUILD_BATCH } from '@/shared/constants';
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

/** 整根替换的事务体：先删该根旧行，再分批写新行，返回删掉的旧行数 */
async function replaceVia(tx: CinemaTx, rootId: string, rows: LocalWorkMetadata[]): Promise<number> {
  const removed = await deleteByRootVia(tx, rootId);
  for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
    await putBatchVia(tx, rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH));
  }
  return removed;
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

type MetadataMapRead = { byWork: Map<string, LocalWorkMetadata>; truncated: boolean };

/**
 * B4｜整表游标的内存备忘。
 *
 * 这份游标只在「年代排序 / 四维筛选 / 筛选项清单」那一轮被要，而一次开屏往往连着要好几遍
 * （敲一个字查一遍、清单再查一遍）——每遍都是最多 `LOCAL_METADATA_SCAN_CAP` 行的流式读。
 * 表本身按口径「量级小于 `localWorks`」，但片库大起来时这笔就是每次交互的固定开销。
 *
 * 三道闸门，任一条不过就重扫：
 *
 * 1. 本仓储的写（`replaceRoot` / `deleteByRoot` / `removeMany`）当场作废——nfo 采集那一轮必然走这里。
 * 2. 命中前用一次 O(1) 的 `count()` 复核行数：备份恢复、根清账这类**绕过本仓储**的整表写不会来敲门，
 *    但它们的增删一定改行数。不为这件事建索引（`workMetadata` 的索引建了删不掉，升级规则 1）。
 * 3. TTL 只兜「行数一模一样的原地改写」，取 15 秒（见常量注释）。
 *
 * 命中的 `Map` 在多轮之间是同一个对象：两个消费面都只读（查表与遍历），别往里写；
 * 整库换了数据而要立刻看见新值，调 `__resetCache()`（测试的 `resetAll()` 就是这么接的）。
 */
interface MetadataMapCache {
  limit: number;
  finishedAt: number;
  /** 扫描那一轮表里的总行数，命中时用它复核 */
  rows: number;
  result: MetadataMapRead;
}

let metadataMapCache: MetadataMapCache | null = null;

/** 失效计数：扫描期间发生的写会让「这次扫出来的结果」过期，不能扫完再写回缓存 */
let metadataMapEpoch = 0;
let metadataMapPending: Promise<MetadataMapRead> | null = null;

function invalidateMetadataMap(): void {
  metadataMapEpoch += 1;
  metadataMapCache = null;
  metadataMapPending = null;
}

/**
 * 写入口的敲门姿势：写前写后各作废一次。
 * 写前那次是为了让「写之前就开始的那轮扫描」扫完也不认领结果（见 `loadMap` 里的 epoch 守卫）；
 * 写后那次是兜住「写进行为与并发读交叉排队」——顶多多扫一遍，不会把旧值续命。
 */
async function viaWriteTx<T>(run: () => Promise<T>): Promise<T> {
  invalidateMetadataMap();
  try {
    return await run();
  } finally {
    invalidateMetadataMap();
  }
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
    const del = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.workMetadata);
      for (const id of workIds) await store.delete(id);
      return workIds.length;
    };
    return viaWriteTx(() => (tx ? del(tx) : withTx(['workMetadata'], 'readwrite', del)));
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
    return viaWriteTx(() => {
      if (tx) return replaceVia(tx, rootId, rows);
      return withTx(['workMetadata'], 'readwrite', (inner) => replaceVia(inner, rootId, rows));
    });
  },

  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    return viaWriteTx(() => (tx
      ? deleteByRootVia(tx, rootId)
      : withTx(['workMetadata'], 'readwrite', (inner) => deleteByRootVia(inner, rootId))));
  },

  /**
   * 排序前置读：整表流式载入一个 `workId → 行` 的映射，最多 `limit` 行。
   *
   * 为什么不是按页点查：`year` 排序发生在分页之前，只握得住当前这 20 行的元数据就没法排全库。
   * 上限是必须的——触顶时调用方要**把年代维度关掉并说明**，而不是拿半截数据排出一个看似
   * 全局的顺序（与 `LOCAL_SCAN_MAX_ENTRIES` 那条「触顶不算完整」的口径同源）。
   *
   * B4 起带一层内存备忘（规则见 `metadataMapCache` 那段）：命中的是同一个 `Map` 对象，只读。
   */
  async loadMap(limit = LOCAL_METADATA_SCAN_CAP): Promise<MetadataMapRead> {
    const cached = metadataMapCache;
    if (cached
      && cached.limit === limit
      && Date.now() - cached.finishedAt <= LOCAL_METADATA_MAP_CACHE_TTL_MS) {
      // 一次 O(1) 的行数复核：绕过本仓储的整表写（备份恢复、根清账）不会来敲门
      const rows = await withTx(['workMetadata'], 'readonly',
        (tx) => tx.objectStore(STORE_NAMES.workMetadata).count());
      if (rows === cached.rows) return cached.result;
    }
    if (metadataMapPending) return metadataMapPending;
    const epochAtStart = metadataMapEpoch;
    const run = (async (): Promise<MetadataMapRead> => {
      const out = await withTx(['workMetadata'], 'readonly', async (tx) => {
        const store = tx.objectStore(STORE_NAMES.workMetadata);
        const rows = await store.count();
        const byWork = new Map<string, LocalWorkMetadata>();
        let cursor = await store.openCursor();
        while (cursor) {
          if (byWork.size >= limit) return { byWork, truncated: true, rows };
          byWork.set(cursor.value.workId, cursor.value);
          cursor = await cursor.continue();
        }
        return { byWork, truncated: false, rows };
      });
      const result: MetadataMapRead = { byWork: out.byWork, truncated: out.truncated };
      // 扫的这段时间里有写就不认领这份结果：它出自写入之前的快照，写回缓存等于把旧值续命 15 秒
      if (metadataMapEpoch === epochAtStart) {
        metadataMapCache = { limit, finishedAt: Date.now(), rows: out.rows, result };
      }
      return result;
    })();
    metadataMapPending = run;
    try {
      return await run;
    } finally {
      if (metadataMapPending === run) metadataMapPending = null;
    }
  },

  /** 测试与「整库换了一批数据」的调用方敲门用（`resetAll()` 里那条） */
  __resetCache(): void {
    invalidateMetadataMap();
  },
};

export type WorkMetadataRepo = typeof workMetadataRepo;
