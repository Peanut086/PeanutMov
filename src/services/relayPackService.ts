/**
 * 观影片段接力包（F06）
 *
 * 三条链路都在这里：本机读数 → 白名单文档、文档 → 文件/分享/剪贴板、别人的文档 → 匹配本机作品
 * → 用户确认后写收藏/片单/续播位置。
 *
 * 四条纪律，每条都对应一个具体的坑：
 *
 * 1. **成文只走 `buildRelayPack`**。导出侧不展开任何本机行（`...record` 会把 `sourceId`、
 *    `lineId`、`posterUrl` 一起带出去），而是逐字段白名单取那九格；导入侧同一份构造函数再过一遍，
 *    所以「对方文件里多出来的格子」进不了库。隐私不是靠记得删字段，是靠压根不抄字段。
 * 2. **本机身份不出门，也不冒充进门**。接力包没有 `sourceId`/`mediaId`，因此导入必须靠
 *    「标题 + 年份 + 季号」现认（复用 `showIdentityOf` 与跨源匹配那套判据），认出来的 id 是
 *    **本机表里的**，不是文件里的——这样写进去的续播位置才指向真能播的那一条。
 * 3. **默认不动本机已有的东西**。片单只新建不改写既有单（重名自动加后缀），续播位置默认不写，
 *    即写了也只补空（本机看得更多就不覆盖），除非用户显式勾选覆盖。
 * 4. **一次导入的失败是逐条记账的**，不是整批抛错：片单满了、收藏缺 id、隐私模式挡写，
 *    都要在最后念成一句人话，且不能因为第 7 条失败就把前 6 条回滚成没写。
 */
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { isCastShareAvailable, shareFile } from '@/native/castPlugin';
import { ensureDir, isFsAvailable, writeTextFile } from '@/native/fs';
import { lookupAliases } from '@/services/aliasService';
import { decryptBackupText, encryptBackupText, parseEnvelope } from '@/services/backupEncryption';
import { collectionService } from '@/services/collectionService';
import { favoriteService } from '@/services/favoriteService';
import { historyService } from '@/services/historyService';
import { decodeShareCode, looksLikeShareCode } from '@/services/shareCodeService';
import { settingsService } from '@/services/settingsService';
import { showIdentityOf } from '@/services/searchAggregate';
import { COLLECTION_NAME_MAX_LENGTH, RELAY_COLLECTIONS_MAX, RELAY_ITEMS_MAX } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { historyIdOf } from '@/shared/id';
import { logger } from '@/shared/logger';
import {
  buildRelayPack,
  parseRelayInput,
  sanitizeRelayText,
  serializeRelayPack,
  type RelayDropStat,
  type RelayItem,
  type RelayPack,
  type RelayParseFailure,
  type RelaySourceHint,
} from '@/shared/relayPack';
import { formatDateStamp } from '@/shared/time';
import type { MediaType } from '@/types';

/** 候选池里一条本机作品。`sourceId`/`mediaId` 为 null 表示认得出片名但给不出起播身份 */
export interface RelayCandidate {
  kind: 'history' | 'favorite' | 'collection-item' | 'local-work';
  title: string;
  year: number | null;
  season: number | null;
  root: string;
  crossSeason: boolean;
  sourceId: string | null;
  mediaId: string | null;
  episodeId: string | null;
  episodeNumber: number | null;
  posterUrl: string | null;
  type: MediaType;
  /** 本机已看到哪（秒）；null = 本机没记过这条 */
  localPositionSec: number | null;
}

export interface RelayCandidatePool {
  candidates: RelayCandidate[];
  /** 本地片库只扫了前 N 行就触顶：预览要说得出「没看完全部」 */
  localScanTruncated: boolean;
}

/** 一条接力作品在本机的落位结论 */
export interface RelayPlanEntry {
  item: RelayItem;
  /** 最匹配的那条；null = 待匹配 */
  candidate: RelayCandidate | null;
  /** 其余同样及格的候选数（界面念「还有 2 个可选」，不自动替用户挑第二档） */
  alternates: number;
}

