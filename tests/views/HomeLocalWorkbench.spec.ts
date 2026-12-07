/**
 * HM-01 + IM-01 批次 C：首页本地片库工作台
 *
 * 锁住这两批的方向边界：
 * 1. 「目录授权」「文件索引」两行念的都是服务层事实（授权来自缓存，条数来自库里真实计数）；
 *    「修复队列」属 IM-04，仍写「尚未接入」，不伪造本地统计；
 * 2. 主按钮只在有能力的端可点，且在点击里直接拉起选择器（用户手势约束）；
 * 3. 豆瓣入口从首屏主位下移到继续观看之后；
 * 4. 跨源缓存区块暂命名为「最近内容」，避免误称本地扫描入库结果。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { DownloadTask, HistoryRecord, LocalRootRecord, MediaItem } from '@/types';

/**
 * 就绪卡只消费服务层的缓存与两个动作，mock 掉就不必为一张卡片打开 fake IndexedDB，
 * 也不依赖 happy-dom 是否提供 `showDirectoryPicker`（真实环境里两种分支都要测到）。
 */
const h = vi.hoisted(() => ({
  supported: true,
  addCalls: 0,
  rootsRef: null as unknown as { value: LocalRootRecord[] },
  runsRef: null as unknown as { value: Record<string, unknown> },
  counts: {} as Record<string, number>,
}));

vi.mock('@/services/localRootService', async () => {
  const { shallowRef } = await import('vue');
  const roots = shallowRef<LocalRootRecord[]>([]);
  h.rootsRef = roots;
  return {
    isCheckStale: () => false,
    localRootIdOf: (uri: string) => `lr:${uri}`,
    localRootService: {
      roots,
      capability: () =>
        Promise.resolve({
          supported: h.supported,
          mode: h.supported ? 'fs-access' : 'none',
          reason: h.supported ? null : 'fs_access_api_missing',
        }),
      list: () => Promise.resolve(roots.value),
      add: () => {
        h.addCalls += 1;
        return Promise.resolve(null);
      },
    },
  };
});

vi.mock('@/services/localScanService', async () => {
  const { shallowRef } = await import('vue');
  const runs = shallowRef<Record<string, unknown>>({});
  h.runsRef = runs;
  return {
    localScanService: {
      runs,
      get: (rootId: string) => runs.value[rootId] ?? null,
      loadLatest: async (ids: string[]) => {
        for (const id of ids) if (!(id in runs.value)) runs.value[id] = null;
        return runs.value;
      },
      history: async () => [],
      countFiles: async (rootId: string) => h.counts[rootId] ?? 0,
    },
  };
});

vi.mock('@/services/resumeFrameService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/resumeFrameService')>();
  return {
    ...actual,
    resumeFrameSupported: () => false,
    requestResumeFrames: vi.fn(),
    resumeFrameOf: () => null,
    resumeFrameKey: (path: string, positionSec: number) => `${path}:${positionSec}`,
  };
});

const routerPush = vi.fn();
vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/', query: {} }),
  useRouter: () => ({ push: routerPush, replace: vi.fn(), back: vi.fn() }),
  RouterLink: defineComponent({
    name: 'RouterLink',
    props: { to: { type: [String, Object], default: '' } },
    template: '<a><slot /></a>',
  }),
}));

import HomeView from '@/views/HomeView.vue';
import { useDownloadStore } from '@/stores/downloadStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useLibraryStore } from '@/stores/libraryStore';

const ROW = defineComponent({
  name: 'ContinueWatchingRow',
  props: {
    items: { type: Array, default: () => [] },
    frames: { type: Object, default: () => ({}) },
    compact: { type: Boolean, default: false },
  },
  template: '<div class="continue-row-stub" />',
});

function makeRecord(): HistoryRecord {
  return {
    id: 'h1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:0:2',
    episodeNumber: 2,
    title: '影片一',
    posterUrl: 'https://example.test/p.jpg',
    positionSec: 102.6,
    durationSec: 600,
    progress: 0.17,
    finished: false,
    totalEpisodes: 12,
    createdAt: 0,
    updatedAt: 0,
  } as HistoryRecord;
}

function makeMedia(): MediaItem {
  return {
    id: 'demo:m1',
    sourceId: 'demo',
    title: '影片一',
    posterUrl: 'https://example.test/p.jpg',
    year: 2024,
    type: 'movie',
    episodeCount: null,
    isDemo: false,
  } as MediaItem;
}

function makeRoot(overrides: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: `lr:${overrides.uri ?? 'local-fs:Movies'}`,
    platform: 'web',
    uri: 'local-fs:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: Date.now(),
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...overrides,
  } as LocalRootRecord;
}

