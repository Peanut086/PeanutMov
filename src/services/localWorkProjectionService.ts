/**
 * 本地作品投影构建（HM-02B 批次 B，DB v11 / `localWorks`）
 *
 * 一句话职责：**把 `localFiles` 按目录折叠成「作品」行，一轮干净扫描结束后整根替换**。
 * 它不发起扫描、不改任何索引条目，只读 `localFiles`、只写 `localWorks`。
 *
 * 四条口径是这块能上线的前提：
 *
 * 1. **「作品」= 一个目录**（决策 U1）。`title` 就是目录名：MD-01 认出来的片名另存
 *    `parsedTitle`，不覆盖 `title`（决策 X1）；封面自 MD-03 批次 A 起带出目录里那张图
 *    （`poster`，身份不是地址），批次 C 起用户指定过的那张优先（`source: 'user'`）；
 *    多版本自 PL-01 起按「同一集几个文件」算成 `versionCount`（判不出集号仍为 null）。
 *    识别字段（`year / mediaKind / episodeCount`）只写文件名里读得出的证据，
 *    认不出就是 `null`——把目录说成作品是真话，把没证据的「2016 年 12 集」写上去是假话。
 *    用户确认过的那几格按 `fileId` 从 `localParseOverrides` 合并进来（批次 C），
 *    所以**重建会冲掉投影、冲不掉确认**：这一行是证据的函数，不是证据本身。
 * 2. **按路径序单遍流过去**（`localFileRepo.scanPathsInOrder`）。`by-root` 走的是主键序，
 *    同目录条目散落全表；`by-root-path` 是 `[rootId, relativePath]` 字典序，
 *    **同一目录前缀必然连续**，于是「读完一个目录 → 立刻结算 → 释放」，
 *    内存只占当前那一个目录，不需要 HM-01 那种两遍游标 + 全量字幕索引 + 触顶上限。
 * 3. **只有干净走完的整轮才有资格重建**（沿用 IM-03 决策 W3 的闸门）。取消 / 中断 / 失败 /
 *    超深 / 触顶一律不重建，保留旧投影并在界面标「本轮未重建」。宁可让投影旧一点，
 *    也不能把半个片库说成「只有这些」。
 * 4. **写只有一个事务，且事务里重校验代次**（同 `reconcileLocalFiles`）。
 *    桥调用与游标读都在事务外，事务里只做「复校根记录 → 删旧行 → 写新行」。
 *
 * 重建的触发是**事件驱动、串行、一次一根**：订 `localScan:changed`，终态且合格才排队。
 * 重建中再来事件只记「还要再跑」（合流写法同 HM-01 首页卡片的 `refresh()`）——
 * bootstrap 的冷启动补标会对每个根发一次事件，那阵风暴不该变成十轮整根读。
 */
import { shallowRef } from 'vue';

import { withTx } from '@/db/index';
import type { CinemaReadTx } from '@/db/schema';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { appEvents } from '@/services/events';
import { availabilityOf, revisionOf } from '@/services/localFingerprint';
import {
  createIdentityAccumulator,
  feedVideo,
  resolveIdentity,
  type IdentityAccumulator,
} from '@/services/localIdentityService';
import {
  createPosterAccumulator,
  feedImage,
  posterRefOf,
  resolveDirPoster,
  type LocalPosterCandidate,
  type PosterAccumulator,
} from '@/services/localPosterResolver';
import { dirOfPath, stemOfPath, subtitleStemMatchesVideo } from '@/shared/localPaths';
import { LOCAL_SCAN_MAX_ENTRIES } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { stableId } from '@/shared/id';
import { logger } from '@/shared/logger';
import type {
  LocalFileEntry,
  LocalParseOverride,
  LocalPosterOverride,
  LocalScanState,
  LocalWorkProjectionOutcome,
  LocalWorkProjectionReport,
  LocalWorkRecord,
} from '@/types';

/** 根主键同款前缀，避免与别的 `stableId` 键空间撞车 */
export function localWorkIdOf(rootId: string, dirPath: string): string {
  return stableId('lw', rootId, dirPath);
}

/** 单个根的重建状态。四态与界面的四句可说话一一对应 */
export type LocalWorkRootState =
  /** 没有投影行，且从没成功重建过（首装 / 根刚加进来） */
  | 'none'
  /** 排队或正在重建 */
  | 'pending'
  /** 投影可用 */
  | 'ready'
  /** 最近一次重建失败，旧投影（如果有）继续留着用 */
  | 'failed';