export interface RelayPlan {
  entries: RelayPlanEntry[];
  unmatched: RelayItem[];
}

export interface RelayApplyOptions {
  /** 把认得出在线身份的条目加进收藏 */
  addFavorites: boolean;
  /** 零散条目落到哪张片单：null = 不写片单 */
  itemCollection: { mode: 'new'; name: string } | { mode: 'existing'; id: string } | null;
  /** 对方带来的片单是否另建新单（永不改写本机已有单的内容） */
  recreateCollections: boolean;
  /** 写入续播位置（会把作品带进观看历史，故默认关） */
  writeProgress: boolean;
  /** 允许覆盖本机更靠前的位置 */
  overwriteProgress: boolean;
}

export interface RelayApplyResult {
  favoritesAdded: number;
  /** 本来就在收藏里（`favoriteService.add` 幂等返回旧行），不能算「新增」 */
  favoritesExisting: number;
  /** 认不出在线身份（缺 `sourceId`/`mediaId`）而没法收藏 */
  favoritesSkipped: number;
  collectionId: string | null;
  collectionItemsAdded: number;
  createdCollections: number;
  progressWritten: number;
  progressSkipped: number;
  /** 隐私模式（暂停记录历史）挡下的写入数，界面要单独念 */
  privacyPaused: boolean;
  unmatched: RelayItem[];
  errors: string[];
}

export interface RelayDraftOptions {
  includeFavorites: boolean;
  includeHistory: boolean;
  /** 取最近多少条历史；受 `RELAY_ITEMS_MAX` 二次封顶 */
  historyLimit?: number;
  collectionIds: string[];
  sourceHints?: RelaySourceHint[];
}

export type RelayResolveResult =
  | { ok: true; pack: RelayPack; dropped: RelayDropStat; form: 'file' | 'code'; legacy: boolean }
  | { ok: false; reason: RelayParseFailure; message: string };

export interface RelayExportOutcome {
  ok: boolean;
  fileName: string;
  path: string | null;
  /** 文档正文（明文或加密外壳），复制与调试用 */
  text: string;
  message?: string;
}

const DEFAULT_HISTORY_LIMIT = 30;
/** 本地片库候选的扫描上限：接力是人工逐条确认的界面，扫两万部目录没有意义，触顶即如实说明 */
const LOCAL_WORKS_SCAN_LIMIT = 2_000;
/** 位置太短不值得当「续播起点」写进历史：与播放侧「刚开头就当没看过」同一档直觉 */
const MIN_RESUME_SEC = 30;
const ALIAS_LOOKUP_LIMIT = 4;
const RELAY_DIR = 'relay';

function reasonOf(e: unknown): string {
  if (e instanceof AppError) return e.message;
  return (e as Error)?.message ?? '未知错误';
}

/**
 * 草稿里「同一部作品」的键：根标题 + 季号，跨季打包写法（`1-5季`）另占一格。
 *
 * 跨季那一格不能和单季的它并成一条——两格的集号不可比，导进去也认不出本机作品，
 * 合成一格只会让其中一部的标题与位置凭空消失。
 */
function draftKeyOf(identity: { root: string; season: number | null; crossSeason: boolean }): string {
  return `${identity.root}#${String(identity.season ?? 0)}${identity.crossSeason ? '~cross' : ''}`;
}

/* ---------- 导出侧：本机读数 → 白名单文档 ---------- */

/** 历史行 + 收藏 + 片单条目 → 一部作品的接力条目（同一根标题只出一格，取信息最全的那份） */
function mergeDraftItem(acc: Map<string, Partial<RelayItem>>, key: string, next: Partial<RelayItem>): void {
  const prev = acc.get(key);
  if (!prev) {
    acc.set(key, { ...next });
    return;
  }
  acc.set(key, {
    title: prev.title ?? next.title,
    year: prev.year ?? next.year,
    season: prev.season ?? next.season,
    type: prev.type && prev.type !== 'other' ? prev.type : next.type ?? prev.type,
    episodeNumber: prev.episodeNumber ?? next.episodeNumber,
    positionSec: prev.positionSec ?? next.positionSec,
    durationSec: prev.durationSec ?? next.durationSec,
    finished: (prev.finished ?? false) || (next.finished ?? false),
    note: prev.note ?? next.note,
  });
}

