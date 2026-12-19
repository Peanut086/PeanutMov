/**
 * 进度条「弹幕密度」带单测（X7）
 *
 * 底线与 G-C05 节奏带同构，而且更硬：这条带子长在拖动取秒的那条链路上，
 * 所以**弹幕没加载时进度条必须与升级前逐节点一致**（验收口径），画了带子之后取秒口径
 * 也不许变一个字节。另外三件事钉在这里：
 * 1. 带子是纯装饰层——零个按钮、`aria-hidden`、`pointer-events` 由样式关掉，点它等于点进度条同一秒；
 * 2. **空洞 = 这几分钟真的一条都没有**，与节奏带那道「还没看过」的斜纹是两种东西，所以这里不铺斜纹；
 * 3. 两条带子同屏时各自收窄（`seekbar--stacked`），不许把上一行顶出命中区。
 *
 * 几何与 `SeekBarRhythm.spec.ts` / `SeekBar.spec.ts` 对齐：轨道 360px。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SeekBar from '@/components/player/SeekBar.vue';
import { DENSITY_BINS, type DanmakuDensityBand } from '@/player/danmakuDensity';
import { RHYTHM_BINS, type RhythmBand } from '@/player/cutRhythm';

const TRACK_W = 360;
const DURATION = 240;

function density(
  parts: Partial<DanmakuDensityBand> & { counts?: number[] } = {},
): DanmakuDensityBand {
  const counts = parts.counts ?? Array.from({ length: DENSITY_BINS }, (_, i) => (i % 4) * 3);
  const max = Math.max(...counts, 1);
  return {
    counts,
    values: counts.map((c) => c / max),
    peaks: parts.peaks ?? [],
    topBin: parts.topBin ?? counts.indexOf(max),
  };
}

function rhythm(parts: Partial<RhythmBand> = {}): RhythmBand {
  return {
    values: parts.values ?? Array.from({ length: RHYTHM_BINS }, (_, i) => (i % 10) / 10),
    peaks: parts.peaks ?? [],
  };
}

function stubGeometry(wrapper: VueWrapper): void {
  const hit = wrapper.find('.seekbar__hit').element;
  hit.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: TRACK_W,
      bottom: 44,
      width: TRACK_W,
      height: 44,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function mountBar(props: Record<string, unknown>): VueWrapper {
  const wrapper = mount(SeekBar, {
    props: { currentTime: 0, duration: DURATION, ...props },
  });
  stubGeometry(wrapper);
  return wrapper;
}

/** 第 bin 格中点的客户端 X（两条带子同格数，所以这一把尺两边通用） */
function xOfBin(bin: number): number {
  return ((bin + 0.5) / DENSITY_BINS) * TRACK_W;
}

async function hoverAt(wrapper: VueWrapper, clientX: number): Promise<void> {
  await wrapper.find('.seekbar__hit').trigger('pointermove', { clientX, pointerId: 1 });
  await flushPromises();
}

describe('SeekBar 密度带 · 默认态必须与升级前一致', () => {
  it('没有弹幕数据时整层不出现（density 默认 null）', () => {
    const plain = mountBar({});
    expect(plain.find('.seekbar__density').exists()).toBe(false);
    expect(plain.find('.seekbar__track').exists()).toBe(true);
  });

  it('验收底线：density 传 null 与压根不传这个 prop，DOM 逐节点相同（截图不会有任何差异）', () => {
    const absent = mountBar({});
    const explicit = mountBar({ density: null });
    expect(explicit.html()).toBe(absent.html());
  });

  it('时长还没报出来时不出现：没有分母的疏密只是噪声', () => {
    const live = mountBar({ density: density(), duration: 0 });
    expect(live.find('.seekbar__density').exists()).toBe(false);
  });

  it('禁用（加载中/报错）时收起，不把装饰压在不可用的轨道上', () => {
    const disabled = mountBar({ density: density(), disabled: true });
    expect(disabled.find('.seekbar__density').exists()).toBe(false);
  });
});

