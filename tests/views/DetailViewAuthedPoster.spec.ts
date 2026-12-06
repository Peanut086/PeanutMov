import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { Episode, MediaDetail, MediaItem, PlayLine } from '@/types';

/**
 * 详情页背景 / 取色在带鉴权源上的落 DOM（B4 封面 401，真机 12-03 的两条旁路径）
 *
 * 主海报走 `PosterImage`（`a7d2eaf` 已修），但顶部背景是手写的 `<img :src="backdropSrc">`，
 * 取色走 `paletteService` 自己的字节通路——真机读到这两条都还在按裸地址请求：
 * `detail__backdrop-img` 的 `naturalWidth 0`、取色请求 `auth:"absent"`。
 *
 * 这里锁的是**接线**：背景拿到的是 `blob:`，且取色问的仍是原地址 + 源身份
 * （换成 `blob:` 当键会让缓存结论每条都随会话作废）。挂载口径沿用 `DetailViewEpisodeFilm`。
 */

const film = vi.hoisted(() => ({
  supported: { value: false },
  request: vi.fn(),
  frames: new Map<string, string[]>(),
  waiting: new Set<string>(),
}));

vi.mock('@/services/episodeFilmService', () => ({
  episodeFilmSupported: () => film.supported.value,
  requestEpisodeFilms: film.request,
  episodeFilmOf: (path: string | null | undefined) => (path ? film.frames.get(path) ?? [] : []),
  episodeFilmWaiting: (path: string | null | undefined) => (path ? film.waiting.has(path) : false),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { mediaId: 'dav-1:m1' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/services/castService', () => ({
  castService: { isSupported: vi.fn().mockResolvedValue(false) },
}));

/** 取色半边只需看清「问的是哪个地址、带没带源」；解图与派生变量另有单测 */
const palette = vi.hoisted(() => ({ paletteForPoster: vi.fn(async () => null) }));

vi.mock('@/services/paletteService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/paletteService')>();
  return { ...mod, paletteForPoster: palette.paletteForPoster };
});

/** 封面服务用真实现（`trackSources` 的登记口径是这条链的一部分），只桩掉网络与 blob */
const poster = vi.hoisted(() => ({
  needsHeaders: vi.fn((id: string | null | undefined): boolean => Boolean(id)),
  objectUrlOf: vi.fn(
    async (_id: string | null | undefined, _url: string | null): Promise<string | null> => 'blob:authed/1',
  ),
}));

vi.mock('@/services/authedPosterService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/authedPosterService')>();
  return {
    ...mod,
    authedPosterService: {
      ...mod.authedPosterService,
      // 真实语义：没有源身份就没有「带头」一说
      needsHeaders: (id: string | null | undefined) => (id ? poster.needsHeaders(id) : false),
      objectUrlOf: (id: string | null | undefined, url: string | null) => poster.objectUrlOf(id, url),
    },
  };
});

import DetailView from '@/views/DetailView.vue';
import { useLibraryStore } from '@/stores/libraryStore';

const POSTER = 'https://dav.example.com/TV/poster.jpg';

const LINE: PlayLine = {
  id: 'dav-1:m1:0',
  mediaId: 'dav-1:m1',
  sourceId: 'dav-1',
  name: 'WebDAV',
  quality: null,
  format: 'mp4',
  index: 0,
};

