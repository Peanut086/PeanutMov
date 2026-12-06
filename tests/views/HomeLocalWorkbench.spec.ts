/**
 * HM-01：首页本地片库工作台壳
 *
 * 锁住本批的方向边界：
 * 1. 首屏先展示真实接入状态，不伪造本地统计；
 * 2. 豆瓣入口从首屏主位下移到继续观看之后；
 * 3. 跨源缓存区块暂命名为「最近内容」，避免误称本地扫描入库结果。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { DownloadTask, HistoryRecord, MediaItem } from '@/types';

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
      stubs: { ContinueWatchingRow: ROW },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  routerPush.mockClear();
});

describe('HomeView 本地片库工作台壳', () => {
  it('首屏主标题改为我的片库，并保留搜索入口', async () => {
    const wrapper = await mountHome();
    expect(wrapper.text()).toContain('我的片库');
    expect(wrapper.find('button[aria-label="搜索"]').exists()).toBe(true);
  });

  it('本地片库卡显示真实接入状态，添加目录入口为禁用态', async () => {
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');
    expect(localCard.text()).toContain('本地片库');
    expect(localCard.text()).toContain('尚未接入');
    expect(localCard.text()).toContain('不会伪造本地片库统计');
    expect(localCard.text()).not.toMatch(/作品\s*0|文件\s*0/);

    const addDirectoryButton = localCard.get('button');
    expect(addDirectoryButton.text()).toContain('添加本地目录');
    expect(addDirectoryButton.attributes('disabled')).toBeDefined();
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
