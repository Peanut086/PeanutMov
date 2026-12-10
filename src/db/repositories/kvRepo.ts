/**
 * 通用键值仓储（`kv` store：设置、演示种子标记、导入记录）
 */
import { withTx } from '@/db/index';
import { STORE_NAMES } from '@/db/schema';

export const kvRepo = {
  async get<T>(key: string): Promise<T | null> {
    return withTx(['kv'], 'readonly', async (tx) => {
      const found = await tx.objectStore(STORE_NAMES.kv).get(key);
      return found ? (found.value as T) : null;
    });
  },

  async set(key: string, value: unknown): Promise<void> {
    await withTx(['kv'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.kv).put({ key, value, updatedAt: Date.now() });
    });
  },

  async delete(key: string): Promise<void> {
    await withTx(['kv'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.kv).delete(key);
    });
  },

  async keys(): Promise<string[]> {
    return withTx(['kv'], 'readonly', (tx) => tx.objectStore(STORE_NAMES.kv).getAllKeys());
  },

  /**
   * 按前缀流式读 `kv`，最多 `limit` 行；`onRow` 返回 `false` 主动收工。
   *
   * 存在的理由就是别用 `keys()`：那是无上限的 `getAllKeys()`，而 `kv` 里既有几十字节的设置，
   * 也有「每个作品每集一条」这类随片库无界增长的键（如 `local-progress:`）。整库读进内存
   * 去过滤前缀，代价随用户存了多少集线性上涨，且涨在首屏。
   *
   * 与 `localWorksRepo.scanWorks` 同一条纪律：**回调必须同步**。`onRow` 里 await 非 IDB 的
   * Promise，事务会在等待期间自动提交，游标就废了（表现为静默少读）。
   */
  async scanPrefix<T>(
    prefix: string,
    limit: number,
    onRow: (key: string, value: T) => boolean | void,
  ): Promise<{ rows: number; truncated: boolean }> {
    return withTx(['kv'], 'readonly', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.kv);
      // 键是字符串，`\uffff` 是最大码元，所以区间恰好圈住「以 prefix 开头」的那一段
      let cursor = await store.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      let rows = 0;
      while (cursor) {
        if (rows >= limit) return { rows, truncated: true };
        rows += 1;
        if (onRow(String(cursor.key), (cursor.value as { value: T }).value) === false) {
          return { rows, truncated: false };
        }
        cursor = await cursor.continue();
      }
      return { rows, truncated: false };
    });
  },

  async clear(): Promise<void> {
    await withTx(['kv'], 'readwrite', async (tx) => {
      await tx.objectStore(STORE_NAMES.kv).clear();
    });
  },
};

export type KvRepo = typeof kvRepo;
