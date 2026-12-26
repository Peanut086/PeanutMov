/**
 * B2 接线证明：窗口化不是「装了个 composable 就算」。
 *
 * 原语的数学由 `measuredRows.spec.ts` 钉，这一份只钉三件在接线处才会错的事：
 *
 * 1. 长列表真的只渲染窗口内的行，且 `data-vrow` 落在**行元素**上——量行高靠它，挂错地方
 *    就等于每行都量不到、窗口永远按估高走，短列表则必须原样全量（阈值误伤会让首屏缺行）；
 * 2. 历史卡的七个事件仍原样回到视图——窗口化把 `WorkHistoryItem` 包进了一层组件，
 *    漏转发的症状是「点了没反应」，只有断言拦得住；
 * 3. 滚动之后窗口真的平移（stub 的 rect 随 scrollTop 上移，与真机一致）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';

import HistoryGroupList from '@/components/media/HistoryGroupList.vue';
import WorkHistoryItem from '@/components/media/WorkHistoryItem.vue';
import LocalWorkList from '@/components/library/LocalWorkList.vue';
import type { LocalWorkListItem } from '@/types/libraryQuery';
import type { WorkHistoryRecord } from '@/types';

const VIEWPORT_H = 600;
/** 历史卡折叠态实测约 83px（`min-height: 82` + 1px 分隔线） */
const CARD_H = 83;
/** 本地作品行：封面 72×1.5 = 108，上下内边距各 12 */
const WORK_ROW_H = 132;

function cards(n: number): WorkHistoryRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `w${i}`,
    title: `作品 ${i}`,
    posterUrl: null,
    season: null,
    episodeNumber: i + 1,
    finished: false,
    positionSec: 600,
    progress: 0.3,
    updatedAt: 1_700_000_000_000 - i * 1000,
    nav: { sourceId: 's1', mediaId: `m${i}` },
    historyIds: [`s1:m${i}`],
  })) as unknown as WorkHistoryRecord[];
}

function workItems(n: number): LocalWorkListItem[] {
  return Array.from({ length: n }, (_, i) => ({
    workId: `k${i}`,
    rootIds: ['root-1'],
    dirPath: `/mnt/片${i}`,
    title: `片 ${i}`,
    fileCount: 12,
    poster: null,
    mediaKind: null,
    year: null,
    episodeCount: null,
    versionCount: null,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    needsReviewCount: 0,
    parseConfidence: null,
    lastScannedAt: 1_700_000_000_000,
  })) as unknown as LocalWorkListItem[];
}

let scrollerTop = 0;
let scrollerEl: HTMLElement | null = null;
/** 宿主自己溢不溢出：真机列表页没封顶高度，宿主 `clientHeight === scrollHeight`，滚动在文档上 */
let hostOverflows = true;
const wrappers: ReturnType<typeof mount>[] = [];

/** 外层就是页面主体：列表顶贴住滚动内容起点，rect 随 scrollTop 上移 */
function ScrollerHost(Child: object, props: Record<string, unknown>) {
  return defineComponent({
    setup: () => () =>
      h('div', { class: 'scroller', 'data-scroll': 'page' }, [h(Child, props)]),
  });
}

function mountHarness(component: object, options: Record<string, unknown> = {}) {
  const wrapper = mount(component as never, { attachTo: document.body, ...options });
  wrappers.push(wrapper);
  const root = wrapper.element as unknown as HTMLElement;
  scrollerEl = root.classList.contains('scroller')
    ? root
    : ((root.querySelector('.scroller') as HTMLElement | null) ?? null);
  if (scrollerEl) {
    Object.defineProperty(scrollerEl, 'scrollTop', {
      configurable: true,
      get: () => scrollerTop,
    });
  }
  return wrapper;
}

function rowKeys(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll('[data-vrow]').map((el) => el.attributes('data-vrow')!);
}

function scrollTo(top: number): void {
  scrollerTop = top;
  scrollerEl?.dispatchEvent(new Event('scroll'));
}