export interface LocalWorkRootStatus {
  rootId: string;
  state: LocalWorkRootState;
  works: number;
  builtAt: number;
  /** 最近一次重建被跳过的原因（`dirty_run` / `not_clean_terminal` / `fenced`）；正常重建后清掉 */
  lastSkipped: string | null;
  /** `failed` 时的原文原因，只进日志与详情 */
  lastError: string | null;
  durationMs: number;
}

function blankStatus(rootId: string, state: LocalWorkRootState): LocalWorkRootStatus {
  return { rootId, state, works: 0, builtAt: 0, lastSkipped: null, lastError: null, durationMs: 0 };
}

/* ---------- 单目录结算（可用性是事实，识别结果是带把握度的候选） ---------- */

interface DirBucket {
  dirPath: string;
  videoCount: number;
  subtitleCount: number;
  /** 该目录内的视频/字幕主干，只用来配对，结算完随对象一起释放 */
  videoStems: string[];
  subtitleStems: string[];
  hasSubtitle: boolean;
  hasMissing: boolean;
  hasPermissionIssue: boolean;
  availableCount: number;
  lastSeenAt: number;
  /**
   * SE-02 批次 B：该目录内**视频**的体积之和与「有没有取不到体积的视频」。
   * 分开两格而不是用 `null` 表示「已知不可信」：游标是单遍流，先见到的行不能因为后面
   * 一行没体积就回退，所以只能边累加边记旗标，结算时一并判（决策 U7①）。
   */
  totalSize: number;
  sizeUnknown: boolean;
  /** SE-02 批次 B：该目录内视频最早的 `firstSeenAt`（决策 U8①，与首页「最近入库」同一把尺） */
  firstSeenAt: number | null;
  /** MD-01：同一批视频文件的解析候选在这里滚动聚合，结算时换成目录级身份 */
  identity: IdentityAccumulator;
  /** MD-03：同一批图片候选在这里滚动聚合，结算时换成一张封面（没有就是 null） */
  poster: PosterAccumulator;
  /**
   * MD-03 批次 C：用户为这个目录指定的那张图（命中即盖掉 `poster` 的推断结果）。
   * 单独一格而不是塞进 `poster.candidates`——候选有 `LOCAL_POSTER_MAX_CANDIDATES` 上限，
   * 用户挑中的那张若因目录里混进更多图被挤出窗口，指定照样该生效。
   */
  userPoster: LocalPosterCandidate | null;
}

function newBucket(dirPath: string): DirBucket {
  return {
    dirPath,
    videoCount: 0,
    subtitleCount: 0,
    videoStems: [],
    subtitleStems: [],
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 0,
    lastSeenAt: 0,
    totalSize: 0,
    sizeUnknown: false,
    firstSeenAt: null,
    identity: createIdentityAccumulator(),
    poster: createPosterAccumulator(),
    userPoster: null,
  };
}

/**
 * 一条记录进桶。字幕配对用「同主干或主干 + `.` 前缀」，与 HM-01 首页小标共用
 * `@/shared/localPaths` 的同一算法，差别只是这里按目录滚动、不需要跨目录留索引。
 *
 * 顺序无要求：视频可能先进桶、字幕后到，也可能反过来，所以两个方向都要判一次。
 *
 * 可用性三项**只数视频**：`hasMissing` 在界面上的话是「这个作品有内容缺失」，
 * 一张取不到的海报、一个删掉的 nfo 不该替作品说这句话；`availableCount` 喂给
 * 「仅看可用」筛选，口径也必须是「还能播的有几集」。字幕缺不缺由 `hasSubtitle` 单独说。
 *
 * `ctx.overrides` 是按根预载好的用户确认（批次 C）：命中同一 `fileId` 且代次没变才生效，
 * 于是「已确认结果不被下一次扫描覆盖」这条验收成立——扫描重写的是投影，不是确认。
 */
