/**
 * F09：TMDB 客户端单测
 *
 * 这一层是"外发请求"的唯一门面，钉子与 F02 的 AI 客户端同族，但多两条 TMDB 特有的：
 * 1. **令牌只走 Bearer 头**：`httpClient` 在 debug 级别会把整条 URL 写日志，TMDB 官方文档里
 *    那种 `?api_key=` 的 v3 用法在这里等于把密钥写进日志文件——所以只收三段式 v4 令牌，
 *    填 v3 的 32 位十六进制 Key 直接判「不接受」，而不是"照样能用"；
 * 2. **日志里不出现片名**：查询串就是观看偏好，失败时只念 host + path + 成因；
 * 3. **关掉开关 / 没填令牌 ⇒ 零上行**，一个请求都不发；
 * 4. **成因分得开**：429 与 401 与超时与取消，用户下一步动作完全不同；
 * 5. **响应再脏也不崩**：TMDB 的 `null`/缺键/整条 URL 海报/特别篇，都归一成"这一条不要"或
 *    安全默认值，不塞空串糊弄上层。
 *
 * 只替身掉网络层；设置与 KV 走真库——令牌落库面与备份白名单是这层要验的东西。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => vi.fn());

vi.mock('@/sources/base/httpClient', () => ({ httpRequestWithMeta: http }));

import { fetchDetail, getToken, normalizeToken, readStatus, searchWorks, setToken } from '@/services/tmdbClientService';
import { settingsService, settingsForBackup } from '@/services/settingsService';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { SCRAPE_MAX_ACTORS, SCRAPE_TIMEOUT_MS } from '@/shared/constants';
import {
  BACKUP_KV_EXACT_KEYS,
  BACKUP_KV_PREFIXES,
  KV_KEY_METADATA_SCRAPE_TOKEN,
  isBackupKvKey,
} from '@/db/kvKeys';
import { readKv, resetAll } from './helpers';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature-part';
const V3_KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';

async function enable(metadataScrape: Partial<{ enabled: boolean; language: string }> = {}): Promise<void> {
  await settingsService.update({ metadataScrape: { enabled: true, language: 'zh-CN', ...metadataScrape } });
}

function payload(results: unknown[]): unknown {
  return { status: 200, data: { page: 1, results, total_pages: 1 } };
}

function loggedText(): string {
  return (vi.mocked(logger.warn).mock.calls as unknown[][]).map((c) => JSON.stringify(c)).join('\n');
}

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
  http.mockResolvedValue(payload([]));
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
});

describe('令牌这道门', () => {
  it('只收三段式 v4 令牌，v3 的 32 位十六进制 Key 判「不接受」', () => {
    expect(normalizeToken(TOKEN)).toBe(TOKEN);
    expect(normalizeToken(V3_KEY)).toBeNull();
    expect(normalizeToken(`${TOKEN}.多一段`)).toBeNull();
    expect(normalizeToken('   ')).toBeNull();
  });

  it('粘贴带来的换行与空白被抹平，超长输入截到 600', () => {
    expect(normalizeToken(`\n ${TOKEN.slice(0, 20)}\n ${TOKEN.slice(20)}  \n`)).toBe(TOKEN);
    expect((normalizeToken('a.b.'.padEnd(900, 'c')) ?? '').length).toBe(600);
  });

  it('写入的是抹平后的那一份；传空串即删除；被拒的格式绝不落库', async () => {
    expect(await setToken(`  ${TOKEN}\n`)).toEqual({ hasToken: true, rejected: false });
    expect(await readKv<string>(KV_KEY_METADATA_SCRAPE_TOKEN)).toBe(TOKEN);
    expect(await getToken()).toBe(TOKEN);
    expect(await setToken('')).toEqual({ hasToken: false, rejected: false });
    expect(await getToken()).toBeNull();
    expect(await setToken(V3_KEY)).toEqual({ hasToken: false, rejected: true });
    expect(await readKv<unknown>(KV_KEY_METADATA_SCRAPE_TOKEN)).toBeNull();
  });

  it('令牌键不在备份白名单，也不在设置对象里——整份设置进备份带不走它', async () => {
    expect(BACKUP_KV_EXACT_KEYS).not.toContain(KV_KEY_METADATA_SCRAPE_TOKEN);
    expect(BACKUP_KV_PREFIXES.some((p) => KV_KEY_METADATA_SCRAPE_TOKEN.startsWith(p))).toBe(false);
    expect(isBackupKvKey(KV_KEY_METADATA_SCRAPE_TOKEN)).toBe(false);
    await setToken(TOKEN);
    const shape = JSON.stringify(settingsForBackup(await settingsService.get()));
    expect(shape).not.toContain(TOKEN);
    expect(shape).not.toContain('themoviedb');
  });

  it('readStatus 只回答有没有，不回显内容', async () => {
    await enable({ language: 'en-US' });
    const empty = await readStatus();
    expect(empty).toEqual({ enabled: true, hasToken: false, language: 'en-US' });
    await setToken(TOKEN);
    expect(JSON.stringify(await readStatus())).not.toContain(TOKEN);
    expect((await readStatus()).hasToken).toBe(true);
  });
});

describe('前置条件不满足时零上行', () => {
  it('开关关着与没填令牌，各发 0 次请求', async () => {
    await settingsService.update({ metadataScrape: { enabled: false } });
    await setToken(TOKEN);
    expect(await searchWorks('盗梦空间', 'movie')).toMatchObject({ ok: false, kind: 'unconfigured' });
    expect(await fetchDetail(27205, 'movie')).toMatchObject({ ok: false, kind: 'unconfigured' });
    expect(http).not.toHaveBeenCalled();

    await enable();
    await setToken('');
    expect(await searchWorks('盗梦空间', 'movie')).toMatchObject({ ok: false, kind: 'no_token' });
    expect(await fetchDetail(27205, 'movie')).toMatchObject({ ok: false, kind: 'no_token' });
    expect(http).not.toHaveBeenCalled();
  });

  it('空片名不去打扰 TMDB', async () => {
    await enable();
    await setToken(TOKEN);
    expect(await searchWorks('   ', null)).toMatchObject({ ok: false, kind: 'unconfigured' });
    expect(http).not.toHaveBeenCalled();
  });
});

describe('上行请求的形状', () => {
  it('令牌只在头里，URL 带语言与 include_adult=false，一次不撤不改', async () => {
    await enable();
    await setToken(TOKEN);
    await searchWorks('  盗梦空间  ', 'movie');
    expect(http).toHaveBeenCalledTimes(1);
    const [url, options] = http.mock.calls[0] as [string, Record<string, unknown>];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe('https://api.themoviedb.org/3/search/movie');
    expect(parsed.searchParams.get('query')).toBe('盗梦空间');
    expect(parsed.searchParams.get('language')).toBe('zh-CN');
    expect(parsed.searchParams.get('include_adult')).toBe('false');
    expect(url).not.toContain(TOKEN);
    expect(url).not.toContain(V3_KEY);
    expect(options.method).toBe('GET');
    expect(options.retries).toBe(0);
    expect(options.timeoutMs).toBe(SCRAPE_TIMEOUT_MS);
    expect(options.throwOnHttpError).toBe(false);
    expect(options.responseType).toBe('json');
    expect(options.headers).toEqual({ Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' });
  });

  it('门类未知时电影与剧集各打一次，第二趟用同一份令牌', async () => {
    await enable();
    await setToken(TOKEN);
    await searchWorks('漫长的季节', null);
    expect(http).toHaveBeenCalledTimes(2);
    const paths = http.mock.calls.map((c) => (c as [string])[0].split('?')[0]);
    expect(paths).toEqual(['https://api.themoviedb.org/3/search/movie', 'https://api.themoviedb.org/3/search/tv']);
  });

  it('设置里的语言参与上行，空语言回落 zh-CN', async () => {
    await enable({ language: 'ja-JP' });
    await setToken(TOKEN);
    await searchWorks('x', 'series');
    expect((http.mock.calls[0] as [string])[0]).toContain('language=ja-JP');
    await settingsService.update({ metadataScrape: { language: '   ' } });
    await searchWorks('x', 'series');
    expect((http.mock.calls[1] as [string])[0]).toContain('language=zh-CN');
  });
});

describe('失败成因分得开，且日志里不出现片名与令牌', () => {
  const cases = [
    { label: '429', res: { status: 429, data: null }, kind: 'rate_limited' },
    { label: '401', res: { status: 401, data: null }, kind: 'unauthorized' },
    { label: '403', res: { status: 403, data: null }, kind: 'unauthorized' },
    { label: '500', res: { status: 500, data: null }, kind: 'http' },
    { label: '空内容', res: { status: 200, data: null }, kind: 'empty' },
  ];

  it.each(cases)('$label 归成 $kind', async ({ res, kind }) => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue(res);
    expect(await searchWorks('漫长的季节', 'movie')).toMatchObject({ ok: false, kind });
    expect(loggedText()).toContain(kind);
  });

  it('超时与取消分开念，其余异常算连不上', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockRejectedValueOnce(new AppError('E_TIMEOUT', '超时'));
    expect(await searchWorks('a', 'movie')).toMatchObject({ kind: 'timeout' });
    http.mockRejectedValueOnce(new AppError('E_ABORTED', '取消'));
    expect(await searchWorks('a', 'movie')).toMatchObject({ kind: 'canceled' });
    http.mockRejectedValueOnce(new Error('boom'));
    expect(await searchWorks('a', 'movie')).toMatchObject({ kind: 'network' });
  });

  it('日志只有 host、路径与成因——片名与令牌都不在其中', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({ status: 429, data: null });
    await searchWorks('漫长的季节', 'movie');
    expect(logger.warn).toHaveBeenCalledWith('TMDB 请求未成', {
      host: 'api.themoviedb.org',
      path: '/search/movie',
      kind: 'rate_limited',
    });
    expect(loggedText()).not.toContain('漫长的季节');
    expect(loggedText()).not.toContain(TOKEN);
    expect(loggedText()).not.toContain('query');
  });

  it('一次失败不挡另一半门：电影限流、剧集有结果就照常返回', async () => {
    await enable();
    await setToken(TOKEN);
    http
      .mockResolvedValueOnce({ status: 429, data: null })
      .mockResolvedValueOnce(payload([{ id: 1418, name: '漫长的季节', first_air_date: '2023-04-22' }]));
    const out = await searchWorks('漫长的季节', null);
    expect(out.ok === true && out.data.map((w) => w.tmdbId)).toEqual([1418]);
  });

  it('两边都失败时如实报第一趟的成因', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({ status: 500, data: null });
    expect(await searchWorks('x', null)).toMatchObject({ ok: false, kind: 'http' });
  });
});

describe('搜索响应的归一', () => {
  it('电影取 title/release_date，剧集取 name/first_air_date，缺 id 或缺片名的整条丢掉', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue(
      payload([
        { id: 27205, title: '盗梦空间', original_title: 'Inception', release_date: '2010-07-16', poster_path: '/abc.jpg' },
        { title: '没有编号' },
        { id: 1, title: '  ', original_title: '', original_name: '' },
        '不是对象',
        null,
      ]),
    );
    const out = await searchWorks('盗梦空间', 'movie');
    expect(out.ok === true && out.data).toHaveLength(1);
    expect(out.ok === true && out.data[0]).toMatchObject({
      tmdbId: 27205,
      mediaKind: 'movie',
      title: '盗梦空间',
      originalTitle: 'Inception',
      year: 2010,
      firstDate: '2010-07-16',
      posterPath: '/abc.jpg',
      runtimeMin: null,
      actors: [],
    });
  });

  it('未定档给 null 而不是 0，整条 URL 的海报路径不采信', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue(payload([{ id: 2, name: '某剧', release_date: '', first_air_date: null, poster_path: 'https://cdn.themoviedb.org/x.jpg' }]));
    const out = await searchWorks('某剧', 'series');
    expect(out.ok === true && out.data[0]).toMatchObject({ year: null, firstDate: null, posterPath: null, mediaKind: 'series' });
  });
});

describe('详情响应的归一', () => {
  it('电影：时长/类型/国家/制片方/演职员都补齐，特别篇与脏值不进统计', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({
      status: 200,
      data: {
        id: 27205,
        title: '盗梦空间',
        release_date: '2010-07-16',
        runtime: 148,
        tagline: '你的大脑就是案发现场',
        genres: [{ name: '科幻' }, { name: '动作' }, { name: '科幻' }, { name: '' }],
        production_countries: [{ iso_3166_1: 'us' }, { iso_3166_1: 'gb' }, { name: '法国' }],
        production_companies: [{ name: 'Legendary' }, null],
        credits: {
          cast: [...Array.from({ length: 30 }, (_, i) => ({ name: `演员${i}` })), { name: '演员0' }],
          crew: [{ job: 'Director', name: '克里斯托弗·诺兰' }, { job: 'Writer', name: '别人' }],
        },
      },
    });
    const out = await fetchDetail(27205, 'movie');
    expect(out.ok === true && out.data).toMatchObject({
      tmdbId: 27205,
      title: '盗梦空间',
      year: 2010,
      runtimeMin: 148,
      genres: ['科幻', '动作'],
      countries: ['US', 'GB'],
      studios: ['Legendary'],
      directors: ['克里斯托弗·诺兰'],
      seasonCount: null,
      episodeCount: 1,
    });
    expect(out.ok === true && out.data.actors).toHaveLength(SCRAPE_MAX_ACTORS);
    expect(http.mock.calls[0][0]).toBe('https://api.themoviedb.org/3/movie/27205?language=zh-CN&append_to_response=credits');
  });

  it('剧集：主创来自 created_by，集数只数常规季，单集时长取平均', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({
      status: 200,
      data: {
        id: 1396,
        name: '权力的游戏',
        first_air_date: '2011-04-17',
        number_of_seasons: 8,
        episode_run_time: [55, 61, 0, null],
        created_by: [{ name: '戴维·贝尼奥夫' }, { name: 'D·B·威斯' }],
        seasons: [{ season_number: 0, episode_count: 10 }, { season_number: 1, episode_count: 10 }, { season_number: 2, episode_count: 8 }],
      },
    });
    const out = await fetchDetail(1396, 'series');
    expect(out.ok === true && out.data).toMatchObject({
      mediaKind: 'series',
      year: 2011,
      runtimeMin: 58,
      directors: ['戴维·贝尼奥夫', 'D·B·威斯'],
      seasonCount: 8,
      episodeCount: 18,
    });
  });

  it('没有 number_of_seasons 时用常规季数兜底；剧集没有 created_by 才去 crew 找导演', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({
      status: 200,
      data: { id: 1, name: '某剧', seasons: [{ season_number: 1, episode_count: 3 }, { season_number: 2 }], credits: { crew: [{ job: 'Director', name: '甲' }] } },
    });
    const out = await fetchDetail(1, 'series');
    expect(out.ok === true && out.data).toMatchObject({ seasonCount: 2, directors: ['甲'], episodeCount: 3, runtimeMin: null, year: null });
  });

  it('详情读不出编号或片名时报「读不出」，不返回半条空记录', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({ status: 200, data: { overview: '只有一段简介' } });
    expect(await fetchDetail(9, 'movie')).toMatchObject({ ok: false, kind: 'empty' });
  });

  it('详情失败原样透传成因，不额外加工', async () => {
    await enable();
    await setToken(TOKEN);
    http.mockResolvedValue({ status: 401, data: null });
    expect(await fetchDetail(9, 'movie')).toMatchObject({ ok: false, kind: 'unauthorized' });
  });
});
