import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DownloadTask } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';

const h = vi.hoisted(() => ({
  setTasks: (_tasks: DownloadTask[]) => { void _tasks; },
  exportFile: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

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
  useToast: () => ({ success: h.success, error: h.error, info: h.info, action: vi.fn() }),
}));
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ confirm: vi.fn(async () => true) }) }));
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
    redownload: vi.fn(),
    exportFile: h.exportFile,
  },
}));
vi.mock('@/services/storageHeadroom', () => ({
  readHeadroom: () => Promise.resolve({ measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 }),
}));

/**
 * A6③ 的入口面：`exportFile` 此前全仓零调用点——函数写得再对，用户也点不到。
 *
 * 钉三件事：入口只在「已完成」出现（未完成点了必失败）；点击会把详情弹层关掉
 * （系统分享面板要占满整屏，弹层留在下面会在返回时吃掉第一下点击）；
 * 真失败必须说话，取消分享必须沉默（服务层已把 `Share canceled` 收成正常返回）。
 */

const NOW = 1_700_000_000_000;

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
    totalBytes: 1_000,
    downloadedBytes: 1_000,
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
        // 尊重 v-model：否则"弹层是否关掉"这条断言是摆设
        BottomSheet: { props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
        DownloadItem: {
          props: ['task'],
          emits: ['details'],
          template: `<article class="download-item" :data-task-id="task.id">
            <button class="download-item__main" type="button" @click="$emit('details', task)">详情</button>
          </article>`,
        },
      },
    },
  });
}

async function openDetail(wrapper: ReturnType<typeof mountView>, taskId: string): Promise<void> {
  wrapper.get(`[data-task-id="${taskId}"] .download-item__main`).trigger('click');
  await flushPromises();
}

beforeEach(() => {
  h.setTasks([]);
  h.exportFile.mockReset().mockResolvedValue(undefined);
  h.success.mockReset();
  h.error.mockReset();
  h.info.mockReset();
});

describe('DownloadsView 分享视频文件入口', () => {
  it('已完成任务的详情给入口，点击后按任务 id 导出并收起弹层', async () => {
    h.setTasks([task({ id: 'done' })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'done');

    expect(wrapper.get('[data-test="detail-export"]').text()).toBe('分享视频文件');
    wrapper.get('[data-test="detail-export"]').trigger('click');
    await flushPromises();

    expect(h.exportFile).toHaveBeenCalledWith('done');
    expect(wrapper.find('[data-test="detail-export"]').exists()).toBe(false);
  });

  it('未完成任务不给入口（点了必失败）', async () => {
    h.setTasks([
      task({ id: 'half', status: 'paused' }),
      task({ id: 'run', status: 'downloading' }),
      task({ id: 'bad', status: 'failed', errorMessage: '下载失败' }),
    ]);
    const wrapper = mountView();
    await flushPromises();

    for (const id of ['half', 'run', 'bad']) {
      await openDetail(wrapper, id);
      expect(wrapper.find('[data-test="detail-export"]').exists()).toBe(false);
    }
    expect(h.exportFile).not.toHaveBeenCalled();
  });

  it('导出真失败要说出来，而不是静默关掉弹层', async () => {
    const { AppError } = await import('@/shared/errors');
    h.setTasks([task({ id: 'done' })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'done');
    h.exportFile.mockRejectedValueOnce(new AppError('E_FILE_MISSING'));

    wrapper.get('[data-test="detail-export"]').trigger('click');
    await flushPromises();

    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('文件'));
    expect(h.success).not.toHaveBeenCalled();
  });

  it('用户在系统面板按返回不弹任何提示（服务层已按正常返回处理）', async () => {
    h.setTasks([task({ id: 'done' })]);
    const wrapper = mountView();
    await flushPromises();
    await openDetail(wrapper, 'done');

    wrapper.get('[data-test="detail-export"]').trigger('click');
    await flushPromises();

    expect(h.exportFile).toHaveBeenCalledWith('done');
    expect(h.error).not.toHaveBeenCalled();
    expect(h.info).not.toHaveBeenCalled();
    expect(h.success).not.toHaveBeenCalled();
  });
});
