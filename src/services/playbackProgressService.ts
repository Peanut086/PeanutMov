/**
 * 逐集、逐文件版本续播服务（PL-02，DB v15）
 *
 * 本层负责五件事，且**只**负责这五件：
 * 1. **算键**：把播放现场（源/条目/集/任务/文件）折成版本键与作品键（决策 U1/U2），
 *    并把不能进索引的两格补成哨兵（决策 U4）。仓储层拿到的一定是完整行。
 * 2. **双写编排**：`savePlaybackProgress` 是播放上报的唯一入口，把 `recordProgress` 与
 *    历史那一跳并行落库，各用各的事务，谁也不许挡谁（决策 U7）——版本表写失败顶多是这一版
 *    少记一次位置，绝不能变成播放报错（HI-03 批次 A 把这段编排从 `usePlayerController` 收上来）。
 * 3. **读优先级**：`resolve()` 按「同版本 → 同集其他版本」两级给结论，跨源匹配与
 *    `history` 兜底仍由调用方按原口径续跑，本层不越级替它下结论。
 * 4. **界面标记**：`listEpisodeProgressMarks` 把整部作品的行合并成逐集结论（批次 F），只读不写。
 * 5. **可用性标记**：`markAvailability`（HI-03 批次 C）——文件没了不把进度删掉，只标 `missing`，
 *    重挂/重关联后还能把位置借回同一集的其他版本。
 *
 * 与 `crossSourceProgressMatch`（原 `playbackProgressService.ts`，决策 U6 已改名）的分工：
 * 那个文件做的是**标题层面的跨源认领**（A 源的《士兵突击》= B 源的《士兵突击 第四部》），
 * 读的是 `history`；本文件做的是**同一作品各版本之间的位置认领**，读的是新表。
 *
 * 补建（`projectFromHistory`）在本层而不在迁移里：v15 的 `upgrade` 只建空表（见 migrations
 * 规则 3），因为反推要读 `history` 全量，放在 versionchange 事务里会把升级时长变成网络无关的
 * 不可控项；而且补建需要「只补不覆盖」的闸门，那是写路径的语义，不是建表的语义。
 */
import { historyRepo, type HistorySaveOutcome } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { playbackProgressRepo, type PlaybackGuardOutcome } from '@/db/repositories/playbackProgressRepo';
import { KV_KEY_PL_PROGRESS_PROJECTED } from '@/db/kvKeys';
import type { CinemaTx } from '@/db/schema';
import { historyService } from '@/services/historyService';
import { EPISODE_ANY, showRefOf } from '@/services/skipProjection';
import { touchVersionProgress } from '@/services/workHistoryService';
import { PROGRESS_FINISHED_THRESHOLD, PROGRESS_START_THRESHOLD } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { newId, stableId } from '@/shared/id';
import type {
  AppErrorShape,
  HistoryRecord,
  PlaybackProgressAvailability,
  PlaybackProgressOrigin,
  PlaybackProgressRecord,
  SaveProgressInput,
} from '@/types';

/**
 * 一次播放现场的身份。
 *
 * 与 `SaveProgressInput` 的差别只有两格：`origin` 决定版本键算法，`fileId`/`fileRevision`/
 * `rootId` 只在本地片库链路（PL-01）有值。其余字段允许缺省——缺的那格在键算子里自然落到
 * 「算不出键」的分支，而不是硬造一个假身份。
 */
export interface PlaybackIdentity {
  origin: PlaybackProgressOrigin;
  sourceId?: string | null;
  mediaId?: string | null;
  episodeId?: string | null;
  episodeNumber?: number | null;
  lineId?: string | null;
  taskId?: string | null;
  fileId?: string | null;
  fileRevision?: number | null;
  rootId?: string | null;
  title?: string | null;
}

