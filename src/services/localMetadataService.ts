/**
 * 本地作品元数据采集（MD-02 批次 B，DB v12 / `workMetadata`）
 *
 * 一句话职责：**一轮干净扫描结束后，把该根各目录的 `.nfo` 读一遍，把年份/类型/集数连同
 * 逐格出处写进 `workMetadata`**。它不发起扫描、不改投影、不碰文件名解析。
 *
 * 五条口径决定了这块的形状：
 *
 * 1. **不改扫描主链路**（决策 V1）。采集是独立服务、独立事件订阅、独立预算，
 *    挂在扫描里跑会把一次桥调用塞进扫描的批次节拍，IM-02/IM-03 那套「事务外读桥」的
 *    纪律要重新证一遍。独立服务的代价是多一次整根游标读，换来的是崩了也只脏一个根、
 *    关掉就没有任何影响。
 * 2. **只认目录级 nfo**（决策 V3）：同目录内 `tvshow > movie > series` 择一（`findNfoFileName`）。
 *    分集级 `<episodedetails>` 本批不读——它需要「nfo 与视频文件配对」，那是 MD-01 的键。
 * 3. **只有干净走完的整轮才有资格采集**，闸门直接复用投影服务的 `judgeCleanRun`，
 *    不抄第二份（理由见那里的注释）。
 * 4. **预算独立**（决策 V2）：`LOCAL_NFO_BUDGET_PER_RUN` 与指纹预算分开数，
 *    读一份算一次，失败也算——额度买的是桥调用，不是结果。
 * 5. **没结论的目录保留旧行**，只有「读全了且确实没有」才删。删错的代价是把用户已有的
 *    年代抹掉并且无法解释，少采一次的代价只是那一格晚一轮填上。
 *
 * 写仍然是一个事务、事务里复校代次闸门（与 `rebuildOnce` / `reconcileLocalFiles` 同一道闸）；
 * 桥调用与游标读全部在事务外。
 */
import { withTx } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { getLocalFsProvider, type LocalRootTarget } from '@/native/localFs';
import { findNfoFileName } from '@/sources/mapping/localMetadata';
import { appEvents } from '@/services/events';
import { readLocalNfo } from '@/services/localNfoReader';
import {
  cleanRunStillCurrent,
  judgeCleanRun,
  localWorkIdOf,
} from '@/services/localWorkProjectionService';
import { dirOfPath } from '@/shared/localPaths';
import { LOCAL_NFO_BUDGET_PER_RUN, LOCAL_NFO_PARSE_VER } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type {
  LocalFileEntry,
  LocalMetadataReport,
  LocalScanState,
  LocalSampleFile,
  LocalWorkMetadata,
  MetadataField,
  MetadataFieldProvenance,
} from '@/types';

/**
 * NFO 声明的可信度恒为 1（决策 U4 的口径）：它是文件里写着的显式声明，不是打分出来的猜测。
 * 真需要分数的是 MD-01 的文件名层，那一层的置信度由它自己定义，不混进这张表。
 */
const NFO_CONFIDENCE = 1;

/** 采集前置读：某目录里值得读的那份 nfo（已经在内存里择过一） */
interface DirCandidate {
  dirPath: string;
  file: LocalSampleFile;
  /** 该 nfo 行的 `localFiles.id`，幂等判据的一半 */
  fileId: string;
  revision: number;
}

/* ---------- 候选挑选（纯函数，便于单独验证「择一」口径） ---------- */

/** 同目录多份 nfo 时按 `tvshow > movie > series` 择一；一个都没命中候选名则 null */
export function pickNfoRow(rows: readonly LocalFileEntry[]): LocalFileEntry | null {
  if (rows.length === 0) return null;
  const winner = findNfoFileName(rows.map((row) => row.name));
  if (winner === null) return null;
  return rows.find((row) => row.name === winner) ?? null;
}

/**
 * 该不该为这个目录建一行元数据：**目录里有视频**才采。
 * 纯 nfo / 纯海报目录在 `localWorks` 里没有对应行，给它写元数据只会变成 join 不上的死行，
 * 还白占 `loadMap` 那 2 万格上限。
 */
