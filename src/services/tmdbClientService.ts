/**
 * F09：TMDB 客户端（搜索 + 详情，只到"归一成 `TmdbWork`"为止）
 *
 * 与 `aiClientService` 是同一个分工形状：本层不理解片库，只负责发请求、带令牌、
 * 把响应收成有限几种成因。选哪一条命中、置信度多少、写不写 NFO 都在
 * `metadataScrapeService`，那层才碰本机数据。
 *
 * 三条硬口径（承接本批口令 §5「密钥、Cookie、播放 URL 不得进入日志」）：
 *
 * 1. **令牌只走 `Authorization: Bearer`，绝不进查询串**。`httpClient` 在 debug 级别会把整条
 *    请求地址写进日志（见其请求日志段），所以 TMDB 那种 `?api_key=xxx` 的 v3 用法在这里是
 *    **禁止的**：本层只接受 v4 Read Access Token（三段式 JWT），填 v3 的 32 位十六进制 Key
 *    会被判「不接受」并说明原因，而不是悄悄拼进 URL。
 * 2. **只记 host 与成因**。TMDB 的查询串就是片名，属于观看偏好；日志里出现
 *    `api.themoviedb.org/search/movie?query=漫长的季节` 等于把片名写进日志文件。
 * 3. **一次就撤**（`retries: 0`）。批量刮削一轮上百个请求，重试会把限流窗口撞穿；
 *    失败按部记账、界面上给"重跑没刮成的"，比悄悄重跑更好解释。
 *
 * 响应解析一律 `unknown` + 逐层守（口径同 `subtitleProviderService`）：TMDB 加字段、
 * 改空值都不该让我们崩，认不出的条目丢弃而不是塞个空串进去。
 */
import { SCRAPE_MAX_ACTORS, SCRAPE_MAX_DIRECTORS, SCRAPE_OVERVIEW_MAX, SCRAPE_TIMEOUT_MS, TMDB_API_BASE } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_METADATA_SCRAPE_TOKEN } from '@/db/kvKeys';
import { httpRequestWithMeta } from '@/sources/base/httpClient';
import { settingsService } from '@/services/settingsService';
import type { TmdbWork } from '@/types';

/** 一次调用的成因。与 `AiFailureKind` 同族，但多了 `no_token`（令牌是本层唯一的凭据面） */
export type TmdbFailureKind =
  | 'unconfigured'
  | 'no_token'
  | 'canceled'
  | 'timeout'
  | 'rate_limited'
  | 'unauthorized'
  | 'http'
  | 'network'
  | 'empty';

export type TmdbOutcome<T> = { ok: true; data: T } | { ok: false; kind: TmdbFailureKind; message: string };

type TmdbFailure = { ok: false; kind: TmdbFailureKind; message: string };

export interface TmdbStatus {
  /** 总开关（关掉即零上行） */
  enabled: boolean;
  /** 本机是否已存有可用令牌（只回答有没有，不外泄内容） */
  hasToken: boolean;
  /** 请求 TMDB 时带的 `language` 参数 */
  language: string;
}

/**
 * 令牌合法形状：可打印、无空白、限长，且必须是三段式的 v4 Read Access Token。
 *
 * 返回 null 表示「不能用」，由调用方决定怎么说。收这一道的第二个理由与 AI Key 那条一样：
 * 令牌常连着换行一起复制，带 `\n` 的值会让 HTTP 头拼装直接报错，而在日志里那长得像"TMDB 挂了"。
 */
export function normalizeToken(raw: string): string | null {
  const token = raw.trim().replace(/\s/g, '').slice(0, 600);
  if (token === '') return null;
  return token.split('.').length === 3 ? token : null;
}

export async function getToken(): Promise<string | null> {
  const stored = await kvRepo.get<unknown>(KV_KEY_METADATA_SCRAPE_TOKEN);
  return typeof stored === 'string' ? normalizeToken(stored) : null;
}

