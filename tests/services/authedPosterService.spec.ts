import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authedPosterService } from '@/services/authedPosterService';
import { WebDavAdapter } from '@/sources/webdav/WebDavAdapter';
import type { Source } from '@/types';

/**
 * D2：带鉴权源的封面「带头取字节 → blob」
 *
 * 真机翻出来的缺陷：`GET /TV/poster.jpg` 不带 Authorization 恒 401，
 * 详情页海报只能落到片名兜底图。这里锁的是通路本身：
 * 什么时候该发请求、发的时候带谁的头、结果怎么复用、失败怎么退。
 *
 * 「哪些源要带头」来自 `trackSources`（由 `sourceService.list()` 喂），判定是同步的——
 * 组件在渲染那一刻就要知道答案，不能为了问一句去等一次 IndexedDB。
 */

function makeSource(id: string, type: Source['type'], auth: Source['auth']): Source {
  const now = Date.now();
  return {
    id,
    key: id,
    name: `${type} 测试源`,
    type,
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://dav.example.com',
    pathPrefix: null,
    auth,
    headers: {},
    ext: { root: '/' },
    subscriptionId: null,
    warning: null,
    lastErrorCode: null,
    health: 'unknown',
    healthCheckedAt: null,
    createdAt: now,
    updatedAt: now,
  } as Source;
}

const NONE: Source['auth'] = { mode: 'none', username: null, password: null, token: null };
const WEBDAV = makeSource('dav-1', 'webdav', { mode: 'basic', username: 'peanut', password: 'test1234', token: null });
/** 站点源没有 `resourceHeaders`：封面本就该 `<img>` 直连 */
const SITE = makeSource('site-1', 'site', NONE);

const POSTER = 'https://dav.example.com/TV/poster.jpg';

interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const raw = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(url), headers: Object.fromEntries(Object.entries(raw)) });
      return handler(url, init);
    }),
  );
  return calls;
}

