/**
 * P-J · 弹幕样式面板的三条出口 + 观感六项的单一主人
 *
 * 这块板升级前是全站唯一关不掉的浮层：组件里零按钮零 emit，`danmakuStylePanelOpen`
 * 只有置 true 的写入，只能靠锁屏或离开页面摆脱。设计稿 R2「每张都能关」要求
 * ✕ / Esc / 点外部三条齐备；红线 4 要求字号等六项只有一处能写。
 * 面板挂在 `.pl-picture` 内（父级 overflow:hidden），画面外的点击与 Esc 到不了它身上，
 * 所以出口监听必须挂在 document 上——这几条用例钉的就是这个。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DanmakuSettingsSheet from '@/components/player/DanmakuSettingsSheet.vue';
import DanmakuStylePanel from '@/components/player/DanmakuStylePanel.vue';
import UiSlider from '@/components/ui/UiSlider.vue';

vi.mock('@/composables/useDebounce', () => ({
  // 出口用例只管 close；350ms 防抖落盘由 settingsPersistDebounce.spec.ts 钉
  useDebounce: (fn: () => void) => Object.assign(fn, { flush: vi.fn(), cancel: vi.fn() }),
}));

function escapeEvent(): KeyboardEvent {
  return new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
}

function pressEscape(): void {
  document.dispatchEvent(escapeEvent());
}

function pointerDown(target: EventTarget): void {
  target.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
}

function mountSheet(appearanceReadOnly: boolean, extra = {}): VueWrapper {
  return mount(DanmakuSettingsSheet, {
    props: { open: true, appearanceReadOnly, ...extra },
    global: { stubs: { BottomSheet: { template: '<div><slot /></div>' } } },
  });
}

describe('DanmakuStylePanel · 三条出口（P-J）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('标题行有 ✕，点一下发 close', async () => {
    const wrapper = mount(DanmakuStylePanel, { props: { open: true } });

    await wrapper.get('button[aria-label="关闭弹幕样式"]').trigger('click');

    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('Esc 发 close 并收住这一发：播放页的 Esc 还要收起 chrome，不该被连手吃两次', async () => {
    const wrapper = mount(DanmakuStylePanel, { props: { open: true } });
    const event = escapeEvent();
    const stopped = vi.spyOn(event, 'stopPropagation');
    document.dispatchEvent(event);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('close')).toHaveLength(1);
    expect(stopped).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('点面板外收起，点面板里（拖滑块）不算关闭意图', async () => {
    const wrapper = mount(DanmakuStylePanel, { props: { open: true } });

    pointerDown(document.body);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('close')).toHaveLength(1);

    pointerDown(wrapper.get('.panel-body').element);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('close')).toHaveLength(1);
    wrapper.unmount();
  });

  it('open=false 时三条出口都失声，卸载后监听不泄漏', async () => {
    const wrapper = mount(DanmakuStylePanel, { props: { open: true } });
    await wrapper.setProps({ open: false });

    pressEscape();
    pointerDown(document.body);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('close')).toBeUndefined();

    wrapper.unmount();
    pressEscape();
    pointerDown(document.body);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted('close')).toBeUndefined();
  });
});

describe('DanmakuSettingsSheet · 观感六项定主（P-J 红线 4）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('播放页里六项退成只读回显 + 「弹幕样式」直达，滑块一支都不留', async () => {
    const wrapper = mountSheet(true);

    expect(wrapper.findAllComponents(UiSlider)).toHaveLength(0);
    expect(wrapper.text()).toContain('字号 16px');
    expect(wrapper.text()).toContain('透明度 80%');

    const jump = wrapper.findAll('button').find((btn) => btn.text() === '弹幕样式');
    expect(jump).toBeTruthy();
    await jump!.trigger('click');

    expect(wrapper.emitted('open-style')).toHaveLength(1);
  });

  it('设置页没有样式面板，六项照旧就地可写', () => {
    const wrapper = mountSheet(false);

    expect(wrapper.findAllComponents(UiSlider)).toHaveLength(5);
    expect(wrapper.text()).toContain('合并重复弹幕');
  });

  it('透明度与样式面板同口径：念「透明度」，10–100 步 5', () => {
    const wrapper = mountSheet(false);
    const opacity = wrapper.findAllComponents(UiSlider)[1]!;

    expect(opacity.props('min')).toBe(10);
    expect(opacity.props('max')).toBe(100);
    expect(opacity.props('step')).toBe(5);
    expect(opacity.props('modelValue')).toBe(80);
    expect(wrapper.text()).toContain('透明度 80%');
    expect(wrapper.text()).not.toContain('不透明度');
  });

  it('速度步进跟着对齐样式面板（0.5 → 0.1）', () => {
    const wrapper = mountSheet(false);
    const speed = wrapper.findAllComponents(UiSlider)[2]!;

    expect(speed.props('step')).toBe(0.1);
  });

  it('定主只动观感：开关、导入 XML、重新匹配这些数据类入口一个不少', () => {
    const wrapper = mountSheet(true, { importXml: vi.fn(), rematch: vi.fn() });
    const text = wrapper.text();

    expect(wrapper.find('[role="switch"]').exists()).toBe(true);
    expect(text).toContain('开启弹幕');
    expect(text).toContain('导入本地弹幕 XML');
    expect(text).toContain('重新匹配本集弹幕');
  });
});
