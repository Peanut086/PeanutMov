import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Source } from '@/types';

/**
 * B8：爬虫源（spider）的 `testConnection` 契约用例
 *
 * `tests/sources/adapterContract.spec.ts` 覆盖走 HTTP 的六个适配器；爬虫源的传输在原生桥里，
 * 那一半用 `fetch` 桩打不到，故单独成文。两侧合起来才是「契约用例对全部适配器跑」。
 *
 * 与 HTTP 侧的关键差别：**原生调用没有取消通道**，`raceNative` 的 signal 只在 JS 侧生效。
 * 所以这里的契约不是「掐断在飞请求」，而是「JS 侧在窗口点拿到确定结论 + 取消不被记成源故障」，
 * 以及「signal 真的透到了竞速层」（否则挂死的 load 要等自身 75s 才落定）。
 *
 * 桩点选择同既有 `tests/unit/spiderAdapter.spec.ts`：`vi.resetModules()` + `vi.doMock`
 * 造原生桥，再动态 import 适配器，保证每个用例拿到干净的模块态。
 */
const JAR_URL = 'https://jihulab.com/xiaohutx/meisha/-/raw/main/1.jar';

const HOME_JSON = JSON.stringify({
  class: [
    { type_id: 1, type_name: '电影' },
    { type_id: 2, type_name: '剧集' },
  ],
  list: [{ vod_id: 101, vod_name: '示例影片' }],
});

const CATEGORY_ONE = JSON.stringify({ list: [{ vod_id: 102, vod_name: '第二部' }] });
const CATEGORY_EMPTY = JSON.stringify({ list: [] });

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-spider',
    key: 'csp_XBPQ',
    name: '爬虫源',
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: JAR_URL,
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: {
      kind: 'jar',
      api: 'csp_XBPQ',
      jarUrl: `${JAR_URL};md5;bb155c3f0133bbce4756ad52003f5968`,
      initExt: '{"分类url":"https://freeok.vip/vod-show/{cateId}.html"}',
      searchable: true,
    },
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface NativeShape {
  /** `load` 挂死时长（ms）；`Infinity` 表示永不落定 */
  loadMs?: number;
  /** 每个 `invoke` 的延迟（ms）；`Infinity` 表示永不落定 */
  invokeMs?: number;
  /** 按方法名回放 JSON，缺省视为不该被调用 */
  responses?: Record<string, string>;
}

interface NativeCounts {
  load: number;
  invoke: string[];
}

/** 造原生桥：返回调用计数，供「A 段判死后不得进 B 段」这类断言使用 */
function mockNative(shape: NativeShape): NativeCounts {
  const counts: NativeCounts = { load: 0, invoke: [] };
  const wait = (ms: number): Promise<never> | Promise<void> =>
    ms === Infinity ? new Promise(() => {}) : new Promise<void>((resolve) => setTimeout(resolve, ms));

  const load = vi.fn(async () => {
    counts.load += 1;
    await wait(shape.loadMs ?? 0);
    return { handle: 'sp-1', native: false };
  });
  const invoke = vi.fn(async (opts: { method: string }) => {
    counts.invoke.push(opts.method);
    await wait(shape.invokeMs ?? 0);
    const json = shape.responses?.[opts.method];
    if (json === undefined) throw new Error(`unexpected method ${opts.method}`);
    return { json, logs: [] };
  });
  counts.load = 0;

  vi.doMock('@/native/spiderPlugin', () => ({
    Spider: { load, invoke, proxy: vi.fn(), unload: vi.fn(), isSupported: vi.fn() },
    isSpiderAvailable: vi.fn().mockResolvedValue(true),
    spiderInvoke: vi.fn(),
  }));
  return counts;
}

/** A 段 HEAD：`httpError` 描述探活直链的失败码（null = 正常） */
function mockHttpHead(httpError: { code: string; httpStatus?: number | null } | null = null) {
  const calls: Array<{ url: string; options?: Record<string, unknown> }> = [];
  const request = vi.fn(async (url: string, options?: Record<string, unknown>) => {
    calls.push({ url, options });
    if (httpError) {
      // AppError 取运行时实例：模块注册表被 resetModules 重建，顶层 import 的是旧实例
      const { AppError: FreshAppError } = await import('@/shared/errors');
      throw new FreshAppError(httpError.code as never, undefined, { httpStatus: httpError.httpStatus ?? null });
    }
  });
  vi.doMock('@/sources/base/httpClient', () => ({ httpClient: { request } }));
  return { request, calls };
}

const HEALTHY: NativeShape = {
  responses: { homeContent: HOME_JSON, categoryContent: CATEGORY_ONE },
};

