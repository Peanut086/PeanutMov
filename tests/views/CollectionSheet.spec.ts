/**
 * 「加入片单」选择器的界面契约（HI-02 批次 D/E）
 *
 * 服务层与 store 那两张卡已经钉过「库里是什么样」和「什么时候重取」，这个组件要钉的是
 * 四条只有界面才会做错的事：
 *
 * 1. **「已在」的判定来自服务层的折叠键**。合并边把「被并写法」并进保留根之后，按字面标题查
 *    「这部片进了哪些单」会一条都不命中——明明那张单里有它，勾却打不上（选择器就在骗人）。
 *    所以这里断言的是**边表一变勾就跟着变**，而不是组件自己另算一套键。
 * 2. **打勾的那行再点一次是移出**，并给撤销条；撤销要回到**原位**而不是末尾。
 * 3. **建单与加入是一步**。只建单不加入，用户还得回来再点一次；这一步断裂的表现是
 *    「建好了单，作品却没进去」，而且全程没有报错。
 * 4. **面板传出去的是界面手里那份对象**，不是测试里现造的字面量。媒体库把 target 存在 `ref()`
 *    里，嵌套字段因此是响应式代理，直写 IndexedDB 会抛克隆错误——只有从组件这条路径点下去才撞得到。
 *
 * 面板用真库真 store：判定链（`holdingsOf` → 边表 → 条目主键）正是这里要验的东西，mock 掉服务
 * 等于把契约换成我自己编的一份。等待一律用 `vi.waitFor`：开面板要跑两次真读库，
 * `flushPromises` 推不过 IndexedDB 的宏任务，用例会在状态还是 loading 时断言。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 合并边落库会顺带触发作品投影整表重建；它与本组件无关，且会和用例之间的删库抢事务 */
vi.mock('@/services/workHistoryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/workHistoryService')>();
  return { ...actual, rebuild: vi.fn(async () => ({ scanned: 0, written: 0, skipped: 0 })) };
});

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  action: vi.fn(),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

import CollectionSheet from '@/components/collections/CollectionSheet.vue';
import { collectionService } from '@/services/collectionService';
import { mediaMergeService } from '@/services/mediaMerge';
import { useCollectionStore } from '@/stores/collectionStore';
import type { CollectionItemInput } from '@/types';

import { resetAll } from '../unit/helpers';

function targetOf(title: string): CollectionItemInput {
  return {
    title,
    posterUrl: 'https://cdn/p.jpg',
    type: 'series',
    year: 2006,
    nav: {
      origin: 'web',
      sourceId: 'src-a',
      mediaId: `media-${title}`,
      episodeId: null,
      lineId: null,
      taskId: null,
      fileId: null,
    },
    sourceIds: ['src-a'],
  };
}

/** 渲染出与库里一致的那几行（列表读完了，判定那次可能还在路上） */
async function rowsRendered(wrapper: VueWrapper, count: number): Promise<void> {
  await vi.waitFor(() => expect(wrapper.findAll('.cs-item')).toHaveLength(count));
  await flushPromises();
}

async function open(target: CollectionItemInput | null, count: number): Promise<VueWrapper> {
  const wrapper = mount(CollectionSheet, {
    props: { modelValue: false, target },
    global: { stubs: { Teleport: true } },
  });
  await wrapper.setProps({ modelValue: true });
  await rowsRendered(wrapper, count);
  return wrapper;
}

