/**
 * B4：WebDAV / AList 的本地目录元数据（Kodi NFO + 文件名集号）
 *
 * 此前两个适配器都没有用例，本文件同时补上这层空白：
 * - 纯函数层：NFO 解析、集号重排、海报优先级、分集名匹配；
 * - 接线层：详情/取址共用同一份顺序（集 ID 由下标推导，两边不一致就会错集），
 *   以及「目录里没有 nfo 就一个请求都不多发」。
 *
 * 回归锚点（HEAD 上必红）：`0.预告.mp4` 混在剧集里会被顶成第 1 集，
 * 真实第 1 集顺延；`tvshow.nfo` 则完全被忽略（`description` 恒为 null）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AlistAdapter } from '@/sources/alist/AlistAdapter';
import {
  LOCAL_META_LIST_CAP,
  MAX_NFO_BYTES,
  episodeTitleFromMeta,
  findNfoFileName,
  orderVideoEntries,
  parseLocalNfo,
  pickPosterEntry,
  shouldReadNfo,
} from '@/sources/mapping/localMetadata';
import { WebDavAdapter } from '@/sources/webdav/WebDavAdapter';
import type { MediaDetail, Source } from '@/types';

const TVSHOW_NFO = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<tvshow>',
  '  <title>平凡的世界</title>',
  '  <plot>&lt;p&gt;孙少安一家的三十年。&lt;/p&gt;</plot>',
  '  <premiered>1990-01-01</premiered>',
  '  <episodelist>',
  '    <episode>平凡的世界 [S01E01] 1080P.mp4</episode>',
  '    <episode>平凡的世界 [S01E02] 1080P.mp4</episode>',
  '  </episodelist>',
  '</tvshow>',
].join('');

const MOVIE_NFO = ['<movie>', '  <title>盗梦空间</title>', '  <year>2010</year>', '</movie>'].join('');

function makeSource(id: string, type: 'alist' | 'webdav', baseUrl: string): Source {
  const now = Date.now();
  return {
    id,
    key: id,
    name: `${type} 测试源`,
    type,
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl,
    pathPrefix: null,
    auth: { mode: 'token', username: null, password: null, token: 'cached-token' },
    headers: {},
    ext: { root: '/' },
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
  };
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/* ---------------- 纯函数 ---------------- */