/** 写入 / 清空（传空串即删除）。返回成因而不是布尔：「填的格式不对」和「存好了」是两句话 */
export async function setToken(raw: string): Promise<{ hasToken: boolean; rejected: boolean }> {
  const token = raw.trim();
  if (token === '') {
    await kvRepo.delete(KV_KEY_METADATA_SCRAPE_TOKEN);
    return { hasToken: false, rejected: false };
  }
  const normalized = normalizeToken(token);
  if (normalized === null) return { hasToken: false, rejected: true };
  await kvRepo.set(KV_KEY_METADATA_SCRAPE_TOKEN, normalized);
  return { hasToken: true, rejected: false };
}

export async function readStatus(): Promise<TmdbStatus> {
  const settings = await settingsService.get();
  const scrape = settings.metadataScrape;
  const token = await getToken();
  return {
    enabled: scrape?.enabled === true,
    hasToken: token !== null,
    language: scrape?.language || 'zh-CN',
  };
}

/* ---------- 响应守门 ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strOf(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** 日期串 → 年份：只认 `yyyy` 开头，TMDB 对未定档条目给空串或 null */
function yearOf(value: unknown): number | null {
  const text = strOf(value, 24);
  if (!/^(19|20)\d{2}/.test(text)) return null;
  const year = Number(text.slice(0, 4));
  return year >= 1900 && year <= 2100 ? year : null;
}

function dateOf(value: unknown): string | null {
  const text = strOf(value, 24);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function numberOr(value: unknown, max: number): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? Math.floor(n) : null;
}