function makeItem(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'dav-1:m1',
    sourceId: 'dav-1',
    sourceItemId: 'm1',
    title: '鉴权封面剧',
    originalTitle: null,
    type: 'movie',
    year: 2024,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: POSTER,
    backdropUrl: null,
    description: null,
    durationSec: 5400,
    episodeCount: 1,
    titleLower: '鉴权封面剧',
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

const EPISODE: Episode = {
  id: 'dav-1:m1:0:1',
  mediaId: 'dav-1:m1',
  sourceId: 'dav-1',
  lineId: LINE.id,
  number: 1,
  title: '正片',
  durationSec: 5400,
  subtitles: [],
  updatedAt: 0,
};

const ListStub = defineComponent({
  name: 'EpisodeList',
  props: { episodes: { type: Array, default: () => [] } },
  template: '<div class="list-stub" />',
});

async function mountDetail(item: MediaItem) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const library = useLibraryStore();
  const detail: MediaDetail = { item, lines: [LINE], episodes: [EPISODE] };
  library.detail = detail;
  library.detailState = 'success';
  vi.spyOn(library, 'loadDetail').mockResolvedValue(undefined as never);

  const wrapper = mount(DetailView, { global: { plugins: [pinia], stubs: { EpisodeList: ListStub } } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  localStorage.clear();
  poster.needsHeaders.mockReset();
  poster.needsHeaders.mockReturnValue(true);
  poster.objectUrlOf.mockReset();
  poster.objectUrlOf.mockResolvedValue('blob:authed/1');
  palette.paletteForPoster.mockReset();
  palette.paletteForPoster.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DetailView 带鉴权源的顶部背景', () => {
  it('鉴权源：背景用 blob，取色仍问原地址并带上源身份', async () => {
    const wrapper = await mountDetail(makeItem());

    expect(wrapper.get('.detail__backdrop-img').attributes('src')).toBe('blob:authed/1');
    expect(poster.objectUrlOf).toHaveBeenCalledWith('dav-1', POSTER);
    expect(palette.paletteForPoster).toHaveBeenCalledWith(POSTER, 'dav-1');
  });

  it('不需要鉴权头的源（站点 / 爬虫）：背景就是原地址，一次 blob 都不流转', async () => {
    poster.needsHeaders.mockReturnValue(false);
    const wrapper = await mountDetail(makeItem({ sourceId: 'site-1', id: 'site-1:m1' }));

    expect(wrapper.get('.detail__backdrop-img').attributes('src')).toBe(POSTER);
    expect(poster.objectUrlOf).not.toHaveBeenCalled();
    expect(palette.paletteForPoster).toHaveBeenCalledWith(POSTER, 'site-1');
  });

  it('blob 取不到（源没凭据 / 401）：背景退回原地址，不留空层', async () => {
    poster.objectUrlOf.mockResolvedValue(null);
    const wrapper = await mountDetail(makeItem());

    expect(wrapper.get('.detail__backdrop-img').attributes('src')).toBe(POSTER);
  });

  /**
   * #86：真机 12-04 那条裸地址 401 就出自这一帧——`authedPoster ?? 原地址` 分不清
   * 「还在路上」与「路上没有东西」，于是带头那条还没回来，裸地址已经发出去了。
   */
  it('#86 blob 还在飞的窗口里不绑裸地址：宁可空一帧，也不换一条 401', async () => {
    // 背景与主海报各自问过一遍取址（真服务按 URL 复用同一个 blob），所以持住全部 resolver
    const resolvers: Array<(value: string | null) => void> = [];
    poster.objectUrlOf.mockImplementation(
      () => new Promise<string | null>((res) => { resolvers.push(res); }),
    );
    const wrapper = await mountDetail(makeItem());
    expect(resolvers.length, '一条取址请求都没发出，说明这条链根本没进').toBeGreaterThan(0);

    // 改动前这一帧背景 `src === POSTER`：带头那条（`.366`）与它只差 2 ms，裸地址（`.368`）必定 401
    expect(wrapper.find('.detail__backdrop-img').exists()).toBe(false);
    expect(wrapper.html(), '裸地址不该出现在任何一处 src 上').not.toContain('poster.jpg');

    for (const resolve of resolvers) resolve('blob:authed/1');
    await flushPromises();
    expect(wrapper.get('.detail__backdrop-img').attributes('src')).toBe('blob:authed/1');
  });

  it('海报迟到（详情是异步填的）：地址到位后背景才换，中途没有 img', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const library = useLibraryStore();
    library.detail = { item: makeItem({ posterUrl: null }), lines: [LINE], episodes: [EPISODE] };
    library.detailState = 'success';
    vi.spyOn(library, 'loadDetail').mockResolvedValue(undefined as never);

    const wrapper = mount(DetailView, { global: { plugins: [pinia], stubs: { EpisodeList: ListStub } } });
    await flushPromises();
    expect(wrapper.find('.detail__backdrop-img').exists()).toBe(false);
    expect(palette.paletteForPoster).toHaveBeenCalledWith(null, 'dav-1');

    library.detail = { item: makeItem(), lines: [LINE], episodes: [EPISODE] };
    await flushPromises();
    expect(wrapper.get('.detail__backdrop-img').attributes('src')).toBe('blob:authed/1');
    expect(palette.paletteForPoster).toHaveBeenLastCalledWith(POSTER, 'dav-1');
  });
});
