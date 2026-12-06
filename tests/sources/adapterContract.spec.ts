/**
 * B8：适配器契约用例（超时 / 取消 / 空响应 / 非 2xx）对全部适配器跑
 *
 * 这里不重复各适配器自己的解析用例，只钉三件「同一件事在每种传输上必须是同一结论」：
 * 1. `testConnection` 永不 reject，失败一定带 `error.code` 与可消费的 `health`；
 * 2. 探测窗口真生效——到点就出结论，并且把在飞的底层请求一起掐断（不是等它自己跑完）；
 * 3. 调用方取消不得塌成「源超时」，否则一次离开页面就进了一次源健康衰减。
 *
 * 注入点为什么选全局 `fetch` 而不是打桩 `httpClient`：七个适配器里五个 HTTP 通路最终都落到
 * 全局 `fetch`（Alist / WebDAV / Jellyfin 直接经 `httpClient`，Site 经管道 `transport`，
 * Douban 经 `doubanClient`）。打桩 `fetch` 才能连「有没有把 signal 透下去」「有没有显式
 * timeoutMs 把窗口顶穿」一起验到；打桩 `httpClient` 只看得到适配器自己的 catch。
 * 爬虫源没有 HTTP 通路，另见 `spiderContract.spec.ts`；演示源无传输层，本文件末尾单列。
 *
 * 用例里 `probe` 拿到的窗口取自 `probeWindowMsFor`（口径与 `sourceService.probeTimeoutOf`
 * 同源），超时用例用假定时器推进到窗口点，因此整文件的真实耗时只由取消场景的 80ms 决定。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { probeWindowMsFor } from '@/sources/probeWindow';
import { AlistAdapter } from '@/sources/alist/AlistAdapter';
import { DemoAdapter } from '@/sources/demo/DemoAdapter';
import { DoubanAdapter } from '@/sources/douban/DoubanAdapter';
import { JellyfinAdapter } from '@/sources/jellyfin/JellyfinAdapter';
import { SiteAdapter } from '@/sources/site/SiteAdapter';
import { WebDavAdapter } from '@/sources/webdav/WebDavAdapter';
import { httpClient } from '@/sources/base/httpClient';
import { resolveSearchTimeoutMs } from '@/shared/searchBudget';
import { TIMEOUT_SEARCH_MS } from '@/shared/constants';
import type { ConnectionResult, Source, SourceAdapter, SourceType } from '@/types';

const WEBDAV_XML_ONE = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<multistatus xmlns="DAV:">',
  '<response><href>/TV/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>',
  '<response><href>/TV/士兵突击 - 第01集.mkv</href><propstat><prop><getcontentlength>1</getcontentlength></prop></propstat></response>',
  '</multistatus>',
].join('');
const WEBDAV_XML_EMPTY = '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:"></multistatus>';

const TVBOX_ONE = JSON.stringify({
  code: 1,
  class: [{ type_id: 1, type_name: '电影' }],
  list: [{ vod_id: 1, vod_name: '示例影片', vod_play_from: '线路1', vod_play_url: '第1集$https://cdn.example.com/a.m3u8' }],
});
const TVBOX_EMPTY = JSON.stringify({ code: 1, class: [], list: [] });

interface StubState {
  /** 收到请求的次数 */
  calls: number;
  /** 请求带着 signal 且最终被 abort 的次数 */
  aborted: number;
}

function makeSource(type: SourceType, overrides: Partial<Source> = {}): Source {
  const now = Date.now();
  return {
    id: `src-${type}`,
    key: `src-${type}`,
    name: `${type} 源`,
    type,
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: `https://${type}.example.com`,
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    autoDisabledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function abortError(): Error {
  return new DOMException('This operation has been aborted', 'AbortError');
}

/** 与真实 fetch 一致：`init.signal` abort 时以 AbortError 拒绝 */
function respond(body: string, contentType = 'application/json'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

function stubFetch(
  state: StubState,
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown, init?: RequestInit) => {
    state.calls += 1;
    const signal = init?.signal;
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          state.aborted += 1;
        },
        { once: true },
      );
    }
    return handler(String(input), init);
  }) as unknown as typeof fetch);
}

