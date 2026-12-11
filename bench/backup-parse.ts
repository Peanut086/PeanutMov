/**
 * BK-03 批次 E：备份解析卸载基准跑分页（**不进生产包**）
 *
 * 只在 dev 服务下可达（`/bench/backup-parse.html`），没有注册路由、不被 `index.html` 引用，
 * 所以 `vite build` 的入口里没有它（与 SE-03 批次 D 的 `local-search.html` 同一口径）。
 * 它存在的意义是把 §5.7 验收里那句「万级文件备份不在主线程长时间阻塞」变成可复现的读数，
 * 而不是事后写的一段散文。
 *
 * 三条臂用的是**生产代码**，不是复刻：
 * - `main`：`parseBackupFile(file, { minStreamBytes: Infinity })`——一次性读正文 + `JSON.parse`，
 *   也就是 Worker 缺席、且文件不到流式门槛时生产会走的那条路；
 * - `stream`：`parseBackupFile(file, { minStreamBytes: 0 })`——同一入口、同一尾部（摘要 → 归一化），
 *   只把取正文换成按字节分块。两条臂的差值因此只可能来自分块本身，不掺别的变化；
 * - `worker`：`acquireBackupParseWorker()` + `parse(file)` + `dispose()`，即真机上走的那条路
 *   （按 `BACKUP_STREAM_MIN_BYTES` 自动选臂；2026-12-11 起该门槛不可达，所以 Worker 内部
 *   走的就是一次性读正文——这一臂测的是生产形态，`stream` 臂是被关掉的那条路的成本）。
 *
 * 除耗时之外每臂都量主线程被占用的证据（`longtask` 条目 + 20ms 定时器漂移），因为验收标准
 * 问的是「主线程阻塞」而不是「总耗时」——卸载之后这两件事必然分开：总耗时含结构化克隆的往返，
 * 可能不降反升；主线程占用才是这一批要买的东西。
 *
 * 内存读数是**每遍一组增量**而不是绝对值：跑分页在 `prepare()` 里已经把正文留了一份字符串
 * （`state.text`，基准自己的产物，生产路径没有这一份），所以只比「同一轮内 base → 解析完未回收」
 * 的增长。这一格要 Chrome 带 `--enable-precise-memory-info` 才不是量化值、带 `--js-flags=--expose-gc`
 * 才能收垃圾；两者缺席时相关字段如实报 `null`，不拿估算充数。
 *
 * 每次跑完还比对三条臂的结果签名：这是决策 D8 档 1 的前提（一份实现、两个入口）。签名不等
 * 就说明链分叉了，此时任何耗时数字都没有意义，报告里先按失败处理。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { digestInputOf, normalizeBackupFile, parseBackupFile } from '@/services/backupParse';
import { acquireBackupParseWorker } from '@/services/backupParseWorkerClient';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { settingsService } from '@/services/settingsService';
import { statsOf } from '@/services/searchDiagnostics';
import {
  BACKUP_STREAM_CHUNK_BYTES,
  BACKUP_STREAM_MIN_BYTES,
  byteSourceOf,
  readJsonStream,
} from '@/services/backupStream';
import { sha256HexOfBytes } from '@/shared/digest';
import { BACKUP_LOCAL_INDEX_MAX_FILES, BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import { clearDataset, seedDataset, seededWorks } from './localSearchDataset';
import type { BackupFile } from '@/types';

/** 合成根：只存在于基准 profile，跑完 `clear()` 连根带两张投影表一起抹掉 */
const BENCH_URI = 'local-fs:BK03E-backup-parse#synthetic';
const ROOT = localRootIdOf(BENCH_URI);

type Arm = 'main' | 'stream' | 'worker';
const ARMS: Arm[] = ['main', 'stream', 'worker'];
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
  /** 解析前的堆用量（已收过一轮垃圾）；`gc` 不可用时为 null */
  heapBaseMb: number | null;
  /** 解析刚返回、尚未收垃圾时的堆用量：本轮产生的垃圾还计着数，所以它是峰值代理 */
  heapPeakMb: number | null;
  heapGrowMb: number | null;
  /** 本遍开始/结束的墙钟（`Date.now()`）：外部进程级采样器按这个窗口归因工作集峰值 */
  wallStartMs: number;
  wallEndMs: number;
}

/** 一次性读正文那条路的「大串」证据：分块臂根本不产生这一份，所以单独量一次而不是塞进臂里 */
interface MemoryProbe {
  ok: boolean;
  error: string | null;
  /** UTF-8 字节数（`File.size`）→ UTF-16 字符数 ×2 字节：这一份只是推算，实测见 `heapGrowMb` */
  bodyBytes: number;
  utf16Mb: number | null;
  heapBeforeMb: number | null;
  heapAfterMb: number | null;
  heapGrowMb: number | null;
  /** `--js-flags=--expose-gc` 是否生效；精确堆另有开关，见 driver 记录的 Chrome 参数 */
  gcAvailable: boolean;
}

