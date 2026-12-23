/**
 * 源体检面板（F05）展示单测
 *
 * 面板只做一件事：把「卡在哪一层」如实念出来。这里钉三条界面规矩：
 * 1. 五层逐条给状态与耗时，顺序不能乱（用户是按层排查的）；
 * 2. 「待复检」与「不通过」必须在视觉上分得开——把网络抖动念成死源是既往事故；
 * 3. 没有结论时说明体检会做什么，不留一片空白。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SourcePreflightPanel from '@/components/source/SourcePreflightPanel.vue';
import type { PreflightStep, SourcePreflightReport } from '@/services/sourcePreflightService';

const NOW = 1_700_000_000_000;

function step(level: PreflightStep['level'], status: PreflightStep['status'], message: string): PreflightStep {
  return { level, status, message, latencyMs: 320, counts: {} };
}

function reportOf(over: Partial<SourcePreflightReport> = {}): SourcePreflightReport {
  return {
    sourceId: 'src-a',
    sourceName: '采集站甲',
    verdict: 'usable',
    summary: '接口连通到格式合规全部通过',
    steps: [
      step('connect', 'pass', '接口答话，120ms'),
      step('browse', 'pass', '列出 5 条'),
      step('detail', 'pass', '4 条线路 / 26 集'),
      step('line', 'pass', '首字节取到了（HTTP 206）'),
      step('format', 'pass', '清单可解，未见受保护内容'),
    ],
    sampleTitle: '庆余年 第二季',
    checkedAt: NOW,
    totalMs: 8_400,
    ...over,
  };
}

function mountPanel(reports: SourcePreflightReport[], extra: Record<string, unknown> = {}) {
  return mount(SourcePreflightPanel, {
    props: { reports, running: false, progress: null, ...extra },
  });
}

describe('SourcePreflightPanel', () => {
  it('五层按序逐条列出，带状态标记与实测耗时', () => {
    const wrapper = mountPanel([reportOf()]);
    const rows = wrapper.findAll('.preflight__step');

    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.text())).toEqual([
      expect.stringContaining('接口连通'),
      expect.stringContaining('片库列表'),
      expect.stringContaining('详情选集'),
      expect.stringContaining('线路取字节'),
      expect.stringContaining('格式合规'),
    ]);
    expect(rows[0]?.text()).toContain('320ms');
    expect(wrapper.text()).toContain('采集站甲');
    expect(wrapper.text()).toContain('可用');
    expect(wrapper.text()).toContain('取样「庆余年 第二季」');
  });

  it('待复检与不通过分得开，且明写不把抖动判成死源', () => {
    const wrapper = mountPanel([
      reportOf({
        verdict: 'degraded',
        summary: '线路取字节：这条地址探不出结果',
        steps: [
          step('connect', 'warn', '探活超时 3000ms（可能瞬时拥塞，建议复检）'),
          step('browse', 'pass', '列出 5 条'),
          step('detail', 'pass', '4 条线路 / 26 集'),
          step('line', 'warn', '这条地址探不出结果（建议稍后复检）'),
          step('format', 'skip', '没有地址可判格式'),
        ],
      }),
    ]);

    expect(wrapper.find('.preflight__verdict--warn').exists()).toBe(true);
    expect(wrapper.find('.preflight__verdict--bad').exists()).toBe(false);
    expect(wrapper.findAll('.preflight__step--warn')).toHaveLength(2);
    expect(wrapper.findAll('.preflight__step--skip')).toHaveLength(1);
    expect(wrapper.text()).toContain('需处理');
    expect(wrapper.text()).toContain('超时与探不出只算「待复检」');
  });

  it('重测只上报这一个源', async () => {
    const wrapper = mountPanel([reportOf(), reportOf({ sourceId: 'src-b', sourceName: '采集站乙' })]);
    const buttons = wrapper.findAll('.preflight__retest');

    expect(buttons).toHaveLength(2);
    await buttons[1]?.trigger('click');
    expect(wrapper.emitted('retest')).toEqual([['src-b']]);
  });

  it('体检进行中显示进度，重测按钮先按住', () => {
    const wrapper = mountPanel([reportOf()], { running: true, progress: { done: 3, total: 12 } });

    expect(wrapper.text()).toContain('体检中 3/12');
    expect(wrapper.find('.preflight__retest').attributes('disabled')).toBeDefined();
  });

  it('没有结论时说清体检会跑哪几层，不渲染空壳', () => {
    const wrapper = mountPanel([]);
    const empty = wrapper.find('.preflight__empty');

    expect(empty.exists()).toBe(true);
    expect(empty.attributes('data-state')).toBe('empty');
    expect(wrapper.find('.preflight__list').exists()).toBe(false);
    expect(empty.text()).toContain('接口连通 → 片库列表 → 详情选集 → 线路取字节 → 格式合规');
  });
});