function accept(bucket: DirBucket, row: LocalFileEntry, ctx: BuildContext): void {
  if (row.lastSeenAt > bucket.lastSeenAt) bucket.lastSeenAt = row.lastSeenAt;
  if (row.kind === 'subtitle') {
    bucket.subtitleCount += 1;
    const stem = stemOfPath(row.relativePath);
    bucket.subtitleStems.push(stem);
    // 字幕后到：回头确认它是不是某个已经进来的视频的字幕
    if (!bucket.hasSubtitle && bucket.videoStems.length > 0 && videoHasAnySubtitle(bucket)) {
      bucket.hasSubtitle = true;
    }
    return;
  }
  if (row.kind === 'image') {
    // MD-03：图片只喂封面那一账，且照可用性分流——取不到（缺失 / 需授权）的那张不进候选。
    // 可用性三项照旧只数视频：一张取不到的海报不该替作品说「有内容缺失」，
    // 反过来，能选出的封面也不该让「仅看可用」把还有 12 集能播的作品筛掉。
    feedImage(bucket.poster, row);
    // MD-03 批次 C：用户指定过的图直接认身份，不进候选池、不参与比较——
    // 拿它的 `fileId` 命中的是**当前这一行**，所以代次取实时的（缓存键必须跟着内容版本），
    // 而指定行里的 `revision` 只是当时抄的线索，不作闸门（决策 U5）。
    // 取不到的那张不当封面的理由与批次 A 同一句：宁可显示占位，不给一张永远加载不出来的图。
    if (ctx.posterOverrides.has(row.id) && availabilityOf(row) === 'available') {
      bucket.userPoster = {
        fileId: row.id,
        revision: revisionOf(row),
        name: row.name,
        relativePath: row.relativePath,
      };
    }
    return;
  }
  if (row.kind !== 'video') return;

  const availability = availabilityOf(row);
  if (availability === 'missing') bucket.hasMissing = true;
  else if (availability === 'permission_required') bucket.hasPermissionIssue = true;
  else bucket.availableCount += 1;

  bucket.videoCount += 1;
  // SE-02 批次 B：体积与「最早见到」两格只数视频——海报的字节数不算「这部片多大」，
  // 一张先扫到的封面也不该把整部作品的入库时间提前到它身上。
  if (typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0) {
    bucket.totalSize += row.size;
  } else {
    // 服务端没给体积 / stat 失败：整格判未知。宁可界面上念「大小未知」，
    // 也不要报一个「比真实值小一点」的数——那种数看起来像结论，最难被怀疑。
    bucket.sizeUnknown = true;
  }
  if (bucket.firstSeenAt === null || row.firstSeenAt < bucket.firstSeenAt) {
    bucket.firstSeenAt = row.firstSeenAt;
  }
  const stem = stemOfPath(row.relativePath);
  bucket.videoStems.push(stem);
  if (!bucket.hasSubtitle && videoHasSubtitle(bucket, stem)) bucket.hasSubtitle = true;
  // MD-01：解析候选只喂视频。字幕/侧车的命名规律属于视频那一侧，算两次会把集数搞脏
  feedVideo(bucket.identity, row, ctx.overrides.get(row.id) ?? null);
}

/** 这个视频主干在该目录里有没有对应字幕 */
function videoHasSubtitle(bucket: DirBucket, videoStem: string): boolean {
  return bucket.subtitleStems.some((stem) => subtitleStemMatchesVideo(stem, videoStem));
}

/** 桶里只要有任何一个视频配上字幕，该目录就算「含字幕」 */
function videoHasAnySubtitle(bucket: DirBucket): boolean {
  return bucket.videoStems.some((stem) => videoHasSubtitle(bucket, stem));
}

function finish(bucket: DirBucket, ctx: BuildContext): LocalWorkRecord {
  // MD-01：目录级身份。`title` 依旧用目录名（决策 U1），认出来的片名另存 `parsedTitle`，
  // 界面上显示哪个、什么时候拿去让用户确认，归批次 C/D 决定，不在这里替用户选。
  const identity = resolveIdentity(bucket.identity);
  const dirName = titleOf(bucket.dirPath, ctx.rootDisplayName);
  // MD-03：封面只按「作品叫什么」找同名图，再退到 poster/folder/… 与第一张。
  // 用户指定过图（批次 C）时这一格直接是那句话的答案，不参与也不覆盖推断的候选池。
  const poster =
    bucket.userPoster !== null
      ? posterRefOf(bucket.userPoster, 'user')
      : resolveDirPoster(bucket.poster, [dirName, identity.parsedTitle]);
  return {
    workId: localWorkIdOf(ctx.rootId, bucket.dirPath),
    rootId: ctx.rootId,
    dirPath: bucket.dirPath,
    title: dirName,
    fileCount: bucket.videoCount,
    subtitleCount: bucket.subtitleCount,
    hasSubtitle: bucket.hasSubtitle,
    hasMissing: bucket.hasMissing,
    hasPermissionIssue: bucket.hasPermissionIssue,
    availableCount: bucket.availableCount,
    lastScannedAt: bucket.lastSeenAt,
    // SE-02 批次 B：决策 U7①——只要有一个视频读不到体积，整格就是 `null`，不给半截和；
    // 决策 U8①——入库时间取目录内最早的 `firstSeenAt`，与首页「最近入库」同一口径。
    totalSize: bucket.sizeUnknown ? null : bucket.totalSize,
    addedAt: bucket.firstSeenAt,
    sourceRunId: ctx.runId,
    scanGeneration: ctx.generation,
    builtAt: ctx.builtAt,
    year: identity.year,
    mediaKind: identity.mediaKind,
    episodeCount: identity.episodeCount,
    multiVersionEpisodes: identity.multiVersionEpisodes,
    maxVersionsPerEpisode: identity.maxVersionsPerEpisode,
    versionCount: identity.versionCount,
    parsedTitle: identity.parsedTitle,
    parseConfidence: identity.parseConfidence,
    needsReviewCount: identity.needsReviewCount,
    poster,
  };
}

