/**
 * 片单页的内置「稍后再看」（X3 界面侧）
 *
 * 两件事必须成立，都不是服务层能替界面保证的：
 * 1. **钉在第一格**——它不是用户攒出来的单，而是这个功能的门面。跟着 `updatedAt` 沉浮的话，
 *    用户每次动别的单都要重新找一遍入口；三种排序都得钉住，因为「按名称」也会把它埋进中间。
 * 2. **本体入口对它收起**——改名与删除在服务层是硬拒（会弹错误），界面却仍把按钮摆在那儿，
 *    等于给用户一个按下去只会报错的出口；条目侧的增删照旧（「移出」就是「看完了」）。
 *
 * 弹层桩只渲染**打开着的那张**：全渲染的话「面板里没有改名」永远是假断言（另一张面板里有）。
 * 等待用 `vi.waitFor`：`load()` 走真库读，`flushPromises` 推不过 IndexedDB 的宏任务。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

/** 合并边落库会顺带触发作品投影整表重建；它与本页无关，且会和用例之间的删库抢事务 */
vi.mock('@/services/workHistoryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/workHistoryService')>();
  return { ...actual, rebuild: vi.fn(async () => ({ scanned: 0, written: 0, skipped: 0 })) };
});

const push = vi.hoisted(() => vi.fn());
vi.mock('vue-router', () => ({
  useRouter: () => ({ push }),
  useRoute: () => ({ params: {}, query: {} }),
}));

import CollectionsView from '@/views/CollectionsView.vue';
import { collectionService } from '@/services/collectionService';
import { WATCH_LATER_COLLECTION_ID } from '@/shared/constants';
import type { CollectionItemInput } from '@/types';

import { resetAll } from '../unit/helpers';

/** 只渲染打开着的那张弹层，标题与内容都透出，好按文案定位 */
const SheetStub = defineComponent({
  props: { modelValue: { type: Boolean, default: false } },
  template: '<div v-if="modelValue" class="sheet-stub"><slot /></div>',
});

/** 顶栏具名插槽在 `AppHeader: true` 下不渲染，排序入口就没法点——桩里把 actions 透出来 */
const HeaderStub = defineComponent({
  template: '<div class="header-stub"><slot name="actions" /></div>',
});

function itemOf(title: string): CollectionItemInput {
  return {
    title,
    posterUrl: null,
    type: 'series',
    year: 2017,
    nav: {
      origin: 'web',
      sourceId: 'demo',
      mediaId: `demo:${title}`,
      episodeId: null,
      lineId: null,
      taskId: null,
      fileId: null,
    },
    sourceIds: ['demo'],
  };
}

async function seed(): Promise<void> {
  // 内置单先建、条目先放（`updatedAt` 最旧），再动别的单——顺序反了就测不出「钉住」而不是「最近用过」
  await collectionService.ensureWatchLater();
  await collectionService.addItem(WATCH_LATER_COLLECTION_ID, itemOf('士兵突击'));
  const weekend = await collectionService.create({ name: '周末看' });
  await collectionService.addItem(weekend.id, itemOf('A'));
  await collectionService.addItem(weekend.id, itemOf('B'));
  await collectionService.create({ name: '补番' });
}

async function mountView(): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(CollectionsView, {
    global: { plugins: [pinia], stubs: { AppHeader: HeaderStub, BottomSheet: SheetStub } },
  });
  await vi.waitFor(() => expect(wrapper.findAll('.collection-row')).toHaveLength(3));
  return wrapper;
}

function rowNames(wrapper: VueWrapper): string[] {
  return wrapper.findAll('.collection-row__name').map((node) => node.text().replace(/\s*内置$/, ''));
}

function sheetItems(wrapper: VueWrapper): string[] {
  return wrapper.findAll('.sheet-list__item').map((node) => node.text().trim());
}

/** 打开内置单（第一格）的操作面板 */
async function openMenuOf(wrapper: VueWrapper, index: number): Promise<void> {
  await wrapper.findAll('.collection-row')[index]!.trigger('contextmenu');
  await flushPromises();
}

beforeEach(async () => {
  await resetAll();
  await seed();
});

describe('CollectionsView · 内置稍后再看（X3）', () => {
  it('三种排序都钉在第一格，并带「内置」标记', async () => {
    const wrapper = await mountView();
    const labels = { updated: '最近更新', name: '名称', count: '条目数' } as const;
    for (const order of ['updated', 'name', 'count'] as const) {
      await wrapper.get('.collections-sort').trigger('click');
      await flushPromises();
      const pick = wrapper.findAll('.sheet-list__item').find((node) => node.text().trim() === labels[order]);
      await pick!.trigger('click');
      await flushPromises();
      expect(rowNames(wrapper)[0], `排序 ${order} 下内置单没钉住`).toBe('稍后再看');
    }
    expect(wrapper.get('.collection-row__builtin').text()).toBe('内置');
  });

  it('内置单的操作面板里没有改名与删除，但打开/写备注/复制照旧', async () => {
    const wrapper = await mountView();
    await openMenuOf(wrapper, 0);

    const items = sheetItems(wrapper);
    expect(items).toContain('打开');
    expect(items).toContain('写备注');
    expect(items).toContain('复制为新的单');
    expect(items).not.toContain('改名');
    expect(items).not.toContain('删除这张单');
  });

  it('正控制：普通单的面板仍给改名与删除', async () => {
    const wrapper = await mountView();
    await openMenuOf(wrapper, 1);

    expect(sheetItems(wrapper)).toContain('改名');
    expect(sheetItems(wrapper)).toContain('删除这张单');
  });

  it('点内置单的「打开」进详情路由，id 用的就是固定键', async () => {
    const wrapper = await mountView();
    await wrapper.findAll('.collection-row')[0]!.trigger('click');
    await flushPromises();

    expect(push).toHaveBeenCalledWith({
      name: 'collection-detail',
      params: { id: WATCH_LATER_COLLECTION_ID },
    });
  });
});