/** 数组 → 对象行：TMDB 缺字段时会给 null 或直接省掉键，先筛掉再说 */
function rowsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** `[{name}]` → 名称数组，去重限幅 */
function namesOf(value: unknown, max: number): string[] {
  const out: string[] = [];
  for (const row of rowsOf(value)) {
    const name = strOf(row.name, 80);
    if (!name || out.includes(name)) continue;
    out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

/** 按职务取人名（电影导演在 `credits.crew` 里，`job === 'Director'`） */
function crewNamesByJob(value: unknown, job: string, max: number): string[] {
  const picked = rowsOf(value)
    .filter((row) => strOf(row.job, 40) === job)
    .map((row) => ({ name: row.name }));
  return namesOf(picked, max);
}

/** 只收 TMDB 的相对图片路径；整条 URL 说明对方不是 TMDB 契约，不采信 */
function posterOf(value: unknown): string | null {
  const path = strOf(value, 200);
  return path.startsWith('/') ? path : null;
}

/** 搜索行 → 字段不全的 `TmdbWork`（详情那一趟再补全；界面在展开前也要能显示） */
function hitOf(row: unknown, kind: 'movie' | 'series'): TmdbWork | null {
  if (!isRecord(row)) return null;
  const tmdbId = numberOr(row.id, 2_000_000_000);
  const title = strOf(kind === 'movie' ? row.title : row.name) || strOf(row.original_name) || strOf(row.original_title);
  if (tmdbId === null || title === '') return null;
  const date = kind === 'movie' ? row.release_date : row.first_air_date;
  return {
    tmdbId,
    mediaKind: kind,
    title,
    originalTitle: strOf(kind === 'movie' ? row.original_title : row.original_name),
    year: yearOf(date),
    firstDate: dateOf(date),
    overview: strOf(row.overview, SCRAPE_OVERVIEW_MAX),
    runtimeMin: null,
    posterPath: posterOf(row.poster_path),
    genres: [],
    countries: [],
    studios: [],
    tagline: '',
    actors: [],
    directors: [],
    seasonCount: null,
    episodeCount: null,
  };
}

/** 详情 → 完整 `TmdbWork`：演职员、类型、国家、季集数都只在这一层出现 */
function detailOf(row: unknown, kind: 'movie' | 'series'): TmdbWork | null {
  const base = hitOf(row, kind);
  if (!base || !isRecord(row)) return null;

  const credits = isRecord(row.credits) ? row.credits : null;
  const actors = namesOf(rowsOf(credits?.cast), SCRAPE_MAX_ACTORS);
  /** 剧集的主创在 `created_by`，电影的导演在 `credits.crew`——先按门类取，取空了再走另一条 */
  const byKind = kind === 'series' ? namesOf(rowsOf(row.created_by), SCRAPE_MAX_DIRECTORS) : crewNamesByJob(credits?.crew, 'Director', SCRAPE_MAX_DIRECTORS);
  const directors = byKind.length > 0 ? byKind : kind === 'series' ? crewNamesByJob(credits?.crew, 'Director', SCRAPE_MAX_DIRECTORS) : byKind;

  // 只数常规季（season_number ≥ 1）：特别篇会让集数凭空多出一截，与本机目录对不上
  const normalSeasons = rowsOf(row.seasons).filter((s) => Number(s.season_number) >= 1);
  const episodeTotal = normalSeasons.reduce((sum, s) => sum + (numberOr(s.episode_count, 10_000) ?? 0), 0);

  const rawRuntimes = Array.isArray(row.episode_run_time) ? row.episode_run_time : [];
  const runtimes = rawRuntimes.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
  const avgRuntime = runtimes.length > 0 ? Math.round(runtimes.reduce((a, b) => a + b, 0) / runtimes.length) : null;
  const date = kind === 'movie' ? row.release_date : row.first_air_date;

  return {
    ...base,
    title: strOf(kind === 'movie' ? row.title : row.name, 200) || base.title,
    year: yearOf(date) ?? base.year,
    firstDate: dateOf(date) ?? base.firstDate,
    overview: strOf(row.overview, SCRAPE_OVERVIEW_MAX),
    runtimeMin: (kind === 'movie' ? numberOr(row.runtime, 10_000) : null) ?? avgRuntime,
    genres: namesOf(row.genres, 10),
    countries: rowsOf(row.production_countries)
      .map((c) => strOf(c.iso_3166_1, 8).toUpperCase())
      .filter((code) => code.length >= 2 && code.length <= 8)
      .slice(0, 10),
    studios: namesOf(row.production_companies, 6),
    tagline: strOf(row.tagline, 200),
    actors,
    directors,
    seasonCount: kind === 'series' ? numberOr(row.number_of_seasons, 200) ?? (normalSeasons.length || null) : null,
    episodeCount: kind === 'movie' ? 1 : episodeTotal || null,
  };
}

/* ---------- 请求 ---------- */

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '未知主机';
  }
}

/** 失败路径的统一收尾：`logger` 只吃 host、路径与成因，不吃片名与令牌 */
function fail(kind: TmdbFailureKind, message: string, path: string): TmdbFailure {
  logger.warn('TMDB 请求未成', { host: hostOf(TMDB_API_BASE), path, kind });
  return { ok: false, kind, message };
}

/**
 * 一个 GET。所有前置条件都在这里判（开关、令牌），调用方只需处理成因。
 *
 * `throwOnHttpError: false` + `retries: 0`：429 / 401 这些状态要变成"这一条为什么没成"，
 * 而不是变成异常；重试由上层按作品粒度决定，不在单次请求里发生。
 */
