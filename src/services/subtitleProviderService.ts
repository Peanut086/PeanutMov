/**
 * F03：用户配置的在线字幕 provider 搜索（对应方案 §MVP「用户配置的在线字幕 provider 搜索」）。
 *
 * **只做"用户自己指认的端点"**：默认 `baseUrl` 为空 ⇒ 一个请求都不发（口径同 F02 的
 * `AI_DEFAULTS`，也直接落在方案红线「不默认抓取未知网站，不绕过付费或登录限制」上）。
 * 本服务不认识任何第三方站点，也不内置域名，更没有"热门字幕站"列表——加进去就是替用户
 * 决定去访问谁，而那件事必须由他自己指认。
 *
 * provider 契约（自托管/自建端点按此形状回）：
 * - 搜索：`GET <baseUrl>?t=<片名>&s=<季>&e=<集>&lang=<码>` → `{ results: [...] }` 或裸数组，
 *   每条形如 `{ id?, title, season?, episode?, lang, format, url, note? }`；
 * - 取文：命中里的 `url` 指向字幕文件本体（`.srt` / `.vtt` / `.ass`）。
 *
 * 三条硬约束写在这里而不是界面里：
 * 1. **地址不进日志**：`logger` 只记 host 与状态码。查询串常含片名（观看隐私），响应里的
 *    下载地址更是"能给出去就能下载"的东西（口令 §5 同一口径）；
 * 2. **形状不对就整份判废**：字段缺失的条目丢弃并计数，但根结构既不是数组也不是 `results`
 *    时报错——不猜"大概是网络问题"，用户需要知道"端点通了但契约不符"；
 * 3. **取文有字节闸门**：超限拒绝而不截断（截断一半的 SRT 会解出半截 cue 并照样显示，
 *    那比挂载失败更难解释，取舍同 `localSubtitleService.readFileBytes`）。
 */
import { SUBTITLE_PROVIDER_MAX_BYTES, SUBTITLE_PROVIDER_MAX_HITS } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { httpRequestWithMeta } from '@/sources/base/httpClient';
import { settingsService } from '@/services/settingsService';
import type { OnlineSearchOutcome, OnlineSubtitleHit } from '@/types';

/** 搜索要快速失败，取文是一个文件的一次性读取，两者上限不同 */
const SEARCH_TIMEOUT_MS = 12_000;
const FETCH_TIMEOUT_MS = 20_000;
/** 命中条目的地址长度上限：超过就整条判废（见 `safeUrl`） */
const MAX_URL_CHARS = 1_000;

