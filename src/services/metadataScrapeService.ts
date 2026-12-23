/**
 * F09：媒体库自动刮削的编排层
 *
 * 三件事在这一层，且只有这三件：
 *
 * 1. **从片库投影取输入**。`localWorks` 是目录投影（`scanWorks` 整根重建），所以这里只读它
 *    一次取目标清单，绝不写它。刮削结果落在 KV 的 `metadata-scrape:<workId>` 一行，
 *    与 `media.overlay.`（用户手工覆盖层）同一个位置、同一个理由：**扫描随时会整根重建，
 *    任何"外部来的、重建不会带回来"的数据都不能塞进投影表**。
 * 2. **判定置信度并决定要不要自动入账**。规则见 `gradeOf`——低置信与中置信**一律不自动写**，
 *    只有用户在候选里点过那条才算数（口令：宁缺勿错，写错一部会连带生成错的 NFO）。
 * 3. **产物是 NFO 草稿 + 复制/导出**。本批没有 SAF 写面（`localFs` 桥只有读），所以
 *    落盘这一步交给用户：看差异 → 复制整份或导出文件。这个缺口在界面上明说，不假装能写。
 *
 * 隐私口径（口令 §5）：上行内容只有片名与年份（`searchWorks` 的 query），
 * 不回传任何本机路径；日志只记 workId 之外的聚合计数与成因，不记片名。
 */
import { SCRAPE_LEDGER_KEEP, SCRAPE_MAX_CANDIDATES, SCRAPE_MAX_CONCURRENCY, SCRAPE_MAX_TARGETS_PER_RUN, SCRAPE_NFO_READ_MAX_BYTES, METADATA_NFO_DIR } from '@/shared/constants';
import { DEFAULT_TITLE_THRESHOLD, titleKeysOf, titleMatchScore } from '@/sources/mapping/TitleNormalizer';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { kvRepo } from '@/db/repositories/kvRepo';
import { metadataScrapeKeyOf, KV_PREFIX_METADATA_SCRAPE_MATCH } from '@/db/kvKeys';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { localRootService } from '@/services/localRootService';
import { getLocalFsProvider } from '@/native/localFs';
import { ensureDir, isFsAvailable, writeTextFile } from '@/native/fs';
import { isCastShareAvailable, shareFile } from '@/native/castPlugin';
import { copyTextToClipboard } from '@/services/relayPackService';
import { decodeNfoBytes } from '@/services/localNfoReader';
import { buildNfoDraft, nfoFileName } from '@/services/nfoWriter';
import { searchWorks, fetchDetail } from '@/services/tmdbClientService';
import type { ScrapeCandidate, ScrapeConfidence, ScrapeMatch, ScrapeProgress, ScrapeRunSummary, ScrapeTarget, NfoDraft, TmdbWork } from '@/types';

/** 年份容忍 ±1：TMDB 的 `release_date` 是上映地首映，本地文件名常写资源发行年，差一年是常态 */
const YEAR_TOLERANCE = 1;

/* ---------- 取输入 ---------- */

/**
 * 片库里待刮削的作品。
 *
 * `scanWorks` 的回调必须保持同步（事务纪律，见其注释），所以这里只做"收集到够用就收工"，
 * 分类与过滤都留在同步逻辑里。已入账的作品仍然返回——界面要能对账"这部已经刮过了"。
 */
export async function listTargets(rootId: string | null, limit = SCRAPE_MAX_TARGETS_PER_RUN): Promise<ScrapeTarget[]> {
  const collected: ScrapeTarget[] = [];
  await localWorksRepo.scanWorks(rootId, (rows) => {
    for (const row of rows) {
      if (collected.length >= limit) return false;
      collected.push({
        workId: row.workId,
        rootId: row.rootId,
        dirPath: row.dirPath,
        dirTitle: row.title,
        parsedTitle: row.parsedTitle ?? null,
        year: row.year ?? null,
        mediaKind: row.mediaKind ?? null,
        episodeCount: row.episodeCount ?? null,
        fileCount: row.fileCount,
        hasNfo: false,
      });
    }
    return collected.length < limit;
  });
  if (collected.length === 0) return [];
  const meta = await workMetadataRepo.pickFor(collected.map((t) => t.workId));
  for (const target of collected) target.hasNfo = meta.has(target.workId);
  return collected;
}

/* ---------- 判定 ---------- */

