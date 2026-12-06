import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import MetaOverrideSheet from '@/components/media/MetaOverrideSheet.vue';
import MergeSourcesSheet from '@/components/media/MergeSourcesSheet.vue';
import type { Episode, MediaOverlay } from '@/types';

/**
 * B9 两个弹层的界面契约
 *
 * 组件是纯视图（不碰服务、不写 kv），所以这里断言的是**抛出去的事件**和**打开时回填的初值**，
 * 落库正确性另有 `mediaOverlay.spec.ts` / `mediaMerge.spec.ts`。四件事最要紧：
 * 1. 草稿只在「打开」这一刻以库里当前值重建——重开拿到的是最新值，不是上一次的残留；
 * 2. 删掉的分集名要显式送空串：服务侧是合并语义，缺键等于「不动」，会删不掉；
 * 3. 合并目标送 `root`（组内未投影的原名），提示才用 `label`，写反了合并静默不生效；
 * 4. 三种拆法（拆单条 / 拆整组 / 拆回自己）各走各的事件，语义不能混。
 *
 * 挂载一律「先关后开」，跟详情页里常驻渲染 + `v-model` 翻真的用法一致（`FilterSheet` 同节奏）。
 */

function episode(number: number, title: string): Episode {
  return {
    id: `demo:m1:0:${number}`,
    mediaId: 'demo:m1',
    sourceId: 'demo',
    lineId: 'demo:m1:0',
    number,
    title,
    durationSec: null,
    subtitles: [],
    updatedAt: 0,
  } as Episode;
}

const EPISODES = [episode(1, '原著第一集'), episode(2, '原著第二集')];

/** BottomSheet 的拖拽手感用 useHaptic（内部取设置 store），挂载前要有活动 pinia */
beforeEach(() => {
  setActivePinia(createPinia());
});

/** 按可见文案取按钮（CSS 选择器匹配不了文本，仓库里没有 :has-text） */
function btnByText(wrapper: VueWrapper, text: string) {
  const found = wrapper.findAll('button').find((b) => b.text() === text);
  if (!found) throw new Error(`找不到按钮：${text}`);
  return found;
}

async function openSheet(wrapper: VueWrapper): Promise<VueWrapper> {
  await wrapper.setProps({ modelValue: true });
  await flushPromises();
  return wrapper;
}

