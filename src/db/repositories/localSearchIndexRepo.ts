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
import type { LocalSearchField, LocalSearchIndexRow } from '@/types';

const BUDGET_CHECK_ROWS = 256;
/**
 * 单个 token 最多扫多少行，防止「士兵」这类高频 token 把整库拖一遍。
 *
 * 对外可见是给 SE-03 的回归基线用的：那条用例断言「一轮查询的扫行数不超过阶梯各档
 * `maxTokens × 本值` 之和」，写死数字就等于把守卫钉在常数改动的当天。
 */
export const MAX_ROWS_PER_TOKEN = LOCAL_SEARCH_QUERY_TOP_K * 10;
/** 每要一个候选，允许倒排走多少 postings（19k 档实测：不跟着 `limit` 收，降档就只是重跑同一条慢查询） */
const ROWS_PER_CANDIDATE = 10;

/** 仓储写前还原成纯值：响应式容器里的对象直接结构化克隆会 DataCloneError */
function toStorable(row: LocalSearchIndexRow): LocalSearchIndexRow {
  return { token: row.token, workId: row.workId, rootId: row.rootId, field: row.field, weight: row.weight };
}

export interface TokenQueryResult {
  scores: Map<string, number>;
  partial: boolean;
  visited: number;
  /**
   * 这一档为什么收的手。`none` = 所有 token 跑完且一次没触顶；
   * `token_cap` = 有 token 撞到单 token 行上限（**其余 token 照查**，见下）；
   * `budget` = 整档时间预算到点。降级阶梯按它决定要不要降档重跑。
   */
  stopReason: 'none' | 'token_cap' | 'budget';
  /** 有几个 token 撞到行上限后被截断（计数，供诊断与基准报告用） */
  cappedTokens: number;
  /** 本次游标耗时（ms） */
  elapsedMs: number;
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
   *
   * 触预算 / 单 token 触上限时 `partial = true`，由调用方如实播报，**不静默截断**。
   *
   * SE-03 改了两处收手口径：
   * - 单 token 触行上限只截**这一个** token，其余 token 照查（旧口径 `break outer` 会把
   *   后面所有 token 一起丢掉，等于「高频词把整次搜索打空」，而那正是阶梯要救的场景）；
   * - 时间预算仍然整档收手（它代表已经慢了，继续跑只会更慢）。
   *
   * `fields` 是降级 L1 的字段白名单。它**不省扫行**（倒排只有 `[token, workId] 主键 + by-token`
   * 游标，按字段取要另建删不掉的索引），省的是低权字段把候选灌满——收益几何由 SE-03 基准判。
   *
   * 单 token 行上限跟着 `limit` 收（`limit × 10`，仍不超过 `MAX_ROWS_PER_TOKEN`）。19k 档实测
   * 按旧的固定上限跑：四档都把同一个高频 token 扫满 2000 行才各自收手，候选从 200 缩到 30
   * 而扫行量一分没少，等于把同一条慢查询重跑四遍——那不叫降级。
   */
  async queryTokens(
    tokens: readonly string[],
    opts: {
      limit?: number;
      budgetMs?: number;
      fields?: readonly LocalSearchField[] | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<TokenQueryResult> {
    const limit = opts.limit ?? LOCAL_SEARCH_QUERY_TOP_K;
    const budgetMs = opts.budgetMs ?? LOCAL_SEARCH_QUERY_BUDGET_MS;
    const perTokenCap = Math.min(MAX_ROWS_PER_TOKEN, limit * ROWS_PER_CANDIDATE);
    const startedAt = performance.now();
    const scores = new Map<string, number>();
    let visited = 0;
    let partial = false;
    let cappedTokens = 0;
    let stopReason: TokenQueryResult['stopReason'] = 'none';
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
        if (!opts.fields || opts.fields.includes(row.field)) {
          scores.set(row.workId, (scores.get(row.workId) ?? 0) + row.weight);
        }
        visited += 1;
        perToken += 1;
        if (perToken >= perTokenCap) {
          partial = true;
          cappedTokens += 1;
          stopReason = 'token_cap';
          break;
        }
        if (visited % BUDGET_CHECK_ROWS === 0 && performance.now() - startedAt >= budgetMs) {
          partial = true;
          stopReason = 'budget';
          break outer;
        }
        cursor = await cursor.continue();
      }
    }
    await tx.done;

    const ranked = [...scores.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
      .slice(0, limit);
    return {
      scores: new Map(ranked),
      partial,
      visited,
      stopReason,
      cappedTokens,
      elapsedMs: performance.now() - startedAt,
    };
  },
};

export type LocalSearchIndexRepo = typeof localSearchIndexRepo;