const imageResponse = (): Response =>
  new Response(new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' }), { status: 200 });

let created: string[];
let revoked: string[];
let seq: number;

beforeEach(() => {
  authedPosterService.clear();
  authedPosterService.trackSources([]);
  created = [];
  revoked = [];
  seq = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = `blob:test/${(seq += 1)}`;
    created.push(url);
    void blob;
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('authedPosterService.trackSources', () => {
  it('只有适配器实现 resourceHeaders 的源才登记（站点源不在此列）', () => {
    authedPosterService.trackSources([WEBDAV, SITE]);
    expect(authedPosterService.needsHeaders('dav-1')).toBe(true);
    expect(authedPosterService.needsHeaders('site-1')).toBe(false);
  });

  it('禁用的源不登记，重新登记会剔除已删除的源', () => {
    authedPosterService.trackSources([WEBDAV, { ...SITE, enabled: true }]);
    authedPosterService.trackSources([{ ...WEBDAV, enabled: false }]);
    expect(authedPosterService.needsHeaders('dav-1')).toBe(false);

    authedPosterService.trackSources([WEBDAV]);
    expect(authedPosterService.needsHeaders('site-1')).toBe(false);
  });

  it('没有源身份（豆瓣聚合 / 下载分组）：同步就是 false', () => {
    authedPosterService.trackSources([WEBDAV]);
    expect(authedPosterService.needsHeaders(null)).toBe(false);
    expect(authedPosterService.needsHeaders(undefined)).toBe(false);
    expect(authedPosterService.needsHeaders('unknown-id')).toBe(false);
  });
});

describe('authedPosterService.objectUrlOf', () => {
  it('未登记的源：零请求，原地址照用（渲染时机不因鉴权而变）', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([SITE]);
    await expect(authedPosterService.objectUrlOf('site-1', POSTER)).resolves.toBeNull();
    await expect(authedPosterService.objectUrlOf('unknown-id', POSTER)).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('非 http(s) 地址（片名兜底图、blob、本地文件）：一律不动', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    await expect(authedPosterService.objectUrlOf('dav-1', 'data:image/svg+xml;base64,AAA')).resolves.toBeNull();
    await expect(authedPosterService.objectUrlOf('dav-1', 'blob:test/9')).resolves.toBeNull();
    await expect(authedPosterService.objectUrlOf('dav-1', '/local/cover.jpg')).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('WebDAV 源：带头取字节并给出 blob 地址', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    const objectUrl = await authedPosterService.objectUrlOf('dav-1', POSTER);
    expect(objectUrl).toBe('blob:test/1');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(POSTER);
    // Basic 头与起播 / nfo 同一份口径
    expect(calls[0]?.headers.Authorization).toMatch(/^Basic /);
  });

  it('token 模式的源直接用存量 token（不再拼 Basic）', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([makeSource('dav-2', 'webdav', { ...NONE, mode: 'token', token: 'cached-token' })]);
    await authedPosterService.objectUrlOf('dav-2', POSTER);
    expect(calls[0]?.headers.Authorization).toBe('cached-token');
  });

  it('源没有凭据（头为空）：不发图片请求，退回原地址', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([makeSource('dav-3', 'webdav', NONE)]);
    await expect(authedPosterService.objectUrlOf('dav-3', POSTER)).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('同一张图第二次命中缓存：零请求零重复流转', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    const first = await authedPosterService.objectUrlOf('dav-1', POSTER);
    const second = await authedPosterService.objectUrlOf('dav-1', POSTER);
    expect(second).toBe(first);
    expect(calls).toHaveLength(1);
    expect(created).toHaveLength(1);
  });

  it('并发同一张图只取一次（收藏墙 30 张不会并发打源）', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => authedPosterService.objectUrlOf('dav-1', POSTER)),
    );
    expect(new Set(results).size).toBe(1);
    expect(calls).toHaveLength(1);
    expect(created).toHaveLength(1);
  });

  it('鉴权头取一次就复用：并发多张图不会换多次 token', async () => {
    const calls = stubFetch(imageResponse);
    const headerSpy = vi.spyOn(WebDavAdapter.prototype, 'resourceHeaders');
    authedPosterService.trackSources([WEBDAV]);
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => authedPosterService.objectUrlOf('dav-1', `https://dav.example.com/TV/${i}.jpg`)),
    );
    expect(headerSpy).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(5);
  });

  it('超出上限按 LRU 淘汰并撤销旧地址', async () => {
    stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    for (let i = 0; i < 101; i += 1) {
      await authedPosterService.objectUrlOf('dav-1', `https://dav.example.com/TV/${i}.jpg`);
    }
    expect(authedPosterService.cachedCount()).toBe(100);
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('淘汰后再问同一张图是未命中：重新请求会再流转一次', async () => {
    stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    for (let i = 0; i < 101; i += 1) {
      await authedPosterService.objectUrlOf('dav-1', `https://dav.example.com/TV/${i}.jpg`);
    }
    // 队首那条（第 0 张）已被逐出
    const again = await authedPosterService.objectUrlOf('dav-1', 'https://dav.example.com/TV/0.jpg');
    expect(again).toBe('blob:test/102');
  });

  it('401 / 空响应体 / 网络失败：退 null，允许下次重试', async () => {
    stubFetch(() => new Response('', { status: 401 }));
    authedPosterService.trackSources([WEBDAV]);
    await expect(authedPosterService.objectUrlOf('dav-1', POSTER)).resolves.toBeNull();
    expect(authedPosterService.cachedCount()).toBe(0);

    stubFetch(() => new Response(new Blob([], { type: 'image/jpeg' }), { status: 200 }));
    await expect(authedPosterService.objectUrlOf('dav-1', POSTER)).resolves.toBeNull();

    stubFetch(() => {
      throw new Error('boom');
    });
    await expect(authedPosterService.objectUrlOf('dav-1', POSTER)).resolves.toBeNull();
    expect(created).toHaveLength(0);
  });

  it('源在渲染后被禁用：forSource 抛错也只是退 null，不冒泡', async () => {
    stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    // 登记表里还是启用态，但适配器按当前源对象判定 —— 模拟并发禁用的源
    authedPosterService.trackSources([{ ...WEBDAV, enabled: false }]);
    await expect(authedPosterService.objectUrlOf('dav-1', POSTER)).resolves.toBeNull();
  });

  it('源被删 / 停用后重新登记：撤销它名下已流转的 blob', async () => {
    stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    await authedPosterService.objectUrlOf('dav-1', POSTER);
    expect(authedPosterService.cachedCount()).toBe(1);

    authedPosterService.trackSources([{ ...WEBDAV, enabled: false }]);
    expect(authedPosterService.cachedCount()).toBe(0);
    expect(revoked).toEqual(['blob:test/1']);
  });

  it('同源只是换凭据：地址仍在（位图与凭据无关），下次取别的图用新头', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    await authedPosterService.objectUrlOf('dav-1', POSTER);

    authedPosterService.trackSources([makeSource('dav-1', 'webdav', { ...NONE, mode: 'token', token: 'rotated' })]);
    expect(authedPosterService.cachedCount()).toBe(1);
    await expect(authedPosterService.objectUrlOf('dav-1', POSTER)).resolves.toBe('blob:test/1');
    expect(calls).toHaveLength(1);

    await authedPosterService.objectUrlOf('dav-1', 'https://dav.example.com/Movie/poster.jpg');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers.Authorization).toBe('rotated');
  });

  it('clear() 撤销全部地址并重新计数', async () => {
    stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    await authedPosterService.objectUrlOf('dav-1', POSTER);
    authedPosterService.clear();
    expect(authedPosterService.cachedCount()).toBe(0);
    expect(revoked).toEqual(['blob:test/1']);
    await authedPosterService.objectUrlOf('dav-1', POSTER);
    expect(created).toHaveLength(2);
  });
});

