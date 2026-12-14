import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DownloadTask } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';

const h = vi.hoisted(() => ({
  setTasks: (_tasks: DownloadTask[]) => { void _tasks; },
  observeFresh: [] as DownloadTask[],
  toastSuccess: vi.fn(),
  toastAction: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
}));

// store 走 ref + getter：完成提示走的正是「任务数组变了」那条 watch，挂载后换数组才驱动得了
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
  useToast: () => ({
    success: h.toastSuccess,
    error: h.toastError,
    info: h.toastInfo,
    action: h.toastAction,
  }),
}));
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ confirm: vi.fn(async () => true) }) }));
vi.mock('@/composables/useOnlineStatus', () => ({ useOnlineStatus: () => ({ isOffline: false }) }));
vi.mock('@/composables/useHaptic', () => ({ useHaptic: () => ({ haptic: vi.fn() }) }));
vi.mock('@/composables/useCompletionCeremony', () => ({
  useCompletionCeremony: () => ({
    celebrateId: null,
    celebrateSummary: false,
    observe: vi.fn(() => ({ fresh: h.observeFresh })),
  }),
}));
vi.mock('@/composables/useDebounce', () => ({
  // 聚合成一条的窗口在单测里不必真等：立即落账，才能断言「查看」挂在哪条上
  useDebounce: (fn: () => void) => Object.assign(fn, { flush: fn, cancel: vi.fn() }),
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
  },
}));
vi.mock('@/services/storageHeadroom', () => ({
  readHeadroom: () => Promise.resolve({ measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 }),
}));

/**
 * D-F②：完成提示自带「查看」，点了滚到那一行（设计稿 note 2252）。
 *
 * 提示原来只是说一声——用户听完「第 3 集已下载」要找它，还得自己在几十行里翻。
 * 两条边界：记录已经不在列表里就不挂「查看」（不承诺一个到不了的落点）；
 * 一条批次提示覆盖多集时，落点是其中第一个还在列表里的任务。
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
    // 文案优先吃 `episodeTitle`，让它跟着集号走，批次用例才看得出「点名前三集」
    episodeTitle: `第 ${overrides.episodeNumber ?? 1} 集`,
    posterUrl: null,
    url: 'https://cdn.example.com/a.ts',
    headers: {},
    format: 'hls',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 1000,
    downloadedBytes: 1000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/task-1.ts',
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
    attachTo: document.body,
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        PullToRefresh: { template: '<div><slot /></div>' },
        BottomSheet: { template: '<div><slot /></div>' },
        DownloadItem: {
          props: ['task', 'located'],
          // 定位按 `data-task-row` 找行，桩里少了这个锚点整条链路会静默失效
          template: `<article class="download-item" :data-task-row="task.id" :data-located="String(Boolean(located))" />`,
        },
      },
    },
  });
}

/** 换一批「本轮新完成」并让页面看到数组变化 */
async function complete(fresh: DownloadTask[], present: DownloadTask[]): Promise<void> {
  h.observeFresh = fresh;
  h.setTasks(present);
  await flushPromises();
}

describe('DownloadsView 完成提示的「查看」落点', () => {
  beforeEach(() => {
    h.observeFresh = [];
    h.setTasks([]);
    h.toastSuccess.mockReset();
    h.toastAction.mockReset();
    h.toastInfo.mockReset();
    h.toastError.mockReset();
  });

  it('单集完成挂「查看」，点了滚到那一行并点亮', async () => {
    const wrapper = mountView();
    await flushPromises();

    const fresh = task({ id: 'fresh-1' });
    await complete([fresh], [fresh]);

    expect(h.toastAction).toHaveBeenCalledTimes(1);
    expect(h.toastSuccess).not.toHaveBeenCalled();
    const [text, action, type] = h.toastAction.mock.calls[0];
    expect(text).toBe('「士兵突击」第 1 集已下载');
    expect(action.label).toBe('查看');
    expect(type).toBe('success');

    action.onClick();
    await flushPromises();

    expect(wrapper.get('[data-task-row="fresh-1"]').attributes('data-located')).toBe('true');
    wrapper.unmount();
  });

  it('批次提示点名前三集，落点是其中第一个还在列表里的任务', async () => {
    // 同一批次才会聚合成一条提示（无批号是四条「单独下载」，各弹各的）
    const rows = [
      task({ id: 'e1', episodeNumber: 1, batchId: 'batch_a' }),
      task({ id: 'e2', episodeNumber: 2, batchId: 'batch_a' }),
      task({ id: 'e3', episodeNumber: 3, batchId: 'batch_a' }),
      task({ id: 'e4', episodeNumber: 4, batchId: 'batch_a' }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await complete(rows, rows.slice(1));

    expect(h.toastAction).toHaveBeenCalledTimes(1);
    const [text, action] = h.toastAction.mock.calls[0];
    expect(text).toBe('「士兵突击」第 1 集、第 2 集、第 3 集等已下载（共 4 集）');

    action.onClick();
    await flushPromises();

    expect(wrapper.find('[data-located="true"]').attributes('data-task-row')).toBe('e2');
    wrapper.unmount();
  });

  it('记录已不在列表里时退回纯文案：不挂一个到不了的「查看」', async () => {
    const wrapper = mountView();
    await flushPromises();

    await complete([task({ id: 'ghost' })], [task({ id: 'other', episodeNumber: 9 })]);

    expect(h.toastAction).not.toHaveBeenCalled();
    expect(h.toastSuccess).toHaveBeenCalledWith('「士兵突击」第 1 集已下载');
    wrapper.unmount();
  });
});
