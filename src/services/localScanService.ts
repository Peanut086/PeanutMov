/**
 * 本地增量扫描状态机（IM-02）
 *
 * 一句话职责：**把授权目录里的文件枚举成 `localFiles` 索引，并且随时能停、能续、能查是谁在写**。
 * 授权（IM-01）和播放（IM-03）都不归它管。
 *
 * 四条硬约束，都是这一批的设计要点：
 *
 * 1. **桥调用绝不进事务**。`withTx` 的回调里 await 非 IDB 的 Promise，idb 会在等待期间自动
 *    提交事务（见 `src/db/index.ts` 的 `reportPrematureSettle`）。所以枚举/分类/算游标全在事务外，
 *    事务里只做「读根 → 校验写权限 → 写 localFiles + 推进 scanRuns」三件事，一次提交。
 * 2. **每一批都要过代次闸门**（决策 V1/V2 配套）。校验 `root.activeScanId === run.id` 且
 *    `root.scanGeneration === run.generation`，不匹配整批丢弃。多窗口/多标签页同时扫同一个根时，
 *    这是「旧扫描覆盖新结果」的唯一防线，且必须和写在同一事务里，否则校验本身就会过期。
 * 3. **暂停/取消只在批边界生效**。用户按下去最多等一批（`LOCAL_SCAN_BATCH_SIZE` 条 + 一次桥调用），
 *    换来的是「游标和已写入的文件永远一致」——中途硬切会让游标落后于已落库的内容。
 * 4. **`runs` 用 `shallowRef` 且整对象替换**（同 `localRootService`）。run 里带着
 *    `cursor.pendingDirs` 数组，深层响应式会把元素包成 Proxy，落库时结构化克隆直接 DataCloneError。
 *
 * `interrupted` 只能由冷启动补标：进程被系统杀掉时没人有机会写这个值，判据是
 * 「上一轮进程留下的非终态 run」，不是进程内的某个标志。
 *
 * IM-03 在这台状态机上多加了两件事，各自的边界要说清：
 * - **批内做 stat 差分 + 指纹采样**：同路径旧行的 size/mtime 变了就先在事务外采一次样
 *   （`collectSampleHints`，本轮预算内），再在事务里定夺——指纹和旧值相同就是被 touch 过，
 *   代次不涨；不同才是真换了内容。哈希**调用**在事务外、哈希**落库**在事务内，为的是同时
 *   守住约束 1 和约束 2。没采到样（预算用尽/读不到）时保守涨代次、档位降回 `none`，
 *   旧哈希留作下一轮的对比基线。
 * - **收尾做一次对账**（`reconcileLocalFiles`）：标缺失、标需重新授权、改名/移动配对、
 *   同路径重复行归并（BUG-03 批次 B：只有它会删 `localFiles` 的行，且删之前先把用户数据搬走）。
 *   它跑在游标走空之后、`completed` 落账之前，分「读（事务外）/ 写（自己的事务）」
 *   两段，写段重校验代次。四个上限（哈希预算、配对上限、待处理条目上限、批量写大小）
 *   都在这条路上，扫到一半被暂停/取消的轮次根本不进对账。
 *
 * IM-04 批次 B 只往这台机器上加一件事：**逐条证据落账**（`localScanIssues`，DB v18）。
 * 事务外分页时把这一页撞到的问题草拟成 `IssueDraft`，随同一批进 `commitBatch` 的事务写库——
 * 写点在代次闸门之后，被闸门丢掉的那一批不会留下证据。每族各受 `LOCAL_SCAN_ISSUE_CAP` 约束，
 * 触顶只停写入：报告里的「N 条」始终取台账的 `skippedByExt` / `failedDirs`，证据只是样本，
 * 两者对不上时由报告层的 `truncated` 说「没列全」，而不是把真实量级改小。
 */
import { shallowRef } from 'vue';

import { withTx } from '@/db/index';
import type { CinemaTx } from '@/db/schema';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { localFileVersionKeyOf, markAvailability } from '@/services/playbackProgressService';
import { LOCAL_SCAN_ACTIVE_STATES, scanRunRepo } from '@/db/repositories/scanRunRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { getLocalFsProvider, type LocalFsProvider, type LocalRootTarget } from '@/native/localFs';
import { appEvents } from '@/services/events';
import { purgeRoot as purgeIgnoredRoot } from '@/services/localScanIgnoreService';
import { hashLocalSample, revisionOf } from '@/services/localFingerprint';
import {
  LOCAL_SCAN_BATCH_SIZE,
  LOCAL_SCAN_HASH_BUDGET_PER_RUN,
  LOCAL_SCAN_IMAGE_EXTENSIONS,
  LOCAL_SCAN_ISSUE_CAP,
  LOCAL_SCAN_MAX_DEPTH,
  LOCAL_SCAN_MAX_ENTRIES,
  LOCAL_SCAN_MERGE_CAP,
  LOCAL_SCAN_NFO_EXTENSIONS,
  LOCAL_SCAN_RECONCILE_BATCH,
  LOCAL_SCAN_RECONCILE_PENDING_CAP,
  LOCAL_SCAN_REMATCH_LIMIT,
  LOCAL_SCAN_SUBTITLE_EXTENSIONS,
  LOCAL_SCAN_VIDEO_EXTENSIONS,
} from '@/shared/constants';
import { AppError, toAppError } from '@/shared/errors';
import { newId, stableId } from '@/shared/id';
import { logger } from '@/shared/logger';
import type {
  LocalEntryKind,
  LocalFileAvailability,
  LocalFileEntry,
  LocalListResult,
  LocalScanCursor,
  LocalScanCursorDir,
  LocalScanIssue,
  LocalScanIssueKind,
  LocalScanRun,
  LocalScanState,
  LocalScanStats,
} from '@/types';

const VIDEO_EXTS = new Set(LOCAL_SCAN_VIDEO_EXTENSIONS);
const SUBTITLE_EXTS = new Set(LOCAL_SCAN_SUBTITLE_EXTENSIONS);
const NFO_EXTS = new Set(LOCAL_SCAN_NFO_EXTENSIONS);
const IMAGE_EXTS = new Set(LOCAL_SCAN_IMAGE_EXTENSIONS);

/** 不再推进游标的状态。`paused` 刻意不算终态——它的游标还要接着用 */
const TERMINAL_STATES: readonly LocalScanState[] = ['completed', 'failed', 'canceled', 'interrupted'];

export function isTerminalScan(state: LocalScanState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** 还能接着扫的状态（`resume` 的判定口径，也是界面「继续」按钮的显隐依据） */
export function isResumableScan(run: LocalScanRun): boolean {
  if (run.state === 'paused') return true;
  return (run.state === 'interrupted' || run.state === 'failed') && run.cursor.pendingDirs.length > 0;
}

export function emptyScanStats(): LocalScanStats {
  return {
    seen: 0,
    written: 0,
    skippedByExt: 0,
    dirs: 0,
    failedDirs: 0,
    skippedByDepth: 0,
    // IM-03 的四类账从 0 起算，但它们**进台账要等到真算出来**：`missing` / `rematched`
    // 由收尾对账写，没跑对账的轮次留缺省，界面才能区分「核算过、确实一条没缺」和「没核算」。
    added: 0,
    changed: 0,
  };
}

/* ---------- 纯函数：路径、扩展名、分类 ---------- */

/**
 * 小写扩展名（不含点）；无扩展名返回空串。只看最后一个点，`a.tar.gz` 归 `gz`。
 *
 * 这里保留一次 `trim` 是有意的：MX-02 之后入库的名字不再被削（路径要跟真名一致），
 * 但分类判据不能因为「`异形.mp4 ` 末尾有个空格」就把一个能播的文件认成不认识的扩展名。
 */
export function extOfName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).trim().toLowerCase();
}

/** 扩展名 → 条目类别；白名单外返回 null（决策 V3：不认识就不入库） */
export function kindOfExt(ext: string): LocalEntryKind | null {
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (SUBTITLE_EXTS.has(ext)) return 'subtitle';
  if (NFO_EXTS.has(ext)) return 'nfo';
  if (IMAGE_EXTS.has(ext)) return 'image';
  return null;
}

/** 相对路径拼接：统一 `/` 分隔、无前导斜杠、根目录为空串 */
export function joinRelPath(base: string, name: string): string {
  const clean = name.replace(/^\/+/, '');
  return base ? `${base}/${clean}` : clean;
}

/** 目录深度：根目录 0，`a/b` 为 2（决策 V6 的深度闸门按这个数判） */
export function depthOfPath(path: string): number {
  if (!path) return 0;
  return path.split('/').filter(Boolean).length;
}

/**
 * 桥错误 → 三个码之一。认不出的一律按缺权限处理，不谎报"目录不存在"（口径同 IM-01 的 probe）。
 *
 * 路径过长单独一档（BUG-05）：判据与 `native/fs.ts` 的 `isNameTooLong` 同源。它和授权无关——
 * 归成 `E_PERMISSION_REQUIRED` 会把用户支去重选目录、重新授权，回来还是同一个失败，
 * 而且这一档的目录还会被报告页念成「授权问题」。
 */
function classifyScanError(e: unknown): { code: string; message: string } {
  const raw = e as { code?: unknown; message?: unknown };
  const code = String(raw?.code ?? '');
  const message = String(raw?.message ?? raw?.code ?? e ?? '枚举本地目录失败');
  if (message.includes('E_ROOT_UNAVAILABLE')) return { code: 'E_ROOT_UNAVAILABLE', message };
  if (code === 'OS-PLUG-FILE-0013' || /name too long|ENAMETOOLONG/i.test(message)) {
    return { code: 'E_NAME_TOO_LONG', message: '本地路径过长，这一层读不动，请把目录分层变浅或缩短名称' };
  }
  return { code: 'E_PERMISSION_REQUIRED', message };
}

/**
 * 扫描撞到权限类失败时，请根状态机自己核验一次（MX-02）。
 *
 * 分工要说清：扫描只有权说「这条路读不动」，而「点一下就换得回」与「得重选目录」这两档
 * 只有探针拿得到（Web 的 `queryPermission` 决策 / 原生的持久授权台账）。把判定抄进扫描链
 * 就会有两套口径，迟早漂移。每轮至多核验一次，出错也只记日志——核验失败不该让扫描背锅。
 */
