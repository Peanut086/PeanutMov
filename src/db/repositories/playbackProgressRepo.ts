/**
 * 逐集逐文件版本进度仓储（`playbackProgress` store，DB v15 / PL-02）
 *
 * 一行 = 「这一份文件（这个版本）看到哪」。能力面刻意窄，四条规矩：
 *
 * 1. **写只有 `putGuarded`**（除备份导入的 `saveMany`）。它在同一个读写事务里完成
 *    「读当前行 → 判陈旧 → 落新行」，不允许调用方先 `get` 再另开事务 `put`——那样
 *    两次写会交叉，正好丢掉本表要防的那件事（旧值覆盖新值）。
 * 2. **读只有三种**：按版本键点查、按 `[showKey, episodeNumber]` 取同集候选、按 `showKey` 前缀
 *    取整部作品（批次 F 的逐集标记）。不提供「整表读出来自己过滤」的口子，`historyRepo.listAllRaw()`
 *    那种全量读在这张表上是万级行的开销。
 * 3. **不在事务里做业务计算**：版本键、showKey、集号哨兵全部由服务层算完再传进来。
 * 4. **不进索引的两格不许写 null**：IndexedDB 里 null 不是合法索引键，缺键的行会整批
 *    静默漏出索引（IM-03 为这条刻意不升过版本）。服务层负责写 `-1` / `''` 哨兵。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { PLAYBACK_PROGRESS_MAX, PROGRESS_SIBLING_LIMIT } from '@/shared/constants';
import type { PlaybackProgressRecord } from '@/types';

/** 写前还原成纯值：服务层拿到的行可能带响应式代理，直接 put 会 DataCloneError */
function toStorable(row: PlaybackProgressRecord): PlaybackProgressRecord {
  return { ...row };
}

/** 落库并在超限时淘汰最久没看的（同 `historyRepo.saveVia` 的口径，只 await 本事务的请求） */
async function putVia(tx: CinemaTx, row: PlaybackProgressRecord): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.playbackProgress);
  await store.put(toStorable(row));
  const total = await store.count();
  if (total <= PLAYBACK_PROGRESS_MAX) return;
  let overflow = total - PLAYBACK_PROGRESS_MAX;
  let cursor = await store.index('by-updated').openCursor(null, 'next');
  while (cursor && overflow > 0) {
    await cursor.delete();
    overflow -= 1;
    cursor = await cursor.continue();
  }
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.playbackProgress);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

/** 同集候选：主键序拿回来，排序在调用方内存里做（候选数受 `PROGRESS_SIBLING_LIMIT` 兜底） */
async function listByEpisodeVia(tx: CinemaReadTx, showKey: string, episodeNumber: number): Promise<PlaybackProgressRecord[]> {
  const index = tx.objectStore(STORE_NAMES.playbackProgress).index('by-show-episode');
  return index.getAll(IDBKeyRange.only([showKey, episodeNumber]), PROGRESS_SIBLING_LIMIT);
}

/** 陈旧判定 + 落库（在一个事务内）。返回被拒的原因，供服务层记日志。 */
async function guardVia(
  tx: CinemaTx,
  row: PlaybackProgressRecord,
  takenAt: number,
): Promise<PlaybackGuardOutcome> {
  const store = tx.objectStore(STORE_NAMES.playbackProgress);
  const existing = (await store.get(row.id)) ?? null;
  if (existing && existing.sessionId !== row.sessionId && existing.updatedAt > takenAt) {
    return 'rejected_stale';
  }
  await putVia(tx, {
    ...row,
    rev: (existing?.rev ?? 0) + 1,
    createdAt: existing?.createdAt ?? row.createdAt,
  });
  return existing ? 'updated' : 'created';
}

/** `putGuarded` 的三种结论：新建 / 覆盖同键 / 因陈旧被拒 */
export type PlaybackGuardOutcome = 'created' | 'updated' | 'rejected_stale';

