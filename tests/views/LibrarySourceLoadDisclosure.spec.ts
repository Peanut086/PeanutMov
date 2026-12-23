/**
 * 媒体库的加载实况披露（批次 C）
 *
 * 批次 B 把「分类」「内容」拆成两格独立状态，本文件盯的是视图有没有照实说出来：
 * - 分类坏了要有一句解释和出路，但不得因此把内容页判死；
 * - 退回缓存的内容必须标出来源，并带上本次回源失败的原文；
 * - 空态要分清「源不给分类」和「这个分类没内容」，两者处置路径完全不同；
 * - 源选择里失效源留在名单上带健康标记，点名选它时不自动换源。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => routerMocks,
  useRoute: () => ({ query: {}, params: {}, name: 'library', path: '/library' }),
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }));

const sourceMocks = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock('@/services/sourceService', () => ({
  sourceService: {
    list: sourceMocks.list,
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

const libraryMocks = vi.hoisted(() => ({
  browse: vi.fn(),
  listCategories: vi.fn(async () => []),
  listCategoriesWithMeta: vi.fn(),
  listAreas: vi.fn(async () => []),
  listRecent: vi.fn(async () => []),
  pickFallbackSource: vi.fn(async (): Promise<Source | null> => null),
  markSourceFailedByError: vi.fn(async () => undefined),
}));

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    markSourceFailedByError: libraryMocks.markSourceFailedByError,
    libraryService: { ...mod.libraryService, ...libraryMocks },
  };
});

vi.mock('@/services/paletteService', () => ({
  peekPalette: vi.fn(async () => ({ known: false, seed: null })),
  paletteForPoster: vi.fn(async () => null),
}));

import LibraryView from '@/views/LibraryView.vue';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import { AppError } from '@/shared/errors';
import type { AppErrorShape, Category, MediaItem, Source } from '@/types';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

function shape(code: AppErrorShape['code'], message: string): AppErrorShape {
  return { code, message, detail: null, retryable: false, httpStatus: null };
}

function category(): Category {
  return { id: 'src-a:cat', sourceId: 'src-a', name: '动作片', value: 'action', order: 0 };
}

function item(): MediaItem {
  const now = Date.now();
  return {
    id: 'src-a:1',
    sourceId: 'src-a',
    sourceItemId: '1',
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
    cachedAt: now,
    updatedAt: now,
  };
}

function page(overrides: Partial<{ items: MediaItem[]; fromCache: boolean; cacheError: AppErrorShape | null }> = {}) {
  const items = overrides.items ?? [item()];
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    hasMore: false,
    fromCache: overrides.fromCache,
    cacheError: overrides.cacheError,
  };
}

function makeSource(id: string, name: string, health: Source['health'], lastErrorCode: Source['lastErrorCode'] = null): Source {
  const now = Date.now();
  return {
    id,
    key: id,
    name,
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health,
    healthCheckedAt: null,
    lastErrorCode,
    createdAt: now,
    updatedAt: now,
  };
}

const wrappers: VueWrapper[] = [];

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(LibraryView, {
    global: {
      stubs: {
        AppHeader: true,
        SafeArea: { template: '<div><slot /></div>' },
        OfflineBanner: true,
        CategoryTabs: { props: ['modelValue'], template: '<div />' },
        FilterSheet: true,
        PullToRefresh: { template: '<div><slot /></div>' },
        LoadMoreFooter: true,
        BottomSheet: { props: ['modelValue'], template: '<div class="sheet" v-if="modelValue"><slot /></div>' },
      },
    },
  });
  wrappers.push(wrapper);
  await settle();
  return wrapper;
}

/** 按文案找按钮，避免绑死「第几个按钮」这种脆结构 */
function buttonByText(wrapper: VueWrapper, text: string) {
  return wrapper.findAll('button').find((node) => node.text().trim() === text);
}

