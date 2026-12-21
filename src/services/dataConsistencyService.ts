/**
 * C2 数据一致性巡检（E5）
 *
 * 这个库里有四类「没人报错、但账已经不对」的行：源删了条目还留着、条目没了历史还在指、
 * 完成产物其实短了一截、手动合并的边指向已经不存在的东西。前三种各有入口在管
 * （删源级联、REV-24 快照自愈、B5 字节自检），第四种在 §B9 里明确写着「陈旧边无人清理，等 C2」，
 * `searchAggregate.resolveMergeRoot` 的注释也把环状边表推给本模块。这一页就是把它们收成一处可读的账，
 * 并按「修复必须可撤销或先备份」给动作。
 *
 * 六条判据与各自的立场：
 * 1. `orphan-media`：`media.sourceId` 已不在 `sources` 表。正常路径不会造出这种行
 *    （`sourceService.remove` 在一个事务里连删条目/线路/分集），所以它出现就意味着
 *    级联中途崩过、或备份只导入了半套。**只删 media 行**：线路/分集/下载记录不动——
 *    下载产物还在盘上，删账会把能播的东西变成找不到的文件。
 * 2. `dangling-history`：源还在、条目没了、且这行**没有媒体快照**。这才是断链：
 *    列表点进去解析不到东西。另两族刻意排除在外——
 *    `sourceId === 'local'` 的身份在作品投影表（`localWorkIdOf`）而不在 `media`，
 *    源已删的历史是 REV-24 决定要留的（展示时按源存在性判断），按 mediaId 判会把它们全删掉。
 * 3. `snapshot-history`：条目没了但有快照（`MediaSnapshot`）。这类**只报不修**——
 *    它能靠快照渲染，打开详情时还会自愈，删掉等于销毁用户唯一还剩下的观看凭证。
 * 4. `suspect-artifact`：B5 字节自检已经判疑的完成产物。巡检不重复量盘（同一把尺在
 *    `downloadService.checkArtifactBytes` 里，且它知道转封装在换容器、离线占用这些竞态），
 *    这里只把已有的结论念出来，动作是「跑一轮自检」。
 * 5. `stale-merge-edge`：`media.merge.<根>` 在条目/历史/下载/本地作品四份台账里已经
 *    没有任何标题折叠到它——边空转，删掉不改变任何分组。
 * 6. `loop-merge-edge`：自环或成环的边。`resolveMergeRoot` 保证不死循环，但环上两端会
 *    各自归位（并成两组），是真正的病态数据。
 *
 * 三条硬口径：
 * - **触顶不判**：任何一份台账超过 `CONSISTENCY_SCAN_CAP` 行，依赖它的判据一律
 *   `evidence: 'unavailable'`（`count` 为 `null`），绝不折算成 0——把「没扫」说成「没问题」
 *   是巡检最不该犯的错，口径同 IM-04 与 `LOCAL_WORKS_QUERY_SCAN_CAP`；
 * - **明细有上限**：界面最多列 `LOCAL_REPORT_ITEM_LIMIT` 条，`truncated` 如实标出；
 * - **修复先取快照**：删掉的行原样进 `consistency-undo`（保留 7 天、最多 5 批）。
 *   快照行数超过 `UNDO_MAX_ROWS` 时**拒绝修复**而不是「删了但没法撤销」——
 *   巡检是给个人用的整理工具，不该有一次不可回退的批量删除。
 */
import { withTx } from '@/db/index';
import { KV_KEY_CONSISTENCY_UNDO, KV_PREFIX_MEDIA_MERGE } from '@/db/kvKeys';
import { STORE_NAMES } from '@/db/schema';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { LOCAL_REPORT_ITEM_LIMIT } from '@/shared/constants';
import { isSuspectTask } from '@/shared/downloadIntegrity';
import { logger } from '@/shared/logger';
import { mediaMergeService, type MediaMergeRelation } from '@/services/mediaMerge';
import { normalizeMediaRoot } from '@/services/searchAggregate';
import type { DownloadTask, HistoryRecord, LocalReportEvidence, MediaItem } from '@/types';