/** 根目录本身（`dirPath === ''`）用授权时的展示名，不猜一个「根目录」 */
function titleOf(dirPath: string, rootDisplayName: string): string {
  if (!dirPath) return rootDisplayName;
  return dirPath.slice(dirPath.lastIndexOf('/') + 1);
}

interface BuildContext {
  rootId: string;
  rootDisplayName: string;
  runId: string;
  generation: number;
  builtAt: number;
  /**
   * 该根的用户确认（`fileId` → 行），折叠前在**事务外**预载。
   * 条数量级 = 用户点过几次（几十~几百），所以整份握在手里不构成内存负担，
   * 而折叠时每批查一次库会把同步游标纪律破坏掉（事务在 await 期自动提交）。
   */
  overrides: Map<string, LocalParseOverride>;
  /**
   * 该根的用户指定封面（`fileId` → 行），与上面同一批预载、同一份纪律（事务外、同步查）。
   * 键用 `fileId` 而不是目录：目录里那张图换了（改名/移动）指定跟着文件走，
   * 而 `dirPath` 只给面板念，不参与生效判定（见 `LocalPosterOverride` 的字段注释）。
   */
  posterOverrides: Map<string, LocalPosterOverride>;
}

/**
 * 整根折叠：按路径序单遍流，目录切换即结算。
 *
 * 只收录「目录内有视频」的行——纯字幕目录、纯 NFO/海报目录不是作品，
 * 列出来只会让片库看起来多出一堆空壳。根目录下的散文件同样成行（`dirPath = ''`）。
 *
 * `signal` 在每批边界检查（与扫描侧同一口径：不做真抢占，只保证不再往下读），
 * 中断时把已经折叠的结果丢掉——半根的产物不能当成整根重建。
 */
async function foldRoot(
  ctx: BuildContext,
  signal?: AbortSignal,
): Promise<{ rows: LocalWorkRecord[]; files: number; aborted: boolean }> {
  const rows: LocalWorkRecord[] = [];
  let bucket: DirBucket | null = null;
  let files = 0;
  let aborted = false;
  const settle = (): void => {
    if (!bucket || bucket.videoCount === 0) {
      bucket = null;
      return;
    }
    rows.push(finish(bucket, ctx));
    bucket = null;
  };
  const out = await localFileRepo.scanPathsInOrder(ctx.rootId, (entries) => {
    if (signal?.aborted) {
      aborted = true;
      return false;
    }
    for (const row of entries) {
      files += 1;
      const dir = dirOfPath(row.relativePath);
      if (bucket && bucket.dirPath !== dir) settle();
      if (!bucket) bucket = newBucket(dir);
      accept(bucket, row, ctx);
    }
  });
  if (aborted || out.stoppedEarly) return { rows: [], files, aborted: true };
  settle();
  return { rows, files, aborted: false };
}

/* ---------- 重建资格（决策 W3 的闸门搬到投影侧） ---------- */

export interface Eligibility {
  eligible: boolean;
  outcome: LocalWorkProjectionOutcome | null;
  runId: string;
  generation: number;
}

/**
 * 这一轮有没有资格重建投影。判据与 `reconcileLocalFiles` 的 `cleanRun` 逐条同形：
 * 终态必须是 `completed`，且没触条目上限、没有失败目录、没有超深目录。
 *
 * 为什么重建要单独判一次而不是复用对账的结论：对账的 `dirty_run` 只写进返回值，
 * 台账里没有「这轮干净」这一格（IM-03 刻意不加字段以免升版本），所以只能就地重算。
 * 重算的输入（`stats` 四个数）都是台账原值，两处判据不会分岔。
 *
 * 导出是给 MD-02 的元数据采集复用同一道闸（而不是抄一份）：「半截的扫描能不能代表整根」
 * 这个判断两处必须同答，抄一遍就会在未来某次调整 `judge` 时分岔，而分岔的表现是
 * 「年代比作品数更早被脏轮污染」——最难查的那种。
 */
