/**
 * 媒体库条件入地址与按地址恢复（B11）
 *
 * 覆盖六件事，都是纯编解码测不出来的装配行为：
 * ① 带条件的地址进来时，条件要在**首次拉页之前**铺好（否则先无筛选拉一次再拉一次）；
 * ② 页内改条件要回写地址（用 replace，不堆历史）；
 * ③ 回到不带条件的 `/library` 时保留现场，不把筛选清空；
 * ④ `LibraryView` 在 `App.vue:271` 的 `KeepAlive :include` 名单里，失活后 setup 期的 watcher
 *    照常运行——详情页跳转也带 `?sourceId=`，不按路由名收口就会在后台切源，而 `openSource`
 *    会清掉分类与筛选，表现是「进详情再返回，自己筛的条件没了」。④ 是本批的判据用例。
 * ⑤ 地址只换分类不换源时走 `applyLibraryState`，不重开一次源（重开会清分类缓存、重拉源列表）；
 * ⑥ 面板手动切源不带当前分类与筛选进 hydrate——分类 id 是源私有的，跨源沿用等于拿 A 源的分类去筛 B。
 *
 * 装配沿用 `LibrarySourcePickerSearch.spec.ts` 的口径：真 store（sourceStore / libraryStore），
 * 只换网络层、路由与 Toast；路由对象用 `reactive` 包，否则测试里改 query 触发不了 watcher。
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
/** 路由对象要在 setup 之后还能改字段，所以放进可变盒子里由 useRoute 取当前值 */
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
    list: vi.fn(),
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

const libraryMocks = vi.hoisted(() => {
  const listCategories = vi.fn(async () => []);
  return {
    browse: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
    listCategories,
    listCategoriesWithMeta: vi.fn(async () => ({
      categories: await listCategories(),
      fromCache: false,
      error: null,
    })),
    listAreas: vi.fn(async () => []),
    listRecent: vi.fn(async () => []),
    pickFallbackSource: vi.fn(async () => null),
  };
});

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: { ...mod.libraryService, ...libraryMocks },
  };
});

import LibraryView from '@/views/LibraryView.vue';
import { libraryService } from '@/services/libraryService';
import { sourceService } from '@/services/sourceService';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { Category, LibraryFilters, Source } from '@/types';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

function makeSource(id: string, name: string): Source {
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
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeCategory(sourceId: string, value: string): Category {
  return { id: `${sourceId}:${value}`, sourceId, name: value, value, order: 0 };
}

const CAT_A = 'src-1:动作';
const CAT_B = 'src-1:喜剧';

/**
 * 路由要在 setup 之后还能改字段才触发得了 watcher，所以用 `reactive` 包一个实例；
 * 后续只 `Object.assign` 改属性——换一个对象等于换掉组件持有的那份，watcher 就不会动了
 * （那样「保留现场」「失活不切源」两例会变成永远绿的空断言）。
 */
let route: Record<string, unknown>;

function applyRoute(patch: Record<string, unknown>): void {
  Object.assign(route, patch);
}

function goLibrary(query: Record<string, string> = {}): void {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) search.set(k, v);
  const qs = search.toString();
  applyRoute({
    name: 'library',
    path: '/library',
    params: {},
    query,
    fullPath: qs ? `/library?${qs}` : '/library',
  });
}

function goDetail(sourceId: string): void {
  applyRoute({
    name: 'detail',
    path: '/detail/m-1',
    params: { mediaId: 'm-1' },
    query: { sourceId },
    fullPath: `/detail/m-1?sourceId=${sourceId}`,
  });
}

const wrappers: VueWrapper[] = [];

/**
 * 动作级探针（仓库先例：`tests/components/detailAutoSwitchStale.spec.ts:180`）。
 * `vi.spyOn` 默认透传原实现，只记调用与入参——「有没有重开源」这种判据只能看调用本身，
 * 光比状态变化会被 `applyLibraryState` 的等效行为掩盖（两条分支都会把分类铺上）。
 */
