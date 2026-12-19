/**
 * 台词搜索面板（X6）
 *
 * 三条验收口径都在这个组件上能被用户感知：
 * 1. **跳转落点偏差 ≤1s**——抛出去的 `jump` 必须就是那条 cue 的原样开始时刻，不取整不偏移；
 * 2. **无字幕时入口隐藏**（在播放页的 `v-if`），面板内则要说清「这条轨的文本没到页面这边」
 *    并给出换哪种轨才搜得到——不能装着能搜给一个空列表；
 * 3. 命中行同时给出「设为 A / 设为 B / 导卡片」，找到台词到回听这句是一条链。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import LineSearchSheet from '@/components/player/LineSearchSheet.vue';
import type { ParsedCue } from '@/player/SrtConverter';
import { LINE_SEARCH_LIMIT } from '@/player/subtitleSearch';

function cue(startSec: number, endSec: number, text: string): ParsedCue {
  return { startSec, endSec, text };
}

const CUES: ParsedCue[] = [
  cue(4.2, 7.8, '说好的是一辈子，少一年，一个月，一天，一个时辰，都不算是一辈子。'),
  cue(20.5, 23, '不疯魔不成活'),
  cue(120, 123, '我在这段戏里等你'),
];

function mountSheet(props: Record<string, unknown> = {}): VueWrapper {
  return mount(LineSearchSheet, {
    props: {
      modelValue: true,
      cues: CUES,
      trackLabel: '简体中文字幕',
      title: '霸王别姬',
      meta: '1993 · 中国大陆 · 剧情',
      episodeLabel: '第 3 集',
      duration: 9240,
      currentTime: 0,
      ...props,
    },
    global: { stubs: { Teleport: true } },
  });
}

async function search(wrapper: VueWrapper, query: string): Promise<void> {
  await wrapper.get('input[type="search"]').setValue(query);
}

describe('LineSearchSheet', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('这条轨没有文本时：输入框按不下去，并说清换成哪种轨才搜得到', () => {
    const wrapper = mountSheet({ cues: [], trackLabel: null });
    const input = wrapper.get('input[type="search"]');
    expect(input.attributes('disabled')).toBeDefined();
    const reason = wrapper.get('.line-sheet__reason').text();
    expect(reason).toContain('当前轨');
    expect(reason).toContain('侧车字幕');
    expect(wrapper.find('.line-sheet__list').exists()).toBe(false);
  });

  it('原生内嵌轨：把轨名念出来，不含糊成「没有结果」', () => {
    const wrapper = mountSheet({ cues: [], trackLabel: '内嵌字幕 #2' });
    expect(wrapper.get('.line-sheet__reason').text()).toContain('「内嵌字幕 #2」');
  });

  it('跳转落点就是那句 cue 的开始时刻，一位小数都不动（验收 ≤1s）', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '不疯魔');
    const rows = wrapper.findAll('.line-sheet__item');
    expect(rows).toHaveLength(1);

    await rows[0]!.get('.line-sheet__main').trigger('click');
    expect(wrapper.emitted('jump')).toEqual([[20.5]]);
    expect(rows[0]!.get('.line-sheet__time').text()).toBe('00:20');
  });

  it('命中词高亮，其余文字原样留着', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '一辈子');
    const text = wrapper.get('.line-sheet__text');
    // 这句里「一辈子」出现两次，两处都要标上
    expect(text.findAll('.line-sheet__on').map((n) => n.text())).toEqual(['一辈子', '一辈子']);
    expect(text.text()).toBe('说好的是一辈子，少一年，一个月，一天，一个时辰，都不算是一辈子。');
  });

  it('分词是「都要命中」，记不全整句也能找到', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '这段 等你');
    expect(wrapper.findAll('.line-sheet__item')).toHaveLength(1);
  });

  it('顺手把命中的那句定成 A / B', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '不疯魔');
    const acts = wrapper.findAll('.line-sheet__acts button');
    await acts[0]!.trigger('click');
    await acts[1]!.trigger('click');
    expect(wrapper.emitted('set-point')).toEqual([
      ['a', 20.5],
      ['b', 20.5],
    ]);
  });

  it('导卡片带着片名、台词、时间码三要素（卡片自己不取数）', async () => {
    const wrapper = mountSheet({ duration: 9240 });
    await search(wrapper, '不疯魔');
    await wrapper.findAll('.line-sheet__acts button')[2]!.trigger('click');
    expect(wrapper.emitted('export')).toEqual([
      [
        {
          title: '霸王别姬',
          meta: '1993 · 中国大陆 · 剧情',
          episodeLabel: '第 3 集',
          line: '不疯魔不成活',
          positionSec: 20.5,
          durationSec: 9240,
        },
      ],
    ]);
  });

  it('没有匹配时说「没有匹配的台词」，而不是空一片', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '这句没有');
    expect(wrapper.get('.line-sheet__count').text()).toBe('没有匹配的台词');
    expect(wrapper.findAll('.line-sheet__item')).toHaveLength(0);
  });

  it('空查询不吓人：不算一次搜索，也不说没匹配', async () => {
    const wrapper = mountSheet();
    await search(wrapper, '   ');
    expect(wrapper.find('.line-sheet__count').exists()).toBe(false);
    expect(wrapper.findAll('.line-sheet__item')).toHaveLength(0);
  });

  it('超出上限时把总数说出来，不让人以为只有这些', async () => {
    const many = Array.from({ length: LINE_SEARCH_LIMIT + 5 }, (_, i) =>
      cue(i, i + 1, `第 ${i} 句 一样的话`),
    );
    const wrapper = mountSheet({ cues: many });
    await search(wrapper, '一样的话');
    expect(wrapper.findAll('.line-sheet__item')).toHaveLength(LINE_SEARCH_LIMIT);
    expect(wrapper.get('.line-sheet__count').text()).toBe(
      `共 ${LINE_SEARCH_LIMIT + 5} 处，先显示前 ${LINE_SEARCH_LIMIT} 处`,
    );
  });

  it('正在播的那一句标成当前态，长列表里先看到自己在哪儿', async () => {
    const wrapper = mountSheet({ currentTime: 21 });
    await search(wrapper, '不疯魔');
    expect(wrapper.get('.line-sheet__main').classes()).toContain('line-sheet__main--now');

    await wrapper.setProps({ currentTime: 600 });
    expect(wrapper.get('.line-sheet__main').classes()).not.toContain('line-sheet__main--now');
  });
});
