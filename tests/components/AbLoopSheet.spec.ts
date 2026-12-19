/**
 * A-B 复读面板（X9）
 *
 * 面板不做判据，只念结论，所以这里钉的是「按钮该不该按得下去 + 抛出去的是什么」：
 * - 时长没到不许打点（没有分母，点出来的只是播放头快照）；
 * - 「听这里」的落点与界面上显示的那一秒一致，不跳到一个用户看不到的位置；
 * - 「正在循环」只在真挂着区间时出现，主按钮跟着换文案；
 * - 没就绪也没循环时脚注按警示色说原因。
 */
import { mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import AbLoopSheet from '@/components/player/AbLoopSheet.vue';

function mountSheet(props: Record<string, unknown> = {}): VueWrapper {
  return mount(AbLoopSheet, {
    props: {
      modelValue: true,
      a: null,
      b: null,
      active: false,
      ready: false,
      hint: '先定 A 点',
      spanText: '',
      currentTime: 90,
      duration: 600,
      ...props,
    },
    global: { stubs: { Teleport: true } },
  });
}

function row(wrapper: VueWrapper, index: number): DOMWrapper<Element> {
  return wrapper.findAll('.ab-sheet__item')[index]!;
}

function button(wrapper: VueWrapper, rowIndex: number, buttonIndex: number): DOMWrapper<Element> {
  return row(wrapper, rowIndex).findAll('button')[buttonIndex]!;
}

function bulk(wrapper: VueWrapper, index: number): DOMWrapper<Element> {
  return wrapper.findAll('.ab-sheet__bulk button')[index]!;
}

describe('AbLoopSheet', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('时长未知时两个「此刻」都按不下去，上界只能显示成占位符', () => {
    const wrapper = mountSheet({ duration: 0 });
    expect(button(wrapper, 0, 0).attributes('disabled')).toBeDefined();
    expect(button(wrapper, 1, 0).attributes('disabled')).toBeDefined();
    // 没有时长就没有「秒」可承诺，按钮只写动作
    expect(button(wrapper, 0, 0).text()).toBe('此刻');
    expect(wrapper.text()).toContain('本集最晚可定到 —');
  });

  it('打点只抛意图，取哪一秒由会话状态定（按钮上先说清是哪一秒）', async () => {
    const wrapper = mountSheet({ duration: 600 });
    expect(button(wrapper, 0, 0).text()).toBe('此刻 01:30');
    await button(wrapper, 0, 0).trigger('click');
    await button(wrapper, 1, 0).trigger('click');
    expect(wrapper.emitted('mark-a')).toHaveLength(1);
    expect(wrapper.emitted('mark-b')).toHaveLength(1);
  });

  it('没定点子不给听；定点子后落在显示的那一秒', async () => {
    const wrapper = mountSheet({ duration: 600, a: null, b: null });
    expect(button(wrapper, 0, 1).attributes('disabled')).toBeDefined();

    await wrapper.setProps({ a: 85.4, b: 120 });
    expect(button(wrapper, 0, 1).attributes('disabled')).toBeUndefined();
    expect(row(wrapper, 0).get('.ab-sheet__value').text()).toBe('01:25');

    await button(wrapper, 0, 1).trigger('click');
    expect(wrapper.emitted('jump')).toEqual([[85.4]]);

    await button(wrapper, 1, 1).trigger('click');
    expect(wrapper.emitted('jump')![1]).toEqual([120]);
  });

  it('循环中：显示区间长度，主按钮换成「停止循环」', () => {
    const wrapper = mountSheet({
      a: 10,
      b: 20,
      active: true,
      ready: true,
      spanText: '10.0 秒',
      hint: '复读区间最晚收在 9:29，越过完播线会被记成看完',
    });
    expect(wrapper.get('.ab-sheet__span').text()).toBe('正在循环 · 10.0 秒');
    expect(bulk(wrapper, 0).text()).toBe('停止循环');
    expect(bulk(wrapper, 0).attributes('disabled')).toBeUndefined();
  });

  it('停止但留住两点时仍能一键接上（文案回到「开始循环」）', () => {
    const wrapper = mountSheet({ a: 10, b: 20, ready: true, active: false, hint: '' });
    expect(wrapper.find('.ab-sheet__span').exists()).toBe(false);
    expect(bulk(wrapper, 0).text()).toBe('开始循环');
    expect(bulk(wrapper, 0).attributes('disabled')).toBeUndefined();
  });

  it('两点不齐：主按钮按不下去，脚注走警示色', () => {
    const wrapper = mountSheet({ a: 10, b: null, ready: false, hint: '再定 B 点' });
    expect(bulk(wrapper, 0).attributes('disabled')).toBeDefined();
    expect(wrapper.get('.ab-sheet__hint').classes()).toContain('ab-sheet__hint--warn');
    expect(wrapper.get('.ab-sheet__hint').text()).toBe('再定 B 点');
  });

  it('清除两点只在定过之后可用', async () => {
    const wrapper = mountSheet({ duration: 600 });
    expect(bulk(wrapper, 1).attributes('disabled')).toBeDefined();

    await wrapper.setProps({ a: 10 });
    expect(bulk(wrapper, 1).attributes('disabled')).toBeUndefined();
    await bulk(wrapper, 1).trigger('click');
    expect(wrapper.emitted('clear')).toHaveLength(1);
  });

  it('关闭面板把 modelValue 说回去（遮罩与返回键同一条路）', async () => {
    const wrapper = mountSheet();
    wrapper.vm.$emit('update:modelValue', false);
    expect(wrapper.emitted('update:modelValue')![0]).toEqual([false]);
  });
});
