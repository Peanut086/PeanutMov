/**
 * 搜狐直连弹幕源单测：搜索签名、只认搜狐自有专辑、按 order 命中分集、300s 窗口与样式映射
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { md5 } from '@/services/danmaku/md5';
import { sohuProvider } from '@/services/danmaku/sohu';
import { logger } from '@/shared/logger';
import { httpClient } from '@/sources/base/httpClient';

vi.mock('@/sources/base/httpClient', () => ({
  httpClient: { request: vi.fn(), requestWithMeta: vi.fn() },
}));

const SEARCH_RESPONSE = {
  status: 200,
  data: {
    items: [
      // 外链专辑（腾讯播放源，site=20）：搜狐不提供弹幕，必须在候选池被过滤
      { aid: 1001243395, site: 20, album_name: '<<<庆余年>>> <<<第二季>>>', year: 2024, is_trailer: 0 },
      // 预告片：is_trailer=1 / 角标文字都要排除
      { aid: 996460, site: 1, album_name: '匆匆那年', year: 2014, is_trailer: 1 },
      { aid: 996461, site: 1, album_name: '匆匆那年', year: 2014, corner_mark: { type: 4, text: '预告' } },
      // 视频切片没有专辑号
      { aid: 0, site: 1, album_name: '匆匆那年第一季', year: 2014, is_trailer: 0 },
      // 正片：搜狐自制
      {
        aid: 6906306,
        site: 1,
        album_name: '<<<匆匆那年>>>第一季',
        year: 2014,
        is_trailer: 0,
        corner_mark: { type: 1, text: '自制' },
        meta: [{ txt: '16集全' }, { txt: '电视剧 | 内地 | 2014年' }],
      },
      { aid: 1001226538, site: 20, album_name: '<<<匆匆那年>>>（普通话版）', year: 2019, is_trailer: 0 },
    ],
  },
};

/** 分集数组故意乱序：必须按 order 字段命中，不能按数组下标 */
const PLAYLIST_RESPONSE = {
  videos: [
    { vid: 1908151, order: '2', ep: 2, playLength: 2941.974, site: 1 },
    { vid: 1908145, order: '1', ep: 1, playLength: 2541.732, site: 1 },
  ],
};

const WINDOW0 = {
  status: 1,
  info: {
    vid: 1908145,
    comments: [
      { v: 2, c: '顶部紫字', t: { c: '14956591', p: 't' } },
      { v: 7, c: '滚动绿字', t: { c: '14266742', p: 'm' } },
      { v: 132, c: '底部', t: { c: '8791802', p: 'b' } },
      { v: 3, c: '默认白字', t: 'df' },
      { v: 4, c: '十六进制红字', t: { c: '#ff0000', p: 't' } },
      { v: 5, c: '  ', t: 'df' },
      { v: -1, c: '负时间', t: 'df' },
      { v: 6, c: '非法颜色', t: { c: 'not-a-color', p: 'm' } },
    ],
  },
};

const EMPTY_WINDOW = { status: 1, info: { vid: 1908145, comments: [] } };
const VID_ZERO_WINDOW = { status: 1, info: { vid: 0, comments: [] } };

const MAPPED_COMMENTS = [
  { time: 2, mode: 'top', color: 14956591, text: '顶部紫字' },
  { time: 7, mode: 'scroll', color: 14266742, text: '滚动绿字' },
  { time: 132, mode: 'bottom', color: 8791802, text: '底部' },
  { time: 3, mode: 'scroll', color: 0xffffff, text: '默认白字' },
  { time: 4, mode: 'top', color: 0xff0000, text: '十六进制红字' },
  { time: 6, mode: 'scroll', color: 0xffffff, text: '非法颜色' },
];

