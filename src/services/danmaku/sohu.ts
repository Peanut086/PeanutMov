/**
 * 搜狐视频直连弹幕源（无凭证；只覆盖搜狐自有版权）
 *
 * 链路：keyword 搜索（客户端 `fpc`/`timeStamp`/`code` MD5 签名，密钥嵌在网页脚本里，
 * 不是账号凭据）→ 只留 `site=1` 的搜狐自有专辑 → 播放列表取分集 vid 与时长 →
 * `dmListAll` 按 300s 窗口并发拉弹幕。
 * 2026-12-17 实网探测结论：《匆匆那年》S1E1（vid=1908145）0–300s 970 条、300–600s 984 条；
 * 《庆余年2》在搜狐是 `site=20` 的腾讯播放源，弹幕接口回 `info.vid=0`——外链专辑没有搜狐弹幕，
 * 故候选池先按 `site=1` 过滤（腾讯/芒果/优酷/爱奇艺外链一律不试）。
 * 旧 `pl.hd.sohu.com/videolist` 对搜狐自有专辑仍返回完整分集（含 playLength），
 * 外链专辑才是空对象 `{}`；`api.tv.sohu.com/v4/album/videos` 对自有专辑只回 2 集，不用。
 */
import { DANMAKU_MIN_COMMENTS } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { seasonOfTitle } from '@/sources/douban/playMatch';
import type { DanmakuComment } from '@/types';
import { md5 } from './md5';
import { requestWithHeaders } from './nativeHttp';
import { yearBlockedResult } from './provider';
import type { DanmakuProvider, DanmakuProviderYearBlocked, DanmakuQuery } from './provider';
import { episodeNumberOf, fetchInBatches, indexByNumber, parseDurationSec } from './segments';
import { pickCandidateDetailed, titleMatchScore, type PickResult } from './titlePick';

const SEARCH_URL = 'https://m.so.tv.sohu.com/search/pc/keyword';
const PLAYLIST_URL = 'https://pl.hd.sohu.com/videolist';
const DANMU_URL = 'https://api.danmu.tv.sohu.com/dmh5/dmListAll';

/** 网页搜索签名密钥（客户端脚本内常量，非账号/开发者凭据） */
const SEARCH_SECRET = 'vxWaXm3C5SA9&fpc';
/** 历史播放列表接口的公开 api_key（网页播放器同款） */
const PLAYLIST_API_KEY = 'f351515304020cad28c92f70f002261c';

const SOHU_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

/** 弹幕接口的固定分片步长（秒） */
const SEGMENT_STEP_SEC = 300;

const SEARCH_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Referer: 'https://tv.sohu.com/',
  Origin: 'https://tv.sohu.com',
  'User-Agent': SOHU_UA,
};

const JSON_HEADERS: Record<string, string> = {
  'User-Agent': SOHU_UA,
  Referer: 'https://tv.sohu.com/',
};

interface SohuSearchItem {
  aid?: number | string | null;
  site?: number | string | null;
  album_name?: string | null;
  year?: number | string | null;
  year_name?: string | null;
  is_trailer?: number | string | null;
  corner_mark?: { text?: string | null } | null;
  meta?: Array<string | { txt?: string | null }> | null;
}

interface SohuSearchResponse {
  status?: number | string | null;
  data?: { items?: SohuSearchItem[] | null } | null;
}

interface SohuPlaylistVideo {
  vid?: number | string | null;
  order?: number | string | null;
  ep?: number | string | null;
  playLength?: number | string | null;
  site?: number | string | null;
}

interface SohuPlaylistResponse {
  videos?: SohuPlaylistVideo[] | null;
}

interface SohuDanmakuStyle {
  c?: string | number | null;
  p?: string | null;
}

interface SohuDanmakuItem {
  v?: number | string | null;
  c?: string | null;
  t?: string | SohuDanmakuStyle | null;
}

interface SohuDanmakuResponse {
  status?: number | string | null;
  info?: {
    vid?: number | string | null;
    comments?: SohuDanmakuItem[] | null;
  } | null;
}