const restores: Array<() => void> = [];

function spyAction<K extends 'openSource' | 'applyLibraryState'>(name: K) {
  const spy = vi.spyOn(useLibraryStore(), name);
  restores.push(() => spy.mockRestore());
  return spy;
}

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
        EmptyState: true,
        ErrorState: true,
        HueSpectrumBar: true,
        PostcardSheet: true,
        BottomSheet: {
          props: ['modelValue'],
          template: '<div class="sheet" v-if="modelValue"><slot /></div>',
        },
        CategoryTabs: {
          name: 'CategoryTabs',
          props: ['categories', 'modelValue'],
          emits: ['update:modelValue'],
          template: '<div />',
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

/** 最近一次 browse 的入参（分类 / 筛选是否铺好就看这个） */
function lastBrowseQuery(): { categoryId: string | null; filters: LibraryFilters } {
  const calls = vi.mocked(libraryService.browse).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][0] as never;
}

function browseCallCount(): number {
  return vi.mocked(libraryService.browse).mock.calls.length;
}

function lastReplaceQuery(): Record<string, string> {
  const calls = routerMocks.replace.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return (calls[calls.length - 1][0] as { query: Record<string, string> }).query;
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  route = reactive({ name: 'library', path: '/library', params: {}, query: {}, fullPath: '/library' });
  routeBox.current = route;
  vi.mocked(sourceService.list).mockResolvedValue([makeSource('src-1', '贝塔源'), makeSource('src-2', '阿尔法源')]);
  vi.mocked(libraryService.listCategories).mockResolvedValue([
    makeCategory('src-1', '动作'),
    makeCategory('src-1', '喜剧'),
  ]);
  goLibrary();
});

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

describe('按地址进入库页（hydrate）', () => {
  it('条件在首次拉页前铺好：第 1 页就带分类与筛选，且只拉一次', async () => {
    goLibrary({ sourceId: 'src-1', cat: CAT_B, type: 'series', area: '中国 大陆' });
    await mountView();

    const q = lastBrowseQuery();
    expect(q.categoryId).toBe(CAT_B);
    expect(q.filters.type).toBe('series');
    expect(q.filters.area).toBe('中国 大陆');
    // 先无筛选拉一次、铺好条件再拉一次 = 2 次；这里必须只有首屏那一次
    expect(browseCallCount(), '不应出现「先空手拉一遍」的多余请求').toBe(1);
    expect(useSourceStore().currentSource?.id).toBe('src-1');
  });

  it('地址里的分类在源上不存在时，连分类绑定的服务端维度一起丢', async () => {
    goLibrary({ sourceId: 'src-1', cat: 'src-1:不存在的分类', 'ext.region': 'us' });
    await mountView();

    expect(useLibraryStore().currentCategoryId).toBeNull();
    expect(useLibraryStore().filters.ext).toBeNull();
  });

  it('裸 /library 进来沿用当前源，不被地址清空', async () => {
    goLibrary();
    const wrapper = await mountView();
    expect(useLibraryStore().currentCategoryId).toBeNull();

    wrapper.unmount();
    wrappers.splice(0);
  });
});

