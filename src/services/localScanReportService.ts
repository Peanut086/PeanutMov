/**
 * 扫描报告与修复队列的读模型（IM-04 批次 A）
 *
 * 一句话职责：**把「这一轮扫完到底有几条要用户动手、分别是哪几类」算一次并缓存住**。
 * 它不发起扫描、不改条目、也不执行修复——按钮与动作在批次 D 的报告页。
 *
 * 三条口径决定这批能说什么：
 *
 * 1. **数字与首页统计同源**。「文件不存在」「权限受限」两个总数直接取
 *    `localLibraryOverviewService.overviewOf()` 的结果，连「这一轮能不能读」的判断也一起继承
 *    （`queued` / `running` 不读、没台账不读、游标读失败不读）。所以验收标准里那句
 *    「报告数量与文件统计一致」是**构造出来的**，不是两处各跑一遍游标再祈祷对得上。
 * 2. **明细的粒度按证据来**。`localFiles` 上没有 `availability` 索引（IM-03 论证过：加索引会把
 *    v10 存量行漏在新索引外，第一次对账把整个老片库看成一条不缺），所以「权限受限」「文件不存在」
 *    两类只有目录粒度（来自 `localWorks` 投影，一行 = 一个目录）。「扩展名跳过」与「目录读失败」
 *    两条来自批次 B 的逐条证据表 `localScanIssues`，是**条目/目录级的真路径**；老台账（v17 之前
 *    跑完的那几轮）没有证据行，这两类就退回批次 A 的 `count_only` / 权限目录清单——
 *    **宁可说「知道有几条、不知道是哪条」，也不能编明细**。
 * 3. **没有证据的类回 `unavailable`，计数是 `null` 而不是 0**。字幕编码要真读一次才知道（批次 E），
 *    作品投影还没建起来时「待确认」条数也是未知。把未知折成 0，队列就会对用户说「没有问题」。
 *
 * 缓存键是 `轮次戳 + 投影 builtAt`：概览那半沿用「轮次不是时间」，多带一格 `builtAt` 是因为
 * 待确认数来自投影，投影重建完数字就该重取。缓存只在进程内（同概览，决策 U6 的理由）——
 * 落 kv 要动 `kvKeys` 登记表与备份白名单，一份读模型不值当。
 */
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { appEvents } from '@/services/events';
import { ignoredPathsOf } from '@/services/localScanIgnoreService';
import { localLibraryOverviewService, type LocalRootOverview } from '@/services/localLibraryOverviewService';
import { localScanService } from '@/services/localScanService';
import { localWorkProjectionService, type LocalWorkRootStatus } from '@/services/localWorkProjectionService';
import { LOCAL_REPORT_ITEM_LIMIT, LOCAL_WORKS_QUERY_SCAN_CAP } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { LOCAL_REPORT_ISSUE_ORDER } from '@/shared/localScanLabels';
import { logger } from '@/shared/logger';
import { nameOfPath } from '@/shared/localPaths';
import type {
  LocalReportCategory,
  LocalReportEvidence,
  LocalReportIssueKind,
  LocalReportItem,
  LocalReportStatus,
  LocalReportSummary,
  LocalRootReport,
  LocalScanIssue,
  LocalScanRun,
  LocalScanStats,
  LocalWorkRecord,
} from '@/types';

/** 类别顺序与标签同源（`localScanLabels`），界面不需要再排一次 */
const KINDS = LOCAL_REPORT_ISSUE_ORDER;

/** 待确认明细按「这一目录几条」倒序，同值按路径；保证两次核对给出同一个列表 */
function moreWorthyReview(a: LocalReportItem, b: LocalReportItem): boolean {
  if (a.count !== b.count) return (a.count ?? 0) > (b.count ?? 0);
  return a.path < b.path;
}

/** 不可用明细按「这一目录最近被见过」倒序：用户先处理还在用的那几处 */
function moreWorthyRecent(a: LocalReportItem, b: LocalReportItem): boolean {
  if (a.at !== b.at) return (a.at ?? 0) > (b.at ?? 0);
  return a.path < b.path;
}

