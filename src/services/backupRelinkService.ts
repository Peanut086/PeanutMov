/**
 * 备份重关联（BK-02 批次 D）
 *
 * 位置：备份导入只写了 `relinkItems` 暂存表（DB v17），正式表一条没动。本服务负责把那些
 * 便携键**换成目标机真实存在的本机 id**，然后才落库。链路分三步，每步一个可停下的地方：
 *
 * ```
 * 绑定根  bindRoot      用户挑「备份里的目录 1 = 本机这个根」，只写 rootId
 *   ↓
 * 匹配    matchRoot     四级判定，把结论写回暂存行（可反复跑，不落正式表）
 *   ↓
 * 应用    applyPlan     按暂存行结论重放写正式表，带 apply 日志（决策 U8 可撤销）
 * ```
 *
 * 三条不可让步的规矩：
 *
 * 1. **宁可不配也不误配**（IM-03 决策 W2 的同一口径）。路径不中才看指纹，指纹不中才看
 *    size+mtime，且 size+mtime 必须有唯一候选——两条以上一律 `conflict` 交回用户，
 *    绝不「挑一个看起来像的」。误配的后果是把 A 片的观看进度钉到 B 片上，用户看不出来。
 * 2. **匹配与写库分离**（决策 V2）。`matchRoot` 只改暂存行，`buildPlan` 把当前结论摊成计划，
 *    `applyPlan` 只做重放。报告页上那几个数字与真正写进库的行数因此永远一致，
 *    不会出现「预览说 30 条、实际写了 27 条」。
 * 3. **一次 apply 必须可撤销**（决策 U8）。导入前快照救不了本地域写入（快照在导入**之前**，
 *    而 apply 发生在导入之后），所以另记 `relink-journal:<sessionId>`：撤销按日志里的
 *    **apply 前原值**恢复，只有本机原本没有的行才删。日志按会话累加，同批写回多个根时
 *    撤销覆盖全部这些根，不会只留最后一个。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import {
  localProgressKeyOf,
  localVersionPreferenceKeyOf,
  KV_KEY_RELINK_SESSION,
  relinkJournalKeyOf,
  relinkStatsKeyOf,
  subtitleCharsetKeyOf,
  subtitleOffsetKeyOf,
} from '@/db/kvKeys';
import { withTx } from '@/db/index';
import { STORE_NAMES } from '@/db/schema';
import { LOCAL_SCAN_HASH_BUDGET_PER_RUN, LOCAL_SCAN_REMATCH_LIMIT } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { getLocalFsProvider, type LocalRootTarget } from '@/native/localFs';
import { hashLocalSample, revisionOf } from '@/services/localFingerprint';
import { backupFileKeyOf, backupWorkKeyOf, dirOfRelativePath, posterPathOf } from '@/services/backupLocalLibrary';
import { localFileVersionKeyOf } from '@/services/playbackProgressService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { localEpisodeInfoOf } from '@/services/localEpisodeKey';
import { collectionItemIdOf, collectionItemKeyOf } from '@/services/collectionService';
import type {
  BackupCollectionItemNode,
  BackupLocalFileNode,
  BackupLocalKvNode,
  BackupLocalParseOverrideNode,
  BackupLocalPosterOverrideNode,
  BackupLocalProgressNode,
  BackupLocalRootNode,
  BackupLocalWorkMetadataNode,
  BackupLocalWorkNode,
  LocalFileEntry,
  LocalParseOverride,
  LocalPosterOverride,
  LocalRootRecord,
  LocalWorkMetadata,
  PlaybackProgressRecord,
  RelinkApplyJournal,
  RelinkItem,
  RelinkKind,
  RelinkManualAssignment,
  RelinkMatch,
  RelinkMatchLevel,
  RelinkPlan,
  RelinkReport,
} from '@/types';
import type { LocalProgressRecord } from '@/types/playbackLocator';

/** 暂存行按 `kind` 取载荷；结构在 `backupLocalLibrary` 归一化时已经过一遍类型 */
function payloadAs<T>(item: RelinkItem): T | null {
  return item.payload && typeof item.payload === 'object' ? (item.payload as T) : null;
}

/* ---------- 会话与概况 ---------- */

export async function currentRelinkSessionId(): Promise<string | null> {
  const id = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
  return typeof id === 'string' && id ? id : null;
}

/** 某会话的暂存行概况（向导与报告页的读数来源，不含任何正式表数据） */
export async function loadSessionItems(sessionId: string): Promise<RelinkItem[]> {
  return relinkItemRepo.listBySession(sessionId);
}

/** 报告 = 暂存行结论的纯聚合，可随时重算，因此匹配跑完后界面刷新不需要额外状态 */
export function reportOf(sessionId: string, items: RelinkItem[], extra?: {
  unhashed?: number;
  hashUsed?: number;
  unmatched?: number;
}): RelinkReport {
  const byKind = new Map<RelinkKind, { matched: number; missing: number; conflict: number; pending: number }>();
  const bump = (kind: RelinkKind, bucket: 'matched' | 'missing' | 'conflict' | 'pending'): void => {
    const row = byKind.get(kind) ?? { matched: 0, missing: 0, conflict: 0, pending: 0 };
    row[bucket] += 1;
    byKind.set(kind, row);
  };
  const report: RelinkReport = {
    sessionId,
    total: items.length,
    matched: 0,
    relocated: 0,
    changed: 0,
    missing: 0,
    conflict: 0,
    manual: 0,
    pending: 0,
    unhashed: extra?.unhashed ?? 0,
    hashUsed: extra?.hashUsed ?? 0,
    unmatched: extra?.unmatched ?? 0,
    byKind: [],
  };
  for (const item of items) {
    // 报告口径与 `RelinkMatch` 一一对应：`relocated`/`changed`/`manual` 都算「配上了」，
    // 但界面上必须分开数——「按原路径命中」与「文件被挪过」是两回事
    if (item.match === 'matched') report.matched += 1;
    else if (item.match === 'relocated') report.relocated += 1;
    else if (item.match === 'changed') report.changed += 1;
    else if (item.match === 'missing') report.missing += 1;
    else if (item.match === 'conflict') report.conflict += 1;
    else if (item.match === 'manual') report.manual += 1;
    else report.pending += 1;
    const bucket =
      item.match === 'missing' ? 'missing'
        : item.match === 'conflict' ? 'conflict'
          : item.match === 'pending' ? 'pending'
            : 'matched';
    bump(item.kind, bucket);
  }
  report.byKind = [...byKind.entries()]
    .map(([kind, counts]) => ({ kind, ...counts }))
    .sort((a, b) => a.kind.localeCompare(b.kind));
  return report;
}

/** 现算某会话的报告（只读暂存表 + 采样台账，因此界面随时可以刷） */
export async function getRelinkReport(sessionId: string): Promise<RelinkReport> {
  return reportOf(sessionId, await loadSessionItems(sessionId), await sumMatchStats(sessionId));
}

/** 一次匹配跑掉的证据台账（`unhashed` 未核算、`hashUsed` 采样次数、`cappedGroups` 候选触顶格数） */
export interface RelinkMatchStats {
  unhashed: number;
  hashUsed: number;
  cappedGroups: number;
  /**
   * 匹配当场看到的根扫描代次（决策 U4 的写回闸门依据）。
   *
   * 必须在匹配那一刻记而不是 apply 时现读：apply 时现读再和现读比永远相等，闸门就成了摆设。
   * 记下来之后，「匹配 → 用户去授权/去扫一轮 → 回来点写回」这段时间里发生的扫描才拦得住。
   */
  generation: number;
}

/**
 * 台账按会话存、按根序号分格，`null` 表示该根这一轮没账（清空或没跑过）。
 *
 * 为什么必须落盘而不是只留在 `matchRoot` 的返回值里：向导随时可能被离开再回来（授权目录要
 * 走系统面板，切出去是常态），那时「另有 N 条未核算」如果读成 0，报告就从"如实"变成了
 * "看起来全都核对过"——方案里明写不许用 0 代替未核算。
 */