describe('页内改条件回写地址', () => {
  it('切分类后 replace 带上 sourceId 与 cat', async () => {
    goLibrary({ sourceId: 'src-1' });
    const wrapper = await mountView();

    await wrapper.findComponent({ name: 'CategoryTabs' }).vm.$emit('update:modelValue', CAT_A);
    await settle();

    expect(useLibraryStore().currentCategoryId).toBe(CAT_A);
    expect(lastReplaceQuery()).toEqual({ sourceId: 'src-1', cat: CAT_A });
  });

  it('应用筛选后地址带上五维与 ext 前缀键，含空格值不出现加号', async () => {
    goLibrary({ sourceId: 'src-1' });
    const wrapper = await mountView();
    const before = routerMocks.replace.mock.calls.length;

    await wrapper
      .findComponent({ name: 'FilterSheet' })
      .vm.$emit('apply', { type: 'anime', yearFrom: 2010, yearTo: 2019, area: '中国 大陆', ext: { region: 'jp' } });
    await settle();

    expect(routerMocks.replace.mock.calls.length).toBeGreaterThan(before);
    const query = lastReplaceQuery();
    expect(query).toEqual({
      sourceId: 'src-1',
      type: 'anime',
      yearFrom: '2010',
      yearTo: '2019',
      area: '中国 大陆',
      'ext.region': 'jp',
    });
    expect(JSON.stringify(query)).not.toContain('+');
  });

  it('清空筛选后地址回到只剩 sourceId', async () => {
    goLibrary({ sourceId: 'src-1', type: 'movie' });
    const wrapper = await mountView();

    await wrapper.findComponent({ name: 'FilterSheet' }).vm.$emit('reset');
    await settle();

    expect(lastReplaceQuery()).toEqual({ sourceId: 'src-1' });
  });
});

describe('返回库页时的地址口径', () => {
  it('回到不带条件的 /library 保留现场，只把地址补齐', async () => {
    goLibrary({ sourceId: 'src-1', cat: CAT_A, type: 'movie' });
    const wrapper = await mountView();
    expect(useLibraryStore().filters.type).toBe('movie');

    // 返回入口把 query 抹掉（KeepAlive 复用实例，不会重跑 onMounted）
    const browseBefore = browseCallCount();
    const replaceBefore = routerMocks.replace.mock.calls.length;
    goLibrary();
    await settle();

    expect(useLibraryStore().currentCategoryId).toBe(CAT_A);
    expect(useLibraryStore().filters.type).toBe('movie');
    expect(browseCallCount(), '保留现场不该再拉一次页').toBe(browseBefore);
    expect(
      routerMocks.replace.mock.calls.length,
      '地址要从裸 /library 补齐成当前条件，否则这份筛选仍然分享不出去',
    ).toBeGreaterThan(replaceBefore);
    expect(lastReplaceQuery()).toEqual({ sourceId: 'src-1', cat: CAT_A, type: 'movie' });

    wrapper.unmount();
    wrappers.splice(0);
  });

  it('地址与现场不一致（外部改链接）时按地址恢复一次', async () => {
    goLibrary({ sourceId: 'src-1' });
    const wrapper = await mountView();
    const before = browseCallCount();

    goLibrary({ sourceId: 'src-1', cat: CAT_B, type: 'series' });
    await settle();

    expect(useLibraryStore().currentCategoryId).toBe(CAT_B);
    expect(useLibraryStore().filters.type).toBe('series');
    expect(browseCallCount()).toBe(before + 1);

    wrapper.unmount();
    wrappers.splice(0);
  });

  it('地址带着源上不存在的分类回来：不落到坏分类，绑它的服务端维度一起丢', async () => {
    goLibrary({ sourceId: 'src-1' });
    const wrapper = await mountView();

    goLibrary({ sourceId: 'src-1', cat: 'src-1:坏分类', 'ext.region': 'us' });
    await settle();

    expect(useLibraryStore().currentCategoryId).toBeNull();
    expect(useLibraryStore().filters.ext, '维度 key 是分类私有的，分类作废后不能继续拿去筛').toBeNull();
    expect(lastReplaceQuery(), '脏分类要从地址里一并抹掉').toEqual({ sourceId: 'src-1' });

    wrapper.unmount();
    wrappers.splice(0);
  });

  it('库页失活期间进异源详情：不切源、不丢筛选，也不替详情页改地址', async () => {
    goLibrary({ sourceId: 'src-1', cat: CAT_A, area: '日本' });
    const wrapper = await mountView();
    const replaceBefore = routerMocks.replace.mock.calls.length;
    const browseBefore = browseCallCount();

    // 详情页的 query 也带 sourceId（openDetail），失活的库页此前会把它当成切源指令
    goDetail('src-2');
    await settle();

    expect(useSourceStore().currentSource?.id, '不该在后台切源').toBe('src-1');
    expect(useLibraryStore().currentCategoryId).toBe(CAT_A);
    expect(useLibraryStore().filters.area).toBe('日本');
    expect(browseCallCount(), '后台不该拉页').toBe(browseBefore);

    // 失活期间库页状态仍可能被别处改动（如自动换源），但改地址的权力在当前页
    await useLibraryStore().setFilters({ type: 'movie' });
    await settle();
    expect(useLibraryStore().filters.type).toBe('movie');
    expect(routerMocks.replace.mock.calls.length, '不该把详情页的地址改掉').toBe(replaceBefore);

    // 返回：地址与现场一致（库页离开前写的就是这套条件），于是不重复拉页也不重铺条件
    const browseOnDetail = browseCallCount();
    goLibrary({ sourceId: 'src-1', cat: CAT_A, area: '日本', type: 'movie' });
    await settle();
    expect(browseCallCount(), '返回不该重复拉页').toBe(browseOnDetail);
    expect(useLibraryStore().filters.area, '返回后地区筛选还在').toBe('日本');
    expect(routerMocks.replace.mock.calls.length, '一致时不该再改地址').toBe(replaceBefore);

    wrapper.unmount();
    wrappers.splice(0);
  });
});