/**
 * 按用户选的口径攒一份接力草稿。
 *
 * 三张表各读一次（历史 500 条、收藏与片单条目都有上限），不逐条点查；
 * 键用根标题 + 季号，所以「收藏里一部 + 历史里同一部」只会出一格，而不是两格重复。
 */
export async function collectRelayDraft(opts: RelayDraftOptions): Promise<{ pack: RelayPack; dropped: RelayDropStat }> {
  const [historyRows, favoriteRows, allCollections, itemRows] = await Promise.all([
    historyRepo.listAllRaw(),
    favoriteRepo.listAll(),
    collectionService.list(),
    collectionService.allItems(),
  ]);
  const wanted = new Set(opts.collectionIds);
  const byWork = new Map<string, Partial<RelayItem>>();

  if (opts.includeFavorites) {
    const historyById = new Map(historyRows.map((row) => [row.id, row]));
    for (const favorite of favoriteRows) {
      const identity = showIdentityOf(favorite.title);
      if (!identity.root) continue;
      const record = historyById.get(historyIdOf(favorite.sourceId, favorite.mediaId));
      mergeDraftItem(byWork, draftKeyOf(identity), {
        title: favorite.title,
        year: favorite.year,
        season: identity.season,
        type: favorite.type,
        episodeNumber: record?.episodeNumber ?? null,
        positionSec: record && !record.finished ? record.positionSec : null,
        durationSec: record?.durationSec ?? null,
        finished: record?.finished ?? false,
        note: null,
      });
    }
  }

  if (opts.includeHistory) {
    const limit = Math.max(0, Math.min(opts.historyLimit ?? DEFAULT_HISTORY_LIMIT, RELAY_ITEMS_MAX));
    const recent = [...historyRows]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, limit);
    for (const record of recent) {
      const identity = showIdentityOf(record.title);
      if (!identity.root) continue;
      mergeDraftItem(byWork, draftKeyOf(identity), {
        title: record.title,
        year: record.mediaSnapshot?.year ?? null,
        season: identity.season,
        type: record.mediaSnapshot?.type ?? 'other',
        episodeNumber: record.episodeNumber,
        positionSec: record.finished ? null : record.positionSec,
        durationSec: record.durationSec,
        finished: record.finished,
        note: null,
      });
    }
  }

  const collections = allCollections
    .filter((collection) => wanted.has(collection.id))
    .map((collection) => ({
      name: collection.name,
      note: collection.note,
      items: itemRows
        .filter((row) => row.collectionId === collection.id)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((row) => ({ title: row.title, year: row.year, note: row.note })),
    }));

  const items = [...byWork.values()].filter((item): item is RelayItem => Boolean(item.title));
  return buildRelayPack({ items, collections, sourceHints: opts.sourceHints ?? [] });
}

/* ---------- 导出侧：文档 → 文件 / 分享 / 剪贴板 ---------- */

