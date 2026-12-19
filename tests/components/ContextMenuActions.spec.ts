/**
 * B7 · 右键菜单接线的三处落点（海报卡 / 历史行 / 作品卡）
 *
 * `UiContextMenu` 原语本身的行为在 `UiContextMenu.spec.ts` 里钉过了，这里只验**接线**：
 * 1. 菜单项映射到组件**已有**的 emits——右键不新建任何动作，扇形盘/⋯ 弹层那套一套不改；
 * 2. 触屏（canHover=false）退回纯插槽：不建 reka 节点、右键也不出菜单，行照旧渲染；
 * 3. 作品卡的展开项文案跟 `expanded` 走，展开层里的源行右键原样上抛 `context-source`。
 *
 * Portal 置成就地渲染的桩（同 UiContextMenu.spec），reka 指针/键盘在 happy-dom 不可靠，选中走同步 click。
 */
import { createPinia } from 'pinia';
import { config, flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HistoryRecord, MediaItem, WorkHistoryRecord } from '@/types';
import PosterCard from '@/components/media/PosterCard.vue';
import HistoryListItem from '@/components/media/HistoryListItem.vue';
import WorkHistoryItem from '@/components/media/WorkHistoryItem.vue';

const TELEPORT_STUB = { teleport: { template: '<div><slot /></div>' } };

function stubHover(matches: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

function row(over: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: 'src-a:media-a',
    sourceId: 'src-a',
    mediaId: 'media-a',
    episodeId: 'media-a:l1:3',
    episodeNumber: 3,
    title: '士兵突击',
    posterUrl: 'https://example.com/a.jpg',
    positionSec: 120,
    durationSec: 600,
    progress: 0.2,
    finished: false,
    totalEpisodes: 30,
    createdAt: 0,
    updatedAt: 1_000,
    ...over,
  };
}

function card(over: Partial<WorkHistoryRecord> = {}): WorkHistoryRecord {
  return {
    id: 'work:士兵突击',
    title: '士兵突击',
    posterUrl: 'https://example.com/a.jpg',
    season: 1,
    episodeNumber: 3,
    nav: {
      origin: 'web',
      sourceId: 'src-a',
      mediaId: 'media-a',
      episodeId: 'media-a:l1:3',
      lineId: 'l1',
      taskId: null,
      fileId: null,
    },
    positionSec: 120,
    durationSec: 600,
    progress: 0.2,
    finished: false,
    historyIds: ['src-a:media-a'],
    showKeys: ['s:士兵突击#1'],
    createdAt: 0,
    updatedAt: 1_000,
    ...over,
  };
}

function mediaItem(over: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'mock:demo-001~a1',
    sourceId: 'mock',
    sourceItemId: 'demo-001',
    title: 'Big Buck Bunny',
    originalTitle: null,
    type: 'movie',
    year: 2008,
    area: '美国',
    genres: ['动画'],
    tags: [],
    rating: null,
    posterUrl: 'https://example.test/poster.jpg',
    backdropUrl: null,
    description: '公开版权样片',
    durationSec: 596,
    episodeCount: null,
    titleLower: 'big buck bunny',
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
    ...over,
  };
}

/** 在锚点上触发桌面右键，回传事件本身以便断言原生菜单是否被压掉 */
function openAt(el: Element): MouseEvent {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 });
  el.dispatchEvent(ev);
  return ev;
}

async function itemLabels(wrapper: ReturnType<typeof mount>): Promise<string[]> {
  await flushPromises();
  return wrapper.findAll('[data-test="ui-context-menu-item"]').map((n) => n.text());
}

/** 每次动作都重新右键开一次菜单：reka 选中即关，连着点同一批旧节点不代表真实用法 */
async function pick(wrapper: ReturnType<typeof mount>, anchor: string, label: string): Promise<void> {
  openAt(wrapper.get(anchor).element);
  await flushPromises();
  const target = wrapper
    .findAll('[data-test="ui-context-menu-item"]')
    .find((n) => n.text() === label);
  if (!target) throw new Error(`菜单里没有「${label}」，实际：${(await itemLabels(wrapper)).join('/')}`);
  await target.trigger('click');
  await flushPromises();
}

beforeEach(() => {
  stubHover(true);
  config.global.plugins = [createPinia()];
});

afterEach(() => {
  config.global.plugins = [];
});