async function mountHome() {
  const pinia = createPinia();
  setActivePinia(pinia);
  useHistoryStore().continueWatching = [makeRecord()];
  useDownloadStore().tasks = [] as unknown as DownloadTask[];
  const library = useLibraryStore();
  library.homeRecent = [makeMedia()];
  library.homeState = 'success';

  const wrapper = mount(HomeView, {
    global: {
      plugins: [pinia],
      // 面板由它自己的 spec 覆盖；这里要的是首页卡片本身的呈现与手势约束
      stubs: { ContinueWatchingRow: ROW, LocalRootSheet: true },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  routerPush.mockClear();
  h.supported = true;
  h.addCalls = 0;
  h.rootsRef.value = [];
  h.runsRef.value = {};
  h.counts = {};
});

describe('HomeView 本地片库工作台', () => {
  it('首屏主标题改为我的片库，并保留搜索入口', async () => {
    const wrapper = await mountHome();
    expect(wrapper.text()).toContain('我的片库');
    expect(wrapper.find('button[aria-label="搜索"]').exists()).toBe(true);
  });

  it('一个目录都没有时：授权行写「未添加」，入口可点但不编数字', async () => {
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');
    expect(localCard.text()).toContain('本地片库');
    expect(localCard.text()).toContain('未添加');
    expect(localCard.text()).toContain('文件索引');
    expect(localCard.text()).toContain('尚未接入');
    expect(localCard.text()).not.toMatch(/作品\s*0|文件\s*0/);

    const addDirectoryButton = localCard.get('button');
    expect(addDirectoryButton.text()).toContain('添加本地目录');
    expect(addDirectoryButton.attributes('disabled')).toBeUndefined();
    // 没有可管理的目录，就不给一个点开只剩空态的「目录管理」
    expect(localCard.text()).not.toContain('目录管理');
  });

  it('目录授权行念服务缓存的事实：可访问数与需处理数分别说出来', async () => {
    h.rootsRef.value = [
      makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies', state: 'granted' }),
      makeRoot({ uri: 'local-fs:Download', displayName: 'Download', state: 'revoked' }),
    ];
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('2 个已添加 · 1 个可访问 / 1 个需处理');
    expect(localCard.find('.local-card__value--warn').exists()).toBe(true);
    expect(localCard.text()).toContain('目录管理');
  });

  it('能力缺失：入口禁用并给出解释，不伪装成故障', async () => {
    h.supported = false;
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('该端不支持');
    expect(localCard.text()).toContain('File System Access API');
    expect(localCard.find('.local-card__error').exists()).toBe(false);
    expect(localCard.get('button.local-card__cta').attributes('disabled')).toBeDefined();
  });

  it('添加按钮在点击里直接拉起选择器，取消（null）不报错也不提示', async () => {
    const wrapper = await mountHome();
    await wrapper.get('button.local-card__cta').trigger('click');
    await flushPromises();

    expect(h.addCalls).toBe(1);
    expect(wrapper.find('.local-card__error').exists()).toBe(false);
  });

  it('豆瓣入口位于继续观看之后，最近内容区块文案不再误导为本地扫描', async () => {
    const wrapper = await mountHome();
    const sections = wrapper
      .findAll('[data-home-section]')
      .map((node) => node.attributes('data-home-section'));

    expect(sections).toEqual(['local', 'continue', 'douban', 'recent']);
    expect(wrapper.text()).toContain('最近内容');
    expect(wrapper.text()).not.toContain('最近添加');
  });

  // ===== IM-02 批次 D：「文件索引」行从占位变成事实 =====

  it('有目录但一轮都没扫过：索引行写「未扫描」，修复队列仍是占位', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('未扫描');
    expect(localCard.text()).toContain('可暂停、可续、可取消');
    // IM-04 没做，这一行不能跟着"活"起来
    expect(localCard.text()).toContain('修复队列');
    expect(localCard.text()).toContain('尚未接入');
  });

  it('索引条数取库里的真实计数，不是某一轮扫描的统计', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 4_210;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'completed',
        stats: { seen: 9, written: 9, skippedByExt: 0, dirs: 1, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('4,210 条');
    expect(localCard.text()).not.toContain('入库 9');
    expect(localCard.find('.local-card__value--ok').exists()).toBe(true);
  });

  it('扫描在跑：索引行实时说「扫描中」，并给出入口而不是假进度', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 120;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'running',
        stats: { seen: 200, written: 120, skippedByExt: 80, dirs: 3, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('扫描中 · 已入库 120');
    expect(localCard.text()).not.toContain('%');
  });

  it('有轮次失败或中断：索引数字照给，但底色与提示说出来处', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 800;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'interrupted',
        stats: { seen: 800, written: 800, skippedByExt: 0, dirs: 9, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('800 条');
    expect(localCard.find('.local-card__value--warn').exists()).toBe(true);
    expect(localCard.text()).toContain('1 轮扫描失败或已中断');
  });

  it('「本地扫描」按钮跳到控制页', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');
    const button = localCard.findAll('button').find((b) => b.text() === '本地扫描');

    expect(button).toBeTruthy();
    await button!.trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings/local-scan');
  });
});
