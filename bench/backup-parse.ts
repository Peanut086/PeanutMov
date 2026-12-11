/**
 * BK-03 批次 E：备份解析卸载基准跑分页（**不进生产包**）
 *
 * 只在 dev 服务下可达（`/bench/backup-parse.html`），没有注册路由、不被 `index.html` 引用，
 * 所以 `vite build` 的入口里没有它（与 SE-03 批次 D 的 `local-search.html` 同一口径）。
 * 它存在的意义是把 §5.7 验收里那句「万级文件备份不在主线程长时间阻塞」变成可复现的读数，
 * 而不是事后写的一段散文。
 *
 * 两条臂用的是**生产代码**，不是复刻：
 * - `main`：`parseBackupText(await file.text())`，即 Worker 缺席时 `parseBackup` 走的那条路；
 * - `worker`：`acquireBackupParseWorker()` + `parse(file)` + `dispose()`，即真机上走的那条路。
 *
 * 除耗时之外每臂都量主线程被占用的证据（`longtask` 条目 + 20ms 定时器漂移），因为验收标准
 * 问的是「主线程阻塞」而不是「总耗时」——卸载之后这两件事必然分开：总耗时含结构化克隆的往返，
 * 可能不降反升；主线程占用才是这一批要买的东西。
 *
 * 每次跑完还比对两条臂的结果签名：这是决策 D8 档 1 的前提（一份实现、两个入口）。签名不等
 * 就说明链分叉了，此时任何耗时数字都没有意义，报告里先按失败处理。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { parseBackupText } from '@/services/backupParse';
import { acquireBackupParseWorker } from '@/services/backupParseWorkerClient';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { settingsService } from '@/services/settingsService';
import { statsOf } from '@/services/searchDiagnostics';
import { BACKUP_LOCAL_INDEX_MAX_FILES, BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import { clearDataset, seedDataset, seededWorks } from './localSearchDataset';
import type { BackupFile } from '@/types';

/** 合成根：只存在于基准 profile，跑完 `clear()` 连根带两张投影表一起抹掉 */
const BENCH_URI = 'local-fs:BK03E-backup-parse#synthetic';
const ROOT = localRootIdOf(BENCH_URI);

type Arm = 'main' | 'worker';
type Phase = 'boot' | 'ready' | 'error';

interface PrepareReport {
  ok: boolean;
  error: string | null;
  worksRequested: number;
  filesPerWork: number;
  worksInStore: number;
  /** 库里已有同量级数据时 `replaceRoot` 仍会重铺：这一格只说明本轮铺了多久 */
  seedMs: number;
  fileRows: number;
  /** 备份正文字节与解析后的节点数——「万级」是否名副其实要看这两个，不看请求量 */
  bytes: number;
  digest: string | null;
  libraryFiles: number;
  libraryWorks: number;
  /** `referenced` 说明全量索引开关没生效，这一档测的就不是万级文件备份 */
  libraryScope: string;
  /** 触到 `BACKUP_LOCAL_INDEX_MAX_FILES` 即为真：这一档只测到上限，不是全量 */
  truncated: boolean;
  indexCap: number;
  schemaVersion: number;
  exportMs: number;
}

/**
 * 一次占用采样。
 *
 * `ticks` 必须报出来：漂移法只有在「采样窗口里定时器真的跑过」时才算读数，
 * 跑分页里整段解析常常落在同一个任务内（`await file.text()` 之后都是微任务），
 * 不补等一拍的话 `maxBlockMs` 会恒为 0——那是探针失效，不是没有阻塞。
 */
interface ProbeReading {
  longTaskCount: number;
  longTaskMaxMs: number;
  longTaskSumMs: number;
  /** 定时器相对应到时刻的最大迟到量：50ms 以下的占用只有它看得见 */
  maxBlockMs: number;
  ticks: number;
}

interface Pass extends ProbeReading {
  arm: Arm;
  round: number;
  /** 本轮内的次序（ABBA 的第几位），用来查次序本身有没有影响 */
  order: number;
  totalMs: number;
  signature: string;
}

interface RunConfig {
  rounds: number;
  warmup: number;
}

interface Stats {
  count: number;
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  stdev: number;
}

interface RunReport {
  workerAvailable: boolean;
  equivalent: boolean;
  passes: Pass[];
  totalMs: Record<Arm, Stats>;
  maxBlockMs: Record<Arm, Stats>;
  longTask: Record<Arm, { count: number; sumMs: number; maxMs: number }>;
  signatures: Partial<Record<Arm, string>>;
}

const state: { phase: Phase; error: string | null; prepare: PrepareReport | null; rounds: RunReport | null; text: string; file: File | null } = {
  phase: 'boot',
  error: null,
  prepare: null,
  rounds: null,
  text: '',
  file: null,
};