function toCandidate(dirPath: string, videoCount: number, rows: LocalFileEntry[]): DirCandidate | null {
  if (videoCount === 0) return null;
  const row = pickNfoRow(rows);
  if (!row) return null;
  // `missing` 的 nfo 是「干净轮里没再见到」= 已被删掉，不读它，让旧行随整根替换一起消失
  if ((row.availability ?? 'available') === 'missing') return null;
  return {
    dirPath,
    fileId: row.id,
    revision: row.revision ?? 1,
    file: {
      documentId: row.documentId ?? null,
      relativePath: row.relativePath,
      size: row.size ?? null,
    },
  };
}

/**
 * 整根挑候选：按路径序单遍流（同 `foldRoot`），目录切换即结算，内存只留当前目录那几份 nfo。
 *
 * 与投影服务共用 `scanPathsInOrder` 而不是另开一条游标：`by-root` 是主键序，
 * 同目录散落全表，择一就得把整根 nfo 都握在手里。
 */
async function collectCandidates(
  rootId: string,
  signal?: AbortSignal,
): Promise<{ candidates: DirCandidate[]; dirs: number; aborted: boolean }> {
  const candidates: DirCandidate[] = [];
  let dirPath: string | null = null;
  let videoCount = 0;
  let nfoRows: LocalFileEntry[] = [];
  let dirs = 0;
  let aborted = false;
  const settle = (): void => {
    if (dirPath === null) return;
    dirs += 1;
    const candidate = toCandidate(dirPath, videoCount, nfoRows);
    if (candidate) candidates.push(candidate);
    videoCount = 0;
    nfoRows = [];
  };
  const out = await localFileRepo.scanPathsInOrder(rootId, (entries) => {
    if (signal?.aborted) {
      aborted = true;
      return false;
    }
    for (const row of entries) {
      const dir = dirOfPath(row.relativePath);
      if (dir !== dirPath) {
        settle();
        dirPath = dir;
      }
      if (row.kind === 'video') videoCount += 1;
      else if (row.kind === 'nfo') nfoRows.push(row);
    }
  });
  if (aborted || out.stoppedEarly) return { candidates: [], dirs, aborted: true };
  settle();
  return { candidates, dirs, aborted: false };
}

/* ---------- 行构造 ---------- */

function provenanceOf(at: number): MetadataFieldProvenance {
  return { source: 'nfo', confidence: NFO_CONFIDENCE, updatedAt: at };
}

interface RowInput {
  rootId: string;
  candidate: DirCandidate;
  year: number | null;
  mediaKind: string | null;
  episodeCount: number;
  actors: readonly string[];
  directors: readonly string[];
  genres: readonly string[];
  countries: readonly string[];
  runId: string;
  generation: number;
  builtAt: number;
}

/**
 * 值与出处一起组装：某格没有值就**连格子一起缺**（含 `provenance` 里的对应项），
 * 这样读侧能用「有没有这格」表达「NFO 没写」，不必再造一个 `unknown` 哨兵值。
 */
