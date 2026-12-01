import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';

import PlayerControls from '@/components/player/PlayerControls.vue';
import SeekBar from '@/components/player/SeekBar.vue';

function mountControls(overrides: Record<string, unknown> = {}) {
  return mount(PlayerControls, {
    props: {
      visible: true,
      title: '测试剧集',
      playing: false,
      waiting: false,
      currentTime: 12,
      duration: 100,
      buffered: 40,
      rate: 1,
      canPrev: false,
      canNext: false,
      showEpisodeNav: false,
      fullscreen: false,
      subtitleActive: false,
      qualityLabel: '自动',
      ...overrides,
    },
  });
}

describe('PlayerControls 播放能力', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('总时长未知时诚实提示，并禁用进度条定位', () => {
    const wrapper = mountControls({ duration: 0, seekReliable: false });

    expect(wrapper.text()).toContain('总时长未知');
    expect(wrapper.findComponent(SeekBar).props('seekEnabled')).toBe(false);
  });

  it('时长与定位能力已知时恢复进度条定位', () => {
    const wrapper = mountControls();

    expect(wrapper.text()).toContain('剩余 01:28');
    expect(wrapper.findComponent(SeekBar).props('seekEnabled')).toBe(true);
  });
});

/**
 * P1 三态：胶囊的语气必须把「这条边界是我标的」和「别的版本投影来的」分开说。
 * 疑似档还要挂上 suspect 类——自动跳在那一档是关掉的，视觉不能还一副胸有成竹的样子。
 */
describe('PlayerControls 跳过胶囊三态（P1）', () => {
  it('已确认（含没有来历的老数据）：照旧只说「跳过片头」', () => {
    const wrapper = mountControls({ skipZone: 'intro', skipTargetSec: 90 });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('跳过片头');
    expect(wrapper.get('.pl-skip').classes()).not.toContain('pl-skip--suspect');
  });

  it('沿用别的集/整季：写出「（沿用）」', () => {
    const wrapper = mountControls({ skipZone: 'credits', skipTargetSec: 60, skipTier: 'inherited' });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('跳过片尾（沿用）');
    expect(wrapper.get('.pl-skip').classes()).not.toContain('pl-skip--suspect');
  });

  it('疑似档：改口「疑似片头 · 点击采用」并给胶囊挂 suspect 类', () => {
    const wrapper = mountControls({ skipZone: 'intro', skipTargetSec: 90, skipTier: 'suspect' });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('疑似片头 · 点击采用');
    expect(wrapper.get('.pl-skip').classes()).toContain('pl-skip--suspect');
  });

  it('不命中区间时胶囊整块不出现（与置信度无关）', () => {
    const wrapper = mountControls({ skipZone: null, skipTier: 'suspect' });

    expect(wrapper.find('.pl-skip').exists()).toBe(false);
  });
});
