/**
 * 追更卡片（F01）
 *
 * 只钉界面会直接对外承诺的四件事：
 * 1. **红点与通知权限无关**：`notify` 关掉、系统权限被拒时，只要事件里有新集记录，卡片就该亮
 *    （验收里那条「拒绝授权仍有页内红点」落在这儿，服务侧只保证事件落库）；
 * 2. **未读口径只有一个**：`seenAt` 晚于最新那条更新事件即已读，卡片不自己数未读条数；
 * 3. **开关不持有状态**：三个开关只派发 `flags`，写库由父级走服务再整表重取（界面显示开了、
 *    库里没落 = 两张脸）；
 * 4. **读不出集数要说读不出**：`lastKnownEpisode === null` 念「还没读到集数」而不是「已更新至第 0 集」。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

import RadarCard from '@/components/radar/RadarCard.vue';
import type { RadarEvent, UpdateRadarRecord } from '@/types';

// 卡里的开关复用 `ToggleSwitch`，它起手就取触感反馈 store——没有活动 pinia 会在 setup 里直接抛
beforeEach(() => {
  setActivePinia(createPinia());
});

function recordOf(over: Partial<UpdateRadarRecord> = {}): UpdateRadarRecord {
  return {
    workKey: '山那边的城市',
    title: '山那边的城市',
    year: 2020,
    season: null,
    mediaId: 'src-a:m1',
    sourceIds: ['src-a'],
    enabled: true,
    notify: true,
    autoDownload: false,
    lastKnownEpisode: 12,
    lastFingerprint: '-:12:src-a',
    nextCheckAt: 2_000_000,
    lastCheckedAt: 1_000_000,
    lastError: null,
    seenAt: 1_500_000,
    events: [],
    createdAt: 1,
    updatedAt: 1_000_000,
    ...over,
  };
}

function eventOf(over: Partial<RadarEvent> = {}): RadarEvent {
  return { at: 1_200_000, kind: 'new-episodes', episode: 18, text: '更新 6 集（至第 18 集）', batchId: null, ...over };
}

function cardOf(record: UpdateRadarRecord, busy = false) {
  return mount(RadarCard, { props: { record, busy } });
}

describe('未读红点', () => {
  it('有新集事件且晚于 seenAt：亮红点并标「有更新」', () => {
    const wrapper = cardOf(recordOf({ events: [eventOf()], seenAt: 1_000_000 }));
    expect(wrapper.find('.radar-dot').exists()).toBe(true);
    expect(wrapper.get('.radar-chip').text()).toContain('有更新');
  });

  it('关掉系统通知也照样亮红点（红点是页内口径，与授权无关）', () => {
    const wrapper = cardOf(recordOf({ notify: false, events: [eventOf()], seenAt: 1_000_000 }));
    expect(wrapper.find('.radar-dot').exists()).toBe(true);
  });

  it('看过了（seenAt 晚于事件）就不亮，回到「正常追更」', () => {
    const wrapper = cardOf(recordOf({ events: [eventOf({ at: 1_000_000 })], seenAt: 1_500_000 }));
    expect(wrapper.find('.radar-dot').exists()).toBe(false);
    expect(wrapper.get('.radar-chip').text()).toContain('正常追更');
  });

  it('整条关闭：标「已暂停」，且没有更新事件时不亮红点', () => {
    const wrapper = cardOf(recordOf({ enabled: false }));
    expect(wrapper.get('.radar-chip').text()).toContain('已暂停');
    expect(wrapper.find('.radar-dot').exists()).toBe(false);
  });
});

describe('读数文案（不许说假话）', () => {
  it('还没读到集数：念「还没读到集数」与「待首查」，而不是第 0 集', () => {
    const wrapper = cardOf(recordOf({ lastKnownEpisode: null, lastCheckedAt: null, nextCheckAt: 0 }));
    expect(wrapper.get('.radar-card__headline').text()).toContain('还没读到集数');
    expect(wrapper.get('.radar-card__meta').text()).toContain('还没查过');
    expect(wrapper.text()).not.toContain('第 0 集');
  });

  it('带季号时把季念出来', () => {
    const wrapper = cardOf(recordOf({ season: 2 }));
    expect(wrapper.get('.radar-card__headline').text()).toContain('第 2 季');
  });

  it('上次检查失败：成因原样念出来（服务侧已保证不含地址）', () => {
    const wrapper = cardOf(recordOf({ lastError: '检查超时（源响应过慢）' }));
    expect(wrapper.get('.radar-card__error').text()).toContain('检查超时');
    expect(wrapper.get('.radar-chip').text()).toContain('上次未成');
  });

  it('事件只展开最近三条', () => {
    const events = Array.from({ length: 5 }, (_, i) => eventOf({ at: 1_200_000 + i, text: `记录 ${i + 1}` }));
    const wrapper = cardOf(recordOf({ events, seenAt: 2_000_000 }));
    expect(wrapper.findAll('.radar-events__item')).toHaveLength(3);
    expect(wrapper.text()).toContain('记录 1');
    expect(wrapper.text()).not.toContain('记录 4');
  });
});

describe('开关与动作派发', () => {
  it('三个开关各自只派发自己那一格', async () => {
    const wrapper = cardOf(recordOf());
    const switches = wrapper.findAll('.switch');
    expect(switches).toHaveLength(3);

    await switches[0].trigger('click');
    await switches[1].trigger('click');
    await switches[2].trigger('click');
    const patches = wrapper.emitted('flags') as Partial<UpdateRadarRecord>[][];
    expect(patches.map(([patch]) => patch)).toEqual([
      { enabled: false },
      { notify: false },
      { autoDownload: true },
    ]);
  });

  it('整轮在飞时开关与按钮一并禁用（并发只有 2 部，逐条放行只会排队到超时）', () => {
    const wrapper = cardOf(recordOf(), true);
    expect(wrapper.findAll('.switch--disabled')).toHaveLength(3);
    const buttons = wrapper.findAll('button');
    // 布尔属性在 DOM 里是空串，只能判「有没有」，`&& attributes('disabled')` 会恒假
    expect(buttons.some((button) => button.text().includes('立即检查') && button.attributes('disabled') !== undefined)).toBe(true);
    expect(wrapper.get('.radar-card__remove').attributes('disabled')).toBeDefined();
  });

  it('立即检查 / 取消追更 / 进详情各自发一个事件', async () => {
    const wrapper = cardOf(recordOf());
    await wrapper.get('.btn--secondary').trigger('click');
    await wrapper.get('.radar-card__remove').trigger('click');
    await wrapper.get('.radar-card__title').trigger('click');
    expect(wrapper.emitted('check')).toHaveLength(1);
    expect(wrapper.emitted('remove')).toHaveLength(1);
    expect(wrapper.emitted('open')).toEqual([['src-a:m1']]);
  });

  it('没有条目 id 时标题不可点（认不出亲的剧不该瞎跳详情页）', () => {
    const wrapper = cardOf(recordOf({ mediaId: null }));
    expect(wrapper.get('.radar-card__title').attributes('disabled')).toBeDefined();
    expect(wrapper.emitted('open')).toBeUndefined();
  });
});
