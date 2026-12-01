import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useVirtualGrid } from '@/components/media/useVirtualGrid';
import type { VirtualGridState } from '@/components/media/useVirtualGrid';
import type { MediaItem } from '@/types';

/**
 * 列数只有一个来源：渲染出来的网格轨道数（A7② 同类的"同一个量两个来源"）
 *
 * 旧实现里行数用 `options.columns()`、切片与 `startIndex` 用 `--layout-grid-columns`
 * 的 token 值，而两个调用方都把 `columns` 写死成 2：
 * - `PosterGrid.vue:70` 的 DOM 用 token（≥600px 是 3 列）→ 行数虚高 1.5 倍，
 *   凭空多出一段可滚区域，滚过真实末尾后切片越界 → `active` 仍为 true 却什么都不渲染；
 * - `LiveView.vue:541` 的 DOM 写死 `repeat(2, 1fr)` → 切片按 3/4 列走，
 *   滚到中段显示的是别处的频道，最后 1/3 整屏空白。
 * 手机竖屏（<600px）两个量相等，所以一直没暴露；验收盒子 WebView `innerWidth` 恰为 600，
 * 实测 `--layout-grid-columns: 3` → 条件成立。
 *
 * happy-dom 没有布局，`grid-template-columns` 的计算值由用例桩出来。
 */

const PROP_COLS = 2; // 调用方写的兜底列数
const TOKEN_COLS = 3; // :root 的 --layout-grid-columns 在 ≥600px 的值
const COLUMN_GAP = 16;
const ROW_GAP = 20;
const GRID_WIDTH = 720;
const META_EXTRA = 46;
const VIEWPORT = 800;
const ITEM_COUNT = 200;
const OVERSCAN = 3;

function makeItems(count: number): MediaItem[] {
  return Array.from({ length: count }, (_, i) => ({ id: `m${i}` }) as MediaItem);
}

/** 海报公式下的行步长（与实现一致：列宽 × 3/2 + 标题区 + 行间距） */
function posterStep(cols: number): number {
  const columnWidth = (GRID_WIDTH - COLUMN_GAP * (cols - 1)) / cols;
  return columnWidth * 1.5 + META_EXTRA + ROW_GAP;
}

/** 桩成浏览器算好的解析轨道，如 3 列 → "229.333px 229.333px 229.333px" */
function trackList(cols: number): string {
  const width = (GRID_WIDTH - COLUMN_GAP * (cols - 1)) / cols;
  return Array.from({ length: cols }, () => `${width.toFixed(3)}px`).join(' ');
}

