import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import type { DownloadTask } from '@/types';
import { burstSparks } from '@/services/sparkField';
import DownloadItem from '@/components/download/DownloadItem.vue';

vi.mock('@/services/sparkField', () => ({
  burstSparks: vi.fn(() => 16),
}));

const burstMock = vi.mocked(burstSparks);

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'mock',
    mediaId: 'mock:demo-101~x',
    episodeId: 'ep-3',
    episodeNumber: 3,
    title: '示例剧集：四季',
    episodeTitle: '第 3 集',
    posterUrl: null,
    url: 'https://example.test/v.mp4',
    headers: {},
    format: 'mp4',
    quality: '720p',
    status: 'downloading',
    priority: 1,
    totalBytes: 200 * 1024 * 1024,
    downloadedBytes: 90 * 1024 * 1024,
    speedBps: 2 * 1024 * 1024,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'idb-blob',
    filePath: null,
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: 0,
    updatedAt: 0,
    completedAt: null,
    ...overrides,
  };
}

function actionLabels(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper
    .findAll('.download-item__action')
    .map((button) => button.attributes('aria-label') ?? '');
}

describe('DownloadItem', () => {
  it('下载中：显示暂停按钮、进度、速度与剩余时间', () => {
    const wrapper = mount(DownloadItem, { props: { task: makeTask() } });
    expect(actionLabels(wrapper)).toEqual(['暂停下载第 3 集']);

    const bar = wrapper.find('[role="progressbar"]');
    expect(bar.attributes('aria-valuenow')).toBe('45');
    expect(wrapper.text()).toContain('第 3 集');
    expect(wrapper.text()).toContain('2.0 MB/s');
    expect(wrapper.text()).toContain('剩余 55 秒');
    expect(wrapper.text()).toContain('720P');
  });

  it('分集标题与集号重复时只显示一次，有真实标题时保留', () => {
    const repeated = mount(DownloadItem, { props: { task: makeTask({ episodeTitle: '第3集' }) } });
    expect(repeated.find('.download-item__episode-title').exists()).toBe(false);
    expect(repeated.find('.download-item__title').text()).toBe('第 3 集');

    const named = mount(DownloadItem, { props: { task: makeTask({ episodeTitle: '出发' }) } });
    expect(named.find('.download-item__episode-title').text()).toBe('出发');
  });

  it('已暂停：显示继续按钮，点击继续下载', async () => {
    const task = makeTask({ status: 'paused', speedBps: 0 });
    const wrapper = mount(DownloadItem, { props: { task } });
    expect(actionLabels(wrapper)).toEqual(['继续下载第 3 集']);
    expect(wrapper.text()).toContain('已暂停');

    await wrapper.find('.download-item__action').trigger('click');
    expect(wrapper.emitted('resume')?.[0]?.[0]).toMatchObject({ id: task.id });
  });

  it('失败：显示重试按钮与错误文案', async () => {
    const task = makeTask({ status: 'failed', errorMessage: '网络不可用，请检查网络后重试', speedBps: 0 });
    const wrapper = mount(DownloadItem, { props: { task } });
    expect(actionLabels(wrapper)).toEqual(['重试下载第 3 集']);
    expect(wrapper.text()).toContain('网络不可用，请检查网络后重试');

    await wrapper.find('.download-item__action').trigger('click');
    expect(wrapper.emitted('retry')).toHaveLength(1);
  });

  it('已完成：右侧按钮播放，终态不显示进度条', async () => {
    const task = makeTask({ status: 'completed', downloadedBytes: 285 * 1024 * 1024, speedBps: 0 });
    const wrapper = mount(DownloadItem, { props: { task } });
    expect(actionLabels(wrapper)).toEqual(['播放第 3 集']);
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
    expect(wrapper.find('.download-item__check').exists()).toBe(true);

    await wrapper.find('.download-item__action').trigger('click');
    expect(wrapper.emitted('play')).toHaveLength(1);
  });

  it('点击主体打开详情，删除与置顶由详情弹层承载', async () => {
    const wrapper = mount(DownloadItem, { props: { task: makeTask({ status: 'queued' }) } });
    expect(actionLabels(wrapper)).toEqual(['暂停下载第 3 集']);
    await wrapper.find('.download-item__main').trigger('click');
    expect(wrapper.emitted('details')?.[0]?.[0]).toMatchObject({ id: 'task-1' });
  });

  it('批量模式只保留一个选择按钮，点击切换选择', async () => {
    const task = makeTask({ status: 'completed' });
    const wrapper = mount(DownloadItem, { props: { task, batchMode: true, selected: false } });
    expect(wrapper.findAll('.download-item__select')).toHaveLength(0);
    expect(wrapper.findAll('.download-item__action')).toHaveLength(1);
    expect(actionLabels(wrapper)).toEqual(['选择第 3 集']);

    await wrapper.find('.download-item__action').trigger('click');
    expect(wrapper.emitted('toggleSelect')?.[0]?.[0]).toMatchObject({ id: task.id });
  });

  it('批量模式点击整行只切换选择，不打开详情', async () => {
    const task = makeTask({ status: 'completed' });
    const wrapper = mount(DownloadItem, { props: { task, batchMode: true, selected: false } });

    const main = wrapper.find('.download-item__main');
    expect(main.attributes('aria-label')).toBe('选择第 3 集');
    expect(main.attributes('aria-pressed')).toBe('false');
    await main.trigger('click');

    expect(wrapper.emitted('details')).toBeUndefined();
    expect(wrapper.emitted('toggleSelect')?.[0]?.[0]).toMatchObject({ id: task.id });
  });

  it('批量模式下详情入口由行内 ⋯ 承担，勾选键语义不被抢走', async () => {
    const task = makeTask({ status: 'completed' });
    const wrapper = mount(DownloadItem, { props: { task, batchMode: true, selected: false } });

    const more = wrapper.get('.download-item__more');
    expect(more.attributes('aria-label')).toBe('查看第 3 集详情');
    await more.trigger('click');

    expect(wrapper.emitted('details')?.[0]?.[0]).toMatchObject({ id: task.id });
    expect(wrapper.emitted('toggleSelect')).toBeUndefined();
    expect(wrapper.find('.download-item__action').attributes('aria-label')).toBe('选择第 3 集');
  });

  it('非批量态不渲染这颗 ⋯，右侧键仍是状态动作', () => {
    const wrapper = mount(DownloadItem, { props: { task: makeTask({ status: 'completed' }) } });
    expect(wrapper.find('.download-item__more').exists()).toBe(false);
    expect(actionLabels(wrapper)).toEqual(['播放第 3 集']);
  });

  it('批量模式已完成任务用勾选语义替代播放图标', () => {
    const task = makeTask({ status: 'completed' });
    const unselected = mount(DownloadItem, { props: { task, batchMode: true, selected: false } });
    const action = unselected.find('.download-item__action');
    expect(unselected.find('.download-item__select-dot').exists()).toBe(true);
    expect(action.find('path[d^="m5 12.8"]').exists()).toBe(false);
    expect(action.find('path[d^="M8.2 5.4"]').exists()).toBe(false);

    const selected = mount(DownloadItem, { props: { task, batchMode: true, selected: true } });
    const selectedAction = selected.find('.download-item__action');
    expect(selected.find('.download-item__select-dot').exists()).toBe(false);
    expect(selectedAction.find('path[d^="m5 12.8"]').exists()).toBe(true);
    expect(selected.find('.download-item__main').attributes('aria-pressed')).toBe('true');
    expect(selected.find('.download-item__main').attributes('aria-label')).toBe('取消选择第 3 集');
  });

  it('离线时暂停与排队任务都标注等待网络', () => {
    for (const status of ['paused', 'queued'] as const) {
      const wrapper = mount(DownloadItem, {
        props: { task: makeTask({ status }), offline: true },
      });
      expect(wrapper.text()).toContain('等待网络');
    }
  });
});