/** 有界 TopK 插入的三种落点：进窗口 / 把窗口尾部挤出去 / 自己没挤进去 */
type PushOutcome = 'kept' | 'evicted' | 'dropped';

/**
 * 有界 TopK 插入（纪律同 `localLibraryOverviewService.pushRecent`）。
 *
 * 返回值直接喂给 `truncated`：`evicted`（把窗口尾部挤出去）与 `dropped`（自己没挤进去）
 * 都说明窗口外还有条目，界面必须写「可能还有未列出的」。判定只看有没有条目被挡在窗外，
 * 不看被挡的那条内容是什么——同值的目录谁进窗口取决于路径序，那种并列本就该如实说「没列全」。
 */
function pushTop(
  buf: LocalReportItem[],
  next: LocalReportItem,
  moreWorthy: (a: LocalReportItem, b: LocalReportItem) => boolean,
  limit: number,
): PushOutcome {
  if (limit <= 0) return 'dropped';
  const last = buf[buf.length - 1];
  if (buf.length >= limit && last && !moreWorthy(next, last)) return 'dropped';
  let idx = buf.length;
  while (idx > 0) {
    const prev = buf[idx - 1];
    if (prev && !moreWorthy(next, prev)) break;
    idx -= 1;
  }
  buf.splice(idx, 0, next);
  const evicted = buf.length > limit;
  if (evicted) buf.length = limit;
  return evicted ? 'evicted' : 'kept';
}

function category(
  kind: LocalReportIssueKind,
  evidence: LocalReportEvidence,
  count: number | null,
  items: LocalReportItem[] = [],
  truncated = false,
  note: string | null = null,
  ignored = 0,
): LocalReportCategory {
  return { kind, evidence, count, items, truncated, note, ignored };
}

function blankCategories(
  make: (kind: LocalReportIssueKind) => LocalReportCategory,
): Record<LocalReportIssueKind, LocalReportCategory> {
  const out = {} as Record<LocalReportIssueKind, LocalReportCategory>;
  for (const kind of KINDS) out[kind] = make(kind);
  return out;
}

/**
 * 读不到数字时的报告：所有类别一律 `unavailable`。
 * 不写 0 是硬要求——首页卡与报告页都按 `count === null` 说「暂不可用」。
 */
function blank(rootId: string, status: LocalReportStatus, durationMs = 0): LocalRootReport {
  return {
    rootId,
    status,
    runId: null,
    runState: null,
    finishedAt: null,
    categories: blankCategories((kind) => category(kind, 'unavailable', null)),
    pendingKinds: [],
    anyUnknown: true,
    failedDirs: null,
    mergeNote: null,
    durationMs,
  };
}

function finish(base: Omit<LocalRootReport, 'pendingKinds' | 'anyUnknown'>): LocalRootReport {
  const pendingKinds: LocalReportIssueKind[] = [];
  let anyUnknown = false;
  for (const kind of KINDS) {
    const c = base.categories[kind];
    // 批次 C：pending 按「count 里还剩没被忽略的」判定——用户说过不再提醒的条目，
    // 不能继续抬着「待处理」；count 本身不减，它仍是台账真值，界面单独念 ignored。
    if (c.count != null && c.count - c.ignored > 0) pendingKinds.push(kind);
    if (c.evidence === 'unavailable') anyUnknown = true;
  }
  return { ...base, pendingKinds, anyUnknown };
}

/* ---------- 投影侧的一次读取（目录粒度） ---------- */

interface WorksPass {
  /** 走过的投影行数 */
  rows: number;
  /** 触顶（`LOCAL_WORKS_QUERY_SCAN_CAP`）：整根的待确认总数因此不可信 */
  scanTruncated: boolean;
  needsReview: number;
  reviewItems: LocalReportItem[];
  reviewTruncated: boolean;
  missingItems: LocalReportItem[];
  permissionItems: LocalReportItem[];
  unavailableTruncated: boolean;
}

