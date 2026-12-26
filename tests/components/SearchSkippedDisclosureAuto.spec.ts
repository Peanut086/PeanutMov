/**
 * SearchSkippedDisclosure（SO-02 / F5 / B1）：覆盖缺口披露与两种入口文案
 *
 * B1 之后这条缺口有两条出路：系统自动补的那一轮（用户没动手），以及手动「继续搜索剩余源」。
 * 文案必须分得清这两件事——自动轮在跑时还写「剩余 N 个因超时未搜索，请点按钮」是假故障。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SearchSkippedDisclosure from '@/components/search/SearchSkippedDisclosure.vue';

function mountCard(props: Record<string, unknown> = {}) {
  return mount(SearchSkippedDisclosure, {
    props: { candidates: 96, skippedCount: 70, ...props },
  });
}

describe('SearchSkippedDisclosure', () => {
  it('没有缺口时整卡不渲染', () => {
    const wrapper = mountCard({ skippedCount: 0 });
    expect(wrapper.find('.search-skipped-disclosure').exists()).toBe(false);
  });

  it('默认口径：写清搜了几个 / 剩几个，并给出手动入口', () => {
    const wrapper = mountCard();
    expect(wrapper.text()).toContain('仅搜索了 26 / 96 个源');
    expect(wrapper.text()).toContain('剩余 70 个因超时未搜索');
    expect(wrapper.find('button').text()).toContain('继续搜索剩余 70 个源');
  });

  it('自动补搜在跑时换成「正在自动补搜」，不再让人误以为要点按钮', () => {
    const wrapper = mountCard({ autoRunning: true });
    expect(wrapper.text()).toContain('剩余 70 个源正在自动补搜');
    expect(wrapper.text()).not.toContain('因超时未搜索');
  });

  /**
   * SE-STOP：用户点「停止」留下的缺口不是超时。12-26 真机验收时这句被当成假故障——
   * 明明是自己按下的停止，屏幕上写的是源站收不住。
   */
  it('主动停止的缺口按「已停止」归因，不写超时', () => {
    const wrapper = mountCard({ stopped: true });
    expect(wrapper.text()).toContain('已停止搜索：搜了 26 / 96 个源');
    expect(wrapper.text()).toContain('还有 70 个没搜');
    expect(wrapper.text()).not.toContain('因超时未搜索');
  });

  it('自动轮优先：系统在补搜时不抢「已停止」的说法', () => {
    const wrapper = mountCard({ stopped: true, autoRunning: true });
    expect(wrapper.text()).toContain('剩余 70 个源正在自动补搜');
    expect(wrapper.text()).not.toContain('已停止搜索');
  });

  it('自动轮在跑（retrying）时手动入口置灰，避免两轮并发打同一批源', () => {
    const wrapper = mountCard({ autoRunning: true, retrying: true });
    expect(wrapper.find('button').attributes('disabled')).toBeDefined();
  });

  it('点击按钮派发 continue 给调用方', async () => {
    const wrapper = mountCard();
    await wrapper.find('button').trigger('click');
    expect(wrapper.emitted('continue')).toHaveLength(1);
  });
});