function num(name: string, fallback: number): number {
  const raw = new URLSearchParams(location.search).get(name);
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function setStatus(message: string): void {
  const box = document.getElementById('status');
  if (box) box.textContent = message;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;
/** 采样收尾时额外让出的时间，够 20ms 的定时器补跑两拍 */
const tickWaitMs = 60;

/**
 * 结果签名：解析产物的规模指纹。
 *
 * 不逐字节比（无害差异会把报告算成失败），也不比长度（长度相同、内容错位照样通过）。
 * 取各分段的条数与摘要字段，够暴露「某条臂少解析了一段」。
 */
function signatureOf(file: BackupFile): string {
  const lib = file.localLibrary;
  return [
    `v${file.schemaVersion}`,
    `src${file.sources.length}`,
    `sub${file.subscriptions.length}`,
    `his${file.history.length}`,
    `fav${file.favorites.length}`,
    `skip${file.skipMarks.length}`,
    `kv${file.kvEntries.length}`,
    `live${file.lives.length}`,
    `dl${file.downloads.length}`,
    lib
      ? `lib${lib.roots.length}/${lib.files.length}/${lib.works.length}/${lib.truncated ? 'T' : 'F'}`
      : 'lib:null',
    `dig${file.digest ? file.digest.slice(0, 12) : 'none'}`,
  ].join('|');
}

/** 主线程占用探针：`longtask` 只在 ≥50ms 时入队，所以另配 20ms 定时器看更细的停顿 */
function startProbe(): () => ProbeReading {
  const durations: number[] = [];
  let observer: PerformanceObserver | null = null;
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) durations.push(round1(entry.duration));
    });
    observer.observe({ entryTypes: ['longtask'] });
  } catch {
    observer = null;
  }
  const tickMs = 20;
  let due = performance.now() + tickMs;
  let maxBlock = 0;
  let ticks = 0;
  const timer = window.setInterval(() => {
    const now = performance.now();
    maxBlock = Math.max(maxBlock, now - due);
    due = now + tickMs;
    ticks += 1;
  }, tickMs);
  return () => {
    window.clearInterval(timer);
    // 长任务在任务结束后才投递，收尾瞬间的最后一条可能还没进回调：宁可少报也不猜
    observer?.disconnect();
    return {
      longTaskCount: durations.length,
      longTaskMaxMs: durations.length ? Math.max(...durations) : 0,
      longTaskSumMs: round1(durations.reduce((acc, v) => acc + v, 0)),
      maxBlockMs: round1(maxBlock),
      ticks,
    };
  };
}

/** 登记基准根。`collectLocalLibrary` 只收已登记的根——不登记的话备份里根本没有 `localLibrary` 这一节 */
async function ensureRoot(): Promise<void> {
  const now = Date.now();
  await localRootRepo.save({
    id: ROOT,
    platform: 'web',
    uri: BENCH_URI,
    displayName: 'BK-03E 基准根（合成）',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: now,
    lastScanAt: now,
    addedAt: now,
    updatedAt: now,
    handle: null,
  });
}

async function prepare(): Promise<PrepareReport> {
  const works = num('works', 10_000);
  const filesPerWork = num('files', 2);
  const seed = num('seed', 20261211);
  const report: PrepareReport = {
    ok: false,
    error: null,
    worksRequested: works,
    filesPerWork,
    worksInStore: 0,
    seedMs: 0,
    fileRows: 0,
    bytes: 0,
    digest: null,
    libraryFiles: 0,
    libraryWorks: 0,
    libraryScope: 'none',
    truncated: false,
    indexCap: BACKUP_LOCAL_INDEX_MAX_FILES,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportMs: 0,
  };
  setStatus(`prepare：铺 ${works} 部 × ${filesPerWork} 条文件行…`);
  try {
    const before = await seededWorks(ROOT);
    await ensureRoot();
    // 全量索引默认关（BK-02 决策 U2）：不打开就没有 `localLibrary.files`，这一档测的不是万级文件备份
    await settingsService.update({ backup: { localFullIndexEnabled: true } });
    const seeded = await seedDataset({ works, rootId: ROOT, seed, filesPerWork });
    report.worksInStore = seeded.works;
    report.seedMs = seeded.ms;
    report.fileRows = await localFileRepo.countByRoot(ROOT);

    const startedAt = performance.now();
    const blob = await backupService.exportData({ includeCredentials: false });
    report.exportMs = Math.round(performance.now() - startedAt);
    state.text = await blob.text();
    state.file = new File([state.text], 'bench-backup.json', { type: 'application/json' });
    const raw = JSON.parse(state.text) as BackupFile;
    report.bytes = state.text.length;
    report.digest = raw.digest ?? null;
    report.libraryFiles = raw.localLibrary?.files.length ?? 0;
    report.libraryWorks = raw.localLibrary?.works.length ?? 0;
    report.libraryScope = raw.localLibrary?.scope ?? 'none';
    report.truncated = raw.localLibrary?.truncated ?? false;
    report.ok = true;
    state.phase = 'ready';
    setStatus(
      `ready：口径 ${report.libraryScope}，文件节点 ${report.libraryFiles} / 作品 ${report.libraryWorks}（库里原有作品 ${before}），` +
        `正文 ${(report.bytes / 1024 / 1024).toFixed(2)} MB，导出 ${report.exportMs}ms` +
        (report.truncated ? `（触 ${report.indexCap} 行上限）` : ''),
    );
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
    state.phase = 'error';
    state.error = report.error;
    setStatus(`失败：${report.error}`);
  }
  state.prepare = report;
  render();
  return report;
}

