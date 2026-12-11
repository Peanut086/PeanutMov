/**
 * 片单仓储（`collections` store，DB v19 / HI-02）
 *
 * 只管「一张片单本体」，不碰条目：删一张片单要连着清它的条目，那是**跨表**的事，
 * 由 `collectionService` 开一个跨两表的事务把两件事一起做完（REV-01：仓储不自开事务，
 * 否则在外层事务里调用会各开各的，删了单留下条目孤儿行）。
 *
 * 每个方法都收可选 `tx`：备份导入与 `resetAllData` 要把片单和别的域放进同一个事务，
 * 漏传一处就是「事务提前提交 → 清了一半」（REV-02）。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { CollectionRecord } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `favoriteRepo` / `localScanIssueRepo.toStorable`） */
function toStorable(row: CollectionRecord): CollectionRecord {
  return { ...row };
}

async function listVia(tx: CinemaReadTx): Promise<CollectionRecord[]> {
  // by-updated 倒序游标：最近在用的排前面。`updatedAt` 由条目写入一并刷新，
  // 所以「刚动过的那张单」不需要额外的时间戳字段。
  const index = tx.objectStore(STORE_NAMES.collections).index('by-updated');
  const out: CollectionRecord[] = [];
  let cursor = await index.openCursor(null, 'prev');
  while (cursor) {
    out.push(cursor.value);
    cursor = await cursor.continue();
  }
  return out;
}

export const collectionRepo = {
  /** 全部片单（按最近更新倒序）——列表页与备份收集共用这一个读法 */
  async list(tx?: CinemaReadTx): Promise<CollectionRecord[]> {
    if (tx) return listVia(tx);
    return withTx(['collections'], 'readonly', (inner) => listVia(inner));
  },

  async get(id: string, tx?: CinemaReadTx): Promise<CollectionRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.collections).get(id)) ?? null;
    return withTx(['collections'], 'readonly', async (inner) => {
      const found = await inner.objectStore(STORE_NAMES.collections).get(id);
      return found ?? null;
    });
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.collections).count();
    return withTx(['collections'], 'readonly', (inner) => inner.objectStore(STORE_NAMES.collections).count());
  },

  async save(record: CollectionRecord, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collections).put(toStorable(record));
      return;
    }
    await withTx(['collections'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collections).put(toStorable(record));
    });
  },

  /** 只删本体这一行。条目的级联清理在 `collectionItemRepo.deleteByCollection`，
   * 两者要放在调用方开的同一个事务里（见文件头） */
  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collections).delete(id);
      return;
    }
    await withTx(['collections'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collections).delete(id);
    });
  },

  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.collections).clear();
      return;
    }
    await withTx(['collections'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.collections).clear();
    });
  },
};

export type CollectionRepo = typeof collectionRepo;
