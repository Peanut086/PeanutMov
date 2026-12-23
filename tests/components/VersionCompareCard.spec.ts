/**
 * 版本对比卡单测（F10）
 *
 * 这张卡的存在理由就是「摊开依据」，所以测试钉三条：
 * 1. 五个维度逐条列出「分数 / 满分 + 成因 + 证据档」，不是只给一个总分；
 * 2. 读数分档要能看见——「未探到」不许画成「不合格」的红色；
 * 3. 卡片只给"播这个版本"，不给删除或任何处置入口（推荐 ≠ 处置）。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import VersionCompareCard from '@/components/detail/VersionCompareCard.vue';
import { DETECTIVE_SCORE_WEIGHTS } from '@/shared/constants';
import type { DetectiveRow } from '@/types';

function rowOf(over: Partial<DetectiveRow['profile']> = {}): DetectiveRow {
  return {
    profile: {
      versionId: 'library:file-1',
      kind: 'library',
      label: '沙丘.2021.1080p.mkv',
      origin: '电影库',
      preferred: false,
      play: { fileId: 'file-1', episodeId: null, lineId: null },
      availability: 'available',
      capability: null,
      healthStatus: 'unknown',
      failCount: 0,
      successCount: 0,
      recentFailRate: null,
      latencyMs: null,
      sourceTier: null,
      preflightVerdict: null,
      resolution: '1080P',
      measuredHeight: null,
      codec: 'HEVC',
      hdr: false,
      format: 'mkv',
      qualityLabel: null,
      durationSec: null,
      sizeBytes: 1_500_000_000,
      bitrateMbps: null,
      audio: { count: null, languages: [], tier: 'missing' },
      subtitleLangs: ['zh'],
      sidecarSubtitle: true,
      integrity: 'intact',
      hashTier: 'sample',
      revision: 1,
      film: 'skipped',
      facts: [
        { key: '分辨率', value: '1080P', tier: 'inferred' },
        { key: '指纹', value: '头尾采样指纹与当前 stat 同步', tier: 'measured' },
      ],
      evidence: 'measured',
      headline: '本机文件，文件名声明 1080P · HEVC',
      ...over,
    } as DetectiveRow['profile'],
    score: {
      total: 77,
      dimensions: [
        { key: 'playability', label: '能不能播', weight: DETECTIVE_SCORE_WEIGHTS.playability, points: 28, reason: '容器没被判死，但也没实测过', tier: 'missing' },
        { key: 'quality', label: '画质', weight: DETECTIVE_SCORE_WEIGHTS.quality, points: 15, reason: '档位 1080P，没实测码率', tier: 'inferred' },
        { key: 'integrity', label: '完整性', weight: DETECTIVE_SCORE_WEIGHTS.integrity, points: 15, reason: '内容指纹与当前文件状态同步', tier: 'measured' },
        { key: 'subtitle', label: '字幕', weight: DETECTIVE_SCORE_WEIGHTS.subtitle, points: 10, reason: '有字幕候选（同目录侧车字幕）', tier: 'measured' },
        { key: 'source_health', label: '源健康', weight: DETECTIVE_SCORE_WEIGHTS.source_health, points: 9, reason: '本机文件，不受源站脸色影响', tier: 'measured' },
      ],
    },
  };
}

function render(row: DetectiveRow, props: Record<string, unknown> = {}) {
  return mount(VersionCompareCard, { props: { row, ...props } });
}

describe('VersionCompareCard', () => {
  it('五个维度逐条摊开：分数 / 满分、成因、证据档都在，而不是只念总分', () => {
    const wrapper = render(rowOf());
    const dims = wrapper.find('[data-test="card-dims"]').findAll('li');
    expect(dims).toHaveLength(5);
    expect(dims[1]!.text()).toContain('画质');
    expect(dims[1]!.text()).toContain('15 / 25');
    expect(dims[1]!.text()).toContain('档位 1080P，没实测码率');
    expect(dims[1]!.text()).toContain('推断');
    expect(dims[2]!.text()).toContain('实测');
    expect(wrapper.find('.vcard-total').text()).toContain('77');
  });

  it('读数表照画像铺，档位分色：实测与未探到不是一回事', () => {
    const wrapper = render(rowOf());
    const facts = wrapper.find('[data-test="card-facts"]').findAll('.vcard-fact');
    expect(facts).toHaveLength(2);
    expect(facts[0]!.text()).toContain('分辨率');
    expect(facts[0]!.find('.vcard-fact-tier').classes()).toContain('vcard-fact-tier--inferred');
    expect(wrapper.find('.vcard-dim-tier--missing').exists()).toBe(true);
    expect(wrapper.find('.vcard-dim-tier--missing').classes()).not.toContain('vcard-dim-tier--measured');
  });

  it('「未探到」用告警色而不是判废色', () => {
    const wrapper = render(rowOf());
    const cls = wrapper.find('.vcard-dim-tier--missing').attributes('class') ?? '';
    expect(cls).toContain('vcard-dim-tier--missing');
    expect(cls).not.toContain('danger');
  });

  it('推荐只加一枚标记，不提供删除或任何处置按钮', () => {
    const wrapper = render(rowOf(), { best: true });
    expect(wrapper.classes()).toContain('vcard--best');
    expect(wrapper.find('.vcard-best').text()).toBe('本轮推荐');
    const buttons = wrapper.findAll('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.attributes('data-test')).toBe('card-play');
  });

  it('非推荐项不贴「本轮推荐」，也不带高亮边框', () => {
    const wrapper = render(rowOf());
    expect(wrapper.classes()).not.toContain('vcard--best');
    expect(wrapper.find('.vcard-best').exists()).toBe(false);
  });

  it('你上次手动选过的版本要念出来，让用户知道推荐有没有顺着自己的习惯', () => {
    expect(render(rowOf({ preferred: true })).find('.vcard-preferred').exists()).toBe(true);
    expect(render(rowOf()).find('.vcard-preferred').exists()).toBe(false);
  });

  it('播不了的版本按钮说人话并禁用，不发点击', async () => {
    const wrapper = render(rowOf({ availability: 'permission_required' }));
    const button = wrapper.find('[data-test="card-play"]');
    expect(button.text()).toBe('现在播不了');
    expect(button.attributes('disabled')).toBeDefined();
    await button.trigger('click');
    expect(wrapper.emitted('play')).toBeUndefined();
  });

  it('点按钮只回传 versionId，起播由页面决定', async () => {
    const wrapper = render(rowOf({ kind: 'online', versionId: 'online:media-1:0' }));
    await wrapper.find('[data-test="card-play"]').trigger('click');
    expect(wrapper.emitted('play')).toEqual([['online:media-1:0']]);
  });

  it('外层在忙（重新比较中）时按钮先禁用，避免重复起播', async () => {
    const wrapper = render(rowOf(), { busy: true });
    const button = wrapper.find('[data-test="card-play"]');
    expect(button.attributes('disabled')).toBeDefined();
    await button.trigger('click');
    expect(wrapper.emitted('play')).toBeUndefined();
  });

  it('体积与失败率只在有读数时出现，没量到就不编数字', () => {
    const wrapper = render(rowOf());
    expect(wrapper.find('.vcard-note').text()).toContain('体积 1.4 GB');
    expect(wrapper.find('.vcard-note').text()).not.toContain('失败率');
    const online = render(rowOf({ kind: 'online', sizeBytes: null, recentFailRate: 0.25 }));
    const text = online.find('.vcard-note').text();
    expect(text).not.toContain('体积');
    expect(text).toContain('最近失败率 25%');
  });
});
