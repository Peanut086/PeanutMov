import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { Episode, MediaDetail, MediaItem, PlayLine } from '@/types';

/**
 * 详情页逐集标记（PL-02 批次 F）
 *
 * 原来 `watchedNumbers` 只来自历史那一行，所以整部剧永远只有一集带角标——用户看不出「哪几集看过」。
 * 版本表里有逐集事实后，这里锁三件事：
 * 1. 看完的集成批标出来，没看完的集按各自比例给进度；
 * 2. 拉取用的是作品身份（标题 + 条目），不是当前线路/源；
 * 3. 读失败退回老行为（历史那一条照标），页面不因此报错。
 */

const marks = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock('@/services/playbackProgressService', () => ({ listEpisodeProgressMarks: marks.list }));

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
import { useLibraryStore } from '@/stores/libraryStore';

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
    year: 2024,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: 4,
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

/** 抓住详情页传给列表的标记，不依赖 EpisodeList 的真实渲染 */
const ListStub = defineComponent({
  name: 'EpisodeList',
  props: {
    episodes: { type: Array, default: () => [] },
    watchedNumbers: { type: Array, default: () => [] },
    progressNumbers: { type: Object, default: () => ({}) },
  },
  template: '<div class="list-stub" />',
});

function propsOf(wrapper: ReturnType<typeof mount>) {
  const stub = wrapper.findComponent(ListStub);
  return {
    watched: stub.props('watchedNumbers') as number[],
    ratios: stub.props('progressNumbers') as Record<number, number>,
  };
}

async function mountDetail() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const library = useLibraryStore();
  const detail: MediaDetail = {
    item: makeItem(),
    lines: [LINE],
    episodes: [1, 2, 3, 4].map(makeEpisode),
  };
  library.detail = detail;
  library.detailState = 'success';
  vi.spyOn(library, 'loadDetail').mockResolvedValue(undefined as never);

  const wrapper = mount(DetailView, { global: { plugins: [pinia], stubs: { EpisodeList: ListStub } } });
  mounted.push(wrapper);
  // 两轮：第一轮把纯微任务的版本表读跑完，第二轮跨过历史那笔的宏任务，否则断言读到的是半成品
  await flushPromises();
  await flushPromises();
  return wrapper;
}

/**
 * 本文件每个用例都挂一份详情页且原先从不卸载：`DetailView.vue:289` 那个
 * `watch([() => item.value, () => history.items], …, { immediate: true })` 的排队作业会在
 * 环境销毁之后才被 flush 一拍，此时模块桩已失效、`listEpisodeProgressMarks()` 返回 undefined，
 * 于是 `.then` 抛 `Cannot read properties of undefined` —— 表现为「用例全绿但全量报 2 条
 * unhandled rejection」（`.then` 那条栈在 `tests/views/DetailViewEpisodeMarks.spec.ts`）。
 * 卸载会停掉 setup 里的 effect，作业不再进队列；afterEach 按注册反序先于
 * `tests/setup.ts` 的 `document.body.innerHTML = ''` 跑，DOM 还在，卸载路径也不会踩空。
 */
const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

beforeEach(() => {
  marks.list.mockReset();
  marks.list.mockResolvedValue([]);
});

describe('DetailView 逐集标记', () => {
  it('看完的集成批标出来，没看完的按各自比例给进度', async () => {
    marks.list.mockResolvedValue([
      { episodeNumber: 1, finished: true, ratio: 1 },
      { episodeNumber: 2, finished: false, ratio: 0.42 },
      { episodeNumber: 3, finished: true, ratio: 1 },
    ]);

    const wrapper = await mountDetail();
    const state = propsOf(wrapper);
    expect(state.watched).toEqual([1, 3]);
    expect(state.ratios).toEqual({ 2: 0.42 });
  });

  it('完播的集不叠进度条：对勾已经说完了，别再画半截', async () => {
    marks.list.mockResolvedValue([{ episodeNumber: 1, finished: true, ratio: 1 }]);
    const wrapper = await mountDetail();
    expect(propsOf(wrapper).ratios).toEqual({});
  });

  it('比例为 0 或已满的未完播行不进进度（0 = 没看过，不是「看到 0%」）', async () => {
    marks.list.mockResolvedValue([
      { episodeNumber: 1, finished: false, ratio: 0 },
      { episodeNumber: 2, finished: false, ratio: 1 },
    ]);
    const wrapper = await mountDetail();
    expect(propsOf(wrapper).ratios).toEqual({});
    expect(propsOf(wrapper).watched).toEqual([]);
  });

  it('拉取用作品身份：标题与条目 id，不带线路/集号', async () => {
    await mountDetail();
    expect(marks.list).toHaveBeenCalledTimes(1);
    expect(marks.list.mock.calls[0]![0]).toMatchObject({ origin: 'web', sourceId: 'demo', mediaId: 'demo:m1', title: '士兵突击' });
  });

  it('读失败退回老行为：不报错、不留脏标记，页面照常出选集', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    marks.list.mockRejectedValue(new Error('db down'));

    const wrapper = await mountDetail();

    expect(propsOf(wrapper).watched).toEqual([]);
    expect(wrapper.findAll('.episode-chip, .list-stub').length).toBeGreaterThan(0);
    // logger 的首参是 `[scope]` 前缀，正文在第二参，所以整行拼起来再比
    expect(warn.mock.calls.some((args) => args.map((a) => String(a ?? '')).join(' ').includes('逐集进度标记读取失败'))).toBe(true);
    warn.mockRestore();
  });
});