async function refreshRootOnce(rootId: string): Promise<void> {
  try {
    // 动态 import 与 `localRootService.remove()` 反向调 `purgeRoot` 同因：两者互相引用，
    // 静态 import 会构成环（分层守卫与打包 chunk 都靠这条规矩）。
    const { localRootService } = await import('@/services/localRootService');
    await localRootService.refresh(rootId);
  } catch (e) {
    logger.warn('扫描期间核验目录根失败', {
      rootId,
      error: String((e as Error)?.message ?? e),
    });
  }
}

/** 一批的记账增量（在事务外算好，事务里只做加法，避免把分类逻辑卷进事务） */
interface StatsDelta {
  seen: number;
  written: number;
  skippedByExt: number;
  dirs: number;
  failedDirs: number;
  skippedByDepth: number;
  /** IM-03 / 决策 W3：本轮首次入库的条目数（对账要靠它找「新增集合」） */
  added: number;
  /** IM-03 / 决策 W5：同路径但 stat 变了，代次 +1 的条目数 */
  changed: number;
  /** IM-03 / 决策 W2：该算指纹却没算成（预算用尽 / 读不到 / 没有 Web Crypto）的条目数 */
  hashSkipped: number;
  /** IM-04 批次 B：这一批实际落账的证据行数（已按 `LOCAL_SCAN_ISSUE_CAP` 裁过） */
  issueExtKept: number;
  issueDirKept: number;
}

function emptyDelta(): StatsDelta {
  return {
    seen: 0,
    written: 0,
    skippedByExt: 0,
    dirs: 0,
    failedDirs: 0,
    skippedByDepth: 0,
    added: 0,
    changed: 0,
    hashSkipped: 0,
    issueExtKept: 0,
    issueDirKept: 0,
  };
}

function addStats(base: LocalScanStats, d: StatsDelta): LocalScanStats {
  return {
    seen: base.seen + d.seen,
    written: base.written + d.written,
    skippedByExt: base.skippedByExt + d.skippedByExt,
    dirs: base.dirs + d.dirs,
    failedDirs: base.failedDirs + d.failedDirs,
    skippedByDepth: base.skippedByDepth + d.skippedByDepth,
    // 老台账（v10 那批）没这两格，读到缺省按 0 起算，别把 undefined 加进去
    added: (base.added ?? 0) + d.added,
    changed: (base.changed ?? 0) + d.changed,
    hashSkipped: (base.hashSkipped ?? 0) + d.hashSkipped,
    issueExtKept: (base.issueExtKept ?? 0) + d.issueExtKept,
    issueDirKept: (base.issueDirKept ?? 0) + d.issueDirKept,
  };
}

/** 事务外先把一页条目整形好；fileId 要等事务里查过旧记录才能定，所以这里不带 id */
interface PreparedEntry {
  relativePath: string;
  name: string;
  ext: string;
  kind: LocalEntryKind;
  documentId: string | null;
  mimeType: string | null;
  size: number | null;
  mtimeMs: number | null;
}

interface PagePlan {
  prepared: PreparedEntry[];
  /** 该目录读完后要压栈的子目录（已按深度闸门口径过滤，顺序为出栈序） */
  childDirs: LocalScanCursorDir[];
  delta: StatsDelta;
  /** IM-04 批次 B：这一页撞到的问题（事务外只草拟，落账在 `commitBatch` 的闸门之后） */
  issues: IssueDraft[];
}

/**
 * 一条待落账的证据（IM-04 批次 B）。
 *
 * 不带 `id` / `at` / `runId`：主键要拼上根与时间戳，而「这一批到底算不算本轮的」得等事务里
 * 过完代次闸门才知道——闸门丢掉的那一批不能留下证据，否则上一轮的失败会记在新轮次头上。
 */
interface IssueDraft {
  kind: LocalScanIssueKind;
  relativePath: string;
  code: string | null;
  detail: string;
}

/** 把一页枚举结果分成「入库的文件」和「待下的子目录」，并完成深度闸门判定 */
function planPage(dir: LocalScanCursorDir, page: LocalListResult, collectIssues: boolean): PagePlan {
  const prepared: PreparedEntry[] = [];
  const childDirs: LocalScanCursorDir[] = [];
  const issues: IssueDraft[] = [];
  const delta = emptyDelta();
  for (const entry of page.entries) {
    // MX-02 决策 U6：名字照 provider 给的原样用来拼路径，`trim` 只用来判空。
    // 削掉首尾空格的话 `relativePath` 就跟目录里的真名对不上——Web 端的 `documentId` 是按原名
    // 拼的，读取面按 trim 后的名字找，于是「扫得到、读不到」，最后还被归成一档「要重新授权」。
    const name = entry.name ?? '';
    if (!name.trim() || name === '.' || name === '..') continue;
    if (entry.isDirectory) {
      const path = joinRelPath(dir.path, name);
      if (depthOfPath(path) > LOCAL_SCAN_MAX_DEPTH) {
        // 超深目录不进去：记一笔，界面能说清"没扫全"而不是"扫完了"
        delta.skippedByDepth += 1;
        continue;
      }
      childDirs.push({ documentId: entry.documentId ?? null, path });
      continue;
    }
    delta.seen += 1;
    const ext = extOfName(name);
    const kind = kindOfExt(ext);
    if (!kind) {
      delta.skippedByExt += 1;
      // 证据只有文件级才攒得出来：`skippedByExt` 是全量计数，这条是「具体是哪个文件」
      if (collectIssues) {
        issues.push({
          kind: 'ext_skipped',
          relativePath: joinRelPath(dir.path, name),
          code: null,
          detail: ext,
        });
      }
      continue;
    }
    prepared.push({
      relativePath: joinRelPath(dir.path, name),
      name,
      ext,
      kind,
      documentId: entry.documentId ?? null,
      mimeType: entry.mimeType ?? null,
      size: entry.size ?? null,
      mtimeMs: entry.mtimeMs ?? null,
    });
    delta.written += 1;
  }
  return { prepared, childDirs, delta, issues };
}

/**
 * 草稿 → 落库行。主键里**不带 `runId`**（决策见 `migrations.ts` 的 v17 登记）：
 * 同一路径在同一根里再撞一次就是覆盖写，`runId` / `at` 跟着最新一轮走，
 * 续扫换轮因此不会把上一段攒下的证据变成没人查的孤儿行。
 */
function issueRow(rootId: string, runId: string, draft: IssueDraft, at: number): LocalScanIssue {
  return {
    id: stableId('lsi', rootId, draft.kind, draft.relativePath),
    rootId,
    runId,
    kind: draft.kind,
    relativePath: draft.relativePath,
    code: draft.code,
    detail: draft.detail,
    at,
  };
}

/**
 * 一页取完后游标怎么移（决策 V1 的落点）。
 *
 * `nextOffset` 非 null = 这个目录还没读完，原地停在同一目录续取；
 * 读完才弹栈，并把子目录**倒序**压栈，让深度优先按字典序消费第一个子目录。
 */
function cursorAfterPage(cursor: LocalScanCursor, finished: boolean, childDirs: LocalScanCursorDir[], nextOffset: number | null): LocalScanCursor {
  if (!finished) return { pendingDirs: cursor.pendingDirs, offset: nextOffset };
  const rest = cursor.pendingDirs.slice(0, -1);
  return { pendingDirs: [...rest, ...childDirs.slice().reverse()], offset: null };
}

/** 同路径候选里挑一条续用 id：优先 documentId 相同，其次最早入库的那条 */
function pickCandidate(candidates: LocalFileEntry[], prepared: PreparedEntry): LocalFileEntry | null {
  if (candidates.length === 0) return null;
  if (prepared.documentId) {
    const hit = candidates.find((c) => c.documentId === prepared.documentId);
    if (hit) return hit;
  }
  return candidates.slice().sort((a, b) => a.firstSeenAt - b.firstSeenAt)[0] ?? null;
}

/* ---------- 进程内状态 ---------- */

interface ScanControl {
  cancel: boolean;
  pause: boolean;
}

/** rootId → 控制位。批边界读取，所以取消最多滞后一批 */
const controls = new Map<string, ScanControl>();
/** rootId → 在途循环。每根同时只允许一个扫描（决策 V1 的互斥面） */
const loops = new Map<string, Promise<void>>();
/** 因回后台被自动暂停的根（决策 V5）：只有这里记着的根，回前台才自动继续 */
const autoPaused = new Set<string>();
/**
 * rootId → 本轮剩余的采样次数（决策 W2 的 `LOCAL_SCAN_HASH_BUDGET_PER_RUN`）。
 *
 * 放在进程内而不是台账里：预算管的是「这一轮桥调用别打爆」，进程被杀之后重新起跑，
 * 本来就要重新枚举，再背着一半的预算没有意义。续跑（`beginRun` 带 carry）会重置。
 */
const hashBudgets = new Map<string, number>();

/** rootId → 该根最近一次扫描（界面只订这一个引用） */
const runs = shallowRef<Record<string, LocalScanRun | null>>({});

function setRun(run: LocalScanRun | null, rootId?: string): void {
  const key = run?.rootId ?? rootId;
  if (!key) return;
  runs.value = { ...runs.value, [key]: run };
}

function snapshot(rootId: string): LocalScanRun | null {
  return runs.value[rootId] ?? null;
}

function emitChanged(rootId: string | null, runId: string | null, state: LocalScanState | null): void {
  appEvents.emit('localScan:changed', { rootId, runId, state });
}

/* ---------- 事务内的原子写 ---------- */

/**
 * `dupPaths` 是这一批里撞见过「同路径不止一行」的相对路径（BUG-03 批次 B 的输入）。
 *
 * 只带路径、不带判定结果：热路径事务不扩容也不做跨表读，「谁该留、谁该删」由收尾那个独立
 * 事务按当时的行重算——批写与对账之间可能又跑过几批，此刻的候选集才是真的。
 */
type CommitOutcome =
  | { ok: true; run: LocalScanRun | null; dupPaths: string[] }
  | { ok: false; reason: 'fenced' };

