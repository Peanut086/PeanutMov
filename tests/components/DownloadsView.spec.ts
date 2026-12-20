import { flushPromises, shallowMount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppErrorShape, DownloadTask } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';
import DownloadSummary from '@/components/download/DownloadSummary.vue';
import { downloadRecordGroupKey } from '@/services/downloadBatch';

const h = vi.hoisted(() => ({
  tasks: [] as DownloadTask[],
  headroom: { measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 },
  /** 页面级错误（D-C 要按 `retryable` 决定给不给重试键） */
  error: null as AppErrorShape | null,
  offline: false,
  optimize: { active: false, done: 0, total: 0, percent: 0, title: null as string | null },
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  toastAction: vi.fn(),
  /** D-F：入口联动靠这两个参数，逐条用例按需改 */
  query: {} as Record<string, string>,
  routerPush: vi.fn(),
  /** D-F：完成提示的「查看」要能把行认出来，`observe` 交回的即「本轮新完成」 */
  observeFresh: [] as DownloadTask[],
  removeMany: vi.fn(),
  confirm: vi.fn(),
  bringToFront: vi.fn(),
  retryBatch: vi.fn(),
  clearCompleted: vi.fn(),
}));

vi.mock('@/stores/downloadStore', () => ({
  useDownloadStore: () => ({
    state: 'ready',
    tasks: h.tasks,
    summary: {},
    error: h.error,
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
    clearCompleted: h.clearCompleted,
  }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: h.routerPush, replace: vi.fn() }),
  useRoute: () => ({ query: h.query }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: h.toastSuccess,
    error: h.toastError,
    info: h.toastInfo,
    action: h.toastAction,
  }),
}));

vi.mock('@/stores/uiStore', () => ({
  useUiStore: () => ({ confirm: h.confirm }),
}));

vi.mock('@/composables/useOnlineStatus', () => ({
  useOnlineStatus: () => ({ isOffline: h.offline }),
}));

vi.mock('@/composables/useHaptic', () => ({
  useHaptic: () => ({ haptic: vi.fn() }),
}));

vi.mock('@/composables/useCompletionCeremony', () => ({
  useCompletionCeremony: () => ({
    celebrateId: null,
    celebrateSummary: false,
    observe: vi.fn(() => ({ fresh: h.observeFresh })),
  }),
}));

vi.mock('@/composables/useDebounce', () => ({
  useDebounce: (fn: () => void) => Object.assign(fn, { flush: vi.fn(), cancel: vi.fn() }),
}));

