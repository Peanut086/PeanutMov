/**
 * SE-03 批次 A：本地搜索的观测层（纯内存、零 IO）
 *
 * 一句话职责：**把「慢在哪一段」变成可核对的数**——索引耗时、扫行数、候选数、截断数、
 * 降级档位、渲染耗时，一次查询一条样本，外加累计计数。
 *
 * 三条口径决定这块形状：
 * 1. **不落盘**（决策 D3）。不进 kv、不进备份、不占 `DB_VERSION` 版位。要长期留痕就走
 *    `logger`——日志页有 3 天保留与分享导出，真机取证的既有通道，不在这里再造一份存储。
 * 2. **不碰 `logger` 本体**（它标注 SCF 冻结、PKG-B 只读）。这里只是它的一个调用方；
 *    每轮查询打一条 debug，只有真降级的那几轮才升到 info，免得生产日志被按键防抖刷满。
 * 3. **它是基准报告的原料，不是基准本身**。跑分与 A/B 在 `bench/` + `scripts/bench-local-search.cjs`，
 *    那里读的就是 `snapshot()`。所以这里必须能被页面外读取，且不自带任何定时器或采样循环。
 */
import { LOCAL_SEARCH_DEGRADE_LADDER, LOCAL_SEARCH_DIAG_RING_SIZE } from '@/shared/constants';
import { logger } from '@/shared/logger';

/** 这一轮关键词查询最终走的哪条路 */
export type SearchQueryPath =
  /** 倒排给了候选（可能降过档） */
  | 'index'
  /** 索引不可用，退回全表逐条打分 */
  | 'scan'
  /** 没关键词，纯浏览 */
  | 'plain';

/** 索引侧停下来的原因；`none` = 一同行没触顶就正常收工 */
export type SearchStopReason = 'none' | 'token_cap' | 'budget' | 'deadline';

export interface SearchQuerySample {
  id: number;
  /** `performance.now()` 采样时刻；渲染耗时对它取差值，所以两处必须同一把尺 */
  at: number;
  path: SearchQueryPath;
  keywordLen: number;
  /** 采纳那一档实际送进倒排的 token 数 */
  tokens: number;
  /** 采纳的档位（0 = 未降级） */
  level: number;
  /** 为拿到这一档结果一共试过几档 */
  attempts: number;
  stopReason: SearchStopReason;
  indexMissing: boolean;
  indexPartial: boolean;
  tooMany: boolean;
  /** 倒排累计扫过多少行（含按字段跳过的行——扫行才是真正花钱的地方） */
  visited: number;
  /** 采纳档 returned 的候选作品数 */
  candidates: number;
  /** 投影侧扫过多少行 `localWorks` */
  scanned: number;
  /** 通过筛选进入排序的行数 */
  matched: number;
  /** 倒排查询累计耗时（含降档重跑） */
  indexMs: number;
  /** `queryLocalLibrary` 整轮耗时 */
  totalMs: number;
  /** 数据落定 → 第二帧绘制完成的耗时；视图没接上时为 null（不猜） */
  renderMs: number | null;
}

export interface SearchStats {
  count: number;
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  /** 总体标准差——方案验收里的「波动」就用它 + min/max 一起报 */
  stdev: number;
}

export interface SearchBuildSample {
  id: number;
  at: number;
  rootId: string;
  outcome: string;
  works: number;
  rows: number;
  durationMs: number;
  /** 分词这一段的累计耗时（Worker 与主线程降级都算在内） */
  tokenizeMs: number;
  /** 这一轮有多少批是分词 Worker 挂了之后在主线程跑的 */
  workerFallbackBatches: number;
}

export interface SearchCounters {
  queries: number;
  byPath: Record<SearchQueryPath, number>;
  /** 下标 = 档位，值 = 该档被采纳的次数（方案验收：所有降级都有可观测计数） */
  levelHits: number[];
  /** 下标 = 档位，值 = 该档试过但触顶被弃用的次数 */
  levelRejects: number[];
  indexMissing: number;
  indexPartial: number;
  tooMany: number;
  aborted: number;
  builds: number;
  buildPartial: number;
  buildFailed: number;
  workerFallbackBatches: number;
}

