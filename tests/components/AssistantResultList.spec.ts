/**
 * 助手结果区展示单测（F02）
 *
 * 这一层没有逻辑，只有「说没说真话」，所以钉的全是界面承诺：
 * 1. **来源标注不许粉饰**：`via='rules'` 就写「本地规则解析」并带成因，不能顶着「AI 推荐」；
 * 2. **硬条件摆在脸上**：年份/下限/类型档各一枚药丸，缺的那格不占位——用户才知道为什么少了几条；
 * 3. **对账三态分开**：片库已有 / 片库没有 / 没查，三个不同的字，不能把「没查」显示成「没有」；
 * 4. **空态文案跟着条件走**：有硬条件时提示「去掉硬条件再搜」，没有时提示「换个片名」；
 * 5. **只念不做**：点海报 `open`、点推荐片名 `search-title`、失败 `retry`——组件自己不发搜索、不跳转。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { describe, expect, it } from 'vitest';

import AssistantResultList from '@/components/ai/AssistantResultList.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import PosterGrid from '@/components/media/PosterGrid.vue';
import type { AppErrorShape, AssistantAnswer, MediaItem } from '@/types';

function itemOf(index: number): MediaItem {
  return {
    id: `mock:item-${index}~x`,
    sourceId: 'mock',
    sourceItemId: `item-${index}`,
    title: `影片 ${index}`,
    originalTitle: null,
    type: 'series',
    year: 2023,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: `影片 ${index}`,
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
  };
}

const ERROR: AppErrorShape = { code: 'E_NETWORK', message: '源站都没响应', detail: null, httpStatus: null, retryable: true };

function searchAnswer(over: Partial<AssistantAnswer> = {}): AssistantAnswer {
  return {
    action: { type: 'search', query: '漫长的季节', reason: '同类悬疑', year: null, yearAfter: 2020, kind: 'series' },
    via: 'ai',
    note: null,
    filters: { year: null, yearAfter: 2020, kind: 'series' },
    ...over,
  };
}

function recommendAnswer(hittables: Array<boolean | null>): AssistantAnswer {
  return {
    action: {
      type: 'recommend',
      items: hittables.map((hittable, index) => ({
        title: `推荐${index}号`,
        year: 2020 + index,
        reason: `理由${index}`,
        hittable,
      })),
    },
    via: 'ai',
    note: null,
    filters: { year: null, yearAfter: null, kind: null },
  };
}

function mountList(props: Partial<{ answer: AssistantAnswer | null; items: MediaItem[]; searching: boolean; searchError: AppErrorShape | null }> = {}): VueWrapper {
  return mount(AssistantResultList, {
    props: { answer: null, items: [], searching: false, searchError: null, ...props },
    global: { plugins: [createPinia()] },
  });
}

describe('空态与来源标注', () => {
  it('还没问话时只有一句示例，不渲染结果骨架', () => {
    const wrapper = mountList();
    expect(wrapper.text()).toContain('比如');
    expect(wrapper.findComponent(PosterGrid).exists()).toBe(false);
    expect(wrapper.find('.assistant-result__via').exists()).toBe(false);
  });

  it('走 AI 时标「AI 解析」，成因缺省就不硬凑一行', () => {
    const wrapper = mountList({ answer: searchAnswer(), items: [itemOf(1)] });
    const via = wrapper.find('.assistant-result__via');
    expect(via.text()).toContain('AI 解析');
    expect(via.classes()).not.toContain('assistant-result__via--rules');
    expect(via.text()).not.toContain('·');
  });

  it('退回规则时写清「本地规则解析」+ 为什么，且不会看着像 AI 的结果', () => {
    const wrapper = mountList({ answer: searchAnswer({ via: 'rules', note: '这个端点限流了，这一轮走本地规则' }) });
    const via = wrapper.find('.assistant-result__via');
    expect(via.text()).toContain('本地规则解析');
    expect(via.text()).toContain('这个端点限流了');
    expect(via.classes()).toContain('assistant-result__via--rules');
    expect(wrapper.text()).not.toContain('AI 解析');
  });
});

describe('search 动作', () => {
  it('念出真正投进搜索的词，硬条件有几格摆几格', () => {
    const wrapper = mountList({ answer: searchAnswer(), items: [itemOf(1)] });
    expect(wrapper.find('.assistant-result__query').text()).toBe('漫长的季节');
    expect(wrapper.find('.assistant-result__reason').text()).toBe('同类悬疑');
    const chips = wrapper.findAll('.assistant-chip').map((node) => node.text());
    expect(chips).toEqual(['2020 年以后', '剧集']);
  });

  it('精确年份与无硬条件各自成立：一格都没有时药丸整排消失', () => {
    const exact = mountList({ answer: searchAnswer({ filters: { year: 1994, yearAfter: null, kind: null } }) });
    expect(exact.findAll('.assistant-chip').map((node) => node.text())).toEqual(['1994 年']);

    const bare = mountList({ answer: searchAnswer({ filters: { year: null, yearAfter: null, kind: null } }) });
    expect(bare.findAll('.assistant-chip')).toHaveLength(0);
  });

  it('搜索中只显示进度，不把上一批结果留着骗人', () => {
    const wrapper = mountList({ answer: searchAnswer(), items: [itemOf(1)], searching: true });
    expect(wrapper.text()).toContain('正在本机各源搜索');
    expect(wrapper.findComponent(PosterGrid).exists()).toBe(false);
  });

  it('失败给 ErrorState，点重试只发事件、自己不发搜索', async () => {
    const wrapper = mountList({ answer: searchAnswer(), searchError: ERROR });
    const state = wrapper.findComponent(ErrorState);
    expect(state.exists()).toBe(true);
    expect(state.props('error')).toEqual(ERROR);
    await state.vm.$emit('retry');
    expect(wrapper.emitted('retry')).toHaveLength(1);
  });

  it('搜不到时说明「没搜到」，有硬条件就提示去掉硬条件', () => {
    const withChips = mountList({ answer: searchAnswer() });
    const empty = withChips.findComponent(EmptyState);
    expect(empty.exists()).toBe(true);
    expect(empty.props('title')).toBe('这个关键词没搜到条目');
    expect(empty.props('description')).toContain('去掉硬条件');

    const noChips = mountList({ answer: searchAnswer({ filters: { year: null, yearAfter: null, kind: null } }) });
    expect(noChips.findComponent(EmptyState).props('description')).toContain('换一个片名');
  });

  it('点空态的「去搜索页」只把搜索词交回上层，跳转由页面决定', async () => {
    const wrapper = mountList({ answer: searchAnswer() });
    await wrapper.findComponent(EmptyState).vm.$emit('action');
    expect(wrapper.emitted('search-title')?.[0]).toEqual(['漫长的季节']);
  });

  it('有结果就交给 PosterGrid，点海报透出 open', async () => {
    const items = [itemOf(1), itemOf(2)];
    const wrapper = mountList({ answer: searchAnswer(), items });
    const grid = wrapper.findComponent(PosterGrid);
    expect(grid.props('items')).toHaveLength(2);
    expect(grid.props('virtual')).toBe(false);
    await grid.vm.$emit('select', items[1]);
    expect(wrapper.emitted('open')?.[0]).toEqual([items[1]]);
  });
});

describe('recommend 动作', () => {
  it('片名是一条条可点的按钮，点了把片名当新关键词交回上层', async () => {
    const wrapper = mountList({ answer: recommendAnswer([true, false, null]) });
    const titles = wrapper.findAll('.assistant-recommend__title');
    expect(titles).toHaveLength(3);
    expect(titles[0].text()).toBe('推荐0号');
    expect(wrapper.findAll('.assistant-recommend__year').map((node) => node.text())).toEqual(['2020', '2021', '2022']);
    expect(wrapper.findAll('.assistant-recommend__reason').map((node) => node.text())).toEqual(['理由0', '理由1', '理由2']);
    await titles[1].trigger('click');
    expect(wrapper.emitted('search-title')?.[0]).toEqual(['推荐1号']);
  });

  it('对账三态各有各的字，「没查」不混进「片库没有」', () => {
    const wrapper = mountList({ answer: recommendAnswer([true, false, null]) });
    const chips = wrapper.findAll('.assistant-recommend__head .assistant-chip');
    expect(chips.map((node) => [node.text(), node.classes().join(' ')])).toEqual([
      ['片库已有', 'assistant-chip assistant-chip--yes'],
      ['片库没有', 'assistant-chip assistant-chip--no'],
      ['没查', 'assistant-chip assistant-chip--unknown'],
    ]);
  });

  it('没理由或没年份的行不留空段落', async () => {
    const wrapper = mountList({ answer: recommendAnswer([true]) });
    await wrapper.setProps({
      answer: {
        action: { type: 'recommend', items: [{ title: '缺字段的一部', year: null, reason: '', hittable: null }] },
        via: 'rules',
        note: null,
        filters: { year: null, yearAfter: null, kind: null },
      },
    });
    expect(wrapper.findAll('.assistant-recommend__year')).toHaveLength(0);
    expect(wrapper.findAll('.assistant-recommend__reason')).toHaveLength(0);
    expect(wrapper.text()).toContain('缺字段的一部');
  });
});

describe('clarify / unsupported', () => {
  it('反问一下把整句念完，不留半个悬念', () => {
    const wrapper = mountList({
      answer: {
        action: { type: 'clarify', question: '想看国产还是日韩？' },
        via: 'ai',
        note: null,
        filters: { year: null, yearAfter: null, kind: null },
      },
    });
    expect(wrapper.find('.assistant-result__speech').text()).toBe('想看国产还是日韩？');
    expect(wrapper.findComponent(PosterGrid).exists()).toBe(false);
  });

  it('不支持时念的是成因，而不是空一片', () => {
    const wrapper = mountList({
      answer: {
        action: { type: 'unsupported', reason: '这个助手只做找片，不做下载' },
        via: 'ai',
        note: null,
        filters: { year: null, yearAfter: null, kind: null },
      },
    });
    expect(wrapper.find('.assistant-result__speech').text()).toBe('这个助手只做找片，不做下载');
  });
});