beforeEach(() => {
  scrollerTop = 0;
  scrollerEl = null;
  hostOverflows = true;
  vi.stubGlobal('ResizeObserver', undefined);
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      return this.classList.contains('scroller') ? VIEWPORT_H : 0;
    },
  });
  // 宿主必须真的溢出：滚动归属的判据是「宿主自己有没有在滚」，不溢出就回退文档（12-26 真机形态）
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      if (!this.classList.contains('scroller')) return 0;
      return hostOverflows ? VIEWPORT_H * 20 : VIEWPORT_H;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: function (this: HTMLElement) {
      if (!this.dataset?.vrow) return 0;
      return this.classList.contains('work-row') ? WORK_ROW_H : CARD_H;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function (this: HTMLElement) {
      const top = this.classList.contains('scroller') ? 0 : -scrollerTop;
      return {
        top,
        bottom: top + VIEWPORT_H,
        left: 0,
        right: 0,
        width: 400,
        height: VIEWPORT_H,
        x: 0,
        y: top,
      };
    },
  });
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.unstubAllGlobals();
  for (const prop of ['clientHeight', 'scrollHeight', 'offsetHeight', 'getBoundingClientRect'] as const) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
  }
  delete (document.documentElement as unknown as Record<string, unknown>).clientHeight;
  delete (document.documentElement as unknown as Record<string, unknown>).scrollTop;
});

describe('HistoryGroupList 的窗口', () => {
  it('200 张卡只渲染窗口内的行，其余换成垫高', async () => {
    const wrapper = mountHarness(
      ScrollerHost(HistoryGroupList, {
        items: cards(200),
        expanded: {},
        removedSourceIds: new Set<string>(),
      }),
    );
    await nextTick();

    const keys = rowKeys(wrapper);
    // 600 / 83 ≈ 7.2 行 + 上下 overscan 240px 各 ≈ 3 行
    expect(keys.length).toBeGreaterThan(6);
    expect(keys.length).toBeLessThan(20);
    expect(keys[0]).toBe('w0');
    const list = wrapper.find('ul').element as HTMLElement;
    expect(parseFloat(list.style.paddingBottom)).toBeGreaterThan(15_000);
  });

  it('滚动之后窗口平移：锚点不会随 scrollTop 越算越偏', async () => {
    const wrapper = mountHarness(
      ScrollerHost(HistoryGroupList, {
        items: cards(200),
        expanded: {},
        removedSourceIds: new Set<string>(),
      }),
    );
    await nextTick();

    scrollTo(8000);
    await nextTick();
    const keys = rowKeys(wrapper);
    expect(keys).not.toContain('w0');
    // 8000 / 83 ≈ 96 行附近，上下留 240px ≈ 3 行缓冲
    expect(keys[0]).toBe(`w${Math.floor(8000 / CARD_H) - 3}`);
    expect(wrapper.find('ul').element.style.paddingTop).toBe(`${(Math.floor(8000 / CARD_H) - 3) * CARD_H}px`);
  });

  /**
   * 真机形态（12-26 实测 `#/history`：`.history-body` client=content=2291）：列表页没给宿主
   * 封顶高度，宿主永远不溢出、`scrollTop` 恒 0，真正在滚的是文档。归属回退之后窗口才装得下。
   * 滚动事件派发在 `document` 上——浏览器文档滚动的 target 是 `document`，`scroll` 不冒泡。
   */
  it('宿主不溢出时按文档滚动照样窗口化', async () => {
    hostOverflows = false;
    const docEl = document.documentElement;
    Object.defineProperty(docEl, 'clientHeight', { configurable: true, get: () => VIEWPORT_H });
    Object.defineProperty(docEl, 'scrollTop', { configurable: true, get: () => scrollerTop });
    const wrapper = mountHarness(
      ScrollerHost(HistoryGroupList, {
        items: cards(200),
        expanded: {},
        removedSourceIds: new Set<string>(),
      }),
    );
    await nextTick();

    expect(rowKeys(wrapper).length).toBeLessThan(20);
    expect(rowKeys(wrapper)[0]).toBe('w0');

    scrollerTop = 8000;
    document.dispatchEvent(new Event('scroll'));
    await nextTick();
    const keys = rowKeys(wrapper);
    expect(keys).not.toContain('w0');
    expect(keys[0]).toBe(`w${Math.floor(8000 / CARD_H) - 3}`);
  });

  it('正控制：条目不足阈值时全量渲染，不垫高也不留空', async () => {
    const wrapper = mountHarness(
      ScrollerHost(HistoryGroupList, {
        items: cards(12),
        expanded: {},
        removedSourceIds: new Set<string>(),
      }),
    );
    await nextTick();
    expect(rowKeys(wrapper)).toHaveLength(12);
    expect(wrapper.find('ul').element.style.paddingTop).toBe('0px');
    expect(wrapper.find('ul').element.style.paddingBottom).toBe('0px');
  });
});

