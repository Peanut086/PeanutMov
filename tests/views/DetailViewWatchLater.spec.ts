/**
 * 详情页「更多操作 → 稍后再看」（X3 入口之一）
 *
 * 服务层与片单页各自钉过「库里是什么样」和「入口摆在哪」，这里只剩界面才会做错的那件事：
 * **按钮有没有接到 `collectionStore` 的正确动作上，带过去的又是哪一份对象**。
 * 模板里绑错一个名字，vue-tsc 查不出来（历史上踩过），所以要点真按钮、读真库。
 *
 * 第二条锁的是「重复点」的措辞：条目主键天然幂等，库里不会多行——但提示要是照旧说「已加入」，
 * 用户会以为自己攒了两条，找不到第二条在哪。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { Episode, MediaDetail, MediaItem, PlayLine } from '@/types';

vi.mock('@/services/workHistoryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/workHistoryService')>();
  return { ...actual, rebuild: vi.fn(async () => ({ scanned: 0, written: 0, skipped: 0 })) };
});

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  action: vi.fn(),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => toast }));

vi.mock('@/services/playbackProgressService', () => ({ listEpisodeProgressMarks: vi.fn(async () => []) }));

vi.mock('@/services/episodeFilmService', () => ({
  episodeFilmSupported: () => false,
  requestEpisodeFilms: vi.fn(),
  episodeFilmOf: () => [],
  episodeFilmWaiting: () => false,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { mediaId: 'demo:m1' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/services/castService', () => ({
  castService: { isSupported: vi.fn().mockResolvedValue(false) },
}));

import DetailView from '@/views/DetailView.vue';
import { collectionService } from '@/services/collectionService';
import { useLibraryStore } from '@/stores/libraryStore';
import { WATCH_LATER_COLLECTION_ID } from '@/shared/constants';

import { resetAll } from '../unit/helpers';

const LINE: PlayLine = {
  id: 'demo:m1:0',
  mediaId: 'demo:m1',
  sourceId: 'demo',
  name: '线路 1',
  quality: null,
  format: 'mp4',
  index: 0,
};

function makeItem(): MediaItem {
  return {
    id: 'demo:m1',
    sourceId: 'demo',
    sourceItemId: 'm1',
    title: '士兵突击',
    originalTitle: null,
    type: 'series',
    year: 2006,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: 'https://cdn/p.jpg',
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: 2,
    titleLower: '士兵突击',
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
  };
}

function makeEpisode(number: number): Episode {
  return {
    id: `demo:m1:0:${number}`,
    mediaId: 'demo:m1',
    sourceId: 'demo',
    lineId: LINE.id,
    number,
    title: `第 ${number} 集`,
    durationSec: 600,
    subtitles: [],
    updatedAt: 0,
  };
}

/** 弹层只渲染打开着的那张，否则「面板里有某项」会命中别的面板 */
const SheetStub = defineComponent({
  props: { modelValue: { type: Boolean, default: false } },
  template: '<div v-if="modelValue" class="sheet-stub"><slot /></div>',
});

async function mountDetail(): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const library = useLibraryStore();
  const detail: MediaDetail = {
    item: makeItem(),
    lines: [LINE],
    episodes: [1, 2].map(makeEpisode),
  };
  library.detail = detail;
  library.detailState = 'success';
  vi.spyOn(library, 'loadDetail').mockResolvedValue(undefined as never);

  const wrapper = mount(DetailView, { global: { plugins: [pinia], stubs: { BottomSheet: SheetStub } } });
  await flushPromises();
  await flushPromises();
  return wrapper;
}

/** 打开「更多操作」并点其中的某一项，等第 `nth` 次提示落地（第二次点时第一次的提示已经在账上） */
async function pickFromMore(wrapper: VueWrapper, label: string, nth: number): Promise<void> {
  await wrapper.get('button[aria-label="更多操作"]').trigger('click');
  await flushPromises();
  const item = wrapper.findAll('.sheet-list__item').find((node) => node.text().trim() === label);
  if (!item) throw new Error(`更多操作里没有「${label}」`);
  await item.trigger('click');
  await flushPromises();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledTimes(nth));
}

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
});

describe('DetailView · 稍后再看入口（X3）', () => {
  it('点一次：建档 + 落条目，线索是这一屏的源/条目/当前线路', async () => {
    const wrapper = await mountDetail();
    await pickFromMore(wrapper, '稍后再看', 1);

    const rows = await collectionService.itemsOf(WATCH_LATER_COLLECTION_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: '士兵突击',
      nav: { origin: 'web', sourceId: 'demo', mediaId: 'demo:m1', lineId: 'demo:m1:0', taskId: null, fileId: null },
    });
    expect(toast.success).toHaveBeenCalledWith('已加入稍后再看');
  });

  it('再点一次仍是同一行，提示改成「已经在…」（重复点不该让用户以为攒了两条）', async () => {
    const wrapper = await mountDetail();
    await pickFromMore(wrapper, '稍后再看', 1);
    await pickFromMore(wrapper, '稍后再看', 2);

    expect(await collectionService.itemCount(WATCH_LATER_COLLECTION_ID)).toBe(1);
    expect(toast.success).toHaveBeenNthCalledWith(2, '已经在稍后再看里了');
  });
});

/**
 * A6：`navigator.clipboard?.writeText` 的 `?.` 在非安全上下文里把整条表达式短路成 undefined，
 * 不抛错也就进不了 `catch`——页面于是弹「已复制标题」，用户粘贴出来却是空的。
 * 三例分开钉「有剪贴板 / 写入被拒 / 根本没有剪贴板」，防止后来者把守卫当成冗余删掉。
 */
describe('DetailView · 复制标题不把没复制说成已复制（A6）', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  /** 打开「更多操作」点其中一项——提示是成功还是失败由用例自己断言，不像 pickFromMore 那样预设 */
  async function tapFromMore(wrapper: VueWrapper, label: string): Promise<void> {
    await wrapper.get('button[aria-label="更多操作"]').trigger('click');
    await flushPromises();
    const item = wrapper.findAll('.sheet-list__item').find((node) => node.text().trim() === label);
    if (!item) throw new Error(`更多操作里没有「${label}」`);
    await item.trigger('click');
    await flushPromises();
  }

  it('剪贴板可用：写入标题并报成功', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const wrapper = await mountDetail();

    await tapFromMore(wrapper, '复制标题');

    expect(writeText).toHaveBeenCalledWith('士兵突击');
    expect(toast.success).toHaveBeenCalledWith('已复制标题');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('非安全上下文没有剪贴板：说复制失败，而不是谎报已复制', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const wrapper = await mountDetail();

    await tapFromMore(wrapper, '复制标题');

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('复制失败，请长按标题手动复制');
  });

  it('写入被拒：同样说复制失败', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
      configurable: true,
    });
    const wrapper = await mountDetail();

    await tapFromMore(wrapper, '复制标题');
    await flushPromises();

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('复制失败，请长按标题手动复制');
  });
});