/** 单份台账的行数上限：超过就不判（见文件头「触顶不判」） */
const CONSISTENCY_SCAN_CAP = 20_000;
/** 撤销记录的保留期与批次上限，口径同 `auto-cleanup-undo` */
const UNDO_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const UNDO_MAX_ENTRIES = 5;
/** 单批快照最多留这么多行；超了这条修复直接拒绝，不做「删了没法撤」 */
const UNDO_MAX_ROWS = 2_000;
/** 边链最多走这么多跳：正常深度是 1，上限只为兜住手工改坏的 kv（同 `MERGE_CHAIN_MAX_HOPS`） */
const EDGE_CHAIN_MAX_HOPS = 8;

/** 可修复的判据族（`snapshot-history` / `suspect-artifact` 不在内：一个该留，一个不归本模块量） */
export type ConsistencyRepairKind = 'orphan-media' | 'dangling-history' | 'stale-merge-edge' | 'loop-merge-edge';

export type ConsistencyKind = ConsistencyRepairKind | 'snapshot-history' | 'suspect-artifact';

export interface ConsistencyItem {
  /** 被指认对象的稳定标识：行主键，合并边则是 kv 全键 */
  id: string;
  /** 界面上念的一行 */
  label: string;
  /** 这一行为什么算问题（或为什么只报不修） */
  note: string | null;
}

export interface ConsistencyFinding {
  kind: ConsistencyKind;
  label: string;
  /** 判据一句话，直接给界面念 */
  detail: string;
  /** 词汇沿用 IM-04：`items` 有明细、`count_only` 只有数、`unavailable` 没证据 */
  evidence: LocalReportEvidence;
  /** `unavailable` 时为 `null`，不是 0 */
  count: number | null;
  items: ConsistencyItem[];
  truncated: boolean;
  /** 本条是否给了修复动作 */
  repairable: boolean;
  /** 本批是否可撤销：`false` 表示快照会超出上限（此时修复也不会执行） */
  undoable: boolean;
}

export interface ConsistencyReport {
  at: number;
  elapsedMs: number;
  /** 各台账的行数；`overCap` 为真表示这一份没被扫，只给了计数 */
  census: { sources: number; media: number; history: number; downloads: number; localWorks: number; mergeEdges: number };
  overCap: string[];
  findings: ConsistencyFinding[];
}

/** `consistency-undo` 的一条批次：删掉的东西原样 */
export interface ConsistencyUndoEntry {
  /** `<kind>-<at>`，界面上「撤销」按它取 */
  id: string;
  at: number;
  kind: ConsistencyRepairKind;
  media: MediaItem[];
  history: HistoryRecord[];
  /** 被删的合并边，元素是 `[kv 全键, 关系]` */
  edges: Array<[string, MediaMergeRelation]>;
}

export interface ConsistencyRepairResult {
  kind: ConsistencyRepairKind;
  /** 真被删掉的行数（重新取过账，不是拿报告里的旧数） */
  removed: number;
  /** 撤销批次 id；`null` 表示这一批没有可撤销对象（本来就没删东西） */
  undoId: string | null;
  message: string;
}

/* ------------------------------------------------------------------ 台账读取 */

/** 带上限的取行：触顶时 `rows` 为 `null`（= 没证据），而不是空数组（= 没问题） */
async function loadCapped<T>(count: () => Promise<number>, list: () => Promise<T[]>): Promise<{ total: number; rows: T[] | null }> {
  const total = await count();
  if (total > CONSISTENCY_SCAN_CAP) return { total, rows: null };
  return { total, rows: await list() };
}

/**
 * 本地作品只取「标题洗出来的根」集合，不整表进内存。
 *
 * 用 `scanWorks` 的同步回调边扫边收，触顶即主动收工：合并边的引用面里有本地库，
 * 漏了它会把「只有本地作品在用的边」误判成空转边。
 */
async function scanLocalRoots(): Promise<{ roots: Set<string> | null; total: number }> {
  const total = await localWorksRepo.count();
  if (total > CONSISTENCY_SCAN_CAP) return { roots: null, total };
  const roots = new Set<string>();
  await localWorksRepo.scanWorks(null, (rows) => {
    for (const row of rows) roots.add(normalizeMediaRoot(row.title));
    return undefined;
  });
  return { roots, total };
}

