import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PosterImage from '@/components/common/PosterImage.vue';

/**
 * D2 落 DOM：带鉴权源的封面走 blob
 *
 * 服务本身在 `tests/services/authedPosterService.spec.ts` 里锁；这里只锁组件消费方式，
 * 关键是「解析期间显示骨架而不是先闪一帧兜底图」——历史 / 收藏墙一屏十几张图，
 * 闪一帧「无封面」再换成海报是可见的抖动。
 */

const poster = vi.hoisted(() => ({ objectUrlOf: vi.fn(), needsHeaders: vi.fn() }));

vi.mock('@/services/authedPosterService', () => ({
  authedPosterService: {
    objectUrlOf: (...args: unknown[]) => poster.objectUrlOf(...args),
    // 真实语义：没有源身份就没有「带头」一说
    needsHeaders: (id: string | null | undefined) => (id ? poster.needsHeaders(id) : false),
  },
}));

const URL_A = 'https://dav.example.com/TV/poster.jpg';
const URL_B = 'https://dav.example.com/Movie/poster.jpg';

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  poster.objectUrlOf.mockReset();
  // 默认按「带鉴权的源」测；不需要的场景在对应用例里改成 false
  poster.needsHeaders.mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PosterImage sourceId', () => {
  it('解析中：骨架在，既不出「无封面」也不出 img', async () => {
    poster.objectUrlOf.mockReturnValue(new Promise(() => {}));
    const wrapper = mount(PosterImage, {
      props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界', sourceId: 'dav-1' },
    });
    expect(wrapper.find('.poster-image__skeleton').exists()).toBe(true);
    expect(wrapper.find('.poster-image__placeholder').exists()).toBe(false);
    expect(wrapper.find('.poster-image__img').exists()).toBe(false);
    expect(poster.objectUrlOf).toHaveBeenCalledWith('dav-1', URL_A);
  });

  it('blob 到手：img 用 blob 地址', async () => {
    poster.objectUrlOf.mockResolvedValue('blob:test/1');
    const wrapper = mount(PosterImage, {
      props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界', sourceId: 'dav-1' },
    });
    await flush();
    expect(wrapper.get('.poster-image__img').attributes('src')).toBe('blob:test/1');
  });

  it('源不需要鉴权头（site / spider / 豆瓣）：挂载当帧就出图，不进 promise', () => {
    poster.needsHeaders.mockReturnValue(false);
    poster.objectUrlOf.mockResolvedValue('blob:test/1');
    const wrapper = mount(PosterImage, {
      props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界', sourceId: 'site-1' },
    });

    expect(wrapper.get('.poster-image__img').attributes('src')).toBe(URL_A);
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
  });

  it('没有 sourceId：一个请求都不发，直接原地址', async () => {
    const wrapper = mount(PosterImage, { props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界' } });
    await flush();
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
    expect(wrapper.get('.poster-image__img').attributes('src')).toBe(URL_A);
  });

  it('blob 解不开：退片名兜底图，不再挂死在 blob 上', async () => {
    poster.objectUrlOf.mockResolvedValue('blob:test/1');
    const wrapper = mount(PosterImage, {
      props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界', sourceId: 'dav-1' },
    });
    await flush();
    await wrapper.get('.poster-image__img').trigger('error');
    const src = wrapper.get('.poster-image__img').attributes('src') ?? '';
    expect(src).not.toBe('blob:test/1');
    expect(src.startsWith('data:')).toBe(true);
  });

  it('换地址后旧的异步结果不覆盖新的', async () => {
    let resolveA: (value: string | null) => void = () => {};
    poster.objectUrlOf.mockImplementation((_sourceId: string | null | undefined, url: string) => {
      if (url === URL_A) return new Promise<string | null>((res) => { resolveA = res; });
      return Promise.resolve('blob:test/2');
    });
    const wrapper = mount(PosterImage, {
      props: { src: URL_A, alt: '海报', fallbackTitle: '平凡的世界', sourceId: 'dav-1' },
    });
    await wrapper.setProps({ src: URL_B });
    await flush();
    expect(wrapper.get('.poster-image__img').attributes('src')).toBe('blob:test/2');
    resolveA('blob:test/1');
    await flush();
    expect(wrapper.get('.poster-image__img').attributes('src')).toBe('blob:test/2');
  });
});
