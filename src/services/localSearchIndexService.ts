/**
 * SE-01 批次 C：本地搜索索引调度（DB 独立派生库，不占主库版位）
 *
 * 一句话职责：**投影整根重建成功之后**，把 `localWorks` 的文本分词成倒排写进独立索引库；
 * 它不发起扫描、不改投影、不碰主库表。
 *
 * 四条口径决定这块形状：
 * 1. 订 `localWorks:changed` 而不是 `localScan:changed`——后者发出时投影还没换，
 *    索引会拿旧作品建新索引，现象是「扫完了还是搜不到新片」，且没有报错。
 * 2. 触上限 / 分词失败 / 取消：**保留旧索引**、只回报 partial（决策 V3）。
 *    整根替换会把没轮到的作品说成「没有这个 token」，那正是本项要消掉的假结论。
 * 3. 计算可丢给 Worker，写库永远在主线程（§3.4）；Worker 构造失败就主线程分片，
 *    同一份 `tokenizeWork` 纯函数保证两条路结果一致。
 * 4. 与投影/元数据同规格：一次一根、同步布尔闸门、不挂定时器、单根失败只脏自己。
 */
import { shallowRef } from 'vue';

import {
  KV_KEY_LOCAL_SEARCH_INDEX_VERSION,
  KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP,
  localSearchIndexStampKeyOf,
} from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { localSearchIndexRepo, type TokenQueryResult } from '@/db/repositories/localSearchIndexRepo';
import { appEvents } from '@/services/events';
import { dirOfPath } from '@/shared/localPaths';
import { isCanceled, AppError } from '@/shared/errors';
import { searchDiagnostics, type SearchStopReason } from '@/services/searchDiagnostics';
import {
  LOCAL_SEARCH_DEGRADE_LADDER,
  LOCAL_SEARCH_FILE_NAMES_PER_WORK,
  LOCAL_SEARCH_INDEX_MAX_ROWS,
  LOCAL_SEARCH_INDEX_VER,
  LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS,
  LOCAL_WORKS_QUERY_SCAN_CAP,
  LOCAL_WORKS_REBUILD_BATCH,
} from '@/shared/constants';
import { logger } from '@/shared/logger';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import {
  acquireSearchIndexWorker,
  resetSearchIndexWorkerFactory,
  type SearchIndexWorkerClient,
} from '@/services/localSearchWorkerClient';
import {
  tokenizeQuery,
  tokenizeQueryRanked,
  tokenizeWork,
  type TokenizeWorkInput,
  type TokenizeWorkResult,
} from '@/services/localSearchTokenizer';
import type { LocalSearchIndexRow, LocalWorkRecord } from '@/types';

export type LocalSearchIndexState = 'none' | 'pending' | 'ready' | 'failed';

export interface LocalSearchIndexRootState {
  rootId: string;
  state: LocalSearchIndexState;
  works: number;
  rows: number;
  builtAt: number;
  partial: boolean;
  lastError: string | null;
  durationMs: number;
}

export interface LocalSearchIndexReport {
  rootId: string;
  outcome: 'rebuilt' | 'skipped_unchanged' | 'skipped_empty' | 'partial' | 'failed' | 'cancelled';
  works: number;
  rows: number;
  builtAt: number;
  partial: boolean;
  durationMs: number;
  reason: string | null;
  /** SE-03：本轮分词累计耗时（Worker 与主线程降级都算在内） */
  tokenizeMs: number;
  /** SE-03：有多少批是因为 Worker 失败/不可用而在主线程跑的 */
  workerFallbackBatches: number;
}

const statuses = shallowRef<Record<string, LocalSearchIndexRootState>>({});
const queued = new Set<string>();
let pumping = false;
let current: Promise<void> = Promise.resolve();
let cancelled = false;
let subscribed = false;
let worker: SearchIndexWorkerClient | null = null;
let offWorksChanged: (() => void) | null = null;
let offRootsChanged: (() => void) | null = null;
/**
 * SE-03：`available()` 的结果缓存。
 *
 * 旧口径每次关键词查询都要 `count()` 一次倒排库（上限 40 万行），把「问一句能不能用」
 * 做成了本轮最贵的一次读。缓存只在状态写入口失效（`setStatus`），因此与旧口径同语义、
 * 不同成本。
 */