async function tmdbGet(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<TmdbOutcome<unknown>> {
  const settings = await settingsService.get();
  if (settings.metadataScrape?.enabled !== true) {
    return { ok: false, kind: 'unconfigured', message: '自动刮削处于关闭状态' };
  }
  const token = await getToken();
  if (token === null) {
    return { ok: false, kind: 'no_token', message: '还没填写可用的 TMDB 令牌（v4 Read Access Token）' };
  }

  const query = new URLSearchParams(params).toString();
  try {
    const res = await httpRequestWithMeta<unknown>(`${TMDB_API_BASE}${path}${query ? `?${query}` : ''}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      responseType: 'json',
      timeoutMs: SCRAPE_TIMEOUT_MS,
      retries: 0,
      throwOnHttpError: false,
      signal,
    });
    if (res.status === 429) return fail('rate_limited', 'TMDB 限流了，稍后再刮下一批', path);
    if (res.status === 401 || res.status === 403) return fail('unauthorized', 'TMDB 拒绝了这个令牌，确认填的是 v4 Read Access Token', path);
    if (res.status < 200 || res.status >= 300) return fail('http', `TMDB 回了 ${res.status}`, path);
    if (res.data === null || res.data === undefined) return fail('empty', 'TMDB 没返回内容', path);
    return { ok: true, data: res.data };
  } catch (e) {
    // 超时与取消在 httpClient 里是两个码（E_TIMEOUT / E_ABORTED），分开念：
    // 「你按了停止」和「TMDB 8 秒没回」用户的下一步动作完全不同
    const code = e instanceof AppError ? e.code : '';
    if (code === 'E_TIMEOUT') return fail('timeout', `TMDB ${Math.round(SCRAPE_TIMEOUT_MS / 1000)} 秒没回`, path);
    if (code === 'E_ABORTED' || code === 'E_CANCELED') return fail('canceled', '已取消', path);
    return fail('network', '连不上 TMDB，检查网络', path);
  }
}

/**
 * 按片名搜索。`kind` 为 null 时两个门类各打一次并合并——目录名判不出电影还是剧集是常态
 * （`LocalWorkRecord.mediaKind` 允许 null），只猜一边会让另一半永远搜不到。
 */
export async function searchWorks(
  query: string,
  kind: 'movie' | 'series' | null,
  opts: { signal?: AbortSignal } = {},
): Promise<TmdbOutcome<TmdbWork[]>> {
  const text = query.trim().slice(0, 120);
  if (text === '') return { ok: false, kind: 'unconfigured', message: '要先有片名' };
  const settings = await settingsService.get();
  const language = settings.metadataScrape?.language || 'zh-CN';

  const kinds: Array<'movie' | 'series'> = kind === null ? ['movie', 'series'] : [kind];
  const merged: TmdbWork[] = [];
  let failure: TmdbFailure | null = null;
  for (const one of kinds) {
    const res = await tmdbGet(`/search/${one === 'movie' ? 'movie' : 'tv'}`, { query: text, language, include_adult: 'false' }, opts.signal);
    if (!res.ok) {
      failure = failure ?? res;
      continue;
    }
    merged.push(...resultsOf(res.data, one));
  }
  if (merged.length === 0 && failure) return failure;
  return { ok: true, data: merged };
}

/** 搜索响应 → 命中列表（`results` 之外的分页字段用不上，只取第一页） */
function resultsOf(payload: unknown, kind: 'movie' | 'series'): TmdbWork[] {
  const rows = isRecord(payload) && Array.isArray(payload.results) ? payload.results : [];
  const out: TmdbWork[] = [];
  for (const row of rows) {
    const hit = hitOf(row, kind);
    if (hit) out.push(hit);
  }
  return out;
}

/** 取一条命中并展开成完整元数据（演职员/类型/季集数都要这一趟） */
export async function fetchDetail(
  tmdbId: number,
  kind: 'movie' | 'series',
  opts: { signal?: AbortSignal } = {},
): Promise<TmdbOutcome<TmdbWork>> {
  const settings = await settingsService.get();
  const language = settings.metadataScrape?.language || 'zh-CN';
  const path = `/${kind === 'movie' ? 'movie' : 'tv'}/${tmdbId}`;
  const res = await tmdbGet(path, { language, append_to_response: 'credits' }, opts.signal);
  if (!res.ok) return res;
  const detail = detailOf(res.data, kind);
  if (!detail) return fail('empty', 'TMDB 这条详情读不出片名或编号', path);
  return { ok: true, data: detail };
}

export const tmdbClientService = { normalizeToken, getToken, setToken, readStatus, searchWorks, fetchDetail };
