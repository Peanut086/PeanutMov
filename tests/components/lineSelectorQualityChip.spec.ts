/**
 * 线路画质角标的可见面（真机验收 2026-12-24 报出的缺口 1）
 *
 * 真机读数：详情页/播放页只有 2 条线路时走 `SegmentedControl`，`.quality-chip` 数量为 0——
 * 攒到实测档却在最该看的地方看不见（>4 条走列表反而每条都带）。现在分段一格改成
 * 「线路名 + 角标」两行，宽度仍由线路名决定，不挤断共享组件。
 *
 * 三档形制各归各位：实测=强调色、宣称=虚线、只有源自己填的字段=点线。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it } from 'vitest';

import type { PlayLine } from '@/types';
import LineSelector from '@/components/media/LineSelector.vue';
import SegmentedControl from '@/components/common/SegmentedControl.vue';
import { lineQualityService } from '@/services/lineQualityService';

const SRC = 'src-a';
const SID = 'sid-1';

function lines(count: number): PlayLine[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${SRC}:m1:${i}`,
    mediaId: `${SRC}:m1`,
    sourceId: SRC,
    name: i === 1 ? 'hnm3u8' : `线路 ${i + 1}`,
    quality: i === 0 ? '4K' : null,
    format: 'mp4',
    index: i,
  }));
}

function mountSelector(overrides: { count?: number; modelValue?: string | null } = {}) {
  const all = lines(overrides.count ?? 2);
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(LineSelector, {
    props: {
      lines: all,
      modelValue: overrides.modelValue ?? all[0]!.id,
      identity: { sourceId: SRC, sourceItemId: SID },
    },
    global: { plugins: [pinia], stubs: { teleport: { template: '<div><slot /></div>' } } },
  });
}

beforeEach(() => {
  lineQualityService.__reset();
});

describe('LineSelector 分段形态的画质角标', () => {
  it('≤4 条线路时每格都带角标，实测档用强调形制', () => {
    lineQualityService.recordMeasured(SRC, SID, 'hnm3u8', 1080);
    const wrapper = mountSelector({ count: 2 });

    const items = wrapper.findAll('.segmented__item');
    expect(items).toHaveLength(2);
    expect(items.map((n) => n.find('.line-selector__seg-name')?.text())).toEqual(['线路 1', 'hnm3u8']);
    expect(items.map((n) => n.find('.line-list__quality')?.text())).toEqual(['4K', '1080P']);
    expect(items[1]!.find('.line-list__quality')!.classes()).toContain('line-list__quality--measured');
  });

  it('只有源填的 quality 字段时走第三档（点线），不冒充实测', () => {
    const wrapper = mountSelector({ count: 2 });

    const chip = wrapper.findAll('.segmented__item')[0]!.find('.line-list__quality')!;
    expect(chip.text()).toBe('4K');
    expect(chip.classes()).toContain('line-list__quality--source');
    expect(chip.classes()).not.toContain('line-list__quality--measured');
  });

  it('没有证据的那条线路留白，不画「未知」占位', () => {
    lineQualityService.recordMeasured(SRC, SID, 'hnm3u8', 720);
    const wrapper = mountSelector({ count: 3 });

    const chips = wrapper
      .findAll('.segmented__item')
      .map((n) => (n.find('.line-list__quality').exists() ? n.get('.line-list__quality').text() : ''));
    expect(chips).toEqual(['4K', '720P', '']);
  });

  it('>4 条走列表时，收起态也带上当前线路的实测档', () => {
    lineQualityService.recordMeasured(SRC, SID, '线路 1', 1080);
    const wrapper = mountSelector({ count: 5 });

    const trigger = wrapper.get('[data-test="ui-select-trigger"]');
    expect(trigger.find('.line-selector__value').text()).toBe('线路 1');
    expect(trigger.find('.line-list__quality').text()).toBe('1080P');
    expect(trigger.find('.line-list__quality').classes()).toContain('line-list__quality--measured');
  });
});

describe('SegmentedControl 插槽向后兼容', () => {
  it('不传 #option 时仍渲染纯文案，其它消费者不受影响', () => {
    const wrapper = mount(SegmentedControl, {
      props: {
        modelValue: 'a',
        options: [
          { value: 'a', label: '甲' },
          { value: 'b', label: '乙' },
        ],
      },
    });
    const items = wrapper.findAll('.segmented__item');
    expect(items.map((n) => n.text())).toEqual(['甲', '乙']);
    expect(items[0]!.find('.line-list__quality').exists()).toBe(false);
  });
});
