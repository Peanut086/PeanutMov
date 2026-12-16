/**
 * B7 · UiContextMenu 原语（reka ContextMenu）
 *
 * 钉住可稳定驱动的行为（沿用 B5/B6 经验：happy-dom 里 reka 指针/键盘不可靠，选中走同步 click）：
 * 1. enabled=false（触屏）→ 透传插槽，不建任何 reka 节点，右键也不出菜单；
 * 2. 右键触发 → 按 `items` 渲染条目（label / danger / disabled / 分隔线）；
 * 3. 点选某条 → 外发其 id。
 *
 * Portal 走 reka 自家 Teleport：置成渲染 slot 的桩，浮层就地可查。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import UiContextMenu from '@/components/ui/UiContextMenu.vue';

const ITEMS = [
  { id: 'detail', label: '查看详情' },
  { id: 'download', label: '下载' },
  { id: 'remove', label: '删除这条记录', danger: true, separatorBefore: true },
  { id: 'off', label: '暂不可用', disabled: true },
];

const TELEPORT_STUB = { teleport: { template: '<div><slot /></div>' } };

function mountMenu(props: Record<string, unknown> = {}) {
  return mount(UiContextMenu, {
    props: { items: ITEMS, ...props },
    slots: { default: '<button class="anchor">行</button>' },
    global: { stubs: TELEPORT_STUB },
  });
}

async function open(wrapper: ReturnType<typeof mountMenu>): Promise<void> {
  const anchor = wrapper.get('.anchor');
  anchor.element.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }),
  );
  await flushPromises();
}

describe('UiContextMenu · 触屏透传', () => {
  it('enabled=false 时只有插槽，右键也不建浮层', async () => {
    const wrapper = mountMenu({ enabled: false });
    expect(wrapper.find('.anchor').exists()).toBe(true);
    expect(wrapper.find('[data-test="ui-context-menu"]').exists()).toBe(false);
    await open(wrapper);
    expect(wrapper.find('[data-test="ui-context-menu-item"]').exists()).toBe(false);
  });
});

describe('UiContextMenu · 展开与渲染', () => {
  it('右键后逐条渲染 label，含 danger 与禁用态', async () => {
    const wrapper = mountMenu();
    await open(wrapper);
    const items = wrapper.findAll('[data-test="ui-context-menu-item"]');
    expect(items.map((n) => n.text())).toEqual(['查看详情', '下载', '删除这条记录', '暂不可用']);
    expect(items[2]!.classes()).toContain('ui-context-menu__item--danger');
    expect(items[3]!.attributes('data-disabled')).toBeDefined();
  });

  it('点选某条 → 外发其 id', async () => {
    const wrapper = mountMenu();
    await open(wrapper);
    const items = wrapper.findAll('[data-test="ui-context-menu-item"]');
    await items[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('select')?.[0]?.[0]).toBe('download');
  });
});
