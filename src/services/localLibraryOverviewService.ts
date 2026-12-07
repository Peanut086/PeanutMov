/**
 * 本地片库概览读模型（HM-01 批次 B）
 *
 * 一句话职责：**把「扫过之后库里现在有多少、缺多少、刚进来什么」算一次，并缓存住**。
 * 它不发起扫描、不改任何条目、也不碰播放——只读 `localFiles` 索引。
 *
 * 三条口径是这块能上线的前提：
 *
 * 1. **一轮跑完才算**。整根游标要读完 `by-root` 下该根的全部条目（上限
 *    `LOCAL_SCAN_MAX_ENTRIES` = 20 万），在跑的时候算既会把「扫到一半」读成「库就这么大」，
 *    又要为同一个根重跑一遍。所以 `queued` / `running` 一律回 `status: 'running'` 不读数。
 * 2. **没有索引可查就得说不知道**。`availability` 上没有索引（`4bf2e8c` 明确拒了
 *    加 `by-availability` 的路子：升版本会让 v10 存量行不落进新索引，第一次对账把整个
 *    老片库看成「一条都不缺」），所以缺失/需权限只能整根读；读不到就 `failed`，
 *    界面据此写「暂不可用」，**绝不折算成 0**。
 * 3. **缓存键是轮次，不是时间**。以 `runId + run.updatedAt` 为键：同一轮终态后台账不再变，
 *    结果就可以一直用；新一轮落定即失效。缓存只在进程内（决策 U6）——落 kv 要动
 *    `kvKeys` 登记表与备份白名单，一个首页统计不值当。
 *
 * `localFileRepo.scanEntries` 的回调必须同步（事务里 await 非 IDB 的 promise 会让游标作废），
 * 所以这里全程只做「同步累加」，字幕配对在游标走完之后做。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localScanService } from '@/services/localScanService';
import {
  LOCAL_OVERVIEW_RECENT_LIMIT,
  LOCAL_OVERVIEW_SUBTITLE_CAP,
} from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { LocalEntryKind, LocalFileEntry } from '@/types';

/**
 * 一次核对的结果态。四个值互斥，界面每个都有一句话可说：
 * - `ready`：整根读完，数字可用；
 * - `no_run`：这根没有台账（一次都没扫过）；
 * - `running`：这一轮还没落定，本批刻意不读数；
 * - `failed`：游标读失败（库、事务或别的异常），数字不可用。
 */
export type LocalOverviewStatus = 'ready' | 'no_run' | 'running' | 'failed';

/** 首页「最近入库」列表的一项（只列视频条目，附字幕侧车判定） */
export interface LocalRecentFile {
  id: string;
  rootId: string;
  name: string;
  relativePath: string;
  size: number | null;
  mtimeMs: number | null;
  firstSeenAt: number;
  /** `null` = 字幕索引触顶，这一条有没有字幕**未知**（不是「没有」） */
  hasSubtitle: boolean | null;
}

export interface LocalRootOverview {
  rootId: string;
  status: LocalOverviewStatus;
  /** 索引条数（仅 `ready` 有意义） */
  total: number;
  kindCounts: Record<LocalEntryKind, number>;
  missing: number;
  permissionRequired: number;
  recent: LocalRecentFile[];
  /** 游标实际走过的条数：与 `total` 相等即整根读完，没被提前收工 */
  scanned: number;
  /** 本次核对耗时（毫秒）：跳过时为 0，供真机读数写进文档 */
  durationMs: number;
}

/** 多根合并后的首页视图数据 */
export interface LocalLibrarySummary {
  /** 至少一根 `ready`：构成/缺失/最近入库这些数字才可以说出口 */
  ready: boolean;
  anyFailed: boolean;
  anyRunning: boolean;
  anyNoRun: boolean;
  total: number;
  kindCounts: Record<LocalEntryKind, number>;
  missing: number;
  permissionRequired: number;
  recent: LocalRecentFile[];
}

const RUNNING_STATES: readonly string[] = ['queued', 'running'];
const KIND_KEYS: readonly LocalEntryKind[] = ['video', 'subtitle', 'nfo', 'image'];

function emptyKindCounts(): Record<LocalEntryKind, number> {
  return { video: 0, subtitle: 0, nfo: 0, image: 0 };
}

function blank(rootId: string, status: LocalOverviewStatus, durationMs = 0): LocalRootOverview {
  return {
    rootId,
    status,
    total: 0,
    kindCounts: emptyKindCounts(),
    missing: 0,
    permissionRequired: 0,
    recent: [],
    scanned: 0,
    durationMs,
  };
}

/* ---------- 路径口径（只在核对内部用，不外溢成第二套匹配规则） ---------- */

function dirOfPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
}

/** 文件名主干（去最后一段扩展名、小写）：字幕与视频的配对只看它 */
function stemOfPath(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
}

/**
 * 字幕侧车是否属于这个视频：同目录 + 主干相同，或主干以「视频主干 + `.`」开头。
 *
 * 后半句是为了 `士兵突击.S01E10.zh.srt` 这类多语言命名——它们确实就是这一集的字幕。
 * 再宽的模糊匹配（剥掉季集号再比、按相似度比）就会把隔壁那部的字幕算进来，
 * 而界面上只有「含字幕」三个字可说，猜错了用户没有任何途径发现。
 */