/** 永不完成的响应体——只有 signal 能把它结掉（顶住显式 timeoutMs 的适配器才会自己先结） */
function hangForever(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) reject(abortError());
    else signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface AdapterCase {
  name: string;
  adapter: SourceAdapter;
  source: Source;
  /** 正常态响应体（取消场景要「本来会成功」） */
  okBody: () => Response;
  /** 空响应：各适配器对「活着但没内容」的既有口径，必须显式声明而不是被代码现状牵着走 */
  empty: { body: () => Response; expect: (result: ConnectionResult) => void };
}

const CASES: AdapterCase[] = [
  {
    name: 'Alist',
    adapter: new AlistAdapter(),
    source: makeSource('alist'),
    okBody: () =>
      respond(JSON.stringify({ code: 200, message: '', data: { content: [{ name: 'a.mkv', is_dir: false, size: 1 }] } })),
    empty: {
      body: () => respond(JSON.stringify({ code: 200, message: '', data: { content: [] } })),
      expect: (r) => {
        expect(r.ok).toBe(true);
        expect(r.itemCount).toBe(0);
      },
    },
  },
  {
    name: 'WebDAV',
    adapter: new WebDavAdapter(),
    source: makeSource('webdav'),
    okBody: () => respond(WEBDAV_XML_ONE, 'application/xml'),
    empty: {
      body: () => respond(WEBDAV_XML_EMPTY, 'application/xml'),
      expect: (r) => {
        expect(r.ok).toBe(true);
        expect(r.itemCount).toBe(0);
      },
    },
  },
  {
    name: 'Jellyfin',
    adapter: new JellyfinAdapter(),
    source: makeSource('jellyfin', {
      auth: { mode: 'token', username: null, password: null, token: 'jk' },
      ext: { apiKey: 'jk', userId: 'u1' },
    }),
    okBody: () => respond(JSON.stringify({ Items: [{ Id: 'v1', Name: '电影库' }] })),
    empty: {
      body: () => respond(JSON.stringify({ Items: [] })),
      expect: (r) => {
        expect(r.ok).toBe(true);
        expect(r.itemCount).toBe(0);
      },
    },
  },
  {
    name: 'Site',
    adapter: new SiteAdapter(),
    source: makeSource('site', { baseUrl: 'https://site.example.com/api.php/provide/vod/' }),
    okBody: () => respond(TVBOX_ONE),
    empty: {
      // 口径差异（B8 记录，未擅自统一）：Site 对「200 + 空 class/list」判 ok/0 条，
      // 而 Spider 的探活 C 段专门把「能加载但 0 条」判成 E_SOURCE_UNAVAILABLE（真机实测：
      // 61 个「可用」源点进去全空）。两者都成立，差别在 Spider 多了一次 categoryContent 实拉。
      // 要不要把 Site 也对齐到「空即坏」需要产品侧点头——它会让更多源进 bad 档并被搜索排除。
      body: () => respond(TVBOX_EMPTY),
      expect: (r) => {
        expect(r.ok).toBe(true);
        expect(r.itemCount).toBe(0);
      },
    },
  },
  {
    name: 'Douban',
    adapter: new DoubanAdapter(),
    source: makeSource('douban', { baseUrl: 'https://douban.com' }),
    okBody: () => respond(JSON.stringify({ items: [{ id: 'x1', title: '测试影片' }] })),
    empty: {
      body: () => respond(JSON.stringify({ items: [] })),
      expect: (r) => {
        expect(r.ok).toBe(true);
        expect(r.itemCount).toBe(0);
      },
    },
  },
];

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(CASES)('$name 的 testConnection 契约', (c) => {
  const windowMs = probeWindowMsFor(c.source);

  it('超时：窗口点就出结论，并真的掐断在飞请求', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, (_url, init) => hangForever(init));
    vi.useFakeTimers();
    try {
      const pending = c.adapter.testConnection(c.source);
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(windowMs + 300);

      // 未 settle 就是窗口顶穿了（显式 timeoutMs 没跟随窗口 / signal 没透到传输层）
      expect(settled, `探测结论必须落在 ${windowMs}ms 窗口内`).toBe(true);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('E_TIMEOUT');
      expect(result.health).toBe('timeout');
      expect(result.latencyMs).toBeLessThanOrEqual(windowMs + 50);
      expect(state.calls).toBeGreaterThan(0);
      expect(state.aborted, '窗口到期必须把底层请求一起 abort').toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('取消：不返回成功，也不记成源故障', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async (_url, init) => {
      await sleep(80, init?.signal ?? undefined);
      return c.okBody();
    });
    const controller = new AbortController();
    const pending = c.adapter.testConnection(c.source, controller.signal);
    const timer = setTimeout(() => controller.abort(), 10);
    const result = await pending;
    clearTimeout(timer);

    expect(result.ok).toBe(false);
    // 与超时分开：取消不该把活源推向 timeout 档
    expect(result.error?.code).toBe('E_ABORTED');
    expect(result.health).toBe('unknown');
    expect(result.latencyMs, '取消要当场生效，不能等完 80ms 的响应').toBeLessThan(60);
    expect(state.aborted).toBeGreaterThan(0);
  });

  it('取消（已 abort 才调用）：一个请求都不发', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async () => c.okBody());
    const controller = new AbortController();
    controller.abort();

    const result = await c.adapter.testConnection(c.source, controller.signal);

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_ABORTED');
    expect(result.health).toBe('unknown');
    expect(state.calls).toBe(0);
  });

  it('空响应：口径明确，不许裸抛也不许报成功条目数为空指针', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async () => c.empty.body());
    const result = await c.adapter.testConnection(c.source);
    c.empty.expect(result);
    expect(state.calls).toBeGreaterThan(0);
  });

  it('非 2xx：401 → auth_failed（凭据级，不当作死源）', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async () => new Response('', { status: 401 }));
    const result = await c.adapter.testConnection(c.source);
    expect(result.ok).toBe(false);
    expect(result.health).toBe('auth_failed');
    expect(result.error?.code).toBe('E_AUTH');
    expect(state.calls).toBeGreaterThan(0);
  });

  it('非 2xx：404 判死但不判 ok，health 落在可达/配置两档之一', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async () => new Response('{"code":404,"message":"not found"}', { status: 404 }));
    const result = await c.adapter.testConnection(c.source);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBeTruthy();
    expect(['unreachable', 'bad_config']).toContain(result.health);
  });
});