describe('DownloadItem · 完成收尾仪式', () => {
  const completed = () =>
    makeTask({ status: 'completed', downloadedBytes: 285 * 1024 * 1024, speedBps: 0 });

  function rect(left: number, top: number, size: number): DOMRect {
    return {
      left,
      top,
      right: left + size,
      bottom: top + size,
      x: left,
      y: top,
      width: size,
      height: size,
      toJSON: () => ({}),
    } as DOMRect;
  }

  it('已完成勾选是常驻终态，未完成时不放勾', () => {
    const wrapper = mount(DownloadItem, { props: { task: completed() } });
    expect(wrapper.find('.download-item__check').exists()).toBe(true);
    expect(wrapper.classes()).not.toContain('download-item--celebrate');

    const active = mount(DownloadItem, { props: { task: makeTask(), celebrate: true } });
    expect(active.find('.download-item__check').exists()).toBe(false);
  });

  it('celebrate 时从勾的圆心撒一簇共享火花', async () => {
    burstMock.mockClear();
    const wrapper = mount(DownloadItem, { props: { task: completed(), celebrate: true } });
    const check = wrapper.find('.download-item__check').element;
    check.getBoundingClientRect = () => rect(100, 200, 22);
    await wrapper.vm.$nextTick();

    expect(wrapper.classes()).toContain('download-item--celebrate');
    expect(burstMock).toHaveBeenCalledTimes(1);
    expect(burstMock).toHaveBeenCalledWith(111, 211);
  });

  it('状态从下载中翻到完成时，批量完成仍静默变勾', async () => {
    burstMock.mockClear();
    const wrapper = mount(DownloadItem, { props: { task: makeTask(), celebrate: false } });
    expect(wrapper.find('.download-item__check').exists()).toBe(false);

    await wrapper.setProps({ task: completed(), celebrate: false });
    expect(wrapper.find('.download-item__check').exists()).toBe(true);
    expect(wrapper.classes()).not.toContain('download-item--celebrate');
    await wrapper.vm.$nextTick();
    expect(burstMock).not.toHaveBeenCalled();
  });
});