describe('HistoryGroupList 的事件转发', () => {
  it('七张卡的动作原样回到调用方，一个都不落', async () => {
    const seen: Record<string, unknown[]> = {};
    const names = [
      'select',
      'toggle',
      'menu',
      'play-source',
      'menu-source',
      'context',
      'context-source',
    ] as const;
    const Harness = defineComponent({
      render: () =>
        h(HistoryGroupList, {
          items: cards(2),
          expanded: {},
          removedSourceIds: new Set<string>(),
          onSelect: (rec: WorkHistoryRecord, origin?: HTMLElement) =>
            (seen.select = [rec, origin]),
          onToggle: (rec: WorkHistoryRecord) => (seen.toggle = [rec]),
          onMenu: (rec: WorkHistoryRecord) => (seen.menu = [rec]),
          onPlaySource: (rec: unknown) => (seen['play-source'] = [rec]),
          onMenuSource: (rec: unknown) => (seen['menu-source'] = [rec]),
          onContext: (kind: string, rec: unknown) => (seen.context = [kind, rec]),
          onContextSource: (kind: string, rec: unknown) => (seen['context-source'] = [kind, rec]),
        }),
    });
    const wrapper = mountHarness(Harness);
    await nextTick();

    const item = wrapper.findComponent(WorkHistoryItem);
    expect(item.exists()).toBe(true);
    const card = cards(1)[0] as WorkHistoryRecord;
    names.forEach((name) => item.vm.$emit(name, name === 'context' ? 'detail' : card, card));
    await nextTick();

    expect(Object.keys(seen).sort()).toEqual([...names].sort());
    expect(seen.select?.[0]).toMatchObject({ id: 'w0' });
    expect(seen.context).toEqual(['detail', card]);
  });
});

describe('LocalWorkList 的窗口', () => {
  it('长列表按窗口渲染，短列表原样全量', async () => {
    const long = mountHarness(ScrollerHost(LocalWorkList, { items: workItems(120) }));
    await nextTick();
    const longRows = long.findAll('.work-row');
    expect(longRows.length).toBeGreaterThan(4);
    expect(longRows.length).toBeLessThan(20);
    expect(long.findAll('[data-vrow]')).toHaveLength(longRows.length);

    const short = mountHarness(ScrollerHost(LocalWorkList, { items: workItems(3) }));
    await nextTick();
    expect(short.findAll('.work-row')).toHaveLength(3);
    expect(short.find('ul').element.style.paddingBottom).toBe('0px');
  });

  it('量不到视口时全量渲染，行上的入口照样发得出', async () => {
    const wrapper = mountHarness(LocalWorkList, { props: { items: workItems(60) } });
    await nextTick();
    const rows = wrapper.findAll('.work-row');
    expect(rows.length).toBeGreaterThan(0);
    await rows[0]!.find('.work-row__title--action').trigger('click');
    expect(wrapper.emitted('versions')?.length).toBe(1);
    await rows[0]!.find('.work-tag--collect').trigger('click');
    expect(wrapper.emitted('collect')?.length).toBe(1);
  });
});
