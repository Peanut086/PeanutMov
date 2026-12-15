/**
 * B3 · UiNumberField 本体（reka-ui NumberField 原语 + 令牌样式）
 *
 * 双端「小范围精确取值」控件，本用例钉住可稳定驱动的四类行为：
 * 1. 键盘 ↑↓ 步进 + PageUp（×step10）/ Home / End——Web 桌面可达，走的正是 −/+ 按钮共用的
 *    rootContext.handleIncrease/Decrease 同一条逻辑；
 * 2. 边界钳制——顶到 min/max 再推不外溢，越界输入失焦回退到最近合法值；
 * 3. 小数步进（step=0.1）不带浮点毛刺（0.3+0.1=0.30000000000000004），清空失焦对外为 null；
 * 4. 到界自动禁用对应 −/+ 按钮，disabled / readonly 态键盘不外发。
 *
 * 覆盖不到的部分（如实标注，不留假绿）：−/+ 触点的按下即步进、400ms 起每 60ms 长按连发、
 * 卸载清连发定时器，全在 reka `usePressedHold` 内部，靠 `@vueuse` 的 `useEventListener` 绑到
 * Primitive 元素 ref 上——该 ref 在 happy-dom 里不解析，合成 PointerEvent 打不动。组件在真实
 * 浏览器/WebView 下生效，这部分随装包批次的真机验收覆盖（键盘路径已验证同一 increment/decrease 逻辑）。
 *
 * 用 v-model 宿主承接，钳制/步进的累计值直接读 `vm.value`（静态 props 受控不回写）。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';

import UiNumberField from '@/components/ui/UiNumberField.vue';

const Parent = defineComponent({
  components: { UiNumberField },
  props: {
    initial: { default: null },
    min: { default: undefined },
    max: { default: undefined },
    step: { default: 1 },
    label: { default: '数量' },
    unit: { default: '' },
    disabled: { default: false },
    readonly: { default: false },
  },
  setup(props) {
    const value = ref<number | null>(props.initial ?? null);
    return { value, props };
  },
  template:
    '<UiNumberField v-model="value" :min="min" :max="max" :step="step" :label="label" :unit="unit" ' +
    ':disabled="disabled" :readonly="readonly" />',
});

const mounted: ReturnType<typeof mount>[] = [];

function mountField(props: Record<string, unknown>) {
  const host = mount(Parent, { props });
  mounted.push(host);
  return host;
}

function fieldValue(host: ReturnType<typeof mount>): number | null {
  return (host.vm as unknown as { value: number | null }).value;
}

function inputEl(host: ReturnType<typeof mount>): HTMLInputElement {
  return host.get('[data-test="nf-input"]').element as HTMLInputElement;
}

function child(host: ReturnType<typeof mount>) {
  return host.getComponent(UiNumberField);
}

async function keydown(host: ReturnType<typeof mount>, key: string): Promise<void> {
  await host.get('[data-test="nf-input"]').trigger('keydown', { key });
  await flushPromises();
}

/** 模拟「在输入框里打字后失焦」：直接改 value 派发 input，再派发 blur 让 reka 提交钳制 */
async function typeAndBlur(host: ReturnType<typeof mount>, raw: string): Promise<void> {
  const input = inputEl(host);
  input.value = raw;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
  input.dispatchEvent(new Event('blur', { bubbles: true }));
  await flushPromises();
}

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UiNumberField · 键盘步进与钳制', () => {
  it('↑↓ 按 step 增减并回写宿主', async () => {
    const host = mountField({ initial: 50, min: 0, max: 100 });
    await keydown(host, 'ArrowUp');
    expect(fieldValue(host)).toBe(51);
    await keydown(host, 'ArrowDown');
    await keydown(host, 'ArrowDown');
    expect(fieldValue(host)).toBe(49);
  });

  it('PageUp 一次走 10 个步长', async () => {
    const host = mountField({ initial: 10, min: 0, max: 100, step: 5 });
    await keydown(host, 'PageUp');
    expect(fieldValue(host)).toBe(60);
  });

  it('顶到 max 再往上推不外溢，Home 落 min 再往下推不越界', async () => {
    const host = mountField({ initial: 98, min: 0, max: 100 });
    await keydown(host, 'ArrowUp');
    await keydown(host, 'ArrowUp');
    await keydown(host, 'ArrowUp');
    expect(fieldValue(host)).toBe(100);

    await keydown(host, 'Home');
    expect(fieldValue(host)).toBe(0);
    await keydown(host, 'ArrowDown');
    expect(fieldValue(host)).toBe(0);
  });

  it('小数步进（0.1）不带浮点毛刺', async () => {
    const host = mountField({ initial: 0.3, min: 0, max: 1, step: 0.1 });
    await keydown(host, 'ArrowUp');
    expect(fieldValue(host)).toBe(0.4);
    expect(inputEl(host).value).toBe('0.4');
  });
});