/**
 * 读 `media.merge.*` 的原始边（含写入时刻 `at`，`mediaMerge.table` 把它丢了，巡检要用）。
 *
 * 用 `scanPrefix` 而不是 `keys()` + 逐键 `get()`：`keys()` 是无上限的 `getAllKeys()`，而 kv 里
 * 同时住着随片库无界增长的键（`local-progress:` 每集一条），全库取键再过滤、再一键一个事务回读，
 * 代价正好落在健康中心挂载那一刻。游标一次走完，触顶就主动收工并如实报「没扫完」。
 */
async function readMergeEdges(): Promise<{ rows: Array<[string, MediaMergeRelation]>; overCap: boolean }> {
  const rows: Array<[string, MediaMergeRelation]> = [];
  const scan = await kvRepo.scanPrefix<unknown>(KV_PREFIX_MEDIA_MERGE, CONSISTENCY_SCAN_CAP + 1, (key, value) => {
    // 防御式读取，与 `mediaMerge.rawEdges` 同立场：kv 是手改得到的通道，形状不对的条目跳过而不是抛
    if (typeof (value as MediaMergeRelation | null)?.into !== 'string' || !(value as MediaMergeRelation).into) {
      return undefined;
    }
    rows.push([key, value as MediaMergeRelation]);
    return undefined;
  });
  return { rows, overCap: scan.truncated };
}

/* ------------------------------------------------------------------ 判据 */

/**
 * 用引用面给边分族。`referenced` 为 `null` 表示引用面台账触顶 → 两族都判不了（不是「没有」）。
 *
 * 空转与成环互斥：环上的边即使暂时没人引用也归 `loop` 那一族报，免得同一行在两条判据里各出现一次。
 */
function classifyEdges(
  mergeEdges: Array<[string, MediaMergeRelation]>,
  referenced: Set<string> | null,
): { stale: Array<[string, MediaMergeRelation]> | null; loop: Array<[string, MediaMergeRelation]> | null } {
  if (referenced === null) return { stale: null, loop: null };
  const rootOf = (key: string): string => key.slice(KV_PREFIX_MEDIA_MERGE.length);
  const loops = loopEdgeKeys(new Map(mergeEdges.map(([key, relation]) => [rootOf(key), relation.into])));
  return {
    stale: mergeEdges.filter(([key]) => !referenced.has(rootOf(key)) && !loops.has(rootOf(key))),
    loop: mergeEdges.filter(([key]) => loops.has(rootOf(key))),
  };
}

function shortTitleOf(value: string | null | undefined, fallback: string): string {
  const text = (value ?? '').trim();
  return text.length > 0 ? text : fallback;
}

/** 找出边表里所有「自环或成环」的边键：从每条边出发沿链走，回到起点即整条链上的边都在环上 */
function loopEdgeKeys(edges: Map<string, string>): Set<string> {
  const looping = new Set<string>();
  for (const start of edges.keys()) {
    const chain: string[] = [start];
    const seen = new Set<string>([start]);
    let current = edges.get(start);
    while (current !== undefined && chain.length <= EDGE_CHAIN_MAX_HOPS) {
      if (current === start) {
        for (const node of chain) looping.add(node);
        break;
      }
      if (seen.has(current)) break; // 汇入别处的环：那一环由它自己的起点负责收
      seen.add(current);
      chain.push(current);
      current = edges.get(current);
    }
  }
  return looping;
}

