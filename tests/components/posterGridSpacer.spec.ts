import { createPinia } from 'pinia';
import { config, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

import PosterGrid from '@/components/media/PosterGrid.vue';
import type { MediaItem } from '@/types';

/**
 * #57：海报墙虚拟窗口的上撑段不能写成 `height`
 *
 * 占位容器原本用 `height: padTop` 表达「窗口上方还有多少行」，而 `box-sizing: border-box`
 * （`src/styles/reset.css` 全局声明 + `.poster-grid__viewport` 自己又声明一次）下，只要下撑的
 * `padding-bottom` 比它大，这个 `height` 就被 padding 整段吃掉：容器总高等于 padding-bottom，
 * 窗口钉在容器开头，末尾留下一段纯空白。真机实测（200 条海报、450px 视口滚到底）末卡片底边只到
 * 文档坐标 3442，而 `document.scrollHeight` 是 18000；内联 `height: 15141px;
 * padding-bottom: 17664.5px;` 的实测盒高是 17665。
 *
 * happy-dom 没有布局，所以 `tests/components/PosterGrid.spec.ts` 只能断言降级行为——
 * 缺陷在单测里是绿的、真机是坏的。这里按 `virtualGridColumns.spec.ts` 的配方把布局桩出来，
 * 让 `active` 真的成立、占位元素真的进 DOM，再守**撑高的表达形式**：两段都走 padding
 * （内容自己撑高，任何 box-sizing 下都不会互相吞），且不得再出现 `height`。
 * 真机侧判据（滚到底 `cellsInView > 0` 且 `phantomBelow == 0`）见计划文档 §A10 实况。
 */

const GRID_WIDTH = 720;
const COLUMN_GAP = 16;
const ROW_GAP = 20;
const TRACKS = 3;
const META_EXTRA = 46;
const VIEWPORT = 800;
const ITEM_COUNT = 200;
const OVERSCAN = 3;

/** 与实现同式：列宽 × 3/2 + 标题区 + 行间距 */
const STEP = ((GRID_WIDTH - COLUMN_GAP * (TRACKS - 1)) / TRACKS) * 1.5 + META_EXTRA + ROW_GAP;
const REAL_ROWS = Math.ceil(ITEM_COUNT / TRACKS);
/** 滚到底时网格顶部被滚过的距离 = 内容总高 - 视口高 */
const BOTTOM_OFFSET = REAL_ROWS * STEP - VIEWPORT;

function makeItems(count: number): MediaItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `mock:item-${i}~x`,
    sourceId: 'mock',
    sourceItemId: `item-${i}`,
    title: `影片 ${i}`,
    type: 'movie',
    year: 2020,
    genres: [],
    tags: [],
    titleLower: `影片 ${i}`,
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
  })) as unknown as MediaItem[];
}

/**
 * 挂到 body → 伪造「网格顶部被滚过 `offset`」的几何 → 派发手工 scroll 事件
 * （非可信事件走同步 recompute 分支）→ 等一次渲染。
 */
async function mountScrolled(offset: number) {
  const wrapper = mount(PosterGrid, {
    props: { items: makeItems(ITEM_COUNT) },
    attachTo: document.body,
  });
  const grid = wrapper.element;
  Object.defineProperty(grid, 'clientWidth', { value: GRID_WIDTH, configurable: true });
  grid.getBoundingClientRect = () =>
    ({
      top: -offset,
      bottom: 0,
      left: 0,
      right: GRID_WIDTH,
      width: GRID_WIDTH,
      height: 0,
      x: 0,
      y: -offset,
      toJSON: () => ({}),
    }) as DOMRect;
  document.dispatchEvent(new Event('scroll'));
  await nextTick();
  return wrapper;
}

describe('PosterGrid 虚拟占位的盒模型（#57）', () => {
  beforeEach(() => {
    config.global.plugins = [createPinia()];

    const doc = document.documentElement;
    Object.defineProperty(doc, 'scrollHeight', { value: 200_000, configurable: true });
    Object.defineProperty(doc, 'clientHeight', { value: VIEWPORT, configurable: true });

    vi.stubGlobal('getComputedStyle', () => ({
      getPropertyValue: (name: string) => (name === '--layout-grid-gap' ? `${COLUMN_GAP}px` : ''),
      rowGap: `${ROW_GAP}px`,
      overflowY: 'visible',
      gridTemplateColumns: Array.from({ length: TRACKS }, () => '229.333px').join(' '),
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    config.global.plugins = [];
  });

  it('桩出布局后进入虚拟化分支，且滚到底时窗口里有最后一张卡片', async () => {
    const wrapper = await mountScrolled(BOTTOM_OFFSET);
    const viewport = wrapper.find('.poster-grid__viewport');

    expect(viewport.exists()).toBe(true);
    const cells = wrapper.findAll('.poster-grid__cell');
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.at(-1)?.text()).toContain(`影片 ${ITEM_COUNT - 1}`);
    wrapper.unmount();
  });

  it('滚到底：上撑段 = 已滚过的整行，下撑段归零（末尾那段空白没有来源）', async () => {
    const wrapper = await mountScrolled(BOTTOM_OFFSET);
    const firstRow = Math.floor(BOTTOM_OFFSET / STEP) - OVERSCAN;
    const viewport = wrapper.find<HTMLElement>('.poster-grid__viewport').element;

    expect(Number.parseFloat(viewport.style.paddingTop)).toBeCloseTo(firstRow * STEP, 3);
    expect(Number.parseFloat(viewport.style.paddingBottom)).toBe(0);
    expect(wrapper.findAll('.poster-grid__cell')).toHaveLength(ITEM_COUNT - firstRow * TRACKS);
    wrapper.unmount();
  });

  it('两段撑高都走 padding，上撑段不得再用 height（border-box 下会被下撑吞掉）', async () => {
    const wrapper = await mountScrolled(Math.round(30 * STEP));
    const viewport = wrapper.find<HTMLElement>('.poster-grid__viewport').element;

    expect(Number.parseFloat(viewport.style.paddingTop)).toBeCloseTo((30 - OVERSCAN) * STEP, 3);
    expect(Number.parseFloat(viewport.style.paddingBottom)).toBeGreaterThan(0);
    expect(viewport.style.getPropertyValue('height')).toBe('');
    wrapper.unmount();
  });
});
