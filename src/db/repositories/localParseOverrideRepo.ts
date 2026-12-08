/**
 * 用户确认仓储（`localParseOverrides` store，DB v12 / MD-01 决策 X4）
 *
 * 这张表存的是**用户说过的话**，不是派生数据，所以它与 `localWorks` 的纪律正好相反：
 *
 * 1. **可以单行写、可以单行删**。投影行是目录内容的函数（只能整根重算），一条确认不是——
 *    用户在弹层里点一个文件就该只动那一行，动别的行等于替用户改他没说过的东西。
 * 2. **只按 `fileId` 定位**。`fileId` 由 `newId()` 随机生成、跨机不稳定，所以这张表**不进备份**，
 *    换机后确认会丢（已知代价，理由见 migrations.ts 的 v12 登记）。
 * 3. **不提供全库清空**。移除根走 `deleteByRoot`（与 `localScanService.purgeRoot` 同一事务），
 *    一键清全库迟早会在半个片库上被按下，而且清掉的是用户手工输入的内容，不可再生。
 *
 * 读只有两种：重建前按根预载成 Map（几十~几百条），以及待确认面板按目录取那几条。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { dirOfPath } from '@/shared/localPaths';
import type { LocalParseOverride } from '@/types';

/** 响应式容器里的对象直接写库会 DataCloneError（口径同 `localWorksRepo.toStorable`） */
function toStorable(row: LocalParseOverride): LocalParseOverride {
  return { ...row, patch: { ...row.patch } };
}

async function listByRootVia(tx: CinemaReadTx, rootId: string): Promise<LocalParseOverride[]> {
  return tx.objectStore(STORE_NAMES.localParseOverrides).index('by-root').getAll(rootId);
}

async function rowsOfDir(
  tx: CinemaReadTx,
  rootId: string,
  dirPath: string,
): Promise<LocalParseOverride[]> {
  // 用 by-root 而不是给路径建索引：一个根内的确认条数是「用户点过几次」的量级（几十~几百），
  // 目录过滤在内存做；`by-root-path` 那类复合键只会多一份删不掉的迁移成本。
  // 目录取自 `relativePath` 的父段，与投影用的是同一份口径（`dirOfPath`）
  const all = await listByRootVia(tx, rootId);
  return all.filter((row) => dirOfPath(row.relativePath) === dirPath);
}

async function deleteByRootVia(tx: CinemaTx, rootId: string): Promise<number> {
  const store = tx.objectStore(STORE_NAMES.localParseOverrides);
  const keys = await store.index('by-root').getAllKeys(rootId);
  await Promise.all(keys.map((key) => store.delete(key)));
  return keys.length;
}

export const localParseOverrideRepo = {
  async get(fileId: string, tx?: CinemaReadTx): Promise<LocalParseOverride | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.localParseOverrides).get(fileId)) ?? null;
    return withTx(['localParseOverrides'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.localParseOverrides).get(fileId)) ?? null,
    );
  },

  async listByRoot(rootId: string, tx?: CinemaReadTx): Promise<LocalParseOverride[]> {
    if (tx) return listByRootVia(tx, rootId);
    return withTx(['localParseOverrides'], 'readonly', (inner) => listByRootVia(inner, rootId));
  },

  /** 某目录内的确认（待确认面板用） */
  async listByDir(rootId: string, dirPath: string): Promise<LocalParseOverride[]> {
    return withTx(['localParseOverrides'], 'readonly', (inner) => rowsOfDir(inner, rootId, dirPath));
  },

  /** 重建前的预载形态：`fileId` → 确认，折叠时 O(1) 查 */
  async mapByRoot(rootId: string): Promise<Map<string, LocalParseOverride>> {
    const rows = await localParseOverrideRepo.listByRoot(rootId);
    return new Map(rows.map((row) => [row.fileId, row]));
  },

  /** 写一条确认（同一 `fileId` 重复写就是「改口」，天然幂等） */
  async save(row: LocalParseOverride, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localParseOverrides).put(toStorable(row));
      return;
    }
    await withTx(['localParseOverrides'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localParseOverrides).put(toStorable(row)),
    );
  },

  /** 撤回一条确认（用户明确点「撤销我的修正」时才删；内容变化不走到这里） */
  async remove(fileId: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localParseOverrides).delete(fileId);
      return;
    }
    await withTx(['localParseOverrides'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localParseOverrides).delete(fileId),
    );
  },

  /** 移除根时连带清账（由 `localScanService.purgeRoot` 在同一事务内调用） */
  async deleteByRoot(rootId: string, tx?: CinemaTx): Promise<number> {
    if (tx) return deleteByRootVia(tx, rootId);
    return withTx(['localParseOverrides'], 'readwrite', (inner) =>
      deleteByRootVia(inner, rootId),
    );
  },
};

export type LocalParseOverrideRepo = typeof localParseOverrideRepo;