function buildFindings(input: {
  sourceIds: Set<string> | null;
  orphanMedia: MediaItem[] | null;
  mediaIds: Set<string> | null;
  dangling: HistoryRecord[] | null;
  selfHealable: HistoryRecord[] | null;
  downloads: DownloadTask[] | null;
  uncheckedArtifacts: number;
  staleEdges: Array<[string, MediaMergeRelation]> | null;
  loopEdges: Array<[string, MediaMergeRelation]> | null;
  edgeCap: boolean;
}): { findings: ConsistencyFinding[]; skipped: string[] } {
  const findings: ConsistencyFinding[] = [];
  const skipped: string[] = [];

  const push = (
    kind: ConsistencyKind,
    label: string,
    detail: string,
    rows: Array<{ id: string; label: string; note: string | null }> | null,
    repairable: boolean,
  ): void => {
    const repair = repairable && (rows?.length ?? 0) > 0 && (rows?.length ?? 0) <= UNDO_MAX_ROWS;
    findings.push({
      kind,
      label,
      detail,
      evidence: rows === null ? 'unavailable' : rows.length > 0 ? 'items' : 'count_only',
      count: rows === null ? null : rows.length,
      items: (rows ?? []).slice(0, LOCAL_REPORT_ITEM_LIMIT),
      truncated: (rows?.length ?? 0) > LOCAL_REPORT_ITEM_LIMIT,
      repairable: repair,
      undoable: rows === null ? false : rows.length <= UNDO_MAX_ROWS,
    });
    if (rows === null) skipped.push(kind);
  };

  push(
    'orphan-media',
    '源已删的条目',
    input.sourceIds === null || input.orphanMedia === null
      ? '条目台账超出巡检上限，本轮不判（宁可说没扫，也不说没有）'
      : '条目的来源 ID 已不在订阅里。删源级联会连删条目/线路/分集，所以这种行意味着级联中途崩过或备份只导入了一半。修复只删条目行，线路与下载记录保持不动。',
    input.orphanMedia?.map((row) => ({
      id: row.id,
      label: shortTitleOf(row.title, row.id),
      note: `来源 ${row.sourceId} 已不存在`,
    })) ?? null,
    true,
  );

  push(
    'dangling-history',
    '指向已删条目的历史（无快照）',
    input.mediaIds === null || input.dangling === null
      ? '条目台账超出巡检上限，本轮不判'
      : '源还在，但条目行已经不在 media 表，且这行没留媒体快照——列表点进去解析不到任何东西。本地播放（`sourceId=local`）与源已删的历史都不在本判据内。',
    input.dangling?.map((row) => ({
      id: row.id,
      label: shortTitleOf(row.title, row.mediaId),
      note: `条目 ${row.mediaId} 不存在`,
    })) ?? null,
    true,
  );

  push(
    'snapshot-history',
    '靠快照自愈的历史',
    input.mediaIds === null || input.selfHealable === null
      ? '条目台账超出巡检上限，本轮不判'
      : '条目行没了但这行留着媒体快照（REV-24）：仍能按快照渲染，打开详情时会重新解析。只报不修——删掉等于销毁用户仅剩的观看凭证。',
    input.selfHealable?.map((row) => ({
      id: row.id,
      label: shortTitleOf(row.title, row.mediaId),
      note: row.posterUrl ? '有快照与海报' : '有快照（无海报）',
    })) ?? null,
    false,
  );

  const suspect = input.downloads?.filter((task) => isSuspectTask(task)) ?? null;
  push(
    'suspect-artifact',
    '疑似不完整的下载产物',
    input.downloads === null
      ? '下载台账超出巡检上限，本轮不判'
      : `B5 字节自检（启动链路自动跑）判疑的完成产物；本地另有 ${input.uncheckedArtifacts} 条完成产物从未做过自检。巡检不重复量盘，动作是「跑一轮自检」，逐条处理在「下载」页。`,
    suspect?.map((task) => ({
      id: task.id,
      label: shortTitleOf(task.title, task.mediaId),
      note: task.integrity?.reason === 'artifact-missing' ? '产物文件已丢失' : `仅记录字节的 ${Math.round((task.integrity?.ratio ?? 0) * 100)}%`,
    })) ?? null,
    false,
  );

  push(
    'stale-merge-edge',
    '空转的手动合并边',
    input.edgeCap
      ? '引用面台账（条目/历史/下载/本地作品）有超出巡检上限的，本轮不判'
      : '这条边记的归一化根在四份台账里已经没有任何标题折叠到它——这条边不改变任何分组，删掉即可。',
    input.staleEdges?.map(([key, relation]) => ({
      id: key,
      label: key.slice(KV_PREFIX_MEDIA_MERGE.length),
      note: `并入 → ${relation.into}`,
    })) ?? null,
    true,
  );

  push(
    'loop-merge-edge',
    '自环/成环的合并边',
    input.edgeCap
      ? '引用面台账有超出巡检上限的，本轮不判'
      : '边表上出现了回环。折叠逻辑会保证不死循环，但环上两端各自归位，结果是「本该并成一组却被分成两组」，属病态数据。',
    input.loopEdges?.map(([key, relation]) => ({
      id: key,
      label: key.slice(KV_PREFIX_MEDIA_MERGE.length),
      note: `指向 → ${relation.into}`,
    })) ?? null,
    true,
  );

  return { findings, skipped };
}