describe('parseLocalNfo', () => {
  it('tvshow.nfo：片名/简介/年份与扁平分集名，SxxExx 不留在标题里', () => {
    const meta = parseLocalNfo(TVSHOW_NFO);
    expect(meta?.title).toBe('平凡的世界');
    expect(meta?.plot).toBe('孙少安一家的三十年。');
    expect(meta?.year).toBe(1990);
    expect(meta?.episodeMeta.map((item) => item.number)).toEqual([1, 2]);
    expect(meta?.episodeMeta.map((item) => item.title)).toEqual(['平凡的世界', '平凡的世界']);
    expect(meta?.episodeMeta[0]?.season).toBe(1);
    expect(meta?.episodeMeta[0]?.fileNameKey).toBe('平凡的世界 [s01e01] 1080p');
    expect(meta?.kind).toBe('series');
  });

  it('movie.nfo：只有片名与年份', () => {
    const meta = parseLocalNfo(MOVIE_NFO);
    expect(meta?.title).toBe('盗梦空间');
    expect(meta?.plot).toBeNull();
    expect(meta?.year).toBe(2010);
    expect(meta?.episodeMeta).toEqual([]);
    expect(meta?.episodeCount).toBe(0);
    expect(meta?.kind).toBe('movie');
  });

  // MD-02 / 决策 U2：类型只由根元素决定，与「有没有分集」无关——电影的 nfo 里也可能写
  // `<episodelist>`，反过来判不出 anime/variety（Kodi 没有这两个概念，硬给就是凭空发明）
  it('kind 只看根标签：series 算剧集，带分集列表的电影仍是电影', () => {
    expect(parseLocalNfo('<series><title>某剧</title></series>')?.kind).toBe('series');
    expect(parseLocalNfo('<movie><title>某片</title><episodelist><episode>S01E01.mp4</episode></episodelist></movie>')?.kind).toBe('movie');
    // 没有可认的根元素 → 整份 nfo 视为无元数据，而不是「类型未知的一部剧」
    expect(parseLocalNfo('<episodedetails><title>S01E01</title></episodedetails>')).toBeNull();
  });

  it('对象块分集（含 ids 嵌套）优先用标签里的集号', () => {
    const xml = [
      '<tvshow>',
      '  <title>测试剧</title>',
      '  <episodelist>',
      '    <episode>',
      '      <title>风暴前夕</title>',
      '      <season>2</season>',
      '      <episode>7</episode>',
      '      <filename>Season 2/S02E07.mkv</filename>',
      '    </episode>',
      '    <episode>',
      '      <ids><episode>9</episode></ids>',
      '    </episode>',
      '  </episodelist>',
      '</tvshow>',
    ].join('');
    const meta = parseLocalNfo(xml);
    expect(meta?.episodeMeta[0]).toEqual({
      number: 7,
      season: 2,
      title: '风暴前夕',
      fileNameKey: 's02e07',
    });
    expect(meta?.episodeMeta[1]?.number).toBe(9);
    expect(meta?.episodeMeta[1]?.title).toBeNull();
  });

  it('空串 / 非 nfo 根 / 字段缺失：返回 null 或空字段，绝不抛', () => {
    expect(parseLocalNfo('   ')).toBeNull();
    expect(parseLocalNfo('<root><title>x</title></root>')).toBeNull();
    expect(parseLocalNfo('<tvshow/>')).toEqual({
      title: null,
      plot: null,
      year: null,
      kind: 'series',
      episodeCount: 0,
      episodeMeta: [],
      actors: [],
      directors: [],
      genres: [],
      countries: [],
    });
    // 决策 U3 的正例：块数与「解析得出集号」的条数是两件事——`<episode>无编号名</episode>`
    // 也算声明了一集，缺这一格就会让「nfo 说 24 集」退化成「只有 23 集认得出编号」
    expect(parseLocalNfo('<tvshow><episode>花絮一则</episode><episode>S01E02.mp4</episode></tvshow>')).toMatchObject({
      episodeCount: 2,
      episodeMeta: [{ number: 1 }, { number: 2 }],
    });
    expect(() => parseLocalNfo('<tvshow><title>未闭合')).not.toThrow();
  });

  it('四维（演员/导演/类型/地区）按 Kodi 白名单取值：对象块取 <name>，裸串取文本', () => {
    const xml = [
      '<movie>',
      '  <title>横空出世</title>',
      '  <actor><name>李雪健</name><role>冯石</role><thumb>https://x/1.jpg</thumb></actor>',
      '  <actor><name>李幼斌</name></actor>',
      '  <actor>李雪健</actor>',
      '  <director><name>陈国星</name></director>',
      '  <genre>剧情</genre>',
      '  <genre>历史</genre>',
      '  <genre>剧情</genre>',
      '  <country>中国</country>',
      '</movie>',
    ].join('');

    const meta = parseLocalNfo(xml);
    // 对象块不能把 role 与 thumb 串进「演员」；重复的名字（含大小写差异）只留一份、按文档序
    expect(meta?.actors).toEqual(['李雪健', '李幼斌']);
    expect(meta?.directors).toEqual(['陈国星']);
    expect(meta?.genres).toEqual(['剧情', '历史']);
    expect(meta?.countries).toEqual(['中国']);
  });

  it('裸 <actor> 与 <productioncountry> 也吃；没写就是空数组，不猜也不补', () => {
    const meta = parseLocalNfo('<tvshow><actor>王扶林</actor><productioncountry>中国 大陆</productioncountry></tvshow>');
    expect(meta?.actors).toEqual(['王扶林']);
    expect(meta?.countries).toEqual(['中国 大陆']);
    expect(meta?.directors).toEqual([]);
    expect(meta?.genres).toEqual([]);
  });

  it('分集块里的四维不算整部作品的：只认目录级根元素的直接子节点', () => {
    const meta = parseLocalNfo([
      '<tvshow>',
      '  <title>三国演义</title>',
      '  <episodelist>',
      '    <episode><title>饮马黄河</title><genre>战争</genre><actor><name>鲍国安</name></actor></episode>',
      '  </episodelist>',
      '</tvshow>',
    ].join(''));
    expect(meta?.genres).toEqual([]);
    expect(meta?.actors).toEqual([]);
  });

  it('超大演员表截到上限（每轮整根替换不该背上几百 KB 的写放大）', () => {
    const many = Array.from({ length: 60 }, (_, i) => `<actor><name>演员${i}</name></actor>`).join('');
    const meta = parseLocalNfo(`<movie><title>群戏</title>${many}</movie>`);
    expect(meta?.actors).toHaveLength(LOCAL_META_LIST_CAP);
    expect(meta?.actors[0]).toBe('演员0');
  });
});