/** 分段耗时：一次性臂与流式臂共用的那半段（归一化 + 正则化 + SHA-256）不能被臂间差冒充 */
interface PhaseProbe {
  ok: boolean;
  error: string | null;
  /** 每段取 2 次里的最小值：跑分页上 GC 噪声比均值稳定 */
  repeats: number;
  readTextMs: number | null;
  jsonParseMs: number | null;
  streamMs: number | null;
  normalizeMs: number | null;
  canonicalMs: number | null;
  digestMs: number | null;
  canonicalChars: number | null;
  /** 流式臂向字节源要了几次、共几字节（分块是否真的「只拿一块」的读数） */
  streamReads: number | null;
  streamReadBytes: number | null;
  /** 流式结果与 `JSON.parse(整篇)` 的签名是否相同（三臂之外的第四道等价性检查） */
  streamSignatureMatches: boolean | null;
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
  heapGrowMb: Record<Arm, Stats>;
  longTask: Record<Arm, { count: number; sumMs: number; maxMs: number }>;
  signatures: Partial<Record<Arm, string>>;
  /** 每臂一遍解析的量级参照：堆增量只有除以正文体积才看得出「省了几份正文」 */
  bodyMb: number;
  phases: PhaseProbe | null;
  chunkBytes: number;
  memoryProbe: MemoryProbe | null;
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
 * 结果签名：解析产物的规模 + 数值指纹。
 *
 * 不逐字节比（无害差异会把报告算成失败），也不能只比条数（条数相同、内容错位或数值解析不同
 * 照样通过）。所以除了各分段条数，还对`位置/进度/时间戳/字节数`取加法校验、对标题取字符码校验：
 * 分块臂若在某个数字或某段中文上解析得不同，这两类求和立刻变——而它正是这次要钉的东西。
 */
function signatureOf(file: BackupFile): string {
  const lib = file.localLibrary;
  const sum = (values: number[]): number => values.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);
  const round3 = (v: number): number => Math.round(v * 1000) / 1000;
  const textHash = (items: string[]): number =>
    items.reduce((acc, s) => {
      let h = acc;
      for (let i = 0; i < s.length; i += 1) h = (h + s.charCodeAt(i) * (i + 1)) % 2147483647;
      return h;
    }, 0);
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
    `fSum${round3(sum(file.favorites.map((f) => [Number(f.year) || 0, Number(f.createdAt) || 0]).flat()))}` +
      `|tSum${textHash(file.favorites.map((f) => f.title))}`,
    `hSum${round3(sum(file.history.flatMap((h) => [h.positionSec, h.durationSec, h.progress, Number(h.updatedAt) || 0])))}` +
      `|tSum${textHash(file.history.map((h) => h.id))}`,
    lib
      ? `lib${lib.roots.length}/${lib.files.length}/${lib.works.length}/${lib.truncated ? 'T' : 'F'}` +
        `|fSum${round3(sum(lib.files.flatMap((f) => [f.size ?? 0, f.mtimeMs ?? 0, f.rootIndex])))}` +
        `|tSum${textHash(lib.files.map((f) => f.relativePath))}`
      : 'lib:null',
    `dig${file.digest ? file.digest.slice(0, 12) : 'none'}`,
  ].join('|');
}

const MB = 1024 * 1024;

/**
 * 分块臂一次补多少字节，`?chunk=` 可覆盖。
 *
 * 默认与生产同源（`BACKUP_STREAM_CHUNK_BYTES`）：基准里偷偷调小就是另一次测量，
 * 不是这一批的读数。
 */
const CHUNK_BYTES = num('chunk', BACKUP_STREAM_CHUNK_BYTES);

/** `--js-flags=--expose-gc` 起法下才有；缺席时堆读数只报原值不做增量结论 */
function gcFn(): (() => void) | null {
  const fn = (window as unknown as { gc?: () => void }).gc;
  return typeof fn === 'function' ? fn : null;
}

/**
 * `performance.memory.usedJSHeapSize`。
 *
 * 没有 `--enable-precise-memory-info` 时 Chromium 会把这一格量化（几十 KB 一档），
 * 所以探针把「是否精确」也报出来：量化值仍然能看出「一份 16 MB 大串」的差别，
 * 但别拿它讲 100 KB 级别的事。
 */