export const dataConsistencyService = {
  /**
   * 只读巡检：六条判据各算一遍，不写库、不改任何标记。
   *
   * 健康中心挂载即跑（同 `LoadFailurePanel`），正常量级下是几毫秒：四张表各一次带上限的读，
   * 台账触顶时对应判据退化为 `unavailable` 而不是 0。
   */
  async inspect(now = Date.now()): Promise<ConsistencyReport> {
    const startedAt = Date.now();
    const [sources, media, history, downloads, local] = await Promise.all([
      loadCapped(() => sourceRepo.count(), () => sourceRepo.list()),
      loadCapped(() => mediaRepo.count(), () => mediaRepo.listAll()),
      loadCapped(() => historyRepo.count(), () => historyRepo.listAllRaw()),
      loadCapped(() => downloadRepo.count(), () => downloadRepo.listAll()),
      scanLocalRoots(),
    ]);
    const merge = await readMergeEdges();

    const overCap = [
      ...(sources.rows === null ? ['sources'] : []),
      ...(media.rows === null ? ['media'] : []),
      ...(history.rows === null ? ['history'] : []),
      ...(downloads.rows === null ? ['downloads'] : []),
      ...(local.roots === null ? ['localWorks'] : []),
      ...(merge.overCap ? ['mergeEdges'] : []),
    ];
    const sourceIds = sources.rows ? new Set(sources.rows.map((row) => row.id)) : null;
    const mediaIds = media.rows ? new Set(media.rows.map((row) => row.id)) : null;
    const orphanMedia = sourceIds && media.rows ? media.rows.filter((row) => !sourceIds.has(row.sourceId)) : null;

    // 只有「源还在」的历史才谈得上断链：源已删是 REV-24 明确要保留的，本地那族的身份在投影表
    const remote =
      sourceIds && history.rows ? history.rows.filter((row) => row.sourceId !== 'local' && sourceIds.has(row.sourceId)) : null;
    const broken = remote && mediaIds ? remote.filter((row) => !mediaIds.has(row.mediaId)) : null;
    const dangling = broken?.filter((row) => !row.mediaSnapshot) ?? null;
    const selfHealable = broken?.filter((row) => Boolean(row.mediaSnapshot)) ?? null;

    const uncheckedArtifacts =
      downloads.rows?.filter((task) => task.status === 'completed' && !task.integrity).length ?? 0;

    // 引用面：条目标题、历史标题、下载标题、本地作品标题，都先洗成根再比
    const edgeCap =
      media.rows === null || history.rows === null || downloads.rows === null || local.roots === null || merge.overCap;
    const referenced = new Set<string>();
    for (const row of media.rows ?? []) referenced.add(normalizeMediaRoot(row.title));
    for (const row of history.rows ?? []) referenced.add(normalizeMediaRoot(row.title));
    for (const task of downloads.rows ?? []) referenced.add(normalizeMediaRoot(task.title));
    for (const root of local.roots ?? []) referenced.add(root);

    const { stale: staleEdges, loop: loopEdges } = classifyEdges(merge.rows, edgeCap ? null : referenced);

    const { findings } = buildFindings({
      sourceIds,
      orphanMedia,
      mediaIds,
      dangling,
      selfHealable,
      downloads: downloads.rows,
      uncheckedArtifacts,
      staleEdges,
      loopEdges,
      edgeCap,
    });

    const report: ConsistencyReport = {
      at: now,
      elapsedMs: Date.now() - startedAt,
      census: {
        sources: sources.total,
        media: media.total,
        history: history.total,
        downloads: downloads.total,
        localWorks: local.total,
        mergeEdges: merge.rows.length,
      },
      overCap,
      findings,
    };
    logger.info('数据一致性巡检', {
      elapsedMs: report.elapsedMs,
      overCap: report.overCap,
      counts: report.findings.map((item) => `${item.kind}:${item.count ?? '-'}`),
    });
    return report;
  },

  /**
   * 执行一条判据的修复：**重新按同一判据取全量**（不拿报告里的旧数当依据），整批一个事务删，
   * 删掉的行原样进撤销批次。快照会超出 `UNDO_MAX_ROWS` 时直接拒绝——宁可不修，不做不可回退的批量删除。
   */
  async repair(kind: ConsistencyRepairKind): Promise<ConsistencyRepairResult> {
    const halted = (message: string): ConsistencyRepairResult => ({ kind, removed: 0, undoId: null, message });
    const refusal = (rows: number): string =>
      `待修复 ${rows} 行，超出单次快照上限 ${UNDO_MAX_ROWS}，为避免不可撤销的批量删除已中止`;
    if (kind === 'orphan-media') {
      // 报告明细只到 `LOCAL_REPORT_ITEM_LIMIT`，照它删会留下半批 → 重新按同一判据取全量
      const { rows } = await this.collectOrphanMedia();
      if (rows === null) return halted('台账超出巡检上限，本轮中止');
      if (rows.length === 0) return halted('本轮没有可修复对象');
      if (rows.length > UNDO_MAX_ROWS) return halted(refusal(rows.length));
      return this.removeOrphanMedia(rows);
    }
    if (kind === 'dangling-history') {
      const { rows } = await this.collectDanglingHistory();
      if (rows === null) return halted('台账超出巡检上限，本轮中止');
      if (rows.length === 0) return halted('本轮没有可修复对象');
      if (rows.length > UNDO_MAX_ROWS) return halted(refusal(rows.length));
      return this.removeDanglingHistory(rows);
    }
    const edges = await this.collectMergeEdges(kind);
    if (edges === null) return halted('引用面台账超出巡检上限，本轮中止');
    if (edges.length === 0) return halted('本轮没有可修复对象');
    if (edges.length > UNDO_MAX_ROWS) return halted(`待删 ${edges.length} 条边，超出单次快照上限 ${UNDO_MAX_ROWS}，已中止`);
    return this.removeMergeEdges(kind, edges);
  },

  /** 当前可撤销的巡检批次（新的在前），已过保留期的不返回 */
  async listUndoEntries(): Promise<ConsistencyUndoEntry[]> {
    const now = Date.now();
    return (await readUndoEntries()).filter((entry) => now - entry.at < UNDO_RETENTION_MS);
  },

  /**
   * 撤销一批：把快照原样放回，但**主键已经被人重新写过的行不覆盖**——
   * 删完之后用户又播了一遍会重新造出同一行，那时撤销该让位给新事实，
   * 拿删除那一刻的旧位置盖回去等于把用户这几分钟抹掉。
   *
   * 放回后再过一遍巡检，界面上的数字才会跟着归零（面板负责调，这里不代跑）。
   */
  async restoreUndo(id: string): Promise<{ restored: number; skipped: number; message: string }> {
    const entries = await readUndoEntries();
    const entry = entries.find((item) => item.id === id);
    if (!entry) return { restored: 0, skipped: 0, message: '这一批撤销记录已过期或不存在' };
    await writeUndoEntries(entries.filter((item) => item.id !== id));

    let restored = 0;
    let skipped = 0;
    if (entry.media.length > 0) {
      // 走仓储写口（不在本服务里裸写 store）：`progressWriteGuards` 的白名单口径是
      // 「哪个文件能用哪个写方法」，绕过去等于让闸门与保留语义对这一批失效
      const live = new Set((await mediaRepo.getMany(entry.media.map((row) => row.id))).map((row) => row.id));
      const missing = entry.media.filter((row) => !live.has(row.id));
      skipped += entry.media.length - missing.length;
      if (missing.length > 0) {
        await withTx(['media'], 'readwrite', async (tx) => {
          for (const row of missing) await mediaRepo.save(row, tx);
        });
        restored += missing.length;
      }
    }
    if (entry.history.length > 0) {
      // 放回的是删除那一刻读到的本机原值，不套陈旧闸门也不走新者胜（同 HI-01 的撤销口径）
      const existing = await historyRepo.listAllRaw();
      const live = new Set(existing.map((row) => row.id));
      const missing = entry.history.filter((row) => !live.has(row.id));
      skipped += entry.history.length - missing.length;
      if (missing.length > 0) {
        await withTx(['history'], 'readwrite', async (tx) => {
          await historyRepo.saveMany(missing, tx);
        });
        restored += missing.length;
      }
    }
    if (entry.edges.length > 0) {
      // 放回走 mediaMerge 的写回口：它负责 `refresh` 与作品投影重建，巡检不自己碰那张表
      restored += await mediaMergeService.restoreEdges(entry.edges);
    }
    logger.scope('dataConsistency').info('巡检修复已撤销', { id, kind: entry.kind, restored, skipped });
    if (restored > 0) return { restored, skipped, message: `已放回 ${restored} 条记录` };
    return {
      restored,
      skipped,
      message: skipped > 0 ? '这些行已被重新写出，撤销不覆盖新数据' : '这一批没有可放回的内容',
    };
  },

  /** 跑一轮 B5 字节自检（惰性 import：巡检面板不该把下载引擎整层拉进首屏） */
  async runArtifactSelfCheck(): Promise<{ scanned: number; detected: number; cleared: number; skipped: number; errored: number }> {
    const { downloadService } = await import('@/services/downloadService');
    return downloadService.checkArtifactBytes();
  },

  /** 全量取「源已删的条目行」：修复用，判据与 `inspect` 完全同一条 */
  async collectOrphanMedia(): Promise<{ rows: MediaItem[] | null }> {
    const [sources, media] = await Promise.all([
      loadCapped(() => sourceRepo.count(), () => sourceRepo.list()),
      loadCapped(() => mediaRepo.count(), () => mediaRepo.listAll()),
    ]);
    if (!sources.rows || !media.rows) return { rows: null };
    const ids = new Set(sources.rows.map((row) => row.id));
    return { rows: media.rows.filter((row) => !ids.has(row.sourceId)) };
  },

  /** 全量取「断链且无快照」的历史行 */
  async collectDanglingHistory(): Promise<{ rows: HistoryRecord[] | null }> {
    const [sources, media, history] = await Promise.all([
      loadCapped(() => sourceRepo.count(), () => sourceRepo.list()),
      loadCapped(() => mediaRepo.count(), () => mediaRepo.listAll()),
      loadCapped(() => historyRepo.count(), () => historyRepo.listAllRaw()),
    ]);
    if (!sources.rows || !media.rows || !history.rows) return { rows: null };
    const sourceIds = new Set(sources.rows.map((row) => row.id));
    const mediaIds = new Set(media.rows.map((row) => row.id));
    return {
      rows: history.rows.filter(
        (row) => row.sourceId !== 'local' && sourceIds.has(row.sourceId) && !mediaIds.has(row.mediaId) && !row.mediaSnapshot,
      ),
    };
  },

  async removeOrphanMedia(rows: MediaItem[]): Promise<ConsistencyRepairResult> {
    const at = Date.now();
    const id = `orphan-media-${at}`;
    // 事务内串行删：与 `metadataCacheQuota` 同一纪律，并发请求会让 idb 提前判定事务结束
    await withTx(['media'], 'readwrite', async (tx) => {
      const store = tx.objectStore(STORE_NAMES.media);
      for (const row of rows) await store.delete(row.id);
    });
    await appendUndoEntry({ id, at, kind: 'orphan-media', media: rows, history: [], edges: [] });
    logger.scope('dataConsistency').warn('清理源已删条目', { removed: rows.length, undoId: id });
    return { kind: 'orphan-media', removed: rows.length, undoId: id, message: `已删除 ${rows.length} 条无主条目（可撤销）` };
  },

  async removeDanglingHistory(rows: HistoryRecord[]): Promise<ConsistencyRepairResult> {
    const at = Date.now();
    const id = `dangling-history-${at}`;
    await withTx(['history'], 'readwrite', async (tx) => {
      await historyRepo.removeMany(rows.map((row) => row.id), tx);
    });
    await appendUndoEntry({ id, at, kind: 'dangling-history', media: [], history: rows, edges: [] });
    logger.scope('dataConsistency').warn('清理断链历史', { removed: rows.length, undoId: id });
    return { kind: 'dangling-history', removed: rows.length, undoId: id, message: `已删除 ${rows.length} 条无法解析的历史（可撤销）` };
  },

  /** 全量取某一族的合并边：`null` 表示引用面台账触顶、本轮判不了 */
  async collectMergeEdges(kind: 'stale-merge-edge' | 'loop-merge-edge'): Promise<Array<[string, MediaMergeRelation]> | null> {
    const [media, history, downloads, local] = await Promise.all([
      loadCapped(() => mediaRepo.count(), () => mediaRepo.listAll()),
      loadCapped(() => historyRepo.count(), () => historyRepo.listAllRaw()),
      loadCapped(() => downloadRepo.count(), () => downloadRepo.listAll()),
      scanLocalRoots(),
    ]);
    const referenced =
      media.rows && history.rows && downloads.rows && local.roots !== null
        ? new Set<string>([
            ...media.rows.map((row) => normalizeMediaRoot(row.title)),
            ...history.rows.map((row) => normalizeMediaRoot(row.title)),
            ...downloads.rows.map((task) => normalizeMediaRoot(task.title)),
            ...local.roots,
          ])
        : null;
    const merge = await readMergeEdges();
    // 边自己触顶也算「判不了」：拿一批扫到一半的边去删，就是照着不完整的账做破坏性裁决
    const groups = classifyEdges(merge.rows, referenced && !merge.overCap ? referenced : null);
    return kind === 'stale-merge-edge' ? groups.stale : groups.loop;
  },

  async removeMergeEdges(kind: ConsistencyRepairKind, edges: Array<[string, MediaMergeRelation]>): Promise<ConsistencyRepairResult> {
    const at = Date.now();
    const id = `merge-edge-${at}`;
    if (edges.length === 0) return { kind, removed: 0, undoId: null, message: '本轮没有可删除的边' };
    // 删边与写撤销记录之间没有事务可套（kv 写要触发的投影重建在 mediaMerge 里），
    // 所以先落快照再删：中途失败最多是「白留一批可放回的行」，不会出现删了找不到
    await appendUndoEntry({ id, at, kind, media: [], history: [], edges });
    const dropped = await mediaMergeService.dropEdges(edges.map(([key]) => key));
    logger.scope('dataConsistency').warn('清理合并边', { removed: dropped, undoId: id });
    return { kind, removed: dropped, undoId: dropped > 0 ? id : null, message: `已删除 ${dropped} 条合并关系（可撤销）` };
  },
};