describe('orderVideoEntries', () => {
  const names = (list: string[]): Array<{ name: string }> => list.map((name) => ({ name }));
  const ordered = (list: string[]): string[] =>
    orderVideoEntries(names(list)).map((entry) => entry.name);

  it('混入无编号文件时真实集序优先，花絮落到尾部', () => {
    expect(ordered(['0.预告.mp4', 'S01E01.mp4', 'S01E02.mp4', 'S01E10.mp4'])).toEqual([
      'S01E01.mp4',
      'S01E02.mp4',
      'S01E10.mp4',
      '0.预告.mp4',
    ]);
  });

  it('跨季目录先按季再按集', () => {
    expect(ordered(['S02E01.mp4', 'S01E03.mp4', 'S01E02.mp4'])).toEqual([
      'S01E02.mp4',
      'S01E03.mp4',
      'S02E01.mp4',
    ]);
  });

  it('中文「第N集」参与重排', () => {
    expect(ordered(['第2集.mp4', '第10集.mp4', '第1集.mp4'])).toEqual([
      '第1集.mp4',
      '第2集.mp4',
      '第10集.mp4',
    ]);
  });

  it('无集号可解析时逐元素不变（电影目录行为不变）', () => {
    const files = names(['钢铁侠.mkv', '蝙蝠侠.mkv', '蜘蛛侠.mkv']);
    expect(orderVideoEntries(files)).toEqual(files);
  });

  it('仅 1 个文件带集号时不动序（单点不足以判定这是剧集目录）', () => {
    expect(ordered(['Iron Man 2.mkv', 'S01E05.mp4'])).toEqual(['Iron Man 2.mkv', 'S01E05.mp4']);
  });
});

describe('海报优先级与 NFO 定位', () => {
  it('同名图 > poster/folder/cover/banner/fanart > 第一张', () => {
    const images = [{ name: 'fanart.jpg' }, { name: 'show-cover.jpg' }, { name: '平凡的世界.jpg' }];
    expect(pickPosterEntry(images, ['平凡的世界'])?.name).toBe('平凡的世界.jpg');
    expect(pickPosterEntry(images, ['别的名字'])?.name).toBe('show-cover.jpg');
    expect(pickPosterEntry(images, [null, '', '平凡的世界'])?.name).toBe('平凡的世界.jpg');
    expect(pickPosterEntry([{ name: 'fanart.jpg' }], ['别的名字'])?.name).toBe('fanart.jpg');
    expect(pickPosterEntry([], ['x'])).toBeNull();
  });

  it('findNfoFileName 忽略大小写并返回原始名；shouldReadNfo 拦住超大文件', () => {
    expect(findNfoFileName(['TVShow.NFO', 'S01E01.mp4'])).toBe('TVShow.NFO');
    expect(findNfoFileName(['movie.nfo'])).toBe('movie.nfo');
    expect(findNfoFileName(['tvshow.txt', 'poster.jpg'])).toBeNull();
    expect(shouldReadNfo('tvshow.nfo', 2048)).toBe(true);
    expect(shouldReadNfo('tvshow.nfo', 0)).toBe(true);
    expect(shouldReadNfo('tvshow.nfo', MAX_NFO_BYTES + 1)).toBe(false);
    expect(shouldReadNfo(null, 2048)).toBe(false);
  });

  it('episodeTitleFromMeta：文件名命中 > 集号命中 > 位置命中 > null', () => {
    const meta = parseLocalNfo(TVSHOW_NFO);
    if (!meta) throw new Error('NFO 未解析出来');
    expect(episodeTitleFromMeta(meta, { fileName: 'S01E02.mp4', position: 1 })).toBe('平凡的世界');
    expect(episodeTitleFromMeta(meta, { fileName: 'S01E99.mp4', position: 5 })).toBeNull();
    expect(episodeTitleFromMeta(null, { fileName: 'x.mp4', position: 0 })).toBeNull();
  });
});

