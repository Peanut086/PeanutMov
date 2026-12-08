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
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { appEvents } from '@/services/events';
import { dirOfPath } from '@/shared/localPaths';
import {
  LOCAL_SEARCH_FILE_NAMES_PER_WORK,
  LOCAL_SEARCH_INDEX_MAX_ROWS,
  LOCAL_SEARCH_INDEX_VER,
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
import { tokenizeQuery, tokenizeWork, type TokenizeWorkInput, type TokenizeWorkResult } from '@/services/localSearchTokenizer';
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

function blankStatus(rootId: string, state: LocalSearchIndexState): LocalSearchIndexRootState {
  return { rootId, state, works: 0, rows: 0, builtAt: 0, partial: false, lastError: null, durationMs: 0 };
}

function setStatus(rootId: string, next: Partial<LocalSearchIndexRootState> & { state: LocalSearchIndexState }): void {
  const prev = statuses.value[rootId];
  statuses.value = { ...statuses.value, [rootId]: { ...blankStatus(rootId, next.state), ...prev, ...next } };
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
      await buildOnce(rootId);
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
  if (worker) {
    try {
      return await worker.tokenize(items);
    } catch (e) {
      logger.warn('本地搜索索引 Worker 失败，退回主线程分片', messageOf(e));
      worker.dispose();
      worker = null;
    }
  }
  return items.map((item) => tokenizeWork(item));
}

async function buildOnce(rootId: string): Promise<LocalSearchIndexReport> {
  const startedAt = Date.now();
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

  /** 查询侧判断「索引是否可用」：不可用就退回全表扫描并如实播报，不给空结果 */
  async available(): Promise<boolean> {
    const version = await kvRepo.get<number>(KV_KEY_LOCAL_SEARCH_INDEX_VERSION);
    if (version !== LOCAL_SEARCH_INDEX_VER) return false;
    if (Object.values(statuses.value).some((state) => state.state === 'none' || state.state === 'failed')) return false;
    return (await localSearchIndexRepo.count()) > 0;
  },

  queryTokens: localSearchIndexRepo.queryTokens,

  __reset(): void {
    offWorksChanged?.();
    offRootsChanged?.();
    offWorksChanged = null;
    offRootsChanged = null;
    worker?.dispose();
    worker = null;
    queued.clear();
    statuses.value = {};
    pumping = false;
    cancelled = false;
    subscribed = false;
    resetSearchIndexWorkerFactory();
  },
};

export { tokenizeQuery };