describe('SeekBar 密度带 · 图形只由数据决定', () => {
  it('一格一根柱子，数量与格数对齐', () => {
    const wrapper = mountBar({ density: density() });
    expect(wrapper.findAll('.seekbar__density-bar')).toHaveLength(DENSITY_BINS);
  });

  it('0 条的格画成空洞，非零最低给到 6%（一条也不许塌成看不见）', () => {
    const counts = Array<number>(DENSITY_BINS).fill(0);
    counts[7] = 1;
    counts[20] = 50;
    const wrapper = mountBar({ density: density({ counts }) });
    const bars = wrapper.findAll('.seekbar__density-bar');

    expect(bars[6]?.classes()).toContain('seekbar__density-bar--void');
    expect(bars[6]?.attributes('style')).toContain('height: 0%');

    expect(bars[7]?.classes()).not.toContain('seekbar__density-bar--void');
    expect(bars[7]?.attributes('style')).toContain('height: 6%');
    expect(bars[20]?.attributes('style')).toContain('height: 100%');
  });

  it('峰值格用另一档底色点出来，其余格子不受影响', () => {
    const wrapper = mountBar({ density: density({ peaks: [4, 30] }) });
    const bars = wrapper.findAll('.seekbar__density-bar');
    expect(bars[4]?.classes()).toContain('seekbar__density-bar--peak');
    expect(bars[30]?.classes()).toContain('seekbar__density-bar--peak');
    expect(bars[5]?.classes()).not.toContain('seekbar__density-bar--peak');
  });

  it('带子本身没有任何点击语义：格子不是按钮，整层对指针透明', () => {
    const wrapper = mountBar({ density: density({ peaks: [30] }) });
    const layer = wrapper.find('.seekbar__density');
    expect(layer.element.tagName).toBe('DIV');
    expect(wrapper.findAll('.seekbar__density button')).toHaveLength(0);
    expect(layer.attributes('aria-hidden')).toBe('true');
  });

  it('画了带子的轨道，拖动取秒的口径一个字节都没变', async () => {
    const withBand = mountBar({ density: density({ peaks: [] }) });
    const plain = mountBar({});

    await withBand.find('.seekbar__hit').trigger('pointerdown', { clientX: 180, pointerId: 1 });
    await plain.find('.seekbar__hit').trigger('pointerdown', { clientX: 180, pointerId: 1 });
    await withBand.find('.seekbar__hit').trigger('pointerup', { clientX: 180, pointerId: 1 });
    await plain.find('.seekbar__hit').trigger('pointerup', { clientX: 180, pointerId: 1 });

    const mine = withBand.emitted('seek')?.at(-1)?.[0];
    const theirs = plain.emitted('seek')?.at(-1)?.[0];
    expect(mine).toBe(theirs);
    expect(mine).toBeCloseTo(DURATION / 2, 5);
  });
});

describe('SeekBar 密度带 · 指针说明', () => {
  it('压在峰值格上时报条数（念的是 counts，不是归一后的高度）', async () => {
    const wrapper = mountBar({
      density: density({ counts: Array<number>(DENSITY_BINS).fill(30), peaks: [30] }),
    });
    await hoverAt(wrapper, xOfBin(30));

    const chip = wrapper.find('.seekbar__snap--density');
    expect(chip.exists()).toBe(true);
    expect(chip.text()).toBe('弹幕密集 · 30 条');
  });

  it('压在普通格上就不啰嗦', async () => {
    const wrapper = mountBar({
      density: density({ counts: Array<number>(DENSITY_BINS).fill(30), peaks: [30] }),
    });
    await hoverAt(wrapper, xOfBin(5));
    expect(wrapper.find('.seekbar__snap--density').exists()).toBe(false);
  });

  it('两条带子同屏时一个气泡只留一句：吸附 > 换镜 > 弹幕', async () => {
    const wrapper = mountBar({
      rhythm: rhythm({ values: Array<number>(RHYTHM_BINS).fill(0.9), peaks: [20] }),
      density: density({ counts: Array<number>(DENSITY_BINS).fill(30), peaks: [20] }),
    });
    await hoverAt(wrapper, xOfBin(20));
    expect(wrapper.find('.seekbar__snap--peak').exists()).toBe(true);
    expect(wrapper.find('.seekbar__snap--density').exists()).toBe(false);
  });
});

describe('SeekBar 密度带 · 与节奏带共用同一段留白', () => {
  it('单独在场时不叠挤：根节点没有 stacked', () => {
    const onlyDensity = mountBar({ density: density() });
    expect(onlyDensity.find('.seekbar').classes()).not.toContain('seekbar--stacked');

    const onlyRhythm = mountBar({ rhythm: rhythm() });
    expect(onlyRhythm.find('.seekbar').classes()).not.toContain('seekbar--stacked');
    expect(onlyRhythm.find('.seekbar__density').exists()).toBe(false);
  });

  it('两条同屏才分道：各自收窄，节奏带仍在密度带外侧', () => {
    const wrapper = mountBar({ rhythm: rhythm(), density: density() });
    expect(wrapper.find('.seekbar').classes()).toContain('seekbar--stacked');
    expect(wrapper.find('.seekbar__rhythm').exists()).toBe(true);
    expect(wrapper.find('.seekbar__density').exists()).toBe(true);
  });

  it('两条带子的格宽一模一样，读得出「这一段又碎又热闹」', () => {
    const wrapper = mountBar({
      rhythm: rhythm({ values: Array<number>(RHYTHM_BINS).fill(0.5) }),
      density: density({ counts: Array<number>(DENSITY_BINS).fill(9) }),
    });
    expect(wrapper.findAll('.seekbar__rhythm-bar')).toHaveLength(DENSITY_BINS);
    expect(wrapper.findAll('.seekbar__density-bar')).toHaveLength(DENSITY_BINS);
  });
});
