/**
 * 咪咕视频直连弹幕源（无凭证；只覆盖长剧）
 *
 * 链路：open-search 搜正片（只认 `isLong` 长剧）→ content-info 取分集与时长 →
 * live_barrage 按 30s 窗口拉密文分片 → AES-256-ECB 解密（见 `./miguAes`）。
 * 2026-12-17 实网探测结论：直连可达、免登录；咪咕的影视剧大多只有短视频切片与花絮（isLong=0），
 * 长剧才有完整分集与弹幕——故候选池只留长剧条目，《士兵突击》《庆余年2》这类在咪咕没有正片的
 * 会如实落空。单窗口响应上限 100 条，30s 步长是按 48 分钟长剧逐窗 100/req 的密度选的。
 */
import { DANMAKU_MIN_COMMENTS } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { seasonOfTitle } from '@/sources/douban/playMatch';
import type { DanmakuComment } from '@/types';
import { decryptMiguBarrage } from './miguAes';
import { requestWithHeaders } from './nativeHttp';
import { yearBlockedResult } from './provider';
import type { DanmakuProvider, DanmakuProviderYearBlocked, DanmakuQuery } from './provider';
import { episodeNumberOf, fetchInBatches, indexByNumber, parseDurationSec } from './segments';
import { pickCandidateDetailed, titleMatchScore, type PickResult } from './titlePick';

const SEARCH_URL = 'https://jadeite.migu.cn/search/v3/open-search';
const DETAIL_URL = 'https://v3-sc.miguvideo.com/program/v4/cont/content-info';
const BARRAGE_URL = 'https://webapi.miguvideo.com/gateway/live_barrage/videox/barrage/v2/list';

const MIGU_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';

/** 弹幕接口的固定分片步长（秒） */
const SEGMENT_STEP_SEC = 30;

const SEARCH_HEADERS: Record<string, string> = {
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Content-Type': 'application/json',
  Origin: 'https://www.miguvideo.com',
  Referer: 'https://www.miguvideo.com/',
  'User-Agent': MIGU_UA,
  appId: 'miguvideo',
  terminalId: 'www',
};

const JSON_HEADERS: Record<string, string> = { 'User-Agent': MIGU_UA };

const BARRAGE_HEADERS: Record<string, string> = {
  'User-Agent': MIGU_UA,
  appCode: 'miguvideo_default_h5',
};

/** 搜索请求的静态字段（app 端同款）：packId 是长剧频道列表，缺了只剩短视频结果 */
const SEARCH_BODY = {
  appVersion: '6.1.1.00',
  ct: 101,
  isCorrectWord: 1,
  mediaSource: 9000000,
  packId:
    '1002581,1002601,1003861,1003862,1003863,1003864,1003865,1003866,1004041,1004121,1004261,1004262,1004281,1004321,1004262,1004281,1004322,1004261,1004421,1004422,1002781,1004301,1004641,1004761,1005061,1005261,1005301,1005321,1005361,1005362,1005341,1005342,1005521,1005722,1005721,1015749,1015761,1015760,1015762,1015763,1015768,1015786,1015790,1015812,1015813,1015814,1015815,1015816,1015817,1015820,1015819,1015821',
  pageIdx: 1,
  pageSize: 20,
  sid: '1X4A395AL3XS3UV5MT8PQ1L5JUYK6KFM8VKDSDD48S5Y7YX5WY1MOUHRT6512988',
  copyrightTerminal: 3,
  searchScene: 2,
  uiVersion: 'A3.26.0',
};

interface MiguSearchAsset {
  name?: string | null;
  year?: string | number | null;
  isLong?: number | boolean | string | null;
  pID?: string | number | null;
  extraData?: { episodes?: Array<string | number> | null } | null;
}

interface MiguSearchItem {
  shortMediaAsset?: MiguSearchAsset | null;
}

interface MiguSearchResponse {
  code?: number | string | null;
  body?: { contentInfoList?: MiguSearchItem[] | null } | null;
}

interface MiguEpisode {
  pID?: string | number | null;
  name?: string | null;
  duration?: string | number | null;
  index?: string | number | null;
}