function downloadText(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  // 立刻 revoke 会让部分 WebView 取消下载，留一个宏任务（同明信片导出）
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
/**
 * 导出接力包：原生落私有目录 `relay/` 后交给分享面板，Web 退回浏览器下载。
 *
 * 分享失败不改写「文件已落盘」这个事实（与备份同一口径：用户在系统面板按返回是常态），
 * 所以 `path` 照实回，`message` 说的是分享那一步。
 */
export async function exportRelayPack(
  pack: RelayPack,
  opts: { password?: string; share?: boolean } = {},
): Promise<RelayExportOutcome> {
  const plain = serializeRelayPack(pack);
  const password = opts.password?.trim() ?? '';
  const encrypted = password.length > 0;
  let text = plain;
  if (encrypted) {
    try {
      text = await encryptBackupText(plain, { password });
    } catch (e) {
      // 密码不合规格（太短）时不返回正文字段：调用方拿不到明文，也就无从误发
      return { ok: false, fileName: '', path: null, text: '', message: `没能加密：${reasonOf(e)}` };
    }
  }
  const fileName = `peanutmov-relay-${formatDateStamp()}${encrypted ? '.enc' : ''}.json`;
  const path = `${RELAY_DIR}/${fileName}`;

  if (!isFsAvailable()) {
    try {
      downloadText(text, fileName);
      return { ok: true, fileName, path: null, text };
    } catch (e) {
      return { ok: false, fileName, path: null, text, message: `浏览器没能保存：${reasonOf(e)}` };
    }
  }
  try {
    await ensureDir(RELAY_DIR);
    await writeTextFile(path, text);
  } catch (e) {
    return { ok: false, fileName, path: null, text, message: `没能写到本机：${reasonOf(e)}` };
  }
  if (opts.share === false) return { ok: true, fileName, path, text };
  try {
    if (!(await isCastShareAvailable())) {
      return { ok: false, fileName, path, text, message: '文件已写到本机，但这台机器没有分享面板' };
    }
    await shareFile({ path, mime: 'application/json', title: 'PeanutMov 接力包' });
    return { ok: true, fileName, path, text };
  } catch (e) {
    return { ok: false, fileName, path, text, message: `分享没走通：${reasonOf(e)}` };
  }
}

/** 复制接力码（文本形态）：非安全上下文里 `navigator.clipboard` 是 undefined，先判再调 */
export async function copyTextToClipboard(text: string): Promise<{ ok: boolean; message: string }> {
  const clipboard = navigator.clipboard;
  if (!clipboard) return { ok: false, message: '这台机器没给剪贴板权限，改用「导出接力包文件」' };
  try {
    await clipboard.writeText(text);
    return { ok: true, message: '已复制到剪贴板' };
  } catch (e) {
    return { ok: false, message: `复制失败：${reasonOf(e)}` };
  }
}

/* ---------- 导入侧：文本 / 文件 / 加密外壳 → 文档 ---------- */

/** 读文件正文（Web 与 WebView 的 `<input type=file>` 都给得出 `File`） */
export async function readRelayFile(file: File): Promise<string> {
  if (file.size === 0) throw new AppError('E_INVALID_INPUT', '接力包文件是空的');
  if (file.size > 8 * 1024 * 1024) throw new AppError('E_INVALID_INPUT', '接力包文件超过 8MB，不像是一份接力包');
  return file.text();
}

/** 旧版本观影口令 → 一格接力条目（口令本身只有片名/年份/集号/位置，够续上就够了） */
function packFromShareCodes(text: string): { pack: RelayPack; dropped: RelayDropStat } | null {
  if (!looksLikeShareCode(text)) return null;
  const payload = decodeShareCode(text);
  if (!payload) return null;
  const { season } = showIdentityOf(payload.title);
  return buildRelayPack({
    items: [
      {
        title: payload.title,
        year: payload.year,
        season,
        type: 'other',
        episodeNumber: payload.episodeNumber,
        positionSec: payload.positionSec,
        durationSec: null,
        finished: false,
        note: '来自观影口令',
      },
    ],
  });
}

/**
 * 文本 → 可导入的接力包。明文/接力码/观影口令/加密外壳四种输入都从这里进。
 *
 * 解密失败与「不是接力包」分两个结论：密码错误必须说「密码错误或文件已损坏」
 * （沿用备份那套不泄漏密文细节的口径），格式不对则说清是哪儿不对。
 */
export async function resolveRelayText(text: string, password?: string): Promise<RelayResolveResult> {
  const source = typeof text === 'string' ? text.trim() : '';
  if (!source) return { ok: false, reason: 'empty', message: '没有内容，先选个文件或粘一段接力码' };

  let body = source;
  const envelope = source.startsWith('{') ? parseEnvelope(source) : null;
  if (envelope) {
    const pwd = password?.trim() ?? '';
    if (!pwd) return { ok: false, reason: 'encrypted', message: '这是一份加密接力包，请输入密码后导入' };
    try {
      body = await decryptBackupText(source, pwd);
    } catch (e) {
      return { ok: false, reason: 'encrypted', message: reasonOf(e) };
    }
  }

  const parsed = parseRelayInput(body);
  if (parsed.ok) return { ok: true, pack: parsed.pack, dropped: parsed.dropped, form: parsed.form, legacy: false };
  if (body !== source || parsed.reason !== 'not-relay') return parsed;

  const fromCode = packFromShareCodes(body);
  if (fromCode) {
    return { ok: true, pack: fromCode.pack, dropped: fromCode.dropped, form: 'code', legacy: true };
  }
  return parsed;
}

/* ---------- 导入侧：候选池与匹配 ---------- */

/**
 * 候选按「链路 + 本机身份」去重后入池。
 *
 * 刻意不按根标题去重：同一部剧在两个源上就是两条候选，界面要说得出「本机有 3 个源都有它」，
 * 而自动选档只挑链路最靠前的那条（`planRelayPack` 里的 rank）。
 */
function pushCandidate(pool: Map<string, RelayCandidate>, candidate: RelayCandidate): void {
  const key = `${candidate.kind}:${candidate.sourceId ?? ''}:${candidate.mediaId ?? ''}:${candidate.root}#${candidate.season ?? 0}`;
  if (pool.has(key)) return;
  pool.set(key, candidate);
}

/**
 * 读一遍本机库，攒出匹配候选池。
 *
 * 四张表都有界（历史 500、收藏与片单条目是用户点出来的量级），本地片库是唯一可能大的，
 * 故按游标扫到上限就收工，并把「没扫完」如实带出去（`localScanTruncated`）。
 */
export async function buildRelayCandidatePool(): Promise<RelayCandidatePool> {
  const [historyRows, favoriteRows, itemRows] = await Promise.all([
    historyRepo.listAllRaw(),
    favoriteRepo.listAll(),
    collectionService.allItems(),
  ]);
  const pool = new Map<string, RelayCandidate>();
  for (const record of historyRows) {
    const { root, season, crossSeason } = showIdentityOf(record.title);
    if (!root) continue;
    pushCandidate(pool, {
      kind: 'history',
      title: record.title,
      year: record.mediaSnapshot?.year ?? null,
      season,
      root,
      crossSeason,
      sourceId: record.sourceId,
      mediaId: record.mediaId,
      episodeId: record.episodeId,
      episodeNumber: record.episodeNumber,
      posterUrl: record.posterUrl,
      type: record.mediaSnapshot?.type ?? 'other',
      localPositionSec: Number.isFinite(record.positionSec) ? record.positionSec : null,
    });
  }
  for (const favorite of favoriteRows) {
    const { root, season, crossSeason } = showIdentityOf(favorite.title);
    if (!root) continue;
    pushCandidate(pool, {
      kind: 'favorite',
      title: favorite.title,
      year: favorite.year,
      season,
      root,
      crossSeason,
      sourceId: favorite.sourceId,
      mediaId: favorite.mediaId,
      episodeId: null,
      episodeNumber: null,
      posterUrl: favorite.posterUrl,
      type: favorite.type,
      localPositionSec: null,
    });
  }
  for (const item of itemRows) {
    const { root, season, crossSeason } = showIdentityOf(item.title);
    if (!root) continue;
    const nav = item.nav;
    pushCandidate(pool, {
      kind: 'collection-item',
      title: item.title,
      year: item.year,
      season,
      root,
      crossSeason,
      sourceId: nav?.sourceId ?? null,
      mediaId: nav?.origin === 'web' ? nav?.mediaId ?? null : null,
      episodeId: nav?.origin === 'web' ? nav?.episodeId ?? null : null,
      episodeNumber: null,
      posterUrl: item.posterUrl,
      type: item.type,
      localPositionSec: null,
    });
  }

  let scanned = 0;
  let truncated = false;
  try {
    const outcome = await localWorksRepo.scanWorks(null, (rows) => {
      for (const work of rows) {
        const { root, season, crossSeason } = showIdentityOf(work.title);
        if (!root) continue;
        pushCandidate(pool, {
          kind: 'local-work',
          title: work.title,
          year: null,
          season,
          root,
          crossSeason,
          sourceId: null,
          mediaId: null,
          episodeId: null,
          episodeNumber: null,
          posterUrl: null,
          type: 'other',
          localPositionSec: null,
        });
      }
      scanned += rows.length;
      return scanned >= LOCAL_WORKS_SCAN_LIMIT ? false : undefined;
    });
    truncated = outcome.stoppedEarly;
  } catch (e) {
    // 本地片库是加分项：扫不动（投影还没建、事务被挡）只让候选池少一档，不挡整个导入
    logger.debug('接力包候选池跳过本地片库', { error: reasonOf(e) });
  }
  return { candidates: [...pool.values()], localScanTruncated: truncated };
}

/** 接力条目想对上的作品身份（季号以文档里那格为准，缺格才回落到标题写法） */
interface RelayWanted {
  root: string;
  season: number | null;
  crossSeason: boolean;
}

function wantedOf(item: RelayItem): RelayWanted {
  const identity = showIdentityOf(item.title);
  return { root: identity.root, season: item.season ?? identity.season, crossSeason: identity.crossSeason };
}

/**
 * 一条接力作品对某条候选是否及格。
 *
 * 判据与跨源匹配一致：同根（或别名根）、同季、年份都不缺时不得相反；
 * 跨季打包写法（`1-5季`）不参与匹配——它的集号与单季条目不可比，认了就是把位置安错集。
 */
function candidateMatches(
  wanted: RelayWanted,
  item: RelayItem,
  candidate: RelayCandidate,
  aliasRoots: Set<string>,
): boolean {
  if (!wanted.root || !candidate.root) return false;
  if (wanted.crossSeason || candidate.crossSeason) return false;
  if (candidate.root !== wanted.root && !aliasRoots.has(candidate.root)) return false;
  if ((candidate.season ?? null) !== (wanted.season ?? null)) return false;
  if (item.year !== null && candidate.year !== null && item.year !== candidate.year) return false;
  return true;
}

/**
 * 接力包 → 匹配计划。
 *
 * 别名（观影口令那套点击学习）只用来放宽片名写法，不用来放宽季号：
 * 读设置失败时别名是空集，纯归一化匹配照旧成立（同 `crossSourceProgressMatch` 的降级）。
 */
export async function planRelayPack(pack: RelayPack, pool: RelayCandidatePool): Promise<RelayPlan> {
  const wants = pack.items.map((item) => ({ item, wanted: wantedOf(item) }));
  const aliasSets = await Promise.all(
    wants.map(async ({ item }) => {
      try {
        const titles = await lookupAliases(item.title, ALIAS_LOOKUP_LIMIT);
        return new Set(
          titles
            .map((title) => showIdentityOf(title).root)
            .filter((root): root is string => Boolean(root)),
        );
      } catch {
        return new Set<string>();
      }
    }),
  );
  const rank: Record<RelayCandidate['kind'], number> = {
    history: 0,
    favorite: 1,
    'collection-item': 2,
    'local-work': 3,
  };
  const entries: RelayPlanEntry[] = wants.map(({ item, wanted }, index) => {
    const aliasRoots = aliasSets[index] ?? new Set<string>();
    const hits = pool.candidates
      .filter((candidate) => candidateMatches(wanted, item, candidate, aliasRoots))
      .sort((a, b) => rank[a.kind] - rank[b.kind]);
    return { item, candidate: hits[0] ?? null, alternates: Math.max(0, hits.length - 1) };
  });
  return { entries, unmatched: entries.filter((entry) => !entry.candidate).map((entry) => entry.item) };
}

/* ---------- 导入侧：确认后落库 ---------- */

/**
 * 新建片单的落位名：先按接力包那套洗一遍文本，再留出「（接力N）」的位，最后查重名。
 *
 * 截断上限取 `COLLECTION_NAME_MAX_LENGTH - 7` 而不是 40：`collectionService.create` 对超长名
 * 是直接报错的，加上后缀就会撞线，白白丢一张本来能建的片单。
 */
function uniqueCollectionName(desired: string, taken: Set<string>): string {
  const base = sanitizeRelayText(desired, COLLECTION_NAME_MAX_LENGTH - 7) ?? '接力片单';
  if (!taken.has(base)) return base;
  for (let i = 2; i <= 50; i += 1) {
    const candidate = `${base}（接力${i > 2 ? i : ''}）`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}（接力·${Date.now()}）`.slice(0, COLLECTION_NAME_MAX_LENGTH);
}

async function addItemsToCollection(
  collectionId: string,
  items: Array<{ title: string; year: number | null; note: string | null; type?: MediaType; posterUrl?: string | null }>,
  errors: string[],
): Promise<number> {
  let added = 0;
  for (const item of items) {
    try {
      const outcome = await collectionService.addItem(collectionId, {
        title: item.title,
        posterUrl: item.posterUrl ?? null,
        type: item.type ?? 'other',
        year: item.year ?? null,
        note: item.note ?? null,
        nav: null,
        sourceIds: [],
      });
      // `merged` 是「这张单里本来就有它」，照旧计入已到位，但不算新增
      added += outcome.merged ? 0 : 1;
    } catch (e) {
      errors.push(`《${item.title}》没能进片单：${reasonOf(e)}`);
    }
  }
  return added;
}

/**
 * 用户点「导入」之后唯一该发生的事。
 *
 * 顺序是刻意的：先建/取片单，再写条目，最后才动续播位置——位置写失败不影响片单，
 * 而片单没建成的那次运行也不会留下「位置对不上任何片单」的半截状态。
 */
export async function applyRelayImport(pack: RelayPack, plan: RelayPlan, opts: RelayApplyOptions): Promise<RelayApplyResult> {
  const result: RelayApplyResult = {
    favoritesAdded: 0,
    favoritesExisting: 0,
    favoritesSkipped: 0,
    collectionId: null,
    collectionItemsAdded: 0,
    createdCollections: 0,
    progressWritten: 0,
    progressSkipped: 0,
    privacyPaused: false,
    unmatched: plan.unmatched,
    errors: [],
  };
  if (plan.entries.length === 0 && pack.collections.length === 0) return result;

  if (opts.itemCollection) {
    const existing = await collectionService.list();
    const taken = new Set(existing.map((row) => row.name));
    if (opts.itemCollection.mode === 'new') {
      try {
        const created = await collectionService.create({
          name: uniqueCollectionName(opts.itemCollection.name, taken),
          note: `来自接力包（${new Date(pack.createdAt).toLocaleDateString('zh-CN')}）`,
        });
        result.collectionId = created.id;
      } catch (e) {
        result.errors.push(`新建片单失败：${reasonOf(e)}`);
      }
    } else {
      result.collectionId = opts.itemCollection.id;
    }
    if (result.collectionId) {
      result.collectionItemsAdded = await addItemsToCollection(
        result.collectionId,
        plan.entries.map((entry) => ({
          title: entry.item.title,
          year: entry.item.year,
          note: entry.item.note,
          type: entry.candidate?.type ?? entry.item.type,
          posterUrl: entry.candidate?.posterUrl ?? null,
        })),
        result.errors,
      );
    }
  }

  if (opts.recreateCollections && pack.collections.length > 0) {
    const taken = new Set((await collectionService.list()).map((row) => row.name));
    if (pack.collections.length > RELAY_COLLECTIONS_MAX) {
      result.errors.push(`对方带来的片单超过 ${RELAY_COLLECTIONS_MAX} 张，只建前 ${RELAY_COLLECTIONS_MAX} 张`);
    }
    for (const collection of pack.collections.slice(0, RELAY_COLLECTIONS_MAX)) {
      const name = uniqueCollectionName(collection.name, taken);
      try {
        const created = await collectionService.create({ name, note: collection.note });
        taken.add(name);
        result.createdCollections += 1;
        result.collectionItemsAdded += await addItemsToCollection(created.id, collection.items, result.errors);
      } catch (e) {
        result.errors.push(`片单「${collection.name}」建不出来：${reasonOf(e)}`);
      }
    }
  }

  if (opts.addFavorites) {
    for (const entry of plan.entries) {
      const candidate = entry.candidate;
      if (!candidate?.sourceId || !candidate.mediaId) {
        result.favoritesSkipped += 1;
        continue;
      }
      try {
        const already = candidate.kind === 'favorite' || (await favoriteRepo.get(historyIdOf(candidate.sourceId, candidate.mediaId))) !== null;
        if (already) {
          result.favoritesExisting += 1;
          continue;
        }
        await favoriteService.add({
          sourceId: candidate.sourceId,
          mediaId: candidate.mediaId,
          title: candidate.title,
          posterUrl: candidate.posterUrl,
          type: candidate.type,
          year: candidate.year,
        });
        result.favoritesAdded += 1;
      } catch (e) {
        result.errors.push(`《${entry.item.title}》加收藏失败：${reasonOf(e)}`);
      }
    }
  }

  if (opts.writeProgress) {
    const settings = await settingsService.get();
    if (settings.pauseHistoryRecording) {
      result.privacyPaused = true;
      result.progressSkipped += plan.entries.filter((entry) => entry.item.positionSec !== null).length;
      return result;
    }
    for (const entry of plan.entries) {
      const { item, candidate } = entry;
      const position = item.positionSec ?? 0;
      const duration = item.durationSec ?? 0;
      if (!candidate?.sourceId || !candidate.mediaId || position < MIN_RESUME_SEC || duration <= 0) {
        result.progressSkipped += 1;
        continue;
      }
      // 只补空：本机已经看得更多就让它留着，除非用户明确要覆盖
      const localAhead =
        !opts.overwriteProgress &&
        candidate.localPositionSec !== null &&
        candidate.localPositionSec >= position;
      if (localAhead) {
        result.progressSkipped += 1;
        continue;
      }
      try {
        const saved = await historyService.saveProgressWithOutcome({
          sourceId: candidate.sourceId,
          mediaId: candidate.mediaId,
          episodeId: candidate.episodeId,
          episodeNumber: item.episodeNumber ?? candidate.episodeNumber,
          title: candidate.title,
          posterUrl: candidate.posterUrl,
          positionSec: position,
          durationSec: duration,
          finished: item.finished,
          totalEpisodes: null,
        });
        if (saved.outcome === 'skipped_privacy') result.progressSkipped += 1;
        else result.progressWritten += 1;
      } catch (e) {
        result.progressSkipped += 1;
        result.errors.push(`《${item.title}》的位置没写进去：${reasonOf(e)}`);
      }
    }
  }

  return result;
}

/** 一句人话念导入结论（界面与用例断言共用，免得文案在两边各写一遍） */
export function relayApplyText(res: RelayApplyResult): string {
  const parts: string[] = [];
  if (res.collectionId) parts.push(`${res.collectionItemsAdded} 条进了片单`);
  if (res.createdCollections > 0) parts.push(`另建了 ${res.createdCollections} 张片单`);
  if (res.favoritesAdded > 0) parts.push(`${res.favoritesAdded} 部进了收藏`);
  if (res.progressWritten > 0) parts.push(`${res.progressWritten} 处续播位置`);
  const head = parts.length > 0 ? `已导入：${parts.join('、')}` : '没有可写入的内容';
  const notes: string[] = [];
  if (res.privacyPaused) notes.push('隐私模式开启，续播位置一处都没写');
  if (res.unmatched.length > 0) {
    notes.push(
      res.collectionId
        ? `${res.unmatched.length} 部没在本机找到，已留在片单里待匹配`
        : `${res.unmatched.length} 部没在本机找到，没有写入`,
    );
  }
  if (res.favoritesExisting > 0) notes.push(`${res.favoritesExisting} 部本来就在收藏里`);
  if (res.favoritesSkipped > 0 && res.favoritesSkipped !== res.unmatched.length) {
    notes.push(`${res.favoritesSkipped} 部认不出在线身份，没进收藏`);
  }
  return [head, ...notes].join('；');
}