/**
 * 把「这一轮扫到的一条」并进已有行。
 *
 * `hint` 是决策 W2 触发①的采样结果：`string` = 当前内容的新指纹，`null` = 想算但没算成
 * （预算用尽 / 文件读不到 / 没有 Web Crypto）。没算成时**不许**把代次当成确认过的变化——
 * 保留旧哈希当基线、档位降成 `none`，让下一轮还能凭基线判断这是 touch 还是换内容。
 */
function mergeSeen(
  hit: LocalFileEntry | null,
  p: PreparedEntry,
  now: number,
  rootId: string,
  runId: string,
  hint: string | null,
): { entry: LocalFileEntry; changed: boolean } {
  if (!hit) {
    return {
      changed: false,
      entry: {
        id: newId(),
        rootId,
        relativePath: p.relativePath,
        name: p.name,
        ext: p.ext,
        kind: p.kind,
        documentId: p.documentId,
        mimeType: p.mimeType,
        size: p.size,
        mtimeMs: p.mtimeMs,
        firstSeenAt: now,
        lastSeenAt: now,
        lastScanId: runId,
        contentHash: null,
        hashTier: 'none',
        revision: 1,
        availability: 'available',
      },
    };
  }
  const statChanged = hit.size !== p.size || hit.mtimeMs !== p.mtimeMs;
  // 决策 W5 的三种落点，全由「stat 变没变」×「有没有拿到新指纹」决定：
  // - stat 没变：代次/指纹/档位原样继承（重跑一轮不涨 revision，增量幂等靠这条）；
  // - stat 变且拿到指纹且与旧值相同：只是被 touch 过，代次退回、档位升回 `sample`，
  //   缓存键因此不失效（W5 要防的正是这个）；
  // - stat 变且指纹确实不同（或压根没旧指纹可比）：内容确认换了，代次 +1 并存新指纹；
  // - stat 变但没算成指纹：保守地 +1，旧哈希留作基线、档位降 `none`，下一轮还能判。
  const touched = statChanged && hint !== null && hint === hit.contentHash;
  return {
    changed: statChanged,
    entry: {
      ...hit,
      id: hit.id,
      rootId,
      relativePath: p.relativePath,
      name: p.name,
      ext: p.ext,
      kind: p.kind,
      documentId: p.documentId,
      mimeType: p.mimeType,
      size: p.size,
      mtimeMs: p.mtimeMs,
      lastSeenAt: now,
      lastScanId: runId,
      revision: statChanged && !touched ? revisionOf(hit) + 1 : revisionOf(hit),
      contentHash: hint ?? hit.contentHash ?? null,
      hashTier: touched ? 'sample' : statChanged ? (hint ? 'sample' : 'none') : (hit.hashTier ?? 'none'),
      // 重新被枚举到就说明文件在：上一轮标的缺失/需授权一律翻回来
      availability: 'available',
    },
  };
}

/**
 * 批写前的事务外采样（决策 W2 的触发①）。
 *
 * 代次判定必须在写事务里（约束 2），桥调用又绝不能进事务（约束 1），所以拆成三步：
 * 只读事务里比出「哪些条 stat 变了」→ 事务外按本轮预算逐个采样 → 结果以
 * `relativePath → 指纹 | null` 交给 `commitBatch`。`null` 是**想算而没算成**（预算用尽、
 * 文件读不到、没有 Web Crypto），由 `mergeSeen` 保守处理并计入 `hashSkipped`。
 *
 * 返回 `null` 代表这一批没有需要采样的条——增量扫描没改动时的常态，省掉一个 Map。
 */
async function collectSampleHints(
  rootId: string,
  prepared: PreparedEntry[],
  provider: LocalFsProvider,
  target: LocalRootTarget,
  budget: { left: number; skipped: number },
): Promise<Map<string, string | null> | null> {
  if (prepared.length === 0) return null;
  const stale = await withTx(['localFiles'], 'readonly', async (tx) => {
    const hits: PreparedEntry[] = [];
    for (const p of prepared) {
      const candidates = await localFileRepo.findByPath(rootId, p.relativePath, tx);
      const hit = pickCandidate(candidates, p);
      if (!hit) continue;
      if (hit.size === p.size && hit.mtimeMs === p.mtimeMs) continue;
      hits.push(p);
    }
    return hits;
  });
  if (!stale || stale.length === 0) return null;
  const hints = new Map<string, string | null>();
  for (const p of stale) {
    if (budget.left <= 0) {
      budget.skipped += 1;
      hints.set(p.relativePath, null);
      continue;
    }
    budget.left -= 1;
    try {
      const sample = await provider.readSample(target, {
        documentId: p.documentId,
        relativePath: p.relativePath,
        size: p.size,
      });
      const hash = await hashLocalSample(sample);
      if (hash === null) budget.skipped += 1;
      hints.set(p.relativePath, hash);
    } catch (e) {
      budget.skipped += 1;
      hints.set(p.relativePath, null);
      logger.debug('本地文件采样指纹计算失败', {
        path: p.relativePath,
        error: String((e as Error)?.message ?? e),
      });
    }
  }
  return hints;
}

/**
 * 一次批写：校验代次 → 落文件 → 落证据 → 推进游标，全在一个事务里。
 *
 * 返回 `fenced` 的三种情形都说明"这一轮已经不配写了"：根被别的扫描接管、
 * 台账被清（根移除）、或台账已不是进行中状态（另一窗口补标了 interrupted）。
 * 调用方据此静默收工，不覆盖别人的结论。
 *
 * `issues` 排在闸门之后写：证据必须与它所属的那一批同生共死，否则被丢掉的旧轮次草稿会
 * 污染新一轮的报告（IM-04 批次 B）。每族各留到 `LOCAL_SCAN_ISSUE_CAP` 为止，超出只停写入，
 * 台账计数照旧，报告层的 `truncated` 负责说「没列全」。
 */
async function commitBatch(
  rootId: string,
  runId: string,
  generation: number,
  prepared: PreparedEntry[],
  nextCursor: LocalScanCursor,
  delta: StatsDelta,
  currentDir: string | null,
  permissionDir: string | null = null,
  hints: Map<string, string | null> | null = null,
  issues: IssueDraft[] | null = null,
): Promise<CommitOutcome> {
  return withTx(['localRoots', 'localFiles', 'scanRuns', 'localScanIssues'], 'readwrite', async (tx) => {
    const root = await localRootRepo.get(rootId, tx);
    if (!root || (root.activeScanId ?? null) !== runId || (root.scanGeneration ?? 0) !== generation) {
      return { ok: false, reason: 'fenced' };
    }
    const run = await scanRunRepo.get(runId, tx);
    if (!run) return { ok: false, reason: 'fenced' };
    if (!LOCAL_SCAN_ACTIVE_STATES.includes(run.state)) return { ok: false, reason: 'fenced' };
    const now = Date.now();
    const entries: LocalFileEntry[] = [];
    /** BUG-03 批次 B：同路径撞出多行的那些路径（重复本身是**在场证据**，与轮次干净与否无关） */
    const dupPaths: string[] = [];
    let added = 0;
    let changed = 0;
    for (const p of prepared) {
      const candidates = await localFileRepo.findByPath(rootId, p.relativePath, tx);
      if (candidates.length > 1) dupPaths.push(p.relativePath);
      const hit = pickCandidate(candidates, p);
      const merged = mergeSeen(hit, p, now, rootId, runId, hints?.get(p.relativePath) ?? null);
      if (!hit) added += 1;
      else if (merged.changed) changed += 1;
      entries.push(merged.entry);
    }
    await localFileRepo.putBatch(entries, tx);
    // IM-04 批次 B：证据随同一批落账——闸门已过、写点在同一个事务里，被丢掉的批不会留下证据。
    // 预算按族各算一份：扩展名那一族能被十万个 `.txt` 吃满，不能吃光「目录读失败」的样本。
    const extLeft = Math.max(0, LOCAL_SCAN_ISSUE_CAP - (run.stats.issueExtKept ?? 0));
    const dirLeft = Math.max(0, LOCAL_SCAN_ISSUE_CAP - (run.stats.issueDirKept ?? 0));
    let extKept = 0;
    let dirKept = 0;
    const rows: LocalScanIssue[] = [];
    for (const draft of issues ?? []) {
      const byExt = draft.kind === 'ext_skipped';
      if (byExt ? extKept >= extLeft : dirKept >= dirLeft) continue;
      if (byExt) extKept += 1;
      else dirKept += 1;
      rows.push(issueRow(rootId, runId, draft, now));
    }
    await localScanIssueRepo.putBatch(rows, tx);
    const permissionDirs =
      permissionDir && !(run.permissionDirs ?? []).includes(permissionDir)
        ? [...(run.permissionDirs ?? []), permissionDir]
        : run.permissionDirs;
    const next: LocalScanRun = {
      ...run,
      cursor: nextCursor,
      stats: addStats(run.stats, { ...delta, added, changed, issueExtKept: extKept, issueDirKept: dirKept }),
      permissionDirs,
      currentDir,
      updatedAt: now,
    };
    await scanRunRepo.save(next, tx);
    return { ok: true, run: next, dupPaths };
  });
}

/**
 * 写一个状态。终态顺带放开根的写权限（`activeScanId` 清空），`completed` 才记 `lastScanAt`。
 *
 * 根上那一格只在「确实是我们这一轮」时改——否则会把后来接管的那轮的 activeScanId 抹掉。
 */
async function settleRun(
  rootId: string,
  runId: string,
  state: LocalScanState,
  errorCode: string | null = null,
  errorMessage: string | null = null,
): Promise<LocalScanRun | null> {
  const finished = isTerminalScan(state);
  const next = await withTx(['localRoots', 'scanRuns'], 'readwrite', async (tx) => {
    const run = await scanRunRepo.get(runId, tx);
    if (!run) return null;
    const now = Date.now();
    const updated: LocalScanRun = {
      ...run,
      state,
      stats: run.stats,
      currentDir: state === 'running' ? run.currentDir : null,
      updatedAt: now,
      finishedAt: finished ? now : null,
      errorCode: finished ? errorCode : null,
      errorMessage: finished ? errorMessage : null,
    };
    await scanRunRepo.save(updated, tx);
    const root = await localRootRepo.get(rootId, tx);
    if (root && (root.activeScanId ?? null) === runId && finished) {
      await localRootRepo.save(
        {
          ...root,
          activeScanId: null,
          // 只有完整走完才叫"上次扫描"；取消/失败/中断留原值，界面显示上一次成功的时间更诚实
          lastScanAt: state === 'completed' ? now : root.lastScanAt,
          updatedAt: now,
        },
        tx,
      );
    }
    return updated;
  });
  setRun(next, rootId);
  if (next) emitChanged(rootId, runId, state);
  return next;
}

