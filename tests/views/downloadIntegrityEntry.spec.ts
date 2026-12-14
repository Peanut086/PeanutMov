import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DownloadIntegrityMark, DownloadTask } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';

const h = vi.hoisted(() => ({
  setTasks: (_tasks: DownloadTask[]) => { void _tasks; },
  confirm: vi.fn(),
  redownload: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

// store 走 ref + getter：用例里换数组能真正驱动视图（`hasSuspect` 是 computed）
vi.mock('@/stores/downloadStore', async () => {
  const { ref } = await import('vue');
  const tasks = ref<DownloadTask[]>([]);
  h.setTasks = (next) => { tasks.value = next; };
  return {
    useDownloadStore: () => ({
      state: 'ready',
      get tasks() { return tasks.value; },
      summary: {},
      error: null,
      postprocess: {},
      load: vi.fn().mockResolvedValue(undefined),
      calculateStorageUsage: vi.fn().mockResolvedValue({ totalBytes: 0, fileCount: 0, partialBytes: 0 }),
      removeMany: vi.fn(),
      remove: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      retry: vi.fn(),
      pauseAll: vi.fn(),
      resumeAll: vi.fn(),
      clearFailed: vi.fn(),
      clearCompleted: vi.fn(),
    }),
  };
});
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ query: {} }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: h.success, error: h.error, info: vi.fn(), action: vi.fn() }),
}));
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ confirm: h.confirm }) }));
vi.mock('@/composables/useOnlineStatus', () => ({ useOnlineStatus: () => ({ isOffline: false }) }));
vi.mock('@/composables/useHaptic', () => ({ useHaptic: () => ({ haptic: vi.fn() }) }));
vi.mock('@/composables/useCompletionCeremony', () => ({
  useCompletionCeremony: () => ({
    celebrateId: null,
    celebrateSummary: false,
    observe: vi.fn(() => ({ fresh: [] })),
  }),
}));
vi.mock('@/composables/useDebounce', () => ({
  useDebounce: (fn: () => void) => Object.assign(fn, { flush: vi.fn(), cancel: vi.fn() }),
}));
vi.mock('@/services/sparkField', () => ({ attachSparkCanvas: vi.fn() }));
vi.mock('@/services/events', () => ({ appEvents: { on: vi.fn(() => vi.fn()) } }));
vi.mock('@/services/offlineRemuxMigration', () => ({
  getOfflineOptimizeState: () => ({ active: false, done: 0, total: 0, percent: 0 }),
}));
vi.mock('@/services/downloadService', () => ({
  downloadService: {
    getSpeedLimit: () => ({ limit: 'unlimited' }),
    getCurrentSpeed: () => ({ totalBps: 0 }),
    bringToFront: vi.fn(),
    retryBatch: vi.fn(),
    redownload: h.redownload,
  },
}));
vi.mock('@/services/storageHeadroom', () => ({
  readHeadroom: () => Promise.resolve({ measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 }),
}));

/**
 * B5 的入口面：可疑记录要能被找到，并给一条明确出路。
 *
 * 页签是条件出现的（没有可疑记录就不该有个点了必为空的 tab），详情弹层给结论
 * 原文 + 「重新下载」。重下必须经用户确认——计划口径是「不自动回退、不自动删」，
 * 只有用户点这一条才会覆盖旧产物。
 */

const NOW = 1_700_000_000_000;
const shortMark: DownloadIntegrityMark = {
  state: 'suspect',
  reason: 'artifact-short',
  artifactBytes: 3 * 1024 * 1024,
  expectedBytes: 10 * 1024 * 1024,
  ratio: 0.3,
  checkedAt: NOW,
};

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 10 * 1024 * 1024,
    downloadedBytes: 10 * 1024 * 1024,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/m1/m1-e1.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

function mountView() {
  return shallowMount(DownloadsView, {
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        PullToRefresh: { template: '<div><slot /></div>' },
        BottomSheet: { template: '<div><slot /></div>' },
        DownloadItem: {
          props: ['task', 'batchMode', 'selected'],
          emits: ['details', 'toggle-select'],
          template: `<article class="download-item" :data-task-id="task.id">
            <button class="download-item__main" type="button" @click="$emit('details', task)">详情</button>
          </article>`,
        },
      },
    },
  });
}