describe('Demo 源：没有传输层也要守住契约', () => {
  it('本地数据不经过 fetch，探活直接给条目数', async () => {
    const state: StubState = { calls: 0, aborted: 0 };
    stubFetch(state, async () => respond('{}'));
    const result = await new DemoAdapter().testConnection(makeSource('demo'));
    expect(result.ok).toBe(true);
    expect(result.health).toBe('ok');
    expect(state.calls).toBe(0);
  });

  it('已取消的调用不发探测，也不给源写故障结论', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await new DemoAdapter().testConnection(makeSource('demo'), controller.signal);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_ABORTED');
    expect(result.health).toBe('unknown');
  });
});

describe('B8 大目录超时：列目录给 30s，探活不吃探测窗口', () => {
  function spyOnRequest(): { calls: Array<{ url: string; options?: { timeoutMs?: number; method?: string } }> } {
    const seen: Array<{ url: string; options?: { timeoutMs?: number; method?: string } }> = [];
    vi.spyOn(httpClient, 'request').mockImplementation((async (url: string, options?: unknown) => {
      seen.push({ url: String(url), options: options as { timeoutMs?: number; method?: string } });
      if (options && (options as { responseType?: string }).responseType === 'text') return WEBDAV_XML_ONE;
      return { Items: [{ Id: 'v1', Name: '电影库' }] };
    }) as never);
    return { calls: seen };
  }

  it('WebDAV：browse / 分类 / 详情用 30s，probe 不显式传值', async () => {
    const source = makeSource('webdav');
    const adapter = new WebDavAdapter();

    const probeSeen = spyOnRequest();
    await adapter.testConnection(source);
    expect(probeSeen.calls.map((c) => c.options?.timeoutMs)).toEqual([undefined]);

    const browseSeen = spyOnRequest();
    await adapter.browse({ source, categoryId: null, page: 1, pageSize: 20, filters: { type: null, yearFrom: null, yearTo: null, area: null, ext: {} }, signal: undefined });
    expect(browseSeen.calls[0]?.options?.timeoutMs).toBe(30_000);

    const categorySeen = spyOnRequest();
    await adapter.listCategories(source, undefined);
    expect(categorySeen.calls[0]?.options?.timeoutMs).toBe(30_000);
  });

  it('Jellyfin：浏览 / 分类用 30s，probe 不显式传值', async () => {
    const source = makeSource('jellyfin', {
      auth: { mode: 'token', username: null, password: null, token: 'jk' },
      ext: { apiKey: 'jk', userId: 'u1' },
    });
    const adapter = new JellyfinAdapter();

    const probeSeen = spyOnRequest();
    await adapter.testConnection(source);
    expect(probeSeen.calls.map((c) => c.options?.timeoutMs)).toEqual([undefined]);

    const browseSeen = spyOnRequest();
    await adapter.browse({
      source,
      categoryId: null,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null, ext: {} },
      signal: undefined,
    });
    expect(browseSeen.calls[0]?.options?.timeoutMs).toBe(30_000);

    const categorySeen = spyOnRequest();
    await adapter.listCategories(source, undefined);
    expect(categorySeen.calls[0]?.options?.timeoutMs).toBe(30_000);
  });

  /**
   * #87：WebDAV 的搜索 = 列目录，所以搜索链的 PROPFIND 也必须显式 30s，且适配器要自报
   * `searchTimeoutMs`——外层 `libraryService` 读的就是这个字段，过去它回落 5s，
   * 真机 12-04 把 15s 才回包的 `/SlowBulk/` 在 4,982 / 4,999 ms 判死。
   */
  it('#87 WebDAV：搜索链（walk）显式 30s，并自报 30s 搜索预算', async () => {
    const source = makeSource('webdav');
    const adapter = new WebDavAdapter();

    const searchSeen = spyOnRequest();
    await adapter.search({
      source,
      keyword: 'iron',
      page: 1,
      pageSize: 20,
    });
    expect(searchSeen.calls.length).toBeGreaterThan(0);
    // walk 的每一层都必须带 30s：漏一层就等于把外层预算让给 httpClient 的 10s 默认
    expect(searchSeen.calls.map((c) => c.options?.timeoutMs)).toEqual(
      searchSeen.calls.map(() => 30_000),
    );

    expect(adapter.searchTimeoutMs).toBe(30_000);
    // 档位语义不变：standard 顶格 30s，fast 收到 18s，patient 也被 MAX 钳在 30s
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'standard')).toBe(30_000);
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'fast')).toBe(18_000);
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'patient')).toBe(30_000);
  });

  /**
   * #87 同形：Jellyfin 的搜索请求内层早已写 `LIST_TIMEOUT_MS`（B8），但外层预算没跟着抬——
   * 先到点的是外层 5s，那句 30s 永远轮不到发言。这条同时钉住两层，缺一层都会红。
   */
  it('#87 Jellyfin：搜索请求仍显式 30s，并自报 30s 搜索预算', async () => {
    const source = makeSource('jellyfin', {
      auth: { mode: 'token', username: null, password: null, token: 'jk' },
      ext: { apiKey: 'jk', userId: 'u1' },
    });
    const adapter = new JellyfinAdapter();

    const searchSeen = spyOnRequest();
    await adapter.search({
      source,
      keyword: 'iron',
      page: 1,
      pageSize: 20,
    });
    expect(searchSeen.calls.length).toBeGreaterThan(0);
    // 内层：搜索的 Items 请求必须带 30s（B8 立的档，被外层掐住过就是白写）
    expect(searchSeen.calls.map((c) => c.options?.timeoutMs)).toEqual(
      searchSeen.calls.map(() => 30_000),
    );

    // 外层：适配器自报同档预算，libraryService 与 withDetailBudget 读的就是这个字段
    expect(adapter.searchTimeoutMs).toBe(30_000);
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'standard')).toBe(30_000);
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'fast')).toBe(18_000);
    expect(resolveSearchTimeoutMs(adapter.searchTimeoutMs, 'patient')).toBe(30_000);
  });

  it('#87 反证边界：Alist 未定读数，预算仍留在基线（改动前必须补读数）', () => {
    // 这条不是在为 Alist 辩护，是把「只修内层已就位或有真机读数的源」钉成可回滚的断言：
    // Jellyfin 有 B8 那句 30s 内层所以直接对齐，Alist 的列目录至今没有任何显式窗口，
    // 谁要抬它必须带着 /SlowBulk 同形的真机读数来。
    expect(new AlistAdapter().searchTimeoutMs).toBe(TIMEOUT_SEARCH_MS);
  });
});