function dirItem(
  kind: LocalReportIssueKind,
  row: LocalWorkRecord,
  count: number | null,
): LocalReportItem {
  return {
    kind,
    level: 'dir',
    path: row.dirPath,
    name: row.title || nameOfPath(row.dirPath),
    count,
    total: row.fileCount,
    at: row.lastScannedAt || null,
    note: null,
  };
}

/**
 * 一次整根投影读，顺手把三类目录级明细攒出来。
 *
 * `fileCount - availableCount` 是这一目录内**非 available 的视频数**，missing 与
 * permission_required 在这两格里分不开（投影只留了旗标，没留分档计数）。所以两个类
 * 可能报出同一个数字——这是目录级证据的诚实上界，条目级分档要等批次 B 的逐条证据。
 */
function consumeWork(pass: WorksPass, row: LocalWorkRecord, limit: number): void {
  pass.rows += 1;
  const unavailable = Math.max(0, row.fileCount - row.availableCount);
  if (row.hasMissing) {
    const outcome = pushTop(pass.missingItems, dirItem('missing', row, unavailable), moreWorthyRecent, limit);
    if (outcome !== 'kept') pass.unavailableTruncated = true;
  }
  if (row.hasPermissionIssue) {
    const outcome = pushTop(pass.permissionItems, dirItem('permission', row, unavailable), moreWorthyRecent, limit);
    if (outcome !== 'kept') pass.unavailableTruncated = true;
  }
  const review = row.needsReviewCount ?? 0;
  if (review > 0) {
    pass.needsReview += review;
    const outcome = pushTop(pass.reviewItems, dirItem('unparsed', row, review), moreWorthyReview, limit);
    if (outcome !== 'kept') pass.reviewTruncated = true;
  }
}

async function readWorks(rootId: string, limit: number): Promise<WorksPass> {
  const pass: WorksPass = {
    rows: 0,
    scanTruncated: false,
    needsReview: 0,
    reviewItems: [],
    reviewTruncated: false,
    missingItems: [],
    permissionItems: [],
    unavailableTruncated: false,
  };
  const out = await localWorksRepo.scanWorks(rootId, (rows) => {
    for (const row of rows) {
      if (pass.rows >= LOCAL_WORKS_QUERY_SCAN_CAP) {
        pass.scanTruncated = true;
        return false;
      }
      consumeWork(pass, row, limit);
    }
  });
  if (out.scanned > pass.rows) pass.scanTruncated = true;
  return pass;
}

/* ---------- 台账侧的三类（扩展名跳过 / 目录失败 / 字幕编码） ---------- */

/**
 * 证据行 → 界面明细。排序沿用不可用那两类的纪律：按「最后一次撞见」倒序，同值按路径，
 * 保证同一份数据两次核对给出同一个列表（不靠数据库返回序碰运气）。
 *
 * `level` 分两种是刻意的：`ext_skipped` 与 `rematch_unmatched` 是一条**文件**，
 * `dir_failed` 是一个**目录**——修复动作不同（前两者是「这一个条目怎么处理」，
 * 后者是「整个子树没读进来」）。
 */
function issueItems(
  kind: LocalReportIssueKind,
  rows: LocalScanIssue[],
  limit: number,
  describe: (row: LocalScanIssue) => string,
): LocalReportItem[] {
  const sorted = [...rows].sort((a, b) => {
    if (a.at !== b.at) return b.at - a.at;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });
  return sorted.slice(0, limit).map((row) => ({
    kind,
    level: kind === 'dir_failed' ? 'dir' : 'file',
    path: row.relativePath,
    name: nameOfPath(row.relativePath) || row.relativePath || '/',
    count: null,
    total: null,
    at: row.at,
    note: describe(row),
  }));
}