async function runArm(arm: Arm, round: number, order: number): Promise<Pass> {
  const file = state.file;
  if (!file) throw new Error('先 prepare');
  const stop = startProbe();
  const startedAt = performance.now();
  let signature = '';
  if (arm === 'main') {
    signature = signatureOf(await parseBackupText(await file.text()));
  } else {
    const client = acquireBackupParseWorker();
    if (!client) throw new Error('Worker 不可用（本环境没有 Worker 构造）');
    try {
      const outcome = await client.parse(file);
      if (outcome.status !== 'parsed') throw new Error(`Worker 返回 ${outcome.status}`);
      signature = signatureOf(outcome.file);
    } finally {
      client.dispose();
    }
  }
  const totalMs = round1(performance.now() - startedAt);
  // 补等一拍：整段解析占住的那个任务里定时器跑不到，被推迟的到期回调要等让出主线程才补跑，
  // 那才是 maxBlockMs 的读数来源。不等的话这一格恒为 0（实测踩过）。
  await new Promise((res) => window.setTimeout(res, tickWaitMs));
  return { arm, round, order, totalMs, signature, ...stop() };
}

async function run(cfg: RunConfig): Promise<RunReport> {
  if (!state.file) throw new Error('先 prepare');
  const sequence: Arm[] = ['main', 'worker', 'worker', 'main'];
  const passes: Pass[] = [];
  const workerAvailable = acquireBackupParseWorker() !== null;
  setStatus(`run：预热 ${cfg.warmup} 遍…`);
  for (let i = 0; i < cfg.warmup; i += 1) await runArm(sequence[i % sequence.length]!, 0, i);
  for (let round = 1; round <= cfg.rounds; round += 1) {
    setStatus(`run：第 ${round}/${cfg.rounds} 轮（ABBA）…`);
    for (let i = 0; i < sequence.length; i += 1) passes.push(await runArm(sequence[i]!, round, i));
  }
  const pick = (arm: Arm): Pass[] => passes.filter((pass) => pass.arm === arm);
  const longTaskOf = (arm: Arm) => {
    const list = pick(arm);
    return {
      count: list.reduce((acc, pass) => acc + pass.longTaskCount, 0),
      sumMs: round1(list.reduce((acc, pass) => acc + pass.longTaskSumMs, 0)),
      maxMs: list.length ? Math.max(...list.map((pass) => pass.longTaskMaxMs)) : 0,
    };
  };
  const signatures: Partial<Record<Arm, string>> = {};
  for (const arm of ['main', 'worker'] as Arm[]) signatures[arm] = pick(arm)[0]?.signature ?? '';
  const report: RunReport = {
    workerAvailable,
    equivalent: signatures.main !== '' && signatures.main === signatures.worker,
    passes,
    totalMs: {
      main: statsOf(pick('main').map((pass) => pass.totalMs)),
      worker: statsOf(pick('worker').map((pass) => pass.totalMs)),
    },
    maxBlockMs: {
      main: statsOf(pick('main').map((pass) => pass.maxBlockMs)),
      worker: statsOf(pick('worker').map((pass) => pass.maxBlockMs)),
    },
    longTask: { main: longTaskOf('main'), worker: longTaskOf('worker') },
    signatures,
  };
  state.rounds = report;
  setStatus(
    `done：${cfg.rounds} 轮 ABBA，两条臂结论一致=${report.equivalent ? '是' : '否'}；` +
      `耗时中位 主线程 ${report.totalMs.main.median}ms / Worker ${report.totalMs.worker.median}ms，` +
      `主线程最长占用 ${report.maxBlockMs.main.max}ms / ${report.maxBlockMs.worker.max}ms`,
  );
  render();
  return report;
}

function render(): void {
  const box = document.getElementById('report');
  if (box) box.textContent = JSON.stringify({ prepare: state.prepare, rounds: state.rounds }, null, 2);
}

const api = {
  state,
  rootId: ROOT,
  constants: { indexCap: BACKUP_LOCAL_INDEX_MAX_FILES, schemaVersion: BACKUP_SCHEMA_VERSION },
  prepare,
  run,
  clear: async (): Promise<string> => {
    await clearDataset(ROOT);
    await localRootRepo.remove(ROOT);
    state.text = '';
    state.file = null;
    state.prepare = null;
    state.rounds = null;
    setStatus('已清场');
    return 'cleared';
  },
};

(window as unknown as { __BK03E: typeof api }).__BK03E = api;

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
bind('btn-run', () => run({ rounds: num('rounds', 3), warmup: num('warmup', 1) }));
bind('btn-clear', api.clear);

setStatus('boot：等 driver 调 prepare()');