async function newAdapter() {
  const { SpiderAdapter } = await import('@/sources/spider/SpiderAdapter');
  return new SpiderAdapter();
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.doMock('@/shared/platform', () => ({ isNative: () => true }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Spider 的 testConnection 契约', () => {
  it('A 段 HEAD：探测的取消信号透到 HTTP 层', async () => {
    const head = mockHttpHead();
    mockNative(HEALTHY);
    const adapter = await newAdapter();

    await adapter.testConnection(makeSource());
    expect(head.calls).toHaveLength(1);
    expect(head.calls[0]?.options?.['signal']).toBeInstanceOf(AbortSignal);
  });

  it('取消（发起前）：一次请求都不发，也不给源写故障结论', async () => {
    const head = mockHttpHead();
    const counts = mockNative(HEALTHY);
    const adapter = await newAdapter();
    const controller = new AbortController();
    controller.abort();

    const result = await adapter.testConnection(makeSource(), controller.signal);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_ABORTED');
    expect(result.health).toBe('unknown');
    expect(result.latencyMs).toBe(0);
    expect(head.calls).toHaveLength(0);
    expect(counts.load).toBe(0);
    expect(counts.invoke).toEqual([]);
  });

  it('取消（进行中）：立刻落定，记 E_ABORTED 而不是 E_TIMEOUT', async () => {
    // 原生 120ms 后会给正常结果——修好前 signal 被丢弃，这条 probe 会跑完并返回 ok:true
    const head = mockHttpHead();
    mockNative({ ...HEALTHY, invokeMs: 120 });
    const adapter = await newAdapter();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);

    const result = await adapter.testConnection(makeSource(), controller.signal);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_ABORTED');
    // 取消 ≠ 源坏：不能进健康衰减与自动禁用计数
    expect(result.health).toBe('unknown');
    expect(result.latencyMs).toBeLessThan(100);
    expect(head.calls).toHaveLength(1);
  });

  it('超时：invoke 挂死 → 原生 30s 看门狗先落定，且按「源正忙」而非「超时」上报', async () => {
    mockHttpHead();
    mockNative({ ...HEALTHY, invokeMs: Infinity });
    const adapter = await newAdapter();
    const { TIMEOUT_SPIDER_PLAY_COLD_MS, TIMEOUT_PROBE_SPIDER_MS } = await import('@/shared/constants');

    vi.useFakeTimers();
    try {
      const pending = adapter.testConnection(makeSource());
      await vi.advanceTimersByTimeAsync(TIMEOUT_PROBE_SPIDER_MS + 500);
      const result = await pending;

      expect(result.ok).toBe(false);
      // 口径差异（B8 记录）：HTTP 侧挂死报 E_TIMEOUT / health 'timeout'；爬虫源在 OPT-26
      // P0-③-1 把「JS 放弃但原生仍在跑」的前台僵尸改判 E_SOURCE_BUSY + retryAfterMs，
      // 于是 healthOfError 落 unknown——不进衰减，也就不吃「超时源」的自动禁用计数。
      expect(result.error?.code).toBe('E_SOURCE_BUSY');
      expect(result.error?.retryAfterMs).toBeGreaterThan(0);
      expect(result.health).toBe('unknown');
      expect(result.latencyMs).toBeGreaterThanOrEqual(TIMEOUT_SPIDER_PLAY_COLD_MS);
      expect(result.latencyMs).toBeLessThan(TIMEOUT_PROBE_SPIDER_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超时：load 挂死时由探测窗口（35s）掐断，不等原生 75s', async () => {
    mockHttpHead();
    mockNative({ ...HEALTHY, loadMs: Infinity });
    const adapter = await newAdapter();
    const { TIMEOUT_PROBE_SPIDER_MS } = await import('@/shared/constants');

    vi.useFakeTimers();
    try {
      const pending = adapter.testConnection(makeSource());
      await vi.advanceTimersByTimeAsync(TIMEOUT_PROBE_SPIDER_MS + 500);
      const result = await pending;

      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('E_TIMEOUT');
      expect(result.error?.detail).toBe(`探测超过 ${TIMEOUT_PROBE_SPIDER_MS}ms`);
      expect(result.health).toBe('timeout');
      expect(result.latencyMs).toBeLessThanOrEqual(TIMEOUT_PROBE_SPIDER_MS + 50);
    } finally {
      vi.useRealTimers();
    }
  });

  it('空响应：能出分类但列表 0 条 → 判死（Spider 独有的 C 段口径）', async () => {
    mockHttpHead();
    const counts = mockNative({
      responses: { homeContent: HOME_JSON, categoryContent: CATEGORY_EMPTY },
    });
    const adapter = await newAdapter();

    const result = await adapter.testConnection(makeSource());
    // 与 Site / HTTP 存储源不同档：那边 0 条判 ok，这里判 E_SOURCE_UNAVAILABLE。
    // 依据是真机实测「61 个可用源点进去全空」，差异在 Spider 多实拉了一次 categoryContent。
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('E_SOURCE_UNAVAILABLE');
    expect(result.health).toBe('unreachable');
    expect(result.itemCount).toBeNull();
    expect(counts.invoke).toEqual(['homeContent', 'categoryContent']);
  });

  it('非 2xx：A 段 HEAD 403 → auth_failed，且不进 B 段', async () => {
    const head = mockHttpHead({ code: 'E_HTTP_403', httpStatus: 403 });
    const counts = mockNative(HEALTHY);
    const adapter = await newAdapter();

    const result = await adapter.testConnection(makeSource());
    expect(result.ok).toBe(false);
    expect(result.health).toBe('auth_failed');
    expect(head.calls).toHaveLength(1);
    expect(counts.load).toBe(0);
    expect(counts.invoke).toEqual([]);
  });

  it('非 2xx：A 段 HEAD 结论不确定（405）→ 继续 B 段并按结果定档', async () => {
    mockHttpHead({ code: 'E_HTTP_400', httpStatus: 405 });
    const counts = mockNative(HEALTHY);
    const adapter = await newAdapter();

    const result = await adapter.testConnection(makeSource());
    expect(result.ok).toBe(true);
    expect(result.health).toBe('ok');
    expect(result.itemCount).toBe(1);
    expect(counts.invoke).toEqual(['homeContent', 'categoryContent']);
  });
});