export async function judgeCleanRun(rootId: string): Promise<Eligibility> {
  const root = await localRootRepo.get(rootId);
  if (!root) return { eligible: false, outcome: 'skipped_not_clean_terminal', runId: '', generation: 0 };
  const run = await scanRunRepo.latestByRoot(rootId);
  if (!run || run.state !== 'completed') {
    return { eligible: false, outcome: 'skipped_not_clean_terminal', runId: run?.id ?? '', generation: run?.generation ?? 0 };
  }
  const stats = run.stats;
  const clean =
    (stats.failedDirs ?? 0) === 0 &&
    (stats.skippedByDepth ?? 0) === 0 &&
    (stats.written ?? 0) < LOCAL_SCAN_MAX_ENTRIES;
  if (!clean) {
    return { eligible: false, outcome: 'skipped_dirty_run', runId: run.id, generation: run.generation };
  }
  return { eligible: true, outcome: null, runId: run.id, generation: run.generation };
}

/**
 * 写闸门的最终复校（MuMu 验收 D1）：一轮「completed」轮次现在还作数吗。
 *
 * `activeScanId` 当不了这道闸——`settleRun` 在**终态同一事务**里就把它清成 null，
 * 而重建只会在 completed 事件之后跑，等我们走到写事务时它必然是空，
 * 拿它比对 runId 的结果永远是「拒绝」，本地片库因此整库空转。
 * 代次替代它是严格的：每次 `startRun` 都在同一事务里把 `scanGeneration` +1，
 * 所以「根上的代次 === 轮次的代次」就足以证明这期间没有更新的扫描接管过。
 */
export async function cleanRunStillCurrent(
  rootId: string,
  runId: string,
  generation: number,
  tx: CinemaReadTx,
): Promise<boolean> {
  const run = await scanRunRepo.get(runId, tx);
  if (!run || run.state !== 'completed') return false;
  const root = await localRootRepo.get(rootId, tx);
  if (!root) return false;
  return (root.scanGeneration ?? 0) === generation;
}

/* ---------- 单根重建 ---------- */

