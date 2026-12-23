/**
 * 候选卡片单测（F09）
 *
 * 这一张卡只有两条要紧的：把"像多少"说成用户看得懂的话，以及**不去加载海报**。
 * `poster_path` 是 TMDB 的图片地址，取它就等于在"问片名"之外又开一条外发请求，
 * 而这一页刚问过用户愿不愿意把片名发出去——所以图片不出现在这里，测试钉住它。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import ScrapeCandidateCard from '@/components/library/ScrapeCandidateCard.vue';
import type { ScrapeCandidate } from '@/types';

function candidateOf(over: Partial<ScrapeCandidate> = {}): ScrapeCandidate {
  return {
    tmdbId: 27205,
    mediaKind: 'movie',
    title: '盗梦空间',
    originalTitle: 'Inception',
    year: 2010,
    posterPath: '/abc123.jpg',
    score: 0.92,
    ...over,
  };
}

function render(over: Partial<ScrapeCandidate> = {}, busy?: boolean) {
  return mount(ScrapeCandidateCard, { props: { candidate: candidateOf(over), busy } });
}

describe('ScrapeCandidateCard', () => {
  it('三格信息都在：片名、门类与年份与原名、相似度与 TMDB 编号', () => {
    const wrapper = render();
    expect(wrapper.find('.cand-title').text()).toBe('盗梦空间');
    expect(wrapper.find('.cand-sub').text()).toBe('电影 · 2010 · Inception');
    expect(wrapper.find('.cand-meta').text()).toBe('像 92% · TMDB 27205');
  });

  it('相似度是本机算的，界面上念成"像多少"而不是"相关度"', () => {
    expect(render({ score: 1 }).find('.cand-meta').text()).toContain('像 100%');
    expect(render({ score: 0.821 }).find('.cand-meta').text()).toContain('像 82%');
    expect(render({ score: -0.5 }).find('.cand-meta').text()).toContain('像 0%');
  });

  it('缺年份说"年份未知"，原名与片名相同时不重复一遍', () => {
    expect(render({ year: null }).find('.cand-sub').text()).toBe('电影 · 年份未知 · Inception');
    expect(render({ originalTitle: '盗梦空间' }).find('.cand-sub').text()).toBe('电影 · 2010');
    expect(render({ mediaKind: 'series', year: null, originalTitle: '盗梦空间' }).find('.cand-sub').text()).toBe('剧集 · 年份未知');
  });

  it('点「就这条」把整条候选上抛，卡片自己不改任何东西', async () => {
    const wrapper = render();
    await wrapper.find('[data-test="candidate-pick"]').trigger('click');
    expect(wrapper.emitted('pick')).toEqual([[candidateOf()]]);
  });

  it('忙碌时禁用按钮，避免同一部连点两次', async () => {
    const wrapper = render({}, true);
    const button = wrapper.find('[data-test="candidate-pick"]');
    expect(button.attributes('disabled')).toBeDefined();
    await button.trigger('click');
    expect(wrapper.emitted('pick')).toBeUndefined();
  });

  it('不加载海报，也不把图片路径印在文本里', () => {
    const wrapper = render();
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.html()).not.toContain('abc123');
  });
});