export function buildMetadataRow(input: RowInput): LocalWorkMetadata {
  const provenance: Partial<Record<MetadataField, MetadataFieldProvenance>> = {};
  const row: LocalWorkMetadata = {
    workId: localWorkIdOf(input.rootId, input.candidate.dirPath),
    rootId: input.rootId,
    dirPath: input.candidate.dirPath,
    nfoPath: input.candidate.file.relativePath,
    nfoFileId: input.candidate.fileId,
    nfoRevision: input.candidate.revision,
    // 行出自哪一版解析口径（SE-02 批次 G）：幂等快路据此决定这行还能不能照抄
    parseVer: LOCAL_NFO_PARSE_VER,
    provenance,
    builtAt: input.builtAt,
    sourceRunId: input.runId,
    scanGeneration: input.generation,
  };
  if (input.year !== null) {
    row.year = input.year;
    provenance.year = provenanceOf(input.builtAt);
  }
  if (input.mediaKind === 'movie' || input.mediaKind === 'series') {
    row.mediaKind = input.mediaKind;
    provenance.mediaKind = provenanceOf(input.builtAt);
  }
  // 决策 U3：0 集（nfo 没声明分集）等于没有这一格，绝不回退成目录里的视频文件数
  if (input.episodeCount > 0) {
    row.episodeCount = input.episodeCount;
    provenance.episodeCount = provenanceOf(input.builtAt);
  }
  // 四维同理：一个都没读到就整格不留（SE-02 批次 G）。空数组会伪装成「这部片没有类型」，
  // 而真实情况是「这份 nfo 没写」——筛选与界面都按「不知道」处理，不参与。
  const lists: Array<[MetadataField, readonly string[], (values: string[]) => void]> = [
    ['actors', input.actors, (v) => (row.actors = v)],
    ['directors', input.directors, (v) => (row.directors = v)],
    ['genres', input.genres, (v) => (row.genres = v)],
    ['countries', input.countries, (v) => (row.countries = v)],
  ];
  for (const [field, values, write] of lists) {
    if (values.length === 0) continue;
    write([...values]);
    provenance[field] = provenanceOf(input.builtAt);
  }
  return row;
}


/* ---------- 单根采集 ---------- */

