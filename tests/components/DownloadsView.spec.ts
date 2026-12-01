import { flushPromises, shallowMount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DownloadTask } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';
import DownloadSummary from '@/components/download/DownloadSummary.vue';
import { downloadRecordGroupKey } from '@/services/downloadBatch';

const h = vi.hoisted(() => ({
  tasks: [] as DownloadTask[],
  headroom: { measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 },
  removeMany: vi.fn(),
  confirm: vi.fn(),
  bringToFront: vi.fn(),
  retryBatch: vi.fn(),
}));

vi.mock('@/stores/downloadStore', () => ({
  useDownloadStore: () => ({
    state: 'ready',
    tasks: h.tasks,
    summary: {},
    error: null,
    postprocess: {},
    load: vi.fn().mockResolvedValue(undefined),
    calculateStorageUsage: vi.fn().mockResolvedValue({ totalBytes: 0, fileCount: 0, partialBytes: 0 }),
    removeMany: h.removeMany,
    remove: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    retry: vi.fn(),
    pauseAll: vi.fn(),
    resumeAll: vi.fn(),
    clearFailed: vi.fn(),
    clearCompleted: vi.fn(),
  }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

vi.mock('@/stores/uiStore', () => ({
  useUiStore: () => ({ confirm: h.confirm }),
}));

vi.mock('@/composables/useOnlineStatus', () => ({
  useOnlineStatus: () => ({ isOffline: false }),
}));

vi.mock('@/composables/useHaptic', () => ({
  useHaptic: () => ({ haptic: vi.fn() }),
}));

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
    bringToFront: h.bringToFront,
    retryBatch: h.retryBatch,
  },
}));
vi.mock('@/services/storageHeadroom', () => ({
  readHeadroom: () => Promise.resolve(h.headroom),
}));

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
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        PullToRefresh: { template: '<div><slot /></div>' },
        EmptyState: {
          props: ['title'],
          template: '<div class="empty-stub">{{ title }}</div>',
        },
        DownloadItem: {
          props: ['task', 'batchMode', 'selected'],
          emits: ['details', 'toggle-select'],
          template: `<article class="download-item" :data-task-id="task.id">
            <button class="download-item__main" type="button" @click="$emit('details', task)">详情</button>
            <button v-if="batchMode" class="download-item__select" type="button" @click="$emit('toggle-select', task)">选择</button>
          </article>`,
        },
      },
    },
  });
}

function renderedTaskIds(wrapper: ReturnType<typeof mountView>): string[] {
  return wrapper.findAll('.download-item').map((row) => row.attributes('data-task-id') ?? '');
}

function mediaKeys(wrapper: ReturnType<typeof mountView>): string[] {
  return wrapper.findAll('[data-media-group]').map((group) => group.attributes('data-media-group') ?? '');
}

function recordKey(overrides: Partial<DownloadTask> = {}): string {
  return downloadRecordGroupKey(task(overrides));
}

function mediaGroup(wrapper: ReturnType<typeof mountView>, overrides: Partial<DownloadTask> = {}) {
  return wrapper.get(`[data-media-group="${recordKey(overrides)}"]`);
}

