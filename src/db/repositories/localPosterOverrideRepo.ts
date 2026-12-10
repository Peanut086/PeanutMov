/**
 * 用户指定封面的仓储（`localPosterOverrides` store，DB v13 / MD-03 批次 C）
 *
 * 与 v12 那份识别确认同一类东西：**用户说过的话**，不是派生数据。所以四条纪律照搬：
 * 可以单行写删、只按 `fileId` 定位、不提供全库清空、移除根时由 `localScanService.purgeRoot`
 * 在同一事务里连带清账。
 *
 * 一处不同值得点出来：识别确认带 `revision` 是为了**判过期**（内容变了，用户那句「这是第 3 集」
 * 说的就不是现在这个文件了）；封面这条的 `revision` 只是线索——用户认的是「用这张图」，
 * 图的内容换了（换了一张海报进同一个文件名）仍然成立，所以投影读它时**不看代次**。
 *
 * 「一个目录只留一条」是这张表的不变量，落在 {@link replaceForDir} 这一个口子上：
 * 写新条与清同目录旧条必须在同一事务里，否则中途失败会留下两条互相矛盾的指定，
 * 而折叠时挑哪条取决于 Map 的插入顺序——那等于随机决定用户的封面是谁。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { LocalPosterOverride } from '@/types';

function keyOfDir(row: LocalPosterOverride, rootId: string, dirPath: string): boolean {
  return row.rootId === rootId && row.dirPath === dirPath;
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalPosterOverride[]> {
  return tx.objectStore(STORE_NAMES.localPosterOverrides).index('by-root').getAll(rootId);
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.localPosterOverrides);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

export const localPosterOverrideRepo = {
  async get(fileId: string, tx?: CinemaReadTx): Promise<LocalPosterOverride | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.localPosterOverrides).get(fileId)) ?? null;
    return withTx(['localPosterOverrides'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.localPosterOverrides).get(fileId)) ?? null,
    );
  },

  async listByRoot(rootId: string, tx?: CinemaReadTx): Promise<LocalPosterOverride[]> {
    if (tx) return listByRootVia(tx, rootId);
    return withTx(['localPosterOverrides'], 'readonly', (inner) => listByRootVia(inner, rootId));
  },

  /** 重建前的预载形态：`fileId` → 指定，折叠时 O(1) 查（条数 = 用户换过几次封面） */
  async mapByRoot(rootId: string): Promise<Map<string, LocalPosterOverride>> {
    const rows = await localPosterOverrideRepo.listByRoot(rootId);
    return new Map(rows.map((row) => [row.fileId, row]));
  },

  /**
   * 撤掉一条指定（用户点「恢复自动」）。按 `fileId` 删而不是按目录删：
   * 图搬过家以后，生效的那条挂在新目录（`dirPath` 不参与判定），按旧目录删会删空，
   * 于是界面出现「点了恢复自动但封面没变回去」——用户只会认为按钮坏了。
   */
  async remove(fileId: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localPosterOverrides).delete(fileId);
      return;
    }
    await withTx(['localPosterOverrides'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localPosterOverrides).delete(fileId),
    );
  },

  /**
   * 撤销写回专用：把一组指定原样放回，不走「同目录只留一条」的替换。
   *
   * 恢复的是 apply 之前那一份整目录快照——那批行本身就满足不变量，逐条 `replaceForDir`
   * 反而会让恢复中的行互相顶掉（同目录两条指定连着撤销时只剩最后一条）。
   */
  async restoreMany(rows: LocalPosterOverride[], tx?: CinemaTx): Promise<void> {
    if (rows.length === 0) return;
    const run = async (inner: CinemaTx): Promise<void> => {
      const store = inner.objectStore(STORE_NAMES.localPosterOverrides);
      for (const row of rows) await store.put({ ...row });
    };
    if (tx) return run(tx);
    return withTx(['localPosterOverrides'], 'readwrite', run);
  },

  /**
   * 指定某个目录的封面：写这一条，同时把该目录之前的指定清掉（同一事务）。
   * 返回被撤掉的旧条数——面板要能说「已换掉你上次指定的那张」而不是替用户悄悄改历史。
   */
  async replaceForDir(row: LocalPosterOverride, tx?: CinemaTx): Promise<number> {
    const run = async (inner: CinemaTx): Promise<number> => {
      const stale = (await listByRootVia(inner, row.rootId)).filter(
        (other) => other.fileId !== row.fileId && keyOfDir(other, row.rootId, row.dirPath),
      );
      const store = inner.objectStore(STORE_NAMES.localPosterOverrides);
      await Promise.all(stale.map((other) => store.delete(other.fileId)));
      await store.put({ ...row });
      return stale.length;
    };
    if (tx) return run(tx);
    return withTx(['localPosterOverrides'], 'readwrite', run);
  },

  /** 移除根时连带清账（由 `localScanService.purgeRoot` 在同一事务内调用） */
  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['localPosterOverrides'], 'readwrite', (inner) =>
      deleteByRootVia(inner, rootId),
    );
  },
};

export type LocalPosterOverrideRepo = typeof localPosterOverrideRepo;