export async function collectOnce(
  rootId: string,
  signal?: AbortSignal,
): Promise<LocalMetadataReport> {
  const startedAt = Date.now();
  const report = (
    outcome: LocalMetadataReport['outcome'],
    over: Partial<LocalMetadataReport> = {},
  ): LocalMetadataReport => ({
    rootId,
    outcome,
    rows: 0,
    skippedBudget: 0,
    unreadable: 0,
    cleared: 0,
    dirs: 0,
    durationMs: Date.now() - startedAt,
    reason: null,
    ...over,
  });

  const verdict = await judgeCleanRun(rootId);
  if (signal?.aborted) return report('skipped_not_clean_terminal', { reason: 'aborted' });
  if (!verdict.eligible) {
    return report(verdict.outcome === 'skipped_dirty_run' ? 'skipped_dirty_run' : 'skipped_not_clean_terminal');
  }

  const root = await localRootRepo.get(rootId);
  if (!root) return report('skipped_not_clean_terminal', { reason: 'root_missing' });

  const { candidates, dirs, aborted } = await collectCandidates(rootId, signal);
  if (aborted) return report('skipped_not_clean_terminal', { dirs, reason: 'aborted' });

  const prev = new Map((await workMetadataRepo.listByRoot(rootId)).map((row) => [row.workId, row]));
  const provider = await getLocalFsProvider();
  const target: LocalRootTarget = { uri: root.uri, handle: root.handle ?? null };
  const builtAt = Date.now();
  const rows: LocalWorkMetadata[] = [];
  const kept = new Set<string>();
  let budget = LOCAL_NFO_BUDGET_PER_RUN;
  let skippedBudget = 0;
  let unreadable = 0;
  let carry = 0;

  for (const candidate of candidates) {
    if (signal?.aborted) return report('skipped_not_clean_terminal', { dirs, skippedBudget, unreadable, reason: 'aborted' });
    const workId = localWorkIdOf(rootId, candidate.dirPath);
    const prevRow = prev.get(workId);
    // 幂等快路：这份 nfo 的代次与上次采的一样**且那行出自当前解析口径**，说明内容没变，连桥都不必碰。
    // 这一步是「每轮扫 200 个文件」退化成「只读真正变过的那几个」的分水岭。
    // 第三个判据（SE-02 批次 G）不能省：只认文件代次的话，「文件没变」会永远等于「不用重采」，
    // 解析层新读的四维对存量库一次也补不上——旧行还会自己声称它是完整的。
    if (
      prevRow &&
      prevRow.nfoFileId === candidate.fileId &&
      prevRow.nfoRevision === candidate.revision &&
      (prevRow.parseVer ?? 0) === LOCAL_NFO_PARSE_VER
    ) {
      rows.push(prevRow);
      kept.add(workId);
      carry += 1;
      continue;
    }
    if (budget <= 0) {
      skippedBudget += 1;
      if (prevRow) {
        rows.push(prevRow);
        kept.add(workId);
      }
      continue;
    }
    budget -= 1;
    const outcome = await readLocalNfo(provider, target, candidate.file);
    if (outcome.status === 'unreadable') {
      unreadable += 1;
      if (prevRow) {
        rows.push(prevRow);
        kept.add(workId);
      }
      logger.debug('本地 nfo 采集未取到结论', { rootId, path: candidate.file.relativePath, reason: outcome.reason });
      continue;
    }
    const row =
      outcome.status === 'absent'
        ? // 读全了、里面确实没有目录级元数据：旧行不保留（这就是「这份 nfo 被改成空壳」的证据）
          null
        : buildMetadataRow({
            rootId,
            candidate,
            year: outcome.meta.year,
            mediaKind: outcome.meta.kind,
            episodeCount: outcome.meta.episodeCount,
            actors: outcome.meta.actors,
            directors: outcome.meta.directors,
            genres: outcome.meta.genres,
            countries: outcome.meta.countries,
            runId: verdict.runId,
            generation: verdict.generation,
            builtAt,
          });
    if (row === null) continue;
    // 走到这里说明这份 nfo 与上次采的**不是同一份**（代次或择一结果变了），出处时间因此
    // 重新锚到本轮：每轮都稳的诉求由上面的幂等快路保证，不在这里做「值相同就留旧行」——
    // 留着旧行等于把指针停在已换掉的文件上，下一轮还是走不了快路。
    rows.push(row);
    kept.add(row.workId);
  }

  // 没有结论、且没有任何新行的轮次不写库：整根替换会把旧行全清掉，而这次只是「没读到」
  if (rows.length === 0 && (unreadable > 0 || skippedBudget > 0)) {
    return report('failed', { dirs, skippedBudget, unreadable, reason: 'nothing_read' });
  }

  const cleared = [...prev.keys()].filter((id) => !kept.has(id)).length;
  // 写闸门与投影侧共用 `cleanRunStillCurrent`（MuMu 验收 D1：activeScanId 在轮次完成后恒为空，
  // 拿它当闸门等于永远拒绝——两处必须同答「这一轮还是不是当前事实」）
  const written = await withTx(['localRoots', 'scanRuns', 'workMetadata'], 'readwrite', async (tx) => {
    const fresh = await localRootRepo.get(rootId, tx);
    if (!fresh || !(await cleanRunStillCurrent(rootId, verdict.runId, verdict.generation, tx))) {
      return null;
    }
    await workMetadataRepo.replaceRoot(rootId, rows, tx);
    return rows.length;
  });
  if (written === null) {
    logger.warn('本地作品元数据采集被代次闸门丢弃', { rootId, runId: verdict.runId });
    return report('fenced', { dirs, skippedBudget, unreadable, cleared });
  }
  // 这条 info 是真机验收的读数来源（每根采到多少行、花了多少桥调用），别删
  logger.info('本地作品元数据采集完成', {
    rootId,
    dirs,
    rows: written,
    carried: carry,
    skippedBudget,
    unreadable,
    cleared,
    durationMs: Date.now() - startedAt,
  });
  return report('collected', { dirs, rows: written, skippedBudget, unreadable, cleared });
}

/* ---------- 调度：事件驱动、串行、一次一根 ---------- */

const queued = new Set<string>();
/**
 * 闸门用同步布尔量而不是 promise：与 `localWorkProjectionService` 同一处坑——
 * 队列为空时整个函数体同步跑完，`worker = null` 先于赋值执行，之后每次事件都排不进队。
 */
let pumping = false;
let current: Promise<void> = Promise.resolve();
let inFlight: AbortController | null = null;
let subscribed = false;
let started = false;