/* ---------- 收尾对账（IM-03 / 决策 W2、W3、W4、W6） ---------- */

/**
 * 一次对账的账目。四个计数写回 `run.stats`，`skippedReason` 只进日志。
 *
 * 计数一律是「本轮实际处理掉的条数」，不是「一共有多少条」：缺失标记被上限截断时，
 * 报出来的数仍然成立（就是标了这么多），界面因此不必说"最多 N 条"这种没人信的话。
 */
export interface LocalReconcileReport {
  added: number;
  changed: number;
  missing: number;
  rematched: number;
  permissionMarked: number;
  hashSkipped: number;
  /** 配对工作量触顶后剩下的候选对数（决策 W6 的「未配对」） */
  unmatched: number;
  /**
   * 本轮删掉的同路径重复行数与其中搬到保留行上的用户数据项数（BUG-03 批次 B）。
   *
   * 归并跑在自己的事务里，被代次闸门挡下时两个数都是 0（不是「没做」而是「这一轮不配做」），
   * 与上面那几个数一样：报出来的一律是本轮实际处理掉的条数。
   */
  duplicatesMerged: number;
  duplicateDataMoved: number;
  /** 没做缺失标记 / 配对的原因（轮次不干净、被接管、无授权证据等） */
  skippedReason: string | null;
}

/** 相对路径是否落在某个目录里（`dir` 为空串代表根，一律算落在里面） */
function underDir(path: string, dir: string): boolean {
  if (!dir) return true;
  return path === dir || path.startsWith(`${dir}/`);
}

/** 本轮新入库的判定：`mergeSeen` 新建行时 `firstSeenAt === lastSeenAt === now` 且本轮扫到过 */
function isAddedThisRun(row: LocalFileEntry, runId: string, startedAt: number): boolean {
  return row.lastScanId === runId && row.firstSeenAt >= startedAt;
}

/**
 * 事务外收集对账输入：一次 `by-root` 游标遍历，不 `getAll`。
 *
 * 一个片库根可以有 20 万条（决策 V6 的上限），`getAll` 会把整张表变成一次内存峰值；
 * 这里只留两份有上限的候选集，遍历本身仍是单事务内的只读游标（`scanEntries` 保证）。
 *
 * 指纹不在这里补（决策 W2 的触发①已经挪到批写前）：只有 `added`/`vanished` 两个集合，
 * 供段 2 的改名配对和段 2c 的缺失判定使用。
 */
async function collectReconcileInput(
  rootId: string,
  runId: string,
  startedAt: number,
): Promise<{ vanished: LocalFileEntry[]; added: LocalFileEntry[]; truncated: boolean }> {
  const vanished: LocalFileEntry[] = [];
  const added: LocalFileEntry[] = [];
  let truncated = false;
  const out = await localFileRepo.scanEntries(rootId, (rows) => {
    for (const row of rows) {
      if (row.lastScanId === runId) {
        if (isAddedThisRun(row, runId, startedAt)) added.push(row);
        continue;
      }
      if (vanished.length < LOCAL_SCAN_RECONCILE_PENDING_CAP) vanished.push(row);
      else truncated = true;
    }
  });
  return { vanished, added, truncated: truncated || out.stoppedEarly };
}

/* ---------- 同路径重复行归并（BUG-03 批次 B） ---------- */

/** 一组重复行：留下 `keepId`，其余 `dropIds` 连同挂在它们身上的用户数据并过来 */
interface DuplicateGroup {
  relativePath: string;
  keepId: string;
  dropIds: string[];
}

/**
 * 保留哪一条不看「谁的 stat 最新」，而看「这一轮扫到的是谁」：`lastScanId === runId` 的那条
 * 刚被 `mergeSeen` 续写过，路径、尺寸、代次都是实况，删它等于把本轮成果丢掉。本轮都没扫到时
 * （归并清单读完后又被别的写动过）退回「最早入库」，与 `pickCandidate` 的兜底同一口径。
 */
function pickKeepRow(rows: LocalFileEntry[], runId: string): LocalFileEntry {
  const seen = rows.filter((row) => row.lastScanId === runId);
  const pool = seen.length > 0 ? seen : rows;
  return pool.slice().sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.id.localeCompare(b.id))[0]!;
}

/**
 * 把「批写时撞见过重复」的路径读成归并清单（一个只读事务，逐路径点查，量有界）。
 *
 * 判定不在 `commitBatch` 里做：那一趟只看得见当批的候选集，而对账只跑一次，中间可能又写过
 * 同一路径。触顶 `LOCAL_SCAN_MERGE_CAP` 之后剩下的重复留给下一轮，所以台账那格永远是
 * 「本轮真删掉的行数」，不是「一共有多少重复」。
 */
async function collectDuplicateGroups(
  rootId: string,
  runId: string,
  dupPaths: string[],
): Promise<DuplicateGroup[]> {
  const unique = [...new Set(dupPaths)].slice(0, LOCAL_SCAN_MERGE_CAP);
  if (unique.length === 0) return [];
  return withTx(['localFiles'], 'readonly', async (tx) => {
    const groups: DuplicateGroup[] = [];
    for (const relativePath of unique) {
      const rows = await localFileRepo.findByPath(rootId, relativePath, tx);
      if (rows.length < 2) continue;
      const keep = pickKeepRow(rows, runId);
      groups.push({
        relativePath,
        keepId: keep.id,
        dropIds: rows.filter((row) => row.id !== keep.id).map((row) => row.id),
      });
    }
    return groups;
  });
}

/**
 * 搬一条逐版本进度：keep 那侧没有就整行改键搬过去，两边都有则新者胜（判定只看 `updatedAt`，
 * 口径同 HI-03 的合并导入）。返回是否真搬了——把陈旧的一方删掉不算搬，报进同一个数里是虚报。
 */
async function moveProgress(dropId: string, keepId: string, tx: CinemaTx): Promise<boolean> {
  const drop = await playbackProgressRepo.get(localFileVersionKeyOf(dropId), tx);
  if (!drop) return false;
  const keepKey = localFileVersionKeyOf(keepId);
  const keepRow = await playbackProgressRepo.get(keepKey, tx);
  const moved = keepRow == null || drop.updatedAt > keepRow.updatedAt;
  if (moved) await playbackProgressRepo.saveMany([{ ...drop, id: keepKey, fileId: keepId }], tx);
  await playbackProgressRepo.removeMany([drop.id], tx);
  return moved;
}

/**
 * 搬一条解析确认（主键就是 `fileId`）：keep 那侧已有就丢重复行的，没有才改键搬过去。
 *
 * 两边都有时留 keep——那是界面此刻正在生效、用户看得见的那一份。不按代次判过期后就地删掉：
 * 确认是否生效由读取侧的 `isOverrideLive` 每次现算，归并只负责让用户的原话跟着活下来的那一行，
 * 替他决定「这句话已经作废」不在本批的权限里。
 */
async function moveParseOverride(
  drop: LocalFileEntry,
  keep: LocalFileEntry,
  tx: CinemaTx,
): Promise<boolean> {
  const dropRow = await localParseOverrideRepo.get(drop.id, tx);
  if (!dropRow) return false;
  const keepHas = await localParseOverrideRepo.get(keep.id, tx);
  await localParseOverrideRepo.remove(drop.id, tx);
  if (keepHas) return false;
  await localParseOverrideRepo.save({ ...dropRow, fileId: keep.id }, tx);
  return true;
}

/** 搬一条封面指定：同「keep 优先」口径。用 `restoreMany` 而不是 `replaceForDir`，
 *  归并只换主键，不该连带撤掉同目录里另一条用户说过的话 */
async function movePosterOverride(dropId: string, keepId: string, tx: CinemaTx): Promise<boolean> {
  const dropRow = await localPosterOverrideRepo.get(dropId, tx);
  if (!dropRow) return false;
  const keepHas = await localPosterOverrideRepo.get(keepId, tx);
  await localPosterOverrideRepo.remove(dropId, tx);
  if (keepHas) return false;
  await localPosterOverrideRepo.restoreMany([{ ...dropRow, fileId: keepId }], tx);
  return true;
}

/**
 * 一个事务把重复行归并掉，顺带把挂在旧 id 上的用户数据改到新行。
 *
 * 三件事必须同事务：分开跑会在中途失败时留下「文件行已删、进度还挂在一个不存在的 id 上」——
 * 那种账比重复行更难查，因为界面再也指不出它是谁。
 *
 * `localScanIssues` 刻意不动：证据的主键是 `(rootId, kind, relativePath)`，钉的是**路径**而不是
 * 文件 id，重复行归并后那些证据依然指得对（进度与两张覆盖表钉的才是 id，所以才要搬）。
 *
 * 返回 `null` = 被代次闸门挡下，这一轮已经不配写，什么都不改。
 */