/** 目录读失败的说明：权限那类给固定话术，其余念分类器留下的原文（截断到一句能看完的长度） */
function dirFailureNote(row: LocalScanIssue): string {
  if (row.code === 'E_PERMISSION_REQUIRED') return '授权问题';
  if (row.code === 'E_NAME_TOO_LONG') return '路径过长';
  const raw = row.detail || row.code || '';
  if (!raw) return '目录读不到';
  return raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
}

/**
 * 「扩展名跳过」：总数取台账 `skippedByExt`，明细取批次 B 的证据行。
 *
 * 老台账（v17 之前跑完的那几轮）没有证据行，退回批次 A 的 `count_only`——那句
 * 「本轮没记下具体文件名」对它们仍然成立，编几条路径出来才是不成立。
 *
 * 批次 C 的忽略按路径对：`ignoredHits` 只数**当前证据行里**被忽略的路径——台账只给总数，
 * 被忽略的那几条若已不在证据行里（改名/删除后不再被扫到），总数里就认不出它们，
 * 如实不认，不凭空猜「150 条里有几条被忽略」。
 */
function extSkippedCategory(
  rows: LocalScanIssue[],
  skipped: number,
  limit: number,
  ignored: ReadonlySet<string>,
): LocalReportCategory {
  if (skipped === 0) return category('ext_skipped', 'items', 0, [], false, null);
  const own = rows.filter((row) => row.kind === 'ext_skipped');
  if (own.length === 0) {
    return category(
      'ext_skipped',
      'count_only',
      skipped,
      [],
      false,
      '这些条目没进索引（扩展名不在受支持列表里），本轮没记下具体文件名。',
    );
  }
  const ignoredHits = own.filter((row) => ignored.has(row.relativePath)).length;
  const visible = ignoredHits > 0 ? own.filter((row) => !ignored.has(row.relativePath)) : own;
  const items = issueItems('ext_skipped', visible, limit, (row) => (row.detail ? `.${row.detail}` : '无扩展名'));
  const rest = Math.max(0, skipped - ignoredHits - items.length);
  const notes = [
    ignoredHits > 0 ? `已忽略 ${ignoredHits.toLocaleString()} 条，不再列出。` : null,
    rest > 0 ? `另有 ${rest.toLocaleString()} 条没在这里列出（每类最多列 ${limit} 条）。` : null,
  ].filter((s): s is string => s !== null);
  return category('ext_skipped', 'items', skipped, items, rest > 0, notes.join('') || null, ignoredHits);
}

/**
 * 「目录读取失败」：总数取台账 `failedDirs`，明细优先取证据行。
 *
 * `permissionDirs` 是批次 A 唯一的线索（只有权限那类记了路径），证据行没覆盖到的老轮次仍靠它兜底；
 * 两轮证据同时存在时以证据行为准——它带错误码，能区分「授权问题」和「目录本身读不动」。
 *
 * 批次 C：忽略按相对路径对（`permissionDirs` 与证据行的 `relativePath` 同一相对路径空间，
 * 两个分支都认）。忽略只藏明细、不假造数字——`rest`（「原因不是权限」那部分）分母里被忽略的
 * 目录也照减，因为用户已经说了这一条不用再提醒。
 */