function drain(): Promise<void> {
  if (pumping) return current;
  pumping = true;
  current = (async () => {
    try {
      while (queued.size > 0) {
        const [rootId] = [...queued];
        if (!rootId) break;
        queued.delete(rootId);
        const controller = new AbortController();
        inFlight = controller;
        try {
          await collectOnce(rootId, controller.signal);
        } catch (e) {
          const shape = toErrorShape(e);
          const raw = String((e as Error)?.message ?? shape.message);
          logger.warn('本地作品元数据采集失败', { rootId, error: raw, code: shape.code });
        } finally {
          if (inFlight === controller) inFlight = null;
        }
      }
    } finally {
      pumping = false;
    }
  })();
  return current;
}

/**
 * 扫描终态事件 → 排队采集。
 *
 * `rootId === null` 是冷启动补标/移除根那一次整库广播：那种场合不能猜哪些根要重采，
 * 交给 `ensureForKnownRoots()` 全量核对（同时把已消失的根的死行摘掉）。
 */
function onScanChanged(payload: { rootId: string | null; runId: string | null; state: LocalScanState | null }): void {
  if (payload.rootId) {
    if (payload.state === 'completed') localMetadataService.requestCollect(payload.rootId);
    return;
  }
  void localMetadataService.ensureForKnownRoots().catch((e: unknown) => {
    logger.warn('本地作品元数据冷启动补采失败', { error: toErrorShape(e).message });
  });
}

export const localMetadataService = {
  /** 显式要求采集某个根（设置页「重采元数据」与冷启动补采共用同一个队列） */
  requestCollect(rootId: string): void {
    queued.add(rootId);
    void drain().catch((e: unknown) => {
      logger.warn('本地作品元数据采集排队失败', { rootId, error: toErrorShape(e).message });
    });
  },

  /**
   * 对已知根逐个核对：该根有合格扫描就排队采集，一次一根串行跑。
   *
   * 队列里已消失的根要摘掉（否则一次 `requestCollect` 之后根被移除，这条还会去读一把不存在的
   * 桥）。**库里的行不在这里清**：删根的那条链路（`localScanService.purgeRoot`）与 `localFiles` /
   * `localWorks` / `scanRuns` 在同一个事务里连带删元数据，那里失败只记日志；本服务没有「全库
   * 有哪些根」的可信读法（`loadMap` 有上限，按截断结果删行就是无中生有），所以不越俎代庖。
   */
  async ensureForKnownRoots(): Promise<void> {
    const roots = await localRootRepo.list();
    const alive = new Set(roots.map((r) => r.id));
    for (const id of [...queued]) if (!alive.has(id)) queued.delete(id);
    for (const root of roots) {
      const verdict = await judgeCleanRun(root.id);
      if (!verdict.eligible) continue;
      queued.add(root.id);
    }
    await drain();
  },

  /** 取消排队与在跑的那一轮：不写库，旧行原样留着 */
  cancel(): void {
    queued.clear();
    inFlight?.abort();
    inFlight = null;
  },

  forget(rootId: string): void {
    queued.delete(rootId);
  },

  /** 启动装配：订事件 + 冷启动补采。幂等，重复调用只接一次监听 */
  start(): void {
    if (!subscribed) {
      appEvents.on('localScan:changed', onScanChanged);
      subscribed = true;
    }
    if (started) return;
    started = true;
    void localMetadataService.ensureForKnownRoots().catch((e: unknown) => {
      logger.warn('本地作品元数据冷启动补采失败', { error: toErrorShape(e).message });
    });
  },

  stop(): void {
    if (!subscribed) return;
    appEvents.off('localScan:changed', onScanChanged);
    subscribed = false;
  },
};

/** 测试用：清进程内状态与订阅 */
export function __resetLocalMetadataService(): void {
  queued.clear();
  inFlight?.abort();
  inFlight = null;
  pumping = false;
  current = Promise.resolve();
  started = false;
  if (subscribed) {
    appEvents.off('localScan:changed', onScanChanged);
    subscribed = false;
  }
}