describe('CollectionSheet', () => {
  let store: ReturnType<typeof useCollectionStore>;

  beforeEach(async () => {
    await resetAll();
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await mediaMergeService.refresh();
    store = useCollectionStore();
  });

  it('打开即列出所有片单，并勾出这个作品已经在的那几张', async () => {
    const a = await store.create('周末看');
    await store.create('通勤');
    await store.addItem(a.id, targetOf('士兵突击'));

    const wrapper = await open(targetOf('士兵突击'), 2);
    await vi.waitFor(() => expect(wrapper.findAll('.cs-item--on')).toHaveLength(1));
    // 刚往「周末看」写过条目，列表按 `updatedAt` 把它顶到第一，所以打勾的是第一行
    const rows = wrapper.findAll('.cs-item');
    expect(rows.map((row) => row.classes())).toEqual([
      ['cs-item', 'cs-item--on'],
      ['cs-item'],
    ]);
    expect(rows[0].text()).toContain('周末看');
    expect(rows[0].attributes('aria-pressed')).toBe('true');
    expect(rows[1].attributes('aria-pressed')).toBe('false');
    expect(wrapper.text()).toContain('这个作品在 1 张里');
    expect(wrapper.text()).toContain('1 个条目');
  });

  it('点没加入的单是加入：落库、提示、那一行当场变成打勾态', async () => {
    await store.create('周末看');
    const commute = (await store.create('通勤')).id;
    const wrapper = await open(targetOf('士兵突击'), 2);

    // 通勤刚建过、排在第一，且它没这个作品
    expect(wrapper.findAll('.cs-item')[0].text()).toContain('通勤');
    await wrapper.findAll('.cs-item')[0].trigger('click');
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('已加入「通勤」'));

    const rows = await collectionService.itemsOf(commute);
    expect(rows.map((row) => row.title)).toEqual(['士兵突击']);
    expect(rows[0].nav?.mediaId).toBe('media-士兵突击');
    expect(rows[0].posterUrl).toBe('https://cdn/p.jpg');
    await vi.waitFor(() => expect(wrapper.findAll('.cs-item--on')).toHaveLength(1));
    expect(wrapper.text()).toContain('这个作品在 1 张里');
  });

  it('界面传来的响应式 target 也能落库（代理进不了 IndexedDB）', async () => {
    // 媒体库把 target 存在 `ref()` 里，嵌套的 `nav` 是 Vue 的响应式代理。IDB 的结构化克隆不认
    // 代理，写侧原样转交会抛 DataCloneError，界面表现为「本地数据读写失败」——这条钉的是写侧
    // 必须自己按字段重建，不指望调用方先拆包。
    await store.create('周末看');
    const id = (await store.create('通勤')).id;
    const reactiveTarget = ref(targetOf('士兵突击'));

    const wrapper = await open(reactiveTarget.value, 2);
    expect(wrapper.findAll('.cs-item')[0].text()).toContain('通勤');
    await wrapper.findAll('.cs-item')[0].trigger('click');
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());

    const rows = await collectionService.itemsOf(id);
    expect(rows).toHaveLength(1);
    // 落库的是重建的纯对象，不是那个代理：引用不同、字段相同
    expect(rows[0].nav).not.toBe(reactiveTarget.value.nav);
    expect({ ...rows[0].nav }).toEqual({ ...reactiveTarget.value.nav });
  });

  it('点已加入的单是移出，撤销条按原位置插回', async () => {
    const id = (await store.create('周末看')).id;
    await store.addItem(id, targetOf('甲'));
    await store.addItem(id, targetOf('士兵突击'));
    await store.addItem(id, targetOf('乙'));
    const before = await collectionService.itemsOf(id);

    const wrapper = await open(targetOf('士兵突击'), 1);
    await vi.waitFor(() => expect(wrapper.findAll('.cs-item--on')).toHaveLength(1));
    await wrapper.findAll('.cs-item--on')[0].trigger('click');
    await vi.waitFor(() => expect(toast.action).toHaveBeenCalled());

    expect(toast.action).toHaveBeenCalledWith(
      '已从「周末看」移出',
      expect.objectContaining({ label: '撤销' }),
      'success',
    );
    expect((await collectionService.itemsOf(id)).map((row) => row.title)).toEqual(['甲', '乙']);
    await vi.waitFor(() => expect(wrapper.findAll('.cs-item--on')).toHaveLength(0));

    // 撤销条点下去：回到第 2 位，而不是追加到末尾
    const undo = toast.action.mock.calls[0][1] as { onClick: () => void };
    undo.onClick();
    await vi.waitFor(() => expect(wrapper.findAll('.cs-item--on')).toHaveLength(1));
    const back = await collectionService.itemsOf(id);
    expect(back.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(back.map((row) => row.sortOrder)).toEqual([0, 1, 2]);
  });

  it('合并边一改，勾就跟着改：被并掉的写法也算「已在」', async () => {
    const a = await store.create('A 单');
    const b = await store.create('B 单');
    await store.addItem(a.id, targetOf('士兵突击'));
    await store.addItem(b.id, targetOf('我的团长我的团'));

    const before = await open(targetOf('我的团长我的团'), 2);
    await vi.waitFor(() => expect(before.findAll('.cs-item--on')).toHaveLength(1));
    expect(before.text()).toContain('这个作品在 1 张里');

    await mediaMergeService.merge('我的团长我的团', '士兵突击');
    const after = await open(targetOf('我的团长我的团'), 2);
    await vi.waitFor(() => expect(after.findAll('.cs-item--on')).toHaveLength(2));
    expect(after.text()).toContain('这个作品在 2 张里');

    // 反向也一样：按保留根查，被并写法那张单同样勾上（查询侧也过折叠键）
    const byKept = await open(targetOf('士兵突击'), 2);
    await vi.waitFor(() => expect(byKept.findAll('.cs-item--on')).toHaveLength(2));
  });

  it('空库时建单与加入是一步；名字为空只提示不动库', async () => {
    const wrapper = await open(targetOf('士兵突击'), 0);
    expect(wrapper.text()).toContain('还没有片单');
    expect(wrapper.find('.cs-new').text()).toContain('新建片单');

    await wrapper.find('.cs-new').trigger('click');
    await wrapper.find('.cs-form-actions .btn--primary').trigger('click');
    await flushPromises();
    expect(toast.info).toHaveBeenCalledWith('先给片单起个名字');
    expect(await collectionService.list()).toEqual([]);

    await wrapper.find('.cs-input').setValue('  周末看  ');
    await wrapper.find('.cs-form-actions .btn--primary').trigger('click');
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith('已建「周末看」并加入'));

    const created = await collectionService.list();
    expect(created).toHaveLength(1);
    expect(created[0].name).toBe('周末看');
    expect((await collectionService.itemsOf(created[0].id)).map((row) => row.title)).toEqual(['士兵突击']);
    await vi.waitFor(() => expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]));
    // 表单收起，回到列表态
    expect(wrapper.find('.cs-form').exists()).toBe(false);
  });

  it('target 为空（还没选出作品）时面板不炸，也不做判定', async () => {
    await store.create('周末看');
    const wrapper = await open(null, 1);
    expect(wrapper.findAll('.cs-item--on')).toHaveLength(0);
    expect(wrapper.text()).not.toContain('这个作品在');

    await wrapper.findAll('.cs-item')[0].trigger('click');
    await flushPromises();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(await collectionService.allItems()).toEqual([]);
  });
});