function dirFailureCategory(
  run: LocalScanRun,
  rows: LocalScanIssue[],
  limit: number,
  ignored: ReadonlySet<string>,
): LocalReportCategory {
  const total = run.stats.failedDirs ?? 0;
  if (total === 0) return category('dir_failed', 'items', 0, [], false, null);
  const own = rows.filter((row) => row.kind === 'dir_failed');
  if (own.length > 0) {
    const ignoredHits = own.filter((row) => ignored.has(row.relativePath)).length;
    const visible = ignoredHits > 0 ? own.filter((row) => !ignored.has(row.relativePath)) : own;
    const items = issueItems('dir_failed', visible, limit, dirFailureNote);
    const rest = Math.max(0, total - ignoredHits - items.length);
    const notes = [
      ignoredHits > 0 ? `已忽略 ${ignoredHits.toLocaleString()} 个目录，不再列出。` : null,
      rest > 0 ? `另有 ${rest.toLocaleString()} 个目录没在这里列出（每类最多列 ${limit} 条）。` : null,
    ].filter((s): s is string => s !== null);
    return category('dir_failed', 'items', total, items, rest > 0, notes.join('') || null, ignoredHits);
  }
  const paths = run.permissionDirs ?? [];
  const ignoredHits = paths.filter((p) => ignored.has(p)).length;
  const visible = ignoredHits > 0 ? paths.filter((p) => !ignored.has(p)) : paths;
  const items: LocalReportItem[] = visible.slice(0, limit).map((p) => ({
    kind: 'dir_failed',
    level: 'dir',
    path: p,
    name: nameOfPath(p) || p || '/',
    count: null,
    total: null,
    at: run.updatedAt || null,
    note: '授权问题',
  }));
  const rest = Math.max(0, total - visible.length - ignoredHits);
  const notes = [
    ignoredHits > 0 ? `已忽略 ${ignoredHits.toLocaleString()} 个目录，不再列出。` : null,
    rest > 0
      ? `另有 ${rest.toLocaleString()} 个目录的失败原因不是权限，这一轮没记下是哪个目录。`
      : visible.length > limit
        ? '权限受限的目录超过显示上限，这里只列前若干条。'
        : null,
  ].filter((s): s is string => s !== null);
  return category(
    'dir_failed',
    items.length > 0 ? 'items' : 'count_only',
    total,
    items,
    rest > 0 || paths.length > limit,
    notes.join('') || null,
    ignoredHits,
  );
}

/**
 * 「改名/移动未确认」：总数取台账 `unmatched`，明细取批次 C 的证据行（BUG-04）。
 *
 * 三种读数各有各的诚实：
 * - `unmatched` 这格**压根没有** ⇒ `unavailable`。这一族只在干净轮次里核算（决策 W3 的推论：
 *   目录没读全时「消失/新增」两个集合都不成立），脏轮没有结论，把没核算说成「一条都没落下」是假绿。
 * - 有数但证据行为空 ⇒ `count_only`。那是批次 C 之前跑完的老台账，只留下了一个数字。
 * - 有数且有行 ⇒ `items`，每行说清是哪个新文件、以及四条成因中的哪一条。
 *
 * 忽略口径同 `ext_skipped`：按相对路径对，只藏明细不假造数字；文件改名后旧路径自然失效。
 */
function rematchCategory(
  run: LocalScanRun,
  rows: LocalScanIssue[],
  limit: number,
  ignored: ReadonlySet<string>,
): LocalReportCategory {
  const total = run.stats.unmatched;
  if (total == null) {
    return category(
      'rematch_unmatched',
      'unavailable',
      null,
      [],
      false,
      '这一轮没做改名/移动配对（目录没读全或整根没扫完），没有可念的数。',
    );
  }
  if (total === 0) return category('rematch_unmatched', 'items', 0, [], false, null);
  const own = rows.filter((row) => row.kind === 'rematch_unmatched');
  if (own.length === 0) {
    return category(
      'rematch_unmatched',
      'count_only',
      total,
      [],
      false,
      '这一轮只记下了没接上的条数，没记下是哪个文件。',
    );
  }
  const ignoredHits = own.filter((row) => ignored.has(row.relativePath)).length;
  const visible = ignoredHits > 0 ? own.filter((row) => !ignored.has(row.relativePath)) : own;
  const items = issueItems('rematch_unmatched', visible, limit, (row) => row.detail || '没接上旧条目');
  const rest = Math.max(0, total - ignoredHits - items.length);
  const notes = [
    ignoredHits > 0 ? `已忽略 ${ignoredHits.toLocaleString()} 条，不再列出。` : null,
    rest > 0 ? `另有 ${rest.toLocaleString()} 条没在这里列出（每类最多列 ${limit} 条）。` : null,
  ].filter((s): s is string => s !== null);
  return category('rematch_unmatched', 'items', total, items, rest > 0, notes.join('') || null, ignoredHits);
}