async function readMatchStats(sessionId: string): Promise<Record<string, RelinkMatchStats>> {
  const row = await kvRepo.get<Record<string, RelinkMatchStats>>(relinkStatsKeyOf(sessionId));
  return row && typeof row === 'object' ? row : {};
}

/** 各根的台账合起来才是整个会话的读数（多根备份只跑了一个根时不能报全 0） */
async function sumMatchStats(sessionId: string): Promise<{ unhashed: number; hashUsed: number; unmatched: number }> {
  let unhashed = 0;
  let hashUsed = 0;
  let unmatched = 0;
  for (const row of Object.values(await readMatchStats(sessionId))) {
    unhashed += row.unhashed;
    hashUsed += row.hashUsed;
    unmatched += row.cappedGroups;
  }
  return { unhashed, hashUsed, unmatched };
}

async function writeRootMatchStats(sessionId: string, rootIndex: number, stats: RelinkMatchStats | null): Promise<void> {
  const map = await readMatchStats(sessionId);
  const key = String(rootIndex);
  if (stats) map[key] = stats;
  else delete map[key];
  await kvRepo.set(relinkStatsKeyOf(sessionId), map);
}

/* ---------- 第一步：绑定根 ---------- */

export interface RelinkRootView {
  rootIndex: number;
  displayName: string;
  platform: LocalRootRecord['platform'];
  fileCount: number;
  state: LocalRootRecord['state'];
  pathDigest: string | null;
  /** 已绑定的本机根（未绑定为 null） */
  boundRootId: string | null;
  boundDisplayName: string | null;
  /** 该根下暂存行的匹配进度，供列表直接念「3/12 已配」 */
  matched: number;
  total: number;
}

/**
 * 列出备份里每个根 + 已绑定的本机根。
 *
 * 根的行一定在（`buildRelinkItems` 先写根），所以这里以 `kind === 'root'` 为主键遍历；
 * 别的行可能因为上限被截断掉，不能反过来当依据。
 */
export async function listRelinkRoots(sessionId: string): Promise<RelinkRootView[]> {
  const items = await loadSessionItems(sessionId);
  const roots = items.filter((item) => item.kind === 'root');
  const localRoots = await localRootRepo.list();
  const localById = new Map(localRoots.map((root) => [root.id, root]));
  const out: RelinkRootView[] = [];
  for (const row of roots) {
    const node = payloadAs<BackupLocalRootNode>(row);
    if (!node) continue;
    const siblings = items.filter((item) => item.rootIndex === row.rootIndex);
    const bound = row.rootId ? localById.get(row.rootId) ?? null : null;
    out.push({
      rootIndex: node.rootIndex,
      displayName: node.displayName,
      platform: node.platform,
      fileCount: node.fileCount,
      state: node.state,
      pathDigest: node.pathDigest,
      boundRootId: bound ? bound.id : null,
      boundDisplayName: bound ? bound.displayName : null,
      matched: siblings.filter((item) => item.match === 'matched' || item.match === 'relocated'
        || item.match === 'changed' || item.match === 'manual').length,
      total: siblings.length,
    });
  }
  return out.sort((a, b) => a.rootIndex - b.rootIndex);
}

/** 可供绑定的本机根（含条目数，界面用它做「重合度」提示） */
export async function listBindableRoots(): Promise<Array<LocalRootRecord & { entryCount: number }>> {
  const roots = await localRootRepo.list();
  const out = [];
  for (const root of roots) {
    out.push({ ...root, entryCount: await localFileRepo.countByRoot(root.id) });
  }
  return out;
}

/** 重合度抽检的条数上限：绑错的代价是整批数据配到别的片库，值得一次有界的读 */
const RELINK_OVERLAP_SAMPLE = 60;

/**
 * 绑之前先抽检一下「这像不像备份里的那个根」（决策 U1 的那道校验）。
 *
 * 备份根靠 `uri` / `rootId` 认亲是行不通的：Web 端每次重挑目录都换 nonce，原生端换了
 * SAF 授权也是新 id，所以只能拿**内容**比对。这里按相对路径抽检前 60 条文件行在候选根
 * 的索引里有没有，命中率就是提示语的依据。
 *
 * 返回 `ratio: null` 表示「没法判断」——备份没带文件索引或一条样本都取不到，
 * 界面此时不该念 0%（那是「完全不像」，与「不知道」是两句话）。
 */
export async function estimateRootOverlap(
  sessionId: string,
  rootIndex: number,
  rootId: string,
): Promise<{ sampled: number; hit: number; ratio: number | null }> {
  const items = await loadSessionItems(sessionId);
  const samples = items
    .filter((item) => item.kind === 'file' && item.rootIndex === rootIndex)
    .slice(0, RELINK_OVERLAP_SAMPLE);
  if (samples.length === 0) return { sampled: 0, hit: 0, ratio: null };
  let hit = 0;
  for (const item of samples) {
    const path = payloadAs<BackupLocalFileNode>(item)?.relativePath;
    if (!path) continue;
    const found = await localFileRepo.findByPath(rootId, path);
    if (found.length > 0) hit += 1;
  }
  return { sampled: samples.length, hit, ratio: hit / samples.length };
}

/**
 * 写回之后还剩多少条进度标着「文件不在」（BK-02 批次 E：`availability` 的读侧消费口）。
 *
 * 向导的校验格要念这个数：它回答的是「我的位置丢了吗」，答案是「没丢，只是还没接上文件」。
 * 放在本服务而不是让视图直连仓储，是为了守住表现层不碰 `@/db/repositories` 的分层口径。
 */
export async function countMissingProgressByRoot(rootId: string): Promise<number> {
  return playbackProgressRepo.countMissingByRoot(rootId);
}

/**
 * 手工指认的候选（决策 V3：只在 `missing` / `conflict` 上开）。
 *
 * 只给视频条目，并按 `relativePath` 排过——用户是在挑「备份里那个路径对应本机哪一个」，
 * 按路径排序能让相近的文件挨在一起，而不是散落在整根列表里。`truncated` 必须回给界面：
 * 没列出来的也可能才是那一个，把「前 500 条」说成「全部」就是让用户白挑。
 */
export async function listManualCandidates(
  rootId: string,
  limit = 500,
): Promise<{ entries: LocalFileEntry[]; truncated: boolean }> {
  const rows = await localFileRepo.listByRoot(rootId, limit + 1);
  const videos = rows.filter((entry) => entry.kind === 'video');
  const sorted = [...videos].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { entries: sorted.slice(0, limit), truncated: rows.length > limit || videos.length > limit };
}

/**
 * 把一个备份根绑到本机根。
 *
 * 刻意不做「自动按名字猜」：同名目录在两块盘上太常见，猜错的代价是整批数据配到别的片库。
 * 用户可以空绑（改了主意），传 `null` 就是把这个根的绑定撤掉——未匹配的行本来就还没写正式表，
 * 撤绑定没有不可逆后果。
 *
 * **换绑目标必须把该根的匹配结论清回 `pending`**：上一轮的 `fileId` 是按旧根扫出来的条目算的，
 * 留在行上就等于「B 目录的匹配结果」被 apply 当成有效结论写下去（报告念「已配 12 条」，
 * 实际写的是 A 目录的文件）。清回待匹配之后，用户必须重跑一次匹配才有可写的数据。
 */
export async function bindRoot(
  sessionId: string,
  rootIndex: number,
  rootId: string | null,
): Promise<number> {
  if (rootId) {
    const root = await localRootRepo.get(rootId);
    if (!root) throw new AppError('E_NOT_FOUND', '本机目录不存在，请重新选择');
  }
  const items = await loadSessionItems(sessionId);
  const touched = items.filter((item) => item.rootIndex === rootIndex);
  if (touched.length === 0) return 0;
  const now = Date.now();
  const next = rootId ?? '';
  const rebind = touched.some((item) => item.rootId && item.rootId !== next);
  await relinkItemRepo.saveMany(
    touched.map((item) => (rebind
      ? {
        ...item,
        rootId: next,
        fileId: null,
        workId: null,
        match: 'pending' as RelinkMatch,
        matchLevel: null,
        note: null,
        updatedAt: now,
      }
      : { ...item, rootId: next, updatedAt: now })),
  );
  // 结论被清回 pending，上一轮的证据台账也就没有对应的行了；留着会让报告念「另有 N 条未核算」
  // 而那一格其实已经退回「还没匹配」
  if (rebind) await writeRootMatchStats(sessionId, rootIndex, null);
  return touched.length;
}

