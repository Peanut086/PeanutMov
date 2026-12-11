/**
 * 片单条目仓储（`collectionItems` store，DB v19 / HI-02）
 *
 * 三条纪律决定了它的形状：
 *
 * 1. **主键即去重**。`stableId('colitem', collectionId, 作品键)` 让「同单同作品」天然只有一行，
 *    加重复条目是点查命中后并线索（`nav` / `sourceIds`），不是插第二行。
 * 2. **不认合并边**。行里存的是未折叠的根标题，有效作品键由 `collectionFold` 在读取时用当前
 *    边表算出来。所以这里没有 `by-root` 索引，也没有「按作品查它在哪些单里」的方法——
 *    量受 `COLLECTION_ITEMS_MAX` 封顶，fold 一次 `listAll` 全取现数（升级规则 1：索引建了删不掉）。
 * 3. **重排是整单重写**。`sortOrder` 是密集整数（0..n-1），一次移动最多重写本单全部行，
 *    规模受 `COLLECTION_ITEMS_PER_COLLECTION_MAX` 封顶。用 `saveMany` 一个事务写完，
 *    不留「两条同为 3」的中间态；分数键（1.5、1.25…）看着省写，实际会在几百次移动后撞上
 *    浮点精度下限，那时再改键就得整表重写，反而更贵。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { CollectionItemRecord } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `localScanIssueRepo.toStorable`） */
function toStorable(row: CollectionItemRecord): CollectionItemRecord {
  return { ...row };
}

/** 复合键 `[collectionId, sortOrder]` 的前缀区间（上下界取 ±Infinity：sortOrder 恒为有限整数） */
function collectionRange(collectionId: string): IDBKeyRange {
  return IDBKeyRange.bound([collectionId, -Infinity], [collectionId, Infinity]);
}

async function listByCollectionVia(tx: CinemaReadTx, collectionId: string): Promise<CollectionItemRecord[]> {
  // 复合索引天然按 [collectionId, sortOrder] 升序，getAll 出来就是手动序，不必再排一次
  return tx.objectStore(STORE_NAMES.collectionItems).index('by-collection').getAll(collectionRange(collectionId));
}

async function deleteByCollectionVia(tx: CinemaTx, collectionId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.collectionItems);
  const keys = await store.index('by-collection').getAllKeys(collectionRange(collectionId));
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

async function listAllVia(tx: CinemaReadTx): Promise<CollectionItemRecord[]> {
  return tx.objectStore(STORE_NAMES.collectionItems).getAll();
}

async function countAllVia(tx: CinemaReadTx): Promise<number> {
  return tx.objectStore(STORE_NAMES.collectionItems).count();
}

export const collectionItemRepo = {
  /** 一张单的条目，按手动序升序 */
  async listByCollection(collectionId: string, tx?: CinemaReadTx): Promise<CollectionItemRecord[]> {
    if (tx) return listByCollectionVia(tx, collectionId);
    return withTx(['collectionItems'], 'readonly', (inner) => listByCollectionVia(inner, collectionId));
  },

  /** 全部条目（fold 与备份收集用；量受 `COLLECTION_ITEMS_MAX` 封顶） */
  async listAll(tx?: CinemaReadTx): Promise<CollectionItemRecord[]> {
    if (tx) return listAllVia(tx);
    return withTx(['collectionItems'], 'readonly', (inner) => listAllVia(inner));
  },

  async get(id: string, tx?: CinemaReadTx): Promise<CollectionItemRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.collectionItems).get(id)) ?? null;
    return withTx(['collectionItems'], 'readonly', async (inner) => {
      const found = await inner.objectStore(STORE_NAMES.collectionItems).get(id);
      return found ?? null;
    });
  },

  /** 合计条数（`COLLECTION_ITEMS_MAX` 的闸门，由服务层判定，仓储不做约束） */
  async countAll(tx?: CinemaReadTx): Promise<number> {
    if (tx) return countAllVia(tx);
    return withTx(['collectionItems'], 'readonly', (inner) => countAllVia(inner));
  },

  async save(record: CollectionItemRecord, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collectionItems).put(toStorable(record));
      return;
    }
    await withTx(['collectionItems'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collectionItems).put(toStorable(record));
    });
  },

  /** 重排与批量落库的入口：一个事务写完，不留「两条同序」的中间态 */
  async saveMany(records: CollectionItemRecord[], tx?: CinemaTx): Promise<void> {
    if (records.length === 0) return;
    if (tx) {
      const store = tx.objectStore(STORE_NAMES.collectionItems);
      for (const record of records) await store.put(toStorable(record));
      return;
    }
    await withTx(['collectionItems'], 'readwrite', async (inner) => {
      const store = inner.objectStore(STORE_NAMES.collectionItems);
      for (const record of records) await store.put(toStorable(record));
    });
  },

  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collectionItems).delete(id);
      return;
    }
    await withTx(['collectionItems'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collectionItems).delete(id);
    });
  },

  /** 删片单时的级联清行（由调用方在同一事务内调用；返回清掉的条数给日志与报告） */
  async deleteByCollection(collectionId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByCollectionVia(tx, collectionId);
    return withTx(['collectionItems'], 'readwrite', (inner) => deleteByCollectionVia(inner, collectionId));
  },

  /** 备份覆盖式导入前清场（与 `resetAllData` 的 `clear` 同一事务语义） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collectionItems).clear();
      return;
    }
    await withTx(['collectionItems'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collectionItems).clear();
    });
  },
};

export type CollectionItemRepo = typeof collectionItemRepo;