/* ---------------- WebDAV 接线 ---------------- */

/**
 * 替身缝在 xmlParser 而不是 fetch：happy-dom 的 DOMParser 会把 XML 当 HTML 解析
 * （已实测根节点变成 `<html>`），真解析器的 PROPFIND 响应在这个环境恒为 `[]`。
 * xmlParser 的字段映射不在 B4 改动面内，这里给的是它真实会产出的结构。
 */
const dav = vi.hoisted(() => ({ resources: [] as unknown[] }));

vi.mock('@/sources/webdav/xmlParser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/sources/webdav/xmlParser')>();
  return {
    ...actual,
    parseWebDavXml: () => dav.resources,
  };
});

function davFile(
  name: string,
  opts: { dir?: boolean; size?: number } = {},
): Record<string, unknown> {
  const path = `/TV/${name}`;
  return {
    href: path,
    path,
    name,
    isDir: Boolean(opts.dir),
    size: opts.dir ? 0 : (opts.size ?? 1024),
    lastModified: null,
    contentType: null,
    etag: null,
  };
}

const DAV_DIR = [
  davFile('TV', { dir: true }),
  davFile('0.预告.mp4'),
  davFile('S01E01.mp4'),
  davFile('S01E02.mp4'),
  davFile('S01E10.mp4'),
  davFile('fanart.jpg'),
  davFile('TV.jpg'),
];