export const playbackProgressRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<PlaybackProgressRecord | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.playbackProgress).get(id)) ?? null;
    return withTx(['playbackProgress'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.playbackProgress).get(id)) ?? null,
    );
  },

  /**
   * 带闸门的一次写入。
   *
   * `takenAt` 是**采样时刻**而不是写库时刻：只有拿它比，才能认出「旧会话采的样晚于新会话
   * 已落的值」这种迟到写（PL-02 批次 C 要防的就是它）。同一会话的续写永不拒——会话内是串行的。
   */
  async putGuarded(
    row: PlaybackProgressRecord,
    takenAt: number,
    tx?: CinemaTx,
  ): Promise<PlaybackGuardOutcome> {
    if (tx) return guardVia(tx, row, takenAt);
    return withTx(['playbackProgress'], 'readwrite', (inner) => guardVia(inner, row, takenAt));
  },

  /** 同集各版本的进度候选（回退查询用），按 updatedAt 倒序 */
  async listByEpisode(showKey: string, episodeNumber: number): Promise<PlaybackProgressRecord[]> {
    const rows = await withTx(['playbackProgress'], 'readonly', (inner) =>
      listByEpisodeVia(inner, showKey, episodeNumber),
    );
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  },

  /**
   * 同一作品的全部行（PL-02 批次 F：详情页逐集标记）。
   *
   * 走 `by-show-episode` 的复合键前缀区间——`-Infinity` / `Infinity` 是合法的 IndexedDB 数字键，
   * 于是第二格不必知道取值范围。**上限传整表上限**（`putVia` 每次写入后都裁到 `PLAYBACK_PROGRESS_MAX`，
   * 所以这个数取到就是全量），因此本方法不可能静默截断，调用方无需处理 partial 语义。
   */
  listByShow(showKey: string): Promise<PlaybackProgressRecord[]> {
    return withTx(['playbackProgress'], 'readonly', (tx) =>
      tx
        .objectStore(STORE_NAMES.playbackProgress)
        .index('by-show-episode')
        .getAll(IDBKeyRange.bound([showKey, -Infinity], [showKey, Infinity]), PLAYBACK_PROGRESS_MAX),
    );
  },

  /**
   * 备份导出：按 `by-updated` 倒序游标扫，服务层再按 `origin === 'web'` 过滤（决策 V4）。
   * 不给 `origin` 建索引——低基数布尔式索引的收益配不上「建了删不掉」的永久债（升级规则 1）。
   */
  listExportable(limit = PLAYBACK_PROGRESS_MAX): Promise<PlaybackProgressRecord[]> {
    return withTx(['playbackProgress'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.playbackProgress).index('by-updated');
      const out: PlaybackProgressRecord[] = [];
      let cursor = await index.openCursor(null, 'prev');
      while (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  /** 备份导入（覆盖同键，不做陈旧判定：导入是用户明确动作，以文件为准） */
  async saveMany(rows: PlaybackProgressRecord[], tx?: CinemaTx): Promise<void> {
    if (rows.length === 0) return;
    if (tx) {
      for (const row of rows) await putVia(tx, row);
      return;
    }
    await withTx(['playbackProgress'], 'readwrite', async (inner) => {
      for (const row of rows) await putVia(inner, row);
    });
  },

  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['playbackProgress'], 'readwrite', (inner) => deleteByRootVia(inner, rootId));
  },

  /**
   * 按链路清账（备份覆盖模式专用，决策 V4）。
   *
   * `origin` 没建索引（低基数索引配不上「建了删不掉」的永久债），只能沿 `by-updated` 游标扫一遍
   * 整表：行数受 `PLAYBACK_PROGRESS_MAX` 上限兜底，且这条链路只在用户点「覆盖导入」时跑一次。
   * 为什么不用 `clear()`：备份只带在线那族，整表清空会顺手删掉本机**没参与导入**的本地/下载进度。
   */
  async deleteByOrigin(origin: PlaybackProgressRecord['origin'], tx?: CinemaTx): Promise<number> {
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.playbackProgress);
      let deleted = 0;
      let cursor = await store.index('by-updated').openCursor();
      while (cursor) {
        const hit = cursor.value.origin === origin;
        if (hit) {
          await cursor.delete();
          deleted += 1;
        }
        // 删完同样要继续前进：`delete()` 不会自己移动游标，漏了就是原地死循环
        cursor = await cursor.continue();
      }
      return deleted;
    };
    if (tx) return run(tx);
    return withTx(['playbackProgress'], 'readwrite', run);
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.playbackProgress).count();
    return withTx(['playbackProgress'], 'readonly', (inner) =>
      inner.objectStore(STORE_NAMES.playbackProgress).count(),
    );
  },

  /** 清空（`resetAllData` 与迁移用例用；`tx` 由外层事务传入） */
  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.playbackProgress).clear();
      return;
    }
    await withTx(['playbackProgress'], 'readwrite', async (inner) => {
      await inner.objectStore(STORE_NAMES.playbackProgress).clear();
    });
  },
};

export type PlaybackProgressRepo = typeof playbackProgressRepo;
