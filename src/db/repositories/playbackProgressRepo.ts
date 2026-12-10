/**
 * 逐集逐文件版本进度仓储（`playbackProgress` store，DB v15 / PL-02）
 *
 * 一行 = 「这一份文件（这个版本）看到哪」。能力面刻意窄，四条规矩：
 *
 * 1. **写只有 `putGuarded`**（除备份导入的 `saveMany` / `saveManyGuarded`，以及标记可用性
 *    的 `markAvailabilityByRoot`）。条件写都在同一个读写事务里完成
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
import type { PlaybackProgressAvailability, PlaybackProgressRecord } from '@/types';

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
   * 整表读（HI-01 重建专用）——本仓储唯一一处「整表读出来」的口子。
   *
   * 与文件头规矩 2 的冲突是有意开的：作品级投影必须按「同一部作品跨源多行」聚合，
   * 而聚合键是标题根，不是任何已建索引，逐作品点查要付整表扫 × 作品数的代价。
   * 代价可控：行数受 `PLAYBACK_PROGRESS_MAX` 上限兜底（`putVia` 每次写入后都裁），
   * 且只在重建/开机补建时跑一次，不在播放热路径上。
   */
  listAllForRollup(limit = PLAYBACK_PROGRESS_MAX): Promise<PlaybackProgressRecord[]> {
    return withTx(['playbackProgress'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.playbackProgress).getAll(undefined, limit),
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

  /**
   * 备份导入（覆盖模式，备份即事实；不做陈旧判定）。
   *
   * HI-03 批次 B：合并模式**不许**走这里——那会拿另一台机器上的旧位置盖掉本机更新的进度。
   * 合并侧走 `saveManyGuarded`。
   */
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

  /**
   * 合并导入用（HI-03 批次 B，决策 V2）：逐行「新者胜」——备份行不比库内行新就整行丢弃。
   *
   * 判定只看 `updatedAt`：`rev` 是**源设备**的写入代次，两台机器各自从 1 数起，跨设备比它
   * 没有意义。`updatedAt` 相等按「备份胜」写——同一时刻的两行本就等价，写成这样能少一次
   * 「导入后什么都没变」的困惑。
   *
   * 读判写同样必须在调用方给的外层事务里完成（备份导入跨 11 张表，REV-01 口径），
   * 因此这里只收 `tx`，不自开事务。返回被保留（没覆盖）的行数，供导入报告如实写。
   */
  async saveManyGuarded(rows: PlaybackProgressRecord[], tx: CinemaTx): Promise<number> {
    const store = tx.objectStore(STORE_NAMES.playbackProgress);
    let kept = 0;
    for (const row of rows) {
      const existing = await store.get(row.id);
      if (existing && existing.updatedAt > row.updatedAt) {
        kept += 1;
        continue;
      }
      await putVia(tx, row);
    }
    return kept;
  },

  /**
   * 按根标记本机文件可用性（HI-03 批次 C，决策 U4/V1）：整根被移除时**不删行**，只标状态。
   *
   * `by-root` 命中的必是本地那族——`rootId` 只在 `origin === 'local'` 时有值，其余行恒为 `''`
   * （`buildRow` 保证），因此不必再按 `origin` 过一遍。
   *
   * **不动 `rev` 与 `updatedAt`**：这不是一次播放写，位置这个事实没变。若把标记算作一次更新，
   * 「整根移除」就会让陈旧闸门以为这台机器刚看到了最新位置，把另一台真机稍晚的进度判成迟到写拒掉。
   * 已是目标态的行跳过，重复调用不产生写放大。
   *
   * 只在外层事务内跑（`purgeRoot` 那条链路已经开着跨表事务，REV-01 口径），故不收自开事务的分支。
   */
  async markAvailabilityByRoot(
    rootId: string,
    availability: PlaybackProgressAvailability,
    tx: CinemaTx,
  ): Promise<number> {
    const store = tx.objectStore(STORE_NAMES.playbackProgress);
    const rows = await store.index('by-root').getAll(rootId, PLAYBACK_PROGRESS_MAX);
    let marked = 0;
    for (const row of rows) {
      if ((row.availability ?? 'available') === availability) continue;
      await store.put(toStorable({ ...row, availability }));
      marked += 1;
    }
    return marked;
  },

  /**
   * 某根还剩多少条进度被标着「文件不在」（BK-02 批次 E：`availability` 的读侧消费者）。
   *
   * 走 `by-root` 索引，只数不写。重关联跑完后界面要念的就是这个数——它说的是「这一目录里
   * 还有多少条观看位置没接回文件」，不是「丢了多少进度」，两者在 HI-03 决策 U4 之后是两回事。
   */
  async countMissingByRoot(rootId: string): Promise<number> {
    return withTx(['playbackProgress'], 'readonly', async (inner) => {
      const index = inner.objectStore(STORE_NAMES.playbackProgress).index('by-root');
      let count = 0;
      // 用游标而不是 `getAll(key, PLAYBACK_PROGRESS_MAX)`：上限是给写入用的护栏，
      // 拿它数数会把「超过上限」悄悄报成「正好上限条」
      let cursor = await index.openCursor(IDBKeyRange.only(rootId));
      while (cursor) {
        if (cursor.value.availability === 'missing') count += 1;
        cursor = await cursor.continue();
      }
      return count;
    });
  },

  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['playbackProgress'], 'readwrite', (inner) => deleteByRootVia(inner, rootId));
  },

  /**
   * 按主键批量删（HI-01 整组清账用）。
   *
   * 只接受调用方算好的 id 清单——「哪些行属于这部作品」是业务判断，不在仓储里做。
   */
  async removeMany(ids: string[], tx?: CinemaTx): Promise<number> {
    if (ids.length === 0) return 0;
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.playbackProgress);
      for (const id of ids) await store.delete(id);
      return ids.length;
    };
    if (tx) return run(tx);
    return withTx(['playbackProgress'], 'readwrite', run);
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