/* ---------- 第二步：匹配 ---------- */

/** 本机候选索引：一次流扫建三张表，之后的判定全在内存里 */
interface CandidateIndex {
  /** 相对路径 → 条目（`by-root-path` 命中，正常 1 条） */
  byPath: Map<string, LocalFileEntry[]>;
  /** 可信指纹 → 条目 */
  byHash: Map<string, LocalFileEntry[]>;
  /** `size:mtimeMs` → 条目 */
  byStat: Map<string, LocalFileEntry[]>;
  /** 扫过的条目数（含被丢弃的，作工作量记账） */
  scanned: number;
  /**
   * 触顶（`LOCAL_SCAN_REMATCH_LIMIT`）的候选格键，形如 `path:a.mkv`。
   *
   * 按格记而不是整库一个布尔：触顶只对「真的来查这一格的那条备份记录」意味着未判定，
   * 全局标记会让一条毫不相干的备份记录也被念成「候选触顶」，而它其实只是本机没有。
   */
  cappedKeys: Set<string>;
}

function pushCapped(
  map: Map<string, LocalFileEntry[]>,
  cappedKeys: Set<string>,
  tag: string,
  key: string,
  entry: LocalFileEntry,
  limit: number,
): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [entry]);
    return;
  }
  if (list.length >= limit) {
    cappedKeys.add(`${tag}${key}`);
    return;
  }
  list.push(entry);
}

/**
 * 建本机候选索引。
 *
 * 只留「备份里出现过的路径/指纹/尺寸」，于是一次 20 万条的扫描在内存里只留下与本次重关联有关的那一小撮；
 * 每格的候选数也各自受 `LOCAL_SCAN_REMATCH_LIMIT` 约束——一个被复制过 200 次的文件没有判定价值，
 * 超出就整格作废（宁可判「未判定」也不要猜）。
 */
async function buildCandidateIndex(
  rootId: string,
  wantedPaths: Set<string>,
  wantedHashes: Set<string>,
  wantedStats: Set<string>,
): Promise<CandidateIndex> {
  const index: CandidateIndex = {
    byPath: new Map(),
    byHash: new Map(),
    byStat: new Map(),
    scanned: 0,
    cappedKeys: new Set(),
  };
  await localFileRepo.scanEntries(rootId, (batch) => {
    for (const entry of batch) {
      index.scanned += 1;
      // 整根移除后标 `missing` 的行不是「本机有这份文件」，留着会让报告念出其实点不开的命中
      if ((entry.availability ?? 'available') !== 'available') continue;
      if (wantedPaths.has(entry.relativePath)) {
        pushCapped(index.byPath, index.cappedKeys, 'path:', entry.relativePath, entry, LOCAL_SCAN_REMATCH_LIMIT);
      }
      const tier = entry.hashTier ?? 'none';
      if (entry.contentHash && (tier === 'sample' || tier === 'full') && wantedHashes.has(entry.contentHash)) {
        pushCapped(index.byHash, index.cappedKeys, 'hash:', entry.contentHash, entry, LOCAL_SCAN_REMATCH_LIMIT);
      }
      if (entry.size !== null && entry.mtimeMs !== null) {
        const statKey = `${entry.size}:${entry.mtimeMs}`;
        if (wantedStats.has(statKey)) {
          pushCapped(index.byStat, index.cappedKeys, 'stat:', statKey, entry, LOCAL_SCAN_REMATCH_LIMIT);
        }
      }
    }
    return true;
  });
  return index;
}

/** 现场采一个样的指纹（预算内），算不出回 null——null 是「没证据」，不能当「不一样」 */
async function sampleHashOf(
  provider: Awaited<ReturnType<typeof getLocalFsProvider>>,
  target: LocalRootTarget,
  entry: LocalFileEntry,
  budget: { left: number },
): Promise<string | null> {
  if (budget.left <= 0) return null;
  budget.left -= 1;
  try {
    const sample = await provider.readSample(target, {
      documentId: entry.documentId,
      relativePath: entry.relativePath,
      size: entry.size,
    });
    return await hashLocalSample(sample);
  } catch (e) {
    logger.debug('重关联采样指纹失败', {
      relativePath: entry.relativePath,
      error: String((e as Error)?.message ?? e),
    });
    return null;
  }
}

/** 单条文件行的四级判定结果 */
interface FileJudgement {
  match: RelinkMatch;
  level: RelinkMatchLevel | null;
  fileId: string | null;
  note: string | null;
  /** 用掉一次采样预算（报告里的 `hashUsed` 记账） */
  usedHash: boolean;
  /** 该算指纹但没算成（预算触顶 / 读不到 / 没有 Web Crypto） */
  unhashed: boolean;
}

/**
 * 四级匹配：`relativePath` → 可信指纹 → `size + mtimeMs` → 交回用户。
 *
 * 每一级都在做什么要分清楚：
 * - 第一级命中即定，但**仍要比指纹**：同路径而内容换了是 `changed`（「这条进度对应的还是这个
 *   位置的文件，但文件被换过了」），不是 `matched`；
 * - 第二级只在第一级不中时跑，且只认 `hashTier === 'sample'` 的备份指纹（决策 U3 的口径，
 *   导出侧就把不可信的算作 null，这里再判一次是防御手改文档）；
 * - 第三级是「尺寸 + 修改时间」，两条以上候选一律 `conflict`——这种组合在片库里极易撞上
 *   同一季的多集（同一轮导出、大小相近），选错就是串片。
 */