/** 本机片名与 TMDB 条目的相似度：目录名与文件名识别结果各比一次，取高的那个 */
export function scoreOf(target: ScrapeTarget, work: TmdbWork): number {
  const names = [target.parsedTitle, target.dirTitle].filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
  let best = 0;
  for (const name of names) {
    best = Math.max(best, titleMatchScore(name, work.title), titleMatchScore(name, work.originalTitle));
  }
  return best;
}

function yearConflict(target: ScrapeTarget, work: TmdbWork): boolean {
  if (target.year === null || work.year === null) return false;
  return Math.abs(target.year - work.year) > YEAR_TOLERANCE;
}

/**
 * 置信度分档。
 *
 * `high` 要同时满足：相似度 ≥0.9、年份不冲突、门类与本机一致（或本机判不出门类）。
 * 0.9 而不是 `DEFAULT_TITLE_THRESHOLD`(0.82)：后者是"算不算同一部"的判定线，这里是
 * "敢不敢替你写进库"的判定线，自动路径要更保守；跨语种片名（`漫长季节` vs 英文原名）
 * 落在 0.82~0.9 之间时，宁可让用户点一下。
 * 集数**不参与判定**：只下了半季是常态，拿它降档会把大量正确匹配压成待确认。
 */
export function gradeOf(target: ScrapeTarget, work: TmdbWork, score: number): ScrapeConfidence {
  if (target.mediaKind !== null && target.mediaKind !== work.mediaKind) return 'low';
  if (yearConflict(target, work)) return score >= DEFAULT_TITLE_THRESHOLD ? 'medium' : 'low';
  if (score >= 0.9) return 'high';
  return score >= DEFAULT_TITLE_THRESHOLD ? 'medium' : 'low';
}

function candidateOf(work: TmdbWork, score: number): ScrapeCandidate {
  return {
    tmdbId: work.tmdbId,
    mediaKind: work.mediaKind,
    title: work.title,
    originalTitle: work.originalTitle,
    year: work.year,
    posterPath: work.posterPath,
    score,
  };
}