function tabValues(wrapper: ReturnType<typeof mountView>): string[] {
  return wrapper.findAll('.filter-tab').map((tab) => tab.attributes('data-filter') ?? '');
}

function renderedTaskIds(wrapper: ReturnType<typeof mountView>): string[] {
  return wrapper.findAll('.download-item').map((row) => row.attributes('data-task-id') ?? '');
}

async function openDetail(wrapper: ReturnType<typeof mountView>, taskId: string): Promise<void> {
  wrapper.get(`[data-task-id="${taskId}"] .download-item__main`).trigger('click');
  await flushPromises();
}

describe('DownloadsView B5 疑似不完整入口', () => {
  beforeEach(() => {
    h.setTasks([]);
    h.confirm.mockReset().mockResolvedValue(true);
    h.redownload.mockReset().mockResolvedValue(undefined);
    h.success.mockReset();
    h.error.mockReset();
  });

  it('没有可疑记录时不给「不完整」页签', async () => {
    h.setTasks([task({ id: 'ok', integrity: { state: 'ok', checkedAt: NOW } }), task({ id: 'fresh' })]);
    const wrapper = mountView();
    await flushPromises();

    expect(tabValues(wrapper)).not.toContain('suspect');
  });

  it('可疑记录出现才给页签，点击后列表只剩它', async () => {
    h.setTasks([task({ id: 'bad', integrity: shortMark }), task({ id: 'ok', episodeNumber: 2 })]);
    const wrapper = mountView();
    await flushPromises();

    expect(tabValues(wrapper)).toContain('suspect');
    wrapper.get('[data-filter="suspect"]').trigger('click');
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['bad']);
  });

  it('可疑记录被清空后自动退回「全部」，不停在空页签上', async () => {
    h.setTasks([task({ id: 'bad', integrity: shortMark }), task({ id: 'ok', episodeNumber: 2 })]);
    const wrapper = mountView();
    await flushPromises();
    wrapper.get('[data-filter="suspect"]').trigger('click');
    await flushPromises();

    h.setTasks([task({ id: 'ok', integrity: { state: 'ok', checkedAt: NOW }, episodeNumber: 2 })]);
    await flushPromises();

    expect(tabValues(wrapper)).not.toContain('suspect');
    expect(renderedTaskIds(wrapper)).toEqual(['ok']);
  });

  it('详情给结论原文；非 TS 直链任务提供「重新下载」且需确认', async () => {
    h.setTasks([task({ id: 'bad', integrity: shortMark })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'bad');

    expect(wrapper.get('[data-test="integrity-line"]').text())
      .toBe('疑似不完整：仅记录字节的 30%');
    wrapper.get('[data-test="integrity-redownload"]').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmText: '重新下载' }));
    expect(h.redownload).toHaveBeenCalledWith('bad');
    expect(h.success).toHaveBeenCalledWith('已重新加入下载队列');
  });

  it('可修复的 TS 任务不重复给重下入口（走「安全重新下载」）', async () => {
    h.setTasks([task({
      id: 'ts',
      integrity: { ...shortMark, reason: 'peer-outlier' },
      format: 'hls',
      filePath: 'downloads/m1/m1-e1.ts',
    })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'ts');

    expect(wrapper.get('[data-test="integrity-line"]').text())
      .toBe('疑似不完整：仅同作品其它集的 30%，疑似分片缺失');
    expect(wrapper.find('[data-test="integrity-redownload"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('安全重新下载');
  });

  it('取消确认则不发起重下', async () => {
    h.confirm.mockResolvedValueOnce(false);
    h.setTasks([task({ id: 'bad', integrity: shortMark })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'bad');
    wrapper.get('[data-test="integrity-redownload"]').trigger('click');
    await flushPromises();

    expect(h.redownload).not.toHaveBeenCalled();
    expect(h.success).not.toHaveBeenCalled();
  });
});
