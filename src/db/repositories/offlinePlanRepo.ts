/**
 * 离线片单仓储（`offlinePlans` store，DB v21 / F04）
 *
 * 只做「一张片单」的增删改查，不碰下载任务：入队之后的真实进度一律由 `offlinePlanService`
 * 现查 `downloads` 推导（同 HI-02 片单对条目「不存第二份真相」的口径）。
 *
 * 每个方法都收可选 `tx`：清库与将来可能的批量写入要把片单和别的域放进同一个事务
 * （口径同 `collectionRepo` / `posterCacheRepo`）。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { OfflinePlanRecord } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `favoriteRepo` / `collectionRepo`） */
function toStorable(row: OfflinePlanRecord): OfflinePlanRecord {
  return { ...row, episodeIds: [...row.episodeIds], batchIds: [...row.batchIds] };
}

async function listVia(tx: CinemaReadTx): Promise<OfflinePlanRecord[]> {
  // by-created 倒序游标：台账页只有一种读法（最近生成的排前面）。
  // 新建 store 才敢带索引：行全部由本批代码写入，必然含 `createdAt`。
  const index = tx.objectStore(STORE_NAMES.offlinePlans).index('by-created');
  const out: OfflinePlanRecord[] = [];
  let cursor = await index.openCursor(null, 'prev');
  while (cursor) {
    out.push(cursor.value);
    cursor = await cursor.continue();
  }
  return out;
}

export const offlinePlanRepo = {
  /** 全部片单（最近生成在前） */
  async list(tx?: CinemaReadTx): Promise<OfflinePlanRecord[]> {
    if (tx) return listVia(tx);
    return withTx(['offlinePlans'], 'readonly', (inner) => listVia(inner));
  },

  async get(id: string, tx?: CinemaReadTx): Promise<OfflinePlanRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.offlinePlans).get(id)) ?? null;
    return withTx(['offlinePlans'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.offlinePlans).get(id)) ?? null,
    );
  },

  async save(record: OfflinePlanRecord, tx?: CinemaTx): Promise<void> {
    const row = toStorable(record);
    if (tx) {
      await tx.objectStore(STORE_NAMES.offlinePlans).put(row);
      return;
    }
    await withTx(['offlinePlans'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.offlinePlans).put(row));
  },

  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.offlinePlans).delete(id);
      return;
    }
    await withTx(['offlinePlans'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.offlinePlans).delete(id));
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.offlinePlans).count();
    return withTx(['offlinePlans'], 'readonly', (inner) => inner.objectStore(STORE_NAMES.offlinePlans).count());
  },

  /** 整表清空（「清空全部数据」入口用） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.offlinePlans).clear();
      return;
    }
    await withTx(['offlinePlans'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.offlinePlans).clear());
  },
};