async function judgeFileNode(
  node: BackupLocalFileNode,
  index: CandidateIndex,
  provider: Awaited<ReturnType<typeof getLocalFsProvider>>,
  target: LocalRootTarget,
  hashBudget: { left: number },
): Promise<FileJudgement> {
  const portableHash = node.hashTier === 'sample' || node.hashTier === 'full' ? node.contentHash : null;
  /** 这一格候选触顶 → 未判定。写在「命中/冲突」之前：500 这个数字本身不是结论 */
  const cappedVerdict = (): FileJudgement => ({
    match: 'conflict', level: null, fileId: null, usedHash: false, unhashed: false,
    note: `候选条数触顶（${LOCAL_SCAN_REMATCH_LIMIT}），未判定`,
  });
  const pathHits = index.byPath.get(node.relativePath) ?? [];
  if (index.cappedKeys.has(`path:${node.relativePath}`)) return cappedVerdict();
  if (pathHits.length === 1) {
    const entry = pathHits[0] as LocalFileEntry;
    if (!portableHash) {
      return {
        match: 'matched', level: 'path', fileId: entry.id, usedHash: false, unhashed: !!node.contentHash,
        note: node.contentHash ? '备份指纹不可信，只按路径判定' : null,
      };
    }
    let localHash = entry.hashTier === 'sample' || entry.hashTier === 'full' ? entry.contentHash ?? null : null;
    let usedHash = false;
    if (localHash === null) {
      if (hashBudget.left <= 0) {
        return { match: 'matched', level: 'path', fileId: entry.id, usedHash: false, unhashed: true, note: '指纹预算触顶，未核对内容' };
      }
      localHash = await sampleHashOf(provider, target, entry, hashBudget);
      usedHash = true;
    }
    if (localHash === null) {
      return { match: 'matched', level: 'path', fileId: entry.id, usedHash, unhashed: true, note: '本机读不到采样，未核对内容' };
    }
    if (localHash === portableHash) {
      return { match: 'matched', level: 'path', fileId: entry.id, usedHash, unhashed: false, note: null };
    }
    return {
      match: 'changed', level: 'path', fileId: entry.id, usedHash, unhashed: false,
      // 内容变了照样按路径命中（决策 U4 的「进度还在、内容变了」），但报告必须说清楚
      note: '同路径但内容指纹不同',
    };
  }
  if (pathHits.length > 1) {
    return {
      match: 'conflict', level: null, fileId: null, usedHash: false, unhashed: false,
      note: `同路径有 ${pathHits.length} 条本机条目`,
    };
  }
  if (portableHash) {
    if (index.cappedKeys.has(`hash:${portableHash}`)) return cappedVerdict();
    const hashHits = index.byHash.get(portableHash) ?? [];
    if (hashHits.length === 1) {
      const entry = hashHits[0] as LocalFileEntry;
      return {
        match: 'relocated', level: 'fingerprint', fileId: entry.id, usedHash: false, unhashed: false,
        note: `内容一致，路径已从 ${node.relativePath} 变为 ${entry.relativePath}`,
      };
    }
    if (hashHits.length > 1) {
      return {
        match: 'conflict', level: null, fileId: null, usedHash: false, unhashed: false,
        note: `同一指纹有 ${hashHits.length} 条本机条目`,
      };
    }
  }
  if (node.size !== null && node.mtimeMs !== null) {
    const statKey = `${node.size}:${node.mtimeMs}`;
    if (index.cappedKeys.has(`stat:${statKey}`)) return cappedVerdict();
    const statHits = index.byStat.get(statKey) ?? [];
    const leaf = node.name || (node.relativePath.split('/').pop() ?? node.relativePath);
    // 同尺寸同 mtime 但不同名，多半不是同一个文件；同名优先能少一批无谓的冲突
    const narrowed = statHits.filter((entry) => entry.name === leaf);
    const picks = narrowed.length > 0 ? narrowed : statHits;
    if (picks.length === 1) {
      const entry = picks[0] as LocalFileEntry;
      // 尺寸与时间是「强相似」而不是同一性证据：有预算就补一次采样确认，没预算如实记未核算
      let usedHash = false;
      let unhashed = false;
      if (portableHash) {
        const localHash = entry.hashTier === 'sample' || entry.hashTier === 'full'
          ? entry.contentHash ?? null
          : await sampleHashOf(provider, target, entry, hashBudget);
        usedHash = localHash === null ? false : true;
        if (localHash === null) unhashed = hashBudget.left <= 0;
        else if (localHash !== portableHash) {
          return {
            match: 'conflict', level: null, fileId: null, usedHash, unhashed: false,
            note: '尺寸与修改时间相同但内容不同，请手工确认',
          };
        }
      } else {
        unhashed = true;
      }
      return {
        match: 'relocated', level: 'stat', fileId: entry.id, usedHash, unhashed,
        note: `仅按大小与修改时间判定（${node.size}B / ${node.mtimeMs}）`,
      };
    }
    if (picks.length > 1) {
      return {
        match: 'conflict', level: null, fileId: null, usedHash: false, unhashed: false,
        note: `${picks.length} 条条目大小与修改时间相同`,
      };
    }
  }
  return { match: 'missing', level: null, fileId: null, usedHash: false, unhashed: false, note: null };
}

/**
 * 跑一个根的全部文件行匹配，并把结论写回暂存表。
 *
 * 只写 `relinkItems`：这一步之后用户可以反复重跑（先扫一次再匹配、换个根再匹配），
 * 正式表在 `applyPlan` 之前一条都不会动。
 */
export async function matchRoot(
  sessionId: string,
  rootIndex: number,
  opts?: { signal?: { aborted: boolean } },
): Promise<RelinkReport> {
  const items = await loadSessionItems(sessionId);
  const rootRow = items.find((item) => item.kind === 'root' && item.rootIndex === rootIndex);
  if (!rootRow) throw new AppError('E_NOT_FOUND', '这份备份里没有该目录的记录');
  const rootId = rootRow.rootId;
  if (!rootId) throw new AppError('E_INVALID_INPUT', '请先选择这个目录备份自本机哪个片库');
  const root = await localRootRepo.get(rootId);
  if (!root) throw new AppError('E_NOT_FOUND', '本机目录已不存在，请重新绑定');

  const fileRows = items.filter((item) => item.kind === 'file' && item.rootIndex === rootIndex);
  const now = Date.now();
  if (fileRows.length === 0) {
    await writeRootMatchStats(sessionId, rootIndex, null);
    return reportOf(sessionId, items);
  }

  const wantedPaths = new Set<string>();
  const wantedHashes = new Set<string>();
  const wantedStats = new Set<string>();
  for (const row of fileRows) {
    const node = payloadAs<BackupLocalFileNode>(row);
    if (!node) continue;
    wantedPaths.add(node.relativePath);
    if (node.contentHash && (node.hashTier === 'sample' || node.hashTier === 'full')) {
      wantedHashes.add(node.contentHash);
    }
    if (node.size !== null && node.mtimeMs !== null) wantedStats.add(`${node.size}:${node.mtimeMs}`);
  }
  const index = await buildCandidateIndex(rootId, wantedPaths, wantedHashes, wantedStats);

  const provider = await getLocalFsProvider();
  const target: LocalRootTarget = { uri: root.uri, handle: root.handle ?? null };
  const hashBudget = { left: LOCAL_SCAN_HASH_BUDGET_PER_RUN };
  let unhashed = 0;
  let hashUsed = 0;
  let cappedGroups = 0;
  const updates: RelinkItem[] = [];
  for (const row of fileRows) {
    if (opts?.signal?.aborted) break;
    const node = payloadAs<BackupLocalFileNode>(row);
    if (!node) continue;
    const judged = await judgeFileNode(node, index, provider, target, hashBudget);
    hashUsed += judged.usedHash ? 1 : 0;
    unhashed += judged.unhashed ? 1 : 0;
    if (judged.note?.startsWith('候选条数触顶')) cappedGroups += 1;
    updates.push({
      ...row,
      rootId,
      fileId: judged.fileId,
      match: judged.match,
      matchLevel: judged.level,
      note: judged.note,
      updatedAt: now,
    });
  }
  if (updates.length > 0) await relinkItemRepo.saveMany(updates);

  // 依赖文件行的那些种类跟着重算：它们自己不做判定，只镜像所依赖文件行的结论
  await propagateDependents(sessionId, rootIndex, rootId, now);
  const after = await loadSessionItems(sessionId);
  const stats = { unhashed, hashUsed, cappedGroups, generation: root.scanGeneration ?? 0 };
  await writeRootMatchStats(sessionId, rootIndex, stats);
  return reportOf(sessionId, after, { unhashed, hashUsed, unmatched: cappedGroups });
}

/**
 * 把依赖行的结论从文件/作品行推过来。
 *
 * 为什么单独一趟：`parseOverride` 等的匹配结果完全由 `fileKey` 那一条决定，重跑文件匹配后
 * 若不同步，报告页会念出「文件已配上、确认记录还在等待」这种自相矛盾的话。
 */