describe('DownloadsView 下载记录', () => {
  beforeEach(() => {
    h.tasks = [];
    h.removeMany.mockReset().mockResolvedValue({ removed: 0, filesLeftBehind: 0, failed: 0 });
    h.confirm.mockReset().mockResolvedValue(true);
    h.bringToFront.mockReset().mockResolvedValue(undefined);
    h.retryBatch.mockReset().mockResolvedValue({ retried: 2 });
  });

  it('同一媒体跨批次只生成一个总组，组内按状态分节并预览最近两项', async () => {
    h.tasks = [
      task({ id: 'done-2', episodeNumber: 2, batchId: 'batch-old' }),
      task({ id: 'active', episodeNumber: 8, status: 'downloading', priority: 1, batchId: 'batch-new' }),
      task({ id: 'done-10', episodeNumber: 10, batchId: 'batch-old' }),
      task({ id: 'queued', episodeNumber: 16, status: 'queued', priority: 3, batchId: 'batch-new' }),
      task({ id: 'done-16', episodeNumber: 16, batchId: 'batch-new' }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(mediaKeys(wrapper)).toEqual([recordKey()]);
    expect(wrapper.findAll('.record-section')).toHaveLength(2);
    expect(wrapper.find('[aria-label="进行中下载"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="已完成下载"]').exists()).toBe(true);
    expect(renderedTaskIds(wrapper)).toEqual(['active', 'queued', 'done-10', 'done-16']);
    expect(wrapper.find('.completed-more').text()).toContain('展开其余 1 项');
  });

  it('同剧跨 mediaId 只显示一个总组，汇总按一部内容计算', async () => {
    h.tasks = [
      task({ id: 'a', mediaId: 'demo:a', episodeNumber: 1 }),
      task({ id: 'b', mediaId: 'demo:b', episodeNumber: 2, completedAt: NOW + 1 }),
      task({ id: 'active', mediaId: 'demo:c', episodeNumber: 3, status: 'downloading', priority: 1 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.findAll('.media-group')).toHaveLength(1);
    expect(wrapper.get('[data-media-group]').attributes('data-media-group')).toBe(recordKey());
    expect(wrapper.findComponent(DownloadSummary).props('mediaCount')).toBe(1);
    expect(renderedTaskIds(wrapper)).toEqual(['active', 'a', 'b']);
    expect(wrapper.find('.list-meta__count').text()).toContain('1 部内容');
  });

  it('下载中筛选跨批次仍按队列 priority 排序，不混入已完成任务', async () => {
    h.tasks = [
      task({ id: 'old', episodeNumber: 2, status: 'downloading', priority: 5, batchId: 'batch_100_old' }),
      task({ id: 'new', episodeNumber: 8, status: 'downloading', priority: 1, batchId: 'batch_200_new' }),
      task({ id: 'paused', episodeNumber: 5, status: 'paused', priority: 3 }),
      task({ id: 'done', episodeNumber: 6 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('[data-filter="active"]').trigger('click');
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['new', 'paused', 'old']);
    expect(wrapper.find('[aria-label="已完成下载"]').exists()).toBe(false);
    expect(wrapper.find('[data-filter="active"]').attributes('aria-pressed')).toBe('true');
  });

  it('失败筛选为空时显示空状态，切换已完成后只展示完成项', async () => {
    h.tasks = [task({ id: 'done' })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('[data-filter="failed"]').trigger('click');
    await flushPromises();

    expect(wrapper.findAll('.download-item')).toHaveLength(0);
    expect(wrapper.text()).toContain('该状态下没有任务');

    await wrapper.find('[data-filter="completed"]').trigger('click');
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['done']);
    expect(wrapper.text()).not.toContain('该状态下没有任务');
  });

  it('搜索自动展开匹配项，媒体头的完整统计不随搜索缩小', async () => {
    h.tasks = [
      task({ id: 'a1', mediaId: 'demo:a', episodeNumber: 1 }),
      task({ id: 'a2', mediaId: 'demo:a', episodeNumber: 2 }),
      task({ id: 'a3', mediaId: 'demo:a', episodeNumber: 3 }),
      task({ id: 'b1', mediaId: 'demo:b', title: '绝命毒师', episodeNumber: 2, updatedAt: NOW + 10 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('#downloadSearch').setValue('第 2 集');
    await flushPromises();

    expect(mediaKeys(wrapper)).toEqual([
      recordKey({ mediaId: 'demo:b', title: '绝命毒师' }),
      recordKey(),
    ]);
    expect(renderedTaskIds(wrapper)).toEqual(['b1', 'a2']);
    const group = mediaGroup(wrapper);
    expect(group.text()).toContain('已下载 3 项');
    expect(group.find('.section-toggle').attributes('aria-expanded')).toBe('true');

    await wrapper.find('.search-clear').trigger('click');
    await flushPromises();
    expect(renderedTaskIds(wrapper)).toEqual(['b1', 'a2', 'a3']);
  });

  it('排序按钮在最近活动与剧名之间切换', async () => {
    h.tasks = [
      task({ id: 'a', mediaId: 'demo:a', title: 'A 剧', updatedAt: NOW }),
      task({ id: 'b', mediaId: 'demo:b', title: 'B 剧', updatedAt: NOW + 1 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(mediaKeys(wrapper)).toEqual([
      recordKey({ mediaId: 'demo:b', title: 'B 剧' }),
      recordKey({ mediaId: 'demo:a', title: 'A 剧' }),
    ]);
    await wrapper.find('.sort-button').trigger('click');
    expect(mediaKeys(wrapper)).toEqual([
      recordKey({ mediaId: 'demo:a', title: 'A 剧' }),
      recordKey({ mediaId: 'demo:b', title: 'B 剧' }),
    ]);
    await wrapper.find('.sort-button').trigger('click');
    expect(mediaKeys(wrapper)).toEqual([
      recordKey({ mediaId: 'demo:b', title: 'B 剧' }),
      recordKey({ mediaId: 'demo:a', title: 'A 剧' }),
    ]);
  });

  it('可统一展开或收起已完成内容', async () => {
    h.tasks = [1, 2, 3].map((episodeNumber) => task({ id: `e${episodeNumber}`, episodeNumber }));
    const wrapper = mountView();
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['e2', 'e3']);
    await wrapper.find('.list-meta .text-button').trigger('click');
    expect(renderedTaskIds(wrapper)).toEqual(['e1', 'e2', 'e3']);
    expect(wrapper.find('.section-toggle').attributes('aria-expanded')).toBe('true');

    await wrapper.find('.list-meta .text-button').trigger('click');
    expect(renderedTaskIds(wrapper)).toEqual(['e2', 'e3']);
  });

  it('媒体总组可折叠并重新展开', async () => {
    h.tasks = [task({ id: 'active', status: 'downloading' })];
    const wrapper = mountView();
    await flushPromises();

    const toggle = wrapper.find('.media-group__toggle');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
  });

  it('删除本剧已完成时覆盖跨 mediaId 的整组任务', async () => {
    h.tasks = [
      task({ id: 'a1', mediaId: 'demo:a', episodeNumber: 1 }),
      task({ id: 'b1', mediaId: 'demo:b', episodeNumber: 2, completedAt: NOW + 1 }),
      task({ id: 'active', mediaId: 'demo:b', episodeNumber: 3, status: 'downloading', priority: 1 }),
      task({ id: 'other', mediaId: 'demo:c', title: '绝命毒师', episodeNumber: 1 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await mediaGroup(wrapper).find('.section-delete').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '删除《士兵突击》的已完成任务？',
      danger: true,
    }));
    expect(h.removeMany).toHaveBeenCalledWith(['a1', 'b1'], true);
  });

  it('批量全选覆盖当前筛选的全部任务，包括折叠的已完成项', async () => {
    h.tasks = [1, 2, 3].map((episodeNumber) => task({ id: `e${episodeNumber}`, episodeNumber }));
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.header-batch').trigger('click');
    await wrapper.findAll('.batch-bar__btn--text')[0].trigger('click');
    expect(wrapper.find('.batch-bar__count').text()).toContain('已选 3 项');

    await wrapper.find('.batch-bar__btn--danger').trigger('click');
    await flushPromises();
    expect(h.removeMany).toHaveBeenCalledWith(['e1', 'e2', 'e3'], true);
  });

  it('多选态点击整行只切换选择，不打开详情弹层', async () => {
    h.tasks = [task({ id: 'q1', status: 'queued' })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.header-batch').trigger('click');
    await wrapper.find('.download-item__main').trigger('click');
    await flushPromises();

    expect(wrapper.find('.batch-bar__count').text()).toContain('已选 1 项');
    expect(wrapper.find('.task-detail').exists()).toBe(false);
  });

  it('排队任务的置顶能力保留在详情弹层', async () => {
    h.tasks = [task({ id: 'queued', status: 'queued' })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.download-item__main').trigger('click');
    await wrapper.findAll('.sheet-list__item').find((button) => button.text() === '置顶到队列前面')!.trigger('click');
    await flushPromises();

    expect(h.bringToFront).toHaveBeenCalledWith('queued');
  });

  it('同批失败任务仍调用整批重试', async () => {
    h.tasks = [
      task({ id: 'f1', episodeNumber: 1, status: 'failed', batchId: 'batch-failed' }),
      task({ id: 'f2', episodeNumber: 2, status: 'failed', batchId: 'batch-failed' }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.batch-retry').trigger('click');
    await flushPromises();
    expect(h.retryBatch).toHaveBeenCalledWith('batch-failed');
  });

  it('任务详情使用中文状态，不暴露内部状态值', async () => {
    h.tasks = [task({ id: 'failed', status: 'failed', errorMessage: '下载地址已过期' })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.download-item__main').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('状态：失败');
    expect(wrapper.text()).not.toContain('状态：failed');
    expect(wrapper.text()).toContain('下载地址已过期');
  });
});
describe('DownloadsView 入队空间提示（B2③）', () => {
  beforeEach(() => {
    h.tasks = [];
    h.headroom = { measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 };
  });

  it('一条记录都没有也提示水位：拦截后落到空列表才是最需要解释的一态', async () => {
    h.headroom = { measured: true, freeBytes: 420_000_000, minFreeBytes: 524_288_000, enough: false, checkedAt: 0 };
    const wrapper = mountView();
    await flushPromises();

    const hint = wrapper.find('[data-test="storage-tight-hint"]');
    expect(hint.exists()).toBe(true);
    expect(hint.attributes('role')).toBe('status');
    expect(hint.text()).toContain('新建下载已拦截');
  });

  it('空间够用或探测不到时不渲染提示', async () => {
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.find('[data-test="storage-tight-hint"]').exists()).toBe(false);

    h.headroom = { measured: true, freeBytes: 2_000_000_000, minFreeBytes: 524_288_000, enough: true, checkedAt: 0 };
    h.tasks = [task()];
    const second = mountView();
    await flushPromises();
    expect(second.find('[data-test="storage-tight-hint"]').exists()).toBe(false);
  });
});