describe('WebDavAdapter 接线', () => {
  const source = makeSource('webdav-1', 'webdav', 'https://dav.example.com');

  /** 按方法记账：一次 GET 就是一次 nfo 读取（PROPFIND 的响应体由 xmlParser 替身接管） */
  function stubNfo(nfoText: string | null): string[] {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push(method);
        if (method === 'PROPFIND') return textResponse('<?xml version="1.0"?><D:multistatus/>');
        if (nfoText === null) return new Response('', { status: 404 });
        return new Response(nfoText, { status: 200 });
      }),
    );
    return calls;
  }

  const nfoGets = (calls: string[]): number => calls.filter((method) => method === 'GET').length;

  function detailOf(itemId: string): Promise<MediaDetail> {
    return new WebDavAdapter().getDetail({ source, sourceItemId: itemId });
  }

  it('目录里没有 nfo：不发读取请求，标题回落目录名', async () => {
    dav.resources = DAV_DIR;
    const calls = stubNfo(TVSHOW_NFO);
    const detail = await detailOf('/TV');
    expect(nfoGets(calls)).toBe(0);
    expect(detail.item.title).toBe('TV');
    expect(detail.item.description).toBeNull();
    expect(detail.item.year).toBeNull();
  });

  it('目录里有 tvshow.nfo：元数据、集序、海报与分集名一并生效', async () => {
    dav.resources = [...DAV_DIR, davFile('tvshow.nfo', { size: 2048 })];
    const calls = stubNfo(TVSHOW_NFO);
    const detail = await detailOf('/TV');

    expect(detail.item.title).toBe('平凡的世界');
    expect(detail.item.description).toBe('孙少安一家的三十年。');
    expect(detail.item.year).toBe(1990);
    expect(detail.episodes.map((ep) => ep.number)).toEqual([1, 2, 3, 4]);
    expect(detail.episodes.map((ep) => ep.title)).toEqual([
      '平凡的世界',
      '平凡的世界',
      'S01E10',
      '0.预告',
    ]);
    expect(detail.item.posterUrl).toBe('https://dav.example.com/TV/TV.jpg');
    expect(nfoGets(calls)).toBe(1);
  });

  it('nfo 超体积上限：连读取请求都不发', async () => {
    dav.resources = [...DAV_DIR, davFile('tvshow.nfo', { size: MAX_NFO_BYTES + 10 })];
    const calls = stubNfo(TVSHOW_NFO);
    const detail = await detailOf('/TV');
    expect(nfoGets(calls)).toBe(0);
    expect(detail.item.title).toBe('TV');
    expect(detail.item.description).toBeNull();
  });

  it('nfo 读不到（404）：详情照常返回，分集名回落文件名', async () => {
    dav.resources = [...DAV_DIR, davFile('tvshow.nfo', { size: 2048 })];
    const calls = stubNfo(null);
    const detail = await detailOf('/TV');
    expect(nfoGets(calls)).toBe(1);
    expect(detail.item.description).toBeNull();
    expect(detail.episodes.map((ep) => ep.title)).toEqual([
      'S01E01',
      'S01E02',
      'S01E10',
      '0.预告',
    ]);
  });

  it('取址与详情共用同一顺序：第 2 集仍是 S01E02.mp4', async () => {
    dav.resources = [...DAV_DIR, davFile('tvshow.nfo', { size: 2048 })];
    const calls = stubNfo(TVSHOW_NFO);
    const adapter = new WebDavAdapter();
    const detail = await adapter.getDetail({ source, sourceItemId: '/TV' });
    const second = detail.episodes[1];
    const line = detail.lines[0];
    if (!second || !line) throw new Error('缺少第二集或线路');
    const playback = await adapter.resolvePlayUrl({
      source,
      mediaId: detail.item.id,
      sourceItemId: '/TV',
      lineId: line.id,
      episodeId: second.id,
    });
    expect(playback.url).toBe('https://dav.example.com/TV/S01E02.mp4');
    // 取址路径不需要元数据，不该再多读一次 nfo
    expect(nfoGets(calls)).toBe(1);
  });

  // D1（B4 真机跑出来的）：带结尾斜杠的 sourceItemId 会拼出 `/TV//`，
  // nginx merge_slashes 折叠掉看不出来，严格服务端直接 404。断言的是**发出去的 URL**。
  it('sourceItemId 带结尾斜杠或空段：PROPFIND 只落一个斜杠', async () => {
    dav.resources = DAV_DIR;
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'PROPFIND') urls.push(url);
        return textResponse('<?xml version="1.0"?><D:multistatus/>');
      }),
    );
    const adapter = new WebDavAdapter();
    await adapter.getDetail({ source, sourceItemId: '/TV/' });
    await adapter.getDetail({ source, sourceItemId: '/TV//' });
    await adapter.getDetail({ source, sourceItemId: '/' });
    expect(urls).toEqual([
      'https://dav.example.com/TV/',
      'https://dav.example.com/TV/',
      'https://dav.example.com/',
    ]);
  });
});

/* ---------------- AList 接线 ---------------- */

