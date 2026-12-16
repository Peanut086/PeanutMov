/**
 * B5 · UiSelect 本体（reka-ui Select 原语 + 令牌样式）
 *
 * 钉住可稳定驱动的四类行为（happy-dom 里 reka 的指针/滚动捕获与 await-nextTick 的
 * 键盘选中均不可靠，改用等价且同步可驱动的 click 走同一条 onSelect）：
 * 1. 收起态：trigger 渲染 role=combobox + aria-label，未展开时浮层不在场；
 * 2. 展开（defaultOpen）：role=listbox 与逐条 role=option，文案取自 label；
 * 3. click 选中某项 → 外发 update:modelValue 且浮层收起（reka 选完即关）；
 * 4. disabled 项带禁用态、#trigger 插槽可覆写收起态呈现。
 *
 * Portal 到 body 的浮层用 `teleport` 桩就地渲染，便于查询。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import UiSelect from '@/components/ui/UiSelect.vue';

const OPTIONS = [
  { value: 'a', label: '线路 A' },
  { value: 'b', label: '线路 B' },
  { value: 'c', label: '线路 C', disabled: true },
];

const TELEPORT_STUB = { teleport: { template: '<div><slot /></div>' } };

function mountSelect(props: Record<string, unknown> = {}) {
  return mount(UiSelect, {
    props: { modelValue: null, options: OPTIONS, label: '播放线路', ...props },
    global: { stubs: TELEPORT_STUB },
  });
}

describe('UiSelect · 收起态', () => {
  it('trigger 为 combobox、带可读名，未展开时浮层不在场', () => {
    const wrapper = mountSelect({ modelValue: 'a' });
    const trigger = wrapper.get('[data-test="ui-select-trigger"]');
    expect(trigger.attributes('role')).toBe('combobox');
    expect(trigger.attributes('aria-label')).toBe('播放线路');
    expect(wrapper.find('[data-test="ui-select-content"]').exists()).toBe(false);
  });

  it('缺省收起态呈现选中项文案；#trigger 插槽可覆写', () => {
    const plain = mountSelect({ modelValue: 'a' });
    expect(plain.text()).toContain('线路 A');

    const slotted = mount(UiSelect, {
      props: { modelValue: 'a', options: OPTIONS, label: '播放线路' },
      slots: { trigger: '<span class="custom-trig">线路：自定义</span>' },
      global: { stubs: TELEPORT_STUB },
    });
    expect(slotted.find('.custom-trig').exists()).toBe(true);
    expect(slotted.text()).toContain('线路：自定义');
  });
});

describe('UiSelect · 展开与选中', () => {
  it('defaultOpen 渲染 listbox 与逐条 option，文案取 label', () => {
    const wrapper = mountSelect({ defaultOpen: true });
    expect(wrapper.get('[data-test="ui-select-content"]').attributes('role')).toBe('listbox');
    const items = wrapper.findAll('[data-test="ui-select-item"]');
    expect(items).toHaveLength(3);
    expect(items.map((n) => n.text())).toEqual(['线路 A', '线路 B', '线路 C']);
    expect(items[0]!.attributes('role')).toBe('option');
  });

  it('选中某项 → 外发该值并收起浮层', async () => {
    const wrapper = mountSelect({ defaultOpen: true, modelValue: 'a' });
    const items = wrapper.findAll('[data-test="ui-select-item"]');
    // 键盘 Enter 在 happy-dom 里会因 reka 的 await nextTick 令事件 target 归 null；
    // 同步 click（detail===0 视作 virtual click）走同一条 onSelect 逻辑，等价可驱动。
    await items[1]!.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toBe('b');
    expect(wrapper.find('[data-test="ui-select-content"]').exists()).toBe(false);
  });

  it('disabled 项带禁用态', () => {
    const wrapper = mountSelect({ defaultOpen: true });
    const disabledItem = wrapper.findAll('[data-test="ui-select-item"]')[2]!;
    expect(disabledItem.attributes('data-disabled')).toBeDefined();
    expect(disabledItem.attributes('aria-disabled')).toBe('true');
  });
});