beforeEach(() => {
  setActivePinia(createPinia());
  libraryMocks.browse.mockReset();
  libraryMocks.browse.mockResolvedValue(page());
  libraryMocks.listCategoriesWithMeta.mockReset();
  libraryMocks.listCategoriesWithMeta.mockResolvedValue({ categories: [category()], fromCache: false, error: null });
  libraryMocks.pickFallbackSource.mockReset();
  libraryMocks.pickFallbackSource.mockResolvedValue(null);
  libraryMocks.markSourceFailedByError.mockReset();
  libraryMocks.markSourceFailedByError.mockResolvedValue(undefined);
  sourceMocks.list.mockReset();
  sourceMocks.list.mockResolvedValue([makeSource('src-a', '甲源', 'ok')]);
  toastMocks.error.mockReset();
  routerMocks.push.mockReset();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

describe('错误态的出路（批次 D）', () => {
  /**
   * 批次 C 把空态分档说清楚了，错误态却只有一个「切换其他源」：
   * 订阅下发的 jar 源坏了（校验不过、类缺失），最对症的动作是去更新订阅，
   * 但入口不在这一屏；手动添加的源没有可更新的对象，于是那个按钮要收着。
   */
  async function mountWithError(subscriptionId: string | null): Promise<VueWrapper> {
    sourceMocks.list.mockResolvedValue([
      { ...makeSource('src-a', '甲源', 'unreachable', 'E_SOURCE_UNAVAILABLE'), subscriptionId },
    ]);
    libraryMocks.browse.mockRejectedValue(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'));
    const wrapper = await mountView();
    expect(wrapper.find('.error-state').exists(), '这一屏应当落在错误态').toBe(true);
    return wrapper;
  }

  it('订阅下发的源：给切换其他源 / 更新订阅 / 去搜索三条出路', async () => {
    const wrapper = await mountWithError('sub-1');

    expect(buttonByText(wrapper, '切换其他源')).toBeTruthy();
    const update = buttonByText(wrapper, '更新订阅');
    expect(update).toBeTruthy();
    expect(buttonByText(wrapper, '去搜索')).toBeTruthy();

    await update!.trigger('click');
    expect(routerMocks.push).toHaveBeenCalledWith({ name: 'subscriptions' });

    await buttonByText(wrapper, '去搜索')!.trigger('click');
    expect(routerMocks.push).toHaveBeenCalledWith('/search');
  });

  it('手动添加的源：不给「更新订阅」，免得点进订阅页找不着北', async () => {
    const wrapper = await mountWithError(null);

    expect(buttonByText(wrapper, '更新订阅')).toBeFalsy();
    expect(buttonByText(wrapper, '去搜索')).toBeTruthy();
  });
});

describe('LibraryView 加载实况披露（批次 C）', () => {
  it('分类失败只横幅说明，内容页照常在', async () => {
    libraryMocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [],
      fromCache: false,
      error: shape('E_PARSE', '分类响应不是合法 JSON'),
    });
    const wrapper = await mountView();

    expect(useLibraryStore().state).toBe('success');
    expect(useLibraryStore().categoryState).toBe('error');
    const notice = wrapper.find('.library-notice--warning');
    expect(notice.exists()).toBe(true);
    expect(notice.text()).toContain('分类没能加载');
    expect(notice.text()).toContain('分类响应不是合法 JSON');
    expect(notice.text()).toContain('下方内容不受影响');
    expect(buttonByText(wrapper, '重试分类')).toBeTruthy();
    expect(buttonByText(wrapper, '按片名搜索')).toBeTruthy();
    expect(wrapper.findAll('.poster-grid__cell')).toHaveLength(1);
  });

  it('分类退回缓存时说的是「缓存 + 本次失败」，语气不升级成告警', async () => {
    libraryMocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [category()],
      fromCache: true,
      error: shape('E_HTTP_5XX', '分类接口异常'),
    });
    const wrapper = await mountView();

    const notice = wrapper.find('.library-notice--info');
    expect(notice.exists(), 'categoryState 是 success，不该出告警条').toBe(true);
    expect(notice.text()).toContain('分类来自上次保存的缓存');
    expect(notice.text()).toContain('分类接口异常');
  });

  it('内容来自缓存：标出来源、带出故障原文，并能一键回源', async () => {
    libraryMocks.browse.mockResolvedValueOnce(
      page({ fromCache: true, cacheError: shape('E_HTTP_5XX', '列表接口异常') }),
    );
    const wrapper = await mountView();
    const before = libraryMocks.browse.mock.calls.length;

    const notice = wrapper.find('.library-notice--warning');
    expect(notice.text()).toContain('以下为本地缓存内容');
    expect(notice.text()).toContain('本次未能从源刷新：列表接口异常');

    await buttonByText(wrapper, '从源刷新')!.trigger('click');
    await settle(2);
    expect(libraryMocks.browse.mock.calls.length).toBeGreaterThan(before);
  });

  it('缓存命中但没故障：只说来源，不编造一句失败', async () => {
    libraryMocks.browse.mockResolvedValueOnce(page({ fromCache: true }));
    const wrapper = await mountView();

    expect(wrapper.find('.library-notice--warning').exists()).toBe(false);
    const notice = wrapper.find('.library-notice--info');
    expect(notice.text()).toContain('以下为本地缓存内容');
    expect(notice.text()).not.toContain('本次未能从源刷新');
  });

  it('空态分档：分类正常返回但一个都没有 → 说清这源只给搜索', async () => {
    libraryMocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [],
      fromCache: false,
      error: null,
    });
    libraryMocks.browse.mockResolvedValueOnce(page({ items: [] }));
    const wrapper = await mountView();

    expect(useLibraryStore().categoryState).toBe('empty');
    expect(useLibraryStore().state).toBe('empty');
    const empty = wrapper.find('[data-state="empty"]');
    expect(empty.text()).toContain('这个源没给出可浏览的分类');
    expect(empty.text()).toContain('按片名搜索');
    expect(empty.text()).toContain('更新订阅');
    expect(wrapper.find('.library-notice').exists(), '分类没坏，不该出故障横幅').toBe(false);

    await buttonByText(wrapper, '更新订阅')!.trigger('click');
    expect(routerMocks.push).toHaveBeenCalledWith({ name: 'subscriptions' });
  });

  it('空态分档：分类接口坏了 → 说的是没打通，不是「只支持搜索」', async () => {
    libraryMocks.listCategoriesWithMeta.mockResolvedValueOnce({
      categories: [],
      fromCache: false,
      error: shape('E_UNSUPPORTED_FORMAT', '该源不提供分类列表'),
    });
    libraryMocks.browse.mockResolvedValueOnce(page({ items: [] }));
    const wrapper = await mountView();

    const empty = wrapper.find('[data-state="empty"]');
    expect(empty.text()).toContain('分类接口没打通');
    expect(empty.text()).not.toContain('这个源没给出可浏览的分类');
    expect(wrapper.find('.library-notice--warning').text()).toContain('分类没能加载');
  });

  it('空态分档：分类正常但首页为空 → 不再误说成「该分类暂无内容」', async () => {
    libraryMocks.browse.mockResolvedValueOnce(page({ items: [] }));
    const wrapper = await mountView();

    const empty = wrapper.find('[data-state="empty"]');
    expect(empty.text()).toContain('这个源没有返回可浏览的内容');
    expect(empty.text()).not.toContain('该分类暂无内容');
  });

  it('选中失效源：留在名单里带健康标记，点名选它只记健康不换源', async () => {
    sourceMocks.list.mockResolvedValue([
      makeSource('src-a', '甲源', 'ok'),
      makeSource('src-b', '乙源', 'unreachable', 'E_HTTP_5XX'),
    ]);
    const wrapper = await mountView();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle(2);
    const badges = wrapper.findAll('.source-picker__list .health-badge');
    expect(badges).toHaveLength(2);
    expect(badges.map((badge) => badge.text())).toEqual(['正常', '无法连接']);
    expect(wrapper.find('.source-picker__note').text()).toContain('不会自动换成别的源');

    libraryMocks.browse.mockRejectedValueOnce(new AppError('E_SOURCE_UNAVAILABLE', '源拒绝服务'));
    libraryMocks.pickFallbackSource.mockResolvedValueOnce(makeSource('src-a', '甲源', 'ok'));
    // 第 0 行是「全部已启用源」，两个真源在其后
    const rows = wrapper.findAll('.source-picker__list li button');
    await rows[2].trigger('click');
    await settle(2);

    const store = useLibraryStore();
    expect(store.fallbackPolicy).toBe('manual');
    expect(libraryMocks.pickFallbackSource).not.toHaveBeenCalled();
    expect(libraryMocks.markSourceFailedByError).toHaveBeenCalledWith('src-b', expect.any(AppError));
    expect(useSourceStore().currentSource?.id).toBe('src-b');
    expect(store.state).toBe('error');
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('未自动切换'));
  });
});
