/**
 * 咪咕直连弹幕源单测：只认长剧、选片防串片、分集命中、30s 窗口与 AES-256-ECB 解密映射
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { decryptMiguBarrage } from '@/services/danmaku/miguAes';
import { miguProvider } from '@/services/danmaku/migu';
import { logger } from '@/shared/logger';
import { httpClient } from '@/sources/base/httpClient';

vi.mock('@/sources/base/httpClient', () => ({
  httpClient: { request: vi.fn(), requestWithMeta: vi.fn() },
}));

/** 用网关同款密钥加密的样本（0-30s 窗口）：含彩字、空文本、负时间、渐变无主色 */
const FIXTURE_WINDOW0 =
  'yAQQ7aZPK4+IQFyPlfG6a+hl31PrMmWkqauqOkwb1Se0zbTJDGbnjs2XYoeXcbKJorjsG7AiE+OaBRynbXauytNl++P0Bjh2ivN6USW19OAKPBXp1ZToqswm1+9O7jI6SZ1Y1zKWQxvmW9o3uY18mV06Cnrxpn/oX4EYXzKlgbMktDk2A/HknGeMw+YE8amq13wQAgsM9A38HofVjpMG9bkLsPfaOE9UCG5W3MwvNmWe2lDSfPgTbvXDINaK51oYt5uYAJaEOQHGNvvZ/FLqxd3++J2tp+oWCYud+QL4mKg28HuDFwQDW3fbcUCF1m60fVaChhZhI1WH9hL/Do/Zq+irlbZicRWYe9TwQlWd0Xrd7T9eFqAVGXqShGUBnQdqwZNTW2olk92wMV3LE25fi8rU9n01m1muj5lph7459fOA9OxnxH199ZMEgk+T1EYFtjuMMOCIYvltu91fsTLf2FT6jV277TGYWxBs4S56bsRjCUD3rBrRYfLtdS9E6Gg8ryljNLKOXyZNEmzFENGmNw==';
/** 30-35s 窗口：一条绿字弹幕，playtime 是视频绝对秒数 */
const FIXTURE_WINDOW30 =
  'yAQQ7aZPK4+IQFyPlfG6a+hl31PrMmWkqauqOkwb1SegzpB2yug7iaHMTLcfQ591VheAtrm3zLwA62YlGxF/jnByy606pYmy12cHD1xgr9wsAdv7vWcfVwyJKGldoIkJJg2jYNsEdBw2pdwxbLaJmQ==';
/** 空结果窗口 */
const FIXTURE_EMPTY = 'yAQQ7aZPK4+IQFyPlfG6aw2nkMXgs2sSXkil/4XHJUYl5hWG0C1S705v65I5qkns';

const SEARCH_RESPONSE = {
  code: 200,
  body: {
    contentInfoList: [
      // 同名短视频排在前面：isLong=0 必须被过滤掉，否则会取到没有分集的条目
      { shortMediaAsset: { name: '水龙吟', year: '2025', isLong: 0, pID: '400000001', extraData: { episodes: ['400000002'] } } },
      {
        shortMediaAsset: {
          name: '水龙吟',
          year: '2025 ',
          isLong: 1,
          pID: '899741091',
          extraData: { episodes: ['959463747', '959463998'] },
        },
      },
      { shortMediaAsset: { name: '水龙吟观剧礼', year: '2025 ', isLong: 1, pID: '960166137', extraData: { episodes: ['960172508'] } } },
    ],
  },
};

const DETAIL_RESPONSE = {
  code: 200,
  body: {
    data: {
      name: '水龙吟',
      epsID: '899741091',
      playing: { pID: '959464008', duration: '45:07', index: '3' },
      datas: [
        { pID: '959463747', name: '《水龙吟》第01集', duration: '00:35', index: '1' },
        { pID: '959463998', name: '《水龙吟》第02集', duration: '00:40', index: '2' },
      ],
    },
  },
};