/* ---------- 缓存与在途合并 ---------- */

interface CacheEntry {
  stamp: string;
  report: LocalRootReport;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<LocalRootReport>>();

/** 投影那一格的戳：没状态就按 0，重建完成后必然变化 */
function projectionStamp(rootId: string): number {
  return localWorkProjectionService.stateOf(rootId)?.builtAt ?? 0;
}

/**
 * 该不该读、读到哪一轮为止。
 *
 * 判定整体委托给概览读模型：它已经把「轮次没跑完不读游标」这条口径实现并测过一遍，
 * 这里再实现一次就会有两套「能不能读」。顺带把它的数字拿过来用（同源，见文件头口径 1）。
 */
interface ReadablePlan {
  run: LocalScanRun;
  overview: LocalRootOverview;
  projection: LocalWorkRootStatus | null;
}

async function planFor(
  rootId: string,
): Promise<{ skip: LocalReportStatus } | { stamp: string; plan: ReadablePlan }> {
  const overview = await localLibraryOverviewService.overviewOf(rootId);
  if (overview.status !== 'ready') return { skip: overview.status };
  const run = localScanService.get(rootId);
  // 概览回 `ready` 的前提就是台账已加载进快照，理论上到不了这里；类型上仍可空，照实处理
  if (!run) return { skip: 'no_run' };
  return {
    stamp: `${run.id}:${run.updatedAt}:${projectionStamp(rootId)}`,
    plan: { run, overview, projection: localWorkProjectionService.stateOf(rootId) },
  };
}

/** 「待确认」这一类能不能说数字，取决于投影建没建起来，不取决于投影里有没有零行 */
function unparsedCategory(
  works: WorksPass,
  projection: LocalWorkRootStatus | null,
): LocalReportCategory {
  if (works.rows === 0 && projection?.state !== 'ready') {
    return category(
      'unparsed',
      'unavailable',
      null,
      [],
      false,
      projection?.state === 'pending'
        ? '作品索引正在重建，待确认条数还没算出来。'
        : '这个根还没有建立作品索引，待确认条数未知。',
    );
  }
  const stale = projection !== null && projection.state !== 'ready';
  return category(
    'unparsed',
    'items',
    works.needsReview,
    works.reviewItems,
    works.reviewTruncated || works.scanTruncated,
    stale
      ? '作品索引这一轮没重建成功或还在重建，这些数字取自上一轮。'
      : works.reviewItems.length > 0
        ? '明细是目录粒度：点进去才能逐条核对文件。'
        : null,
  );
}

function buildCategories(
  run: LocalScanRun,
  overview: LocalRootOverview,
  works: WorksPass,
  projection: LocalWorkRootStatus | null,
  issues: LocalScanIssue[],
  ignored: ReadonlySet<string>,
): Record<LocalReportIssueKind, LocalReportCategory> {
  const skipped = run.stats.skippedByExt ?? 0;
  return {
    permission: category(
      'permission',
      'items',
      overview.permissionRequired,
      works.permissionItems,
      works.unavailableTruncated || works.scanTruncated,
      works.permissionItems.length > 0
        ? '明细是目录粒度：这些目录里至少一条视频读不到，具体是哪几条本轮不列。'
        : null,
    ),
    missing: category(
      'missing',
      'items',
      overview.missing,
      works.missingItems,
      works.unavailableTruncated || works.scanTruncated,
      works.missingItems.length > 0
        ? '明细是目录粒度：这些目录里至少一条视频不见了，具体是哪几条本轮不列。'
        : null,
    ),
    rematch_unmatched: rematchCategory(run, issues, LOCAL_REPORT_ITEM_LIMIT, ignored),
    unparsed: unparsedCategory(works, projection),
    ext_skipped: extSkippedCategory(issues, skipped, LOCAL_REPORT_ITEM_LIMIT, ignored),
    dir_failed: dirFailureCategory(run, issues, LOCAL_REPORT_ITEM_LIMIT, ignored),
    subtitle_codec: category(
      'subtitle_codec',
      'unavailable',
      null,
      [],
      false,
      '字幕要真读一次才知道编码对不对，本轮没有探测。',
    ),
  };
}

/**
 * 归并读数念成一句（BUG-03 批次 B）。
 *
 * 只在**本轮真合并过**时才有话可说：老台账没这两格、或这一轮确实一条重复都没有，一律回 `null`，
 * 界面整句不出现。写「本轮合并 0 条」等于把没发生的事念给用户听，口径同 `blank()` 不写 0。
 */
function mergeNoteOf(stats: LocalScanStats): string | null {
  const merged = stats.duplicatesMerged ?? 0;
  if (merged <= 0) return null;
  const moved = stats.duplicateDataMoved ?? 0;
  return moved > 0
    ? `本轮合并 ${merged} 条同路径重复行，其中 ${moved} 项挂在旧行上的用户数据已改到新行。`
    : `本轮合并 ${merged} 条同路径重复行（旧行上没有需要搬走的用户数据）。`;
}

async function compute(
  rootId: string,
  stamp: string,
  plan: ReadablePlan,
): Promise<LocalRootReport> {
  const startedAt = Date.now();
  try {
    // 投影游标、证据表、忽略清单各一次读取，三个事务互不相干（同 `Promise.all` 而非嵌套自开事务）
    const [works, issues, ignored] = await Promise.all([
      readWorks(rootId, LOCAL_REPORT_ITEM_LIMIT),
      localScanIssueRepo.listByRoot(rootId),
      ignoredPathsOf(rootId),
    ]);
    const report = finish({
      rootId,
      status: 'ready',
      runId: plan.run.id,
      runState: plan.run.state,
      finishedAt: plan.run.finishedAt,
      categories: buildCategories(plan.run, plan.overview, works, plan.projection, issues, ignored),
      failedDirs: plan.run.stats.failedDirs ?? 0,
      mergeNote: mergeNoteOf(plan.run.stats),
      durationMs: Date.now() - startedAt,
    });
    cache.set(rootId, { stamp, report });
    // 这条 info 是真机验收读数的来源（报告核对花多久、各类各多少），别删
    logger.info('本地扫描报告核对完成', {
      rootId,
      runId: report.runId,
      permission: report.categories.permission.count,
      missing: report.categories.missing.count,
      unparsed: report.categories.unparsed.count,
      extSkipped: report.categories.ext_skipped.count,
      rematchUnmatched: report.categories.rematch_unmatched.count,
      dirFailed: report.categories.dir_failed.count,
      subtitleCodec: report.categories.subtitle_codec.count,
      works: works.rows,
      // 批次 B：证据表里到底有几行（0 = 老台账那一轮没记逐条证据，两类会退回计数口径）
      issues: issues.length,
      durationMs: report.durationMs,
    });
    return report;
  } catch (e) {
    // 失败不进缓存：下一次触发（轮次落定 / 回到首页）还会再试一次
    logger.warn('本地扫描报告核对失败', { rootId, error: toErrorShape(e).message });
    return blank(rootId, 'failed', Date.now() - startedAt);
  }
}

export const localScanReportService = {
  /**
   * 单根报告。同根并发合一次；命中缓存不重跑投影游标。
   * 扫描在跑、没有台账、或概览那一层读失败时**不读数**，只镜像概览的状态。
   */
  async reportOf(rootId: string): Promise<LocalRootReport> {
    ensureIgnoreSubscription();
    const plan = await planFor(rootId);
    if ('skip' in plan) return blank(rootId, plan.skip);
    const hit = cache.get(rootId);
    if (hit && hit.stamp === plan.stamp) return hit.report;
    const pending = inflight.get(rootId);
    if (pending) return pending;
    const task = compute(rootId, plan.stamp, plan.plan);
    inflight.set(rootId, task);
    try {
      return await task;
    } finally {
      if (inflight.get(rootId) === task) inflight.delete(rootId);
    }
  },

  /**
   * 多根报告：串行跑（同概览，一次最多 `LOCAL_ROOT_MAX_COUNT` 个根，并发等于同时握几条游标）。
   * 单根读失败只标该根，不影响别的根说真话。
   */
  async reportOfAll(rootIds: readonly string[]): Promise<Record<string, LocalRootReport>> {
    const out: Record<string, LocalRootReport> = {};
    for (const rootId of rootIds) {
      try {
        out[rootId] = await localScanReportService.reportOf(rootId);
      } catch (e) {
        logger.warn('本地扫描报告取数失败', { rootId, error: toErrorShape(e).message });
        out[rootId] = blank(rootId, 'failed');
      }
    }
    return out;
  },

  /**
   * 跨根合并成首页那一句「修复队列」。
   *
   * 任一根的某一类没有证据，合并后的这一类就是 `null`——不是「其它根加起来多少就算多少」。
   * 非 `ready` 的根一律把 `anyUnknown` 抬起来：整个根没核对成功时，说「没有待处理」是撒谎。
   */
  summarize(map: Record<string, LocalRootReport>): LocalReportSummary {
    const counts = {} as Record<LocalReportIssueKind, number | null>;
    const ignored = {} as Record<LocalReportIssueKind, number>;
    for (const kind of KINDS) {
      counts[kind] = 0;
      ignored[kind] = 0;
    }
    const out: LocalReportSummary = {
      ready: false,
      anyFailed: false,
      anyRunning: false,
      anyNoRun: false,
      counts,
      ignored,
      pendingKinds: [],
      anyUnknown: false,
    };
    for (const report of Object.values(map)) {
      if (report.status !== 'ready') {
        if (report.status === 'failed') out.anyFailed = true;
        else if (report.status === 'running') out.anyRunning = true;
        else out.anyNoRun = true;
        out.anyUnknown = true;
        continue;
      }
      out.ready = true;
      for (const kind of KINDS) {
        const c = report.categories[kind];
        ignored[kind] += c.ignored;
        if (c.count == null) {
          counts[kind] = null;
          out.anyUnknown = true;
          continue;
        }
        if (counts[kind] !== null) counts[kind] = (counts[kind] as number) + c.count;
      }
    }
    // 批次 C：pending 按「count 里还剩没被忽略的」判定。ignored 与 counts 同一只累计
    // ready 的根——非 ready 的根连报告都没有，把别的根的忽略数算进来冒充整类，
    // 与 counts 遇 null 时的口径同罪。
    out.pendingKinds = KINDS.filter(
      (kind) => (counts[kind] ?? 0) > 0 && (counts[kind] as number) - ignored[kind] > 0,
    );
    return out;
  },

  /** 丢缓存。`rootId` 省略 = 全清；不打断在途（跑完写进去的是它自己那一轮的戳） */
  invalidate(rootId?: string): void {
    if (rootId) cache.delete(rootId);
    else cache.clear();
  },
};

// 批次 C：忽略记录不在缓存戳（轮次+投影代次）里，忽略/恢复后不丢缓存的话，
// 界面要等下一轮扫描才能看到变化。挂接放在 `reportOf` 入口而不是模块顶层：
// `appEvents.clear()`（测试基建 resetAll，用户主动清订阅的场景）会把顶层挂接抹掉，
// 而同一函数引用重复 `on` 被 Set 去重，不会翻倍——清掉之后下一次取数自己接回来。
function onIgnoreChanged(payload: { rootId: string }): void {
  cache.delete(payload.rootId);
}

function ensureIgnoreSubscription(): void {
  appEvents.on('localScanIgnore:changed', onIgnoreChanged);
}

/** 测试用：清进程内缓存与在途（与仓内其它 `__reset*` 口径一致） */
export function __resetLocalScanReport(): void {
  cache.clear();
  inflight.clear();
}
