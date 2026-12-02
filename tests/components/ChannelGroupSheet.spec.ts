/**
 * EXT-06 P2-05：`ChannelGroupSheet.vue` 的组件级单测
 *
 * 验收报告 §3.2 P2-05 指出：分组上移/下移、空分组渲染、「清理失效排序项」按钮的可点性
 * 此前只有服务层用例（`tests/unit/channelPrefs.spec.ts`），组件把服务层结果接错、
 * 边界禁用写反都不会被发现。本文件补齐**表现层**这一段：断言的是「渲染出什么、
 * 点了之后调哪个服务、传什么参数」，服务层自身的规则不重复测。
 *
 * 与 `tests/components/ChannelGroupDelete.spec.ts` 的分工：那个文件只管 P3-19 的
 * 删除二次确认门（写库前必须过 `ui.confirm`），本文件不重复测删除确认。
 */
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 可在用例里调整的桩返回值（`countOrphans` 决定「清理失效排序项」按钮的可点性） */
const state = vi.hoisted(() => ({ orphans: 0 }));

const prefsMocks = vi.hoisted(() => ({
  countOrphans: vi.fn(async () => state.orphans),
  prune: vi.fn(async () => ({ removedOrders: 3, removedAssignments: 2 })),
  reorderGroups: vi.fn(async () => undefined),
  assign: vi.fn(async () => undefined),
  createGroup: vi.fn(async () => undefined),
  renameGroup: vi.fn(async () => undefined),
  removeGroup: vi.fn(async () => undefined),
}));

vi.mock('@/services/channelPrefsService', () => ({
  channelPrefsService: prefsMocks,
}));

import ChannelGroupSheet from '@/components/live/ChannelGroupSheet.vue';
import { LIVE_GROUP_MAX } from '@/shared/constants';
import type { ChannelGroupDef, ChannelPrefs } from '@/types';

const CHANNEL_KEY = 'id:cctv1';

function prefsOf(
  groups: ChannelGroupDef[],
  assignments: Record<string, string> = {},
): ChannelPrefs {
  return { liveSourceId: 'live-1', groups, assignments, orders: {}, updatedAt: 1 };
}

/** 三个分组的常规态：g-1 已收录当前频道，g-3 是空分组 */
const THREE_GROUPS = prefsOf(
  [
    { id: 'g-1', name: '收藏', order: 0, createdAt: 1 },
    { id: 'g-2', name: '体育', order: 1, createdAt: 1 },
    { id: 'g-3', name: '空组', order: 2, createdAt: 1 },
  ],
  { [CHANNEL_KEY]: 'g-1', 'id:hunan': 'g-1', 'id:cctv2': 'g-2' },
);

function mountSheet(prefs: ChannelPrefs | null = THREE_GROUPS): VueWrapper {
  return mount(ChannelGroupSheet, {
    props: {
      modelValue: true,
      liveSourceId: 'live-1',
      prefs,
      channelKey: CHANNEL_KEY,
      channelName: 'CCTV-1 综合',
      channelKeys: [CHANNEL_KEY, 'id:hunan', 'id:cctv2'],
    },
    global: {
      stubs: {
        BottomSheet: { props: ['modelValue', 'title'], template: '<div class="sheet"><slot /></div>' },
        LoadingSpinner: true,
      },
    },
  });
}

/** 每行两个 `.groups__move`：偶数下标 = 上移，奇数下标 = 下移 */
function moveButtons(wrapper: VueWrapper, rowIndex: number) {
  const all = wrapper.findAll('.groups__move');
  return { up: all[rowIndex * 2]!, down: all[rowIndex * 2 + 1]! };
}

async function click(target: ReturnType<typeof moveButtons>['up']) {
  await target.trigger('click');
  await flushPromises();
}

beforeEach(() => {
  setActivePinia(createPinia());
  state.orphans = 0;
  vi.clearAllMocks();
});