async function mergeDuplicates(
  rootId: string,
  runId: string,
  generation: number,
  groups: DuplicateGroup[],
): Promise<{ merged: number; moved: number } | null> {
  if (groups.length === 0) return { merged: 0, moved: 0 };
  return withTx(
    [
      'localRoots',
      'localFiles',
      'scanRuns',
      'playbackProgress',
      'localParseOverrides',
      'localPosterOverrides',
      'relinkItems',
    ],
    'readwrite',
    async (tx) => {
      const root = await localRootRepo.get(rootId, tx);
      if (!root || (root.activeScanId ?? null) !== runId || (root.scanGeneration ?? 0) !== generation) {
        return null;
      }
      const ledger = await scanRunRepo.get(runId, tx);
      if (!ledger || !LOCAL_SCAN_ACTIVE_STATES.includes(ledger.state)) return null;

      const dropIds = new Set(groups.flatMap((group) => group.dropIds));
      const relinkRows = await relinkItemRepo.listByRoot(rootId, tx);
      const deadRelinks = relinkRows
        .filter((row) => row.fileId != null && dropIds.has(row.fileId))
        .map((row) => row.id);
      let merged = 0;
      let moved = 0;
      const deleted: string[] = [];
      for (const group of groups) {
        const keep = await localFileRepo.get(group.keepId, tx);
        // keep 行已经不在了（清单是刚才读的，中间被别的写动过）：整组跳过。
        // 宁可留着一对重复行，也不能把用户数据搬到一个不存在的 id 上
        if (!keep) continue;
        for (const dropId of group.dropIds) {
          const drop = await localFileRepo.get(dropId, tx);
          if (!drop) continue;
          if (await moveProgress(dropId, keep.id, tx)) moved += 1;
          if (await moveParseOverride(drop, keep, tx)) moved += 1;
          if (await movePosterOverride(dropId, keep.id, tx)) moved += 1;
          deleted.push(dropId);
          merged += 1;
        }
      }
      if (deleted.length > 0) await localFileRepo.deleteMany(deleted, tx);
      if (deadRelinks.length > 0) await relinkItemRepo.removeMany(deadRelinks, tx);
      await scanRunRepo.save(
        {
          ...ledger,
          stats: { ...ledger.stats, duplicatesMerged: merged, duplicateDataMoved: moved },
          updatedAt: Date.now(),
        },
        tx,
      );
      return { merged, moved };
    },
  );
}

/**
 * BUG-04 批次 C：配对失败的四条成因。`code` 存这个短码（可枚举、可断言），
 * `detail` 存念给用户的那句话——两个字段同源于此，界面侧不会再写第二套说法。
 *
 * 成因是**互斥**的判定分支，不是错误码：`cap` 是没去核对，其余三条都核对过但没资格认定。
 */
const REMATCH_UNMATCHED_CAUSES = {
  cap: '配对工作量已用尽，这一条没去核对',
  ambiguous: '同尺寸候选不止一个，且都没有可信指纹，认不出对应哪一条',
  sample_failed: '新文件采样读不到，无法用内容指纹对齐',
  hash_mismatch: '内容指纹与所有候选都对不上',
} as const;

type RematchUnmatchedCause = keyof typeof REMATCH_UNMATCHED_CAUSES;

/** 配对失败的一条证据（新文件那一侧的路径，与 `rematch_unmatched` 族的主键同构） */
function rematchDraft(row: LocalFileEntry, cause: RematchUnmatchedCause): IssueDraft {
  return {
    kind: 'rematch_unmatched',
    relativePath: row.relativePath,
    code: cause,
    detail: REMATCH_UNMATCHED_CAUSES[cause],
  };
}

/**
 * 收尾对账。分四段，顺序不能换：
 *
 * 1. **读**（无事务）：扫一遍索引拿消失/新增两个集合，再把批写撞见过的重复路径读成归并清单；
 * 2. **算**（无事务）：判改名配对，需要指纹证据时按本轮剩余预算采样（决策 W2 的触发②）；
 * 3. **写**（一个事务，重校验代次）：缺失标记、配对改嫁、四类计数进台账；
 * 4. **归并**（另一个事务，同样重校验代次）：删掉同路径重复行，把挂在旧 id 上的用户数据改到新行。
 *
 * 决策 W3 的闸门在第 2、3 段之间：**只有干净走完的整轮**才有权把没见到的条目写成 `missing`。
 * 一轮里有目录读失败、有超深目录没进去、或条目数触顶，都意味着"没见到"可能是"没看到"，
 * 那种情况下标缺失就是把用户的文件说没了。
 *
 * 「增量扫描永不删行」说的是**没见到的行**——第 4 段删的是同根同路径的多余行，那是两条都在场、
 * 谁也没丢的在场证据，不需要 W3 的干净轮资格；反过来讲，正因为它删行，用户数据必须同事务搬走，
 * 否则一次归并就能把「看到第 40 分钟」丢进不存在的 id 里（BUG-03 批次 B 的全部风险都在这句里）。
 *
 * 导出只为让「代次闸门」这件事可测：正常入口是主循环走空之后自己调一次。事后单独调它不会
 * 补账——`run.state` 已不是 `running` 就直接回 `not_running`，补账的唯一途径是把扫描跑完
 * （IM-04 的修复队列也照这个口径给按钮）。
 */
