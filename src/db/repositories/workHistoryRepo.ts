/**
 * 作品级观看记录投影仓储（`workHistory` store，DB v16 / HI-01）
 *
 * 一行 = 一部作品的一张卡。它是 `history` + `playbackProgress` 的**派生投影**，
 * 不是事实源，所以能力面比 v15 那张表还要窄，四条规矩：
 *
 * 1. **逐行写只有 `putKeepNewer`**：投影卡片的「新」由事实行的 `updatedAt` 决定，
 *    谁晚谁说话。两条写穿链路（进度写库、历史写库）会各自带着同一作品的事实时刻到达，
 *    不判就是后到的旧读数盖掉新卡——正是 PL-02 在同一条链路上防过的那件事。
 * 2. **整表写只有 `rebuild` 走的那两个口子**：`saveMany`（不判陈旧，以算出来的为准）
 *    与 `clear`。撤销整组写回也用 `saveMany`——它是用户明确动作，以手里那行为准。
 * 3. **不在事务里做业务计算**：作品键、季集号、起播线索全由服务层算完传进来。
 * 4. **不进索引的两格才允许 null**：只有 `updatedAt` 上索引，故 `season` / `nav` 可为 null，
 *    `episodeNumber` 仍写 `-1` 哨兵（与 v15 同一口径，省得两套「不知道」）。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { WORK_HISTORY_MAX } from '@/shared/constants';
import type { WorkHistoryRecord } from '@/types';

/** 写前还原成纯值：服务层拿到的行可能带响应式代理，直接 put 会 DataCloneError */
function toStorable(row: WorkHistoryRecord): WorkHistoryRecord {
  return { ...row };
}

/** 落库并在超限时淘汰最久没看的（同 `historyRepo.saveVia` 的口径，只 await 本事务的请求） */
async function putVia(tx: CinemaTx, row: WorkHistoryRecord): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.workHistory);
  await store.put(toStorable(row));
  const total = await store.count();
  if (total <= WORK_HISTORY_MAX) return;
  let overflow = total - WORK_HISTORY_MAX;
  let cursor = await store.index('by-updated').openCursor(null, 'next');
  while (cursor && overflow > 0) {
    await cursor.delete();
    overflow -= 1;
    cursor = await cursor.continue();
  }
}

/** 陈旧判定 + 落库（在一个事务内）。返回是否真的写进去了，供服务层记日志。 */
async function keepNewerVia(tx: CinemaTx, row: WorkHistoryRecord): Promise<boolean> {
  const store = tx.objectStore(STORE_NAMES.workHistory);
  const existing = (await store.get(row.id)) ?? null;
  if (existing && existing.updatedAt > row.updatedAt) return false;
  await putVia(tx, { ...row, createdAt: existing?.createdAt ?? row.createdAt });
  return true;
}

export const workHistoryRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<WorkHistoryRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.workHistory).get(id)) ?? null;
    return withTx(['workHistory'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.workHistory).get(id)) ?? null,
    );
  },

  /**
   * 带闸门的一次写入：`row.updatedAt` 不晚于库里那行就整行不写。
   *
   * `tx` 由调用方给出时并入外层事务（撤销整组写回要跟事实表的恢复写原子落地）。
   */
  async putKeepNewer(row: WorkHistoryRecord, tx?: CinemaTx): Promise<boolean> {
    if (tx) return keepNewerVia(tx, row);
    return withTx(['workHistory'], 'readwrite', (inner) => keepNewerVia(inner, row));
  },

  /** 全部卡片，updatedAt 倒序（历史页分组用；行数受 `WORK_HISTORY_MAX` 上限兜底） */
  async listByUpdated(limit = WORK_HISTORY_MAX): Promise<WorkHistoryRecord[]> {
    return withTx(['workHistory'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.workHistory).index('by-updated');
      const out: WorkHistoryRecord[] = [];
      let cursor = await index.openCursor(null, 'prev');
      while (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  /** 按主键批量点查（整组展开各源进度时先认账本，不做整表扫） */
  async listByIds(ids: string[]): Promise<WorkHistoryRecord[]> {
    if (ids.length === 0) return [];
    return withTx(['workHistory'], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.workHistory);
      const out: WorkHistoryRecord[] = [];
      for (const id of ids) {
        const found = await store.get(id);
        if (found) out.push(found);
      }
      return out;
    });
  },

  /** 整表覆盖写（重建用）：不做陈旧判定，以算出来的那张卡为准 */
  async saveMany(rows: WorkHistoryRecord[], tx?: CinemaTx): Promise<void> {
    if (rows.length === 0) return;
    if (tx) {
      for (const row of rows) await putVia(tx, row);
      return;
    }
    await withTx(['workHistory'], 'readwrite', async (inner) => {
      for (const row of rows) await putVia(inner, row);
    });
  },

  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.workHistory).delete(id);
      return;
    }
    await withTx(['workHistory'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.workHistory).delete(id);
    });
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.workHistory).count();
    return withTx(['workHistory'], 'readonly', (inner) =>
      inner.objectStore(STORE_NAMES.workHistory).count(),
    );
  },

  /** 清空（重建开头与 `resetAllData` 用；`tx` 由外层事务传入） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.workHistory).clear();
      return;
    }
    await withTx(['workHistory'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.workHistory).clear();
    });
  },
};

export type WorkHistoryRepo = typeof workHistoryRepo;