async function rebuildOnce(rootId: string, signal?: AbortSignal): Promise<LocalWorkProjectionReport> {
  const startedAt = Date.now();
  const report = (
    outcome: LocalWorkProjectionOutcome,
    over: Partial<LocalWorkProjectionReport> = {},
  ): LocalWorkProjectionReport => ({
    rootId,
    outcome,
    works: 0,
    files: 0,
    durationMs: Date.now() - startedAt,
    reason: null,
    ...over,
  });

  const verdict = await judgeCleanRun(rootId);
  if (signal?.aborted) return report('skipped_not_clean_terminal', { reason: 'aborted' });
  if (!verdict.eligible) {
    return report(verdict.outcome ?? 'skipped_not_clean_terminal');
  }
  const root = await localRootRepo.get(rootId);
  if (!root) return report('skipped_not_clean_terminal', { reason: 'root_missing' });

  const builtAt = Date.now();
  // 预载确认（只读、事务外）：放在折叠前而不是事务里，是为了不破坏游标的同步纪律，
  // 也让「读到确认之前的快照」成为可能——用户刚点完、重建已在跑，那一轮按旧确认算，
  // 下一次重建（面板收起时会再请一次）就补上。代价说清楚，比在事务里混读要诚实。
  // 指定封面走同一扇门：两份都是用户说过的话，一次并行读，别让第二轮往返把折叠推迟。
  const [overrides, posterOverrides] = await Promise.all([
    localParseOverrideRepo.mapByRoot(rootId),
    localPosterOverrideRepo.mapByRoot(rootId),
  ]);
  const { rows, files, aborted } = await foldRoot(
    {
      rootId,
      rootDisplayName: root.displayName,
      runId: verdict.runId,
      generation: verdict.generation,
      builtAt,
      overrides,
      posterOverrides,
    },
    signal,
  );
  // 折叠没走完 = 这一轮的投影是半根，写进去就是把「还没数完」说成「就这些」，直接弃
  if (aborted) return report('skipped_not_clean_terminal', { reason: 'aborted', files });

  // 写：一个事务，先复校代次闸门再整根替换（与 reconcileLocalFiles 同一道闸）。
  // 闸门在事务里走 `cleanRunStillCurrent`（D1）：activeScanId 在轮次完成后恒为 null，
  // 拿它比对必然拒绝；台账轮本身也要复查「还是 completed」。
  const written = await withTx(['localRoots', 'scanRuns', 'localWorks'], 'readwrite', async (tx) => {
    const fresh = await localRootRepo.get(rootId, tx);
    if (!fresh || !(await cleanRunStillCurrent(rootId, verdict.runId, verdict.generation, tx))) {
      return null;
    }
    await localWorksRepo.replaceRoot(rootId, rows, tx);
    return rows.length;
  });
  if (written === null) {
    logger.warn('本地作品投影重建被代次闸门丢弃', { rootId, runId: verdict.runId });
    return report('fenced', { files });
  }
  // SE-01：索引服务订这个事件。必须在这里发、不能在扫描终态那里发——那时候投影还没换。
  appEvents.emit('localWorks:changed', { rootId, builtAt, works: rows.length });
  // 这条 info 是真机验收读数的来源（整根折叠到底花多久、识别覆盖了多大一片），别删。
  // `identified` = 把握度不只靠目录名的行数；`needsReview` = 待确认**文件**条数之和
  // （不是行数，一行可能欠好几个文件），与卡片上的「N 个待确认」同一口径；
  // `confirmed` = 有用户确认参与的行数、`overrides` = 该根预载到的确认条数
  // （两者不等 = 有确认落在了已经不存在的条目上，或代次变了没生效——真机排查串号/失效全靠这两个数）。
  const identified = rows.filter((r) => r.parseConfidence !== 'low').length;
  const confirmed = rows.filter((r) => r.parseConfidence === 'user').length;
  const needsReview = rows.reduce((sum, r) => sum + (r.needsReviewCount ?? 0), 0);
  // `posters` = 有封面身份的行数（真机验收要读「几百部里到底认出了几张封面」）；
  // `userPosters` = 其中来自用户换图的那部分，批次 C 起才会非零，两处口径分开才看得出覆盖有没有生效
  const posters = rows.filter((r) => r.poster != null).length;
  const userPosters = rows.filter((r) => r.poster?.source === 'user').length;
  logger.info('本地作品投影重建完成', {
    rootId,
    works: rows.length,
    files,
    identified,
    confirmed,
    needsReview,
    overrides: overrides.size,
    posters,
    userPosters,
    // 与 `overrides` 同一用途：`userPosters` < `posterOverrides` = 有指定落在了不存在的条目、
    // 纯图片目录，或那张图现在取不到了（真机排查「我明明换过封面」只看这两个数）
    posterOverrides: posterOverrides.size,
    durationMs: Date.now() - startedAt,
  });
  return report('rebuilt', { works: rows.length, files });
}

/* ---------- 进程内状态与调度 ---------- */

/** rootId → 投影状态（shallowRef + 整对象替换，同 localScanService.runs 的纪律） */
const statuses = shallowRef<Record<string, LocalWorkRootStatus>>({});
/** 排队待重建的根（重建中再来事件只置这一个标记，不并发第二个游标） */
const queued = new Set<string>();
/**
 * 在跑标记 + 当前那轮的 promise。
 *
 * 只用一个 promise 变量当闸门是会把自己锁死的：`worker = (async () => { ... finally { worker = null } })()`
 * 里，若队列恰好是空的，整个函数体同步跑完，`worker = null` 先执行、赋值后执行，
 * 于是 `worker` 永久停在一个已完成的 promise 上——冷启动「所有根都已有投影」正是这种空队列，
 * 之后每次扫描完成事件都排不进队，投影再也不会更新（且全程无报错）。
 * 所以闸门用同步写入的布尔量，promise 只给调用方等收尾。
 */
let pumping = false;
let current: Promise<void> = Promise.resolve();
let inFlight: AbortController | null = null;
let inFlightRoot: string | null = null;
let subscribed = false;

function setStatus(rootId: string, next: Partial<LocalWorkRootStatus> & { state: LocalWorkRootState }): void {
  const prev = statuses.value[rootId];
  statuses.value = { ...statuses.value, [rootId]: { ...blankStatus(rootId, next.state), ...prev, ...next } };
}

function stateOf(rootId: string): LocalWorkRootStatus | null {
  return statuses.value[rootId] ?? null;
}

