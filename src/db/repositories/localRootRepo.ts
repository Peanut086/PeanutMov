/**
 * 本地目录根仓储（`localRoots` store，DB v9 / IM-01）
 *
 * 一条记录 = 「这台设备上的一个目录根 + 它最近一次权限核验结果」。
 * 根身份由 uri 派生（`localRootIdOf`），重新授权同一个目录必定落回同一条，
 * 所以不需要唯一索引，也不需要"先查后插"的竞态处理。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import type { LocalRootRecord } from '@/types';

/**
 * 写入前还原为纯值。
 *
 * 与 `skipMarkRepo.toStorable` 不同，这里**不能**用 `JSON.parse(JSON.stringify())`：
 * Web 端记录带着 `FileSystemDirectoryHandle`，JSON 往返会把它静默削成 `{}`——
 * 落库"成功"，下次恢复句柄时拿到一个空对象，表现为「授权了但一直不可访问」，
 * 而这条链路上没有任何报错。浅展开既脱掉 Vue 的响应式 Proxy（原生对象被 Proxy 包住
 * 会让结构化克隆抛 DataCloneError），又把句柄原样交给 IndexedDB 的克隆算法。
 *
 * 前提：调用方不得把记录放进深层响应式容器（`localRootService` 用 `shallowRef`），
 * 否则 `handle` 会被代理，克隆照样失败。
 */
function toStorable(record: LocalRootRecord): LocalRootRecord {
  const { handle, ...rest } = record;
  return handle ? { ...rest, handle } : { ...rest };
}

async function getVia(tx: CinemaReadTx, id: string): Promise<LocalRootRecord | null> {
  const found = await tx.objectStore(STORE_NAMES.localRoots).get(id);
  return found ?? null;
}

export const localRootRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<LocalRootRecord | null> {
    if (tx) return getVia(tx, id);
    return withTx(['localRoots'], 'readonly', (inner) => getVia(inner, id));
  },

  /** 全部根，按添加时间升序（面板顺序要稳定：按 `updatedAt` 排会让行在每次核验后跳动） */
  async list(): Promise<LocalRootRecord[]> {
    const all = await withTx(['localRoots'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.localRoots).getAll(),
    );
    return all.sort((a, b) => a.addedAt - b.addedAt);
  },

  async save(record: LocalRootRecord, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localRoots).put(toStorable(record));
      return;
    }
    await withTx(['localRoots'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localRoots).put(toStorable(record)),
    );
  },

  async remove(id: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localRoots).delete(id);
      return;
    }
    await withTx(['localRoots'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localRoots).delete(id),
    );
  },

  async count(tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.localRoots).count();
    return withTx(['localRoots'], 'readonly', (inner) =>
      inner.objectStore(STORE_NAMES.localRoots).count(),
    );
  },

  async clear(tx?: CinemaTx): Promise<void> {
    if (tx) {
      await tx.objectStore(STORE_NAMES.localRoots).clear();
      return;
    }
    await withTx(['localRoots'], 'readwrite', (inner) =>
      inner.objectStore(STORE_NAMES.localRoots).clear(),
    );
  },
};

export type LocalRootRepo = typeof localRootRepo;