describe('UiNumberField · 输入提交与非法回退', () => {
  it('越界输入失焦钳制回最近合法值', async () => {
    const host = mountField({ initial: 10, min: 0, max: 100 });
    await typeAndBlur(host, '999');
    expect(fieldValue(host)).toBe(100);
    expect(inputEl(host).value).toBe('100');
  });

  it('清空失焦对外为 null', async () => {
    const host = mountField({ initial: 30, min: 0, max: 100 });
    await typeAndBlur(host, '');
    expect(fieldValue(host)).toBeNull();
  });
});

describe('UiNumberField · 边界禁用与只读/禁用门', () => {
  it('到 max 禁「+」、到 min 禁「−」，中段两端都可用', () => {
    const top = mountField({ initial: 100, min: 0, max: 100 });
    expect(top.get('[data-test="nf-increment"]').attributes('disabled')).toBeDefined();
    expect(top.get('[data-test="nf-decrement"]').attributes('disabled')).toBeUndefined();

    const bottom = mountField({ initial: 0, min: 0, max: 100 });
    expect(bottom.get('[data-test="nf-decrement"]').attributes('disabled')).toBeDefined();
    expect(bottom.get('[data-test="nf-increment"]').attributes('disabled')).toBeUndefined();

    const mid = mountField({ initial: 50, min: 0, max: 100 });
    expect(mid.get('[data-test="nf-increment"]').attributes('disabled')).toBeUndefined();
    expect(mid.get('[data-test="nf-decrement"]').attributes('disabled')).toBeUndefined();
  });

  it('disabled：根类名标记，键盘不外发', async () => {
    const host = mountField({ initial: 40, min: 0, max: 100, disabled: true });
    expect(host.get('.ui-number-field').classes()).toContain('ui-number-field--disabled');
    await keydown(host, 'ArrowUp');
    expect(child(host).emitted('update:modelValue')).toBeUndefined();
  });

  it('readonly：输入框只读，键盘步进不外发', async () => {
    const host = mountField({ initial: 40, min: 0, max: 100, readonly: true });
    expect(inputEl(host).hasAttribute('readonly')).toBe(true);
    await keydown(host, 'ArrowUp');
    expect(child(host).emitted('update:modelValue')).toBeUndefined();
  });
});

describe('UiNumberField · 呈现契约', () => {
  it('单位后缀渲染、输入框带 aria 标签与 spinbutton 角色、−/+ 有可读名', () => {
    const host = mountField({ initial: 5, min: 0, max: 180, unit: '分钟' });
    expect(host.text()).toContain('分钟');
    const input = inputEl(host);
    expect(input.getAttribute('aria-label')).toBe('数量');
    expect(input.getAttribute('role')).toBe('spinbutton');
    expect(host.get('[data-test="nf-increment"]').attributes('aria-label')).toBe('增加');
    expect(host.get('[data-test="nf-decrement"]').attributes('aria-label')).toBe('减少');
  });
});
