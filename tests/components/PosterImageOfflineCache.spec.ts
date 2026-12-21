/**
 * PosterImage 接离线封面缓存（E6/C3）
 *
 * 钉的是**渲染时机不许变**这一条：缓存只能在网络那一趟失败之后登场，
 * 也不能因为「先查一眼缓存」而多闪一帧骨架——海报墙是在线首屏，慢一帧就是满屏跳动。
 * 顺带钉住三条边界：坏字节不反复回查（否则 error → 换 src → error 死循环）、
 * 换条目时缓存态清零、本地图（`blob:` / 生成图）不去回补缓存。
 */
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import PosterImage from '@/components/common/PosterImage.vue';
import { posterCacheService } from '@/services/posterCacheService';

const DEAD = 'https://dead.example.com/a.jpg';

beforeEach(() => {
  posterCacheService.__resetSession();
  vi.restoreAllMocks();
});

describe('PosterImage 离线缓存回退', () => {
  it('网络失败且缓存命中：换成本地字节流出的 blob:，不出现「无封面」', async () => {
    const spy = vi.spyOn(posterCacheService, 'objectUrlFor').mockResolvedValue('blob:offline/1');
    const wrapper = mount(PosterImage, { props: { src: DEAD, alt: '甲', fallbackTitle: '甲' } });
    // 首帧仍是网络地址：查缓存不许挡在前面
    expect(wrapper.get('img.poster-image__img').attributes('src')).toBe(DEAD);
    spy.mockClear();

    await wrapper.get('img.poster-image__img').trigger('error');
    await vi.waitFor(() => {
      expect(wrapper.get('img.poster-image__img').attributes('src')).toBe('blob:offline/1');
    });
    expect(wrapper.find('.poster-image__placeholder').exists()).toBe(false);
  });

  it('缓存也没有：照旧退片名兜底图（与改动前逐帧一致）', async () => {
    vi.spyOn(posterCacheService, 'objectUrlFor').mockResolvedValue(null);
    const wrapper = mount(PosterImage, { props: { src: DEAD, alt: '甲', fallbackTitle: '甲' } });
    await wrapper.get('img.poster-image__img').trigger('error');
    await vi.waitFor(() => {
      expect(wrapper.get('img.poster-image__img').attributes('src')).toMatch(/^data:image\/svg\+xml/);
    });
  });

  it('缓存里那份字节也解不开：只回查一次，不进死循环', async () => {
    const spy = vi.spyOn(posterCacheService, 'objectUrlFor').mockResolvedValue('blob:offline/bad');
    const wrapper = mount(PosterImage, { props: { src: DEAD, alt: '甲', fallbackTitle: '甲' } });
    await wrapper.get('img.poster-image__img').trigger('error');
    await vi.waitFor(() => {
      expect(wrapper.get('img.poster-image__img').attributes('src')).toBe('blob:offline/bad');
    });
    spy.mockClear();

    await wrapper.get('img.poster-image__img').trigger('error');
    await vi.waitFor(() => {
      expect(wrapper.get('img.poster-image__img').attributes('src')).toMatch(/^data:image\/svg\+xml/);
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('换条目后缓存态清零：新地址重新走网络，不拿上一张的本地图顶上', async () => {
    vi.spyOn(posterCacheService, 'objectUrlFor').mockResolvedValue('blob:offline/1');
    const wrapper = mount(PosterImage, { props: { src: DEAD, alt: '甲', fallbackTitle: '甲' } });
    await wrapper.get('img.poster-image__img').trigger('error');
    await vi.waitFor(() => {
      expect(wrapper.get('img.poster-image__img').attributes('src')).toBe('blob:offline/1');
    });

    await wrapper.setProps({ src: 'https://other.example.com/b.jpg', alt: '乙', fallbackTitle: '乙' });
    expect(wrapper.get('img.poster-image__img').attributes('src')).toBe('https://other.example.com/b.jpg');
  });

  it('显示成功时顺带把字节回补进缓存；本地图不回补（那是已经在手的东西）', async () => {
    const warm = vi.spyOn(posterCacheService, 'warm').mockResolvedValue(true);
    const wrapper = mount(PosterImage, { props: { src: DEAD, alt: '甲' } });
    await wrapper.get('img.poster-image__img').trigger('load');
    expect(warm).toHaveBeenCalledWith(DEAD);

    warm.mockClear();
    await wrapper.setProps({ src: null, fallbackTitle: '甲' });
    await wrapper.get('img.poster-image__img').trigger('load');
    expect(warm).not.toHaveBeenCalled();
  });
});