/** 只放 host，不放路径与查询串 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '未知主机';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 归一 provider 地址：空、非 http(s)、总开关关掉，都算「未配置」——这里不编第三种状态 */
export async function configuredBaseUrl(): Promise<string | null> {
  const settings = await settingsService.get();
  const provider = settings.subtitleProvider;
  if (!provider || provider.enabled === false) return null;
  const base = provider.baseUrl.trim();
  if (!/^https?:\/\//i.test(base)) return null;
  return base;
}

/** 界面用它决定摆「还没配 provider」还是摆搜索结果 */
export async function isProviderConfigured(): Promise<boolean> {
  return (await configuredBaseUrl()) !== null;
}

function textOf(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function langOf(value: unknown): string {
  const lang = textOf(value, 16).toLowerCase();
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(lang) ? lang : '';
}

function numberOrZero(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 9999 ? Math.floor(n) : null;
}

/** 只接受四种字幕格式；`ssa` 归到 `ass`（解码面同一个），认不出就丢这条 */
function formatOf(value: unknown, url: string): OnlineSubtitleHit['format'] | null {
  const raw = textOf(value, 8).toLowerCase().replace(/^\./, '');
  const fromUrl = (url.split('?')[0] ?? '').split('.').pop()?.toLowerCase() ?? '';
  for (const candidate of [raw, fromUrl]) {
    if (candidate === 'ssa') return 'ass';
    if (candidate === 'srt' || candidate === 'vtt' || candidate === 'ass' || candidate === 'sub') return candidate;
  }
  return null;
}

/** 必须是 http(s) 且长度合理：provider 回 `file:` / `javascript:` 一律判废 */
function safeUrl(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  // 超长不是"截一段用"：截出来的地址必然取不到内容，留着只会让用户点了才知道，判废反而让"字段不全"那句话说得清
  if (raw.length > MAX_URL_CHARS) return '';
  return /^https?:\/\/\S+$/i.test(raw) ? raw : '';
}

function hitsFrom(payload: unknown): { hits: OnlineSubtitleHit[]; dropped: number; capped: boolean } {
  const rows = Array.isArray(payload) ? payload : isRecord(payload) && Array.isArray(payload.results) ? payload.results : null;
  if (!rows) throw new AppError('E_PARSE', '这个端点回的不是字幕列表，请确认地址指向字幕 provider 接口');
  const hits: OnlineSubtitleHit[] = [];
  let dropped = 0;
  for (const row of rows) {
    if (!isRecord(row)) {
      dropped += 1;
      continue;
    }
    const url = safeUrl(row.url ?? row.download ?? row.link);
    const title = textOf(row.title ?? row.name);
    const format = formatOf(row.format ?? row.ext, url);
    if (!url || !title || !format) {
      dropped += 1;
      continue;
    }
    hits.push({
      refId: textOf(row.id ?? row.guid, 120) || `#${hits.length + 1}`,
      title,
      season: numberOrZero(row.season),
      episode: numberOrZero(row.episode),
      language: langOf(row.lang ?? row.language) || 'und',
      format,
      url,
      note: textOf(row.note ?? row.description, 120) || null,
    });
    if (hits.length >= SUBTITLE_PROVIDER_MAX_HITS) break;
  }
  return { hits, dropped, capped: hits.length >= SUBTITLE_PROVIDER_MAX_HITS && rows.length > hits.length };
}

export interface SubtitleSearchInput {
  title: string;
  season?: number | null;
  episode?: number | null;
  language?: string | null;
}

/**
 * 搜索在线字幕。未配置 provider 时回空命中 + 一句"还没配置"，不抛错也不发请求：
 * 这一格在界面上是"可以先不管"的事，不是失败。
 */
export async function searchOnlineSubtitles(
  input: SubtitleSearchInput,
  opts: { signal?: AbortSignal } = {},
): Promise<OnlineSearchOutcome> {
  const settings = await settingsService.get();
  const provider = settings.subtitleProvider;
  const base = provider && provider.enabled !== false && /^https?:\/\//i.test(provider.baseUrl.trim()) ? provider.baseUrl.trim().replace(/\/+$/, '') : null;
  if (!base) {
    return { hits: [], dropped: 0, message: '还没配置字幕 provider，配好后这里才会发起搜索' };
  }
  const title = input.title.trim();
  if (!title) return { hits: [], dropped: 0, message: '要先有片名' };

  const lang = (input.language ?? provider?.language ?? settings.player.subtitle.preferredLang ?? '').trim();
  const params = new URLSearchParams({ t: title.slice(0, 120) });
  if (input.season !== null && input.season !== undefined) params.set('s', String(input.season));
  if (input.episode !== null && input.episode !== undefined) params.set('e', String(input.episode));
  if (lang) params.set('lang', lang.slice(0, 16));

  try {
    const res = await httpRequestWithMeta<unknown>(`${base}?${params.toString()}`, {
      method: 'GET',
      responseType: 'json',
      timeoutMs: SEARCH_TIMEOUT_MS,
      retries: 0,
      throwOnHttpError: false,
      signal: opts.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      logger.warn('字幕 provider 搜索失败', { host: hostOf(base), status: res.status });
      return { hits: [], dropped: 0, message: `端点回了 ${res.status}，没有命中` };
    }
    const { hits, dropped, capped } = hitsFrom(res.data);
    logger.info('字幕 provider 搜索完成', { host: hostOf(base), hits: hits.length, dropped });
    return {
      hits,
      dropped,
      message: capped
        ? `命中超过 ${SUBTITLE_PROVIDER_MAX_HITS} 条，只列出前面这些`
        : hits.length === 0
          ? '端点通了，但没有回可用的字幕'
          : null,
    };
  } catch (e) {
    const code = e instanceof AppError ? e.code : 'E_NETWORK';
    if (code === 'E_ABORTED' || code === 'E_CANCELED') return { hits: [], dropped: 0, message: '已取消' };
    logger.warn('字幕 provider 搜索异常', { host: hostOf(base), code });
    return {
      hits: [],
      dropped: 0,
      message:
        code === 'E_TIMEOUT'
          ? `端点 ${Math.round(SEARCH_TIMEOUT_MS / 1000)} 秒没回，先检查地址是否可达`
          : code === 'E_PARSE'
            ? '端点通了，但返回的形状不是字幕列表'
            : '连不上这个端点，请检查网络或地址',
    };
  }
}

/** provider 命中 → 字幕原文（已按编码解码，未做格式转换：归一 cue 是 `subtitleWorkbenchService` 的活） */
export interface ProviderSubtitleText {
  text: string;
  charset: string;
  confident: boolean;
}

/**
 * 取回一条命中的字幕正文。
 *
 * `.sub`（VobSub 位图）在这一层就挡掉：文本通道解它必然出 0 条，让 0 条去触发
 * "你的文件是坏的"那句提示，是骗人（口径同 `SubtitleManager.addLocal`）。
 */
export async function fetchProviderSubtitleText(
  hit: OnlineSubtitleHit,
  opts: { signal?: AbortSignal } = {},
): Promise<ProviderSubtitleText> {
  const url = safeUrl(hit.url);
  if (!url) throw new AppError('E_INVALID_INPUT', '这条命中的地址不是 http(s)，不予取用');
  if (hit.format === 'sub') throw new AppError('E_UNSUPPORTED_FORMAT', '.sub 是位图字幕（VobSub），本工作台不能处理');
  try {
    const res = await httpRequestWithMeta<string>(url, {
      method: 'GET',
      responseType: 'text',
      timeoutMs: FETCH_TIMEOUT_MS,
      retries: 0,
      throwOnHttpError: false,
      signal: opts.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new AppError('E_SOURCE_UNAVAILABLE', `字幕文件取不到（端点回了 ${res.status}）`);
    }
    const body = res.data ?? '';
    if (body.length === 0) throw new AppError('E_LOCAL_CORRUPT', '字幕文件是空的');
    if (body.length > SUBTITLE_PROVIDER_MAX_BYTES) {
      throw new AppError('E_INVALID_INPUT', `字幕文件超过 ${Math.floor(SUBTITLE_PROVIDER_MAX_BYTES / 1024)}KB，不予读入`);
    }
    const { decodeSubtitleBytes } = await import('@/player/subtitleCodec');
    const decoded = decodeSubtitleBytes(new TextEncoder().encode(body).buffer as ArrayBuffer, null);
    logger.info('字幕 provider 取文完成', { host: hostOf(url), chars: body.length, confident: decoded.confident });
    return { text: decoded.text, charset: decoded.charset, confident: decoded.confident };
  } catch (e) {
    // 超时与取消在 httpClient 里是 `E_TIMEOUT` / `E_ABORTED` 两个码，各自翻成用户下一步能做的动作；
    // 其余（含上面自己抛的业务码）原样上抛，不在这里把「契约不符」洗成「连不上」
    if (e instanceof AppError && e.code === 'E_TIMEOUT') {
      throw new AppError('E_TIMEOUT', `字幕文件 ${Math.round(FETCH_TIMEOUT_MS / 1000)} 秒没取回`);
    }
    if (e instanceof AppError && (e.code === 'E_ABORTED' || e.code === 'E_CANCELED')) {
      throw new AppError('E_CANCELED', '已取消');
    }
    if (e instanceof AppError) throw e;
    throw new AppError('E_NETWORK', '连不上字幕文件的地址');
  }
}

export const subtitleProviderService = {
  configuredBaseUrl,
  isProviderConfigured,
  searchOnlineSubtitles,
  fetchProviderSubtitleText,
};