/** 候选排序：先相似度，再年份是否吻合，最后按热度稳定的 TMDB id 兜底（避免同分时次序飘） */
function rankCandidates(target: ScrapeTarget, works: TmdbWork[]): Array<{ work: TmdbWork; score: number }> {
  return works
    .map((work) => ({ work, score: scoreOf(target, work) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aYear = !yearConflict(target, a.work) ? 1 : 0;
      const bYear = !yearConflict(target, b.work) ? 1 : 0;
      return bYear - aYear || a.work.tmdbId - b.work.tmdbId;
    })
    .slice(0, SCRAPE_MAX_CANDIDATES);
}

/* ---------- 台账（KV 一行一部） ---------- */

/** 防御式读：KV 里的值可能是老形状或手改过的，逐格验比整表信任安全（口径同 `KvSchema` 文件头） */
function isMatchRow(value: unknown): value is ScrapeMatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.workId === 'string'
    && typeof row.tmdbId === 'number'
    && (row.mediaKind === 'movie' || row.mediaKind === 'series')
    && typeof row.title === 'string'
    && typeof row.scrapedAt === 'number'
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 入账一行。`source: 'user'` 是用户在候选里点的，一律算 `high`（他自己确认过了） */
export async function saveMatch(target: ScrapeTarget, work: TmdbWork, opts: { source: 'auto' | 'user'; score?: number }): Promise<ScrapeMatch> {
  const score = opts.score ?? scoreOf(target, work);
  const row: ScrapeMatch = {
    ...work,
    workId: target.workId,
    confidence: opts.source === 'user' ? 'high' : gradeOf(target, work, score),
    source: opts.source,
    titleKey: titleKeysOf(target.parsedTitle || target.dirTitle).key,
    score,
    scrapedAt: Date.now(),
  };
  await kvRepo.set(metadataScrapeKeyOf(target.workId), row);
  return row;
}

export async function clearMatch(workId: string): Promise<void> {
  await kvRepo.delete(metadataScrapeKeyOf(workId));
}

/** 台账清单（界面"已刮削 N 部"那一页），按入账时间倒序 */
export async function listMatches(cap = SCRAPE_LEDGER_KEEP): Promise<ScrapeMatch[]> {
  const rows: ScrapeMatch[] = [];
  await kvRepo.scanPrefix<unknown>(KV_PREFIX_METADATA_SCRAPE_MATCH, cap * 2, (_key, value) => {
    if (isMatchRow(value)) rows.push(value);
  });
  rows.sort((a, b) => b.scrapedAt - a.scrapedAt);
  return rows.slice(0, cap);
}

/** 只留最近 `SCRAPE_LEDGER_KEEP` 部；删失败不影响本次结果（台账可重算） */
async function pruneLedger(): Promise<void> {
  const stamps: Array<{ key: string; scrapedAt: number }> = [];
  await kvRepo.scanPrefix<unknown>(KV_PREFIX_METADATA_SCRAPE_MATCH, SCRAPE_LEDGER_KEEP * 2, (key, value) => {
    const at = typeof value === 'object' && value !== null ? Number((value as Record<string, unknown>).scrapedAt) : 0;
    stamps.push({ key, scrapedAt: Number.isFinite(at) ? at : 0 });
  });
  if (stamps.length <= SCRAPE_LEDGER_KEEP) return;
  stamps.sort((a, b) => b.scrapedAt - a.scrapedAt);
  for (const row of stamps.slice(SCRAPE_LEDGER_KEEP)) {
    await kvRepo.delete(row.key).catch(() => undefined);
  }
}

/* ---------- 单部 / 批量 ---------- */

export interface ScrapeOneResult {
  target: ScrapeTarget;
  /** 命中并落账的那一行；没落账为 null */
  match: ScrapeMatch | null;
  candidates: ScrapeCandidate[];
  /** 为什么没落账（含"有候选但置信度不够"），全绿为 null */
  message: string | null;
  /** 网络/令牌层面的成因，界面据此决定"停止整轮"还是"跳过这一部" */
  failure: string | null;
}

/** 这一类失败要继续跑（个别条目读不到），那一类要停下（令牌/限流/断网 = 整轮都会一样） */
const STOP_KINDS = new Set(['unconfigured', 'no_token', 'unauthorized', 'rate_limited', 'network', 'canceled']);

/**
 * 刮一部：搜索 → 排序 → 取最好一条的详情 → 按分档决定入账还是只列候选。
 *
 * 详情那一趟是刻意独立的：搜索响应里没有演职员、类型、制片方（TMDB 分两个接口），
 * 而这些正是 NFO 的价值所在。候选先给出来，即便详情失败用户也能看见"搜到了什么"。
 */
export async function scrapeOne(target: ScrapeTarget, opts: { signal?: AbortSignal; writeLedger?: boolean } = {}): Promise<ScrapeOneResult> {
  const query = target.parsedTitle || target.dirTitle;
  const kind: 'movie' | 'series' | null = target.mediaKind === 'movie' || target.mediaKind === 'series' ? target.mediaKind : null;
  const found = await searchWorks(query, kind, { signal: opts.signal });
  if (!found.ok) {
    return { target, match: null, candidates: [], message: found.message, failure: found.kind };
  }
  const ranked = rankCandidates(target, found.data);
  const candidates = ranked.map((row) => candidateOf(row.work, row.score));
  const top = ranked[0];
  if (!top) {
    return { target, match: null, candidates: [], message: '没搜到同名条目', failure: null };
  }

  const detail = await fetchDetail(top.work.tmdbId, top.work.mediaKind, { signal: opts.signal });
  const work = detail.ok ? detail.data : top.work;
  const score = scoreOf(target, work);
  const confidence = gradeOf(target, work, score);
  if (confidence !== 'high') {
    return {
      target,
      match: null,
      candidates,
      message: `最像的是「${work.title}」，把握度只有 ${Math.round(score * 100)}%，没有自动入账（可在候选里点一下）`,
      failure: detail.ok ? null : detail.kind,
    };
  }
  if (opts.writeLedger === false) {
    return { target, match: null, candidates, message: '只看不动：本轮不写台账', failure: null };
  }
  const match = await saveMatch(target, work, { source: 'auto', score });
  return { target, match, candidates, message: detail.ok ? null : `已入账，但演职员详情没取到（${detail.message}）`, failure: null };
}

/**
 * 一轮批量刮削。并发度用 `SCRAPE_MAX_CONCURRENCY`，不做成设置项：
 * 对外部 API 的并发是"对用户网络与对方限流窗口的负担"，不该为了追快可调高。
 *
 * 停止条件两选一：用户按停止、或遇到"整轮都会一样"的失败（令牌/限流/断网）。
 * 后者必须停，否则一轮 120 部会把 429 撞成一分钟的白等。
 */
export async function runBatch(
  targets: ScrapeTarget[],
  opts: { signal?: AbortSignal; onProgress?: (p: ScrapeProgress) => void; writeLedger?: boolean } = {},
): Promise<ScrapeRunSummary> {
  const total = Math.min(targets.length, SCRAPE_MAX_TARGETS_PER_RUN);
  let done = 0;
  let matched = 0;
  let unmatched = 0;
  let failed = 0;
  let highConfidence = 0;
  let stopped = false;
  let message: string | null = null;

  const report = (current: string) => {
    opts.onProgress?.({ total, done, matched, unmatched, failed, current });
  };
  report('');

  let cursor = 0;
  const worker = async () => {
    while (!stopped) {
      if (opts.signal?.aborted) {
        stopped = true;
        message = '已停止，已刮到的部分留在台账里';
        break;
      }
      const index = cursor++;
      if (index >= total) break;
      const target = targets[index];
      report(target.dirTitle);
      try {
        const res = await scrapeOne(target, { signal: opts.signal, writeLedger: opts.writeLedger });
        done += 1;
        if (res.match) {
          matched += 1;
          if (res.match.confidence === 'high') highConfidence += 1;
        } else if (res.failure && STOP_KINDS.has(res.failure)) {
          stopped = true;
          failed += 1;
          message = res.message;
        } else if (res.failure) {
          failed += 1;
        } else {
          unmatched += 1;
        }
      } catch (e) {
        // 单部异常不掀翻整轮：读 KV、写 KV 都可能因浏览器侧事务竞争失败
        done += 1;
        failed += 1;
        logger.warn('刮削单部异常', { code: e instanceof AppError ? e.code : 'E_UNKNOWN' });
      }
      if (stopped) break;
      report('');
    }
  };

  await Promise.all(Array.from({ length: Math.min(SCRAPE_MAX_CONCURRENCY, Math.max(1, total)) }, worker));
  if (opts.writeLedger !== false && matched > 0) await pruneLedger().catch(() => undefined);

  if (!message && failed > 0) message = `${failed} 部没刮成，可以对没入账的单独重试`;
  return {
    scanned: done,
    matched,
    unmatched,
    failed,
    highConfidence,
    stoppedEarly: stopped && done < total,
    message,
  };
}

/* ---------- NFO 草稿 ---------- */

/**
 * 生成一部作品的 NFO 草稿，并尽量读回本机已有的那份做差异。
 *
 * 读已有文件走 MD-04 那条只读面（`readFileBytes` + `decodeNfoBytes`）：**没有写面**，
 * 所以草稿只能复制/导出。读不到时区分三种状态而不是都当"没有"：
 * `absent` = 目录里没这个文件；`unreadable` = 有文件但读不动（根掉了授权 / 编码认不出 / 体积超限）；
 * `ok` = 读到了，差异预览是真的。把第二种说成第一种，用户会以为覆盖的是空文件。
 */
export async function draftForMatch(match: ScrapeMatch): Promise<NfoDraft> {
  const workId = match.workId;
  const meta = await workMetadataRepo.get(workId);
  const target = meta ? { rootId: meta.rootId, relativePath: meta.nfoPath, fileId: meta.nfoFileId } : null;
  if (!target) return buildNfoDraft(match, { xml: null, state: 'absent' });

  const existing = await readExistingNfo(target.rootId, target.fileId, target.relativePath);
  return buildNfoDraft(match, existing);
}

async function readExistingNfo(
  rootId: string,
  fileId: string,
  relativePath: string,
): Promise<{ xml: string | null; state: 'ok' | 'absent' | 'unreadable' }> {
  const root = await localRootService.get(rootId);
  if (!root) return { xml: null, state: 'unreadable' };
  const file = await localFileRepo.get(fileId);
  if (!file) return { xml: null, state: 'absent' };
  try {
    const provider = await getLocalFsProvider();
    const bytes = await provider.readFileBytes(
      { uri: root.uri, handle: root.handle ?? null },
      { documentId: file.documentId, relativePath: file.relativePath || relativePath, size: file.size },
      { maxBytes: SCRAPE_NFO_READ_MAX_BYTES },
    );
    const text = decodeNfoBytes(bytes);
    return text === null ? { xml: null, state: 'unreadable' } : { xml: text, state: 'ok' };
  } catch {
    return { xml: null, state: 'unreadable' };
  }
}

/** NFO 草稿的文件名（`漫长的季节-tvshow.nfo`）：片名里的文件系统保留字一律换成下划线 */
function nfoFileNameOf(match: ScrapeMatch): string {
  const safe = match.title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || `tmdb-${match.tmdbId}`;
  return `${safe}-${nfoFileName(match.mediaKind)}`;
}

/**
 * 把草稿写到应用私有目录并交给分享面板；Web 端落不了盘，退回"复制"这条路。
 *
 * **不写回影片所在目录**：`localFs` 桥只有读面，SAF 写面要新增原生方法 + Web 兜底 + 真机验收，
 * 不在本批范围。写到私有目录的产物 Kodi 看不见，所以这一步的价值是"能把文本完整带走"，
 * 界面上就这么说，不说成"已写入片库"。
 */
export async function exportNfo(draft: NfoDraft, match: ScrapeMatch): Promise<{ ok: boolean; path: string | null; message: string }> {
  const fileName = nfoFileNameOf(match);
  const path = `${METADATA_NFO_DIR}/${fileName}`;
  if (!isFsAvailable()) {
    const copied = await copyTextToClipboard(draft.xml);
    return { ok: copied.ok, path: null, message: copied.ok ? '这台设备上没有文件系统通道，整份 NFO 已复制到剪贴板' : copied.message };
  }
  try {
    await ensureDir(METADATA_NFO_DIR);
    await writeTextFile(path, draft.xml);
  } catch (e) {
    return { ok: false, path: null, message: `没能写到本机：${e instanceof Error ? e.message.slice(0, 160) : '未知原因'}` };
  }
  try {
    if (!(await isCastShareAvailable())) return { ok: true, path, message: '已写到应用私有目录（这台机器没有分享面板）' };
    await shareFile({ path, mime: 'application/xml', title: fileName });
    return { ok: true, path, message: '已写到应用私有目录，并交给分享面板' };
  } catch (e) {
    // 分享失败不改写"文件已落盘"这个事实（口径同接力包导出）
    return { ok: true, path, message: `文件已写到本机，但分享没走通：${e instanceof Error ? e.message.slice(0, 160) : '未知原因'}` };
  }
}

/* ---------- 用户手选 ---------- */
/** 候选列表（"这部不对，我自己挑"那条路）：只做搜索，不取详情 */
export async function searchCandidates(target: ScrapeTarget, query?: string, signal?: AbortSignal): Promise<ScrapeCandidate[]> {
  const kind: 'movie' | 'series' | null = target.mediaKind === 'movie' || target.mediaKind === 'series' ? target.mediaKind : null;
  const found = await searchWorks(query?.trim() || target.parsedTitle || target.dirTitle, kind, { signal });
  if (!found.ok) throw new AppError(found.kind === 'no_token' ? 'E_INVALID_INPUT' : 'E_SOURCE_UNAVAILABLE', found.message);
  return rankCandidates(target, found.data).map((row) => candidateOf(row.work, row.score));
}

/** 用户在候选里点了一条 → 取详情并入账（`source: 'user'`） */
export async function applyCandidate(target: ScrapeTarget, candidate: ScrapeCandidate, signal?: AbortSignal): Promise<ScrapeMatch> {
  const detail = await fetchDetail(candidate.tmdbId, candidate.mediaKind, { signal });
  if (!detail.ok) throw new AppError('E_SOURCE_UNAVAILABLE', detail.message);
  return saveMatch(target, detail.data, { source: 'user' });
}

/** 台账行的字段清洗（从 KV 读回来的老行可能缺数组，界面按空数组处理而不是崩） */
export function normalizeMatchRow(row: ScrapeMatch): ScrapeMatch {
  return {
    ...row,
    genres: stringArray(row.genres),
    countries: stringArray(row.countries),
    studios: stringArray(row.studios),
    actors: stringArray(row.actors),
    directors: stringArray(row.directors),
  };
}

export const metadataScrapeService = {
  listTargets,
  scoreOf,
  gradeOf,
  saveMatch,
  clearMatch,
  listMatches,
  scrapeOne,
  runBatch,
  draftForMatch,
  exportNfo,
  searchCandidates,
  applyCandidate,
  normalizeMatchRow,
};