describe('MetaOverrideSheet', () => {
  async function mountMeta(overlay: MediaOverlay | null = null) {
    const wrapper = mount(MetaOverrideSheet, {
      props: { modelValue: false, originalTitle: '琅琊榜 2015', overlay, episodes: EPISODES },
      global: { stubs: { Teleport: true } },
    });
    return openSheet(wrapper);
  }

  it('打开时回填当前覆盖值，占位是源侧原名', async () => {
    const wrapper = await mountMeta({ title: '我自己起的名字', poster: 'https://x/p.jpg' });
    const inputs = wrapper.findAll('input');
    expect((inputs[0]!.element as HTMLInputElement).value).toBe('我自己起的名字');
    expect(inputs[0]!.attributes('placeholder')).toBe('琅琊榜 2015');
    expect((inputs[1]!.element as HTMLInputElement).value).toBe('https://x/p.jpg');
    expect(wrapper.text()).toContain('源侧原名：琅琊榜 2015');
  });

  it('重开时以库里的当前值重建草稿，拿不到上一次的残留', async () => {
    const wrapper = mount(MetaOverrideSheet, {
      props: { modelValue: false, originalTitle: '琅琊榜', overlay: null, episodes: EPISODES },
      global: { stubs: { Teleport: true } },
    });
    await openSheet(wrapper);
    await wrapper.find('input[aria-label="自定义片名"]').setValue('上一次没保存的名字');
    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ modelValue: true, overlay: { title: '别处改过的名字' } });
    await flushPromises();
    expect((wrapper.find('input[aria-label="自定义片名"]').element as HTMLInputElement).value).toBe(
      '别处改过的名字',
    );
  });

  it('没自定义过时「还原」不可点，避免空操作也提示', async () => {
    const wrapper = await mountMeta(null);
    expect(btnByText(wrapper, '还原').attributes('disabled')).toBeDefined();
  });

  it('添加分集名要同时选中集号与名称，添加后源侧原集名仍在提示位', async () => {
    const wrapper = await mountMeta();
    const add = btnByText(wrapper, '添加');
    expect(add.attributes('disabled')).toBeDefined();

    await wrapper.find('select').setValue('2');
    await wrapper.find('input[aria-label="自定义分集名"]').setValue('我的第二集');
    expect(add.attributes('disabled')).toBeUndefined();
    await add.trigger('click');

    const rows = wrapper.findAll('.meta-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text()).toContain('第 2 集');
    expect(rows[0]!.text()).toContain('原著第二集');
    expect(rows[0]!.text()).toContain('我的第二集');
  });

  it('保存送全量快照，被删掉的集号送空串（合并语义下这是唯一能删除的写法）', async () => {
    const wrapper = await mountMeta({ title: '旧名', episodeNames: { '1': '一', '2': '二' } });

    await wrapper.find('input[aria-label="自定义片名"]').setValue('新名');
    await wrapper.find('button[aria-label="删除第 1 集的自定义名称"]').trigger('click');
    await btnByText(wrapper, '保存').trigger('click');

    expect(wrapper.emitted('save')?.[0]?.[0]).toEqual({
      title: '新名',
      poster: '',
      episodeNames: { '1': '', '2': '二' },
    });
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toBe(false);
  });

  it('还原只抛事件，不顺手写一份空 patch', async () => {
    const wrapper = await mountMeta({ title: '旧名' });
    await btnByText(wrapper, '还原').trigger('click');
    expect(wrapper.emitted('reset')).toHaveLength(1);
    expect(wrapper.emitted('save')).toBeUndefined();
  });
});

