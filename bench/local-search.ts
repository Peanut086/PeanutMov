/**
 * SE-03 批次 D：本地搜索基准跑分页（**不进生产包**）
 *
 * 只在 dev 服务下可达（`/bench/local-search.html`），没有注册路由、不被 `index.html` 引用，
 * 因此 `vite build` 的入口里没有它（决策 D5）。它存在的意义是把方案验收里那句
 * 「基准报告包含均值、中位数、p95 和波动」变成能重复执行的命令，而不是事后补的一段散文。
 *
 * 三个出口：
 * - `prepare()`：铺数据 + 重建索引 + 等就绪，返回数据侧读数（含决策 D1 要的「真实 token 分布」）；
 * - `run(cfg)`：按关键词集跑若干轮（可 A/B：批次 C 的候选点查开/关），返回逐词读数与统计；
 * - 页面同时渲染同一份摘要，便于人眼核对与截图取证。
 *
 * 驱动在 `scripts/bench-local-search.cjs`（CDP），它用 `awaitPromise` 调这里挂出的函数。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP } from '@/db/kvKeys';
import { libraryService } from '@/services/libraryService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { searchDiagnostics, statsOf, type SearchStats } from '@/services/searchDiagnostics';
import { tokenizeQueryRanked } from '@/services/localSearchTokenizer';
import {
  LOCAL_SEARCH_DEGRADE_LADDER,
  LOCAL_SEARCH_INDEX_MAX_ROWS,
  LOCAL_SEARCH_QUERY_TOP_K,
  LOCAL_WORKS_QUERY_SCAN_CAP,
} from '@/shared/constants';
import { BENCH_KEYWORDS, clearDataset, seedDataset, seededWorks, type DatasetSpec } from './localSearchDataset';

const ROOT = 'lr:bench-se03';
const PAGE_SIZE = 60;

type Phase = 'boot' | 'ready' | 'error';

interface RunConfig {
  rounds: number;
  warmup: number;
  abba: boolean;
  /** 只跑前几个关键词（0 = 全跑）。50k 档一次建索引就要几十秒，词集不必每次都全跑 */
  limitKeywords: number;
}

interface KeywordRun {
  keyword: string;
  queryTokens: number;
  totalMs: number;
  indexMs: number;
  visited: number;
  candidates: number;
  scanned: number;
  matched: number;
  level: number;
  attempts: number;
  stopReason: string;
  tooMany: boolean;
  indexMissing: boolean;
  indexPartial: boolean;
}

interface RoundRun {
  label: string;
  candidateLookup: boolean;
  runs: KeywordRun[];
  stats: { totalMs: SearchStats; indexMs: SearchStats; visited: SearchStats; scanned: SearchStats };
  counters: ReturnType<typeof searchDiagnostics.counters>;
}

interface PrepareReport {
  ok: boolean;
  error: string | null;
  worksRequested: number;
  worksInStore: number;
  seededNow: boolean;
  seedMs: number;
  fileRows: number;
  indexRows: number;
  indexRowsCap: number;
  indexCapHit: boolean;
  indexRowsPerWork: number;
  indexState: string;
  buildMs: number;
  workerFallbackBatches: number;
  /**
   * 决策 D1 要的那份读数：每个基准词实际展开出多少查询 token（截到 L0 上限）。
   * 上限该不该抬，看的是这个分布 + `indexRowsPerWork`，不是拍脑袋。
   */
  queryTokenSpread: Array<{ keyword: string; tokens: number }>;
}

const state: { phase: Phase; error: string | null; prepare: PrepareReport | null; rounds: RoundRun[] } = {
  phase: 'boot',
  error: null,
  prepare: null,
  rounds: [],
};