describe('恢复条件时按源分情形，不无脑重开源', () => {
  it('地址只换分类不换源：改现场而不重开一次源', async () => {
    goLibrary({ sourceId: 'src-1' });
    const wrapper = await mountView();

    const open = spyAction('openSource');
    const apply = spyAction('applyLibraryState');
    const categoriesBefore = vi.mocked(libraryService.listCategories).mock.calls.length;
    const sourceListBefore = vi.mocked(sourceService.list).mock.calls.length;

    goLibrary({ sourceId: 'src-1', cat: CAT_B, area: '日本' });
    await settle();

    expect(open, '同源重开源会清空分类缓存再重拉一遍，地址只改条件时不该有这一下').not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(libraryService.listCategories).mock.calls.length, '不该重拉分类').toBe(categoriesBefore);
    expect(vi.mocked(sourceService.list).mock.calls.length, '重开源会顺带 reload 源列表').toBe(sourceListBefore);
    expect(useLibraryStore().currentCategoryId).toBe(CAT_B);
    expect(useLibraryStore().filters.area).toBe('日本');

    wrapper.unmount();
    wrappers.splice(0);
  });

  it('面板手动切源从干净条件起步：不把当前分类与筛选带进新源', async () => {
    goLibrary({ sourceId: 'src-1', cat: CAT_A, type: 'movie' });
    const wrapper = await mountView();
    expect(useLibraryStore().currentCategoryId).toBe(CAT_A);
    expect(useLibraryStore().filters.type).toBe('movie');

    const open = spyAction('openSource');
    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const picker = wrapper.find('[data-source-id="src-2"] button');
    expect(picker.exists(), '源弹层里要点得到 src-2').toBe(true);
    await picker.trigger('click');
    await settle();

    const [openedId, , openedOpts] = open.mock.calls[0] ?? [];
    expect(openedId, '要点名切到 src-2').toBe('src-2');
    expect(openedOpts, '面板里手动选的源不该被自动换掉（批次 C）').toEqual({ allowFallback: false });
    const q = lastBrowseQuery();
    expect(q.categoryId, '分类是源私有的，切过去不该留着').toBeNull();
    expect(q.filters.type).toBeNull();
    expect(useLibraryStore().filters.type).toBeNull();

    wrapper.unmount();
    wrappers.splice(0);
  });
});
