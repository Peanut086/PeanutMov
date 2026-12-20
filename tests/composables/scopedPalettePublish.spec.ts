/**
 * 作用域染色对外公布主色的时机（X8 的上游）
 *
 * `useScopedPalette` 在 `load()` 开头会把 seed 短暂置空（换片即清色），那一下**不能**递给
 * 全局档：否则用户从一部影片切到另一部时，首页与底栏会先闪回出厂琥珀金再变新色。
 * 同样，被 token 判为过期、不该再生效的旧结果也不许公布——不然换片慢的时候，
 * 上一部的颜色会顶掉这一部的。
 */
import { defineComponent, nextTick, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useScopedPalette } from '@/composables/useScopedPalette';
import type { PaletteSeed } from '@/services/paletteService';

const h = vi.hoisted(() => ({
  report: vi.fn(),
  forPoster: vi.fn(),
}));

vi.mock('@/composables/useGlobalAccent', () => ({ reportPosterSeed: h.report }));
vi.mock('@/services/paletteService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/paletteService')>()),
  paletteForPoster: h.forPoster,
}));

const SEED: PaletteSeed = { h: 205, s: 0.85, l: 0.5 };

const Host = defineComponent({
  setup() {
    const rootRef = ref<HTMLElement | null>(null);
    const poster = ref<string | null>('https://cdn.example.com/a.jpg');
    const { seed } = useScopedPalette(rootRef, poster);
    return { rootRef, poster, seed };
  },
  template: '<div ref="rootRef" />',
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  h.report.mockReset();
  h.forPoster.mockReset();
});

describe('useScopedPalette · 主色公布', () => {
  it('解算途中不公布：页面清色不等于全站清色', async () => {
    const { promise } = deferred<PaletteSeed | null>();
    h.forPoster.mockReturnValue(promise);
    const wrapper = mount(Host);
    await nextTick();

    expect(h.report).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('解算完成后按事实公布，并同时染好本页子树', async () => {
    h.forPoster.mockResolvedValue(SEED);
    const wrapper = mount(Host);
    await flushPromises();

    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report).toHaveBeenCalledWith(SEED);
    expect((wrapper.element as HTMLElement).style.getPropertyValue('--color-brand')).not.toBe('');
    wrapper.unmount();
  });

  it('灰调海报也要公布：那是「这部不适合染色」的有效结论，不是还没算', async () => {
    h.forPoster.mockResolvedValue(null);
    const wrapper = mount(Host);
    await flushPromises();

    expect(h.report).toHaveBeenCalledWith(null);
    expect((wrapper.element as HTMLElement).style.getPropertyValue('--color-brand')).toBe('');
    wrapper.unmount();
  });

  it('换片时旧结果晚到既不染本页也不顶全局', async () => {
    const first = deferred<PaletteSeed | null>();
    const second = deferred<PaletteSeed | null>();
    h.forPoster.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const wrapper = mount(Host);
    await nextTick();

    wrapper.vm.poster = 'https://cdn.example.com/b.jpg';
    await nextTick();

    first.resolve(SEED);
    await flushPromises();
    expect(h.report).not.toHaveBeenCalled();

    const other: PaletteSeed = { h: 20, s: 0.7, l: 0.4 };
    second.resolve(other);
    await flushPromises();
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report).toHaveBeenCalledWith(other);
    wrapper.unmount();
  });
});