/**
 * `headersFor` 是取色半边（B4 的 `paletteService.decodeRemote`）用的：
 * 那条路要的是**字节**不是 `blob:`，所以出头单独开口，但必须和封面共用同一份头，
 * 否则进一次详情页会为同一张海报换两次 token。
 */
describe('authedPosterService.headersFor', () => {
  it('登记过的源：给出与封面同一套头', async () => {
    const calls = stubFetch(imageResponse);
    authedPosterService.trackSources([WEBDAV]);
    const headers = await authedPosterService.headersFor('dav-1');
    expect(headers?.Authorization).toMatch(/^Basic /);
    // 出头本身不发图片请求——取字节是调用方的事
    expect(calls).toHaveLength(0);
  });

  it('未登记的源 / 没有源身份：null，调用方按裸地址取（与改动前一致）', async () => {
    authedPosterService.trackSources([WEBDAV]);
    await expect(authedPosterService.headersFor('site-1')).resolves.toBeNull();
    await expect(authedPosterService.headersFor(null)).resolves.toBeNull();
    await expect(authedPosterService.headersFor(undefined)).resolves.toBeNull();
  });

  it('源没备出凭据：头为空即 null，不给一个空对象骗过调用方', async () => {
    authedPosterService.trackSources([makeSource('dav-3', 'webdav', NONE)]);
    await expect(authedPosterService.headersFor('dav-3')).resolves.toBeNull();
  });

  it('封面与取色同时开工：同一源只换一次 token', async () => {
    stubFetch(imageResponse);
    const headerSpy = vi.spyOn(WebDavAdapter.prototype, 'resourceHeaders');
    authedPosterService.trackSources([WEBDAV]);

    const [blob] = await Promise.all([
      authedPosterService.objectUrlOf('dav-1', POSTER),
      authedPosterService.headersFor('dav-1'),
    ]);
    expect(blob).toBe('blob:test/1');
    expect(headerSpy).toHaveBeenCalledTimes(1);
  });
});