describe('P2-05：分组渲染', () => {
  it('空分组仍然出一行，计数显示 0（不会被当成「没有分组」吞掉）', async () => {
    const wrapper = mountSheet();
    await flushPromises();

    expect(wrapper.findAll('.groups__row')).toHaveLength(3);
    const emptyRow = wrapper.findAll('.groups__row')[2]!;
    expect(emptyRow.find('.groups__name span').text()).toBe('空组');
    expect(emptyRow.find('.groups__count').text()).toBe('0');
    // 空分组也必须能点（点名字 = 把当前频道分配进去），否则用户无法用「从源分组添加频道」这条路
    expect(emptyRow.find('.groups__name').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });

  it('完全没有分组时给空态文案，且仍保留新建入口', async () => {
    const wrapper = mountSheet(prefsOf([]));
    await flushPromises();

    expect(wrapper.find('.groups__empty').exists()).toBe(true);
    expect(wrapper.findAll('.groups__row')).toHaveLength(0);
    expect(wrapper.find('.groups__create').exists()).toBe(true);
    wrapper.unmount();
  });

  it('当前频道所在的分组标为选中态，未归属时不渲染「移出自定义分组」', async () => {
    const wrapper = mountSheet();
    await flushPromises();

    const rows = wrapper.findAll('.groups__row');
    expect(rows[0]!.find('.groups__name').classes()).toContain('groups__name--on');
    expect(rows[0]!.find('.groups__name').attributes('aria-pressed')).toBe('true');
    expect(rows[2]!.find('.groups__name').attributes('aria-pressed')).toBe('false');
    expect(wrapper.find('.groups__leave').exists()).toBe(true);
    wrapper.unmount();

    const unassigned = mountSheet(prefsOf([{ id: 'g-1', name: '收藏', order: 0, createdAt: 1 }], {}));
    await flushPromises();
    expect(unassigned.find('.groups__leave').exists()).toBe(false);
    unassigned.unmount();
  });

  it('达到分组上限（20）后禁止再建，并把原因说在提示里', async () => {
    const many = prefsOf(
      Array.from({ length: LIVE_GROUP_MAX }, (_, i) => ({
        id: `g-${i}`,
        name: `组${i}`,
        order: i,
        createdAt: 1,
      })),
    );
    const wrapper = mountSheet(many);
    await flushPromises();

    expect(wrapper.find('.groups__input').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.groups__create-btn').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.groups__hint').text()).toContain('已达分组上限');
    wrapper.unmount();
  });
});

describe('P2-05：分组上移/下移（REV-22 的组件接线）', () => {
  it('第二行点「上移」→ reorderGroups 收到整表新顺序', async () => {
    const wrapper = mountSheet();
    await flushPromises();

    await click(moveButtons(wrapper, 1).up);

    expect(prefsMocks.reorderGroups).toHaveBeenCalledTimes(1);
    expect(prefsMocks.reorderGroups).toHaveBeenCalledWith('live-1', ['g-2', 'g-1', 'g-3']);
    expect(wrapper.emitted('changed')).toBeTruthy();
    wrapper.unmount();
  });

  it('第二行点「下移」→ 与后一行交换，同样是整表覆盖', async () => {
    const wrapper = mountSheet();
    await flushPromises();

    await click(moveButtons(wrapper, 1).down);

    expect(prefsMocks.reorderGroups).toHaveBeenCalledWith('live-1', ['g-1', 'g-3', 'g-2']);
    wrapper.unmount();
  });

  it('首行「上移」与末行「下移」禁用，越界不会发出请求', async () => {
    const wrapper = mountSheet();
    await flushPromises();

    expect(moveButtons(wrapper, 0).up.attributes('disabled')).toBeDefined();
    expect(moveButtons(wrapper, 2).down.attributes('disabled')).toBeDefined();
    expect(moveButtons(wrapper, 0).down.attributes('disabled')).toBeUndefined();
    expect(moveButtons(wrapper, 2).up.attributes('disabled')).toBeUndefined();

    await click(moveButtons(wrapper, 0).up);
    await click(moveButtons(wrapper, 2).down);
    expect(prefsMocks.reorderGroups).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('P2-05：失效排序项（orphan）按钮', () => {
  it('计数为 0 时按钮禁用并标出 (0)，点了不会调 prune', async () => {
    state.orphans = 0;
    const wrapper = mountSheet();
    await flushPromises();

    const btn = wrapper.find('.groups__prune');
    expect(btn.text()).toContain('清理失效排序项（0）');
    expect(btn.attributes('disabled')).toBeDefined();

    await click(btn);
    expect(prefsMocks.prune).not.toHaveBeenCalled();
    expect(wrapper.find('.groups__notice').exists()).toBe(false);
    wrapper.unmount();
  });

  it('计数 > 0 时可点：按当前频道键集合清理，并回报清理条数', async () => {
    state.orphans = 4;
    const wrapper = mountSheet();
    await flushPromises();

    expect(prefsMocks.countOrphans).toHaveBeenCalledWith('live-1', [
      CHANNEL_KEY,
      'id:hunan',
      'id:cctv2',
    ]);
    const btn = wrapper.find('.groups__prune');
    expect(btn.text()).toContain('清理失效排序项（4）');
    expect(btn.attributes('disabled')).toBeUndefined();

    await click(btn);

    expect(prefsMocks.prune).toHaveBeenCalledWith('live-1', [CHANNEL_KEY, 'id:hunan', 'id:cctv2']);
    // 3 条排序项 + 2 条归属项
    expect(wrapper.find('.groups__notice').text()).toBe('已清理 5 项失效记录');
    expect(wrapper.emitted('changed')).toBeTruthy();
    // 清理后重新统计（本桩仍返回 4，真实场景由服务层返回新计数）
    expect(prefsMocks.countOrphans).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it('统计失败不炸界面：按钮落回禁用态', async () => {
    prefsMocks.countOrphans.mockRejectedValueOnce(new Error('读库失败'));
    const wrapper = mountSheet();
    await flushPromises();

    const btn = wrapper.find('.groups__prune');
    expect(btn.text()).toContain('清理失效排序项（0）');
    expect(btn.attributes('disabled')).toBeDefined();
    expect(wrapper.find('.groups__error').exists()).toBe(false);
    wrapper.unmount();
  });
});
