/**
 * 网络封面字节缓存仓储（`posterCache` store，DB v20 / E6-C3）
 *
 * 只做机械读写：主键是归一化后的 URL，`by-seen` 是这张表唯一的批量读法（LRU 淘汰）。
 * 上限策略、归一化规则、`blob:` 流转全在 `posterCacheService`，这层不参与判断。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type PosterCacheRecord } from '@/db/schema';

export const posterCacheRepo = {
  async get(url: string): Promise<PosterCacheRecord | null> {
    return withTx(['posterCache'], 'readonly', async (tx) => {
      const found = await tx.objectStore(STORE_NAMES.posterCache).get(url);
      return found ?? null;
    });
  },

  async put(record: PosterCacheRecord): Promise<void> {
    await withTx(['posterCache'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.posterCache).put(record);
    });
  },

  /**
   * 只挪「最近命中」这一格，不重写 blob。
   *
   * 同事务内先读后写：`lastSeenAt` 是淘汰判据，命中一次就得更新，否则一张常被看的图会被
   * 当成最久未见挤掉，而重写整条 Blob 要把几百 KB 再序列化一遍。
   */
  async touch(url: string, at: number): Promise<void> {
    await withTx(['posterCache'], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.posterCache);
      const row = await store.get(url);
      if (!row) return;
      await store.put({ ...row, lastSeenAt: at });
    });
  },

  async remove(url: string): Promise<void> {
    await withTx(['posterCache'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.posterCache).delete(url);
    });
  },

  /** 批量删（LRU 淘汰一批）：同一个事务里串行删，别为每张图开一次事务 */
  async removeMany(urls: string[]): Promise<void> {
    if (urls.length === 0) return;
    await withTx(['posterCache'], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.posterCache);
      for (const url of urls) await store.delete(url);
    });
  },

  /** 最久未见的前 N 条（只取键与字节，别把 Blob 读进内存） */
  async oldest(limit: number): Promise<Array<{ url: string; bytes: number }>> {
    return withTx(['posterCache'], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.posterCache);
      const out: Array<{ url: string; bytes: number }> = [];
      let cursor = await store.index('by-seen').openCursor(null, 'next');
      while (cursor && out.length < limit) {
        out.push({ url: String(cursor.value.url), bytes: cursor.value.bytes });
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  /** 全部键（「清理缓存」前后对账用；这张表的行数由上限约束，不会无界增长） */
  async listKeys(): Promise<string[]> {
    return withTx(['posterCache'], 'readonly', (tx) =>
      tx.objectStore(STORE_NAMES.posterCache).getAllKeys(),
    );
  },

  async count(): Promise<number> {
    return withTx(['posterCache'], 'readonly', (tx) => tx.objectStore(STORE_NAMES.posterCache).count());
  },

  /** 已用字节数（与 `blobRepo.totalBytes()` 同一口径：整表读出行再累加记账字段） */
  async totalBytes(): Promise<number> {
    return withTx(['posterCache'], 'readonly', async (tx) => {
      const rows = await tx.objectStore(STORE_NAMES.posterCache).getAll();
      return rows.reduce((sum, row) => sum + row.bytes, 0);
    });
  },

  async clear(): Promise<void> {
    await withTx(['posterCache'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.posterCache).clear();
    });
  },
};

export type PosterCacheRepo = typeof posterCacheRepo;