export async function reconcileLocalFiles(
  rootId: string,
  runId: string,
  /** 批写时撞见过「同路径不止一行」的路径（BUG-03 批次 B 的唯一输入） */
  dupPaths: string[] = [],
): Promise<LocalReconcileReport> {
  const empty: LocalReconcileReport = {
    added: 0,
    changed: 0,
    missing: 0,
    rematched: 0,
    permissionMarked: 0,
    hashSkipped: 0,
    unmatched: 0,
    duplicatesMerged: 0,
    duplicateDataMoved: 0,
    skippedReason: null,
  };
  const run = await scanRunRepo.get(runId);
  const root = await localRootRepo.get(rootId);
  if (!run || !root) return { ...empty, skippedReason: 'run_or_root_missing' };
  if (run.state !== 'running') return { ...empty, skippedReason: 'not_running' };
  const generation = run.generation;
  const stats = run.stats;
  const report: LocalReconcileReport = { ...empty, added: stats.added ?? 0, changed: stats.changed ?? 0 };

  const input = await collectReconcileInput(rootId, runId, run.startedAt);
  // 干净轮次：每个目录都读到了、没被深度闸切断、也没撞条目上限，才有权判「没见过 = 不在了」
  const cleanRun =
    !input.truncated &&
    (stats.failedDirs ?? 0) === 0 &&
    (stats.skippedByDepth ?? 0) === 0 &&
    stats.written < LOCAL_SCAN_MAX_ENTRIES;
  if (!cleanRun) report.skippedReason = 'dirty_run';

  // BUG-03 批次 B：把批写撞见过的重复路径读成归并清单，顺手将「即将被删掉」的那些 id 从消失集合
  // 里摘出去。不摘的话每一轮收尾都会把它们标成 missing——同一文件的两行里总有一行没被续写，
  // 于是它们在修复队列里长期冒充「文件不见了」，正好污染 BUG-04/05 那一面。
  // 归并本身不吃 `cleanRun` 闸门：两条行都在场、路径都一样，这是正面证据，不是「没见到」的推论。
  const groups = await collectDuplicateGroups(rootId, runId, dupPaths);
  const mergeDropIds = new Set(groups.flatMap((group) => group.dropIds));

  const permissionDirs = run.permissionDirs ?? [];
  const provider = await getLocalFsProvider();
  const target: LocalRootTarget = { uri: root.uri, handle: root.handle ?? null };
  // 决策 W2 的两个触发点共用一份「本轮」预算：批写前的采样已经花掉多少，这里就从剩下的接着花
  const budget = { left: hashBudgets.get(rootId) ?? LOCAL_SCAN_HASH_BUDGET_PER_RUN, skipped: 0 };
  const hashOne = async (file: LocalFileEntry): Promise<string | null> => {
    if (budget.left <= 0) {
      budget.skipped += 1;
      return null;
    }
    budget.left -= 1;
    try {
      const sample = await provider.readSample(target, {
        documentId: file.documentId ?? null,
        relativePath: file.relativePath,
        size: file.size,
      });
      const hash = await hashLocalSample(sample);
      if (hash === null) budget.skipped += 1;
      return hash;
    } catch (e) {
      budget.skipped += 1;
      logger.debug('本地文件采样指纹计算失败', { path: file.relativePath, error: String((e as Error)?.message ?? e) });
      return null;
    }
  };

  /* 段 2b：消失集合 × 新增集合的改名/移动配对（决策 W6） */
  interface Pair {
    keep: LocalFileEntry;
    adopt: LocalFileEntry;
  }
  const pairs: Pair[] = [];
  /** 段 2b 每处配对失败同时留一条证据，段 3 按族清账后落库（BUG-04 批次 C） */
  const rematchDrafts: IssueDraft[] = [];
  const paired = new Set<string>();
  const adopted = new Set<string>();
  /**
   * 按同尺寸分桶。桶里放的是「可能还在但没扫到」之外真正消失的行：
   * 授权到不了的目录里那些条目不是消失了，是现在看不见——拿它们配对等于把一个还在原地的
   * 文件搬到别的路径上去记账，比标错缺失更难发现。
   */
  const vanishedBySize = new Map<number, LocalFileEntry[]>();
  for (const row of input.vanished) {
    // 即将被归并删掉的重复行不配当配对候选：把一个正在被删的 id 嫁接到新路径上，
    // 段 4 就会把用户数据搬进一条已经不存在的行
    if (mergeDropIds.has(row.id)) continue;
    if (row.size == null) continue;
    if (permissionDirs.some((dir) => underDir(row.relativePath, dir))) continue;
    const bucket = vanishedBySize.get(row.size) ?? [];
    bucket.push(row);
    vanishedBySize.set(row.size, bucket);
  }
  // 只在干净轮次配对（W3 的推论）：一轮里目录读失败时，"消失"与"新增"两个集合都不成立，
  // 配对成功只是把一次枚举故障洗成了「用户改了名」。脏轮的账由下一轮干净扫描补。
  let rematchLeft = LOCAL_SCAN_REMATCH_LIMIT;
  if (cleanRun) {
    for (const row of input.added) {
      if (row.size == null) continue;
      const all = vanishedBySize.get(row.size) ?? [];
      const free = all.filter((v) => !paired.has(v.id) && v.kind === row.kind);
      if (free.length === 0) continue;
      if (rematchLeft <= 0) {
        report.unmatched += 1;
        rematchDrafts.push(rematchDraft(row, 'cap'));
        continue;
      }
      let keep: LocalFileEntry | null = null;
      if (all.length === 1) {
        // 同尺寸只有这一个候选（W6 的第一档证据）：路径不同、尺寸唯一 → 认定改名/移动
        keep = free[0];
      } else {
        // 多个同尺寸候选（如一部电影的 N 个版本、或两个大小恰好相同的碎片）：必须靠哈希对齐，
        // 谁也没有可信指纹时宁可不配——配错是把两个 fileId 焊死，比留一条缺失更难纠正。
        const known = free.filter((v) => typeof v.contentHash === 'string' && v.contentHash);
        if (known.length === 0) {
          report.unmatched += 1;
          rematchDrafts.push(rematchDraft(row, 'ambiguous'));
          continue;
        }
        const hash = await hashOne(row);
        if (!hash) {
          report.unmatched += 1;
          rematchDrafts.push(rematchDraft(row, 'sample_failed'));
          continue;
        }
        keep = known.find((v) => v.contentHash === hash) ?? null;
        if (!keep) {
          report.unmatched += 1;
          rematchDrafts.push(rematchDraft(row, 'hash_mismatch'));
        }
      }
      if (!keep) continue;
      rematchLeft -= 1;
      report.rematched += 1;
      paired.add(keep.id);
      adopted.add(row.id);
      pairs.push({ keep, adopt: row });
    }
  }

  // 配对这一段的采样花费并进本轮预算：批写前的触发①看不到这个数
  hashBudgets.set(rootId, budget.left);
  report.hashSkipped += budget.skipped;

  /* 段 2c：哪些"没见过"的条目算缺失、哪些只算"到不了"（决策 W3、W4） */
  const permissionIds: string[] = [];
  const missingIds: string[] = [];
  for (const row of input.vanished) {
    if (paired.has(row.id)) continue;
    // 归并要删的行不标缺失也不标需授权：段 4 紧接着就把它和它的用户数据一起并掉，
    // 标了只会让修复队列念出一条并不存在的故障
    if (mergeDropIds.has(row.id)) continue;
    if (permissionDirs.some((dir) => underDir(row.relativePath, dir))) {
      if (row.availability !== 'permission_required') permissionIds.push(row.id);
      continue;
    }
    // 非干净轮不标缺失，但标「需重新授权」是例外的：那是本轮拿到的正面证据，不是「没见到」的推论
    if (cleanRun && row.availability !== 'missing') missingIds.push(row.id);
  }

  /* 段 3：一次事务落库，写前重校验代次 */
  const result = await withTx(['localRoots', 'localFiles', 'scanRuns', 'localScanIssues'], 'readwrite', async (tx) => {
    const fresh = await localRootRepo.get(rootId, tx);
    if (!fresh || (fresh.activeScanId ?? null) !== runId || (fresh.scanGeneration ?? 0) !== generation) {
      return null;
    }
    const ledger = await scanRunRepo.get(runId, tx);
    if (!ledger) return null;
    const markedForPermission = await localFileRepo.markAvailability(
      permissionIds,
      'permission_required',
      tx,
    );
    const markedMissing = await localFileRepo.markAvailability(missingIds, 'missing', tx);
    if (pairs.length > 0) {
      const merged = pairs.map(({ keep, adopt }) => ({
        ...keep,
        // 决策 W5：改名/移动只换路径与 stat，代次与指纹原样留着——缓存键因此不动
        relativePath: adopt.relativePath,
        name: adopt.name,
        ext: adopt.ext,
        kind: adopt.kind,
        documentId: adopt.documentId,
        mimeType: adopt.mimeType,
        size: adopt.size,
        mtimeMs: adopt.mtimeMs,
        lastSeenAt: adopt.lastSeenAt,
        lastScanId: runId,
        availability: 'available' as LocalFileAvailability,
      }));
      for (let i = 0; i < merged.length; i += LOCAL_SCAN_RECONCILE_BATCH) {
        await localFileRepo.putBatch(merged.slice(i, i + LOCAL_SCAN_RECONCILE_BATCH), tx);
      }
      await localFileRepo.deleteMany(pairs.map((p) => p.adopt.id), tx);
    }
    // 没核算的账保持缺省，界面据此区分「核算过、确实一条没缺」和「这轮没资格核算」
    const stats: LocalScanStats = {
      ...ledger.stats,
      permissionMarked: (ledger.stats.permissionMarked ?? 0) + markedForPermission,
      hashSkipped: (ledger.stats.hashSkipped ?? 0) + report.hashSkipped,
    };
    if (cleanRun) {
      stats.missing = (ledger.stats.missing ?? 0) + markedMissing;
      stats.rematched = (ledger.stats.rematched ?? 0) + report.rematched;
      stats.unmatched = (ledger.stats.unmatched ?? 0) + report.unmatched;
      // BUG-04 批次 C：配对失败的证据是**本轮结论**，先按族清账再落本轮的样本，否则改名接上之后
      // 旧答案还赖在修复队列里。写点在代次闸门之后，被丢掉的批不会留下证据（同 `commitBatch`）。
      await localScanIssueRepo.deleteByKind(rootId, 'rematch_unmatched', tx);
      const at = Date.now();
      const rows = rematchDrafts
        .slice(0, LOCAL_SCAN_ISSUE_CAP)
        .map((draft) => issueRow(rootId, runId, draft, at));
      await localScanIssueRepo.putBatch(rows, tx);
      stats.issueRematchKept = rows.length;
    }
    await scanRunRepo.save({ ...ledger, stats, updatedAt: Date.now() }, tx);
    return { markedMissing, markedForPermission, stats };
  });
  if (!result) {
    logger.warn('收尾对账被代次闸门丢弃', { rootId, runId });
    return { ...report, missing: 0, rematched: 0, permissionMarked: 0, skippedReason: 'fenced' };
  }
  report.missing = result.markedMissing;
  report.permissionMarked = result.markedForPermission;
  // 段 4：归并同路径重复行，紧跟段 3 之后、`setRun` 之前——界面读到的台账得已经带上归并那两格。
  // 它自己有代次闸门：段 3 之后根可能已被别的轮次接管，那时一条都不该删。
  const merge = await mergeDuplicates(rootId, runId, generation, groups);
  if (merge) {
    report.duplicatesMerged = merge.merged;
    report.duplicateDataMoved = merge.moved;
  } else {
    logger.warn('重复行归并被代次闸门挡下，本轮未执行', { rootId, runId });
  }
  const after = await scanRunRepo.get(runId);
  if (after) setRun(after, rootId);
  if (
    report.rematched > 0 ||
    report.missing > 0 ||
    report.permissionMarked > 0 ||
    report.duplicatesMerged > 0
  ) {
    logger.info('本地索引收尾对账完成', {
      rootId,
      runId,
      missing: report.missing,
      rematched: report.rematched,
      permissionMarked: report.permissionMarked,
      hashSkipped: report.hashSkipped,
      duplicatesMerged: report.duplicatesMerged,
      duplicateDataMoved: report.duplicateDataMoved,
    });
  }
  return report;
}

/* ---------- 主循环 ---------- */