function heapUsedMb(): number | null {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
  return mem && typeof mem.usedJSHeapSize === 'number' ? Math.round((mem.usedJSHeapSize / MB) * 100) / 100 : null;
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
    // 用 UTF-8 字节构造 File：真实备份是用户从磁盘挑的（字节型 File），
    // 而 `new File([字符串])` 造出来的是字符串后端，`.text()` 几乎不花钱，会把一次性臂的成本测没
    state.file = new File([new TextEncoder().encode(state.text)], 'bench-backup.json', { type: 'application/json' });
    const raw = JSON.parse(state.text) as BackupFile;
    report.bytes = state.file.size;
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
  const gc = gcFn();
  gc?.();
  const heapBaseMb = heapUsedMb();
  const stop = startProbe();
  const startedAt = performance.now();
  const wallStartMs = Date.now();
  let signature = '';
  if (arm === 'worker') {
    const client = acquireBackupParseWorker();
    if (!client) throw new Error('Worker 不可用（本环境没有 Worker 构造）');
    try {
      const outcome = await client.parse(file);
      if (outcome.status !== 'parsed') throw new Error(`Worker 返回 ${outcome.status}`);
      signature = signatureOf(outcome.file);
    } finally {
      client.dispose();
    }
  } else {
    // 两条臂只差 `minStreamBytes`：门槛设成 Infinity 必走一次性读取，设成 0 必走分块
    const minStreamBytes = arm === 'stream' ? 0 : Number.POSITIVE_INFINITY;
    signature = signatureOf(await parseBackupFile(file, { minStreamBytes, chunkBytes: CHUNK_BYTES }));
  }
  // 峰值代理：解析刚返回、垃圾还没收，本轮产生的那份大串（一次性臂）仍计在 usedJSHeapSize 里
  const heapPeakMb = heapUsedMb();
  const totalMs = round1(performance.now() - startedAt);
  // 补等一拍：整段解析占住的那个任务里定时器跑不到，被推迟的到期回调要等让出主线程才补跑，
  // 那才是 maxBlockMs 的读数来源。不等的话这一格恒为 0（实测踩过）。
  await new Promise((res) => window.setTimeout(res, tickWaitMs));
  return {
    arm,
    round,
    order,
    totalMs,
    signature,
    heapBaseMb,
    heapPeakMb,
    heapGrowMb: heapBaseMb !== null && heapPeakMb !== null ? round1(heapPeakMb - heapBaseMb) : null,
    wallStartMs: wallStartMs,
    wallEndMs: Date.now(),
    ...stop(),
  };
}

/**
 * 一次性读正文的那份大串到底多大：单独量一遍，不混进臂里。
 *
 * `utf16Mb` 是 `字符数 × 2` 的推算，`heapGrowMb` 是 `await file.text()` 前后的堆增量实测。
 * 两者对得上才说明「分块省掉的是一份 UTF-16 正文」这句结论有依据；对不上就报出来，
 * 别用推算冒充实测。注意跑分页自己留着 `state.text`，所以这里量到的是**再复制一份**的成本。
 */
async function memoryProbe(): Promise<MemoryProbe> {
  const file = state.file;
  if (!file) throw new Error('先 prepare');
  const gc = gcFn();
  gc?.();
  const heapBeforeMb = heapUsedMb();
  const text = await file.text();
  const heapAfterMb = heapUsedMb();
  return {
    ok: true,
    error: null,
    bodyBytes: file.size,
    utf16Mb: Math.round(((text.length * 2) / MB) * 100) / 100,
    heapBeforeMb,
    heapAfterMb,
    heapGrowMb: heapBeforeMb !== null && heapAfterMb !== null ? round1(heapAfterMb - heapBeforeMb) : null,
    gcAvailable: gc !== null,
  };
}

/**
 * 把一次解析拆成「只有臂之间不同」和「两条臂都一样」两段。
 *
 * 摘要那一格（归一化 → `digestInputOf` → SHA-256）是 BK-03 A6② 定的对账口径，
 * 分块与否都要走；不把这一段量出来的话，「流式慢 3 倍」这句结论会把共用成本一起背在身上。
 */