describe('HistoryListItem · 单条源记录行', () => {
  it('右键出三项，点删除回抛 context(delete, record)', async () => {
    const record = row();
    const wrapper = mount(HistoryListItem, {
      props: { record },
      global: { stubs: TELEPORT_STUB },
    });
    openAt(wrapper.get('.history-row').element);
    expect(await itemLabels(wrapper)).toEqual(['查看详情', '下载', '删除这条记录']);
    const items = wrapper.findAll('[data-test="ui-context-menu-item"]');
    await items[2]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('context')?.[0]).toEqual(['delete', record]);
  });

  it('触屏无 hover 时不建菜单，行本身照旧渲染', async () => {
    stubHover(false);
    const wrapper = mount(HistoryListItem, {
      props: { record: row() },
      global: { stubs: TELEPORT_STUB },
    });
    expect(wrapper.find('.history-row').exists()).toBe(true);
    openAt(wrapper.get('.history-row').element);
    await flushPromises();
    expect(wrapper.find('[data-test="ui-context-menu"]').exists()).toBe(false);
  });
});

describe('WorkHistoryItem · 作品卡与展开层', () => {
  it('展开项文案跟 expanded 走，点删除整部回抛 context(delete, card)', async () => {
    const record = card();
    const wrapper = mount(WorkHistoryItem, {
      props: { record, expanded: false, sources: [] },
      global: { stubs: TELEPORT_STUB },
    });
    openAt(wrapper.get('.work-row').element);
    expect(await itemLabels(wrapper)).toEqual(['展开各源进度', '查看详情', '下载', '删除整部作品']);

    const collapsed = mount(WorkHistoryItem, {
      props: { record, expanded: true, sources: [] },
      global: { stubs: TELEPORT_STUB },
    });
    openAt(collapsed.get('.work-row').element);
    expect((await itemLabels(collapsed))[0]).toBe('收起各源进度');

    const items = wrapper.findAll('[data-test="ui-context-menu-item"]');
    await items[3]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('context')?.[0]).toEqual(['delete', record]);
  });

  it('展开层里的源行右键上抛 context-source，不与卡菜单混用', async () => {
    const source = row({ id: 'src-b:media-a', sourceId: 'src-b' });
    const wrapper = mount(WorkHistoryItem, {
      props: { record: card(), expanded: true, sources: [source] },
      global: { stubs: TELEPORT_STUB },
    });
    openAt(wrapper.get('.work-row__sources .history-row').element);
    expect(await itemLabels(wrapper)).toEqual(['查看详情', '下载', '删除这条记录']);
    const items = wrapper.findAll('[data-test="ui-context-menu-item"]');
    await items[0]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('context-source')?.[0]).toEqual(['detail', source]);
    expect(wrapper.emitted('context')).toBeUndefined();
  });
});

describe('PosterCard · 海报卡', () => {
  it('quickActions 开时五项映射到既有 quick-* emits', async () => {
    const item = mediaItem();
    const wrapper = mount(PosterCard, {
      props: { item, quickActions: true },
      attachTo: document.body,
      global: { stubs: TELEPORT_STUB },
    });
    const ev = openAt(wrapper.get('button.poster-card').element);
    expect(await itemLabels(wrapper)).toEqual(['查看详情', '收藏', '稍后再看', '下载', '分享']);
    // 原生菜单由 ContextMenuTrigger 自己压掉：卡片不能再无条件 preventDefault，
    // 否则 reka 的 handleContextMenu 见 defaultPrevented 会直接跳过开菜单。
    expect(ev.defaultPrevented).toBe(true);
    await pick(wrapper, 'button.poster-card', '收藏');
    await pick(wrapper, 'button.poster-card', '稍后再看');
    await pick(wrapper, 'button.poster-card', '下载');
    await pick(wrapper, 'button.poster-card', '分享');
    await pick(wrapper, 'button.poster-card', '查看详情');
    expect(wrapper.emitted('quick-favorite')?.[0]).toEqual([item]);
    expect(wrapper.emitted('quick-watch-later')?.[0]).toEqual([item]);
    expect(wrapper.emitted('quick-download')?.[0]).toEqual([item]);
    expect(wrapper.emitted('quick-share')?.[0]).toEqual([item]);
    expect(wrapper.emitted('select')?.[0]).toEqual([item]);
    wrapper.unmount();
  });

  it('quickActions 关时（如 PosterGrid 只转发 select/longpress）右键不建菜单但仍压原生菜单', async () => {
    const wrapper = mount(PosterCard, {
      props: { item: mediaItem() },
      attachTo: document.body,
      global: { stubs: TELEPORT_STUB },
    });
    const ev = openAt(wrapper.get('button.poster-card').element);
    await flushPromises();
    expect(wrapper.find('[data-test="ui-context-menu"]').exists()).toBe(false);
    expect(ev.defaultPrevented).toBe(true);
    expect(wrapper.emitted('select')).toBeUndefined();
    wrapper.unmount();
  });
});