async function runLoop(rootId: string, runId: string): Promise<void> {
  let provider: LocalFsProvider;
  try {
    provider = await getLocalFsProvider();
  } catch (e) {
    const err = toAppError(e, 'E_DB');
    await settleRun(rootId, runId, 'failed', 'E_PERMISSION_REQUIRED', err.message);
    return;
  }
  const root = await localRootRepo.get(rootId);
  if (!root) return;
  const target: LocalRootTarget = { uri: root.uri, handle: root.handle ?? null };
  // 采样预算跨批复用（`beginRun` 起轮时铺满）。用完之后 stat 变化仍然涨代次，只是不再采样，
  // 差额记进 `hashSkipped`，界面能说清「有几条没来得及验」。
  const budget = { left: hashBudgets.get(rootId) ?? LOCAL_SCAN_HASH_BUDGET_PER_RUN, skipped: 0 };
  // MX-02：整轮至多因权限类失败核验一次根状态。再多来几次只会把首页卡片与目录面板刷成幻灯片，
  // 而「该点一下确认还是该重选目录」这件事问一次就有答案了。
  let rootRefreshed = false;
  /**
   * BUG-03 批次 B：整轮撞见过的「同路径不止一行」的路径。
   *
   * 只攒路径不攒判定：批写那趟看得见的事务不扩容也不跨表读，谁留谁删由收尾的归并事务定。
   * 用 Set 是因为同一个目录分页续扫会把同一路径报好几次。
   */
  const dupPaths = new Set<string>();

  for (;;) {
    const control = controls.get(rootId);
    if (!control) return;
    if (control.cancel) {
      await settleRun(rootId, runId, 'canceled', 'E_CANCELED', null);
      return;
    }
    if (control.pause) {
      await settleRun(rootId, runId, 'paused');
      return;
    }
    const run = await scanRunRepo.get(runId);
    if (!run) return;
    if (!LOCAL_SCAN_ACTIVE_STATES.includes(run.state)) return;
    // 代次以台账里这一轮自己的值为准：根上的格子被别的扫描改过就必须被闸门挡下，
    // 读根当前值反而能让越权写通过。
    const generation = run.generation;
    const dir = run.cursor.pendingDirs[run.cursor.pendingDirs.length - 1];
    if (!dir) {
      // 栈空即走完。一个目录都没读成功却"完成"是骗人，落 failed 让用户去重新授权
      if (run.stats.dirs > 0 && run.stats.failedDirs === run.stats.dirs) {
        await settleRun(rootId, runId, 'failed', 'E_ROOT_UNAVAILABLE', '所有目录都读不到，可能是授权已失效');
      } else {
        // 先对账再落 completed：四类账要写进这一轮的台账，落成 completed 之后再写就没人读了。
        // 对账自己出错不能把"扫完了"这个事实改成失败，只是四类账留缺省（界面显示"未核算"）。
        try {
          await reconcileLocalFiles(rootId, runId, [...dupPaths]);
        } catch (e) {
          logger.warn('本地索引收尾对账未完成', {
            rootId,
            runId,
            error: String((e as Error)?.message ?? e),
          });
        }
        await settleRun(rootId, runId, 'completed');
        // 走完一轮才裁台账：保留最近若干轮（决策 V1 的账本上界），跑一半就裁会把续扫要用的游标删掉
        const pruned = await scanRunRepo.prune(rootId);
        if (pruned > 0) logger.debug('本地扫描台账已裁剪', { rootId, pruned });
      }
      return;
    }
    if (run.stats.written >= LOCAL_SCAN_MAX_ENTRIES) {
      await settleRun(
        rootId,
        runId,
        'failed',
        'E_ABORTED',
        `条目数达到上限 ${LOCAL_SCAN_MAX_ENTRIES}，已停止扫描。请改用更小的目录`,
      );
      return;
    }

    let list: LocalListResult;
    try {
      list = await provider.listChildren(target, dir, { offset: run.cursor.offset, limit: LOCAL_SCAN_BATCH_SIZE });
    } catch (failure) {
      const classified = classifyScanError(failure);
      // MX-02：读不动究竟是不是授权问题，只有探针有权定档（`decision` 只在桥的 probe 里给）。
      // 撞见权限类失败就去核验一次，让根卡片上的那颗按钮与扫描报告说的是同一件事——
      // 否则会出现「索引被标成需重新授权，根却还显示可访问」这种自相矛盾的画面。
      if (classified.code === 'E_PERMISSION_REQUIRED' && !rootRefreshed) {
        rootRefreshed = true;
        await refreshRootOnce(rootId);
      }
      if (dir.path === '') {
        // 根目录都读不动，整轮没有继续的意义——把码留着，界面据此给「重新授权」
        await settleRun(rootId, runId, 'failed', classified.code, classified.message);
        return;
      }
      // 坏目录关掉继续，不让一个目录废掉整轮
      const nextCursor = cursorAfterPage(run.cursor, true, [], null);
      // 决策 W4：只有目录级授权失效才留证据（根级失败上面已经整轮判失败了）。
      // 这里只记路径，不在事务外翻条目状态——下一轮的收尾对账才有权改可用性。
      const permissionDir = classified.code === 'E_PERMISSION_REQUIRED' ? dir.path : null;
      const outcome = await commitBatch(
        rootId,
        runId,
        generation,
        [],
        nextCursor,
        { ...emptyDelta(), dirs: 1, failedDirs: 1 },
        null,
        permissionDir,
        null,
        // IM-04 批次 B：这一轮真的撞见过这个坏目录，落一条能指出是哪条的样本（`failedDirs` 仍是总数口径）
        [{ kind: 'dir_failed', relativePath: dir.path, code: classified.code, detail: classified.message }],
      );
      if (!outcome.ok) {
        logger.warn('扫描批写被代次闸门丢弃', { rootId, runId, reason: outcome.reason });
        return;
      }
      for (const path of outcome.dupPaths) dupPaths.add(path);
      if (outcome.run) {
        setRun(outcome.run);
        emitProgress(outcome.run);
      }
      logger.warn('跳过读不到的目录', { rootId, path: dir.path, error: classified.message });
      continue;
    }
    // 两族都触顶后连草拟都省了：证据只是样本，别再为它占内存（「有多少」的口径在台账计数里）
    const collectIssues =
      (run.stats.issueExtKept ?? 0) < LOCAL_SCAN_ISSUE_CAP ||
      (run.stats.issueDirKept ?? 0) < LOCAL_SCAN_ISSUE_CAP;
    const { prepared, childDirs, delta, issues } = planPage(dir, list, collectIssues);
    const finished = list.nextOffset === null;
    if (finished) delta.dirs = 1;
    const nextCursor = cursorAfterPage(run.cursor, finished, childDirs, list.nextOffset);
    // 决策 W2 触发①：这一批里 stat 变过的条在事务外采样，指纹随同一批落库
    budget.skipped = 0;
    const hints = await collectSampleHints(rootId, prepared, provider, target, budget);
    hashBudgets.set(rootId, budget.left);
    delta.hashSkipped = budget.skipped;
    const outcome = await commitBatch(
      rootId,
      runId,
      generation,
      prepared,
      nextCursor,
      delta,
      dir.path || '/',
      null,
      hints,
      issues,
    );
    if (!outcome.ok) {
      logger.warn('扫描批写被代次闸门丢弃', { rootId, runId, reason: outcome.reason });
      return;
    }
    for (const path of outcome.dupPaths) dupPaths.add(path);
    if (outcome.run) {
      setRun(outcome.run);
      emitProgress(outcome.run);
    }
  }
}

function emitProgress(run: LocalScanRun): void {
  appEvents.emit('localScan:progress', {
    rootId: run.rootId,
    runId: run.id,
    state: run.state,
    stats: run.stats,
    currentDir: run.currentDir,
  });
}

/** 起跑循环并登记互斥位：scan / resume / 回前台续跑共用同一条装配路径 */
function startLoop(rootId: string, runId: string): void {
  const control: ScanControl = { cancel: false, pause: false };
  controls.set(rootId, control);
  const loop = runLoop(rootId, runId)
    .catch((e: unknown) => {
      const err = toAppError(e, 'E_DB');
      logger.error('本地扫描循环异常退出', { rootId, runId, error: err.message });
      // 不 return：settleRun 的返回值会把这条链变成 Promise<LocalScanRun | null>，与 loops 的 Promise<void> 对不上
      void settleRun(rootId, runId, 'failed', 'E_DB', err.message).catch(() => undefined);
    })
    .finally(() => {
      controls.delete(rootId);
      loops.delete(rootId);
    });
  loops.set(rootId, loop);
}

/* ---------- 开一轮 ---------- */

async function beginRun(rootId: string, carry: LocalScanRun | null, trigger: 'manual' | 'resume'): Promise<LocalScanRun | null> {
  const provider = await getLocalFsProvider();
  const cap = await provider.capability();
  if (!cap.supported) {
    throw new AppError('E_INVALID_STATE', '当前端暂不支持读取本地目录');
  }
  const root = await localRootRepo.get(rootId);
  if (!root) return null;
  const now = Date.now();
  const generation = (root.scanGeneration ?? 0) + 1;
  const id = newId();
  // 续扫（`resume`）继承游标与已记账的数字，界面不会因为"重来一轮"把进度清零
  const cursor: LocalScanCursor = carry
    ? { pendingDirs: carry.cursor.pendingDirs.map((d) => ({ ...d })), offset: carry.cursor.offset }
    : { pendingDirs: [{ documentId: null, path: '' }], offset: null };
  const stats: LocalScanStats = carry ? { ...carry.stats } : emptyScanStats();
  const created: LocalScanRun = {
    id,
    rootId,
    generation,
    state: 'running',
    trigger,
    cursor,
    stats,
    currentDir: cursor.pendingDirs[cursor.pendingDirs.length - 1]?.path || '/',
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    errorCode: null,
    errorMessage: null,
  };
  const stale = await withTx(['localRoots', 'scanRuns', 'localScanIssues'], 'readwrite', async (tx) => {
    const fresh = await localRootRepo.get(rootId, tx);
    if (!fresh) return null;
    await localRootRepo.save(
      { ...fresh, activeScanId: id, scanGeneration: generation, updatedAt: now },
      tx,
    );
    // IM-04 批次 B：整根重扫前把上一轮的逐条证据清掉。留着它，报告就会把「上一轮撞见的坏目录」
    // 说成这一轮的——而这一轮压根还没走到那儿。续扫（`carry` 非空）不清：那是同一轮的延续，
    // 已攒下的证据仍然成立，台账计数也是带着走的。
    if (!carry) await localScanIssueRepo.deleteByRoot(rootId, tx);
    // 上一进程/别的窗口留下的进行中 run 就地补标，免得台账里同时挂着两条"在跑"
    const rows = await scanRunRepo.listByRoot(rootId, undefined, tx);
    for (const row of rows) {
      if (row.id === id || !LOCAL_SCAN_ACTIVE_STATES.includes(row.state)) continue;
      await scanRunRepo.save({ ...row, state: 'interrupted', finishedAt: now, updatedAt: now }, tx);
    }
    await scanRunRepo.save(created, tx);
    return rows.filter((r) => r.id !== id && LOCAL_SCAN_ACTIVE_STATES.includes(r.state));
  });
  for (const row of stale ?? []) setRun({ ...row, state: 'interrupted' });
  setRun(created);
  emitChanged(rootId, id, 'running');
  // 新一轮重新铺满采样预算（决策 W2 的预算单位是「一轮」，续跑也算新一轮：又要重新枚举一遍）
  hashBudgets.set(rootId, LOCAL_SCAN_HASH_BUDGET_PER_RUN);

  startLoop(rootId, id);
  return created;
}

/* ---------- 对外 ---------- */