/** 一次一根、串行；跑完回头看有没有积压，有就接着来 */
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
        inFlightRoot = rootId;
        setStatus(rootId, { state: 'pending' });
        try {
          const report = await rebuildOnce(rootId, controller.signal);
          if (controller.signal.aborted) continue;
          applyReport(rootId, report);
        } catch (e) {
          const shape = toErrorShape(e);
          // 状态里存原文而不是 `shape.message`：后者会被统一成「操作失败，请重试」，
          // 真机日志就分不清是桥挂了还是库挂了（与扫描侧同一口径）
          const raw = String((e as Error)?.message ?? shape.message);
          logger.warn('本地作品投影重建失败', { rootId, error: raw, code: shape.code });
          setStatus(rootId, {
            state: 'failed',
            lastError: raw,
            lastSkipped: null,
            durationMs: 0,
          });
        } finally {
          if (inFlight === controller) {
            inFlight = null;
            inFlightRoot = null;
          }
        }
      }
    } finally {
      pumping = false;
    }
  })();
  return current;
}

function applyReport(rootId: string, report: LocalWorkProjectionReport): void {
  switch (report.outcome) {
    case 'rebuilt':
      setStatus(rootId, {
        state: 'ready',
        works: report.works,
        builtAt: Date.now(),
        lastSkipped: null,
        lastError: null,
        durationMs: report.durationMs,
      });
      return;
    case 'skipped_dirty_run':
      setStatus(rootId, {
        // 旧投影原样留着（如果有），只是标一句「本轮未重建」——不清空、不假装算过
        state: (statuses.value[rootId]?.works ?? 0) > 0 ? 'ready' : 'none',
        lastSkipped: 'dirty_run',
        durationMs: report.durationMs,
      });
      return;
    case 'skipped_not_clean_terminal':
      setStatus(rootId, {
        state: (statuses.value[rootId]?.works ?? 0) > 0 ? 'ready' : 'none',
        lastSkipped: 'not_clean_terminal',
        durationMs: report.durationMs,
      });
      return;
    case 'fenced':
      // 折叠期间来了新一轮扫描：旧结果被作废，但这不是失败——新一轮跑完会再触发一次重建。
      // 归到「本轮未重建」而不是 `failed`（MuMu 验收 D6：`fenced` 字面量不该印到界面上），
      // 人话由界面侧 `SKIPPED_LABEL.fenced` 出。
      setStatus(rootId, {
        state: (statuses.value[rootId]?.works ?? 0) > 0 ? 'ready' : 'none',
        lastSkipped: 'fenced',
        lastError: null,
        durationMs: report.durationMs,
      });
      return;
    default:
      setStatus(rootId, { state: 'failed', lastError: report.reason ?? 'unknown', durationMs: report.durationMs });
  }
}

/**
 * 扫描终态事件 → 排队重建。
 *
 * `state === null` 是冷启动补标那一次广播（整库级别，rootId 也是 null）：
 * 那种场合不能猜哪些根要重算，交给 `ensureForKnownRoots()` 全量核对一遍。
 */
function onScanChanged(payload: {
  rootId: string | null;
  runId: string | null;
  state: LocalScanState | null;
}): void {
  if (payload.rootId) {
    if (payload.state === 'completed') localWorkProjectionService.requestRebuild(payload.rootId);
    return;
  }
  void localWorkProjectionService.ensureForKnownRoots().catch((e: unknown) => {
    logger.warn('本地作品投影冷启动补建失败', { error: toErrorShape(e).message });
  });
}

/* ---------- 对外 ---------- */