/** 搜索签名参数：fpc 随意、code 必须由同一 fpc 与 timeStamp 计算 */
function buildSearchUrl(keyword: string): string {
  const fpc = md5(`sohu-${Math.random()}${Date.now()}`);
  const timeStamp = Date.now().toString();
  const params = new URLSearchParams({
    key: keyword,
    type: '1',
    page: '1',
    page_size: '20',
    user_id: '',
    tabsChosen: '0',
    poster: '4',
    tuple: '6',
    extSource: '1',
    show_star_detail: '3',
    pay: '1',
    hl: '3',
    uid: String(Math.floor(Date.now() * 1000)),
    passport: '',
    plat: '-1',
    ssl: '0',
    fpc,
    timeStamp,
    code: md5(`${timeStamp}${fpc}${SEARCH_SECRET}`),
  });
  return `${SEARCH_URL}?${params.toString()}`;
}

function plainTitle(raw: string | null | undefined): string {
  return (raw ?? '').replace(/<<<|>>>/g, '').trim();
}

function parseYear(item: SohuSearchItem): number | null {
  const direct = Number.parseInt(String(item.year ?? '').trim(), 10);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const named = Number.parseInt(String(item.year_name ?? '').trim(), 10);
  if (Number.isFinite(named) && named > 0) return named;
  const metaText = (item.meta ?? [])
    .map((entry) => (typeof entry === 'string' ? entry : (entry?.txt ?? '')))
    .join(' ');
  const match = /((?:19|20)\d{2})年?/.exec(metaText);
  return match ? Number(match[1]) : null;
}

interface SohuCandidate {
  aid: string;
  title: string;
  year: number | null;
  score: number;
}

/** 从搜索结果挑正片：只留搜狐自有专辑（site=1），预告与视频切片不进候选池 */
function pickShow(items: SohuSearchItem[], query: DanmakuQuery): PickResult<SohuCandidate> {
  const querySeason = seasonOfTitle(query.title);
  const candidates: SohuCandidate[] = [];
  for (const item of items) {
    if (!item || Number(item.site) !== 1) continue;
    if (Number(item.is_trailer) === 1) continue;
    if (item.corner_mark?.text === '预告') continue;
    const aid = String(item.aid ?? '').trim();
    if (!/^\d+$/.test(aid) || aid === '0') continue;
    const title = plainTitle(item.album_name);
    if (title.length === 0) continue;
    const candidateSeason = seasonOfTitle(title) ?? 1;
    if (querySeason !== null && candidateSeason !== querySeason) continue;
    const score = titleMatchScore(title, query.title);
    if (score === 0) continue;
    candidates.push({ aid, title, year: parseYear(item), score });
  }
  return pickCandidateDetailed(candidates, query.year);
}

async function findShow(query: DanmakuQuery): Promise<SohuCandidate | DanmakuProviderYearBlocked | null> {
  const response = await requestWithHeaders<SohuSearchResponse>(buildSearchUrl(query.searchTitle ?? query.title), {
    headers: SEARCH_HEADERS,
    responseType: 'json',
    timeoutMs: 8000,
    retries: 0,
    signal: query.signal,
  });
  if (response?.status !== undefined && Number(response.status) !== 200) return null;
  const list = response?.data?.items;
  const pick = pickShow(Array.isArray(list) ? list : [], query);
  if (pick.picked !== null) return pick.picked;
  return pick.yearBlocked ? yearBlockedResult(pick.candidateYears) : null;
}

/** 播放列表响应含 GBK 中文标题，只按 UTF-8 读结构字段（vid/order/playLength/site 均为 ASCII） */
async function fetchVideos(aid: string, signal?: AbortSignal): Promise<SohuPlaylistVideo[]> {
  const url = `${PLAYLIST_URL}?playlistid=${encodeURIComponent(aid)}&api_key=${PLAYLIST_API_KEY}`;
  const text = await requestWithHeaders<string>(url, {
    headers: JSON_HEADERS,
    responseType: 'text',
    timeoutMs: 8000,
    retries: 0,
    signal,
  });
  const raw = String(text ?? '').trim();
  if (raw.length === 0) return [];
  const parsed = JSON.parse(raw) as SohuPlaylistResponse;
  return Array.isArray(parsed?.videos) ? parsed.videos : [];
}

function parseColor(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0xffffff;
  const text = String(raw).trim();
  if (text.length === 0) return 0xffffff;
  if (/^\d+$/.test(text)) {
    const value = Number.parseInt(text, 10);
    return value >= 0 && value <= 0xffffff ? value : 0xffffff;
  }
  const hex = text.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(hex) ? Number.parseInt(hex, 16) : 0xffffff;
}