let availability: Promise<boolean> | null = null;
/** SE-03：本轮建索引的分词耗时与「Worker 挂了退回主线程」的批次数（单根串行，故放模块级） */
let buildTokenizeMs = 0;
let buildWorkerFallbacks = 0;

function blankStatus(rootId: string, state: LocalSearchIndexState): LocalSearchIndexRootState {
  return { rootId, state, works: 0, rows: 0, builtAt: 0, partial: false, lastError: null, durationMs: 0 };
}

function setStatus(rootId: string, next: Partial<LocalSearchIndexRootState> & { state: LocalSearchIndexState }): void {
  const prev = statuses.value[rootId];
  statuses.value = { ...statuses.value, [rootId]: { ...blankStatus(rootId, next.state), ...prev, ...next } };
  availability = null;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function firstBuiltAt(rootId: string): Promise<number> {
  let builtAt = 0;
  await localWorksRepo.scanWorks(rootId, (batch) => {
    const first = batch[0];
    if (first) {
      builtAt = first.builtAt;
      return false;
    }
  });
  return builtAt;
}

async function forgetRoot(rootId: string): Promise<void> {
  try {
    await localSearchIndexRepo.deleteByRoot(rootId);
    await kvRepo.delete(localSearchIndexStampKeyOf(rootId));
  } catch (e) {
    logger.warn('清理本地搜索索引失败（根已移除）', rootId, messageOf(e));
  }
  setStatus(rootId, { state: 'none', works: 0, rows: 0, builtAt: 0, partial: false, lastError: null });
}

function enqueue(rootId: string): void {
  queued.add(rootId);
  setStatus(rootId, { state: 'pending', lastError: null });
  void drain();
}

function drain(): Promise<void> {
  if (pumping) return current;
  pumping = true;
  current = (async () => {
    while (queued.size > 0) {
      const rootId = queued.values().next().value;
      if (!rootId) break;
      queued.delete(rootId);
      const report = await buildOnce(rootId);
      if (report.outcome !== 'skipped_unchanged' && report.outcome !== 'skipped_empty') {
        searchDiagnostics.recordBuild({
          id: searchDiagnostics.begin(),
          rootId: report.rootId,
          outcome: report.outcome,
          works: report.works,
          rows: report.rows,
          durationMs: report.durationMs,
          tokenizeMs: report.tokenizeMs,
          workerFallbackBatches: report.workerFallbackBatches,
        });
      }
    }
  })()
    .catch((e: unknown) => logger.warn('本地搜索索引队列异常', messageOf(e)))
    .finally(() => {
      pumping = false;
      if (queued.size > 0) void drain();
    });
  return current;
}

/**
 * 从 `localFiles` 按路径序收一遍文件名：同目录在 `by-root-path` 上连续，
 * 内存只留每个作品前 `LOCAL_SEARCH_FILE_NAMES_PER_WORK` 个视频名。
 * 纯库读、回调同步，与投影折叠同一条纪律。
 */
async function collectFileNames(rootId: string): Promise<Map<string, string[]>> {
  const names = new Map<string, string[]>();
  await localFileRepo.scanPathsInOrder(rootId, (batch) => {
    for (const entry of batch) {
      if (entry.kind !== 'video') continue;
      const workId = localWorkIdOf(rootId, dirOfPath(entry.relativePath));
      const list = names.get(workId);
      if (!list) {
        names.set(workId, [entry.name]);
      } else if (list.length < LOCAL_SEARCH_FILE_NAMES_PER_WORK) {
        list.push(entry.name);
      }
    }
  });
  return names;
}

async function tokenizeBatch(items: TokenizeWorkInput[]): Promise<TokenizeWorkResult[]> {
  const startedAt = performance.now();
  let results: TokenizeWorkResult[];
  if (worker) {
    try {
      results = await worker.tokenize(items);
      buildTokenizeMs += performance.now() - startedAt;
      return results;
    } catch (e) {
      logger.warn('本地搜索索引 Worker 失败，退回主线程分片', messageOf(e));
      worker.dispose();
      worker = null;
    }
  }
  // 没有 Worker（构造失败 / 环境不支持）或 Worker 刚报错：这一批是主线程跑的，记进降级读数
  buildWorkerFallbacks += 1;
  results = items.map((item) => tokenizeWork(item));
  buildTokenizeMs += performance.now() - startedAt;
  return results;
}

async function buildOnce(rootId: string): Promise<LocalSearchIndexReport> {
  const startedAt = Date.now();
  buildTokenizeMs = 0;
  buildWorkerFallbacks = 0;
  const report = (
    outcome: LocalSearchIndexReport['outcome'],
    over: Partial<LocalSearchIndexReport> = {},
  ): LocalSearchIndexReport => ({
    rootId,
    outcome,
    works: 0,
    rows: 0,
    builtAt: 0,
    partial: false,
    durationMs: Date.now() - startedAt,
    reason: null,
    tokenizeMs: buildTokenizeMs,
    workerFallbackBatches: buildWorkerFallbacks,
    ...over,
  });

  cancelled = false;
  const works: LocalWorkRecord[] = [];
  let builtAt = 0;
  const scan = await localWorksRepo.scanWorks(rootId, (batch) => {
    const first = batch[0];
    if (first) builtAt = first.builtAt;
    works.push(...batch);
  });
  if (scan.scanned >= LOCAL_WORKS_QUERY_SCAN_CAP) {
    setStatus(rootId, { state: 'failed', partial: true, lastError: '作品数触上限，保留旧索引' });
    return report('partial', { reason: 'scan_cap' });
  }
  if (works.length === 0) {
    await forgetRoot(rootId);
    return report('skipped_empty');
  }
  const stamp = await kvRepo.get<number>(localSearchIndexStampKeyOf(rootId));
  if (stamp === builtAt) {
    setStatus(rootId, { state: 'ready', works: works.length, builtAt, partial: false });
    return report('skipped_unchanged', { works: works.length, builtAt });
  }

  let namesByWork = new Map<string, string[]>();
  try {
    namesByWork = await collectFileNames(rootId);
  } catch (e) {
    setStatus(rootId, { state: 'failed', partial: true, lastError: messageOf(e) });
    return report('failed', { works: works.length, reason: messageOf(e) });
  }

  const rows: LocalSearchIndexRow[] = [];
  let partial = false;
  let truncated = false;
  let reason: string | null = null;
  for (let i = 0; i < works.length; i += LOCAL_WORKS_REBUILD_BATCH) {
    if (cancelled) {
      reason = 'cancelled';
      break;
    }
    const items: TokenizeWorkInput[] = works.slice(i, i + LOCAL_WORKS_REBUILD_BATCH).map((work) => ({
      workId: work.workId,
      rootId,
      title: work.title,
      dirPath: work.dirPath,
      parsedTitle: work.parsedTitle ?? null,
      fileNames: namesByWork.get(work.workId) ?? [],
    }));
    let results: TokenizeWorkResult[];
    try {
      results = await tokenizeBatch(items);
    } catch (e) {
      reason = messageOf(e);
      break;
    }
    for (const result of results) {
      rows.push(...result.rows);
      if (result.truncated) truncated = true;
    }
    if (rows.length >= LOCAL_SEARCH_INDEX_MAX_ROWS) {
      partial = true;
      reason = 'index_row_cap';
      break;
    }
  }
  if (reason !== null && reason !== 'cancelled') partial = true;
  if (partial || reason === 'cancelled') {
    setStatus(rootId, { state: 'failed', works: works.length, partial: true, builtAt, lastError: reason, durationMs: Date.now() - startedAt });
    logger.warn('本地搜索索引本轮未写，旧索引保留', { rootId, works: works.length, reason, truncated });
    return report(reason === 'cancelled' ? 'cancelled' : 'partial', {
      works: works.length,
      rows: 0,
      partial: true,
      reason,
    });
  }

  try {
    await localSearchIndexRepo.replaceRoot(rootId, rows);
    await kvRepo.set(localSearchIndexStampKeyOf(rootId), builtAt);
  } catch (e) {
    setStatus(rootId, { state: 'failed', works: works.length, lastError: messageOf(e) });
    return report('failed', { works: works.length, reason: messageOf(e) });
  }
  setStatus(rootId, {
    state: 'ready',
    works: works.length,
    rows: rows.length,
    builtAt,
    partial: false,
    lastError: null,
    durationMs: Date.now() - startedAt,
  });
  logger.info('本地搜索索引重建完成', {
    rootId,
    works: works.length,
    tokens: rows.length,
    truncated,
    durationMs: Date.now() - startedAt,
  });
  return report('rebuilt', { works: works.length, rows: rows.length });
}

export interface LadderQueryResult {
  scores: Map<string, number>;
  /** 采纳那一档自己是否触顶（全档跑完仍触顶时为 true，配合 `tooMany`） */
  partial: boolean;
  /** 采纳的档位（0 = 未降级） */
  level: number;
  /** 为拿到这一档结果试过几档（阶梯的真实代价） */
  attempts: number;
  /** 采纳那一档实际送进倒排的 token 数 */
  tokens: number;
  /** 各档累计扫过的倒排行数 */
  visited: number;
  /** 各档累计倒排耗时 */
  indexMs: number;
  stopReason: SearchStopReason;
  /** 降到底仍触顶：界面据此说「结果过多，请补充条件」 */
  tooMany: boolean;
}

/**
 * SE-03 批次 B：按降级阶梯查倒排。
 *
 * 三条口径：
 * 1. **只在上一档触顶时降档**。L0 就是 SE-01 的现有口径，正常收手直接采用，
 *    快路径一分代价都不多付；阶梯是止损，不是每次跑三遍。
 * 2. **降档重跑从头查**，不叠加上一档的候选。叠加会让收窄后的字段白名单失去意义
 *    （低权命中已经混进候选池了），而累加 `visited` / `indexMs` 才是本轮真实代价。
 * 3. **跑到底仍触顶就用最后一档的结果 + `tooMany`**，绝不回退成无限 `getAll()`（方案硬约束）：
 *    给用户半截真相 + 明说，比白屏或假装片库里没有要好。
 *
 * 硬截止（`LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS`）管的是「各档跑满再叠加」的总代价：
 * 到点不再降档，拿已到手的结果如实播报，`stopReason` 记 `deadline`。
 */
async function queryWithLadder(keyword: string, opts: { signal?: AbortSignal } = {}): Promise<LadderQueryResult> {
  const ranked = tokenizeQueryRanked(keyword);
  const startedAt = performance.now();
  let visited = 0;
  let indexMs = 0;
  let attempts = 0;
  let last: TokenQueryResult | null = null;
  let lastTokens = 0;
  for (const rung of LOCAL_SEARCH_DEGRADE_LADDER) {
    if (opts.signal?.aborted) throw new AppError('E_ABORTED', '本地搜索已取消');
    attempts += 1;
    const tokens = ranked.slice(0, rung.maxTokens).map((item) => item.token);
    lastTokens = tokens.length;
    try {
      const result = await localSearchIndexRepo.queryTokens(tokens, {
        limit: rung.topK,
        budgetMs: rung.budgetMs,
        fields: rung.fields,
        signal: opts.signal,
      });
      last = result;
      visited += result.visited;
      indexMs += result.elapsedMs;
      if (!result.partial) {
        return {
          scores: result.scores,
          partial: false,
          level: rung.level,
          attempts,
          tokens: tokens.length,
          visited,
          indexMs,
          stopReason: result.stopReason,
          tooMany: false,
        };
      }
    } catch (e) {
      if (isCanceled(e)) searchDiagnostics.noteAbort();
      throw e;
    }
    searchDiagnostics.noteLevelReject(rung.level);
    if (performance.now() - startedAt >= LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS) break;
  }
  const deadlineHit = performance.now() - startedAt >= LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS;
  const level = LOCAL_SEARCH_DEGRADE_LADDER[Math.max(0, attempts - 1)]?.level ?? 0;
  return {
    scores: last?.scores ?? new Map<string, number>(),
    partial: last?.partial ?? false,
    level,
    attempts,
    tokens: lastTokens,
    visited,
    indexMs,
    stopReason: deadlineHit ? 'deadline' : (last?.stopReason ?? 'none'),
    tooMany: true,
  };
}

async function bootstrap(): Promise<void> {
  try {
    const version = await kvRepo.get<number>(KV_KEY_LOCAL_SEARCH_INDEX_VERSION);
    if (version !== LOCAL_SEARCH_INDEX_VER) {
      await localSearchIndexRepo.clearAll();
      const keys = await kvRepo.keys();
      await Promise.all(
        keys.filter((key) => key.startsWith(KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP)).map((key) => kvRepo.delete(key)),
      );
      await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
    }
    const roots = await localRootRepo.list();
    for (const root of roots) {
      const builtAt = await firstBuiltAt(root.id);
      if (builtAt === 0) {
        await forgetRoot(root.id);
        continue;
      }
      const stamp = await kvRepo.get<number>(localSearchIndexStampKeyOf(root.id));
      if (stamp === builtAt) {
        setStatus(root.id, { state: 'ready', builtAt });
      } else {
        enqueue(root.id);
      }
    }
  } catch (e) {
    logger.warn('本地搜索索引冷启动核对失败（不阻塞启动）', messageOf(e));
  }
}

export const localSearchIndexService = {
  statuses,

  start(): void {
    if (subscribed) return;
    subscribed = true;
    offWorksChanged = appEvents.on('localWorks:changed', ({ rootId }) => enqueue(rootId));
    offRootsChanged = appEvents.on('localRoots:changed', ({ rootId, reason }) => {
      if (reason === 'removed' && rootId) void forgetRoot(rootId);
    });
    worker = acquireSearchIndexWorker();
    void bootstrap();
  },

  requestRebuild(rootId: string): void {
    enqueue(rootId);
  },

  cancel(): void {
    cancelled = true;
  },

  /**
   * 查询侧判断「索引是否可用」：不可用就退回全表扫描并如实播报，不给空结果。
   *
   * SE-03：结果按状态写入口缓存（见 `availability`）。判定口径一字未改——版本不对、
   * 任一根 none/failed、倒排零行都算不可用（决策 D7：「一根失败全局降级」留作后续项）。
   */
  async available(): Promise<boolean> {
    availability ??= (async () => {
      const version = await kvRepo.get<number>(KV_KEY_LOCAL_SEARCH_INDEX_VERSION);
      if (version !== LOCAL_SEARCH_INDEX_VER) return false;
      if (Object.values(statuses.value).some((state) => state.state === 'none' || state.state === 'failed')) return false;
      return (await localSearchIndexRepo.count()) > 0;
    })().catch((e: unknown) => {
      // 读失败不留缓存：一次「连接被关」不该把整轮的查询都钉在同一个答案上
      availability = null;
      throw e;
    });
    return availability;
  },

  queryTokens: localSearchIndexRepo.queryTokens,
  queryWithLadder,

  __reset(): void {
    offWorksChanged?.();
    offRootsChanged?.();
    offWorksChanged = null;
    offRootsChanged = null;
    worker?.dispose();
    worker = null;
    queued.clear();
    statuses.value = {};
    availability = null;
    buildTokenizeMs = 0;
    buildWorkerFallbacks = 0;
    pumping = false;
    cancelled = false;
    subscribed = false;
    resetSearchIndexWorkerFactory();
  },
};

export { tokenizeQuery };