export const localWorkProjectionService = {
  /** 响应式快照：rootId → 投影状态（界面 watch 引用即可，同 `localScanService.runs`） */
  statuses,

  stateOf,

  /** 全库是否至少有一个根的投影可用（`libraryStore.localAvailable` 的判定源） */
  isAvailable(): boolean {
    return Object.values(statuses.value).some((s) => s.state === 'ready');
  },

  /** 显式要求重建某个根（设置页/首页的「建立索引」入口，以及冷启动补建共用） */
  requestRebuild(rootId: string): void {
    queued.add(rootId);
    void drain().catch((e: unknown) => {
      logger.warn('本地作品投影重建排队失败', { rootId, error: toErrorShape(e).message });
    });
  },

  /**
   * 对已知根逐个核对：投影缺失且该根有合格扫描 → 排队补建。
   *
   * **串行、一次一根**（与 `drain` 同一个队列），冷启动 10 个根不会同时开 10 条游标。
   * 已有投影的根直接标 `ready`，不重跑——重建的代价是整根读，冷启动把它花光是浪费。
   */
  async ensureForKnownRoots(): Promise<void> {
    const roots = await localRootRepo.list();
    // 根已经不在了（移除/清账）就把它的状态一起摘掉：留着会让 `isAvailable()` 替一个
    // 不存在的根说话，界面据此以为本地片库还能查。
    const alive = new Set(roots.map((r) => r.id));
    for (const id of [...queued]) if (!alive.has(id)) queued.delete(id);
    if (Object.keys(statuses.value).some((id) => !alive.has(id))) {
      const next: Record<string, LocalWorkRootStatus> = {};
      for (const [id, st] of Object.entries(statuses.value)) if (alive.has(id)) next[id] = st;
      statuses.value = next;
    }
    for (const root of roots) {
      const known = statuses.value[root.id];
      if (known && (known.state === 'ready' || known.state === 'pending')) continue;
      const count = await localWorksRepo.countByRoot(root.id);
      if (count > 0) {
        setStatus(root.id, {
          state: 'ready',
          works: count,
          builtAt: known?.builtAt ?? 0,
          lastSkipped: known?.lastSkipped ?? null,
          lastError: null,
        });
        continue;
      }
      const verdict = await judgeCleanRun(root.id);
      if (!verdict.eligible) {
        setStatus(root.id, blankOf(root.id, 'none', verdict.outcome));
        continue;
      }
      queued.add(root.id);
    }
    await drain();
  },

  /**
   * 清掉某个根在本进程内的状态。
   *
   * 正常移除链路不需要显式调用它：`localScanService.purgeRoot` 收尾会发一次整库级广播，
   * `ensureForKnownRoots()` 借那次广播把已消失的根摘干净。这里留给测试与「只清状态不动库」的场合。
   */
  forget(rootId: string): void {
    queued.delete(rootId);
    if (!statuses.value[rootId]) return;
    const next = { ...statuses.value };
    delete next[rootId];
    statuses.value = next;
  },

  /**
   * 取消重建：排队的根全部丢弃，在跑的那一根在下一个批边界收手（与扫描侧同一口径）。
   *
   * 中断后必须把状态从 `pending` 落回事实——它停在界面上就是一个永远转圈的圈。
   * 有旧投影就还是 `ready`（旧投影没被碰过，仍然可用），没有就回到 `none`。
   */
  cancel(): void {
    queued.clear();
    const controller = inFlight;
    const rootId = inFlightRoot;
    inFlight = null;
    inFlightRoot = null;
    controller?.abort();
    if (!rootId) return;
    setStatus(rootId, {
      state: (statuses.value[rootId]?.works ?? 0) > 0 ? 'ready' : 'none',
      lastSkipped: 'canceled',
      lastError: null,
    });
  },

  /** 启动装配：订事件 + 冷启动补建。幂等，重复调用只接一次监听 */
  start(): void {
    if (!subscribed) {
      appEvents.on('localScan:changed', onScanChanged);
      subscribed = true;
    }
    void localWorkProjectionService.ensureForKnownRoots().catch((e: unknown) => {
      logger.warn('本地作品投影冷启动补建失败', { error: toErrorShape(e).message });
    });
  },

  stop(): void {
    if (!subscribed) return;
    appEvents.off('localScan:changed', onScanChanged);
    subscribed = false;
  },
};

/** 跳过原因的稳定读法：与 `applyReport` 写的 `lastSkipped` 同一份映射，避免两处各念一遍 */
const SKIPPED_REASON: Partial<Record<LocalWorkProjectionOutcome, string>> = {
  skipped_dirty_run: 'dirty_run',
  skipped_not_clean_terminal: 'not_clean_terminal',
};

function blankOf(
  rootId: string,
  state: LocalWorkRootState,
  outcome: LocalWorkProjectionOutcome | null,
): LocalWorkRootStatus {
  return {
    ...blankStatus(rootId, state),
    lastSkipped: outcome === null ? null : SKIPPED_REASON[outcome] ?? null,
  };
}

/** 测试用：清进程内状态与订阅（与仓内其它 `__reset*` 口径一致） */
export function __resetLocalWorkProjection(): void {
  queued.clear();
  inFlight?.abort();
  inFlight = null;
  inFlightRoot = null;
  pumping = false;
  current = Promise.resolve();
  statuses.value = {};
  if (subscribed) {
    appEvents.off('localScan:changed', onScanChanged);
    subscribed = false;
  }
}