async function propagateDependents(
  sessionId: string,
  rootIndex: number,
  rootId: string,
  now: number,
): Promise<void> {
  const items = await loadSessionItems(sessionId);
  const fileByKey = new Map<string, RelinkItem>();
  for (const item of items) {
    if (item.kind === 'file') fileByKey.set(item.portableKey, item);
  }
  const workRows = items.filter((item) => item.kind === 'work');
  const workByKey = new Map<string, RelinkItem>();
  for (const item of workRows) workByKey.set(item.portableKey, item);

  const mirror = (dep: RelinkItem | undefined): { match: RelinkMatch; level: RelinkMatchLevel | null; fileId: string | null; note: string | null } => {
    if (!dep) {
      return { match: 'missing', level: null, fileId: null, note: '备份里没有该文件的索引记录' };
    }
    if (dep.fileId) {
      // 依赖行的等级跟着文件行走，但 `manual` 要留痕：用户手工指认过的，下游也是手工来的
      return { match: dep.match, level: dep.matchLevel, fileId: dep.fileId, note: dep.note };
    }
    return { match: dep.match, level: null, fileId: null, note: dep.note ?? '所属文件未匹配' };
  };
  const updates: RelinkItem[] = [];
  for (const item of items) {
    if (item.rootIndex !== rootIndex) continue;
    if (item.kind === 'file' || item.kind === 'root') continue;
    if (item.kind === 'work') {
      // 作品行只要根绑上就算配上：`workId` 由 `(rootId, dirPath)` 可重算，不依赖任何本机行
      const next = {
        ...item,
        rootId,
        workId: workIdOf(rootId, payloadAs<BackupLocalWorkNode>(item)?.dirPath ?? ''),
        match: 'matched' as RelinkMatch,
        matchLevel: 'path' as RelinkMatchLevel,
        note: null,
        updatedAt: now,
      };
      if (item.match !== next.match || item.rootId !== rootId) updates.push(next);
      continue;
    }
    const portable = payloadPortableFileKey(item);
    const dep = portable ? fileByKey.get(portable) : undefined;
    const judged = mirror(dep);
    const next: RelinkItem = {
      ...item,
      rootId,
      fileId: judged.fileId,
      match: judged.match,
      matchLevel: judged.level,
      note: judged.note,
      updatedAt: now,
    };
    if (item.kind === 'workMetadata') {
      const node = payloadAs<BackupLocalWorkMetadataNode>(item);
      const workRow = node ? workByKey.get(node.workKey) : undefined;
      next.workId = workRow?.workId ?? null;
      if (!next.workId && node) {
        // 作品行被上限截掉了也要能重算：workId 是便携键料 + 本机 rootId 的函数
        next.workId = workIdOf(rootId, node.dirPath);
      }
    }
    if (
      item.match !== next.match || item.fileId !== next.fileId || item.rootId !== next.rootId
        || item.note !== next.note || item.workId !== next.workId
    ) {
      updates.push(next);
    }
  }
  if (updates.length > 0) await relinkItemRepo.saveMany(updates);
}

/** `localWorkIdOf` 的转发点：绑根之后所有作品 id 都由便携 `dirPath` 重算 */
function workIdOf(rootId: string, dirPath: string): string {
  return localWorkIdOf(rootId, dirPath);
}

/** 从各类载荷里取出它依赖的便携文件键 */
function payloadPortableFileKey(item: RelinkItem): string | null {
  const payload = item.payload as
    | BackupLocalParseOverrideNode
    | BackupLocalPosterOverrideNode
    | BackupLocalProgressNode
    | BackupLocalKvNode
    | BackupLocalWorkMetadataNode
    | BackupCollectionItemNode
    | null;
  if (!payload) return null;
  // 片单条目把锚点嵌在 `localRef` 里（它还得带着片单 id 与标题，不像其余几族只有一格文件引用）
  if ('localRef' in payload) return payload.localRef?.fileKey ?? null;
  if ('fileKey' in payload) return payload.fileKey ?? null;
  if ('nfoFileKey' in payload) return payload.nfoFileKey ?? null;
  return null;
}

/**
 * 用户手工指认（决策 V3）：只许改 `missing` / `conflict` 的行，且必须指到文件类。
 *
 * 为什么不让改已配上的行：那等于把「机器有证据的结论」换成「用户的一次点击」，
 * 而报告里的四级依据会跟着失真。要改就先撤这条再重新跑匹配。
 */
export async function applyManualAssignment(
  sessionId: string,
  assignment: RelinkManualAssignment,
): Promise<RelinkItem> {
  const items = await loadSessionItems(sessionId);
  const target = items.find((item) => item.kind === assignment.kind && item.portableKey === assignment.portableKey);
  if (!target) throw new AppError('E_NOT_FOUND', '这条记录不在当前待重关联列表里');
  if (target.match !== 'missing' && target.match !== 'conflict' && target.match !== 'pending') {
    throw new AppError('E_INVALID_INPUT', '只有未匹配或有冲突的记录可以手工指认');
  }
  const entry = await localFileRepo.get(assignment.fileId);
  if (!entry) throw new AppError('E_NOT_FOUND', '选中的本机文件不在索引里，请先重新扫描该目录');
  const now = Date.now();
  const next: RelinkItem = {
    ...target,
    rootId: entry.rootId,
    fileId: entry.id,
    match: 'manual',
    matchLevel: 'manual',
    note: `用户手工指认为 ${entry.relativePath}`,
    updatedAt: now,
  };
  await relinkItemRepo.saveMany([next]);
  if (target.kind === 'file') {
    await propagateDependents(sessionId, target.rootIndex, entry.rootId, now);
  }
  return next;
}

/* ---------- 第三步：计划与应用 ---------- */

/** 摊出当前结论对应的写入计划（审阅与写入共用同一批行，决策 V2） */
export async function buildPlan(sessionId: string): Promise<RelinkPlan> {
  const [items, stats] = await Promise.all([loadSessionItems(sessionId), sumMatchStats(sessionId)]);
  return {
    sessionId,
    report: reportOf(sessionId, items, stats),
    items: items
      .filter((item) => item.match === 'matched' || item.match === 'relocated'
        || item.match === 'changed' || item.match === 'manual')
      .map((item) => ({
        portableKey: item.portableKey,
        kind: item.kind,
        match: item.match,
        matchLevel: item.matchLevel,
        rootId: item.rootId,
        fileId: item.fileId,
        workId: item.workId,
      })),
  };
}

/** 一个根一趟 apply 的落库结果 */
export interface RelinkApplyResult {
  sessionId: string;
  rootId: string;
  progress: number;
  parseOverrides: number;
  posterOverrides: number;
  workMetadata: number;
  kv: number;
  /** HI-02：把起播线索接回本机文件的片单条目数（条目本体在导入那一步就已落库，这里只补线索） */
  collectionItems: number;
  /** 因本机已有更新的同类数据而没写的行数（新者胜） */
  keptNewer: number;
  /** 被代次闸门拦下（扫描并发跑过），整批未写 */
  fenced: boolean;
  journal: RelinkApplyJournal;
}

function emptyJournal(sessionId: string): RelinkApplyJournal {
  return {
    sessionId,
    appliedAt: Date.now(),
    progress: [],
    parseOverrides: [],
    posterDirs: [],
    workMetadata: [],
    kv: [],
    collectionItems: [],
    staged: [],
    counts: { progress: 0, parseOverride: 0, posterOverride: 0, workMetadata: 0, kv: 0, collectionItem: 0 },
  };
}

/**
 * 应用一个根的重关联结果。
 *
 * 一个跨表事务（REV-01：所有写都在这个 tx 里，不许调任何会自开事务的仓储方法），
 * 并在事务内比对根的扫描代次——代次变了说明匹配之后又扫过一轮，手里的 `fileId` 可能已经
 * 不是那批条目，整批放弃比写错安全（fence 与 `localMetadataService` 同一条口径）。
 *
 * 不写 `localFiles` / `localWorks`：那些是扫描的产物，重关联**不产生**文件事实，
 * 只把用户数据钉到已存在的事实上。
 */