describe('AlistAdapter 接线', () => {
  const source = makeSource('alist-1', 'alist', 'https://alist.example.com');

  function stubAlist(nfoText: string | null): string[] {
    const calls: string[] = [];
    const impl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url.includes('/api/fs/list')) {
        return jsonResponse({
          code: 200,
          message: 'success',
          data: {
            content: [
              { name: '0.预告.mp4', size: 10, modified: '', is_dir: false, thumb: '' },
              { name: 'S01E01.mp4', size: 20, modified: '', is_dir: false, thumb: '' },
              { name: 'S01E02.mp4', size: 30, modified: '', is_dir: false, thumb: '' },
              { name: 'fanart.jpg', size: 40, modified: '', is_dir: false, thumb: '/p/TV/fanart.jpg' },
              { name: 'TV.jpg', size: 44, modified: '', is_dir: false, thumb: '/p/TV/TV.jpg' },
              { name: 'tvshow.nfo', size: 2048, modified: '', is_dir: false, thumb: '' },
            ],
          },
        });
      }
      if (url.includes('/api/fs/get')) {
        const raw = String(init?.body ?? '{}');
        const path = String(JSON.parse(raw).path);
        return jsonResponse({
          code: 200,
          message: 'success',
          data: { raw_url: `https://cdn.example.com${path}`, url: '' },
        });
      }
      if (method === 'GET' && url.includes('/api/fs/raw') && nfoText !== null) {
        return textResponse(nfoText);
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', impl);
    return calls;
  }

  it('tvshow.nfo 生效且花絮不再占第 1 集', async () => {
    stubAlist(TVSHOW_NFO);
    const detail = await new AlistAdapter().getDetail({ source, sourceItemId: '/TV' });
    expect(detail.item.title).toBe('平凡的世界');
    expect(detail.item.description).toBe('孙少安一家的三十年。');
    expect(detail.item.year).toBe(1990);
    expect(detail.episodes.map((ep) => ep.title)).toEqual(['平凡的世界', '平凡的世界', '0.预告']);
    // 目录名 TV 命中的是 TV.jpg，不是排在它前面的 fanart
    expect(detail.item.posterUrl).toBe('https://alist.example.com/p/TV/TV.jpg');
  });

  it('取址按同一顺序对齐：第 2 集 = S01E02.mp4', async () => {
    stubAlist(TVSHOW_NFO);
    const adapter = new AlistAdapter();
    const detail = await adapter.getDetail({ source, sourceItemId: '/TV' });
    const second = detail.episodes[1];
    const line = detail.lines[0];
    if (!second || !line) throw new Error('缺少第二集或线路');
    const playback = await adapter.resolvePlayUrl({
      source,
      mediaId: detail.item.id,
      sourceItemId: '/TV',
      lineId: line.id,
      episodeId: second.id,
    });
    expect(playback.url).toBe('https://cdn.example.com/TV/S01E02.mp4');
  });

  it('取址不再读 nfo（每次播放少一个请求）', async () => {
    const calls = stubAlist(TVSHOW_NFO);
    const adapter = new AlistAdapter();
    const detail = await adapter.getDetail({ source, sourceItemId: '/TV' });
    const line = detail.lines[0];
    const first = detail.episodes[0];
    if (!line || !first) throw new Error('缺少线路或第一集');
    calls.length = 0;
    await adapter.resolvePlayUrl({
      source,
      mediaId: detail.item.id,
      sourceItemId: '/TV',
      lineId: line.id,
      episodeId: first.id,
    });
    expect(calls.filter((call) => call.includes('/api/fs/raw'))).toHaveLength(0);
    expect(calls.filter((call) => call.includes('/api/fs/list'))).toHaveLength(1);
  });

  it('nfo 读不到（404）时详情照常返回', async () => {
    stubAlist(null);
    const detail = await new AlistAdapter().getDetail({ source, sourceItemId: '/TV' });
    expect(detail.item.title).toBe('TV');
    expect(detail.item.description).toBeNull();
  });

  it('同名图 thumb 是站内相对路径时绝对化（目录海报不再裂图）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          code: 200,
          message: 'success',
          data: {
            content: [
              { name: 'TV', size: 0, modified: '', is_dir: true, thumb: '' },
              { name: 'TV.jpg', size: 44, modified: '', is_dir: false, thumb: '/p/TV/TV.jpg' },
            ],
          },
        }),
      ),
    );
    const page = await new AlistAdapter().browse({
      source,
      categoryId: null,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });
    expect(page.items[0]?.posterUrl).toBe('https://alist.example.com/p/TV/TV.jpg');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
