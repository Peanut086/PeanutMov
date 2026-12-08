/**
 * SE-01 批次 B：本地搜索倒排仓储（独立派生库，见 `searchIndexDb.ts`）
 *
 * 能力面同 `localWorksRepo`：不 `getAll`、不单行改写、不跨根操作。
 * 写只有 `replaceRoot`（事务内删旧写新），读只有带上限的 token 区间查询与计数。
 *
 * 前缀游标走 `by-token` 字符串索引；复合主键按首元素整体比较，拿数组 bound 查不到更长的 token。
 */
import {
  LOCAL_SEARCH_QUERY_BUDGET_MS,
  LOCAL_SEARCH_QUERY_TOP_K,
  LOCAL_WORKS_REBUILD_BATCH,
} from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { getSearchIndexDb } from '@/db/searchIndexDb';
import type { LocalSearchIndexRow } from '@/types';

const BUDGET_CHECK_ROWS = 256;
/** 单个 token 最多扫多少行，防止「士兵」这类高频 token 把整库拖一遍 */
const MAX_ROWS_PER_TOKEN = LOCAL_SEARCH_QUERY_TOP_K * 10;

/** 仓储写前还原成纯值：响应式容器里的对象直接结构化克隆会 DataCloneError */
function toStorable(row: LocalSearchIndexRow): LocalSearchIndexRow {
  return { token: row.token, workId: row.workId, rootId: row.rootId, field: row.field, weight: row.weight };
}

export interface TokenQueryResult {
  scores: Map<string, number>;
  partial: boolean;
  visited: number;
}

export const localSearchIndexRepo = {
  async count(): Promise<number> {
    const db = await getSearchIndexDb();
    return db.count('tokens');
  },

  /** 整根替换：删旧 + 写新在同一事务里，替换前旧行仍可读 */
  async replaceRoot(rootId: string, rows: LocalSearchIndexRow[]): Promise<number> {
    const db = await getSearchIndexDb();
    const tx = db.transaction('tokens', 'readwrite');
    const store = tx.objectStore('tokens');
    const oldKeys = (await store.index('by-root').getAllKeys(rootId)) as Array<[string, string]>;
    await Promise.all(oldKeys.map((key) => store.delete([key[0]!, key[1]!])));
    for (let i = 0; i < rows.length; i += LOCAL_WORKS_REBUILD_BATCH) {
      await Promise.all(rows.slice(i, i + LOCAL_WORKS_REBUILD_BATCH).map((row) => store.put(toStorable(row))));
    }
    await tx.done;
    return oldKeys.length;
  },

  async deleteByRoot(rootId: string): Promise<number> {
    const db = await getSearchIndexDb();
    const tx = db.transaction('tokens', 'readwrite');
    const store = tx.objectStore('tokens');
    const keys = (await store.index('by-root').getAllKeys(rootId)) as Array<[string, string]>;
    await Promise.all(keys.map((key) => store.delete([key[0]!, key[1]!])));
    await tx.done;
    return keys.length;
  },

  async clearAll(): Promise<void> {
    const db = await getSearchIndexDb();
    const tx = db.transaction('tokens', 'readwrite');
    await tx.objectStore('tokens').clear();
    await tx.done;
  },

  /**
   * 多个 token 的前缀查询 → workId 得分（命中 token 的权重之和）。
   * 触预算 / 单 token 触上限时 `partial = true`，由调用方如实播报，**不静默截断**。
   */
  async queryTokens(
    tokens: readonly string[],
    opts: { limit?: number; budgetMs?: number; signal?: AbortSignal } = {},
  ): Promise<TokenQueryResult> {
    const limit = opts.limit ?? LOCAL_SEARCH_QUERY_TOP_K;
    const budgetMs = opts.budgetMs ?? LOCAL_SEARCH_QUERY_BUDGET_MS;
    const startedAt = performance.now();
    const scores = new Map<string, number>();
    let visited = 0;
    let partial = false;
    const db = await getSearchIndexDb();
    const tx = db.transaction('tokens', 'readonly');
    const store = tx.objectStore('tokens');

    outer: for (const token of tokens) {
      const range = IDBKeyRange.bound(token, `${token}\uffff`);
      let cursor = await store.index('by-token').openCursor(range);
      let perToken = 0;
      while (cursor) {
        if (opts.signal?.aborted) throw new AppError('E_ABORTED', '本地搜索已取消');
        const row = cursor.value;
        scores.set(row.workId, (scores.get(row.workId) ?? 0) + row.weight);
        visited += 1;
        perToken += 1;
        if (perToken >= MAX_ROWS_PER_TOKEN) {
          partial = true;
          break outer;
        }
        if (visited % BUDGET_CHECK_ROWS === 0 && performance.now() - startedAt >= budgetMs) {
          partial = true;
          break outer;
        }
        cursor = await cursor.continue();
      }
    }
    await tx.done;

    const ranked = [...scores.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .slice(0, limit);
    return { scores: new Map(ranked), partial, visited };
  },
};

export type LocalSearchIndexRepo = typeof localSearchIndexRepo;