interface MiguDetailData {
  name?: string | null;
  epsID?: string | number | null;
  playing?: MiguEpisode | null;
  datas?: MiguEpisode[] | null;
}

interface MiguDetailResponse {
  code?: number | string | null;
  body?: { data?: MiguDetailData | null } | null;
}

interface MiguBarrageItem {
  msg?: string | null;
  playtime?: number | string | null;
  textcolor?: string | null;
  cStart?: string | null;
  colorList?: string | null;
  type?: string | null;
}

interface MiguBarrageResponse {
  body?: { result?: MiguBarrageItem[] | null } | null;
}

/** `isLong=1` 才是长剧（完整分集 + 弹幕）；0/缺省是短视频或花絮 */
function isLongForm(raw: MiguSearchAsset['isLong']): boolean {
  return raw === 1 || raw === true || raw === '1';
}

function parseYear(raw: string | number | null | undefined): number | null {
  const value = typeof raw === 'number' ? raw : Number.parseInt((raw ?? '').trim(), 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

interface MiguCandidate {
  /** 详情接口的条目号：优先首集 pID（上游同口径），缺省用专辑 pID */
  detailId: string;
  title: string;
  year: number | null;
  score: number;
}

/** 从搜索结果挑正片：只留长剧，季号冲突直接排除，年份只在最高片名精度的池内优选 */
function pickShow(items: MiguSearchItem[], query: DanmakuQuery): PickResult<MiguCandidate> {
  const querySeason = seasonOfTitle(query.title);
  const candidates: MiguCandidate[] = [];
  for (const item of items) {
    const asset = item?.shortMediaAsset;
    if (!asset || !isLongForm(asset.isLong) || asset.pID === undefined || asset.pID === null) continue;
    const title = (asset.name ?? '').trim();
    if (title.length === 0) continue;
    const candidateSeason = seasonOfTitle(title) ?? 1;
    if (querySeason !== null && candidateSeason !== querySeason) continue;
    const score = titleMatchScore(title, query.title);
    if (score === 0) continue;
    const firstEpisode = asset.extraData?.episodes?.[0];
    const detailId =
      firstEpisode !== undefined && firstEpisode !== null && String(firstEpisode).length > 0
        ? String(firstEpisode)
        : String(asset.pID);
    candidates.push({ detailId, title, year: parseYear(asset.year), score });
  }
  return pickCandidateDetailed(candidates, query.year);
}

async function findShow(query: DanmakuQuery): Promise<MiguCandidate | DanmakuProviderYearBlocked | null> {
  const response = await requestWithHeaders<MiguSearchResponse>(SEARCH_URL, {
    method: 'POST',
    headers: SEARCH_HEADERS,
    body: JSON.stringify({ ...SEARCH_BODY, k: query.searchTitle ?? query.title }),
    responseType: 'json',
    timeoutMs: 8000,
    retries: 0,
    signal: query.signal,
  });
  if (response?.code !== undefined && Number(response.code) !== 200) return null;
  const list = response?.body?.contentInfoList;
  const pick = pickShow(Array.isArray(list) ? list : [], query);
  if (pick.picked !== null) return pick.picked;
  return pick.yearBlocked ? yearBlockedResult(pick.candidateYears) : null;
}

async function fetchDetail(detailId: string, signal?: AbortSignal): Promise<MiguDetailData | null> {
  const response = await requestWithHeaders<MiguDetailResponse>(`${DETAIL_URL}/${encodeURIComponent(detailId)}/1`, {
    headers: JSON_HEADERS,
    responseType: 'json',
    timeoutMs: 8000,
    retries: 0,
    signal,
  });
  const data = response?.body?.data;
  return data && typeof data === 'object' ? data : null;
}

interface PickedEpisode {
  pID: string;
  durationSec: number;
}

/** 多集取 `datas` 里按 `index` 命中的那条；无 `datas` 的单片只认第 1 集（`playing`） */
function pickEpisode(detail: MiguDetailData, episode: number): PickedEpisode | null {
  const datas = Array.isArray(detail.datas) ? detail.datas : [];
  let chosen: MiguEpisode | undefined;
  if (datas.length > 0) {
    const index = indexByNumber(datas, episode, (item) => episodeNumberOf(item.index));
    chosen = index < datas.length ? datas[index] : undefined;
  } else if (episode === 1 && detail.playing) {
    chosen = detail.playing;
  }
  if (!chosen || chosen.pID === undefined || chosen.pID === null) return null;
  const durationSec = parseDurationSec(chosen.duration);
  if (durationSec === null || durationSec <= 0) return null;
  return { pID: String(chosen.pID), durationSec };
}

/** `textcolor` 常见 `FBFFFF` / `#FC4648`，也有空串（渐变弹幕）→ 依次回退渐变首色、白色 */
function parseColor(item: MiguBarrageItem): number {
  const gradientFirst = (item.colorList ?? '').split(',')[0]?.trim() ?? '';
  const raw = (item.textcolor ?? '').trim() || gradientFirst || (item.cStart ?? '').trim();
  const hex = raw.replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(hex) ? Number.parseInt(hex, 16) : 0xffffff;
}

function toComments(items: MiguBarrageItem[]): DanmakuComment[] {
  const out: DanmakuComment[] = [];
  for (const item of items) {
    const text = (item?.msg ?? '').trim();
    if (text.length === 0) continue;
    const time = Number(item.playtime);
    if (!Number.isFinite(time) || time < 0) continue;
    // `type` 是咪咕站内编码（6/4/5/chat 等），探测样本看不出位置语义，统一按滚动渲染
    out.push({ time, mode: 'scroll', color: parseColor(item), text });
  }
  return out;
}

async function fetchWindow(
  seriesId: string,
  episodeId: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<MiguBarrageItem[]> {
  const url = `${BARRAGE_URL}/${encodeURIComponent(seriesId)}/${encodeURIComponent(episodeId)}/${start}/${end}/020`;
  const response = await requestWithHeaders<string>(url, {
    headers: BARRAGE_HEADERS,
    responseType: 'text',
    timeoutMs: 8000,
    retries: 0,
    signal,
  });
  const parsed = JSON.parse(decryptMiguBarrage(String(response ?? ''))) as MiguBarrageResponse;
  const result = parsed?.body?.result;
  return Array.isArray(result) ? result : [];
}

export const miguProvider: DanmakuProvider = {
  id: 'migu',
  available: () => true,
  async match(query) {
    if (query.episode < 1) return null;
    const picked = await findShow(query);
    if (picked === null) return null;
    if ('yearBlocked' in picked) return picked;

    const detail = await fetchDetail(picked.detailId, query.signal);
    if (detail === null) return null;
    const datas = Array.isArray(detail.datas) ? detail.datas : [];
    if (datas.length > 0 && datas.length < query.episode) {
      // 集号超出分集表：不能按序号硬凑，否则取到的是别的集或直接 404
      logger.info('咪咕分集数少于请求集号，本集不做无把握的偏移匹配', {
        title: query.title,
        episode: query.episode,
        episodeCount: datas.length,
        detailId: picked.detailId,
      });
      return null;
    }
    const episode = pickEpisode(detail, query.episode);
    if (episode === null) return null;

    const episodeEpsId = detail.epsID === undefined || detail.epsID === null ? '' : String(detail.epsID);
    const seriesId = episodeEpsId.length > 0 ? episodeEpsId : picked.detailId;
    const starts: number[] = [];
    for (let start = 0; start < episode.durationSec; start += SEGMENT_STEP_SEC) starts.push(start);
    const comments = await fetchInBatches(starts, async (start) => {
      const end = Math.min(start + SEGMENT_STEP_SEC, episode.durationSec);
      return toComments(await fetchWindow(seriesId, episode.pID, start, end, query.signal));
    });

    if (comments.length === 0) {
      logger.info('咪咕弹幕分片全为空', {
        title: query.title,
        episode: query.episode,
        pID: episode.pID,
        windows: starts.length,
      });
      return null;
    }
    if (comments.length < DANMAKU_MIN_COMMENTS) {
      logger.info('咪咕弹幕条数偏低（门槛在服务层判定）', {
        episode: query.episode,
        pID: episode.pID,
        windows: starts.length,
        count: comments.length,
      });
    }
    return { comments, matchedTitle: picked.title };
  },
};
