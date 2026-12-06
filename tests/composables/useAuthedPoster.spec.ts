import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref, type Ref } from 'vue';

/**
 * D2 旁路径的接线层（B4 封面 401）
 *
 * `authedPosterService` 自己怎么取字节 / 复用 / 撤销，锁在 `tests/services/authedPosterService.spec.ts`。
 * 这里只锁组合式函数那三件事——**渲染时机**与**作废**：
 * 1. 源不需要鉴权头时连 promise 都不产生（否则每张站海报都要等一拍才出图）；
 * 2. 需要时把 `blob:` 交出去，取不到就保持 `null` 让调用方退回原地址；
 * 3. 连续换图时旧结果不能盖掉新结果（详情页返程会连着改两次海报）；
 * 4. #86：`pending` 要能把「还在路上」与「路上没有东西」分开——混成一种就会在鉴权源上
 *    先发一条裸地址请求（真机读数：带头 200 与裸地址 401 只差 2 ms）。
 */

const poster = vi.hoisted(() => ({ objectUrlOf: vi.fn(), needsHeaders: vi.fn() }));

vi.mock('@/services/authedPosterService', () => ({
  authedPosterService: {
    objectUrlOf: (...args: unknown[]) => poster.objectUrlOf(...args),
    // 真实语义：没有源身份就没有「带头」一说
    needsHeaders: (id: string | null | undefined) => (id ? poster.needsHeaders(id) : false),
  },
}));

import { useAuthedPoster } from '@/composables/useAuthedPoster';

const URL_A = 'https://dav.example.com/TV/poster.jpg';
const URL_B = 'https://dav.example.com/Movie/poster.jpg';

interface Harness {
  authedUrl: Ref<string | null>;
  pending: Ref<boolean>;
  sourceId: Ref<string | null | undefined>;
  url: Ref<string | null | undefined>;
}

/** 地址与源身份都由外部 ref 驱动，模拟详情页里 `item` 迟到 / 换片 */
function harness(sourceId: string | null, url: string | null | undefined): Harness {
  let exposed: Harness | null = null;
  mount(defineComponent({
    setup() {
      const api = { authedUrl: ref<string | null>(null), sourceId: ref(sourceId), url: ref(url) };
      const real = useAuthedPoster(api.sourceId, api.url);
      exposed = { ...api, authedUrl: real.authedUrl, pending: real.pending };
      return () => null;
    },
  }));
  const box: Harness | null = exposed;
  if (!box) throw new Error('harness(): setup() 未执行');
  return box;
}

/** promise 链 + watcher 都跑干 */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await nextTick();
}

beforeEach(() => {
  poster.objectUrlOf.mockReset();
  poster.needsHeaders.mockReset();
  poster.needsHeaders.mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useAuthedPoster', () => {
  it('鉴权源：blob 到手后交出去，请求带的是源身份与原地址', async () => {
    poster.objectUrlOf.mockResolvedValue('blob:test/1');
    const box = harness('dav-1', URL_A);
    expect(poster.objectUrlOf).toHaveBeenCalledWith('dav-1', URL_A);
    expect(box.authedUrl.value).toBeNull();
    await settle();
    expect(box.authedUrl.value).toBe('blob:test/1');
  });

  it('不需要鉴权头的源：零 promise 零调用，恒为 null（渲染时机与改动前一致）', () => {
    poster.needsHeaders.mockReturnValue(false);
    const box = harness('site-1', URL_A);
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
    expect(box.authedUrl.value).toBeNull();
  });

  it('没有源身份 / 没有地址：同样不发请求', () => {
    harness(null, URL_A);
    harness('dav-1', null);
    harness('dav-1', undefined);
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
  });

  it('取不到 blob（换 token 失败、401）：退回 null，调用方自己用原地址', async () => {
    poster.objectUrlOf.mockResolvedValue(null);
    const box = harness('dav-1', URL_A);
    await settle();
    expect(box.authedUrl.value).toBeNull();
  });

  it('换地址后旧的异步结果不覆盖新的', async () => {
    let resolveA: (value: string | null) => void = () => {};
    poster.objectUrlOf.mockImplementation((_id: string | null | undefined, url: string) => {
      if (url === URL_A) return new Promise<string | null>((res) => { resolveA = res; });
      return Promise.resolve('blob:test/2');
    });
    const box = harness('dav-1', URL_A);
    box.url.value = URL_B;
    await settle();
    expect(box.authedUrl.value).toBe('blob:test/2');

    resolveA('blob:test/1');
    await settle();
    expect(box.authedUrl.value).toBe('blob:test/2');
  });

  it('换源身份会重来一次，不把 A 源的 blob 留在 B 源的画面下', async () => {
    let resolveSecond: (value: string | null) => void = () => {};
    poster.objectUrlOf
      .mockResolvedValueOnce('blob:test/1')
      .mockImplementationOnce(
        () => new Promise<string | null>((res) => { resolveSecond = res; }),
      );
    const box = harness('dav-1', URL_A);
    await settle();
    expect(box.authedUrl.value).toBe('blob:test/1');

    box.sourceId.value = 'alist-1';
    await nextTick();
    expect(box.authedUrl.value).toBeNull();
    expect(poster.objectUrlOf).toHaveBeenLastCalledWith('alist-1', URL_A);

    resolveSecond('blob:test/2');
    await settle();
    expect(box.authedUrl.value).toBe('blob:test/2');
  });

  /**
   * #86：`authedUrl` 单值不足以让调用方做对——「还在路上」与「路上没有东西」都是 `null`，
   * 而 `authedUrl ?? 原地址` 把两者混成一种，于是鉴权源每次进页都先发一条裸地址请求（必 401）。
   */
  it('#86 字节还在飞时 pending 为真：调用方据此留空，而不是先绑裸地址', async () => {
    let resolveBlob: (value: string | null) => void = () => {};
    poster.objectUrlOf.mockImplementation(
      () => new Promise<string | null>((res) => { resolveBlob = res; }),
    );
    const box = harness('dav-1', URL_A);
    expect(box.pending.value, '请求已发出，此刻必须被认成"在路上"').toBe(true);
    expect(box.authedUrl.value).toBeNull();

    resolveBlob('blob:test/1');
    await settle();
    expect(box.pending.value).toBe(false);
    expect(box.authedUrl.value).toBe('blob:test/1');
  });

  it('#86 取不到 blob 时 pending 归假：允许调用方退回原地址（AList 直链可能本就公开）', async () => {
    poster.objectUrlOf.mockResolvedValue(null);
    const box = harness('dav-1', URL_A);
    expect(box.pending.value).toBe(true);
    await settle();
    expect(box.pending.value).toBe(false);
    expect(box.authedUrl.value).toBeNull();
  });

  it('#86 不需要鉴权头的源恒不 pending：一次多余的等待都不引入', () => {
    poster.needsHeaders.mockReturnValue(false);
    const box = harness('site-1', URL_A);
    expect(box.pending.value).toBe(false);
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
  });
});