function num(key: string, fallback: number): number {
  const raw = Number(new URLSearchParams(location.search).get(key));
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function flag(key: string): boolean {
  return new URLSearchParams(location.search).get(key) === '1';
}

function datasetSpec(): DatasetSpec {
  return {
    works: num('works', 1_000),
    rootId: ROOT,
    seed: num('seed', 20_261_210) || 1,
    filesPerWork: num('files', 0),
  };
}

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

/**
 * 倒排清账：行 + 每根的「已建」戳。
 *
 * 戳必须一起删——投影的 `builtAt` 是数据集里的定值，留着它 `buildOnce` 会判
 * 「无变化」直接 skip，页面就在**空索引**上量出一轮漂亮的全表扫描耗时。
 */
async function clearIndex(): Promise<void> {
  await localSearchIndexRepo.clearAll();
  const keys = await kvRepo.keys();
  await Promise.all(
    keys.filter((key) => key.startsWith(KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP)).map((key) => kvRepo.delete(key)),
  );
  searchDiagnostics.__reset();
}

async function waitIndexReady(timeoutMs: number): Promise<{ state: string; lastError: string | null } | null> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const self = localSearchIndexService.statuses.value[ROOT];
    if (self && (self.state === 'ready' || self.state === 'failed')) {
      return { state: self.state, lastError: self.lastError ?? null };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

/** 铺数据（规格一致才复用）→ 清索引 → 强制重建 → 等 ready */
async function prepare(): Promise<PrepareReport> {
  const spec = datasetSpec();
  const existing = await seededWorks(ROOT);
  // 只看部数不够：`--files` 变了但部数没变，库里仍是上一档的文件行，L1（减少字段）就在
  // 一个「根本没有 fileName 行」的索引上被测——量到的「无收益」是假的。
  const existingFiles = await localFileRepo.countByRoot(ROOT);
  const wantFiles = existing * spec.filesPerWork;
  const reseed = flag('reseed') || existing !== spec.works || existingFiles !== wantFiles;
  setStatus(`seed ${spec.works} works${reseed ? '' : '（已铺，跳过）'}…`);
  const seeded = reseed
    ? await seedDataset(spec)
    : { works: existing, rows: 0, fileRows: existingFiles, ms: 0 };

  setStatus(`build index for ${seeded.works} works…`);
  localSearchIndexService.start();
  await clearIndex();
  const buildStart = performance.now();
  localSearchIndexService.requestRebuild(ROOT);
  const settled = await waitIndexReady(spec.works > 20_000 ? 900_000 : 300_000);
  const buildMs = Math.round(performance.now() - buildStart);
  const indexRows = await localSearchIndexRepo.count();
  const lastBuild = searchDiagnostics.builds().at(-1);

  const report: PrepareReport = {
    ok: settled?.state === 'ready' && indexRows > 0,
    error: settled ? settled.lastError : '等待索引就绪超时',
    worksRequested: spec.works,
    worksInStore: seeded.works,
    seededNow: reseed,
    seedMs: seeded.ms,
    fileRows: seeded.fileRows,
    indexRows,
    indexRowsCap: LOCAL_SEARCH_INDEX_MAX_ROWS,
    indexCapHit: lastBuild?.outcome === 'partial' || indexRows >= LOCAL_SEARCH_INDEX_MAX_ROWS,
    indexRowsPerWork: seeded.works > 0 ? Math.round((indexRows / seeded.works) * 100) / 100 : 0,
    indexState: settled?.state ?? 'timeout',
    buildMs,
    workerFallbackBatches: lastBuild?.workerFallbackBatches ?? 0,
    queryTokenSpread: BENCH_KEYWORDS.map((keyword) => ({
      keyword,
      tokens: Math.min(tokenizeQueryRanked(keyword).length, LOCAL_SEARCH_DEGRADE_LADDER[0]!.maxTokens),
    })),
  };
  state.prepare = report;
  state.phase = report.ok ? 'ready' : 'error';
  state.error = report.error;
  setStatus(report.ok ? `ready：${indexRows} 行倒排 / ${seeded.works} 部` : `失败：${report.error ?? state.phase}`);
  render();
  return report;
}

async function runOne(keyword: string): Promise<KeywordRun> {
  const prevId = searchDiagnostics.samples().at(-1)?.id ?? 0;
  const startedAt = performance.now();
  const result = await libraryService.queryLocalLibrary({ keyword, pageSize: PAGE_SIZE });
  const totalMs = performance.now() - startedAt;
  // 环形缓冲可能已经把旧样本挤掉，所以按 id 认人，不按位置
  const sample = searchDiagnostics.samples().at(-1);
  const mine = sample && sample.id > prevId ? sample : undefined;
  return {
    keyword,
    queryTokens: mine?.tokens ?? 0,
    totalMs: Math.round(totalMs * 1000) / 1000,
    indexMs: mine?.indexMs ?? 0,
    visited: mine?.visited ?? 0,
    candidates: mine?.candidates ?? result.items.length,
    scanned: mine?.scanned ?? 0,
    matched: result.items.length,
    level: result.degradeLevel,
    attempts: mine?.attempts ?? 0,
    stopReason: mine?.stopReason ?? 'none',
    tooMany: result.tooMany,
    indexMissing: result.indexMissing,
    indexPartial: result.indexPartial,
  };
}

/** 一轮 = 关键词集全跑一遍；`abba` 时按 on/off/off/on 交替，避免单调漂移赖在结论里 */
async function run(cfg: RunConfig): Promise<RoundRun[]> {
  const keys = cfg.limitKeywords > 0 ? BENCH_KEYWORDS.slice(0, cfg.limitKeywords) : BENCH_KEYWORDS;
  const orders = cfg.abba ? [true, false, false, true] : [true];
  const out: RoundRun[] = [];
  for (let r = 0; r < cfg.rounds; r += 1) {
    const lookup = orders[r % orders.length]!;
    libraryService.setLocalCandidateLookup(lookup);
    setStatus(`round ${r + 1}/${cfg.rounds}（${lookup ? '点查开' : '点查关'}）预热 ${cfg.warmup} 遍…`);
    for (let w = 0; w < cfg.warmup; w += 1) {
      for (const keyword of keys) await runOne(keyword);
    }
    searchDiagnostics.__reset();
    setStatus(`round ${r + 1}/${cfg.rounds}（${lookup ? '点查开' : '点查关'}）取样…`);
    const runs: KeywordRun[] = [];
    for (const keyword of keys) runs.push(await runOne(keyword));
    out.push({
      label: `lookup-${lookup ? 'on' : 'off'}-r${r + 1}`,
      candidateLookup: lookup,
      runs,
      stats: {
        totalMs: statsOf(runs.map((x) => x.totalMs)),
        indexMs: statsOf(runs.map((x) => x.indexMs)),
        visited: statsOf(runs.map((x) => x.visited)),
        scanned: statsOf(runs.map((x) => x.scanned)),
      },
      counters: searchDiagnostics.counters(),
    });
  }
  state.rounds = out;
  setStatus(`done：${out.length} 轮 × ${keys.length} 词`);
  render();
  return out;
}

function render(): void {
  const box = document.getElementById('report');
  if (box) box.textContent = JSON.stringify({ prepare: state.prepare, rounds: state.rounds }, null, 2);
}

const api = {
  state,
  constants: {
    topK: LOCAL_SEARCH_QUERY_TOP_K,
    scanCap: LOCAL_WORKS_QUERY_SCAN_CAP,
    ladder: LOCAL_SEARCH_DEGRADE_LADDER.map((rung) => ({ ...rung })),
  },
  keywords: [...BENCH_KEYWORDS],
  prepare,
  run,
  clear: async (): Promise<string> => {
    await clearDataset(ROOT);
    await clearIndex();
    return 'cleared';
  },
  snapshot: () => searchDiagnostics.snapshot(),
};

(window as unknown as { __SE03: typeof api }).__SE03 = api;

/** 手动按钮与 driver 走同一批函数；CSP 是 `script-src 'self'`，所以只能在脚本里挂监听 */
function bind(id: string, task: () => Promise<unknown>): void {
  document.getElementById(id)?.addEventListener('click', () => {
    setStatus(`${id} 运行中…`);
    task().catch((e: unknown) => {
      state.phase = 'error';
      state.error = e instanceof Error ? e.message : String(e);
      setStatus(`失败：${state.error}`);
      render();
    });
  });
}

bind('btn-prepare', prepare);
bind('btn-run', () => run({ rounds: num('rounds', 1), warmup: num('warmup', 2), abba: false, limitKeywords: num('limit', 0) }));
bind('btn-abba', () => run({ rounds: num('rounds', 2), warmup: num('warmup', 2), abba: true, limitKeywords: num('limit', 0) }));
bind('btn-clear', clearDatasetOnly);

async function clearDatasetOnly(): Promise<string> {
  const done = await api.clear();
  setStatus('已清场');
  return done;
}

setStatus('boot：等 driver 调 prepare()');
