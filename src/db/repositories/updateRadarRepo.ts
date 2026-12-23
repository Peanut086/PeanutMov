/**
 * 更新雷达仓储（`updateRadar` store，DB v22 / F01）
 *
 * 只有两种批量读法，都对应界面上确实存在的一个动作：
 * - `list()`：雷达页整表展示。行数由 `RADAR_MAX_WORKS` 封顶（几十行量级），
 *   按 `updatedAt` 倒序在内存里排——为这一处排序再建一个删不掉的索引不值（升级规则 1）；
 * - `listDue(now, limit)`：检查轮次取「到点的先查」，走 `by-next-check`，
 *   这是本代唯一那个索引存在的理由。
 *
 * 每个方法都收可选 `tx`：清库要把雷达和别的域放进同一个事务（口径同 `offlinePlanRepo`）。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { UpdateRadarRecord } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `favoriteRepo` / `offlinePlanRepo`） */
function toStorable(row: UpdateRadarRecord): UpdateRadarRecord {
  return { ...row, sourceIds: [...row.sourceIds], events: row.events.map((event) => ({ ...event })) };
}

async function listVia(tx: CinemaReadTx): Promise<UpdateRadarRecord[]> {
  const rows = await tx.objectStore(STORE_NAMES.updateRadar).getAll();
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export const updateRadarRepo = {
  /** 全部追更记录（最近更新在前） */
  async list(tx?: CinemaReadTx): Promise<UpdateRadarRecord[]> {
    if (tx) return listVia(tx);
    return withTx(['updateRadar'], 'readonly', (inner) => listVia(inner));
  },

  /** 到点待查的记录（`nextCheckAt` 升序，最多 `limit` 条） */
  async listDue(now: number, limit: number, tx?: CinemaReadTx): Promise<UpdateRadarRecord[]> {
    if (limit <= 0) return [];
    const read = async (inner: CinemaReadTx): Promise<UpdateRadarRecord[]> => {
      const index = inner.objectStore(STORE_NAMES.updateRadar).index('by-next-check');
      const out: UpdateRadarRecord[] = [];
      let cursor = await index.openCursor(IDBKeyRange.upperBound(now, false));
      while (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor = await cursor.continue();
      }
      return out;
    };
    if (tx) return read(tx);
    return withTx(['updateRadar'], 'readonly', read);
  },

  async get(workKey: string, tx?: CinemaReadTx): Promise<UpdateRadarRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.updateRadar).get(workKey)) ?? null;
    return withTx(['updateRadar'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.updateRadar).get(workKey)) ?? null,
    );
  },

  async save(record: UpdateRadarRecord, tx?: CinemaTx): Promise<void> {
    const row = toStorable(record);
    if (tx) {
      await tx.objectStore(STORE_NAMES.updateRadar).put(row);
      return;
    }
    await withTx(['updateRadar'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.updateRadar).put(row));
  },

  async remove(workKey: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.updateRadar).delete(workKey);
      return;
    }
    await withTx(['updateRadar'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.updateRadar).delete(workKey));
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.updateRadar).count();
    return withTx(['updateRadar'], 'readonly', (inner) => inner.objectStore(STORE_NAMES.updateRadar).count());
  },

  /** 整表清空（「清空全部数据」入口用） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.updateRadar).clear();
      return;
    }
    await withTx(['updateRadar'], 'readwrite', (inner) => inner.objectStore(STORE_NAMES.updateRadar).clear());
  },
};
