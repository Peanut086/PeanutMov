/**
 * 观看历史仓储（`history` store，技术方案 5.2 / API-07）
 *
 * 历史上限 `HISTORY_MAX = 500`：save 后若超限，同一事务内按 updatedAt 升序淘汰最旧。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaTx } from '@/db/schema';
import { HISTORY_MAX } from '@/shared/constants';
import type { HistoryRecord } from '@/types';

/**
 * 写入一条历史并在超限时淘汰最旧（在给定事务内完成）。
 *
 * 迁移到 `tx` 时只能 await 本事务的请求：因此先 `count()` 再按需开游标，
 * 不调用任何会自开事务的方法（REV-01）。
 */
async function saveVia(tx: CinemaTx, record: HistoryRecord): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.history);
  await store.put(record);
  const total = await store.count();
  if (total <= HISTORY_MAX) return;
  let overflow = total - HISTORY_MAX;
  let cursor = await store.index('by-updated').openCursor(null, 'next');
  while (cursor && overflow > 0) {
    await cursor.delete();
    overflow -= 1;
    cursor = await cursor.continue();
  }
}

/** `saveGuarded` 的结论：落库 / 因陈旧被拒（HI-03 批次 A） */
export type HistorySaveOutcome = 'written' | 'rejected_stale';

export const historyRepo = {
  async get(id: string): Promise<HistoryRecord | null> {
    return withTx(['history'], 'readonly', async (tx) => {
      const found = await tx.objectStore(STORE_NAMES.history).get(id);
      return found ?? null;
    });
  },

  /** 全部历史，updatedAt 倒序 */
  async listAll(limit = HISTORY_MAX): Promise<HistoryRecord[]> {
    return withTx(['history'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.history).index('by-updated');
      const out: HistoryRecord[] = [];
      let cursor = await index.openCursor(null, 'prev');
      while (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  async listAllRaw(): Promise<HistoryRecord[]> {
    return withTx(['history'], 'readonly', (tx) => tx.objectStore(STORE_NAMES.history).getAll());
  },

  /**
   * 按 mediaId 取一条历史（v5 `by-media` 索引）。
   * 详情自愈只需要「有没有 + 任意一条快照」，不该把最多 500 条带快照的记录全读出来。
   */
  async getByMedia(mediaId: string): Promise<HistoryRecord | null> {
    return withTx(['history'], 'readonly', async (tx) => {
      const rows = await tx
        .objectStore(STORE_NAMES.history)
        .index('by-media')
        .getAll(IDBKeyRange.only(mediaId), 1);
      return rows[0] ?? null;
    });
  },

  async count(): Promise<number> {
    return withTx(['history'], 'readonly', (tx) => tx.objectStore(STORE_NAMES.history).count());
  },

  /**
   * 写入一条历史（覆盖同 id），并在超限时淘汰最旧。
   * 整个过程在一个读写事务内完成，保证条数不会超过上限。
   *
   * `tx` 由调用方（如备份导入）提供时，写入并入外层事务，保证跨表原子性（REV-01）。
   */
  async save(record: HistoryRecord, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await saveVia(tx, record);
      return;
    }
    await withTx(['history'], 'readwrite', (inner) => saveVia(inner, record));
  },

  /**
   * 批量写入（导入用；`tx` 缺省时同一事务内写完全部记录）
   *
   * HI-03 批次 B：合并导入不许用这个口子——它会拿备份里的旧行覆盖本机更新的行。
   * 合并侧走 `saveManyNewestWins`，覆盖侧才留这里（语义就是「备份即事实」）。
   */
  async saveMany(records: HistoryRecord[], tx?: CinemaTx): Promise<void> {
    if (records.length === 0) return;
    if (tx) {
      for (const record of records) await saveVia(tx, record);
      return;
    }
    await withTx(['history'], 'readwrite', async (inner) => {
      for (const record of records) await saveVia(inner, record);
    });
  },

  /**
   * 陈旧闸门 + 落库（HI-03 批次 A）。与 `playbackProgressRepo.putGuarded` 同一形状：
   * 「读当前行 → 判陈旧 → 落库」必须在一个读写事务里完成，先 `get` 再另开事务 `put`
   * 会让两次写交叉，正好丢掉本方法要防的那件事。
   *
   * 判定只看 `takenAt` 与行内 `updatedAt`：本表没有会话格——历史行是「这个作品同源最后
   * 看到哪」的聚合，不存在「同一会话两个播放器实例交替写」的形态，加一格 `sessionId`
   * 只会让「同会话的迟到写」也能覆盖自己，反而漏防。
   * `takenAt` 非有限值时按「不判」处理（调用方拿不到采样时刻就不该假装拿得到）。
   */
  async saveGuarded(
    record: HistoryRecord,
    takenAt?: number,
    tx?: CinemaTx,
  ): Promise<HistorySaveOutcome> {
    const run = async (inner: CinemaTx): Promise<HistorySaveOutcome> => {
      if (typeof takenAt === 'number' && Number.isFinite(takenAt)) {
        const existing = await inner.objectStore(STORE_NAMES.history).get(record.id);
        if (existing && existing.updatedAt > takenAt) return 'rejected_stale';
      }
      await saveVia(inner, record);
      return 'written';
    };
    if (tx) return run(tx);
    return withTx(['history'], 'readwrite', run);
  },

  /**
   * 合并导入用（HI-03 决策 V2）：逐行「新者胜」——备份行不比库内行新就整行丢弃。
   *
   * 与 `saveGuarded` 同为单事务读判写；差别只在这里是批量且不做「相等」的特殊处理：
   * 同一时刻的两行内容本就等价，备份胜（少一次「导入后什么都没变」的困惑）。
   * 返回被丢弃的行数，供导入报告如实写「保留了多少本机更新的进度」。
   */
  async saveManyNewestWins(records: HistoryRecord[], tx?: CinemaTx): Promise<number> {
    if (records.length === 0) return 0;
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.history);
      let kept = 0;
      for (const record of records) {
        const existing = await store.get(record.id);
        if (existing && existing.updatedAt > record.updatedAt) {
          kept += 1;
          continue;
        }
        await saveVia(inner, record);
      }
      return kept;
    };
    if (tx) return run(tx);
    return withTx(['history'], 'readwrite', run);
  },

  /**
   * 删除一条历史。
   *
   * `tx` 由调用方给出时并入外层事务（HI-01 的整组清账要在一个事务里同时动 `history` /
   * `playbackProgress` / `workHistory` 三张表，分事务就会出现「卡没了、记录还在」的半删）。
   */
  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.history).delete(id);
      return;
    }
    await withTx(['history'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.history).delete(id);
    });
  },

  /** 按主键批量删（HI-01 整组清账用），返回请求条数 */
  async removeMany(ids: string[], tx?: CinemaTx): Promise<number> {
    if (ids.length === 0) return 0;
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.history);
      for (const id of ids) await store.delete(id);
      return ids.length;
    };
    if (tx) return run(tx);
    return withTx(['history'], 'readwrite', run);
  },

  async removeBySource(sourceId: string): Promise<void> {
    await withTx(['history'], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.history);
      const keys = await store.index('by-source').getAllKeys(IDBKeyRange.only(sourceId));
      for (const key of keys) await store.delete(key);
    });
  },

  /** 清空（`sourceId` 缺省清全部） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.history).clear();
      return;
    }
    await withTx(['history'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.history).clear();
    });
  },
};

export type HistoryRepo = typeof historyRepo;