/** 样式字段 `t`：缺省或字符串 `"df"` 是默认白字滚动；对象时 `p` 字母 t 顶部 / b 底部 / m 滚动 */
function parseStyle(raw: SohuDanmakuItem['t']): { color: number; mode: DanmakuComment['mode'] } {
  if (raw === null || raw === undefined || typeof raw !== 'object') return { color: 0xffffff, mode: 'scroll' };
  const mode = raw.p === 't' ? 'top' : raw.p === 'b' ? 'bottom' : 'scroll';
  return { color: parseColor(raw.c), mode };
}

function toComments(items: SohuDanmakuItem[]): DanmakuComment[] {
  const out: DanmakuComment[] = [];
  for (const item of items) {
    const text = String(item?.c ?? '').trim();
    if (text.length === 0) continue;
    const time = Number(item.v);
    if (!Number.isFinite(time) || time < 0) continue;
    const { color, mode } = parseStyle(item.t);
    out.push({ time, mode, color, text });
  }
  return out;
}

async function fetchWindow(
  aid: string,
  vid: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<SohuDanmakuItem[]> {
  const url =
    `${DANMU_URL}?act=dmlist_v2&vid=${encodeURIComponent(vid)}&aid=${encodeURIComponent(aid)}` +
    `&pct=2&time_begin=${start}&time_end=${end}&dct=1&request_from=h5_js`;
  const response = await requestWithHeaders<SohuDanmakuResponse>(url, {
    headers: JSON_HEADERS,
    responseType: 'json',
    timeoutMs: 8000,
    retries: 0,
    signal,
  });
  const list = response?.info?.comments;
  return Array.isArray(list) ? list : [];
}

export const sohuProvider: DanmakuProvider = {
  id: 'sohu',
  available: () => true,
  async match(query) {
    if (query.episode < 1) return null;
    const picked = await findShow(query);
    if (picked === null) return null;
    if ('yearBlocked' in picked) return picked;

    const videos = await fetchVideos(picked.aid, query.signal);
    if (videos.length === 0) {
      logger.info('搜狐分集列表为空（专辑可能不是搜狐自有播放源）', {
        title: query.title,
        episode: query.episode,
        aid: picked.aid,
      });
      return null;
    }
    if (videos.length < query.episode) {
      logger.info('搜狐分集数少于请求集号，本集不做无把握的偏移匹配', {
        title: query.title,
        episode: query.episode,
        episodeCount: videos.length,
        aid: picked.aid,
      });
      return null;
    }
    const index = indexByNumber(
      videos,
      query.episode,
      (video) => episodeNumberOf(video.order) ?? episodeNumberOf(video.ep),
    );
    const chosen = videos[index];
    if (chosen === undefined || chosen.vid === undefined || chosen.vid === null || String(chosen.vid).length === 0) {
      return null;
    }
    const vid = String(chosen.vid);
    if (chosen.site !== undefined && chosen.site !== null && Number(chosen.site) !== 1) {
      logger.info('搜狐分集不是搜狐播放源，跳过弹幕', {
        title: query.title,
        episode: query.episode,
        vid,
        site: chosen.site,
      });
      return null;
    }
    const durationRaw = parseDurationSec(chosen.playLength);
    const durationSec = durationRaw === null ? 0 : Math.ceil(durationRaw);
    if (durationSec <= 0) {
      logger.info('搜狐分集时长缺失，无法按窗口拉取弹幕', {
        title: query.title,
        episode: query.episode,
        vid,
      });
      return null;
    }

    const starts: number[] = [];
    for (let start = 0; start < durationSec; start += SEGMENT_STEP_SEC) starts.push(start);
    const comments = await fetchInBatches(starts, async (start) => {
      const end = Math.min(start + SEGMENT_STEP_SEC, durationSec);
      return toComments(await fetchWindow(picked.aid, vid, start, end, query.signal));
    });

    if (comments.length === 0) {
      logger.info('搜狐弹幕分片全为空', {
        title: query.title,
        episode: query.episode,
        vid,
        windows: starts.length,
      });
      return null;
    }
    if (comments.length < DANMAKU_MIN_COMMENTS) {
      logger.info('搜狐弹幕条数偏低（门槛在服务层判定）', {
        episode: query.episode,
        vid,
        windows: starts.length,
        count: comments.length,
      });
    }
    return { comments, matchedTitle: picked.title };
  },
};
