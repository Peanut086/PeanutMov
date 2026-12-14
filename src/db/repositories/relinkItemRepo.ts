/**
 * 重关联暂存仓储（`relinkItems` store，DB v17 / BK-02）
 *
 * 这张表是备份恢复与本地片库之间的**缓冲区**：导入只往这里写便携键（根序号 / fileKey /
 * workKey），等用户在新设备上授权目录、扫完索引，才由 `backupRelinkService` 把匹配上的行
 * 落成正式表记录。三条纪律：
 *
 * 1. **本机身份只在匹配成功那一刻写**（`rootId` / `fileId` / `workId` 未匹配时是 `''` / null）。
 *    提前写等于把「猜的」当「已确认」，报告页也就无从区分「匹配上了」与「还没开始匹配」。
 * 2. **正式表永远不直接收备份行**。`localFiles` / `playbackProgress` 的主键全是本机 id，
 *    恢复当场那些 id 还不存在，插进去就是一批 join 不上的死行——这正是本表存在的理由。
 * 3. **清场只有两个口子**：`clearPending`（覆盖模式导入前，决策 U6）与 `deleteByRoot`
 *    （移除根时，漏删就是「根都没了还在等重关联」的死账）。两者都不碰本地域正式表。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { RelinkItem } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `localParseOverrideRepo.toStorable`） */
function toStorable(row: RelinkItem): RelinkItem {
  return { ...row };
}

async function saveManyVia(tx: CinemaTx, rows: RelinkItem[]): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.relinkItems);
  for (const row of rows) await store.put(toStorable(row));
}

async function listBySessionVia(tx: CinemaReadTx, sessionId: string): Promise<RelinkItem[]> {
  return tx.objectStore(STORE_NAMES.relinkItems).index('by-session').getAll(sessionId);
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<RelinkItem[]> {
  return tx.objectStore(STORE_NAMES.relinkItems).index('by-root').getAll(rootId);
}

/** 只有这两条索引可走，写成字面量联合而不是 `string`：拼错键名要编译期就炸 */
async function deleteByIndexVia(
  tx: CinemaTx,
  index: 'by-session' | 'by-root',
  query: string,
): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.relinkItems);
  const keys = await store.index(index).getAllKeys(query);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

async function countAllVia(tx: CinemaReadTx): Promise<number> {
  return tx.objectStore(STORE_NAMES.relinkItems).count();
}

export const relinkItemRepo = {
  /** 批量落暂存行（导入写 pending、匹配改结论，都走这一个口子） */
  async saveMany(rows: RelinkItem[], tx?: CinemaTx): Promise<void> {
    if (tx) return saveManyVia(tx, rows);
    return withTx(['relinkItems'], 'readwrite', (inner) => saveManyVia(inner, rows));
  },

  async get(id: string, tx?: CinemaReadTx): Promise<RelinkItem | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.relinkItems).get(id)) ?? null;
    return withTx(['relinkItems'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.relinkItems).get(id)) ?? null,
    );
  },

  /** 一次导入会话的全部暂存行（报告页与 apply 的唯一读入口） */
  async listBySession(sessionId: string, tx?: CinemaReadTx): Promise<RelinkItem[]> {
    if (tx) return listBySessionVia(tx, sessionId);
    return withTx(['relinkItems'], 'readonly', (inner) => listBySessionVia(inner, sessionId));
  },

  /**
   * 某个本机根下的全部暂存行。
   *
   * 存在的理由只有一条：本表没有 `fileId` 索引，而重复行归并（BUG-03 批次 B）要按**被删掉的
   * 文件 id** 找挂账——`fileId` 指向已经不存在的行，留着就是报告里 join 不上的死行。
   * 一个根的暂存量是一次导入的行数（有界），按根取回再在内存里过滤，比为数数新增一个
   * 删不掉的索引划算（升级规则 1）。
   */
  async listByRoot(rootId: string, tx?: CinemaReadTx): Promise<RelinkItem[]> {
    if (tx) return listByRootVia(tx, rootId);
    return withTx(['relinkItems'], 'readonly', (inner) => listByRootVia(inner, rootId));
  },

  async countBySession(sessionId: string): Promise<number> {
    return withTx(['relinkItems'], 'readonly', (inner) =>
      inner.objectStore(STORE_NAMES.relinkItems).index('by-session').count(sessionId),
    );
  },

  /** 清掉一次会话的暂存行（应用完成或用户放弃时） */
  async deleteBySession(sessionId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByIndexVia(tx, 'by-session', sessionId);
    return withTx(['relinkItems'], 'readwrite', (inner) =>
      deleteByIndexVia(inner, 'by-session', sessionId),
    );
  },

  /**
   * 覆盖模式导入前清场（决策 U6）：只清暂存表，**不碰本地域正式表**。
   *
   * 覆盖模式的语义是「备份即事实」，但这条语义到这里必须止步——本地域正式行是这台机器
   * 扫描出来的实况，被一份异机备份清掉就不是覆盖而是毁坏。
   */
  async clearPending(tx?: CinemaTx): Promise<number> {
    if (tx) {
      const count = await countAllVia(tx);
      await tx.objectStore(STORE_NAMES.relinkItems).clear();
      return count;
    }
    return withTx(['relinkItems'], 'readwrite', async (inner) => {
      const count = await inner.objectStore(STORE_NAMES.relinkItems).count();
      await inner.objectStore(STORE_NAMES.relinkItems).clear();
      return count;
    });
  },

  /** 按主键批量删（apply 完成后让已落地的行退场，未匹配的留着等下一轮） */
  async removeMany(ids: string[], tx?: CinemaTx): Promise<number> {
    if (ids.length === 0) return 0;
    const run = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.relinkItems);
      for (const id of ids) await store.delete(id);
      return ids.length;
    };
    if (tx) return run(tx);
    return withTx(['relinkItems'], 'readwrite', run);
  },

  /** 移除根时连带清账（由 `localScanService.purgeRoot` 在同一事务内调用） */
  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByIndexVia(tx, 'by-root', rootId);
    return withTx(['relinkItems'], 'readwrite', (inner) =>
      deleteByIndexVia(inner, 'by-root', rootId),
    );
  },
};

export type RelinkItemRepo = typeof relinkItemRepo;
