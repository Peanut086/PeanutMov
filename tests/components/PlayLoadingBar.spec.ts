import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';

import PlayLoadingBar from '@/components/player/PlayLoadingBar.vue';
import type { BootLane } from '@/player/types';

/** 起播三段的设计取值（note 06：取址 → 线路握手 → 首帧） */
const LANES: BootLane[] = [
  { key: 'resolve', name: '取址', state: 'done', value: '0.4s' },
  { key: 'handshake', name: '线路握手', state: 'now', value: '…' },
  { key: 'firstFrame', name: '首帧', state: 'todo', value: '待出' },
];

function mountBar(overrides: Record<string, unknown> = {}) {
  return mount(PlayLoadingBar, {
    props: {
      progress: 62,
      stageText: '正在缓冲首帧…',
      elapsed: 9,
      ...overrides,
    },
  });
}

/**
 * P-D｜分级卡只做"有戳才画"。
 *
 * 升级前后共用同一个组件：`lanes` 缺席或为空就是原来那张「环 + 单串文案 + 总耗时」，
 * 这样 U6 被否、或本地/locator 那两条不推进阶段的链路走到这里时，画面不会多出一块
 * 假刻度；有戳时三格各自报状态，数字只可能来自两端戳差。
 */
describe('PlayLoadingBar 起播分级卡（P-D）', () => {
  it('没有阶段戳时整块分级卡不出现，卡片就是升级前的四件事', () => {
    const bare = mountBar();
    expect(bare.find('[data-test="boot-lanes"]').exists()).toBe(false);
    expect(bare.findAll('.pl-buf__lane')).toHaveLength(0);
    expect(bare.find('.pl-buf__hint').exists()).toBe(false);
    expect(bare.find('.pl-buf__ring').exists()).toBe(true);
    expect(bare.get('.pl-buf__fill').attributes('style')).toContain('width: 62.0%');
    expect(bare.get('.pl-buf__text').text()).toBe('正在缓冲首帧…');
    expect(bare.get('.pl-buf__meta').text()).toBe('9s');

    // 空数组与缺省同义：不能画出一条只有格子的空阶梯
    expect(mountBar({ lanes: [] }).find('[data-test="boot-lanes"]').exists()).toBe(false);
  });

  it('三段按顺序落位，各自带名称与读数', () => {
    const wrapper = mountBar({ lanes: LANES, note: '在线源无本地容器 · 首帧只能给缓冲进度，不给帧预览' });
    const lanes = wrapper.findAll('.pl-buf__lane');

    expect(lanes).toHaveLength(3);
    expect(lanes.map((l) => l.get('span').text())).toEqual(['取址', '线路握手', '首帧']);
    expect(lanes.map((l) => l.get('.pl-buf__num').text())).toEqual(['0.4s', '…', '待出']);
    expect(lanes.map((l) => l.attributes('data-lane'))).toEqual([
      'resolve',
      'handshake',
      'firstFrame',
    ]);
  });

  it('走完/在走/未到三种状态各自挂类，格子不靠颜色单独表达状态', () => {
    const wrapper = mountBar({ lanes: LANES });
    const lanes = wrapper.findAll('.pl-buf__lane');

    expect(lanes[0].classes()).toContain('pl-buf__lane--done');
    expect(lanes[1].classes()).toContain('pl-buf__lane--now');
    expect(lanes[2].classes()).toContain('pl-buf__lane--todo');
    // 状态同时写在文字里：高对比模式与色弱下结论不丢
    expect(lanes[2].text()).toContain('待出');
  });

  it('说明行只在有内容时出现（取址途中还不知道容器，不留空行）', () => {
    expect(
      mountBar({ lanes: LANES }).find('.pl-buf__hint').exists(),
    ).toBe(false);
    expect(
      mountBar({ lanes: LANES, note: '' }).find('.pl-buf__hint').exists(),
    ).toBe(false);
    expect(
      mountBar({ lanes: LANES, note: '本地容器已就绪' }).get('.pl-buf__hint').text(),
    ).toBe('本地容器已就绪');
  });

  it('进度读数越界不外溢（分级卡不改权重口径）', () => {
    expect(mountBar({ progress: 140 }).get('.pl-buf__fill').attributes('style')).toContain(
      'width: 100.0%',
    );
    expect(mountBar({ progress: -8 }).get('.pl-buf__fill').attributes('style')).toContain(
      'width: 0.0%',
    );
  });

  it('满分钟按分秒给，不退化成裸秒数', () => {
    expect(mountBar({ elapsed: 75 }).get('.pl-buf__meta').text()).toBe('1m15s');
  });
});
