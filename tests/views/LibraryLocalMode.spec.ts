/**
 * HM-02A：媒体库双模式视图接线。
 *
 * 本批的本地数据域尚未落地，所以页面必须做到两件事：
 * - 地址可进入本地查询态并完整保留条件，但不展示假海报墙；
 * - 在线源原有的工具栏、分类和色相墙继续工作，不被本地状态污染。
 */
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
}));
const routeBox = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => routerMocks,
  useRoute: () => routeBox.current,
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }));

vi.mock('@/services/sourceService', () => ({
  sourceService: {
    list: vi.fn(async () => [
      {
        id: 'src-1',
        key: 'src-1',
        name: '测试源',
        type: 'site',
        enabled: true,
        builtin: false,
        sort: 0,
        baseUrl: 'https://example.test',
        pathPrefix: null,
        auth: { mode: 'none', username: null, password: null, token: null },
        headers: {},
        ext: null,
        subscriptionId: null,
        warning: null,
        health: 'unknown',
        healthCheckedAt: null,
        lastErrorCode: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

const browseMock = vi.hoisted(() => vi.fn());

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: {
      ...mod.libraryService,
      browse: browseMock,
      listCategories: vi.fn(async () => []),
      listAreas: vi.fn(async () => []),
      listRecent: vi.fn(async () => []),
      pickFallbackSource: vi.fn(async () => null),
    },
  };
});

import LibraryView from '@/views/LibraryView.vue';
import { useLibraryStore } from '@/stores/libraryStore';
import type { MediaItem } from '@/types';

function makeItem(): MediaItem {
  return {
    id: 'src-1:item',
    sourceId: 'src-1',
    sourceItemId: 'item',
    title: '测试条目',
    originalTitle: null,
    type: 'movie',
    year: 2026,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: '测试条目',
    isDemo: false,
    cachedAt: 1,
    updatedAt: 1,
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

let route: Record<string, unknown>;

function goLibrary(query: Record<string, string | string[]> = {}): void {
  Object.assign(route, {
    name: 'library',
    path: '/library',
    params: {},
    query,
    fullPath:
      Object.keys(query).length === 0
        ? '/library'
        : `/library?${Object.entries(query)
            .flatMap(([key, value]) => (Array.isArray(value) ? value.map((v) => `${key}=${v}`) : [`${key}=${value}`]))
            .join('&')}`,
  });
}

const wrappers: VueWrapper[] = [];

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(LibraryView, {
    global: {
      stubs: {
        AppHeader: true,
        SafeArea: { template: '<div><slot /></div>' },
        OfflineBanner: true,
        PosterGrid: true,
        PullToRefresh: { template: '<div><slot /></div>' },
        LoadMoreFooter: true,
        ErrorState: true,
        HueSpectrumBar: true,
        BottomSheet: {
          props: ['modelValue'],
          template: '<div class="sheet" v-if="modelValue"><slot /></div>',
        },
        CategoryTabs: {
          name: 'CategoryTabs',
          props: ['categories', 'modelValue'],
          emits: ['update:modelValue'],
          template: '<div class="category-tabs-stub" />',
        },
        FilterSheet: {
          name: 'FilterSheet',
          props: ['modelValue', 'filters', 'dimensions', 'areas'],
          emits: ['update:modelValue', 'apply', 'reset'],
          template: '<div />',
        },
      },
    },
  });
  wrappers.push(wrapper);
  await settle();
  return wrapper;
}

function lastReplaceQuery(): Record<string, string | string[]> {
  const calls = routerMocks.replace.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return (calls[calls.length - 1][0] as { query: Record<string, string | string[]> }).query;
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  browseMock.mockResolvedValue({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
  route = reactive({ name: 'library', path: '/library', params: {}, query: {}, fullPath: '/library' });
  routeBox.current = route;
  goLibrary();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

describe('LibraryView HM-02A 双模式', () => {
  it('默认地址仍是源模式，并保留源工具栏', async () => {
    const wrapper = await mountView();

    expect(useLibraryStore().localMode).toBe(false);
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(true);
    expect(wrapper.findAll('.library-toolbar__btn')).toHaveLength(2);
    expect(wrapper.text()).not.toContain('本地片库尚未接入');
  });

  it('mode=local 直接入页时恢复本地条件并显示未接入，不显示源工具栏', async () => {
    goLibrary({ mode: 'local', kind: 'movie', subtitle: '1', yearFrom: '2010' });
    const wrapper = await mountView();
    const library = useLibraryStore();

    expect(library.localMode).toBe(true);
    expect(library.localQuery.mediaKind).toBe('movie');
    expect(library.localQuery.hasSubtitle).toBe(true);
    expect(library.localQuery.yearRange).toEqual({ from: 2010, to: null });
    expect(wrapper.text()).toContain('本地片库尚未接入');
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(false);
    expect(wrapper.findAll('.library-toolbar__btn')).toHaveLength(0);
    expect(wrapper.find('.library-hue').exists(), '色相墙属于源海报墙，不应带入本地模式').toBe(false);
    expect(browseMock, '本地模式不能把源请求当作本地数据').not.toHaveBeenCalled();
  });

  it('本地 chips 只清对应本地条件并同步地址', async () => {
    goLibrary({ mode: 'local', kind: 'movie', subtitle: '1', work: ['a', 'b'] });
    const wrapper = await mountView();

    const kindChip = wrapper
      .findAll('.library-active-filters__chip')
      .find((chip) => chip.text().includes('类型：电影'));
    expect(kindChip).toBeDefined();
    await kindChip?.trigger('click');
    await settle();

    const library = useLibraryStore();
    expect(library.localQuery.mediaKind).toBeNull();
    expect(library.localQuery.hasSubtitle).toBe(true);
    expect(library.localQuery.workIds).toEqual(['a', 'b']);
    expect(lastReplaceQuery()).toEqual({ mode: 'local', subtitle: '1', work: ['a', 'b'] });
    expect(browseMock).not.toHaveBeenCalled();
  });

  it('本地未接入时仍可从空态动作回到在线源', async () => {
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    expect(useLibraryStore().localMode).toBe(true);

    const back = wrapper
      .findAll('.empty-state__action')
      .find((button) => button.text() === '返回在线源');
    await back?.trigger('click');
    await settle();

    expect(useLibraryStore().localMode).toBe(false);
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(true);
    expect(browseMock).toHaveBeenCalledTimes(1);
  });
});
