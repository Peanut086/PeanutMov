/**
 * HM-01 + IM-01 批次 C：首页本地片库工作台
 *
 * 锁住本批的方向边界：
 * 1. 「目录授权」这一行必须念服务层缓存的事实，另外两行仍写「尚未接入」，不伪造本地统计；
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
});
