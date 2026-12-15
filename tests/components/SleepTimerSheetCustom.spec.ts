/**
 * B3 · SleepTimerSheet 自定义时长接入（UiNumberField）
 *
 * 这一档是纯增量：预设 chip（15/30/45/60/90）与「播完本集」必须原样留着（回归护栏），
 * 新增的只是"档之外任意分钟"的入口，且仍走 emit('minutes') 交给 useSleepTimer.setMinutes，
 * 不给睡眠时长立第二个主人。断言三件事：
 * 1. 空值时「定时」按钮禁用，取到 ≥1 才可用；
 * 2. 取值后点「定时」外发 minutes(N) 并关面板；
 * 3. 预设档与「播完本集」未被挤掉。
 *
 * `BottomSheet` 用透传桩替掉（teleport + 进出场动画与这里无关）。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SleepTimerSheet from '@/components/player/SleepTimerSheet.vue';
import UiNumberField from '@/components/ui/UiNumberField.vue';
import { SLEEP_TIMER_MAX_MINUTES, SLEEP_TIMER_MINUTES } from '@/composables/useSleepTimer';

const SHEET_STUB = {
  props: ['modelValue', 'title'],
  template: '<div class="sheet"><slot /></div>',
};

function mountSheet() {
  return mount(SleepTimerSheet, {
    props: { modelValue: true, choice: null, remainingSec: 0 },
    global: { stubs: { BottomSheet: SHEET_STUB } },
  });
}

describe('SleepTimerSheet · 自定义时长', () => {
  it('渲染自定义行，预设档与「播完本集」原样保留', () => {
    const wrapper = mountSheet();
    expect(wrapper.find('[data-test="sleep-custom-field"]').exists()).toBe(true);
    expect(wrapper.text()).toContain(`${SLEEP_TIMER_MAX_MINUTES}`);
    // 预设 chip 数量不减少，「播完本集」仍在
    expect(wrapper.findAll('.sleep-chip').length).toBeGreaterThanOrEqual(SLEEP_TIMER_MINUTES.length);
    expect(wrapper.text()).toContain('播完本集');
  });

  it('空值禁用「定时」，取到 ≥1 分钟后可用', async () => {
    const wrapper = mountSheet();
    const apply = wrapper.get('[data-test="sleep-custom-apply"]');
    expect(apply.attributes('disabled')).toBeDefined();

    wrapper.getComponent(UiNumberField).vm.$emit('update:modelValue', 25);
    await flushPromises();
    expect(wrapper.get('[data-test="sleep-custom-apply"]').attributes('disabled')).toBeUndefined();
  });

  it('取值后点「定时」外发 minutes(N) 并关面板', async () => {
    const wrapper = mountSheet();
    wrapper.getComponent(UiNumberField).vm.$emit('update:modelValue', 42);
    await flushPromises();
    await wrapper.get('[data-test="sleep-custom-apply"]').trigger('click');

    expect(wrapper.emitted('minutes')?.[0]?.[0]).toBe(42);
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toBe(false);
  });
});