/* ------------------------------------------------------------------ 撤销记录 */

/** 手改/老版本写坏的 kv 行：逐条验形状后丢弃，不能让它把整次巡检带崩（同 `autoCleanupService`） */
async function readUndoEntries(): Promise<ConsistencyUndoEntry[]> {
  const stored = await kvRepo.get<unknown>(KV_KEY_CONSISTENCY_UNDO);
  if (!Array.isArray(stored)) return [];
  return stored.filter(
    (item): item is ConsistencyUndoEntry =>
      !!item &&
      typeof item === 'object' &&
      typeof (item as ConsistencyUndoEntry).id === 'string' &&
      typeof (item as ConsistencyUndoEntry).at === 'number' &&
      Array.isArray((item as ConsistencyUndoEntry).media) &&
      Array.isArray((item as ConsistencyUndoEntry).history) &&
      Array.isArray((item as ConsistencyUndoEntry).edges),
  );
}

async function writeUndoEntries(entries: ConsistencyUndoEntry[]): Promise<void> {
  await kvRepo.set(KV_KEY_CONSISTENCY_UNDO, entries.slice(0, UNDO_MAX_ENTRIES));
}

async function appendUndoEntry(entry: ConsistencyUndoEntry): Promise<void> {
  const now = Date.now();
  const kept = (await readUndoEntries()).filter((item) => now - item.at < UNDO_RETENTION_MS);
  await writeUndoEntries([entry, ...kept]);
}