export const localScanService = {
  /** 响应式快照：rootId → 最近一次扫描（含终态），界面 watch 引用即可 */
  runs,

  /**
   * 等在途循环走到终态。没有在途时立刻返回。
   * 「扫完顺手刷新列表」与测试都要它——循环内部已 await 终态落库，所以返回后台账一定是最终值。
   */
  async waitIdle(rootId: string): Promise<void> {
    const loop = loops.get(rootId);
    if (loop) await loop;
  },

  /** 进程内是否真有循环在跑（决定「取消」是否还能生效） */
  isRunning(rootId: string): boolean {
    return loops.has(rootId);
  },

  /** 某根的最近一次扫描（只读内存快照；冷启动先 `loadLatest`） */
  get(rootId: string): LocalScanRun | null {
    return snapshot(rootId);
  },

  /** 从库里取各根最近一次扫描填快照（ScanView 首屏、恢复后的对账） */
  async loadLatest(rootIds: string[]): Promise<Record<string, LocalScanRun | null>> {
    const next = { ...runs.value };
    for (const id of rootIds) {
      next[id] = await scanRunRepo.latestByRoot(id);
    }
    runs.value = next;
    return runs.value;
  },

  /** 某根的台账（倒序），供扫描页显示历史轮次 */
  async history(rootId: string, limit?: number): Promise<LocalScanRun[]> {
    return scanRunRepo.listByRoot(rootId, limit);
  },

  /**
   * 开始一轮全量扫描（增量语义靠 `fileId` 复用实现，不需要"只扫新文件"）。
   * 同一根已有循环在跑时直接回当前快照，不并发第二轮（决策 V1 的互斥）。
   */
  async scan(rootId: string): Promise<LocalScanRun | null> {
    if (loops.has(rootId)) return snapshot(rootId);
    return beginRun(rootId, null, 'manual');
  },

  /**
   * 继续：`paused` 接着同一轮跑，`interrupted` / 有游标的 `failed` 另起一轮并继承游标。
   * 没有可续记录时退化成一次全新扫描，界面因此只需要一个「继续」按钮。
   */
  async resume(rootId: string): Promise<LocalScanRun | null> {
    if (loops.has(rootId)) {
      // 在途（含因回后台暂停后还没走到批边界）：清暂停位就够，别再开一轮
      const control = controls.get(rootId);
      if (control) control.pause = false;
      autoPaused.delete(rootId);
      return snapshot(rootId);
    }
    const latest = snapshot(rootId) ?? (await scanRunRepo.latestByRoot(rootId));
    if (latest) setRun(latest);
    if (latest && isResumableScan(latest)) {
      if (latest.state === 'paused') {
        const root = await localRootRepo.get(rootId);
        if (!root) return null;
        if ((root.activeScanId ?? null) !== latest.id) {
          // 别的窗口已经接管这一根：那条 paused 记录没主了。补标中断后另起一轮全新扫描，
          // 不能让它带着过期游标悄悄盖掉新扫描的结果。
          logger.warn('续扫目标已被其它扫描接管', { rootId, runId: latest.id, owner: root.activeScanId ?? null });
          await settleRun(rootId, latest.id, 'interrupted', null, null);
          return beginRun(rootId, null, 'manual');
        }
        // 同一轮继续：代次不变，游标不动，只把状态写回 running
        const back = await settleRun(rootId, latest.id, 'running');
        startLoop(rootId, latest.id);
        autoPaused.delete(rootId);
        emitChanged(rootId, latest.id, 'running');
        return back ?? latest;
      }
      return beginRun(rootId, latest, 'resume');
    }
    return beginRun(rootId, null, 'manual');
  },

  /** 暂停（批边界生效）；游标留在库里，之后可续 */
  async pause(rootId: string): Promise<LocalScanRun | null> {
    const control = controls.get(rootId);
    if (control) {
      control.pause = true;
      return snapshot(rootId);
    }
    const latest = snapshot(rootId) ?? (await scanRunRepo.latestByRoot(rootId));
    if (!latest || isTerminalScan(latest.state)) return latest ?? null;
    return settleRun(rootId, latest.id, 'paused');
  },

  /** 取消（批边界生效）：游标作废，已入库的文件保留——它们是真的扫到了 */
  async cancel(rootId: string): Promise<LocalScanRun | null> {
    const control = controls.get(rootId);
    autoPaused.delete(rootId);
    if (control) {
      control.cancel = true;
      return snapshot(rootId);
    }
    const latest = snapshot(rootId) ?? (await scanRunRepo.latestByRoot(rootId));
    if (!latest || isTerminalScan(latest.state)) return latest ?? null;
    return settleRun(rootId, latest.id, 'canceled', 'E_CANCELED', null);
  },

  /**
   * 冷启动补标（决策 V5 的前半段）：把上一进程留下的非终态 run 落成 `interrupted`。
   *
   * 只改台账不碰根的 `activeScanId`——用户点「继续」时要靠它认回自己那一轮。
   * 返回补标条数；调用方是 `initLocalScans()`，失败只记日志。
   */
  async recoverInterrupted(): Promise<number> {
    const actives = await scanRunRepo.listActive();
    const now = Date.now();
    for (const run of actives) {
      // 本进程真在跑的循环不算僵尸：那是另一处正在写的合法状态
      if (loops.has(run.rootId)) continue;
      const next: LocalScanRun = { ...run, state: 'interrupted', finishedAt: now, updatedAt: now };
      await scanRunRepo.save(next);
      setRun(next);
    }
    if (actives.length > 0) emitChanged(null, null, 'interrupted');
    if (actives.length > 0) logger.info('冷启动补标本地扫描中断态', { count: actives.length });
    return actives.length;
  },

  /**
   * 回后台（决策 V5）：把在跑的扫描停在批边界。
   * 只标记本进程自动暂停的根，用户手动暂停的不会被回前台"替他继续"。
   */
  pauseForBackground(): void {
    for (const [rootId, control] of controls) {
      if (control.pause || control.cancel) continue;
      control.pause = true;
      autoPaused.add(rootId);
    }
  },

  /** 回前台：只继续「因回后台而暂停」的那些根 */
  async resumeFromForeground(): Promise<void> {
    const ids = [...autoPaused];
    autoPaused.clear();
    for (const id of ids) {
      try {
        await localScanService.resume(id);
      } catch (e) {
        logger.warn('本地扫描回前台续扫失败', { rootId: id, error: toAppError(e, 'E_DB').message });
      }
    }
  },

  /**
   * 根被移除时连带清账（索引 + 台账 + 快照）。
   * 与 `localRootService.remove()` 同一条链路上调用，删不成只记日志：根都没了，索引是死数据。
   */
  async purgeRoot(rootId: string): Promise<void> {
    const control = controls.get(rootId);
    if (control) control.cancel = true;
    autoPaused.delete(rootId);
    await withTx(
      ['localRoots', 'localFiles', 'scanRuns', 'localWorks', 'localParseOverrides', 'localPosterOverrides', 'workMetadata', 'playbackProgress', 'relinkItems', 'localScanIssues'],
      'readwrite',
      async (tx) => {
        await localFileRepo.clearByRoot(rootId, tx);
        await scanRunRepo.clearByRoot(rootId, tx);
        // IM-04 批次 B：逐条证据挂在 `relativePath` 上，根没了这些路径就是死账（与台账同一条清理链）
        await localScanIssueRepo.deleteByRoot(rootId, tx);
        // HM-02B：作品投影同属这个根的派生数据，留着它等于让已删的目录继续出现在片库里
        await localWorksRepo.deleteByRoot(rootId, tx);
        // MD-01：确认按 `fileId` 存，根本身没了这些 id 就再也不会被复用到（`fileId` 随机生成），
        // 但留着既读不到也占地方，而且换机/重挂同名目录时理论上可能撞车——同根一并清掉
        await localParseOverrideRepo.deleteByRoot(rootId, tx);
        // MD-03：用户指定的封面同一条理由（也按 `fileId` 钉），根没了就是死账
        await localPosterOverrideRepo.deleteByRoot(rootId, tx);
        // MD-02：元数据行按同一个 `workId` 口径挂在这个根上，漏删就是 join 不上的死行
        await workMetadataRepo.deleteByRoot(rootId, tx);
        // BK-02：已匹配到本根的暂存行同一条理由（未匹配的 `rootId` 是空串，不属于任何根，留着）
        await relinkItemRepo.deleteByRoot(rootId, tx);
        // HI-03 批次 C（决策 U4，推翻 PL-02 决策 V1 的「连进度一起删」）：整根移除只把本地那族
        // 进度标成 `missing`，不删行。原注担心「重挂同名目录撞上随机 fileId，把旧位置续到新片上」，
        // 这条担心站不住：本方法上面那条 `clearByRoot` 已经把文件行删净，重挂时同路径查不到 hit，
        // `mergeSeen` 走的是 `newId()` 那一支（:335），拿到的是全新随机 id，认不到旧进度行；
        // 反过来只要根记录还在（没走到这里），重扫就沿用 fileId，位置照常续。
        // 而删了行就把「看到第 40 分钟」这个唯一事实一起销毁，重挂后连借位的对象都不剩；
        // 标 `missing` 既保住位置，又给 BK-02 的重关联留了筛选依据。
        await markAvailability(rootId, 'missing', tx);
      },
    );
    // 批次 D：封面缓存也跟着清账——落盘文件不删就是「根已移除但仍占着空间」的孤儿，
    // 只有内存里的 `blob:` 可以交给上限淘汰自己收掉。动态 import 是为了避开静态环：
    // `localPosterCache` 要问根状态（→ `localRootService`），而根的移除正好调本方法。
    // 与上面几条同一口径：清账失败只记日志，根记录已经删了，不该因此让用户删不掉目录。
    try {
      const { localPosterCache } = await import('@/services/localPosterCache');
      await localPosterCache.forgetRoot(rootId);
    } catch (e) {
      logger.warn('清理本地封面缓存失败（根已移除）', rootId, e);
    }
    // IM-04 批次 C：按路径存的忽略记录也是这个根的账目，根没了就是死账（kv 与上面的
    // 事务不在一处，逐键删、失败只记日志，口径同封面缓存）。
    try {
      const removed = await purgeIgnoredRoot(rootId);
      if (removed > 0) logger.info('已清理本地扫描忽略记录', { rootId, removed });
    } catch (e) {
      logger.warn('清理本地扫描忽略记录失败（根已移除）', rootId, e);
    }
    // HI-01 决策 W4：这个根的本地事实行刚被连片清掉，作品卡上「最近看到哪」可能正是从它们折出来的。
    // 走整表强制重建而不是按根点删卡片——一部作品可以挂在多个根上，只有重算才知道它还剩什么。
    // 同样动态 import（本模块被投影侧的事实读取链够到）+ 失败只记日志，清账不该让用户删不掉目录。
    try {
      const { rebuild } = await import('@/services/workHistoryService');
      await rebuild({ force: true });
    } catch (e) {
      logger.warn('移除根后作品级投影重建失败（根已移除）', rootId, e);
    }
    setRun(null, rootId);
    emitChanged(null, null, null);
  },

  /** 台账裁剪（每根保留最近 `LOCAL_SCAN_KEEP_RUNS` 轮），一轮走完时调 */
  async prune(rootId: string): Promise<number> {
    return scanRunRepo.prune(rootId);
  },

  /** 某根已入库条目数（首页/面板的「文件索引」行用这个数，而不是扫描统计） */
  async countFiles(rootId: string): Promise<number> {
    return localFileRepo.countByRoot(rootId);
  },
};

/** 测试用：清进程内状态（库里的 run 不动，由用例自己造） */
export function __resetLocalScanService(): void {
  controls.clear();
  loops.clear();
  autoPaused.clear();
  hashBudgets.clear();
  runs.value = {};
}