export interface RecordProgressInput extends PlaybackIdentity {
  positionSec: number;
  durationSec: number;
  /** 播放器给出的完播结论（AC-51）：本层绝不从位置反推 */
  finished: boolean;
  /**
   * 采样时刻（不是写库时刻）。陈旧判定拿它比现存行，见 `playbackProgressRepo.putGuarded`。
   * 缺省取当前时间——那等于放弃跨会话防迟到，只在本会话内自写自覆盖。
   */
  takenAt?: number;
}

/** `record()` 的结论：仓储三种落库结果，加一个「身份不足以成键」 */
export type RecordProgressOutcome = PlaybackGuardOutcome | 'skipped_no_key';

/** 一次进度解析的结论来源，写进日志与用例断言，避免「命中哪级」变成玄学 */
export type ProgressMatchedBy = 'version' | 'sibling';

export interface ResolvedVersionProgress {
  id: string;
  positionSec: number;
  durationSec: number;
  finished: boolean;
  matchedBy: ProgressMatchedBy;
  origin: PlaybackProgressOrigin;
}

/**
 * 本页面会话的身份。同会话的迟到写永不拒（会话内是串行的），只有跨会话才判陈旧——
 * 与 `skipMarks`/备份的写法一致，避免「自己刚写的值被自己的下一条拒掉」。
 */
const SESSION_ID = newId();

/**
 * 版本键算子（决策 U1）：三族各一个，键的算法只在本页出现一次。
 *
 * `shared/id.ts` 是 SCF 冻结层，域内键按 `skipMarkIdOf` 的先例放在自己的服务里。
 * 与方案文档写的 `local:<fileId>` / `dl:<taskId>` / `web:<sourceId>:<mediaId>:<episodeId>`
 * 差一层 djb2 后缀：`mediaId` 与 `episodeId` 本身就是 `stableId` 产物、串里带 `:`，
 * 直接拼接的族边界不干净，带哈希后缀才保证「不同现场必不同键」。代价是没法按前缀扫——
 * 本表没有任何按前缀取数的消费面，过滤一律走 `origin` 字段。
 *
 * 本地那格不叫 `localProgressKeyOf`：PL-01 在 `src/db/kvKeys.ts` 已用同名导出算
 * `local-progress:<workId>|<episodeKey>` 那把 kv 键，两回事共用一个名字迟早被 import 错。
 */
export function localFileVersionKeyOf(fileId: string): string {
  return stableId('local', fileId);
}

export function downloadProgressKeyOf(taskId: string): string {
  return stableId('dl', taskId);
}

export function webProgressKeyOf(sourceId: string, mediaId: string, episodeId: string): string {
  return stableId('web', sourceId, mediaId, episodeId);
}

/** 集号格：未知与电影统一落 `EPISODE_ANY`，绝不写 null（null 会让整行漏出索引） */
function episodeSlotOf(identity: PlaybackIdentity): number {
  const n = identity.episodeNumber;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : EPISODE_ANY;
}

/**
 * 版本键（决策 U1）。算不出就返回 null 而不是硬拼一个：
 * 键拼错会把两个不同版本并成一行，比这一行不记严重得多。
 */
export function versionKeyOf(identity: PlaybackIdentity): string | null {
  if (identity.origin === 'local') {
    return identity.fileId ? localFileVersionKeyOf(identity.fileId) : null;
  }
  if (identity.origin === 'download') {
    return identity.taskId ? downloadProgressKeyOf(identity.taskId) : null;
  }
  const { sourceId, mediaId, episodeId } = identity;
  if (!sourceId || !mediaId || !episodeId) return null;
  return webProgressKeyOf(sourceId, mediaId, episodeId);
}

/**
 * 作品身份格（决策 U2）：复用片头片尾标记那套 `showRefOf`，不另起口径。
 *
 * 备份导入侧（`validatePlaybackProgress`）要用同一个算子重算 `showKey`：手改的备份不能把
 * 一行进度塞进别的作品的同集候选池，而重算需要 `showKey` 与 `season` 一起出，故在此一次给全。
 */
export function showRefOfIdentity(identity: PlaybackIdentity): { showKey: string; season: number | null } {
  const fallback = identity.mediaId ?? identity.taskId ?? identity.fileId ?? '';
  return showRefOf(identity.title, fallback);
}