export async function applyRelinkRoot(
  sessionId: string,
  rootIndex: number,
): Promise<RelinkApplyResult> {
  const items = await loadSessionItems(sessionId);
  const rootRow = items.find((item) => item.kind === 'root' && item.rootIndex === rootIndex);
  if (!rootRow) throw new AppError('E_NOT_FOUND', '这份备份里没有该目录的记录');
  const rootId = rootRow.rootId;
  if (!rootId) throw new AppError('E_INVALID_INPUT', '请先选择这个目录备份自本机哪个片库');

  const applicable = items.filter(
    (item) => item.rootIndex === rootIndex
      && item.kind !== 'root' && item.kind !== 'file' && item.kind !== 'work'
      && (item.match === 'matched' || item.match === 'relocated' || item.match === 'changed' || item.match === 'manual'),
  );
  const workRows = items.filter((item) => item.kind === 'work' && item.rootIndex === rootIndex);
  // 留痕按会话累加：本会话逐根写回时若每根都新建一份，后一个根会把前一个的撤销依据整份盖掉，
  // 用户点「撤销」只退得掉最后写的那个根——前面那些静默撤不掉，等于决策 U8 开了空头承诺
  const carried = await loadApplyJournal(sessionId);
  const journal: RelinkApplyJournal = carried
    ? { ...emptyJournal(sessionId), ...carried, sessionId, appliedAt: carried.appliedAt }
    : emptyJournal(sessionId);
  const result: RelinkApplyResult = {
    sessionId,
    rootId,
    progress: 0,
    parseOverrides: 0,
    posterOverrides: 0,
    workMetadata: 0,
    kv: 0,
    collectionItems: 0,
    keptNewer: 0,
    fenced: false,
    journal,
  };
  // 闸门依据是**匹配那一刻**记下的代次；没有台账说明这一根的结论不是刚跑出来的（换绑清过账），
  // 此时写回等于拿一批可能对不上号的 fileId 去钉用户数据，直接拒绝比放行安全
  const ledger = await readMatchStats(sessionId);
  const matched = ledger[String(rootIndex)];
  if (!matched) throw new AppError('E_INVALID_INPUT', '请先重新匹配一次再写回');
  const generationBefore = matched.generation;
  const now = Date.now();
  // 本次要合并的 NFO 行，按 workId 暂存后在事务尾部一次性整根替换。
  // 局部量而不是模块级：两个根并发 apply 时共享一份 Map 会把 A 根的行写进 B 根
  const metadataPatch = new Map<string, { node: BackupLocalWorkMetadataNode; nfoFileId: string }>();

  await withTx(
    [
      'localRoots',
      // 事务里要按 `fileId` 回读条目拿当前路径/代次（写正式行时钉的是本机事实，不是备份那份），
      // 所以 `localFiles` 必须进事务范围——不在范围里的 store 调 `objectStore()` 直接 NotFoundError
      'localFiles',
      'localParseOverrides',
      'localPosterOverrides',
      'workMetadata',
      'playbackProgress',
      // HI-02：片单条目的线索回写要读改 `collectionItems`——正式行在导入那一步已落库，
      // 这一趟只补 `nav` 并摘掉 `pendingRelink`，不新增也不删除任何条目
      'collectionItems',
      'relinkItems',
      'kv',
    ],
    'readwrite',
    async (tx) => {
      const root = await localRootRepo.get(rootId, tx);
      if (!root || (root.scanGeneration ?? 0) !== generationBefore) {
        result.fenced = true;
        return;
      }
      // apply 期间真写进去的暂存行 id，事务尾部按这批退场
      const appliedIds: string[] = [];
      const kvStore = tx.objectStore(STORE_NAMES.kv);

      /* ---- 逐版本进度（PL-02 的本地族） ---- */
      const progressRows = applicable.filter((item) => item.kind === 'progress');
      const existingProgress = new Map<string, PlaybackProgressRecord>();
      // apply 之前的原值另存一份：`existingProgress` 会被本次写入顶掉（同 id 第二条要接着它的 rev 数）
      const progressPrev = new Map<string, PlaybackProgressRecord | null>();
      const journaledProgress = new Set(journal.progress.map((entry) => entry.id));
      for (const item of progressRows) {
        const node = payloadAs<BackupLocalProgressNode>(item);
        if (!node || !item.fileId) continue;
        const id = localFileVersionKeyOf(item.fileId);
        if (progressPrev.has(id)) continue;
        const row = await playbackProgressRepo.get(id, tx);
        progressPrev.set(id, row);
        if (row) existingProgress.set(id, row);
      }
      for (const item of progressRows) {
        const node = payloadAs<BackupLocalProgressNode>(item);
        if (!node || !item.fileId) continue;
        const entry = await localFileRepo.get(item.fileId, tx);
        if (!entry) continue;
        const id = localFileVersionKeyOf(entry.id);
        const existing = existingProgress.get(id) ?? null;
        const row: PlaybackProgressRecord = {
          id,
          origin: 'local',
          showKey: node.showKey,
          season: node.season,
          episodeNumber: node.episodeNumber,
          episodeId: null,
          sourceId: null,
          mediaId: null,
          lineId: null,
          taskId: null,
          fileId: entry.id,
          fileRevision: revisionOf(entry),
          rootId: entry.rootId,
          positionSec: node.positionSec,
          durationSec: node.durationSec,
          // 完播位置归零是 `history` 同口径（见 `PlaybackProgressRecord.finished`），
          // 备份里带来的是「当时看到哪」的原始值，这里照搬不再改
          finished: node.finished,
          availability: 'available',
          // 本机已有更新的行由闸门判掉（`putGuarded` 的 `takenAt` 就是备份的采样时刻）
          rev: (existing?.rev ?? 0) + 1,
          sessionId: `relink:${sessionId}`,
          title: node.title,
          createdAt: existing?.createdAt ?? node.updatedAt,
          updatedAt: node.updatedAt,
        };
        const outcome = await playbackProgressRepo.putGuarded(row, node.updatedAt, tx);
        if (outcome === 'rejected_stale') {
          result.keptNewer += 1;
          continue;
        }
        result.progress += 1;
        appliedIds.push(item.id);
        if (!journaledProgress.has(id)) {
          journaledProgress.add(id);
          journal.progress.push({ id, prev: progressPrev.get(id) ?? null });
        }
        existingProgress.set(id, row);
      }

      /* ---- 用户识别确认 ---- */
      const journaledParse = new Set(journal.parseOverrides.map((entry) => entry.fileId));
      const posterBefore = new Map<string, LocalPosterOverride[]>();
      const journaledPoster = new Set(journal.posterDirs.map((entry) => `${entry.rootId}|${entry.dirPath}`));
      for (const item of applicable) {
        if (item.kind === 'parseOverride') {
          const node = payloadAs<BackupLocalParseOverrideNode>(item);
          if (!node || !item.fileId) continue;
          const entry = await localFileRepo.get(item.fileId, tx);
          if (!entry) continue;
          const existing = await localParseOverrideRepo.get(entry.id, tx);
          if (existing && existing.confirmedAt > node.confirmedAt) {
            result.keptNewer += 1;
            continue;
          }
          // 路径/代次写**本机当前值**：备份那两格只用于念给用户看，钉在新身份上才会过期判定正确
          const row: LocalParseOverride = {
            fileId: entry.id,
            rootId: entry.rootId,
            relativePath: entry.relativePath,
            name: entry.name,
            revision: revisionOf(entry),
            patch: node.patch,
            confirmedAt: node.confirmedAt,
          };
          await localParseOverrideRepo.save(row, tx);
          result.parseOverrides += 1;
          appliedIds.push(item.id);
          if (!journaledParse.has(entry.id)) {
            journaledParse.add(entry.id);
            journal.parseOverrides.push({ fileId: entry.id, prev: existing });
          }
          continue;
        }
        if (item.kind === 'posterOverride') {
          const node = payloadAs<BackupLocalPosterOverrideNode>(item);
          if (!node || !item.fileId) continue;
          const entry = await localFileRepo.get(item.fileId, tx);
          if (!entry) continue;
          const existing = await localPosterOverrideRepo.get(entry.id, tx);
          if (existing && existing.pickedAt > node.pickedAt) {
            result.keptNewer += 1;
            continue;
          }
          const dirPath = dirOfRelativePath(entry.relativePath);
          const dirKey = `${entry.rootId}|${dirPath}`;
          if (!posterBefore.has(dirKey)) {
            // 撤销留整目录的 before-image 而不是逐条 fileId：同目录连着两条指定若各留各的，
            // 撤销会把「上一张」和「这一张」一起恢复回去，破坏「一个目录只留一条」（MD-03 不变量）
            const rows = (await localPosterOverrideRepo.listByRoot(entry.rootId, tx))
              .filter((row) => row.rootId === entry.rootId && row.dirPath === dirPath);
            // 图搬过家时 apply 前那一行挂在别的目录，`replaceForDir` 是按主键覆盖它，撤销要一并留档
            if (existing && !rows.some((row) => row.fileId === existing.fileId)) rows.push(existing);
            posterBefore.set(dirKey, rows);
          }
          // `replaceForDir`：一个目录只留一张人工封面，换图要把上一张的账撤掉（MD-03 口径）
          await localPosterOverrideRepo.replaceForDir({
            fileId: entry.id,
            rootId: entry.rootId,
            dirPath,
            name: entry.name,
            revision: revisionOf(entry),
            pickedAt: node.pickedAt,
          }, tx);
          result.posterOverrides += 1;
          appliedIds.push(item.id);
          if (!journaledPoster.has(dirKey)) {
            journaledPoster.add(dirKey);
            journal.posterDirs.push({ rootId: entry.rootId, dirPath, before: posterBefore.get(dirKey) ?? [] });
          }
          continue;
        }
        if (item.kind === 'workMetadata') {
          const node = payloadAs<BackupLocalWorkMetadataNode>(item);
          if (!node || !item.workId) continue;
          metadataPatch.set(item.workId, { node, nfoFileId: item.fileId ?? '' });
        }
      }

      /* ---- NFO 元数据：整根合并后替换（`replaceRoot` 是唯一写入口） ---- */
      if (metadataPatch.size > 0) {
        // 事务内读：`listByRoot` 不带 tx 会自开事务，外层事务在 await 期间就提交了（REV-01）
        const existing = await workMetadataRepo.listByRoot(rootId, tx);
        const byWork = new Map(existing.map((row) => [row.workId, row]));
        const journaledMeta = new Set(journal.workMetadata.map((entry) => entry.workId));
        for (const [workId, patch] of metadataPatch) {
          const prev = byWork.get(workId) ?? null;
          // 本机已经采过同一部作品的 NFO 且不更旧就留着——备份不该把本机新采的结论换回旧的
          if (prev && prev.builtAt >= patch.node.builtAt) {
            result.keptNewer += 1;
            continue;
          }
          const row: LocalWorkMetadata = {
            workId,
            rootId,
            dirPath: patch.node.dirPath,
            ...(patch.node.year === undefined ? {} : { year: patch.node.year }),
            ...(patch.node.mediaKind === undefined ? {} : { mediaKind: patch.node.mediaKind }),
            ...(patch.node.episodeCount === undefined ? {} : { episodeCount: patch.node.episodeCount }),
            provenance: patch.node.provenance,
            nfoPath: patch.node.nfoPath,
            // nfo 没配上就不冒充一个指不到的 id（决策 U4：缺证据写空串，界面按「未生效」披露）
            nfoFileId: patch.nfoFileId,
            nfoRevision: patch.node.nfoRevision,
            builtAt: patch.node.builtAt,
            sourceRunId: `relink:${sessionId}`,
            scanGeneration: root.scanGeneration ?? 0,
          };
          byWork.set(workId, row);
          result.workMetadata += 1;
          if (!journaledMeta.has(workId)) {
            journaledMeta.add(workId);
            journal.workMetadata.push({ rootId, workId, prev });
          }
          const staged = applicable.find((candidate) => candidate.kind === 'workMetadata' && candidate.workId === workId);
          if (staged) appliedIds.push(staged.id);
        }
        await workMetadataRepo.replaceRoot(rootId, [...byWork.values()], tx);
      }

      /* ---- kv 三族：按本机键位重建（决策 U5，不走备份 kv 白名单） ---- */
      const journaledKv = new Set(journal.kv.map((entry) => entry.key));
      /** 写一格之前把原值留档（必须在 `put` 之前调）：撤销按原值恢复，没有原值才删键 */
      const journalKv = async (key: string): Promise<void> => {
        if (journaledKv.has(key)) return;
        journaledKv.add(key);
        const prev = (await kvStore.get(key)) as { key: string; value: unknown; updatedAt: number } | undefined;
        journal.kv.push({ key, prev: prev ?? null });
      };
      for (const item of applicable) {
        if (item.kind === 'localProgress' || item.kind === 'versionPref') {
          const node = payloadAs<BackupLocalKvNode>(item);
          if (!node?.workKey || !node.episodeKey) continue;
          const work = workRows.find((row) => row.portableKey === node.workKey);
          if (!work?.workId) continue;
          const dirPath = payloadAs<BackupLocalWorkNode>(work)?.dirPath;
          if (dirPath === undefined) continue;
          if (item.kind === 'localProgress') {
            if (!item.fileId) continue;
            const raw = node.value as { positionSec?: number; durationSec?: number; updatedAt?: number } | null;
            const key = localProgressKeyOf(work.workId, node.episodeKey);
            const prev = (await kvStore.get(key)) as { value?: LocalProgressRecord } | undefined;
            if (prev?.value && prev.value.updatedAt > (raw?.updatedAt ?? 0)) {
              result.keptNewer += 1;
              continue;
            }
            const value: LocalProgressRecord = {
              positionSec: Math.max(0, raw?.positionSec ?? 0),
              durationSec: Math.max(0, raw?.durationSec ?? 0),
              fileId: item.fileId,
              updatedAt: raw?.updatedAt ?? now,
            };
            await journalKv(key);
            await kvStore.put({ key, value, updatedAt: now });
            result.kv += 1;
            appliedIds.push(item.id);
            continue;
          }
          // `local-preferred-version` 的值就是 fileId（口径同 kvKeys 的 KvSchema）
          const key = localVersionPreferenceKeyOf(work.workId, node.episodeKey);
          if (!item.fileId) continue;
          await journalKv(key);
          await kvStore.put({ key, value: item.fileId, updatedAt: now });
          result.kv += 1;
          appliedIds.push(item.id);
          continue;
        }
        if (item.kind === 'subtitleBinding') {
          const node = payloadAs<BackupLocalKvNode>(item);
          if (!node?.fileKey || !item.fileId) continue;
          const key = node.family === 'subtitle-charset'
            ? subtitleCharsetKeyOf(item.fileId)
            : subtitleOffsetKeyOf(item.fileId);
          const prev = (await kvStore.get(key)) as { value?: unknown } | undefined;
          if (prev && prev.value !== undefined && prev.value !== null) {
            // 字幕偏好是「这一台机器上的人耳调校」，本机已有值就不动——它没有任何可比的时间戳
            result.keptNewer += 1;
            continue;
          }
          await journalKv(key);
          await kvStore.put({ key, value: node.value, updatedAt: now });
          result.kv += 1;
          appliedIds.push(item.id);
        }
      }

      /* ---- 片单条目的起播线索（HI-02 决策 D5） ---- */
      // 只补 `nav` 与 `pendingRelink`：条目本体（标题、备注、手动序）在「恢复片单」那一步
      // 已经落库，这一趟既不新增也不删行。本机查不到那一行（用户导完自己删了这条）就跳过——
      // 重关联不该把用户明确删掉的东西凭空造回来
      const journaledColItem = new Set(journal.collectionItems.map((entry) => entry.itemId));
      for (const item of applicable) {
        if (item.kind !== 'collectionItem') continue;
        const node = payloadAs<BackupCollectionItemNode>(item);
        if (!node?.localRef || !item.fileId) continue;
        const rowId = collectionItemIdOf(node.collectionId, collectionItemKeyOf(node));
        if (journaledColItem.has(rowId)) continue;
        const existing = await collectionItemRepo.get(rowId, tx);
        if (!existing) continue;
        const entry = await localFileRepo.get(item.fileId, tx);
        if (!entry) continue;
        const override = await localParseOverrideRepo.get(entry.id, tx);
        const info = localEpisodeInfoOf(entry, override ?? null);
        // 线索按**本机当前文件行**现算（`workId` 是 (rootId, dirPath) 的函数、集号走用户的解析修正），
        // 口径同 `workHistoryService.localNavOf`。备份里那格 fileId 是导出机器的身分，从来就没带出来
        await collectionItemRepo.save({
          ...existing,
          nav: {
            origin: 'local',
            sourceId: null,
            mediaId: localWorkIdOf(entry.rootId, dirOfRelativePath(entry.relativePath)),
            episodeId: info.episodeKey,
            lineId: 'local',
            taskId: null,
            fileId: entry.id,
          },
          pendingRelink: false,
          updatedAt: now,
        }, tx);
        result.collectionItems += 1;
        appliedIds.push(item.id);
        // 不顺手 bump 本体 `collections.updatedAt`：留痕只覆盖条目行，动了本体就撤不回 apply 前的值，
        // 而列表排序本来按「条目写入时刷新」，补一条线索不构成用户意义上的「改过这张单」
        journaledColItem.add(rowId);
        journal.collectionItems.push({ itemId: rowId, prev: existing });
      }

      /* ---- 已应用的暂存行退场 ---- */
      // 只有真写进去的行才退场：被新者胜判掉（`keptNewer`）的那些留在表里，
      // 报告页要继续念出它们，否则用户以为「导入的这批数据凭空少了几条」
      const applied = new Set(appliedIds);
      if (rootRow && applicable.length > 0) applied.add(rootRow.id);
      if (applied.size > 0) {
        // 退场的行整份留进日志：撤销后放回去，报告页才继续念得到它们，用户也能重新写回。
        // 不留这批的话，撤销把正式表退干净了，暂存表却少了几条——等于这批数据凭空蒸发
        const journaledStaged = new Set(journal.staged.map((row) => row.id));
        for (const item of applicable) {
          if (applied.has(item.id) && !journaledStaged.has(item.id)) {
            journaledStaged.add(item.id);
            journal.staged.push(item);
          }
        }
        if (rootRow && applied.has(rootRow.id) && !journaledStaged.has(rootRow.id)) journal.staged.push(rootRow);
        await relinkItemRepo.removeMany([...applied], tx);
      }

      // 进度或元数据写成功之后，把整根的可用性标记回 `available`：HI-03 批次 C 的「整根移除」
      // 把这些行标成 `missing`，用户重新授权并配上之后标记就该消掉，
      // 否则界面永远挂着「进度还在、文件不在」。同事务内做，不留半截状态
      if (result.progress > 0 || result.workMetadata > 0) {
        await playbackProgressRepo.markAvailabilityByRoot(rootId, 'available', tx);
      }
    },
  );

  if (result.fenced) {
    logger.warn('重关联应用被扫描代次闸门拦下，本次未写入任何正式表', { sessionId, rootId });
    return result;
  }

  // 计数说的是「这份日志一共能撤掉多少」，按留痕实数算：同一会话连着写回多个根时，
  // 界面念的数与真正能撤的数才对得上（`result.progress` 那些是本次写回的量，走各自的字段）
  result.journal.counts = {
    progress: journal.progress.length,
    parseOverride: journal.parseOverrides.length,
    posterOverride: journal.posterDirs.length,
    workMetadata: journal.workMetadata.length,
    kv: journal.kv.length,
    collectionItem: journal.collectionItems.length,
  };
  await kvRepo.set(relinkJournalKeyOf(sessionId), journal);
  return result;
}