describe('decryptMiguBarrage', () => {
  it('网关密钥派生 + AES-256-ECB + PKCS#7 解出 JSON 明文（容忍换行）', () => {
    expect(JSON.parse(decryptMiguBarrage(FIXTURE_EMPTY))).toEqual({ code: 200, body: { result: [] } });
    const wrapped = `${FIXTURE_EMPTY.slice(0, 24)}\n${FIXTURE_EMPTY.slice(24)}`;
    expect(JSON.parse(decryptMiguBarrage(wrapped))).toEqual({ code: 200, body: { result: [] } });
  });

  it('空串/非法密文直接抛错（由上游按单窗口失败跳过）', () => {
    expect(() => decryptMiguBarrage('')).toThrow();
    expect(() => decryptMiguBarrage('not-base64!!')).toThrow();
  });
});

describe('miguProvider', () => {
  const mockedRequest = vi.mocked(httpClient.request);

  interface RouteOptions {
    search?: unknown;
    detail?: unknown;
    barrage?: (start: number, end: number) => unknown;
  }

  function route(options: RouteOptions = {}): void {
    const search = options.search ?? SEARCH_RESPONSE;
    const detail = options.detail ?? DETAIL_RESPONSE;
    const barrage = options.barrage ?? (() => FIXTURE_EMPTY);
    mockedRequest.mockImplementation(((url: string) => {
      if (url.startsWith('https://jadeite.migu.cn')) return Promise.resolve(search);
      if (url.startsWith('https://v3-sc.miguvideo.com')) return Promise.resolve(detail);
      const match = /\/(\d+)\/(\d+)\/020$/.exec(url);
      const value = barrage(Number(match?.[1]), Number(match?.[2]));
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    }) as never);
  }

  function barrageUrls(): string[] {
    return mockedRequest.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('live_barrage'));
  }

  beforeEach(() => {
    mockedRequest.mockReset();
  });

  it('只认长剧：isLong=0 的同名条目被排除，用首集 pID 取详情', async () => {
    route({ barrage: (start) => (start === 0 ? FIXTURE_WINDOW0 : FIXTURE_WINDOW30) });

    const result = await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 });

    expect(result).not.toBeNull();
    expect(result!.matchedTitle).toBe('水龙吟');
    const [searchUrl, searchInit] = mockedRequest.mock.calls[0]!;
    expect(searchUrl).toBe('https://jadeite.migu.cn/search/v3/open-search');
    expect(searchInit?.method).toBe('POST');
    expect(JSON.parse(String(searchInit?.body)).k).toBe('水龙吟');
    expect(searchInit?.headers).toMatchObject({ Origin: 'https://www.miguvideo.com', appId: 'miguvideo' });
    expect(mockedRequest.mock.calls[1]?.[0]).toBe(
      'https://v3-sc.miguvideo.com/program/v4/cont/content-info/959463747/1',
    );
  });

  it('搜索词用 searchTitle，不把来源标题噪声带进查询', async () => {
    route();
    await miguProvider.match({ title: '水龙吟 全40集', searchTitle: '水龙吟', year: 2025, episode: 1 });
    expect(JSON.parse(String(mockedRequest.mock.calls[0]?.[1]?.body)).k).toBe('水龙吟');
  });

  it('弹幕字段映射：颜色归一、渐变回退、空文本与负时间跳过、统一滚动', async () => {
    route({ barrage: (start) => (start === 0 ? FIXTURE_WINDOW0 : FIXTURE_WINDOW30) });

    const result = await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 });

    expect(result!.comments).toEqual([
      { time: 1, mode: 'scroll', color: 0xfbffff, text: '开场弹幕' },
      { time: 12.5, mode: 'scroll', color: 0xfc4648, text: '红字' },
      { time: 20, mode: 'scroll', color: 0xffbfc9, text: '渐变无颜色' },
      { time: 31.25, mode: 'scroll', color: 0x00ff00, text: '下一窗口' },
    ]);
  });

  it('48:37 的集按 30s 切 98 个窗口，末窗收到集末', async () => {
    const detail = {
      code: 200,
      body: {
        data: {
          name: '水龙吟',
          epsID: '899741091',
          datas: [{ pID: '959463747', duration: '48:37', index: '1' }],
        },
      },
    };
    const ranges: string[] = [];
    route({
      detail,
      barrage: (start, end) => {
        ranges.push(`${start}-${end}`);
        return FIXTURE_EMPTY;
      },
    });

    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 })).toBeNull();

    expect(ranges).toHaveLength(98);
    expect(ranges[0]).toBe('0-30');
    expect(ranges[97]).toBe('2910-2917');
    expect(barrageUrls()[0]).toBe(
      'https://webapi.miguvideo.com/gateway/live_barrage/videox/barrage/v2/list/899741091/959463747/0/30/020',
    );
    const barrageInit = mockedRequest.mock.calls.find(([url]) => String(url).includes('live_barrage'))?.[1];
    expect(barrageInit?.headers).toMatchObject({ appCode: 'miguvideo_default_h5' });
  });

  it('分集按 index 字段命中（数组顺序不可靠）', async () => {
    const detail = {
      code: 200,
      body: {
        data: {
          name: '水龙吟',
          epsID: '899741091',
          datas: [
            { pID: '959463998', duration: '00:35', index: '2' },
            { pID: '959463747', duration: '00:35', index: '1' },
          ],
        },
      },
    };
    route({ detail, barrage: (start) => (start === 0 ? FIXTURE_WINDOW0 : FIXTURE_WINDOW30) });

    await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 });

    expect(barrageUrls()[0]).toContain('/899741091/959463747/0/30/020');
  });

  it('单片（无 datas）只在第 1 集用 playing 取弹幕，其余集直接放弃', async () => {
    const detail = {
      code: 200,
      body: { data: { name: '水龙吟', playing: { pID: '968261860', duration: '00:35' } } },
    };
    route({ detail, barrage: (start) => (start === 0 ? FIXTURE_WINDOW0 : FIXTURE_EMPTY) });

    const first = await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 });
    expect(first).not.toBeNull();
    // 详情没给 epsID 时系列 id 退回详情条目号 959463747
    expect(barrageUrls()[0]).toBe(
      'https://webapi.miguvideo.com/gateway/live_barrage/videox/barrage/v2/list/959463747/968261860/0/30/020',
    );

    mockedRequest.mockClear();
    route({ detail });
    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 2 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(2);
  });

  it('单窗口失败不影响整集（返回已成功的部分）', async () => {
    route({ barrage: (start) => (start === 0 ? new Error('segment down') : FIXTURE_WINDOW30) });

    const result = await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 });

    expect(result!.comments).toEqual([{ time: 31.25, mode: 'scroll', color: 0x00ff00, text: '下一窗口' }]);
  });

  it('解密失败或空结果的窗口都静默跳过，整集全空返回 null', async () => {
    route({ barrage: (start) => (start === 0 ? 'garbage-ciphertext' : FIXTURE_EMPTY) });

    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 })).toBeNull();
  });

  it('分集数少于请求集号时放弃并留日志', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route();
      expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 5 })).toBeNull();
      expect(info).toHaveBeenCalledWith(
        '咪咕分集数少于请求集号，本集不做无把握的偏移匹配',
        expect.objectContaining({ episode: 5, episodeCount: 2 }),
      );
      expect(mockedRequest).toHaveBeenCalledTimes(2);
    } finally {
      info.mockRestore();
    }
  });

  it('年份对不上时只发一次搜索（不串到别的季）', async () => {
    route();

    const result = await miguProvider.match({ title: '水龙吟', year: 2021, episode: 1 });

    expect(result).toMatchObject({ yearBlocked: true, candidateYears: [2025] });
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('查询自带季号时，季号冲突的候选被排除（查第二季不取第三季）', async () => {
    route({
      search: {
        code: 200,
        body: {
          contentInfoList: [
            { shortMediaAsset: { name: '水龙吟 第三季', year: '2025', isLong: 1, pID: '1', extraData: { episodes: ['11'] } } },
          ],
        },
      },
    });

    expect(await miguProvider.match({ title: '水龙吟 第二季', year: 2025, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('搜索业务码非 200 / 空响应视为没有', async () => {
    route({ search: { code: 500, message: 'error' } });
    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 })).toBeNull();

    mockedRequest.mockClear();
    route({ search: {} });
    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('集号小于 1 直接放弃', async () => {
    expect(await miguProvider.match({ title: '水龙吟', year: 2025, episode: 0 })).toBeNull();
    expect(mockedRequest).not.toHaveBeenCalled();
  });
});