describe('MergeSourcesSheet', () => {
  const CANDIDATES = [
    { root: '琅琊榜', label: '琅琊榜 2015', year: 2015, itemCount: 6 },
    { root: '风起长林', label: '我自己起的名字', year: 2017, itemCount: 2 },
  ];

  async function mountMerge(overrides: Record<string, unknown> = {}) {
    const wrapper = mount(MergeSourcesSheet, {
      props: {
        modelValue: false,
        currentTitle: '白鹿原 2019',
        candidates: CANDIDATES,
        sameRootSiblings: [] as Array<{ label: string; year: number | null }>,
        members: [] as string[],
        foldedInto: null as string | null,
        ...overrides,
      },
      global: { stubs: { Teleport: true } },
    });
    return openSheet(wrapper);
  }

  it('候选按来源数多的在前，并入时送的是 root 不是显示名', async () => {
    const wrapper = await mountMerge();
    const rows = wrapper.findAll('.merge-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain('琅琊榜 2015');
    expect(rows[0]!.text()).toContain('6 条来源');
    // 第二张卡显示的是自定义片名，落库仍然要送组内原名
    expect(rows[1]!.text()).toContain('我自己起的名字');

    await btnByText(wrapper, '并入').trigger('click');
    expect(wrapper.emitted('merge')?.[0]?.[0]).toMatchObject({ root: '琅琊榜', label: '琅琊榜 2015' });
  });

  it('候选为空时给出可走的替代路径（按片名合并）', async () => {
    const wrapper = await mountMerge({ candidates: [] });
    expect(wrapper.text()).toContain('当前结果里没有其它作品可并');
    expect(wrapper.findAll('button').some((b) => b.text() === '按片名合并…')).toBe(true);
  });

  it('手输目标 root 与 label 同值且已去空白，空输入不给提交', async () => {
    const wrapper = await mountMerge({ candidates: [] });
    await wrapper.find('.merge-block__wide').trigger('click');
    const submit = btnByText(wrapper, '并入');
    expect(submit.attributes('disabled')).toBeDefined();

    await wrapper.find('input[aria-label="目标作品片名"]').setValue('  静默声 2020  ');
    await submit.trigger('click');
    expect(wrapper.emitted('merge')?.[0]?.[0]).toMatchObject({ root: '静默声 2020', label: '静默声 2020' });
    // 提交后收起手输区：留着会让下一次点「并入」把上一个片名再提交一遍
    expect(wrapper.find('input[aria-label="目标作品片名"]').exists()).toBe(false);
  });

  it('重开时手输区归零，上次的输入不会变成下次的合并目标', async () => {
    const wrapper = await mountMerge({ candidates: [] });
    await wrapper.find('.merge-block__wide').trigger('click');
    await wrapper.find('input[aria-label="目标作品片名"]').setValue('没点并入的片名');
    await wrapper.setProps({ modelValue: false });
    await openSheet(wrapper);
    expect(wrapper.find('input[aria-label="目标作品片名"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('按片名合并…');
    // 光收起手输区不算归零：再展开时残留值会直接变成下一次并进去的目标
    await wrapper.find('.merge-block__wide').trigger('click');
    const input = wrapper.find('input[aria-label="目标作品片名"]');
    expect((input.element as HTMLInputElement).value).toBe('');
  });

  it('成员行拆单条、整组取消、已并入拆回独立，各走各的事件', async () => {
    const wrapper = await mountMerge({ members: ['伪装者'], foldedInto: '琅琊榜' });

    await btnByText(wrapper, '拆出').trigger('click');
    await btnByText(wrapper, '取消整组合并').trigger('click');
    await btnByText(wrapper, '拆回独立').trigger('click');

    expect(wrapper.emitted('split')?.[0]).toEqual(['伪装者']);
    expect(wrapper.emitted('split-class')).toHaveLength(1);
    expect(wrapper.emitted('unsplit')).toHaveLength(1);
  });

  it('busy 期间所有写操作禁用，避免双击并发写同一条边', async () => {
    const wrapper = await mountMerge({ members: ['伪装者'], foldedInto: '琅琊榜', busy: true });
    const writers = wrapper
      .findAll('button')
      .filter((b) => ['并入', '拆出', '拆回独立', '取消整组合并'].includes(b.text()));
    // 2 个并入候选 + 拆出 + 拆回独立 + 取消整组
    expect(writers).toHaveLength(5);
    expect(writers.every((b) => b.attributes('disabled') !== undefined)).toBe(true);
  });

  it('#88 同根写法只读列出：卡看得见，但弹层不给它任何合并动作', async () => {
    const wrapper = await mountMerge({ sameRootSiblings: [{ label: '归并丁 第二季', year: null }] });
    const rows = wrapper.findAll('.merge-row');
    // 2 个候选 + 1 个同根兄弟行；兄弟行排在「并入到」之前，因为它解释的是"为什么候选里没有它"
    expect(rows).toHaveLength(3);
    expect(rows[0]!.text()).toContain('归并丁 第二季');
    expect(rows[0]!.text()).toContain('已算同一作品');
    expect(wrapper.text()).toContain('这层分组是刻意的');
    // 闸门：兄弟行里没有按钮。删掉这个约束，下一次就会有人给它加个"并入"，
    // 而点了必然只弹提示（根相同，`merge` 拒写边）——那正是 #88 的现场。
    expect(rows[0]!.findAll('button')).toHaveLength(0);
    expect(wrapper.findAll('button').filter((b) => b.text() === '并入')).toHaveLength(2);
  });

  it('#88 没有同根兄弟卡时整块不渲染，避免空标题占位', async () => {
    const wrapper = await mountMerge();
    expect(wrapper.text()).not.toContain('同一部作品的其它卡片');
  });

  it('#88 手输区不再拿当前片名当示例，改为说明"当前作品是哪一部"', async () => {
    const wrapper = await mountMerge();
    await wrapper.find('.merge-block__wide').trigger('click');
    const input = wrapper.find('input[aria-label="目标作品片名"]');
    // 旧写法是 `目标片名，例如：${currentTitle}`——举的例子就是本片自己，填进去必定不生效
    expect(input.attributes('placeholder')).toBe('另一部作品的片名');
    expect(wrapper.text()).toContain('当前作品：白鹿原 2019');
  });
});