describe('DownloadItem · 转封装阶段文案', () => {
  const finished = (overrides: Partial<DownloadTask> = {}) =>
    makeTask({ status: 'completed', downloadedBytes: 285 * 1024 * 1024, totalBytes: 285 * 1024 * 1024, speedBps: 0, ...overrides });

  it('分片已写完但仍在转封装时显示转封装中', () => {
    const wrapper = mount(DownloadItem, {
      props: {
        task: makeTask({ downloadedBytes: 200 * 1024 * 1024, speedBps: 0 }),
        postprocess: { stage: 'remux', state: 'start' },
      },
    });
    expect(wrapper.find('.status-chip').text()).toBe('转封装中');
  });

  it('转封装上报结束后不再显示转封装中', () => {
    const wrapper = mount(DownloadItem, {
      props: { task: makeTask(), postprocess: { stage: 'remux', state: 'done' } },
    });
    expect(wrapper.find('.status-chip').text()).toBe('下载中');
    expect(wrapper.text()).toContain('剩余');
  });

  it('转封装失败时点明文件仍是 TS', () => {
    const wrapper = mount(DownloadItem, {
      props: { task: finished({ remux: { status: 'failed', reason: 'E_FFMPEG_EXIT' } }) },
    });
    expect(wrapper.text()).toContain('转封装失败，文件仍为 TS');

    const done = mount(DownloadItem, {
      props: { task: finished({ remux: { status: 'done', durationMs: 900 } }) },
    });
    expect(done.text()).not.toContain('转封装');
  });
});
