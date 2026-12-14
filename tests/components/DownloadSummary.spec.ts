import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import type { DownloadSummary } from '@/types';
import type { DownloadRecordCounts } from '@/services/downloadBatch';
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

function counts(overrides: Partial<DownloadRecordCounts> = {}): DownloadRecordCounts {
  return { all: 3, active: 0, completed: 3, failed: 0, suspect: 0, paused: 0, ...overrides };
}

describe('DownloadSummary', () => {
  it('celebrate 为真时挂上一次性庆祝 class', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary(), counts: counts(), celebrate: true },
    });
    expect(wrapper.classes()).toContain('download-summary--celebrate');
  });

  it('默认不庆祝，并展示进度口径、存储与媒体数量', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary(), counts: counts(), mediaCount: 2, storageLabel: '300.0 MB' },
    });
    expect(wrapper.classes()).not.toContain('download-summary--celebrate');
    expect(wrapper.text()).toContain('100%');
    expect(wrapper.text()).toContain('总进度 · 按任务数');
    expect(wrapper.text()).toContain('占 300.0 MB');
    expect(wrapper.text()).toContain('2 部内容');
    expect(wrapper.text()).toContain('已完成 3');
  });

  it('celebrate 撤下后回到常态', async () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: { summary: summary(), counts: counts(), celebrate: true },
    });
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
        counts: counts({ all: 13, active: 11, completed: 2 }),
      },
    });

    expect(wrapper.text()).toContain('15%');
    expect(wrapper.text()).not.toContain('100%');
    expect(wrapper.get('.download-summary__bar').attributes('aria-valuenow')).toBe('15');
  });

  it('页脚四态取 counts 同源口径，「需处理」不再念「失败」', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: {
        // summary 里 failed=1，但页脚必须念 counts.failed（= failed + canceled）与 counts.paused
        summary: summary({ total: 6, completed: 1, downloading: 2, queued: 1, paused: 1, failed: 1 }),
        counts: counts({ all: 6, active: 4, completed: 1, failed: 2, paused: 1 }),
      },
    });
    expect(wrapper.text()).toContain('进行中 4');
    expect(wrapper.text()).toContain('需处理 2');
    expect(wrapper.text()).toContain('已暂停 1');
    expect(wrapper.text()).not.toContain('失败');
  });

  it('没有任务时进度为 0%', () => {
    const wrapper = mount(DownloadSummaryCard, {
      props: {
        summary: summary({ total: 0, completed: 0, totalBytes: 0, downloadedBytes: 0, progress: 0 }),
        counts: counts({ all: 0, completed: 0 }),
      },
    });
    expect(wrapper.text()).toContain('0%');
    expect(wrapper.get('.download-summary__bar').attributes('aria-valuenow')).toBe('0');
  });
});
