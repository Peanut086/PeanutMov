/**
 * 作品级观看记录投影服务（HI-01，方案 §5.6）
 *
 * 一句话：**历史页问的是「这部作品看到哪」，事实表答的是「这一份看到哪」**。
 * 本服务把后者按作品键折叠成前者，落一张可整表重算的派生表 `workHistory`。
 *
 * 四条纪律，写在这里是因为它们都会被「顺手优化」掉：
 *
 * 1. **投影不是事实源**。`history` 与 `playbackProgress` 继续各自照原样写；本表任何一行
 *    都能由 `rebuild({ force: true })` 从两张事实表重算出来，删表不丢用户数据。
 *    因此它不进备份（换机后由导入的事实行重算），也不作为任何写路径的入参。
 * 2. **聚合键用「折叠手动合并后的根标题」**（决策 W1），与搜索归组、下载记录分组、
 *    片头标记同一口径：季号在洗根时已被剥净，所以《士兵突击》与《士兵突击 第二季》
 *    是同一张卡；跨源换线路换条目也是同一张卡。认不出根的条目（`m:<mediaId>` 那族键）
 *    退回自成一张卡，不与任何标题相认。
 * 3. **写穿是「按账本重算这一组」，不是「把新行盖到卡上」**。卡行带 `historyIds` / `showKeys`
 *    两本账，写穿时把账上的事实行读回来 + 本次新行一起做汇总。这样写穿与重建走同一段代码，
 *    两边结论必然一致（用例里那条不变量就是这个），也不会出现「增量算歪了只能等重建」。
 * 4. **写穿失败不许挡播放**。与 PL-02 决策 U7 同一条：投影少刷一次只是历史页晚一步，
 *    播放报错是事故。所有写穿入口都 `catch` 掉只记日志。
 */
import { withTx } from '@/db/index';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { KV_KEY_HI_WORK_HISTORY_REBUILT } from '@/db/kvKeys';
import { appEvents } from '@/services/events';
import { localEpisodeInfoOf } from '@/services/localEpisodeKey';
import { mediaMergeService } from '@/services/mediaMerge';
import { resolveMergeRoot } from '@/services/searchAggregate';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { EPISODE_ANY, showRefOf } from '@/services/skipProjection';
import { dirOfPath } from '@/shared/localPaths';
import { logger } from '@/shared/logger';
import type {
  HistoryRecord,
  PlaybackProgressRecord,
  WorkHistoryNav,
  WorkHistoryRecord,
} from '@/types';

/**
 * 一条事实。两张事实表的字段名不同，但投影只关心这几格，故先归一：
 * `version` 标记用来打破同刻平局（决策：平局时版本行胜过历史行——它是更近、更准的那次采样）。
 */