export interface SearchDiagnosticsSnapshot {
  samples: SearchQuerySample[];
  builds: SearchBuildSample[];
  counters: SearchCounters;
  stats: {
    totalMs: SearchStats;
    indexMs: SearchStats;
    visited: SearchStats;
    scanned: SearchStats;
    renderMs: SearchStats;
  };
}

/** 空样本集的统计口径：全 0 而不是 NaN——报告里「没测到」要能读成「没测到」 */
export const EMPTY_STATS: SearchStats = {
  count: 0,
  mean: 0,
  median: 0,
  p95: 0,
  min: 0,
  max: 0,
  stdev: 0,
};

/**
 * 均值 / 中位 / p95 / 波动。纯函数，基准报告与单测共用一把尺。
 *
 * p95 取**最近秩**（升序后取第 `ceil(0.95n)` 个）而不是插值：样本只有几十到几百个时，
 * 插值会把一个不存在的观测值编出来，而这里要报的是「最慢的那几次真实长什么样」。
 */
export function statsOf(values: readonly number[]): SearchStats {
  const n = values.length;
  if (n === 0) return { ...EMPTY_STATS };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? sorted[mid]! : ((sorted[mid - 1]! + sorted[mid]!) / 2);
  const mean = sum / n;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / n;
  const rank = Math.min(n, Math.max(1, Math.ceil(0.95 * n)));
  return {
    count: n,
    mean: round3(mean),
    median: round3(median),
    p95: round3(sorted[rank - 1]!),
    min: round3(sorted[0]!),
    max: round3(sorted[n - 1]!),
    stdev: round3(Math.sqrt(variance)),
  };
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function emptyCounters(ladderSize: number): SearchCounters {
  return {
    queries: 0,
    byPath: { index: 0, scan: 0, plain: 0 },
    levelHits: Array.from({ length: ladderSize }, () => 0),
    levelRejects: Array.from({ length: ladderSize }, () => 0),
    indexMissing: 0,
    indexPartial: 0,
    tooMany: 0,
    aborted: 0,
    builds: 0,
    buildPartial: 0,
    buildFailed: 0,
    workerFallbackBatches: 0,
  };
}

let samples: SearchQuerySample[] = [];
let builds: SearchBuildSample[] = [];
let counters = emptyCounters(LOCAL_SEARCH_DEGRADE_LADDER.length);
let seq = 0;

function bump(list: number[], index: number): void {
  while (list.length <= index) list.push(0);
  list[index] = (list[index] ?? 0) + 1;
}

function pushRing<T>(list: T[], item: T, cap: number): T[] {
  const next = [...list, item];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/** 采样时刻（与 `performance.now()` 同一把尺，渲染耗时才敢直接相减） */
function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export const searchDiagnostics = {
  /** 开一条样本：调用方拿到 id，中途异常也能按 id 记一条不完整的账 */
  begin(): number {
    seq += 1;
    return seq;
  },

  recordQuery(sample: Omit<SearchQuerySample, 'id' | 'at' | 'renderMs'> & { id: number }): void {
    samples = pushRing(samples, { ...sample, at: now(), renderMs: null }, LOCAL_SEARCH_DIAG_RING_SIZE);
    counters.queries += 1;
    counters.byPath[sample.path] += 1;
    bump(counters.levelHits, sample.level);
    if (sample.indexMissing) counters.indexMissing += 1;
    if (sample.indexPartial) counters.indexPartial += 1;
    if (sample.tooMany) counters.tooMany += 1;
    // 降级是要人知道的：只有真的降了档或说了「结果过多」才升 info（生产日志级别是 info）
    if (sample.level > 0 || sample.tooMany) {
      logger.info('本地搜索降级', {
        path: sample.path,
        level: sample.level,
        attempts: sample.attempts,
        stopReason: sample.stopReason,
        tooMany: sample.tooMany,
        tokens: sample.tokens,
        visited: sample.visited,
        candidates: sample.candidates,
        indexMs: sample.indexMs,
        totalMs: sample.totalMs,
      });
    } else if (sample.path !== 'plain') {
      // 纯浏览（换排序、翻页）不写日志：它没有降级可言，一次一打会把日志环挤满，
      // 把真正的报错顶出保留窗。样本照样留在内存里给基准报告用。
      logger.debug('本地搜索读数', {
        path: sample.path,
        level: sample.level,
        indexMissing: sample.indexMissing,
        indexPartial: sample.indexPartial,
        visited: sample.visited,
        candidates: sample.candidates,
        scanned: sample.scanned,
        matched: sample.matched,
        indexMs: sample.indexMs,
        totalMs: sample.totalMs,
      });
    }
  },

  /** 取消的那一轮：不留样本，只留计数（取消是用户行为，混进耗时分布会污染 p95） */
  noteAbort(): void {
    counters.aborted += 1;
  },

  /**
   * 降档重跑试出来但被弃用的那一档。
   *
   * 单独记而不是并进 `levelHits`：阶梯的代价是「试了几档」，采纳的档位说明不了成本；
   * 两个数放一起才看得出「L0 触顶 100 次、最终落在 L2 的是 3 次」这类真实分布。
   */
  noteLevelReject(level: number): void {
    bump(counters.levelRejects, level);
  },

  /**
   * 视图量完「数据落定 → 第二帧绘制完成」后回填最近一条样本。
   *
   * 只回填最后一条：渲染必然跟在本轮查询之后，中间插不进第二次查询（防抖 300ms +
   * 代次闸门）。真插进来了，宁可把这条丢掉也不要把耗时记到别的样本上。
   */
  attachRenderMs(): void {
    const last = samples[samples.length - 1];
    if (!last || last.renderMs !== null) return;
    last.renderMs = round3(Math.max(0, now() - last.at));
  },

  recordBuild(sample: Omit<SearchBuildSample, 'id' | 'at'> & { id: number }): void {
    builds = pushRing(builds, { ...sample, at: now() }, LOCAL_SEARCH_DIAG_RING_SIZE);
    counters.builds += 1;
    if (sample.outcome === 'partial') counters.buildPartial += 1;
    if (sample.outcome === 'failed') counters.buildFailed += 1;
    if (sample.workerFallbackBatches > 0) {
      counters.workerFallbackBatches += sample.workerFallbackBatches;
    }
  },

  counters(): SearchCounters {
    return JSON.parse(JSON.stringify(counters)) as SearchCounters;
  },

  samples(): SearchQuerySample[] {
    return samples.map((sample) => ({ ...sample }));
  },

  builds(): SearchBuildSample[] {
    return builds.map((sample) => ({ ...sample }));
  },

  /** 基准跑分页与诊断读取的唯一出口 */
  snapshot(): SearchDiagnosticsSnapshot {
    const ms = samples.map((s) => s.totalMs);
    const indexMs = samples.map((s) => s.indexMs);
    const visited = samples.map((s) => s.visited);
    const scanned = samples.map((s) => s.scanned);
    const renderMs = samples.map((s) => s.renderMs).filter((v): v is number => v !== null);
    return {
      samples: this.samples(),
      builds: this.builds(),
      counters: this.counters(),
      stats: {
        totalMs: statsOf(ms),
        indexMs: statsOf(indexMs),
        visited: statsOf(visited),
        scanned: statsOf(scanned),
        renderMs: statsOf(renderMs),
      },
    };
  },

  __reset(): void {
    samples = [];
    builds = [];
    counters = emptyCounters(LOCAL_SEARCH_DEGRADE_LADDER.length);
    seq = 0;
  },
};