function hasSubtitleSidecar(
  dir: string,
  videoStem: string,
  stemsByDir: Map<string, string[]>,
): boolean {
  const stems = stemsByDir.get(dir);
  if (!stems) return false;
  return stems.some((stem) => stem === videoStem || stem.startsWith(`${videoStem}.`));
}

/** 「更新」= 首次入库时间倒序；同值（一轮批量扫入必然同值）再按最近见到、最后按路径，
 *  保证同一份索引两次核对给出同一个列表，界面上的条目不会莫名换序 */
function isMoreRecent(a: LocalFileEntry, b: LocalFileEntry): boolean {
  if (a.firstSeenAt !== b.firstSeenAt) return a.firstSeenAt > b.firstSeenAt;
  if (a.lastSeenAt !== b.lastSeenAt) return a.lastSeenAt > b.lastSeenAt;
  return a.relativePath < b.relativePath;
}

interface Pass {
  total: number;
  kindCounts: Record<LocalEntryKind, number>;
  missing: number;
  permissionRequired: number;
  /** 有界 TopK（保持倒序），只留 `LOCAL_OVERVIEW_RECENT_LIMIT` 条对象引用 */
  recent: LocalFileEntry[];
  /** 目录 → 该目录下的字幕主干；总量受 `LOCAL_OVERVIEW_SUBTITLE_CAP` 约束 */
  stemsByDir: Map<string, string[]>;
  subtitleRecorded: number;
  subtitleOverflow: boolean;
}

function pushRecent(pass: Pass, row: LocalFileEntry, limit: number): void {
  if (limit <= 0) return;
  const last = pass.recent[pass.recent.length - 1];
  if (pass.recent.length >= limit && last && !isMoreRecent(row, last)) return;
  let idx = pass.recent.length;
  while (idx > 0) {
    const prev = pass.recent[idx - 1];
    if (prev && !isMoreRecent(row, prev)) break;
    idx -= 1;
  }
  pass.recent.splice(idx, 0, row);
  if (pass.recent.length > limit) pass.recent.length = limit;
}

function consumeRows(pass: Pass, rows: LocalFileEntry[]): void {
  for (const row of rows) {
    pass.total += 1;
    pass.kindCounts[row.kind] = (pass.kindCounts[row.kind] ?? 0) + 1;
    const availability = row.availability ?? 'available';
    if (availability === 'missing') pass.missing += 1;
    else if (availability === 'permission_required') pass.permissionRequired += 1;

    if (row.kind === 'subtitle') {
      if (pass.subtitleRecorded >= LOCAL_OVERVIEW_SUBTITLE_CAP) {
        pass.subtitleOverflow = true;
        continue;
      }
      const dir = dirOfPath(row.relativePath);
      const list = pass.stemsByDir.get(dir);
      if (list) list.push(stemOfPath(row.relativePath));
      else pass.stemsByDir.set(dir, [stemOfPath(row.relativePath)]);
      pass.subtitleRecorded += 1;
      continue;
    }
    if (row.kind === 'video') pushRecent(pass, row, LOCAL_OVERVIEW_RECENT_LIMIT);
  }
}

function finalizeRecent(pass: Pass): LocalRecentFile[] {
  return pass.recent.map((row) => ({
    id: row.id,
    rootId: row.rootId,
    name: row.name,
    relativePath: row.relativePath,
    size: row.size ?? null,
    mtimeMs: row.mtimeMs ?? null,
    firstSeenAt: row.firstSeenAt,
    hasSubtitle: pass.subtitleOverflow
      ? null
      : hasSubtitleSidecar(dirOfPath(row.relativePath), stemOfPath(row.relativePath), pass.stemsByDir),
  }));
}

/* ---------- 缓存与在途合并 ---------- */