describe('sohuProvider', () => {
  const mockedRequest = vi.mocked(httpClient.request);

  interface RouteOptions {
    search?: unknown;
    playlist?: unknown;
    barrage?: (vid: string, aid: string, start: number, end: number) => unknown;
  }

  function route(options: RouteOptions = {}): void {
    const search = options.search ?? SEARCH_RESPONSE;
    const playlist = options.playlist ?? PLAYLIST_RESPONSE;
    const barrage = options.barrage ?? (() => EMPTY_WINDOW);
    mockedRequest.mockImplementation(((url: string) => {
      if (url.startsWith('https://m.so.tv.sohu.com/search/pc/keyword')) return Promise.resolve(search);
      if (url.startsWith('https://pl.hd.sohu.com/videolist')) {
        return Promise.resolve(typeof playlist === 'string' ? playlist : JSON.stringify(playlist));
      }
      if (url.startsWith('https://api.danmu.tv.sohu.com/dmh5/dmListAll')) {
        const parsed = new URL(url);
        const value = barrage(
          parsed.searchParams.get('vid') ?? '',
          parsed.searchParams.get('aid') ?? '',
          Number(parsed.searchParams.get('time_begin')),
          Number(parsed.searchParams.get('time_end')),
        );
        return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
      }
      return Promise.reject(new Error(`unexpected request: ${url}`));
    }) as never);
  }

  function barrageUrls(): string[] {
    return mockedRequest.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('dmListAll'));
  }

  beforeEach(() => {
    mockedRequest.mockReset();
  });

  it('搜索带客户端签名，key 用 searchTitle；只认 site=1 专辑并去掉高亮标记', async () => {
    route({ barrage: (_vid, _aid, start) => (start === 0 ? WINDOW0 : EMPTY_WINDOW) });

    const result = await sohuProvider.match({ title: '匆匆那年 全16集', searchTitle: '匆匆那年', year: 2014, episode: 1 });

    expect(result).not.toBeNull();
    expect(result!.matchedTitle).toBe('匆匆那年第一季');
    const [searchUrl, searchInit] = mockedRequest.mock.calls[0]!;
    const parsed = new URL(String(searchUrl));
    expect(`${parsed.origin}${parsed.pathname}`).toBe('https://m.so.tv.sohu.com/search/pc/keyword');
    expect(parsed.searchParams.get('key')).toBe('匆匆那年');
    expect(parsed.searchParams.get('type')).toBe('1');
    expect(parsed.searchParams.get('page_size')).toBe('20');
    const fpc = parsed.searchParams.get('fpc') ?? '';
    const timeStamp = parsed.searchParams.get('timeStamp') ?? '';
    expect(fpc).toMatch(/^[0-9a-f]{32}$/);
    expect(timeStamp).toMatch(/^\d+$/);
    expect(parsed.searchParams.get('code')).toBe(md5(`${timeStamp}${fpc}vxWaXm3C5SA9&fpc`));
    expect(searchInit?.headers).toMatchObject({ Origin: 'https://tv.sohu.com', Referer: 'https://tv.sohu.com/' });

    expect(mockedRequest.mock.calls[1]?.[0]).toBe(
      'https://pl.hd.sohu.com/videolist?playlistid=6906306&api_key=f351515304020cad28c92f70f002261c',
    );
    expect(mockedRequest.mock.calls[1]?.[1]?.headers).toMatchObject({ Referer: 'https://tv.sohu.com/' });
  });

  it('外链专辑、预告片、切片都不进候选池：只有这些结果时直接放弃且不拉分集', async () => {
    route({
      search: {
        status: 200,
        data: {
          items: [
            { aid: 1001243395, site: 20, album_name: '<<<庆余年>>> <<<第二季>>>', year: 2024, is_trailer: 0 },
            { aid: 996460, site: 1, album_name: '匆匆那年', year: 2014, is_trailer: 1 },
            { aid: 996461, site: 1, album_name: '匆匆那年', year: 2014, corner_mark: { type: 4, text: '预告' } },
            { aid: 0, site: 1, album_name: '匆匆那年第一季', year: 2014, is_trailer: 0 },
          ],
        },
      },
    });

    expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);

    mockedRequest.mockClear();
    route({
      search: {
        status: 200,
        data: {
          items: [{ aid: 1001243395, site: 20, album_name: '庆余年第二季', year: 2024, is_trailer: 0 }],
        },
      },
    });
    expect(await sohuProvider.match({ title: '庆余年第二季', year: 2024, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('分集按 order 字段命中（数组顺序不可靠）', async () => {
    route({ barrage: (_vid, _aid, start) => (start === 0 ? WINDOW0 : EMPTY_WINDOW) });

    await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 });
    expect(barrageUrls()[0]).toContain('vid=1908145&aid=6906306');

    mockedRequest.mockClear();
    await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 2 });
    expect(barrageUrls()[0]).toContain('vid=1908151&aid=6906306');
  });

  it('300s 窗口：42:22 的集按 2542s 切 9 窗，末窗收到集末', async () => {
    const ranges: string[] = [];
    route({
      barrage: (_vid, _aid, start, end) => {
        ranges.push(`${start}-${end}`);
        return EMPTY_WINDOW;
      },
    });

    expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();

    expect(ranges).toEqual([
      '0-300',
      '300-600',
      '600-900',
      '900-1200',
      '1200-1500',
      '1500-1800',
      '1800-2100',
      '2100-2400',
      '2400-2542',
    ]);
    expect(barrageUrls()[0]).toBe(
      'https://api.danmu.tv.sohu.com/dmh5/dmListAll?act=dmlist_v2&vid=1908145&aid=6906306&pct=2&time_begin=0&time_end=300&dct=1&request_from=h5_js',
    );
    const barrageInit = mockedRequest.mock.calls.find(([url]) => String(url).includes('dmListAll'))?.[1];
    expect(barrageInit?.headers).toMatchObject({ Referer: 'https://tv.sohu.com/' });
  });

  it('弹幕字段映射：p 字母定位、十进制/十六进制颜色、默认样式、空文本与负时间跳过', async () => {
    route({ barrage: (_vid, _aid, start) => (start === 0 ? WINDOW0 : EMPTY_WINDOW) });

    const result = await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 });

    expect(result!.comments).toEqual(MAPPED_COMMENTS);
  });

  it('单窗口失败不影响整集（返回已成功的部分）', async () => {
    route({
      barrage: (_vid, _aid, start) => {
        if (start === 0) return new Error('segment down');
        return start === 300 ? WINDOW0 : EMPTY_WINDOW;
      },
    });

    const result = await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 });

    expect(result!.comments).toEqual(MAPPED_COMMENTS);
  });

  it('弹幕全空（info.vid=0）返回 null 并留日志', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route({ barrage: () => VID_ZERO_WINDOW });

      expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
      expect(info).toHaveBeenCalledWith(
        '搜狐弹幕分片全为空',
        expect.objectContaining({ episode: 1, vid: '1908145', windows: 9 }),
      );
      expect(barrageUrls()).toHaveLength(9);
    } finally {
      info.mockRestore();
    }
  });

  it('分集列表为空（旧接口回 {}）时返回 null 并留日志', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route({ playlist: '{}' });

      expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
      expect(info).toHaveBeenCalledWith(
        '搜狐分集列表为空（专辑可能不是搜狐自有播放源）',
        expect.objectContaining({ episode: 1, aid: '6906306' }),
      );
      expect(mockedRequest).toHaveBeenCalledTimes(2);
    } finally {
      info.mockRestore();
    }
  });

  it('分集数少于请求集号时放弃并留日志', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route();

      expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 5 })).toBeNull();
      expect(info).toHaveBeenCalledWith(
        '搜狐分集数少于请求集号，本集不做无把握的偏移匹配',
        expect.objectContaining({ episode: 5, episodeCount: 2 }),
      );
      expect(mockedRequest).toHaveBeenCalledTimes(2);
    } finally {
      info.mockRestore();
    }
  });

  it('分集时长缺失时返回 null 并留日志，不发弹幕请求', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route({ playlist: { videos: [{ vid: 1908145, order: '1', playLength: 0, site: 1 }] } });

      expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
      expect(info).toHaveBeenCalledWith('搜狐分集时长缺失，无法按窗口拉取弹幕', expect.objectContaining({ vid: '1908145' }));
      expect(barrageUrls()).toHaveLength(0);
    } finally {
      info.mockRestore();
    }
  });

  it('分集不是搜狐播放源时跳过（不向弹幕接口发请求）', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      route({ playlist: { videos: [{ vid: 1908145, order: '1', playLength: 2541.732, site: 20 }] } });

      expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
      expect(info).toHaveBeenCalledWith('搜狐分集不是搜狐播放源，跳过弹幕', expect.objectContaining({ vid: '1908145' }));
      expect(barrageUrls()).toHaveLength(0);
    } finally {
      info.mockRestore();
    }
  });

  it('年份对不上时只发一次搜索（不串到别的季）', async () => {
    route();

    const result = await sohuProvider.match({ title: '匆匆那年', year: 2021, episode: 1 });

    expect(result).toMatchObject({ yearBlocked: true, candidateYears: [2014] });
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('year 缺失时从 meta 文本回退解析年份', async () => {
    route({
      search: {
        status: 200,
        data: {
          items: [
            {
              aid: 6906306,
              site: 1,
              album_name: '<<<匆匆那年>>>第一季',
              is_trailer: 0,
              meta: [{ txt: '16集全' }, { txt: '电视剧 | 内地 | 2014年' }],
            },
          ],
        },
      },
      barrage: (_vid, _aid, start) => (start === 0 ? WINDOW0 : EMPTY_WINDOW),
    });

    const result = await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 });

    expect(result).not.toBeNull();
    expect(result!.matchedTitle).toBe('匆匆那年第一季');
  });

  it('查询自带季号时，季号冲突的候选被排除（查第三季不取第二季）', async () => {
    route({
      search: {
        status: 200,
        data: {
          items: [{ aid: 6906306, site: 1, album_name: '匆匆那年 第二季', year: 2014, is_trailer: 0 }],
        },
      },
    });

    expect(await sohuProvider.match({ title: '匆匆那年 第三季', year: 2014, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('搜索业务码非 200 / 空响应视为没有', async () => {
    route({ search: { status: 500, statusText: 'error' } });
    expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();

    mockedRequest.mockClear();
    route({ search: {} });
    expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 1 })).toBeNull();
    expect(mockedRequest).toHaveBeenCalledTimes(1);
  });

  it('集号小于 1 直接放弃', async () => {
    expect(await sohuProvider.match({ title: '匆匆那年', year: 2014, episode: 0 })).toBeNull();
    expect(mockedRequest).not.toHaveBeenCalled();
  });
});