interface Fact {
  /** 组内去重身份：写穿时同一行会从「本次新行」和「账本读回」两头各进来一次 */
  key: string;
  workKey: string;
  showKey: string;
  season: number | null;
  episodeNumber: number;
  positionSec: number;
  durationSec: number;
  finished: boolean;
  title: string | null;
  posterUrl: string | null;
  nav: WorkHistoryNav | null;
  /** 账本用：来自 `history` 的行带上它的主键，版本行没有 */
  historyId: string | null;
  version: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 认不出根标题的作品键（`m:<mediaId>` 那族）自成一卡时用的命名空间前缀 */
const ORPHAN_PREFIX = '~';

/**
 * 从作品键取出用于聚合的根标题。
 *
 * `showRefOf` 的键形如 `s:<根>#<季号>` / `x:<根>` / `m:<mediaId>`。季号在最后一个 `#` 之后
 * 而不是第一个：根标题本身带 `#` 的片子存在（少数源会写「片名 #1」），按第一个切会把两部并成一部。
 */
function rootOfShowKey(showKey: string): string | null {
  if (showKey.startsWith('s:')) {
    const at = showKey.lastIndexOf('#');
    return at > 2 ? showKey.slice(2, at) : showKey.slice(2);
  }
  if (showKey.startsWith('x:')) return showKey.slice(2) || null;
  return null;
}

/** 作品主键（决策 W1）：折叠手动合并后的根标题；认不出根就自成一张卡 */
export function workKeyOf(showKey: string, mergeTable: Record<string, string> = {}): string {
  const root = rootOfShowKey(showKey);
  if (!root) return `${ORPHAN_PREFIX}${showKey}`;
  return resolveMergeRoot(root, mergeTable);
}

function mergeTable(): Record<string, string> {
  return mediaMergeService.table.value;
}

/** 与 `historyService.saveProgress` 同一条收敛：位置不过分就照实，完播则归零从头 */
function progressOf(positionSec: number, durationSec: number, finished: boolean): number {
  if (finished) return 1;
  if (!(durationSec > 0)) return 0;
  return Math.min(1, Math.max(0, positionSec / durationSec));
}

function positionForCard(finished: boolean, positionSec: number): number {
  return finished ? 0 : positionSec;
}

/** 一条 `history` 行 → 事实。缺时长/位置的行不进投影（它们连进度都画不出来） */
function factFromHistory(record: HistoryRecord): Fact | null {
  if (!Number.isFinite(record.durationSec) || record.durationSec <= 0) return null;
  if (!Number.isFinite(record.positionSec) || record.positionSec < 0) return null;
  const ref = showRefOf(record.title, record.mediaId);
  const nav: WorkHistoryNav = {
    origin: 'web',
    sourceId: record.sourceId,
    mediaId: record.mediaId,
    episodeId: record.episodeId ?? null,
    lineId: record.lineId ?? null,
    taskId: null,
    fileId: null,
  };
  return {
    key: `h:${record.id}`,
    workKey: workKeyOf(ref.showKey, mergeTable()),
    showKey: ref.showKey,
    season: ref.season,
    episodeNumber: record.episodeNumber ?? EPISODE_ANY,
    positionSec: record.positionSec,
    durationSec: record.durationSec,
    finished: record.finished,
    title: record.title || null,
    posterUrl: record.posterUrl || null,
    nav,
    historyId: record.id,
    version: false,
    createdAt: record.createdAt || record.updatedAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * 本地片库那一族的重播线索。
 *
 * `playbackProgress` 的本地行只存到 `fileId`（版本身份），而播放页要的是「作品 + 集」
 * （`?work=&ep=&file=`）。这里从文件行反推：条目所在目录派生 `workId`（与片库投影同一个
 * 算子），集号走 `localEpisodeInfoOf`（含用户的解析修正），因此版本换人、目录改名都不会
 * 把线索指到一个不存在的集上——推不出来就返回 null，卡片退成「只展示进度，不给起播」。
 */
async function localNavOf(row: PlaybackProgressRecord): Promise<WorkHistoryNav | null> {
  if (!row.fileId) return null;
  const entry = await localFileRepo.get(row.fileId);
  if (!entry) return null;
  const override = await localParseOverrideRepo.get(row.fileId);
  const info = localEpisodeInfoOf(entry, override ?? null);
  return {
    origin: 'local',
    sourceId: null,
    mediaId: localWorkIdOf(entry.rootId, dirOfPath(entry.relativePath)),
    episodeId: info.episodeKey,
    lineId: 'local',
    taskId: null,
    fileId: row.fileId,
  };
}

/** 一条版本行 → 事实。本地族的重播线索要回查片库文件行，故整体是异步 */
async function factFromVersion(row: PlaybackProgressRecord): Promise<Fact | null> {
  if (!Number.isFinite(row.durationSec) || row.durationSec <= 0) return null;
  if (!Number.isFinite(row.positionSec) || row.positionSec < 0) return null;
  const nav: WorkHistoryNav | null = row.origin === 'local'
    ? await localNavOf(row)
    : {
      origin: row.origin,
      sourceId: row.sourceId,
      mediaId: row.mediaId,
      episodeId: row.episodeId,
      lineId: row.lineId,
      taskId: row.taskId,
      fileId: row.fileId,
    };
  return {
    key: `v:${row.id}`,
    workKey: workKeyOf(row.showKey, mergeTable()),
    showKey: row.showKey,
    season: row.season,
    episodeNumber: row.episodeNumber,
    positionSec: row.positionSec,
    durationSec: row.durationSec,
    finished: row.finished,
    title: row.title,
    posterUrl: null,
    nav,
    historyId: null,
    version: true,
    createdAt: row.createdAt || row.updatedAt,
    updatedAt: row.updatedAt,
  };
}

/** 同刻平局：版本行优先（它是实际播放写回的那一次采样，历史行可能来自补建/导入） */
function newer(a: Fact, b: Fact): number {
  return b.updatedAt - a.updatedAt || Number(b.version) - Number(a.version);
}

/**
 * 组内定序。`newer` 之外再补一刀字面序，因为写穿与重建喂进来的数组顺序不同
 * （写穿以本次那行开头，重建按表顺序）：顺序不稳会让「封面取哪一行」和两本账的排列
 * 在两条路径上不一致，那条「写穿后 == 重建后」的不变量就会假阴性。
 */
function orderFacts(facts: Fact[]): Fact[] {
  const unique = new Map<string, Fact>();
  for (const fact of facts) unique.set(fact.key, fact);
  return [...unique.values()].sort((a, b) => newer(a, b)
    || (a.historyId ?? a.showKey).localeCompare(b.historyId ?? b.showKey));
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/**
 * 一组事实 → 一张卡（四字段：最近季集、最近版本线索、进度、更新时间）。
 *
 * 最近的那一行**整体**胜出，季集/进度/线索三格同源，绝不出现「进度取 A 源、起播线索取 B 源」
 * 这种点了播到别部片子的组合。`historyIds` / `showKeys` 两本账则收全组，供整组删除与展开。
 */
function rollupGroup(facts: Fact[]): WorkHistoryRecord | null {
  if (facts.length === 0) return null;
  const sorted = orderFacts(facts);
  const winner = sorted[0]!;
  const posterUrl = sorted.find((fact) => fact.posterUrl)?.posterUrl ?? null;
  const title = winner.title ?? sorted.find((fact) => fact.title)?.title ?? null;
  const now = Date.now();
  return {
    id: winner.workKey,
    title,
    posterUrl,
    season: winner.season,
    episodeNumber: winner.episodeNumber,
    nav: winner.nav,
    positionSec: positionForCard(winner.finished, winner.positionSec),
    durationSec: winner.durationSec,
    progress: progressOf(winner.positionSec, winner.durationSec, winner.finished),
    finished: winner.finished,
    historyIds: sorted.map((fact) => fact.historyId).filter((id): id is string => !!id).sort(),
    showKeys: dedupe(sorted.map((fact) => fact.showKey)).sort(),
    createdAt: Math.min(...facts.map((fact) => fact.createdAt || now)),
    updatedAt: Math.max(...facts.map((fact) => fact.updatedAt || 0)),
  };
}

/** 全部事实按作品键分组汇总（重建的主干，也是写穿复用的那段） */
function rollup(facts: Fact[]): WorkHistoryRecord[] {
  const groups = new Map<string, Fact[]>();
  for (const fact of facts) {
    const bucket = groups.get(fact.workKey);
    if (bucket) bucket.push(fact);
    else groups.set(fact.workKey, [fact]);
  }
  return [...groups.values()]
    .map(rollupGroup)
    .filter((card): card is WorkHistoryRecord => card !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 两张事实表的全量读数 → 事实清单，顺带报出「事实面最新时刻」。
 *
 * 都受各自上限兜底（`HISTORY_MAX` / `PLAYBACK_PROGRESS_MAX`），只在重建时整表读；
 * 本地族要回查文件行所以逐行 await，不在 `Promise.all` 里开岔——同一轮的读序会影响账本排列。
 */
async function loadAllFacts(): Promise<{ facts: Fact[]; newest: number; scanned: number }> {
  const [histories, versions] = await Promise.all([
    historyRepo.listAllRaw(),
    playbackProgressRepo.listAllForRollup(),
  ]);
  const facts: Fact[] = [];
  for (const record of histories) {
    const fact = factFromHistory(record);
    if (fact) facts.push(fact);
  }
  for (const row of versions) {
    const fact = await factFromVersion(row);
    if (fact) facts.push(fact);
  }
  const newest = Math.max(
    0,
    ...histories.map((record) => record.updatedAt || 0),
    ...versions.map((row) => row.updatedAt || 0),
  );
  return { facts, newest, scanned: histories.length + versions.length };
}

export interface WorkProjectionReport {
  scanned: number;
  written: number;
  skipped: number;
}

/**
 * 整表重算（决策 W2 的「强制重建」）。
 *
 * 不在迁移里做（升级规则：`versionchange` 里不读业务数据），开机补建见 `bootstrap.ts` 的
 * `initWorkHistoryProjection`，且排在 PL-02 那道补建之后——版本表还没长出来就先折，投影只能
 * 按 `history` 算，那正是补建要消除的差距。
 *
 * 幂等两层：kv 标记决定这轮值不值得扫（事实面没有更新的行就整段跳过），重算本身决定每张卡
 * 写什么。标记被清、备份刚导完、几个入口撞在一起，最多白跑一遍——`saveMany` 是覆盖写。
 */
export async function rebuild(options: { force?: boolean } = {}): Promise<WorkProjectionReport> {
  const { facts, newest, scanned } = await loadAllFacts();
  const marker = await kvRepo.get<number>(KV_KEY_HI_WORK_HISTORY_REBUILT);
  const staleMarker = typeof marker !== 'number' || !Number.isFinite(marker);
  if (!options.force && !staleMarker && marker >= newest) {
    return { scanned, written: 0, skipped: scanned };
  }
  const cards = rollup(facts);
  await workHistoryRepo.clear();
  await workHistoryRepo.saveMany(cards);
  await kvRepo.set(KV_KEY_HI_WORK_HISTORY_REBUILT, newest);
  appEvents.emit('work-history:changed', { workId: null });
  logger.scope('workHistory').info('作品级投影重建', {
    scanned,
    cards: cards.length,
    forced: options.force === true,
  });
  return { scanned, written: cards.length, skipped: 0 };
}

/** 组内去重身份用的前缀，避免与 `~` 开头的孤儿卡撞键 */
function workKeyOfRecord(record: HistoryRecord, table: Record<string, string>): string {
  return workKeyOf(showRefOf(record.title, record.mediaId).showKey, table);
}

/**
 * 按账本读回一组事实（写穿与「删一条重算」共用）。
 *
 * `skipKey` 用来剔掉刚被删掉的那行；`onlyWorkKey` 保证账本里的作品键若已因合并/拆分改属
 * 别处，不会被算到这张卡头上——那种行留给下一次重建归位，这里宁可少算不多算。
 */
async function loadGroupFacts(
  workKey: string,
  card: WorkHistoryRecord | null,
  extra?: Fact,
  skipKey?: string,
): Promise<Fact[]> {
  const historyIds = dedupe([...(card?.historyIds ?? []), ...(extra?.historyId ? [extra.historyId] : [])])
    .filter((id) => `h:${id}` !== skipKey);
  const showKeys = dedupe([...(card?.showKeys ?? []), ...(extra ? [extra.showKey] : [])]);
  const [historyRows, versionGroups] = await Promise.all([
    Promise.all(historyIds.map((id) => historyRepo.get(id))),
    Promise.all(showKeys.map((key) => playbackProgressRepo.listByShow(key))),
  ]);
  const facts: Fact[] = [];
  if (extra && extra.key !== skipKey && extra.workKey === workKey) facts.push(extra);
  for (const row of historyRows) {
    const fact = row ? factFromHistory(row) : null;
    if (fact && fact.workKey === workKey && fact.key !== skipKey) facts.push(fact);
  }
  for (const group of versionGroups) {
    for (const row of group) {
      const fact = await factFromVersion(row);
      if (fact && fact.workKey === workKey && fact.key !== skipKey) facts.push(fact);
    }
  }
  return facts;
}

/**
 * 写穿（决策 W2/W3）：一条事实行落库后，按账本把那一组重算一遍。
 *
 * 读的是卡上两本账指到的事实行 + 本次这行，与全表重算共用 `rollupGroup`，所以两条路径的结论
 * 在正常情况下逐字段相同（用例钉的就是这条不变量）。两本账**只增不减**：账本里指不到的行
 * （被上限淘汰、被别的入口删了）照样留着，因为账本是整组删除与展开的依据——少记一格就会留下
 * 幽灵事实行，多记一格只是删一个不存在的键。偏差由下一次重建对平。
 */
async function writeThrough(fact: Fact): Promise<void> {
  const existing = await workHistoryRepo.get(fact.workKey);
  const facts = await loadGroupFacts(fact.workKey, existing, fact);
  const card = rollupGroup(facts);
  if (!card) return;
  const withLedgers = existing
    ? {
      ...card,
      historyIds: dedupe([...existing.historyIds, ...card.historyIds]).sort(),
      showKeys: dedupe([...existing.showKeys, ...card.showKeys]).sort(),
    }
    : card;
  await workHistoryRepo.putKeepNewer(withLedgers);
  appEvents.emit('work-history:changed', { workId: card.id });
}

/**
 * 删掉一条历史后重算那张卡（`historyService.remove` 的写穿面）。
 *
 * 走覆盖写而不是 `putKeepNewer`：删掉最新那行之后，卡的 `updatedAt` 必然**变小**，
 * 陈旧闸门会把这种回退判成旧读数拒掉，卡片就永远停在「已经删掉的那一集」。
 * 组里一行不剩时整张卡删掉——事实表里它已经什么都没有了。
 */
export async function dropHistoryRecord(record: HistoryRecord): Promise<void> {
  try {
    const workKey = workKeyOfRecord(record, mergeTable());
    const existing = await workHistoryRepo.get(workKey);
    if (!existing) return;
    const facts = await loadGroupFacts(workKey, existing, undefined, `h:${record.id}`);
    const card = rollupGroup(facts);
    if (card) {
      await workHistoryRepo.saveMany([{
        ...card,
        historyIds: dedupe([...existing.historyIds, ...card.historyIds].filter((id) => id !== record.id)).sort(),
      }]);
    } else {
      await workHistoryRepo.remove(workKey);
    }
    appEvents.emit('work-history:changed', { workId: workKey });
  } catch (e) {
    logger.scope('workHistory').warn('作品级投影重算失败（删历史）', toErrorText(e));
  }
}

/** 写穿入口之一：`historyService` 落库后调用。失败只记日志，绝不冒泡到播放链路 */
export async function touchHistoryRecord(record: HistoryRecord): Promise<void> {
  try {
    const fact = factFromHistory(record);
    if (fact) await writeThrough(fact);
  } catch (e) {
    logger.scope('workHistory').warn('作品级投影写穿失败（历史）', toErrorText(e));
  }
}

/** 写穿入口之二：`playbackProgressService.recordProgress` 落库后调用 */
export async function touchVersionProgress(row: PlaybackProgressRecord): Promise<void> {
  try {
    const fact = await factFromVersion(row);
    if (fact) await writeThrough(fact);
  } catch (e) {
    logger.scope('workHistory').warn('作品级投影写穿失败（版本）', toErrorText(e));
  }
}

/** 界面读的那一面：全部作品卡，最近看的在前 */
export function listWorks(): Promise<WorkHistoryRecord[]> {
  return workHistoryRepo.listByUpdated();
}

/** 展开「各源进度」用（决策 W6）：实时读事实行，不读卡里固化的摘要 */
export async function listSourcesOfWork(workId: string): Promise<HistoryRecord[]> {
  const card = await workHistoryRepo.get(workId);
  if (!card || card.historyIds.length === 0) return [];
  const rows = await Promise.all(card.historyIds.map((id) => historyRepo.get(id)));
  return rows
    .filter((row): row is HistoryRecord => row !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 一次整组删除的可撤销内容：三张表各存自己那部分原样 */
export interface WorkHistorySnapshot {
  card: WorkHistoryRecord;
  histories: HistoryRecord[];
  progresses: PlaybackProgressRecord[];
}

/**
 * 整组移除（决策 W4）：卡 + `history` 行 + `playbackProgress` 行同轮清账。
 *
 * 只按账本点删，不按标题重扫——「这部作品还有哪些行」以卡记账那一刻为准，否则并组期间
 * 新写进来的行会被判成「不属于这组」而留下幽灵卡。返回的快照供撤销整组写回（W4 后半句）。
 */
export async function removeWorks(workIds: readonly string[]): Promise<WorkHistorySnapshot[]> {
  if (workIds.length === 0) return [];
  const cards = await workHistoryRepo.listByIds([...workIds]);
  const snapshots: WorkHistorySnapshot[] = [];
  for (const card of cards) {
    const histories = await Promise.all(card.historyIds.map((id) => historyRepo.get(id)));
    const grouped = await Promise.all(card.showKeys.map((key) => playbackProgressRepo.listByShow(key)));
    snapshots.push({
      card,
      histories: histories.filter((row): row is HistoryRecord => row !== null),
      progresses: grouped.flat(),
    });
  }
  await withTx(['history', 'playbackProgress', 'workHistory'], 'readwrite', async (tx) => {
    for (const snapshot of snapshots) {
      await historyRepo.removeMany(snapshot.histories.map((record) => record.id), tx);
      await playbackProgressRepo.removeMany(snapshot.progresses.map((row) => row.id), tx);
      await workHistoryRepo.remove(snapshot.card.id, tx);
    }
  });
  appEvents.emit('work-history:changed', { workId: null });
  // 整组删除同时清了 `history` 行：不补发这一条，首页「继续观看」与详情页会留着已删的记录
  appEvents.emit('history:changed', { id: null });
  return snapshots;
}

/**
 * 撤销整组写回（决策 W4）：三张表按快照原样放回，同一个事务。
 *
 * 用 `saveMany` 而不是 `saveProgress` / `putGuarded`：撤销是用户明确动作，以手里那行为准，
 * 既不重算进度也不判陈旧——刚删完可能有别的写把 `updatedAt` 推后了，走闸门会把这一批拒掉。
 * 卡走 `putKeepNewer` 之外的整表覆盖同样没必要：删的时候是连卡一起清的，写回直接落。
 */
export async function restoreWorks(snapshots: readonly WorkHistorySnapshot[]): Promise<void> {
  if (snapshots.length === 0) return;
  await withTx(['history', 'playbackProgress', 'workHistory'], 'readwrite', async (tx) => {
    for (const snapshot of snapshots) {
      if (snapshot.histories.length > 0) await historyRepo.saveMany(snapshot.histories, tx);
      if (snapshot.progresses.length > 0) await playbackProgressRepo.saveMany(snapshot.progresses, tx);
      await workHistoryRepo.saveMany([snapshot.card], tx);
    }
  });
  appEvents.emit('work-history:changed', { workId: null });
  // 撤销同样是把 `history` 行原样放回，读那张表的界面都要跟着重读
  appEvents.emit('history:changed', { id: null });
}

/** 清空整张投影（`resetAllData` 与「清空历史」的第三面） */
export async function clearAllWorks(): Promise<void> {
  await workHistoryRepo.clear();
  await kvRepo.delete(KV_KEY_HI_WORK_HISTORY_REBUILT);
  appEvents.emit('work-history:changed', { workId: null });
}

function toErrorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const workHistoryService = {
  listWorks,
  listSourcesOfWork,
  dropHistoryRecord,
  rebuild,
  touchHistoryRecord,
  touchVersionProgress,
  removeWorks,
  restoreWorks,
  clearAllWorks,
  /** 计数与清表只在用例、诊断页与 `resetAllData` 用（HI-01 规矩：派生表不参与业务判断） */
  count: () => workHistoryRepo.count(),
  clear: () => workHistoryRepo.clear(),
};