/* ---------- 撤销（决策 U8） ---------- */

/** 读某会话的 apply 日志（撤销确认框要念「会撤掉 N 条」） */
export async function loadApplyJournal(sessionId: string): Promise<RelinkApplyJournal | null> {
  const row = await kvRepo.get<RelinkApplyJournal>(relinkJournalKeyOf(sessionId));
  return row && typeof row === 'object' && Array.isArray(row.progress) && Array.isArray(row.staged) ? row : null;
}

/**
 * 撤销本会话写回的每一个根：按留痕里的 **apply 前原值**恢复。
 *
 * 不用导入前快照回退——快照是导入**之前**那一刻的整库，拿它回退会把用户这次一起恢复的
 * 源/收藏/历史全丢掉，而本地域写入本身不需要那么大的动作。
 *
 * 「精确删」是不够的：写回是 upsert，本机本来就有那一行时（同一集两台机器都看过），
 * 删掉等于把用户自己的进度一起删了。12-10 模拟器实测正是这样丢了本机一条进度，所以
 * 只有留痕里 `prev === null`（这批真的新建）才删，其余一律放回原值。
 * 进度恢复走 `saveMany` 而不是 `putGuarded`：恢复的是本机自己写过的那一行，
 * 拿采样时刻闸门拦它就是拦错了对象。可用性标记不回翻——文件确实还配得上，翻回 `missing` 是假故障。
 */