/**
 * 作品键（决策 U2）：复用片头片尾标记那套 `showRefOf`，不另起口径。
 *
 * 标题解析不出来时它会退成 `m:<mediaId>`——这种键跨源认不了亲，于是同集回退只在
 * 「同源不同版本」之间生效，正是我们愿意接受的范围。
 */
export function showKeyOf(identity: PlaybackIdentity): string {
  return showRefOfIdentity(identity).showKey;
}

function seasonOf(identity: PlaybackIdentity): number | null {
  return showRefOfIdentity(identity).season;
}

/** 时间格：`takenAt` 缺省时用当前时间，采样时刻与写库时刻同值即不判陈旧 */
function stampOf(takenAt: number | undefined): number {
  const value = takenAt ?? Date.now();
  return Number.isFinite(value) ? value : Date.now();
}

/** 把现场身份 + 播放快照拼成一整行（含哨兵补齐），仓储不做任何判断 */
function buildRow(
  identity: PlaybackIdentity,
  positionSec: number,
  durationSec: number,
  finished: boolean,
  at: number,
): PlaybackProgressRecord | null {
  const id = versionKeyOf(identity);
  if (!id) return null;
  return {
    id,
    origin: identity.origin,
    showKey: showKeyOf(identity),
    season: seasonOf(identity),
    episodeNumber: episodeSlotOf(identity),
    episodeId: identity.episodeId ?? null,
    sourceId: identity.sourceId ?? null,
    mediaId: identity.mediaId ?? null,
    lineId: identity.lineId ?? null,
    taskId: identity.taskId ?? null,
    fileId: identity.fileId ?? null,
    fileRevision: identity.fileRevision ?? null,
    // 只有本地那族有「属于哪个根」这件事；下载任务与在线条目都不随某个扫描根消失
    rootId: identity.origin === 'local' ? identity.rootId ?? '' : '',
    positionSec,
    durationSec,
    finished,
    // HI-03 批次 C（决策 V1）：能走到这里说明这一版文件刚被成功读到并播放——写入即翻回可用。
    // 整根移除只标 `missing` 不删行；只要重挂后拿到的还是同一个 `fileId`（根未被 purge 时的重扫
    // 就沿用旧 id），第一次续写自动清掉标记。被 purge 过的根会拿到新 fileId，那一行留在库里当
    // `missing`，等 BK-02 重关联或超限淘汰收掉。
    availability: 'available',
    rev: 0,
    sessionId: SESSION_ID,
    title: identity.title ?? null,
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * 写一次版本进度。
 *
 * 位置非有限值 / 时长 ≤ 0 一律不写：这种快照落库会把一条好记录换成 0（`ProgressReporter`
 * 自身也有同样的闸门，这里再判一次是因为补建与备份导入不走那个类）。
 */
export async function recordProgress(input: RecordProgressInput): Promise<RecordProgressOutcome> {
  const at = stampOf(input.takenAt);
  if (!Number.isFinite(input.positionSec) || input.positionSec < 0) return 'skipped_no_key';
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) return 'skipped_no_key';
  const row = buildRow(input, input.positionSec, input.durationSec, input.finished, at);
  if (!row) return 'skipped_no_key';
  const outcome = await playbackProgressRepo.putGuarded(row, at);
  // HI-01 写穿（决策 W2）：判定陈旧被拒的快照没写进版本表，自然也不该动作品卡。
  // 不 await——这是每 10s 一次的播放热路径，投影内部自捕异常，绝不变成播放报错（同 PL-02 决策 U7）。
  if (outcome !== 'rejected_stale') void touchVersionProgress(row);
  return outcome;
}

/** 点查某一版的进度（详情页/播放页要确切知道「这一份看到哪」时用） */
export function lookupVersionProgress(
  identity: PlaybackIdentity,
): Promise<PlaybackProgressRecord | null> {
  const id = versionKeyOf(identity);
  return id ? playbackProgressRepo.get(id) : Promise.resolve(null);
}

/**
 * 起播位置的解析主路径。
 *
 * 1. **同版本**：这一份文件自己看到哪，无条件优先，`finished` 也照实返回（调用方据此从头播）；
 * 2. **同集其他版本**：换线路 / 重下 / 换了个 mkv 的情况下借位置。借的前提是**时长可比**——
 *    两版时长差 5% 以内才敢按秒直传，否则按同比例换算（决策 U8 本批不做换算，故直接不借，
 *    留给调用方走 `history` 的老口径）。
 * 3. 都不命中返回 null，调用方续跑跨源匹配与 `history` 兜底。
 *
 * 集号未知（`EPISODE_ANY`）时第 2 级跳过：同一作品下「不知道是第几集」的行互相之间
 * 没有任何可比性，借了就是把电影的位置安到另一部电影上。
 *
 * `availability === 'missing'` 的行**照旧可借**（HI-03 批次 C，决策 U4）：标记说的是
 * 「那一版文件不在本机」，不是「那个位置不可信」。整根移除后重挂，新文件拿到的是全新的
 * `fileId`（`newId()` 永不复用），第 1 级必然落空——旧行要是借不出位置，
 * 「删除文件不删进度、重新关联后恢复」就没有实现路径。
 */
export async function resolveVersionProgress(
  identity: PlaybackIdentity,
  currentDurationSec?: number | null,
): Promise<ResolvedVersionProgress | null> {
  const own = await lookupVersionProgress(identity);
  if (own) return toResolved(own, 'version');
  const slot = episodeSlotOf(identity);
  if (slot === EPISODE_ANY) return null;
  const siblings = await playbackProgressRepo.listByEpisode(showKeyOf(identity), slot);
  const wanted = versionKeyOf(identity);
  for (const row of siblings) {
    if (row.id === wanted) continue;
    if (isBorrowable(row, currentDurationSec)) return toResolved(row, 'sibling');
  }
  return null;
}

/** 时长可比才借：已知当前时长时要求两版差 ≤5%，未知时不借（分母都没有，换算就是猜） */
function isBorrowable(row: PlaybackProgressRecord, currentDurationSec?: number | null): boolean {
  const target = currentDurationSec ?? 0;
  if (!Number.isFinite(target) || target <= 0) return false;
  if (!Number.isFinite(row.durationSec) || row.durationSec <= 0) return false;
  return Math.abs(row.durationSec - target) / target <= DURATION_BORROW_TOLERANCE;
}

/** 跨版本借位置的时长容忍度：与片头标记的同空间口径无关，是「秒数能不能直传」的闸门 */
const DURATION_BORROW_TOLERANCE = 0.05;

/** 版本表命中换算出的起播结论 */
export interface VersionResumeResult {
  /** 0 = 版本表没给出可用的续播点，调用方按原口径（跨源匹配 / `history` / 黑匣子锚）继续 */
  startSec: number;
  /** 命中层级；未命中为 null */
  matchedBy: ProgressMatchedBy | null;
}

/**
 * 起播位置的前两级（批次 D 的读路径入口）。
 *
 * 命中后仍要过与历史层**同一道** 5%~95% 比例闸门（`PROGRESS_START_THRESHOLD` /
 * `PROGRESS_FINISHED_THRESHOLD`）：版本表记的是事实，闸门才是产品口径——刚开头 3 秒和
 * 已看完的都应从头播，否则「续播」会变成「停在片头」。
 *
 * 闸门不通过时 `matchedBy` 照实返回：调用方据此知道「版本表认了亲但位置不该续播」，
 * 这时**不该**再拿 `history` 的位置覆盖它（那是同一份数据的另一份副本，会更旧）。
 */
export async function resolveVersionResume(
  identity: PlaybackIdentity,
  currentDurationSec?: number | null,
): Promise<VersionResumeResult> {
  const hit = await resolveVersionProgress(identity, currentDurationSec);
  if (!hit) return { startSec: 0, matchedBy: null };
  const duration = hit.durationSec > 0 ? hit.durationSec : (currentDurationSec ?? 0);
  const ratio = duration > 0 ? hit.positionSec / duration : 0;
  if (hit.finished) return { startSec: 0, matchedBy: hit.matchedBy };
  if (ratio <= PROGRESS_START_THRESHOLD || ratio >= PROGRESS_FINISHED_THRESHOLD) {
    return { startSec: 0, matchedBy: hit.matchedBy };
  }
  return { startSec: Math.max(0, Math.min(hit.positionSec, duration)), matchedBy: hit.matchedBy };
}

function toResolved(
  row: PlaybackProgressRecord,
  matchedBy: ProgressMatchedBy,
): ResolvedVersionProgress {
  return {
    id: row.id,
    positionSec: row.positionSec,
    durationSec: row.durationSec,
    finished: row.finished,
    matchedBy,
    origin: row.origin,
  };
}

/** 详情页逐集标记（PL-02 批次 F）：一集一条，跨版本合并后的结论 */
export interface EpisodeProgressMark {
  /** 恒 > 0：`EPISODE_ANY` 那批行没有集号可标，直接不出现 */
  episodeNumber: number;
  /** 任一版本看完过就算看过——用户心里的「看过」是这一集，不是这一份文件 */
  finished: boolean;
  /** 各版本里看到最多的那一版的比例（0–1），界面据此画半截进度，不谎报成「看完」 */
  ratio: number;
}

/**
 * 本作品的逐集标记（批次 F：选集列表从「只标一条」变成「逐集标」）。
 *
 * 决策 U3 明确不做集级汇总行，所以这里在内存里现算：同一集的几个版本合并成一条——
 * `finished` 取「或」、`ratio` 取「最大」。合并方向只有这一个好处：任何一版看过，
 * 用户再点那一集就不该被当成没看过。
 */
export async function listEpisodeProgressMarks(identity: PlaybackIdentity): Promise<EpisodeProgressMark[]> {
  const rows = await playbackProgressRepo.listByShow(showKeyOf(identity));
  const merged = new Map<number, EpisodeProgressMark>();
  for (const row of rows) {
    const slot = row.episodeNumber;
    if (typeof slot !== 'number' || slot <= 0) continue;
    const duration = Number.isFinite(row.durationSec) && row.durationSec > 0 ? row.durationSec : 0;
    const position = Number.isFinite(row.positionSec) && row.positionSec > 0 ? row.positionSec : 0;
    const ratio = duration > 0 ? Math.min(1, position / duration) : 0;
    const prev = merged.get(slot);
    if (!prev) {
      merged.set(slot, { episodeNumber: slot, finished: row.finished, ratio });
      continue;
    }
    prev.finished = prev.finished || row.finished;
    prev.ratio = Math.max(prev.ratio, ratio);
  }
  return [...merged.values()].sort((a, b) => a.episodeNumber - b.episodeNumber);
}

/** 补建结果：`scanned` 是看了多少条历史，`written` 是补进多少行，`rejected` 是已有更新行未覆盖 */
export interface ProjectionReport {
  scanned: number;
  written: number;
  rejected: number;
  skipped: number;
}

/**
 * 从 `history` 幂等补建版本表（决策 V3，批次 E）。
 *
 * 老数据每剧只有一行（`id = sourceId:mediaId`），能反推出版本键的只有带 `episodeId` 的那些；
 * 电影与没记集号的行补进去只会造出一堆互相冒充的行，直接跳过。
 *
 * 幂等靠两层：kv 标记决定「这轮值不值得跑」，`putGuarded` 决定「这一行该不该写」。
 * 后者才是硬闸门——标记被清掉、备份刚导完、两个入口撞在一起，最多是白跑一遍，不会写坏数据。
 */
export async function projectFromHistory(options: { force?: boolean } = {}): Promise<ProjectionReport> {
  const records = await historyRepo.listAllRaw();
  const newest = records.reduce((max, record) => Math.max(max, record.updatedAt || 0), 0);
  const marker = await kvRepo.get<number>(KV_KEY_PL_PROGRESS_PROJECTED);
  const staleMarker = typeof marker !== 'number' || !Number.isFinite(marker);
  if (!options.force && !staleMarker && marker >= newest) {
    return { scanned: records.length, written: 0, rejected: 0, skipped: records.length };
  }
  const report: ProjectionReport = { scanned: records.length, written: 0, rejected: 0, skipped: 0 };
  for (const record of records) {
    const row = rowFromHistory(record);
    if (!row) {
      report.skipped += 1;
      continue;
    }
    if (await playbackProgressRepo.get(row.id)) {
      report.skipped += 1;
      continue;
    }
    // `takenAt` 传历史行自己的时刻：期间若已有更新的实际播放写进来，闸门会判陈旧，补建让路
    const outcome = await playbackProgressRepo.putGuarded(row, row.updatedAt);
    if (outcome === 'rejected_stale') report.rejected += 1;
    else report.written += 1;
  }
  await kvRepo.set(KV_KEY_PL_PROGRESS_PROJECTED, newest);
  return report;
}

/** 一条历史 → 一行版本进度；补不出可信版本键的行返回 null（跳过，不硬造） */
function rowFromHistory(record: HistoryRecord): PlaybackProgressRecord | null {
  if (!record.episodeId || !record.sourceId || !record.mediaId) return null;
  if (!Number.isFinite(record.positionSec) || record.positionSec < 0) return null;
  if (!Number.isFinite(record.durationSec) || record.durationSec <= 0) return null;
  const identity: PlaybackIdentity = {
    origin: 'web',
    sourceId: record.sourceId,
    mediaId: record.mediaId,
    episodeId: record.episodeId,
    episodeNumber: record.episodeNumber,
    lineId: record.lineId ?? null,
    title: record.title,
  };
  const row = buildRow(identity, record.positionSec, record.durationSec, record.finished, record.updatedAt || Date.now());
  if (!row) return null;
  // 补建行沿用历史行的时刻：否则「昨天看到第 8 集」会变成「刚刚看过」，超限淘汰会先踢掉它
  return { ...row, createdAt: record.createdAt || record.updatedAt, updatedAt: record.updatedAt || row.updatedAt };
}

/* ---------- 可用性标记（HI-03 批次 C，决策 U4/V1） ---------- */

/**
 * 标记某个扫描根下全部本地进度的文件可用性，返回真正被改写的行数。
 *
 * 生产调用方只有 `localScanService.purgeRoot`（整根移除 → `'missing'`，**不删行**）。
 * 反方向 `'available'` 由 `recordProgress` 自己完成（能写就是能用），不必调本函数。
 *
 * 契约留给 BK-02：重关联服务将来按 `'missing'` 找出「位置还在但文件对不上」的行、
 * 按 `'available'` 排除已被认领的候选——那一批消费面属于 BK-02，本批次只提供写入钩子。
 *
 * `tx` 由调用方的跨表事务传入（REV-01 口径：本层绝不在事务里自开事务）。
 */
export async function markAvailability(
  rootId: string,
  availability: PlaybackProgressAvailability,
  tx: CinemaTx,
): Promise<number> {
  return playbackProgressRepo.markAvailabilityByRoot(rootId, availability, tx);
}

/** 备份导出用（决策 V4）：只带在线那族——本地/下载的版本键在别的设备上指不到任何东西 */
export async function listExportableProgress(): Promise<PlaybackProgressRecord[]> {
  const rows = await playbackProgressRepo.listExportable();
  return rows.filter((row) => row.origin === 'web');
}

/** 本会话 id（用例与日志用：判陈旧是否生效得先知道两行是不是同一会话写的） */
export function currentProgressSession(): string {
  return SESSION_ID;
}

/* ---------- 统一编排入口（HI-03 批次 A，决策 V3） ---------- */

/** 一次采样要落的位置事实（两跳共用） */
export interface ProgressWriteSample {
  positionSec: number;
  durationSec: number;
  finished: boolean;
  /** 采样时刻：两跳的陈旧判定都拿它比，不用落库时刻 */
  takenAt?: number;
}

/**
 * 统一入口的一次输入。
 *
 * 两跳的**身份来源不同**是刻意的（PL-02 批次 C 定案）：版本表吃「采样那一刻绑定的令牌」，
 * 历史吃「`describe()` 的现值」。第 8 集看到一半点第 9 集、旧定时器在切换窗口里又跑一次，
 * 令牌那一跳仍写第 8 集，现值那一跳写第 9 集——本类型把两条来源分开建模，就是为了不许
 * 后来的改动把它们并成一个「当前身份」。
 */
export interface ProgressWriteBundle {
  /** 版本表那一跳：采样时绑定的身份 + 位置；null = 老入口没带令牌，这一跳不跑 */
  version: (PlaybackIdentity & ProgressWriteSample) | null;
  /** 历史那一跳：`describe()` 现值拼出的入参；null = 页面已卸载/切集途中，挡住死实例污染 */
  history: SaveProgressInput | null;
}

/** 编排点能给出的历史结论（外部注入的落法给不出陈旧判定，见 `ProgressWriteOptions.historyHop`） */
export type UnifiedHistoryOutcome = HistorySaveOutcome | 'skipped_privacy' | 'skipped_no_identity' | 'error';

export interface ProgressWriteResult {
  version: RecordProgressOutcome | 'skipped_no_identity' | 'error';
  history: UnifiedHistoryOutcome;
  /**
   * 写库异常的形状。编排点**不外抛**：进度写失败不该变成播放报错（PL-02 决策 U7），
   * 但也不能静默——由调用方决定这一跳的失败是记日志（版本表）还是 Toast（历史）。
   */
  versionError?: AppErrorShape;
  historyError?: AppErrorShape;
}

export interface ProgressWriteOptions {
  /**
   * 历史那一跳的落法。缺省直接走 `historyService`（能报出 `rejected_stale` / `skipped_privacy`）；
   * 播放页注入的是 View 侧策略——PL-01 决策 D4 让本地作品只记 kv 不记 history，
   * 那种落法给不出陈旧结论，所以结论只会有 `written` / `error`。
   */
  historyHop?: (input: SaveProgressInput) => Promise<unknown>;
}

/**
 * 播放上报的唯一编排点：两跳并行、各走各的事务、互不阻断。
 *
 * 并行而不是串行，是因为两跳写的是两张表、没有先后依赖；串行会把「历史写慢」直接变成
 * 「版本进度晚 2s 落库」，而切集/退页时这两跳本来就在同一次 flush 里。
 */
export async function savePlaybackProgress(
  bundle: ProgressWriteBundle,
  opts: ProgressWriteOptions = {},
): Promise<ProgressWriteResult> {
  const versionTask = bundle.version
    ? recordProgress(bundle.version)
        .then((outcome): { outcome: RecordProgressOutcome } => ({ outcome }))
        .catch((e: unknown) => ({ error: toErrorShape(e, 'E_DB') }))
    : Promise.resolve({ outcome: 'skipped_no_identity' as const });
  const historyTask = bundle.history
    ? (opts.historyHop
        ? Promise.resolve(opts.historyHop(bundle.history)).then(() => ({ outcome: 'written' as const }))
        : historyService.saveProgressWithOutcome(bundle.history).then((r) => ({ outcome: r.outcome }))
      ).catch((e: unknown) => ({ error: toErrorShape(e, 'E_DB') }))
    : Promise.resolve({ outcome: 'skipped_no_identity' as const });

  const [version, history] = await Promise.all([versionTask, historyTask]);
  const result: ProgressWriteResult = {
    version: 'outcome' in version ? version.outcome : 'error',
    history: 'outcome' in history ? history.outcome : 'error',
  };
  if ('error' in version) result.versionError = version.error;
  if ('error' in history) result.historyError = history.error;
  return result;
}