describe('useVirtualGrid 列数单源（网格轨道数）', () => {
  let grid: HTMLElement;
  let items: MediaItem[];
  let tracks = '';

  beforeEach(() => {
    items = makeItems(ITEM_COUNT);
    grid = document.createElement('div');
    document.body.appendChild(grid);
    Object.defineProperty(grid, 'clientWidth', { value: GRID_WIDTH, configurable: true });

    const doc = document.documentElement;
    Object.defineProperty(doc, 'scrollHeight', { value: 200_000, configurable: true });
    Object.defineProperty(doc, 'clientHeight', { value: VIEWPORT, configurable: true });
    Object.defineProperty(doc, 'scrollTop', { value: 0, writable: true, configurable: true });

    vi.stubGlobal('getComputedStyle', () => ({
      // token 按验收设备实测值给（innerWidth 600 → 3 列）：旧实现以此切条目，
      // 于是写死 2 列的直播 ul 会切到别处的频道。新实现忽略 token，只数轨道。
      getPropertyValue: (name: string) => {
        if (name === '--layout-grid-gap') return `${COLUMN_GAP}px`;
        if (name === '--layout-grid-columns') return String(TOKEN_COLS);
        return '';
      },
      rowGap: `${ROW_GAP}px`,
      overflowY: 'visible',
      gridTemplateColumns: tracks,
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
    grid.remove();
  });

  /** 真实挂载一个探针组件，让 onMounted 里的 bind() + recompute() 跑起来 */
  function mountGrid(scrollTop: number, rowStride?: number) {
    grid.getBoundingClientRect = () => ({
      top: -scrollTop,
      bottom: 0,
      left: 0,
      right: GRID_WIDTH,
      width: GRID_WIDTH,
      height: 0,
      x: 0,
      y: -scrollTop,
      toJSON: () => ({}),
    });
    let captured!: VirtualGridState<MediaItem>;
    const Probe = defineComponent({
      setup() {
        captured = useVirtualGrid(() => grid, {
          items: () => items,
          columns: () => PROP_COLS,
          paddingX: () => 0,
          showMeta: () => true,
          ...(rowStride ? { rowStride: () => rowStride } : {}),
        });
        return () => h('div');
      },
    });
    const wrapper = mount(Probe, { attachTo: document.body });
    return { state: captured, unmount: () => wrapper.unmount() };
  }

  it('海报墙按真实 3 列算行数：滚到底窗口里仍有条目', () => {
    tracks = trackList(3);
    const step = posterStep(3);
    const realRows = Math.ceil(ITEM_COUNT / 3);
    const { state, unmount } = mountGrid(realRows * step - VIEWPORT);

    expect(state.active.value).toBe(true);
    // 旧实现把行数按 2 列算成 100 行，slice 起点 100×3=300 已越界 → 0 条
    expect(state.visibleItems.value.length).toBeGreaterThan(0);
    // 末尾不再留一段虚假占位
    expect(state.padBottom.value).toBe(0);
    unmount();
  });

  it('占位总高等于真实内容高度（不凭空多出可滚区域）', () => {
    tracks = trackList(3);
    const step = posterStep(3);
    const realRows = Math.ceil(ITEM_COUNT / 3);
    const { state, unmount } = mountGrid(0);

    const renderedRows = state.visibleItems.value.length / 3;
    const contentHeight = step - ROW_GAP;
    const last = Math.min(realRows, Math.ceil(VIEWPORT / step) + OVERSCAN);
    const total =
      state.padTop.value +
      (renderedRows * contentHeight + Math.max(0, renderedRows - 1) * ROW_GAP) +
      state.padBottom.value;

    expect(renderedRows).toBe(last);
    expect(state.padBottom.value).toBe((realRows - last) * step);
    // 占位 + 窗口只比真实内容多出末尾一个行间距（步长含 gap，DOM 末行没有后继 gap）
    expect(total).toBe(realRows * step - ROW_GAP);
    unmount();
  });

  it('直播形状（DOM 写死 2 列 + rowStride）：占位行号与切片内容一致', () => {
    tracks = '344.000px 344.000px';
    const stride = 52;
    const { state, unmount } = mountGrid(60 * stride, stride);

    expect(state.active.value).toBe(true);
    const startRow = state.padTop.value / stride;
    const actualFirst = items.indexOf(state.visibleItems.value[0]);

    // 旧实现按 token 的 3 列切片：第 57 行会给到 items[171] 而不是 [114]
    expect(startRow).toBe(60 - OVERSCAN);
    expect(actualFirst).toBe(startRow * PROP_COLS);
    expect(state.startIndex.value).toBe(startRow * PROP_COLS);
    unmount();
  });

  it('直播形状滚到底仍有条目', () => {
    tracks = '344.000px 344.000px';
    const stride = 52;
    const realRows = ITEM_COUNT / PROP_COLS;
    const { state, unmount } = mountGrid(realRows * stride - VIEWPORT, stride);

    expect(state.active.value).toBe(true);
    expect(state.visibleItems.value.length).toBeGreaterThan(0);
    expect(state.visibleItems.value[state.visibleItems.value.length - 1]!.id).toBe('m199');
    unmount();
  });

  it('量不到轨道（非网格容器 / 无布局）时退回调用方的 columns()', () => {
    tracks = 'none';
    const stride = 52;
    const { state, unmount } = mountGrid(0, stride);

    // 按 2 列：100 行，窗口 = ceil(800/52) + 3 = 19 行 → 38 条
    expect(state.active.value).toBe(true);
    expect(state.visibleItems.value.length).toBe((Math.ceil(VIEWPORT / stride) + OVERSCAN) * PROP_COLS);
    expect(state.padBottom.value).toBe(
      (ITEM_COUNT / PROP_COLS - (Math.ceil(VIEWPORT / stride) + OVERSCAN)) * stride,
    );
    unmount();
  });

  it('断点切换（2 列 ↔ 3 列）后重算跟得上，切片与占位仍自洽', () => {
    tracks = trackList(2);
    const step2 = posterStep(2);
    const first = mountGrid(30 * step2);
    const rows2 = first.state.padTop.value / step2;
    expect(first.state.startIndex.value).toBe(rows2 * 2);
    first.unmount();

    tracks = trackList(3);
    const step3 = posterStep(3);
    const second = mountGrid(30 * step3);
    const rows3 = second.state.padTop.value / step3;

    expect(rows3).toBe(30 - OVERSCAN);
    expect(second.state.startIndex.value).toBe(rows3 * 3);
    expect(second.state.visibleItems.value[0]!.id).toBe(`m${rows3 * 3}`);
    second.unmount();
  });
});
