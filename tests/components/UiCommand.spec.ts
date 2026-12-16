/**
 * B6 · UiCommand 原语（reka Dialog + Combobox 组合）
 *
 * 钉住可稳定驱动的四类行为（happy-dom 里 reka 的指针/键盘捕获与 await-nextTick 均不可靠，
 * 沿用 B5 经验：选中走同步 click，键盘留浏览器实测）：
 * 1. 收起（open=false）：整块浮层不在场（Dialog 关闭即卸载子树）；
 * 2. 展开：逐组逐条按消费者给的 `groups` 渲染（label/hint/disabled），输入框反映受控 query；
 * 3. 点选某条 → 外发该 id（ComboboxRoot 选中即上报）；
 * 4. 消费者没给任何条目时出占位文案。
 *
 * Dialog 的 Portal 走 reka 自家 Teleport：置成渲染 slot 的桩，浮层就地可查。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import UiCommand from '@/components/ui/UiCommand.vue';

const GROUPS = [
  {
    label: '导航',
    items: [
      { id: 'route:a', label: '页面 A' },
      { id: 'route:b', label: '页面 B', hint: '/b' },
      { id: 'route:c', label: '页面 C', disabled: true },
    ],
  },
  { label: '片库', items: [{ id: 'work:1', label: '某部作品' }] },
];

const TELEPORT_STUB = { teleport: { template: '<div><slot /></div>' } };

function mountCommand(props: Record<string, unknown> = {}) {
  return mount(UiCommand, {
    props: { open: true, groups: GROUPS, query: '', ...props },
    global: { stubs: TELEPORT_STUB },
  });
}

describe('UiCommand · 收起态', () => {
  it('open=false 时浮层不在场', () => {
    const wrapper = mountCommand({ open: false });
    expect(wrapper.find('[data-test="ui-command"]').exists()).toBe(false);
  });
});

describe('UiCommand · 展开与渲染', () => {
  it('按 groups 渲染分组标题与逐条命令，含 hint 与禁用态', () => {
    const wrapper = mountCommand();
    expect(wrapper.text()).toContain('导航');
    expect(wrapper.text()).toContain('片库');

    const items = wrapper.findAll('[data-test="ui-command-item"]');
    expect(items).toHaveLength(4);
    expect(items.map((n) => n.text())).toEqual(['页面 A', '页面 B/b', '页面 C', '某部作品']);
    // 禁用项带 reka 的禁用属性
    expect(items[2]!.attributes('data-disabled')).toBeDefined();
  });

  it('受控 query 落到输入框，占位可读', () => {
    const wrapper = mountCommand({ query: '士兵' });
    const input = wrapper.get('[data-test="ui-command-input"]').element as HTMLInputElement;
    expect(input.value).toBe('士兵');
    expect(input.getAttribute('aria-label')).toBe('命令面板');
  });

  it('无任何条目时出占位文案', () => {
    const wrapper = mountCommand({ groups: [] });
    expect(wrapper.text()).toContain('没有匹配的命令');
  });
});

describe('UiCommand · 选中', () => {
  it('点选某条 → 外发其 id', async () => {
    const wrapper = mountCommand();
    const items = wrapper.findAll('[data-test="ui-command-item"]');
    await items[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('select')?.[0]?.[0]).toBe('route:b');
  });
});
