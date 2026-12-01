/**
 * 片头/片尾标记面板（B-06 · 唯一的手动标记入口）
 *
 * 源站没有章节数据，这块面板就是整条功能的入口，所以要点全在「按钮该不该按得下去」：
 * 没时长不许标、没标过不许清、点「此刻」拿到的是取整后的当前秒。
 */
import { mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import SkipMarkSheet from '@/components/player/SkipMarkSheet.vue';

function mountSheet(props: Record<string, unknown>): VueWrapper {
  return mount(SkipMarkSheet, {
    props: { modelValue: true, marks: null, currentTime: 0, duration: 0, ...props },
    global: { stubs: { Teleport: true } },
  });
}

function row(wrapper: VueWrapper, index: number): DOMWrapper<Element> {
  return wrapper.findAll('.skip-sheet__row')[index]!;
}

describe('SkipMarkSheet', () => {
  // BottomSheet 里用了触觉反馈，起个 pinia 就够（标记面板本身不碰 store）
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('未标记时两行都写「未标记」，清除按钮按不下去', () => {
    const wrapper = mountSheet({ duration: 600, currentTime: 90 });
    const intro = row(wrapper, 0);
    const credits = row(wrapper, 1);

    expect(intro.get('.skip-sheet__value').text()).toBe('未标记');
    expect(credits.get('.skip-sheet__value').text()).toBe('未标记');
    expect(intro.findAll('button')[1]!.attributes('disabled')).toBeDefined();
    expect(credits.findAll('button')[1]!.attributes('disabled')).toBeDefined();
  });

  it('已标记时显示时间，并可单侧清除', async () => {
    const wrapper = mountSheet({ duration: 600, marks: { introEndSec: 90, creditsStartSec: null, updatedAt: 1 } });

    expect(row(wrapper, 0).get('.skip-sheet__value').text()).toBe('1:30');
    expect(row(wrapper, 1).get('.skip-sheet__value').text()).toBe('未标记');

    await row(wrapper, 0).findAll('button')[1]!.trigger('click');
    expect(wrapper.emitted('clear')).toEqual([['intro']]);
  });

  it('点「此刻」按取整后的当前秒标记', async () => {
    const wrapper = mountSheet({ duration: 600, currentTime: 85.4 });

    await row(wrapper, 0).findAll('button')[0]!.trigger('click');
    expect(wrapper.emitted('mark')).toEqual([['intro', 85]]);
  });

  it('时长未知时不给标：没有分母，标出来的边界毫无意义', async () => {
    const wrapper = mountSheet({ duration: 0, currentTime: 85 });
    const markButton = row(wrapper, 0).findAll('button')[0]!;

    expect(markButton.attributes('disabled')).toBeDefined();
    await markButton.trigger('click');
    expect(wrapper.emitted('mark')).toBeUndefined();
  });

  it('自动跳开关透传给设置', async () => {
    const wrapper = mountSheet({ duration: 600, autoSkip: true });

    await wrapper.get('.skip-sheet__switch [role="switch"]').trigger('click');
    expect(wrapper.emitted('update:autoSkip')).toEqual([[false]]);
  });
});

/**
 * P1：面板要能看出「这条边界不是我标的」，并给够改它的力气。
 *
 * 状态行只在继承时出现（本集标过的没值得解释）；微调按侧派发；锁定读的是 verified，
 * 因为它决定的是「P2 的自动校准能不能覆盖本集」。
 */
describe('SkipMarkSheet · 来历与校正（P1）', () => {
  function boundary(patch: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sec: 90,
      episodeNumber: 3,
      source: 'manual',
      confidence: 0.65,
      verified: true,
      inherited: true,
      ...patch,
    };
  }
  function marksWith(intro: Record<string, unknown> | null, credits: Record<string, unknown> | null) {
    return { introEndSec: 90, creditsStartSec: 540, updatedAt: 1, intro, credits };
  }

  it('沿用别的集：写出「沿用自第几集」与置信度', () => {
    const wrapper = mountSheet({ duration: 600, marks: marksWith(boundary(), null) });
    const intro = row(wrapper, 0);

    expect(intro.get('.skip-sheet__status').text()).toBe('沿用自 第 3 集 · 置信 0.65');
    // 片尾那侧是用户在本集标的（无来历），不该跟着编一句解释
    expect(row(wrapper, 1).find('.skip-sheet__status').exists()).toBe(false);
  });

  it('整季默认锚说「沿用自整季默认」', () => {
    const wrapper = mountSheet({
      duration: 600,
      marks: marksWith(boundary({ episodeNumber: -1 }), null),
    });

    expect(row(wrapper, 0).get('.skip-sheet__status').text()).toBe('沿用自 整季默认 · 置信 0.65');
  });

  it('差得远的投影改口「疑似沿用」，不把集号当结论念', () => {
    const wrapper = mountSheet({
      duration: 600,
      marks: marksWith(boundary({ confidence: 0.35 }), null),
    });

    expect(row(wrapper, 0).get('.skip-sheet__status').text()).toBe('疑似沿用 · 置信 0.35');
  });

  it('同集的值是画面校准量出来的：也要写来历，不能看着像用户自己标的', () => {
    const wrapper = mountSheet({
      duration: 600,
      marks: marksWith(
        boundary({ episodeNumber: 1, inherited: false, source: 'frame_match', confidence: 0.84 }),
        boundary({ episodeNumber: 1, inherited: false, source: 'imported', confidence: 0.9, sec: 540 }),
      ),
    });

    expect(row(wrapper, 0).get('.skip-sheet__status').text()).toBe('画面校准 · 置信 0.84');
    expect(row(wrapper, 1).get('.skip-sheet__status').text()).toBe('外部导入 · 置信 0.90');
  });

  it('本集手动标的仍保持沉默', () => {
    const wrapper = mountSheet({
      duration: 600,
      marks: marksWith(boundary({ episodeNumber: 1, inherited: false, source: 'manual', confidence: 1 }), null),
    });

    expect(row(wrapper, 0).find('.skip-sheet__status').exists()).toBe(false);
  });

  it('±5s / ±30s 四档按侧派发微调', async () => {
    const wrapper = mountSheet({
      duration: 600,
      marks: { introEndSec: 90, creditsStartSec: 540, updatedAt: 1 },
    });
    const introNudges = wrapper.findAll('.skip-sheet__item')[0]!.findAll('.skip-sheet__nudge');
    const creditsNudges = wrapper.findAll('.skip-sheet__item')[1]!.findAll('.skip-sheet__nudge');

    expect(introNudges).toHaveLength(4);
    expect(introNudges.map((b) => b.text())).toEqual(['-30s', '-5s', '+5s', '+30s']);

    await introNudges[2]!.trigger('click');
    await creditsNudges[1]!.trigger('click');
    expect(wrapper.emitted('nudge')).toEqual([
      ['intro', 5],
      ['credits', -5],
    ]);
  });

  it('没标过的一侧微调按不下去（没有基准就无从平移）', () => {
    const wrapper = mountSheet({ duration: 600, marks: { introEndSec: 90, creditsStartSec: null, updatedAt: 1 } });
    const creditsNudges = wrapper.findAll('.skip-sheet__item')[1]!.findAll('.skip-sheet__nudge');

    expect(creditsNudges.every((b) => b.attributes('disabled') !== undefined)).toBe(true);
  });

  it('套用整季把当前两侧交回宿主', async () => {
    const wrapper = mountSheet({ duration: 600, marks: { introEndSec: 90, creditsStartSec: 540, updatedAt: 1 } });
    const apply = wrapper.get('.skip-sheet__bulk button');

    expect(apply.attributes('disabled')).toBeUndefined();
    await apply.trigger('click');
    expect(wrapper.emitted('apply-season')).toEqual([[]]);
  });

  it('一条边界都没有时不给套用整季', () => {
    const wrapper = mountSheet({ duration: 600 });

    expect(wrapper.get('.skip-sheet__bulk button').attributes('disabled')).toBeDefined();
  });

  it('锁定开关读两侧是否都已人工确认，切换时派发目标状态', async () => {
    const bothVerified = mountSheet({
      duration: 600,
      marks: marksWith(boundary({ inherited: false }), boundary({ sec: 540, inherited: false })),
    });
    const lock = bothVerified.get('.skip-sheet__bulk [role="switch"]');
    expect(lock.attributes('aria-checked')).toBe('true');
    await lock.trigger('click');
    expect(bothVerified.emitted('lock')).toEqual([[false]]);

    const unverified = mountSheet({
      duration: 600,
      marks: marksWith(boundary({ inherited: false, verified: false }), boundary({ sec: 540, inherited: false })),
    });
    expect(unverified.get('.skip-sheet__bulk [role="switch"]').attributes('aria-checked')).toBe('false');
  });
});