vi.mock('@/services/sparkField', () => ({ attachSparkCanvas: vi.fn() }));
vi.mock('@/services/events', () => ({ appEvents: { on: vi.fn(() => vi.fn()) } }));
vi.mock('@/services/offlineRemuxMigration', () => ({
  getOfflineOptimizeState: () => h.optimize,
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

function mountView(mountOptions: Record<string, unknown> = {}) {
  return shallowMount(DownloadsView, {
    ...mountOptions,
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        PullToRefresh: { template: '<div><slot /></div>' },
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div class="sheet-stub" :data-title="title" :data-open="String(Boolean(modelValue))"><slot /></div>',
        },
        EmptyState: {
          props: ['title', 'description', 'actionText', 'secondaryActionText'],
          emits: ['action', 'secondary-action'],
          template: `<div class="empty-stub" :data-description="description ?? ''" :data-action="actionText ?? ''"
            :data-secondary="secondaryActionText ?? ''">{{ title }}
            <button v-if="actionText" class="empty-stub__action" type="button" @click="$emit('action')">{{ actionText }}</button>
            <button v-if="secondaryActionText" class="empty-stub__secondary" type="button"
              @click="$emit('secondary-action')">{{ secondaryActionText }}</button>
          </div>`,
        },
        // 用真实组件而不是 stub：D-C 的出口是具名插槽，上一版 stub 恰好把
        // 「插槽没接上」这个缺陷盖住了（按钮写成了默认插槽，整条出口不渲染）
        OfflineBanner: false,
        DownloadItem: {
          props: ['task', 'batchMode', 'selected', 'located'],
          emits: ['details', 'toggle-select'],
          // `data-task-row` 是真实组件挂的锚点，D-F 的定位就按它找行；桩里少了这个属性，
          // 「定位」这条链路会在测试里静默失效
          template: `<article class="download-item" :data-task-id="task.id" :data-task-row="task.id" :data-located="String(Boolean(located))">
            <button class="download-item__main" type="button" @click="batchMode ? $emit('toggle-select', task) : $emit('details', task)">详情</button>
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
    expect(wrapper.find('.completed-more').text()).toContain('展开其余 1 集');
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

  it('页签改名并常驻计数，计数不随当前页签变化（UI-D-A）', async () => {
    h.tasks = [
      task({ id: 'downloading', episodeNumber: 1, status: 'downloading' }),
      task({ id: 'paused', episodeNumber: 2, status: 'paused' }),
      task({ id: 'failed', episodeNumber: 3, status: 'failed' }),
      task({ id: 'canceled', episodeNumber: 4, status: 'canceled' }),
      task({ id: 'done', episodeNumber: 5 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    const readTabs = () => wrapper.findAll('.filter-tab').map((tab) => tab.text());
    expect(readTabs().map((text) => text.replace(/\d+$/, ''))).toEqual(['全部', '进行中', '已完成', '需处理']);
    expect(readTabs().map((text) => text.replace(/\D/g, ''))).toEqual(['5', '2', '1', '2']);

    // 已取消任务第一次有了能筛到它的页签
    await wrapper.find('[data-filter="failed"]').trigger('click');
    await flushPromises();
    expect(renderedTaskIds(wrapper).slice().sort()).toEqual(['canceled', 'failed']);
    expect(readTabs().map((text) => text.replace(/\D/g, ''))).toEqual(['5', '2', '1', '2']);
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
    expect(group.text()).toContain('已下载 3 集');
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

  /** R3｜禁用态自带原因：按钮留着但要知道为什么点不动，两种禁用原因分别是两句话 */
  it('展开已完成按钮禁用时把原因写进 title', async () => {
    h.tasks = [task({ id: 'active', episodeNumber: 1, status: 'downloading' })];
    const wrapper = mountView();
    await flushPromises();

    const btn = wrapper.find('.list-meta .text-button');
    expect(btn.attributes('disabled')).toBeDefined();
    expect(btn.attributes('title')).toContain('当前筛选下没有已完成的下载');

    await wrapper.find('#downloadSearch').setValue('集');
    await flushPromises();
    expect(btn.text()).toBe('搜索自动展开');
    expect(btn.attributes('title')).toContain('搜索期已自动展开');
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

  /**
   * D-B｜收起态预览的是「最近完成的两集」，不是集号最大的两集。
   * 老实现 `slice(-2)` 取的是排完序（集号升序）的尾巴，等于按集号挑；
   * 这里刻意让大集号最早完成，两种口径给出不同答案，断言才分得开。
   */
  it('已完成折叠预览按完成时间取最近两集，渲染仍按集号升序', async () => {
    h.tasks = [
      task({ id: 'e1', episodeNumber: 1, completedAt: NOW + 30 }),
      task({ id: 'e2', episodeNumber: 2, completedAt: NOW + 10 }),
      task({ id: 'e3', episodeNumber: 3, completedAt: NOW + 20 }),
      task({ id: 'e4', episodeNumber: 4, completedAt: NOW + 40 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['e1', 'e4']);
    expect(wrapper.find('.completed-more').text()).toContain('展开其余 2 集');
  });

  it('组头有读屏标签且动词跟着展开态走，进度读数写明按集口径', async () => {
    h.tasks = [
      task({ id: 'e1', episodeNumber: 1, completedAt: NOW + 30 }),
      task({ id: 'e2', episodeNumber: 2, completedAt: NOW + 10 }),
      task({ id: 'e3', episodeNumber: 3, completedAt: NOW + 20 }),
      task({ id: 'e4', episodeNumber: 4, completedAt: NOW + 40 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    const toggle = wrapper.find('.media-group__toggle');
    expect(toggle.attributes('aria-label')).toBe('士兵突击 下载记录，点按展开');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-label')).toBe('士兵突击 下载记录，点按折叠');
    expect(wrapper.find('.section-toggle').attributes('aria-label'))
      .toBe('已完成 4 集，点按展开');

    const progress = wrapper.find('.media-group__progress').text();
    expect(progress).toContain('按集 4/4');
    expect(progress).toContain('已完成部分');
  });

  /** 单片/电影记录没有集号，统一改成「集」会把「已下载 1 部影片」说成一集 */
  it('无集号的记录仍按「项」计数，不硬套「集」', async () => {
    h.tasks = [task({ id: 'movie', title: '肖申克的救赎', episodeNumber: null })];
    const wrapper = mountView();
    await flushPromises();

    const group = mediaGroup(wrapper, { title: '肖申克的救赎', episodeNumber: null });
    expect(group.text()).toContain('已下载 1 项');
    expect(group.find('.media-group__progress').text()).toContain('按项 1/1');
  });

  /**
   * D-B 红线：折叠意图归一后，搜索期的临时压低不得改写用户搜索外的选择（R6）。
   * 搜索自动展开 → 组内点一下是「压低」，退出搜索要回到用户原来放的位置。
   */
  it('搜索期折叠只压渲染，退出搜索回到用户原来的展开意图', async () => {
    h.tasks = [
      task({ id: 'a1', mediaId: 'demo:a', title: '士兵突击', episodeNumber: 1 }),
      task({ id: 'b1', mediaId: 'demo:b', title: '绝命毒师', episodeNumber: 2 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    // 用户把士兵突击主动展开（绝命毒师保持默认折叠）
    await mediaGroup(wrapper).find('.media-group__toggle').trigger('click');
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('true');

    await wrapper.find('#downloadSearch').setValue('集');
    await flushPromises();
    // 搜索期两组都自动展开
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('true');
    expect(mediaGroup(wrapper, { mediaId: 'demo:b', title: '绝命毒师' })
      .find('.media-group__toggle').attributes('aria-expanded')).toBe('true');

    // 搜索期内压回士兵突击
    await mediaGroup(wrapper).find('.media-group__toggle').trigger('click');
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('false');

    await wrapper.find('.search-clear').trigger('click');
    await flushPromises();
    // 回到用户意图：主动展开过的那组仍展开，没表过态的那组回到默认折叠
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('true');
    expect(mediaGroup(wrapper, { mediaId: 'demo:b', title: '绝命毒师' })
      .find('.media-group__toggle').attributes('aria-expanded')).toBe('false');
  });

  /** 换词等价于重新搜索：上一轮手动压住的组不能带着折叠进新结果 */
  it('搜索词变化即重置临时压低，每组重新自动展开', async () => {
    h.tasks = [
      task({ id: 'a1', mediaId: 'demo:a', title: '士兵突击', episodeNumber: 1 }),
      task({ id: 'b1', mediaId: 'demo:b', title: '绝命毒师', episodeNumber: 2 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('#downloadSearch').setValue('集');
    await flushPromises();
    await mediaGroup(wrapper).find('.media-group__toggle').trigger('click');
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('false');

    await wrapper.find('#downloadSearch').setValue('突击');
    await flushPromises();
    expect(mediaGroup(wrapper).find('.media-group__toggle').attributes('aria-expanded')).toBe('true');
  });

  /** 两组同键是归一后唯一新长出来的串扰面：压低键必须带簇前缀 */
  it('搜索期压住已完成小节不影响同一组的媒体头', async () => {
    h.tasks = [
      task({ id: 'a1', episodeNumber: 1 }),
      task({ id: 'a2', episodeNumber: 2 }),
      task({ id: 'a3', episodeNumber: 3 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('#downloadSearch').setValue('集');
    await flushPromises();
    await wrapper.find('.section-toggle').trigger('click');

    expect(wrapper.find('.section-toggle').attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('.media-group__toggle').attributes('aria-expanded')).toBe('true');
  });

  /** D-B 红线：折叠意图挂在组键上，切页签与重排都不得把它洗掉 */
  it('切页签再切回来，用户手动放开的组仍保持放开', async () => {
    h.tasks = [
      task({ id: 'a1', mediaId: 'demo:a', title: '士兵突击', episodeNumber: 1 }),
      task({ id: 'b1', mediaId: 'demo:b', title: '绝命毒师', episodeNumber: 2, status: 'downloading', priority: 1 }),
    ];
    const wrapper = mountView();
    await flushPromises();

    const soldierToggle = () => mediaGroup(wrapper).find('.media-group__toggle');
    expect(soldierToggle().attributes('aria-expanded')).toBe('false');
    await soldierToggle().trigger('click');
    expect(soldierToggle().attributes('aria-expanded')).toBe('true');

    await wrapper.find('[data-filter="active"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-filter="all"]').trigger('click');
    await flushPromises();

    expect(soldierToggle().attributes('aria-expanded')).toBe('true');
  });

  it('已完成小节收起后切页签再回来仍是收起', async () => {
    h.tasks = [1, 2, 3].map((episodeNumber) => task({ id: `e${episodeNumber}`, episodeNumber }));
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('[data-filter="completed"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('.section-toggle').attributes('aria-expanded')).toBe('true');

    await wrapper.find('.section-toggle').trigger('click');
    expect(wrapper.find('.section-toggle').attributes('aria-expanded')).toBe('false');

    await wrapper.find('[data-filter="all"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-filter="completed"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('.section-toggle').attributes('aria-expanded')).toBe('false');
    expect(renderedTaskIds(wrapper)).toEqual(['e2', 'e3']);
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

/**
 * D-C（R3 坏消息自带出口 / R9 空态给下一步）：断言的是「每条坏消息都当场给得出下一步」，
 * 而不是文案措辞——红线是原有的「下一步」按钮一个都不能退化成纯文本。
 */
describe('DownloadsView 坏消息自带出口（D-C）', () => {
  beforeEach(() => {
    h.tasks = [];
    h.headroom = { measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 };
    h.error = null;
    h.offline = false;
    h.optimize = { active: false, done: 0, total: 0, percent: 0, title: null };
    h.confirm.mockReset().mockResolvedValue(true);
    h.clearCompleted.mockReset().mockResolvedValue({ removed: 1, filesLeftBehind: 0 });
    h.toastSuccess.mockReset();
    h.toastInfo.mockReset();
    h.toastError.mockReset();
  });

  afterEach(() => {
    // 上面几个用例把 clipboard 换成了自己的假实现，抹掉这层自有属性交回 jsdom 默认
    delete (window.navigator as { clipboard?: unknown }).clipboard;
  });

  it('空间紧张降级为状态行：不占错误卡的皮，且自带清理入口', async () => {
    h.tasks = [task()];
    h.headroom = { measured: true, freeBytes: 420_000_000, minFreeBytes: 524_288_000, enough: false, checkedAt: 0 };
    const wrapper = mountView();
    await flushPromises();

    const hint = wrapper.get('[data-test="storage-tight-hint"]');
    expect(hint.classes()).toContain('downloads-note');
    expect(wrapper.find('.downloads-error').exists()).toBe(false);
    await hint.get('button').trigger('click');
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ danger: true }));
    expect(h.clearCompleted).toHaveBeenCalled();
  });

  it('不可重试的页面错误不给重试键，改为给一份能带走的错误码', async () => {
    h.tasks = [task()];
    h.error = {
      code: 'E_STORAGE_QUOTA',
      message: '本地存储不可用',
      detail: 'ENOENT',
      retryable: false,
      httpStatus: null,
    };
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = mountView();
    await flushPromises();

    const card = wrapper.get('.downloads-error');
    expect(card.attributes('role')).toBe('alert');
    const labels = card.findAll('button').map((btn) => btn.text());
    expect(labels).not.toContain('重试');
    expect(labels).toContain('复制错误码');

    await card.get('button').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('code=E_STORAGE_QUOTA'));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('detail=ENOENT'));
    expect(h.toastSuccess).toHaveBeenCalledWith('已复制错误码');
  });

  it('可重试的错误保留重试键', async () => {
    h.tasks = [task()];
    h.error = { code: 'E_NETWORK', message: '网络中断', detail: null, retryable: true, httpStatus: 503 };
    const wrapper = mountView();
    await flushPromises();

    const labels = wrapper.get('.downloads-error').findAll('button').map((btn) => btn.text());
    expect(labels).toContain('重试');
    expect(labels).toContain('复制错误码');
  });

  it('非安全上下文没有剪贴板时，退成可见文案而不是谎报已复制', async () => {
    h.tasks = [task()];
    h.error = { code: 'E_NETWORK', message: '网络中断', detail: null, retryable: true, httpStatus: null };
    Object.defineProperty(window.navigator, 'clipboard', { value: undefined, configurable: true });
    const wrapper = mountView();
    await flushPromises();

    const copy = wrapper
      .get('.downloads-error')
      .findAll('button')
      .find((btn) => btn.text() === '复制错误码');
    await copy?.trigger('click');
    await flushPromises();

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('code=E_NETWORK'));
  });

  it('剪贴板写入被拒时同样退成可见文案', async () => {
    h.tasks = [task()];
    h.error = { code: 'E_NETWORK', message: '网络中断', detail: null, retryable: true, httpStatus: null };
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = mountView();
    await flushPromises();

    const copy = wrapper
      .get('.downloads-error')
      .findAll('button')
      .find((btn) => btn.text() === '复制错误码');
    await copy?.trigger('click');
    await flushPromises();

    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('message=网络中断'));
  });

  it('离线横幅自带「只看已完成」，一点就把页签切过去', async () => {
    h.tasks = [task()];
    h.offline = true;
    const wrapper = mountView();
    await flushPromises();

    const action = wrapper.get('.offline-banner .banner-action');
    expect(action.text()).toBe('只看已完成');
    await action.trigger('click');
    expect(wrapper.get('[data-filter="completed"]').attributes('aria-pressed')).toBe('true');
  });

  it('已在「已完成」页签时横幅不再给重复出口', async () => {
    h.tasks = [task()];
    h.offline = true;
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-filter="completed"]').trigger('click');

    expect(wrapper.find('.offline-banner .banner-action').exists()).toBe(false);
  });

  it('筛选空态回显生效页签，搜索空态再多给一条放宽的路', async () => {
    h.tasks = [task()];
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-filter="failed"]').trigger('click');
    await flushPromises();

    const idle = wrapper.get('.empty-stub');
    expect(idle.attributes('data-description')).toContain('已筛「需处理」');
    expect(idle.attributes('data-action')).toBe('查看全部');
    expect(idle.attributes('data-secondary')).toBe('');

    await wrapper.find('#downloadSearch').setValue('不存在的剧名');
    await flushPromises();

    const searched = wrapper.get('.empty-stub');
    expect(searched.attributes('data-description')).toContain('已筛「需处理」');
    expect(searched.attributes('data-description')).toContain('不存在的剧名');
    expect(searched.attributes('data-action')).toBe('清除搜索');
    expect(searched.attributes('data-secondary')).toBe('放宽到「全部」');
  });

  it('空态第二出口把页签收回「全部」，搜索词留着', async () => {
    h.tasks = [task()];
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-filter="failed"]').trigger('click');
    await wrapper.find('#downloadSearch').setValue('不存在的剧名');
    await flushPromises();

    await wrapper.get('.empty-stub__secondary').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-filter="all"]').attributes('aria-pressed')).toBe('true');
    expect((wrapper.get('#downloadSearch').element as HTMLInputElement).value).toBe('不存在的剧名');
  });

  it('正在优化的提示写明代价，不谎称可以暂停', async () => {
    h.tasks = [task()];
    h.optimize = { active: true, done: 2, total: 9, percent: 0.3, title: '士兵突击' };
    const wrapper = mountView();
    await flushPromises();

    const hint = wrapper.get('.optimizing-hint');
    expect(hint.text()).toContain('正在优化离线文件 3/9');
    expect(hint.text()).toContain('只在下载队列空闲时进行');
    expect(hint.text()).toContain('不可手动暂停');
  });

  it('重试本批把可重试数量写进 title，批量操作中换成等待原因', async () => {
    h.tasks = [
      task({ id: 'f1', status: 'failed', batchId: 'batch-a' }),
      task({ id: 'f2', status: 'failed', batchId: 'batch-a' }),
      task({ id: 'f3', status: 'canceled', batchId: 'batch-a' }),
    ];
    const wrapper = mountView();
    await flushPromises();

    const retry = wrapper.get('.batch-retry');
    expect(retry.text()).toBe('重试本批');
    expect(retry.attributes('title')).toBe('重试本批 2 个失败任务');
  });
});

/**
 * D-D（R7 危险动作先报账 + 批量条）：断言「按下删除之前就知道会没掉什么」，
 * 红线是既有禁用语义（未选不可删、批量操作中不可删）只能加解释、不能放松。
 */
describe('DownloadsView 批量删除先报账（D-D）', () => {
  /** 2 GiB 已完成 + 1 GiB 已落盘的下载中 + 一个字节都没有的失败项 */
  const GIB = 1024 * 1024 * 1024;

  beforeEach(() => {
    h.tasks = [
      task({ id: 'c1', episodeNumber: 1, totalBytes: 2 * GIB, downloadedBytes: 2 * GIB }),
      task({
        id: 'p1',
        episodeNumber: 2,
        status: 'downloading',
        totalBytes: 3 * GIB,
        downloadedBytes: GIB,
        speedBps: 0,
      }),
      task({
        id: 'f3',
        episodeNumber: 3,
        status: 'failed',
        totalBytes: 2 * GIB,
        downloadedBytes: 0,
        filePath: null,
        blobKey: null,
      }),
    ];
    h.confirm.mockReset().mockResolvedValue(true);
    h.removeMany.mockReset().mockResolvedValue({ removed: 3, filesLeftBehind: 0, failed: 0 });
  });

  async function mountedInBatchMode() {
    const wrapper = mountView();
    await flushPromises();
    await wrapper.find('.header-batch').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('批量栏是工具栏，计数带释放量口径且会播报', async () => {
    const wrapper = await mountedInBatchMode();

    const bar = wrapper.get('.batch-bar');
    expect(bar.attributes('role')).toBe('toolbar');
    expect(bar.attributes('aria-label')).toBe('批量操作');
    const count = wrapper.get('.batch-bar__count');
    expect(count.attributes('aria-live')).toBe('polite');
    expect(count.text()).toBe('已选 0 项 · 先勾选要删除的任务');
  });

  it('全选后计数写成「已选 N 项 · 删除后释放约 X」，未完成只按已落盘计', async () => {
    const wrapper = await mountedInBatchMode();
    await wrapper.findAll('.batch-bar__btn--text')[0].trigger('click');
    await flushPromises();

    // 2 GiB 完成 + 1 GiB 已落盘 + 0 = 3.0 GB（口径同组头「已完成部分」）
    expect(wrapper.get('.batch-bar__count').text()).toBe('已选 3 项 · 删除后释放约 3.0 GB');
  });

  it('确认框把范围与后果说全：几项、释放多少、几项未下完、几项没有本地文件', async () => {
    const wrapper = await mountedInBatchMode();
    await wrapper.findAll('.batch-bar__btn--text')[0].trigger('click');
    await wrapper.get('.batch-bar__btn--danger').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '删除 3 个任务？',
      message: '将删除 3 个任务；预计释放约 3.0 GB；2 个未下完，删掉需重新下载；1 个没有本地文件。此操作不可撤销。',
      danger: true,
    }));
    expect(h.removeMany).toHaveBeenCalledWith(expect.arrayContaining(['c1', 'p1', 'f3']), true);
    expect(h.removeMany.mock.calls[0][0]).toHaveLength(3);
  });

  it('一个字节都释放不了时写「不释放存储空间」而不是「释放约 0 MB」', async () => {
    h.tasks = [task({
      id: 'f3',
      status: 'failed',
      downloadedBytes: 0,
      totalBytes: 2 * GIB,
      filePath: null,
      blobKey: null,
    })];
    const wrapper = await mountedInBatchMode();
    await wrapper.get('.download-item__main').trigger('click');
    await wrapper.get('.batch-bar__btn--danger').trigger('click');
    await flushPromises();

    expect(h.confirm.mock.calls[0][0].message).toContain('不释放存储空间');
    expect(h.confirm.mock.calls[0][0].message).not.toContain('0 MB');
  });

  it('未勾选时删除键仍置灰，原因写在 title 与计数里', async () => {
    const wrapper = await mountedInBatchMode();
    const danger = wrapper.get('.batch-bar__btn--danger');

    expect(danger.attributes('disabled')).toBeDefined();
    expect(danger.attributes('title')).toBe('先勾选要删除的任务');
    await danger.trigger('click');
    expect(h.removeMany).not.toHaveBeenCalled();
  });

  it('批量栏出现时列表补等高留白，退出批量后收回', async () => {
    const wrapper = await mountedInBatchMode();
    expect(wrapper.get('.downloads-body').classes()).toContain('downloads-body--batch');

    await wrapper.find('.header-batch').trigger('click');
    await flushPromises();
    expect(wrapper.get('.downloads-body').classes()).not.toContain('downloads-body--batch');
  });
});

/**
 * D-E（弹层族对齐 + R7 确认框统一 + 下载设置桥）：操作面板每一项把「几个 / 释放多少 / 为什么按不动」
 * 写成行内副文案（触屏上没有 title），破坏性动作进确认框前先报账。
 * 红线：既有置灰条件与动作本身一个不改，只补解释与出口。
 */
describe('DownloadsView 操作面板把账写在面上（D-E）', () => {
  const GIB = 1024 * 1024 * 1024;

  function opsItem(wrapper: ReturnType<typeof mountView>, label: string) {
    const found = wrapper
      .findAll('.sheet-list--ops .sheet-list__item')
      .find((button) => button.text().startsWith(label));
    if (!found) throw new Error('操作面板缺项：' + label);
    return found;
  }

  function opsSheet(wrapper: ReturnType<typeof mountView>) {
    return wrapper.get('.sheet-stub[data-title="下载操作"]');
  }

  function sheetItemByText(wrapper: ReturnType<typeof mountView>, label: string) {
    const found = wrapper
      .findAll('.sheet-list__item')
      .find((button) => button.text() === label);
    if (!found) throw new Error('弹层缺项：' + label);
    return found;
  }

  beforeEach(() => {
    h.confirm.mockReset().mockResolvedValue(true);
    h.routerPush.mockReset();
    h.clearCompleted.mockReset().mockResolvedValue({ removed: 1, filesLeftBehind: 0 });
  });

  it('每项都有行内副文案：数量与释放量上屏，破坏性两项标红', async () => {
    h.tasks = [
      task({ id: 'd1', episodeNumber: 1, status: 'downloading', totalBytes: 2 * GIB, downloadedBytes: GIB, speedBps: 0 }),
      task({ id: 'u1', episodeNumber: 2, status: 'paused', pausedBy: 'user' }),
      task({ id: 'c1', episodeNumber: 3, totalBytes: 2 * GIB, downloadedBytes: 2 * GIB }),
      task({ id: 'c2', episodeNumber: 4, totalBytes: GIB, downloadedBytes: GIB }),
      task({ id: 'f1', episodeNumber: 5, status: 'failed', totalBytes: 2 * GIB, downloadedBytes: GIB }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(opsItem(wrapper, '全部暂停').find('small').text()).toBe('1 个在飞');
    expect(opsItem(wrapper, '全部继续').find('small').text()).toBe('1 个已暂停（含 1 个手动）');
    expect(opsItem(wrapper, '清除已完成记录').classes()).toContain('sheet-list__item--danger');
    expect(opsItem(wrapper, '清除已完成记录').find('small').text()).toBe('2 条 · 释放约 3.0 GB');
    expect(opsItem(wrapper, '清理失败任务').classes()).toContain('sheet-list__item--danger');
    expect(opsItem(wrapper, '清理失败任务').find('small').text()).toBe('1 个 · 释放约 1.0 GB');
    expect(opsItem(wrapper, '刷新').find('small').text()).toBe('重算占用与水位');
    expect(opsItem(wrapper, '下载设置').find('small').text()).toBe('限速 / 仅 Wi-Fi / 队列');
  });

  it('没有可操作对象时置灰并把原因写在行内，而不是点完才弹一句 toast', async () => {
    h.tasks = [task({ id: 'c1', totalBytes: 2 * GIB, downloadedBytes: 2 * GIB })];
    const wrapper = mountView();
    await flushPromises();

    for (const [label, reason] of [
      ['全部暂停', '当前没有下载中的任务'],
      ['全部继续', '当前没有已暂停的任务'],
      ['清理失败任务', '没有失败任务'],
    ] as const) {
      const item = opsItem(wrapper, label);
      expect(item.attributes('disabled')).toBeDefined();
      expect(item.find('small').text()).toBe(reason);
    }

    await opsItem(wrapper, '清理失败任务').trigger('click');
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.toastInfo).not.toHaveBeenCalled();
    expect(opsItem(wrapper, '清除已完成记录').attributes('disabled')).toBeUndefined();
  });

  it('清理失败：副文案与确认框同一个数，已取消不混进来（口径同 store 只删 failed）', async () => {
    h.tasks = [
      task({ id: 'f1', episodeNumber: 1, status: 'failed', totalBytes: 2 * GIB, downloadedBytes: GIB }),
      task({ id: 'x1', episodeNumber: 2, status: 'canceled', totalBytes: 2 * GIB, downloadedBytes: 0, filePath: null, blobKey: null }),
    ];
    const wrapper = mountView();
    await flushPromises();

    expect(opsItem(wrapper, '清理失败任务').find('small').text()).toBe('1 个 · 释放约 1.0 GB');

    await opsItem(wrapper, '清理失败任务').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '清理 1 个失败任务？',
      message: '1 项失败记录与其残留文件 · 释放约 1.0 GB。此操作不可撤销。',
      confirmText: '清理',
      danger: true,
    }));
  });

  it('刷新与下载设置都先收起面板，下载设置直达设置页', async () => {
    h.tasks = [task({ id: 'd1', status: 'downloading', speedBps: 0 })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.header-menu').trigger('click');
    await flushPromises();
    expect(opsSheet(wrapper).attributes('data-open')).toBe('true');

    await opsItem(wrapper, '刷新').trigger('click');
    await flushPromises();
    expect(opsSheet(wrapper).attributes('data-open')).toBe('false');

    await wrapper.find('.header-menu').trigger('click');
    await flushPromises();
    await opsItem(wrapper, '下载设置').trigger('click');
    await flushPromises();

    expect(h.routerPush).toHaveBeenCalledWith('/settings');
    expect(opsSheet(wrapper).attributes('data-open')).toBe('false');
  });

  it('详情面板把错误码、重试余量、线路上屏，错误原文降为二级', async () => {
    h.tasks = [task({
      id: 'f1',
      episodeNumber: 7,
      status: 'failed',
      errorCode: 'E_NETWORK',
      errorMessage: '网络不可用，请检查网络后重试',
      retries: 1,
      maxRetries: 2,
      lineId: 'line-2',
    })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.download-item__main').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-test="detail-error-code"]').text()).toBe('错误码：E_NETWORK');
    expect(wrapper.text()).toContain('重试：1/2 次');
    expect(wrapper.text()).toContain('线路：line-2');
    expect(wrapper.get('.task-detail__line--error').text()).toBe('网络不可用，请检查网络后重试');
  });

  it('已完成的详情不再给重试余量，线路缺失时写未记录而不是留空', async () => {
    h.tasks = [task({ id: 'c1', episodeNumber: 1 })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.download-item__main').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="detail-error-code"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('重试：');
    expect(wrapper.text()).toContain('线路：未记录');
  });

  it('清除已完成记录：确认框报条数与释放量，一字节不省时写不释放存储空间', async () => {
    h.tasks = [task({ id: 'c1', totalBytes: 2 * GIB, downloadedBytes: 2 * GIB })];
    const wrapper = mountView();
    await flushPromises();

    await opsItem(wrapper, '清除已完成记录').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '清除 1 条已完成记录？',
      message: '将删除已完成任务的记录与本地文件 · 释放约 2.0 GB。观看进度从未删除，此操作不可撤销。',
      danger: true,
    }));
    expect(h.clearCompleted).toHaveBeenCalledTimes(1);
  });

  it('没有落盘字节时清除已完成也只说不释放存储空间', async () => {
    h.tasks = [task({ id: 'c0', totalBytes: null, downloadedBytes: 0, filePath: null, blobKey: null })];
    const wrapper = mountView();
    await flushPromises();

    expect(opsItem(wrapper, '清除已完成记录').find('small').text()).toBe('1 条 · 不释放存储空间');

    await opsItem(wrapper, '清除已完成记录').trigger('click');
    await flushPromises();

    expect(h.confirm.mock.calls[0][0].message).toContain('不释放存储空间');
    expect(h.confirm.mock.calls[0][0].message).not.toContain('0 MB');
  });

  it('详情里删除单条同样先报账：标题问范围，正文说后果与释放量', async () => {
    h.tasks = [task({ id: 'c1', episodeNumber: 4, totalBytes: 2 * GIB, downloadedBytes: 2 * GIB })];
    const wrapper = mountView();
    await flushPromises();

    await wrapper.find('.download-item__main').trigger('click');
    await flushPromises();
    await sheetItemByText(wrapper, '删除任务与文件').trigger('click');
    await flushPromises();

    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: '删除「士兵突击 第 4 集」？',
      message: '将删除它的本地文件与记录 · 释放约 2.0 GB。观看进度从未删除，此操作不可撤销。',
      confirmText: '删除',
      danger: true,
    }));
  });
});

describe('DownloadsView 已完成封顶渲染（B2）', () => {
  beforeEach(() => {
    h.tasks = [];
    h.query = {};
    h.observeFresh = [];
  });

  function bigShow(count: number): DownloadTask[] {
    return Array.from({ length: count }, (_, i) => task({
      id: `e${i + 1}`,
      episodeNumber: i + 1,
      mediaId: 'demo:big',
      title: '长剧',
    }));
  }

  it('展开后只挂一档，「再显示」按档放行，账随放行收缩', async () => {
    h.tasks = bigShow(150);
    h.query = { filter: 'completed' };
    const wrapper = mountView();
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toHaveLength(60);
    const more = wrapper.findAll('.completed-more');
    expect(more).toHaveLength(1);
    expect(more[0].text()).toContain('再显示 60 集');
    await more[0].trigger('click');
    await flushPromises();
    expect(renderedTaskIds(wrapper)).toHaveLength(120);
    expect(wrapper.text()).toContain('再显示 30 集');
    await wrapper.findAll('.completed-more')[0].trigger('click');
    await flushPromises();
    expect(renderedTaskIds(wrapper)).toHaveLength(150);
    expect(wrapper.findAll('.completed-more')).toHaveLength(0);
  });

  it('正控制：不足一档时不出现「再显示」，收起态仍是两集预览', async () => {
    h.tasks = bigShow(40);
    const wrapper = mountView();
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toEqual(['e39', 'e40']);
    expect(wrapper.findAll('.completed-more')).toHaveLength(1);
    expect(wrapper.text()).toContain('展开其余 38 集');
  });

  it('深链到窗口外的集：先把它放进窗口再定位', async () => {
    h.tasks = bigShow(200);
    h.query = { filter: 'completed', taskId: 'e150' };
    const wrapper = mountView({ attachTo: document.body });
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toHaveLength(180);
    expect(wrapper.get('[data-task-row="e150"]').attributes('data-located')).toBe('true');
    wrapper.unmount();
  });
});


/**
 * D-F｜从别处跳进来时的落点。
 *
 * 通知、详情页回执、设置页入口都把落点写进 URL（`?filter=` / `?taskId=`），本页负责兑现。
 * 兑现不了时要退回「什么都不变」：一个认不得的参数不该把列表筛成空的。
 */
describe('DownloadsView 入口联动（?filter= / ?taskId=）', () => {
  beforeEach(() => {
    h.tasks = [];
    h.query = {};
    h.observeFresh = [];
    h.toastAction.mockReset();
    h.toastSuccess.mockReset();
  });

  function pressedFilter(wrapper: ReturnType<typeof mountView>): string {
    const on = wrapper.findAll('.filter-tab').find((tab) => tab.attributes('aria-pressed') === 'true');
    return on?.attributes('data-filter') ?? '(none)';
  }

  it('带 ?filter= 进来就落在该页签；不带时与今天一致落在「全部」', async () => {
    h.tasks = [task({ id: 'a1', status: 'downloading' }), task({ id: 'b1' })];
    h.query = { filter: 'completed' };
    const wrapper = mountView();
    await flushPromises();

    expect(pressedFilter(wrapper)).toBe('completed');
    expect(renderedTaskIds(wrapper)).toEqual(['b1']);
    wrapper.unmount();

    h.query = {};
    const plain = mountView();
    await flushPromises();
    expect(pressedFilter(plain)).toBe('all');
  });

  it('认不得的 ?filter= 什么也不改（不能因为一个错参数把列表筛空）', async () => {
    h.tasks = [task({ id: 'b1' })];
    h.query = { filter: 'not-a-filter' };
    const wrapper = mountView();
    await flushPromises();

    expect(pressedFilter(wrapper)).toBe('all');
    expect(wrapper.find('.empty-stub').exists()).toBe(false);
    wrapper.unmount();
  });

  it('「不完整」页签没货时不按参数切过去，有货时才落上去', async () => {
    h.tasks = [task({ id: 'b1' })];
    h.query = { filter: 'suspect' };
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.find('[data-filter="suspect"]').exists()).toBe(false);
    expect(pressedFilter(wrapper)).toBe('all');
    wrapper.unmount();

    h.tasks = [task({ id: 'bad', integrity: { state: 'suspect', reason: 'artifact-short', checkedAt: NOW } })];
    const suspect = mountView();
    await flushPromises();
    expect(pressedFilter(suspect)).toBe('suspect');
  });

  it('?taskId= 指到收起态藏起来的已完成行：先展开再点亮它', async () => {
    h.tasks = [
      task({ id: 'c1', episodeNumber: 1, completedAt: NOW }),
      task({ id: 'c2', episodeNumber: 2, completedAt: NOW - 5 }),
      task({ id: 'c3', episodeNumber: 3, completedAt: NOW - 10 }),
    ];

    // 正控制：不带参数时这一行压根没渲染（已完成默认只露最近两集）
    const plain = mountView({ attachTo: document.body });
    await flushPromises();
    expect(plain.find('[data-task-row="c3"]').exists()).toBe(false);
    plain.unmount();

    h.query = { taskId: 'c3' };
    const wrapper = mountView({ attachTo: document.body });
    await flushPromises();

    expect(renderedTaskIds(wrapper)).toContain('c3');
    expect(wrapper.get('[data-task-row="c3"]').attributes('data-located')).toBe('true');
    expect(wrapper.get('[data-task-row="c1"]').attributes('data-located')).toBe('false');
    wrapper.unmount();
  });

  it('任务不在 ?filter= 的口径里时先放宽页签：定位优先于筛选', async () => {
    h.tasks = [task({ id: 'dl', status: 'downloading' }), task({ id: 'b1' })];
    h.query = { filter: 'completed', taskId: 'dl' };
    const wrapper = mountView({ attachTo: document.body });
    await flushPromises();

    expect(pressedFilter(wrapper)).toBe('all');
    expect(wrapper.get('[data-task-row="dl"]').attributes('data-located')).toBe('true');
    wrapper.unmount();
  });

  it('指到已经不存在的任务时静默：不改页签也不报错', async () => {
    h.tasks = [task({ id: 'b1' })];
    h.query = { filter: 'failed', taskId: 'gone' };
    const wrapper = mountView({ attachTo: document.body });
    await flushPromises();

    expect(pressedFilter(wrapper)).toBe('failed');
    expect(wrapper.find('[data-located="true"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