async function phaseProbe(): Promise<PhaseProbe> {
  const file = state.file;
  if (!file) throw new Error('先 prepare');
  const gc = gcFn();
  const repeats = 2;
  const timeIt = async (fn: () => Promise<unknown>): Promise<number> => {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < repeats; i += 1) {
      gc?.();
      const startedAt = performance.now();
      await fn();
      best = Math.min(best, performance.now() - startedAt);
    }
    return round1(best);
  };
  let text = '';
  let raw: unknown = null;
  let canonical = '';
  let reads = 0;
  let readBytes = 0;
  let streamMatches: boolean | null = null;
  const counted = {
    size: file.size,
    read: async (offset: number, length: number) => {
      const part = await byteSourceOf(file).read(offset, length);
      reads += 1;
      readBytes += part.length;
      return part;
    },
  };
  const readTextMs = await timeIt(async () => {
    text = await file.text();
  });
  const jsonParseMs = await timeIt(async () => {
    raw = JSON.parse(text);
  });
  const streamMs = await timeIt(async () => {
    const streamed = await readJsonStream(counted);
    streamMatches = signatureOf(streamed as BackupFile) === signatureOf(raw as BackupFile);
  });
  const normalizeMs = await timeIt(async () => {
    normalizeBackupFile(raw);
  });
  const canonicalMs = await timeIt(async () => {
    canonical = digestInputOf(raw as Record<string, unknown>);
  });
  const digestMs = await timeIt(async () => {
    await sha256HexOfBytes([canonical]);
  });
  return {
    ok: true,
    error: null,
    repeats,
    readTextMs,
    jsonParseMs,
    streamMs,
    normalizeMs,
    canonicalMs,
    digestMs,
    canonicalChars: canonical.length,
    streamReads: reads,
    streamReadBytes: readBytes,
    streamSignatureMatches: streamMatches,
  };
}

async function run(cfg: RunConfig): Promise<RunReport> {
  if (!state.file) throw new Error('先 prepare');
  // 三臂六个位置：ABBA 的对称性靠「前一半与后一半镜像」保住，臂与臂之间也不会被先后次序绑架
  const sequence: Arm[] = ['main', 'stream', 'worker', 'worker', 'stream', 'main'];
  const passes: Pass[] = [];
  const workerAvailable = acquireBackupParseWorker() !== null;
  setStatus(`run：预热 ${cfg.warmup} 遍…`);
  for (let i = 0; i < cfg.warmup; i += 1) await runArm(sequence[i % sequence.length]!, 0, i);
  let probe: MemoryProbe | null = null;
  try {
    probe = await memoryProbe();
  } catch (e) {
    probe = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      bodyBytes: state.file.size,
      utf16Mb: null,
      heapBeforeMb: null,
      heapAfterMb: null,
      heapGrowMb: null,
      gcAvailable: gcFn() !== null,
    };
  }
  let phases: PhaseProbe | null = null;
  try {
    phases = await phaseProbe();
  } catch (e) {
    phases = {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
      repeats: 0,
      readTextMs: null,
      jsonParseMs: null,
      streamMs: null,
      normalizeMs: null,
      canonicalMs: null,
      digestMs: null,
      canonicalChars: null,
      streamReads: null,
      streamReadBytes: null,
      streamSignatureMatches: null,
    };
  }
  for (let round = 1; round <= cfg.rounds; round += 1) {
    setStatus(`run：第 ${round}/${cfg.rounds} 轮（三臂镜像序）…`);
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
  for (const arm of ARMS) signatures[arm] = pick(arm)[0]?.signature ?? '';
  const statBy = (pickArm: (list: Pass[]) => number[]): Record<Arm, Stats> =>
    Object.fromEntries(ARMS.map((arm) => [arm, statsOf(pickArm(pick(arm)))])) as Record<Arm, Stats>;
  const report: RunReport = {
    workerAvailable,
    equivalent:
      ARMS.every((arm) => signatures[arm] !== '') &&
      new Set(ARMS.map((arm) => signatures[arm])).size === 1,
    passes,
    totalMs: statBy((list) => list.map((pass) => pass.totalMs)),
    maxBlockMs: statBy((list) => list.map((pass) => pass.maxBlockMs)),
    heapGrowMb: statBy((list) => list.map((pass) => pass.heapGrowMb).filter((v): v is number => v !== null)),
    longTask: Object.fromEntries(ARMS.map((arm) => [arm, longTaskOf(arm)])) as RunReport['longTask'],
    signatures,
    bodyMb: Math.round((state.file.size / MB) * 100) / 100,
    phases,
    chunkBytes: CHUNK_BYTES,
    memoryProbe: probe,
  };
  state.rounds = report;
  setStatus(
    `done：${cfg.rounds} 轮 × ${sequence.length} 遍，三臂结论一致=${report.equivalent ? '是' : '否'}；` +
      `耗时中位 一次性 ${report.totalMs.main.median}ms / 流式 ${report.totalMs.stream.median}ms / Worker ${report.totalMs.worker.median}ms，` +
      `堆增长中位 一次性 ${report.heapGrowMb.main.median}MB / 流式 ${report.heapGrowMb.stream.median}MB`,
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
  constants: {
    indexCap: BACKUP_LOCAL_INDEX_MAX_FILES,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    chunkBytes: CHUNK_BYTES,
    streamMinBytes: BACKUP_STREAM_MIN_BYTES,
  },
  prepare,
  run,
  memoryProbe,
  phaseProbe,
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
bind('btn-probe', memoryProbe);
bind('btn-clear', api.clear);

setStatus('boot：等 driver 调 prepare()');
