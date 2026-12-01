/**
 * 片头/片尾标记仓储（`skipMarks` store，DB v8 / B-06 改版）
 *
 * 一条记录 = 「某作品某一集（集号 -1 = 整季通用）的一次标记」。
 * 主键由作品身份 + 集号派生（`skipMarkIdOf`），同一季集重复标记天然落在同一条上，
 * 不需要唯一索引，也不需要"先查后插"的竞态处理。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { SkipMarkRecord } from '@/types';

/** `by-show` 前缀查询的集号边界：集号是有限正整数（-1 是「整季通用」），取绝不会被越过的值 */
const EPISODE_MIN = -1;
const EPISODE_MAX = 1_000_000;

/** 写入前还原为纯值（响应式对象的 Proxy 不能落库，同 epgSourceRepo） */
function toStorable(record: SkipMarkRecord): SkipMarkRecord {
  return JSON.parse(JSON.stringify(record)) as SkipMarkRecord;
}

async function getVia(tx: CinemaReadTx, id: string): Promise<SkipMarkRecord | null> {
  const found = await tx.objectStore(STORE_NAMES.skipMarks).get(id);
  return found ?? null;
}

async function listByShowVia(tx: CinemaReadTx, showKey: string): Promise<SkipMarkRecord[]> {
  return tx
    .objectStore(STORE_NAMES.skipMarks)
    .index('by-show')
    .getAll(IDBKeyRange.bound([showKey, EPISODE_MIN], [showKey, EPISODE_MAX]));
}

async function listVia(tx: CinemaReadTx): Promise<SkipMarkRecord[]> {
  const all = await tx.objectStore(STORE_NAMES.skipMarks).getAll();
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export const skipMarkRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<SkipMarkRecord | null> {
    if (tx) return getVia(tx, id);
    return withTx(['skipMarks'], 'readonly', (inner) => getVia(inner, id));
  },

  /** 该作品的全部标记（含集号 -1 的整季通用条），按集号升序 */
  async listByShow(showKey: string, tx?: CinemaReadTx): Promise<SkipMarkRecord[]> {
    if (tx) return listByShowVia(tx, showKey);
    return withTx(['skipMarks'], 'readonly', (inner) => listByShowVia(inner, showKey));
  },

  async save(record: SkipMarkRecord, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.skipMarks).put(toStorable(record));
      return;
    }
    await withTx(['skipMarks'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.skipMarks).put(toStorable(record)),
    );
  },

  /** 批量落库（迁移、备份恢复、管理页批量重算共用），必须复用调用方的事务 */
  async saveMany(records: SkipMarkRecord[], tx: CinemaTx): Promise<void> {
    const store = tx.objectStore(STORE_NAMES.skipMarks);
    for (const record of records) await store.put(toStorable(record));
  },

  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.skipMarks).delete(id);
      return;
    }
    await withTx(['skipMarks'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.skipMarks).delete(id),
    );
  },

  /** 全部标记，按更新时间倒序（管理页列表） */
  async list(): Promise<SkipMarkRecord[]> {
    return withTx(['skipMarks'], 'readonly', (tx) => listVia(tx));
  },

  async count(): Promise<number> {
    return withTx(['skipMarks'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.skipMarks).count(),
    );
  },

  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.skipMarks).clear();
      return;
    }
    await withTx(['skipMarks'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.skipMarks).clear(),
    );
  },
};

export type SkipMarkRepo = typeof skipMarkRepo;