interface CacheEntry {
  stamp: string;
  overview: LocalRootOverview;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<LocalRootOverview>>();

/**
 * 这一轮能不能读。
 * 回 `status` = 直接给结果（不读游标）；回 `stamp` = 可以读，且这是缓存键。
 */
async function planFor(
  rootId: string,
): Promise<{ skip: LocalOverviewStatus } | { stamp: string }> {
  let run = localScanService.get(rootId);
  if (!run) {
    // 冷启动时服务层快照是空的；概览自己补一次对账，不要求调用方先跑过 `loadLatest`
    await localScanService.loadLatest([rootId]);
    run = localScanService.get(rootId);
  }
  if (!run) return { skip: 'no_run' };
  if (RUNNING_STATES.includes(run.state)) return { skip: 'running' };
  return { stamp: `${run.id}:${run.updatedAt}` };
}

async function compute(rootId: string, stamp: string): Promise<LocalRootOverview> {
  const startedAt = Date.now();
  const pass: Pass = {
    total: 0,
    kindCounts: emptyKindCounts(),
    missing: 0,
    permissionRequired: 0,
    recent: [],
    stemsByDir: new Map<string, string[]>(),
    subtitleRecorded: 0,
    subtitleOverflow: false,
  };
  try {
    const out = await localFileRepo.scanEntries(rootId, (rows) => {
      consumeRows(pass, rows);
    });
    const overview: LocalRootOverview = {
      rootId,
      status: 'ready',
      total: pass.total,
      kindCounts: pass.kindCounts,
      missing: pass.missing,
      permissionRequired: pass.permissionRequired,
      recent: finalizeRecent(pass),
      scanned: out.scanned,
      durationMs: Date.now() - startedAt,
    };
    cache.set(rootId, { stamp, overview });
    // 这条 info 是真机验收读数的来源（首页整根核对到底花多久），别删
    logger.info('本地片库概览核对完成', {
      rootId,
      total: overview.total,
      missing: overview.missing,
      permissionRequired: overview.permissionRequired,
      recent: overview.recent.length,
      subtitleOverflow: pass.subtitleOverflow,
      durationMs: overview.durationMs,
    });
    return overview;
  } catch (e) {
    // 失败不进缓存：下一次触发（轮次落定 / 回到首页）还得再试一次
    logger.warn('本地片库概览核对失败', { rootId, error: toErrorShape(e).message });
    return blank(rootId, 'failed', Date.now() - startedAt);
  }
}

export const localLibraryOverviewService = {
  /**
   * 单根概览。同根并发合一次；命中缓存不重读游标。
   * 扫描在跑或没有台账时**不读索引**，只回状态，由界面决定说什么。
   */
  async overviewOf(rootId: string): Promise<LocalRootOverview> {
    const plan = await planFor(rootId);
    if ('skip' in plan) return blank(rootId, plan.skip);
    const hit = cache.get(rootId);
    if (hit && hit.stamp === plan.stamp) return hit.overview;
    const pending = inflight.get(rootId);
    if (pending) return pending;
    const task = compute(rootId, plan.stamp);
    inflight.set(rootId, task);
    try {
      return await task;
    } finally {
      if (inflight.get(rootId) === task) inflight.delete(rootId);
    }
  },

  /**
   * 多根概览：串行跑。首屏一次最多 10 个根（`LOCAL_ROOT_MAX_COUNT`），
   * 并发跑等于同时握 10 份游标缓冲；单根读失败只标该根，不影响别的根说真话。
   */
  async overviewOfAll(rootIds: readonly string[]): Promise<Record<string, LocalRootOverview>> {
    const out: Record<string, LocalRootOverview> = {};
    for (const rootId of rootIds) {
      try {
        // `this` 在解构调用时会丢，这里显式绑定服务对象
        out[rootId] = await localLibraryOverviewService.overviewOf(rootId);
      } catch (e) {
        // `overviewOf` 自己已把游标读失败归一成 `failed`；这里兜的是台账/取库那一层出错
        logger.warn('本地片库概览取数失败', { rootId, error: toErrorShape(e).message });
        out[rootId] = blank(rootId, 'failed');
      }
    }
    return out;
  },

  /** 合并多根结果为首页视图（只有 `ready` 的根计入数字，失败根只把 `anyFailed` 抬起来） */
  summarize(map: Record<string, LocalRootOverview>): LocalLibrarySummary {
    const summary: LocalLibrarySummary = {
      ready: false,
      anyFailed: false,
      anyRunning: false,
      anyNoRun: false,
      total: 0,
      kindCounts: emptyKindCounts(),
      missing: 0,
      permissionRequired: 0,
      recent: [],
    };
    for (const overview of Object.values(map)) {
      if (overview.status === 'ready') {
        summary.ready = true;
        summary.total += overview.total;
        summary.missing += overview.missing;
        summary.permissionRequired += overview.permissionRequired;
        for (const kind of KIND_KEYS) summary.kindCounts[kind] += overview.kindCounts[kind] ?? 0;
        summary.recent.push(...overview.recent);
        continue;
      }
      if (overview.status === 'failed') summary.anyFailed = true;
      else if (overview.status === 'running') summary.anyRunning = true;
      else summary.anyNoRun = true;
    }
    summary.recent.sort((a, b) => {
      if (a.firstSeenAt !== b.firstSeenAt) return b.firstSeenAt - a.firstSeenAt;
      return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
    });
    if (summary.recent.length > LOCAL_OVERVIEW_RECENT_LIMIT) {
      summary.recent.length = LOCAL_OVERVIEW_RECENT_LIMIT;
    }
    return summary;
  },

  /**
   * 丢掉缓存。`rootId` 省略 = 全清（台账被清、根被移除这类「结构变了」的场合）。
   * 只清缓存不打断在途：那一轮跑完写进去的是它自己那一轮的戳，不会串到别的轮次上。
   */
  invalidate(rootId?: string): void {
    if (rootId) cache.delete(rootId);
    else cache.clear();
  },
};

/** 测试用：清进程内缓存与在途（与仓内其它 `__reset*` 口径一致） */
export function __resetLocalLibraryOverview(): void {
  cache.clear();
  inflight.clear();
}