export async function undoRelinkApply(sessionId: string): Promise<RelinkApplyJournal | null> {
  const journal = await loadApplyJournal(sessionId);
  if (!journal) return null;
  await withTx(
    ['playbackProgress', 'localParseOverrides', 'localPosterOverrides', 'workMetadata', 'collectionItems', 'relinkItems', 'kv'],
    'readwrite',
    async (tx) => {
      const kvStore = tx.objectStore(STORE_NAMES.kv);

      const restoreProgress: PlaybackProgressRecord[] = [];
      const removeProgress: string[] = [];
      for (const entry of journal.progress) {
        if (entry.prev) restoreProgress.push(entry.prev);
        else removeProgress.push(entry.id);
      }
      if (removeProgress.length > 0) await playbackProgressRepo.removeMany(removeProgress, tx);
      if (restoreProgress.length > 0) await playbackProgressRepo.saveMany(restoreProgress, tx);

      for (const entry of journal.parseOverrides) {
        if (entry.prev) await localParseOverrideRepo.save(entry.prev, tx);
        else await localParseOverrideRepo.remove(entry.fileId, tx);
      }

      // 整目录恢复：先清掉该目录当前的指定（含这次写回的那条），再放回 apply 前那一批。
      // 逐条 fileId 撤销会在同目录多条指定时同时放回两张，破坏「一个目录只留一条」（MD-03）
      for (const dir of journal.posterDirs) {
        const current = await localPosterOverrideRepo.listByRoot(dir.rootId, tx);
        for (const row of current) {
          if (row.rootId === dir.rootId && row.dirPath === dir.dirPath) {
            await localPosterOverrideRepo.remove(row.fileId, tx);
          }
        }
        if (dir.before.length > 0) await localPosterOverrideRepo.restoreMany(dir.before, tx);
      }

      // 元数据只有 `replaceRoot` 一个写入口（升级规则：整根替换才不会留下死账），按根分组恢复
      const metaByRoot = new Map<string, Array<{ workId: string; prev: LocalWorkMetadata | null }>>();
      for (const entry of journal.workMetadata) {
        const list = metaByRoot.get(entry.rootId) ?? [];
        list.push({ workId: entry.workId, prev: entry.prev });
        metaByRoot.set(entry.rootId, list);
      }
      for (const [rootId, entries] of metaByRoot) {
        const rows = await workMetadataRepo.listByRoot(rootId, tx);
        const byWork = new Map(rows.map((row) => [row.workId, row]));
        for (const entry of entries) {
          if (entry.prev) byWork.set(entry.workId, entry.prev);
          else byWork.delete(entry.workId);
        }
        await workMetadataRepo.replaceRoot(rootId, [...byWork.values()], tx);
      }

      // 片单条目：写回只是给一行已存在的条目补线索（`prev` 必是导入后那条待重关联的原样），
      // 所以撤销是放回原行而不是删行——删掉会把用户片单里那条一起抹了
      for (const entry of journal.collectionItems) {
        if (entry.prev) await collectionItemRepo.save(entry.prev, tx);
      }

      for (const entry of journal.kv) {
        if (entry.prev) await kvStore.put(entry.prev);
        else await kvStore.delete(entry.key);
      }

      // 被这次写回消费掉的暂存行放回：撤销之后它们要继续在报告里，也才能重新写回
      if (journal.staged.length > 0) await relinkItemRepo.saveMany(journal.staged, tx);
    },
  );
  await kvRepo.delete(relinkJournalKeyOf(sessionId));
  return journal;
}

/** 放弃当前会话的暂存行（向导里「这次不搬了」） */
export async function discardRelinkSession(sessionId: string): Promise<number> {
  const removed = await relinkItemRepo.deleteBySession(sessionId);
  const current = await currentRelinkSessionId();
  if (current === sessionId) await kvRepo.delete(KV_KEY_RELINK_SESSION);
  await kvRepo.delete(relinkStatsKeyOf(sessionId));
  // 留痕一起清：暂存表都没了，留着它等于给用户留一个「撤销」能把已放弃那批的行塞回来
  await kvRepo.delete(relinkJournalKeyOf(sessionId));
  return removed;
}

/** 便携键重算口（测试与自检用：文档里同样的根序号 + 路径必须算出同一个键） */
export const relinkKeyHelpers = { backupFileKeyOf, backupWorkKeyOf, posterPathOf };
