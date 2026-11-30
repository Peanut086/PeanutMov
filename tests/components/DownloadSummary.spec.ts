import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import type { DownloadSummary } from '@/types';
import DownloadSummaryCard from '@/components/download/DownloadSummary.vue';

function summary(overrides: Partial<DownloadSummary> = {}): DownloadSummary {
  return {
    total: 3,
    downloading: 0,
    queued: 0,
    paused: 0,
    completed: 3,
    failed: 0,
    totalBytes: 300 * 1024 * 1024,
    downloadedBytes: 300 * 1024 * 1024,
    progress: 1,
    unknownSizeTasks: 0,
    ...overrides,
  };
}

describe('DownloadSummary', () => {
  it('celebrate 为真时挂上一次性庆祝 class', () => {
    const wrapper = mount(DownloadSummaryCard, { props: { summary: summary(), celebrate: true } });
    expect(wrapper.classes()).toContain('download-summary--celebrate');
  });

  it('默认不庆祝，并展示任务进度、存储与媒体数量', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary(), mediaCount: 2, storageLabel: '300.0 MB' },
    });
    expect(wrapper.classes()).not.toContain('download-summary--celebrate');
    expect(wrapper.text()).toContain('100%');
    expect(wrapper.text()).toContain('已完成 3 / 3');
    expect(wrapper.text()).toContain('300.0 MB');
    expect(wrapper.text()).toContain('2 部内容');
  });

  it('celebrate 撤下后回到常态', async () => {
    const wrapper = mount(DownloadSummaryCard, { props: { summary: summary(), celebrate: true } });
    await wrapper.setProps({ celebrate: false });
    expect(wrapper.classes()).not.toContain('download-summary--celebrate');
  });

  it('13 集只完成 2 集时按任务数显示 15%，不误报 100%', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: {
        summary: summary({
          total: 13,
          downloading: 2,
          queued: 9,
          completed: 2,
          totalBytes: 1_763_440,
          downloadedBytes: 1_763_440,
          progress: 1,
          unknownSizeTasks: 9,
        }),
      },
    });

    expect(wrapper.text()).toContain('15%');
    expect(wrapper.text()).not.toContain('100%');
    expect(wrapper.get('.download-summary__bar').attributes('aria-valuenow')).toBe('15');
  });

  it('进行中数量包含下载中、排队与暂停', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary({ total: 6, completed: 1, downloading: 2, queued: 1, paused: 1, failed: 1 }) },
    });
    expect(wrapper.text()).toContain('进行中 4');
    expect(wrapper.text()).toContain('失败 1');
  });

  it('没有任务时进度为 0%', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary({ total: 0, completed: 0, totalBytes: 0, downloadedBytes: 0, progress: 0 }) },
    });
    expect(wrapper.text()).toContain('0%');
    expect(wrapper.get('.download-summary__bar').attributes('aria-valuenow')).toBe('0');
  });
});
