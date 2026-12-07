/**
 * HM-02B 批次 D：媒体库本地模式的界面接线。
 *
 * A 批的契约继续有效（地址可进本地查询态、源工具栏不被污染、chips 只清自己那一维），
 * 本批把这些换成真界面：
 * - 四屏按 `localIndexState` 分（未接入 / 建立中 / 失败 / 正常列表），
 *   「索引没建」绝不能长得像「本地没有内容」；
 * - 列表用 `LocalWorkList`（不是海报墙），条目不可点（PL-01 未接入）；
 * - 本批给不出真值的维度只在弹层里禁用并写明归属，地址带了就明说「未生效」；
 * - 筛选弹层只消费 `LibraryQuery`，与地址回写共用同一份字段。
 *
 * 含空格值的往返无损在 `tests/unit/libraryRouteQuery.spec.ts:109` 钉——本地模式的
 * `root` / `work` 都是稳定哈希，取不出带空格的值，所以那一维归编解码层。
 */
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalRootRecord } from '@/types';
import type { LocalWorkRootStatus } from '@/services/localWorkProjectionService';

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
const h = vi.hoisted(() => ({
  statuses: null as unknown as { value: Record<string, LocalWorkRootStatus> },
  roots: null as unknown as { value: LocalRootRecord[] },
  requestRebuild: vi.fn(),
  ensureForKnownRoots: vi.fn(async () => undefined),
  cancel: vi.fn(),
  list: vi.fn(async () => [] as LocalRootRecord[]),
}));

vi.mock('vue-router', () => ({
  useRouter: () => routerMocks,
  useRoute: () => routeBox.current,
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }));

vi.mock('@/services/localWorkProjectionService', async () => {
  const { shallowRef } = await import('vue');
  h.statuses = shallowRef<Record<string, LocalWorkRootStatus>>({});
  return {
    localWorkProjectionService: {
      statuses: h.statuses,
      stateOf: (rootId: string) => h.statuses.value[rootId] ?? null,
      isAvailable: () => Object.values(h.statuses.value).some((s) => s.state === 'ready'),
      requestRebuild: h.requestRebuild,
      ensureForKnownRoots: h.ensureForKnownRoots,
      cancel: h.cancel,
      forget: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    },
  };
});

vi.mock('@/services/localRootService', async () => {
  const { shallowRef } = await import('vue');
  h.roots = shallowRef<LocalRootRecord[]>([]);
  return {
    localRootService: {
      roots: h.roots,
      list: h.list,
    },
  };
});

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
const queryMock = vi.hoisted(() => vi.fn());

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: {
      ...mod.libraryService,
      browse: browseMock,
      queryLocalLibrary: queryMock,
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
import type { LocalWorkListItem } from '@/types/libraryQuery';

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

function makeWork(title: string, over: Partial<LocalWorkListItem> = {}): LocalWorkListItem {
  return {
    workId: `lw:${title}`,
    title,
    posterUrl: null,
    mediaKind: null,
    year: null,
    rootIds: ['lr:a'],
    episodeCount: null,
    fileCount: 3,
    versionCount: null,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    lastScannedAt: Date.now(),
    ...over,
  };
}

function makeRoot(id: string, displayName: string): LocalRootRecord {
  return {
    id,
    platform: 'android',
    uri: `content://test/${id}`,
    displayName,
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 1,
    updatedAt: 1,
  };
}

function makeStatus(rootId: string, state: LocalWorkRootStatus['state'], over: Partial<LocalWorkRootStatus> = {}): LocalWorkRootStatus {
  return {
    rootId,
    state,
    works: state === 'ready' ? 2 : 0,
    builtAt: state === 'ready' ? 1_000 : 0,
    lastSkipped: null,
    lastError: state === 'failed' ? '桥接读目录失败' : null,
    durationMs: 5,
    ...over,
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
/** 每轮用例的 store 实例：它的 `watch(localIndexState)` 会跨用例存活，收尾必须拆掉 */
let activeLibrary: ReturnType<typeof useLibraryStore> | null = null;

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
          // 筛选弹层的「应用」在 footer 具名槽里，桩只渲染默认槽的话那条链就测不到
          template: '<div class="sheet" v-if="modelValue"><slot /><slot name="footer" /></div>',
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
  activeLibrary = useLibraryStore();
  await settle();
  return wrapper;
}

function lastReplaceQuery(): Record<string, string | string[]> {
  const calls = routerMocks.replace.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return (calls[calls.length - 1][0] as { query: Record<string, string | string[]> }).query;
}

/** 触发本地筛选弹层里的某个按钮：按可见文案找，找不到就让用例直接红 */
async function clickSheetButton(wrapper: VueWrapper, text: string): Promise<void> {
  const button = wrapper
    .findAll('.sheet button')
    .find((node) => node.text().includes(text) && !node.attributes('disabled'));
  if (!button) throw new Error(`筛选弹层里找不到可点的「${text}」`);
  await button.trigger('click');
  await settle();
}

function emptyStateTitle(wrapper: VueWrapper): string {
  return wrapper.find('.empty-state__title').text();
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  browseMock.mockResolvedValue({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
  queryMock.mockResolvedValue({ items: [makeWork('甲'), makeWork('乙')], nextCursor: null, hasMore: false, scanTruncated: false });
  h.statuses.value = {};
  h.requestRebuild.mockReset();
  h.ensureForKnownRoots.mockReset();
  h.ensureForKnownRoots.mockResolvedValue(undefined);
  h.cancel.mockReset();
  h.roots.value = [makeRoot('lr:a', '影视库')];
  h.list.mockReset();
  h.list.mockResolvedValue([makeRoot('lr:a', '影视库')]);
  route = reactive({ name: 'library', path: '/library', params: {}, query: {}, fullPath: '/library' });
  routeBox.current = route;
  goLibrary();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  activeLibrary?.$dispose();
  activeLibrary = null;
});

describe('LibraryView HM-02A 双模式边界', () => {
  it('默认地址仍是源模式，并保留源工具栏', async () => {
    const wrapper = await mountView();

    expect(useLibraryStore().localMode).toBe(false);
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(true);
    expect(wrapper.findAll('.library-toolbar__btn')).toHaveLength(2);
    expect(wrapper.text()).not.toContain('还没有本地作品索引');
  });

  it('mode=local 直接入页时恢复本地条件，且不带入源侧界面', async () => {
    goLibrary({ mode: 'local', kind: 'movie', subtitle: '1', yearFrom: '2010' });
    const wrapper = await mountView();
    const library = useLibraryStore();

    expect(library.localMode).toBe(true);
    expect(library.localQuery.mediaKind).toBe('movie');
    expect(library.localQuery.hasSubtitle).toBe(true);
    expect(library.localQuery.yearRange).toEqual({ from: 2010, to: null });
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(false);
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
});

describe('LibraryView HM-02B 索引四屏', () => {
  it('没有投影时是「还没有本地作品索引」，而不是「本地片库尚未接入」或「没有内容」', async () => {
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();

    expect(useLibraryStore().localIndexState).toBe('none');
    expect(emptyStateTitle(wrapper)).toBe('还没有本地作品索引');
    expect(wrapper.text()).not.toContain('尚未接入');
    expect(wrapper.text()).not.toContain('没有符合条件的本地作品');
    expect(queryMock, '投影没就绪时不该发本地查询').not.toHaveBeenCalled();
    // 本地模式现在有自己的工具栏（筛选 + 刷新），源工具栏的两颗按钮不在了
    expect(wrapper.findAll('.library-toolbar__btn')).toHaveLength(1);
  });

  it('未接入态点「建立索引」走整库核对补建', async () => {
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();

    const build = wrapper
      .findAll('.empty-state__action')
      .find((button) => button.text() === '建立索引');
    await build?.trigger('click');
    await settle();

    expect(h.ensureForKnownRoots).toHaveBeenCalledTimes(1);
    expect(toastMocks.info).toHaveBeenCalled();
  });

  it('未接入态仍可从次级动作回到在线源', async () => {
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();

    const back = wrapper
      .findAll('.library-local-index__actions button')
      .find((button) => button.text() === '返回在线源');
    await back?.trigger('click');
    await settle();

    expect(useLibraryStore().localMode).toBe(false);
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(true);
  });

  it('建立中给出逐根进度，取消转交投影服务', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'pending') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();

    expect(useLibraryStore().localIndexState).toBe('pending');
    expect(wrapper.text()).toContain('正在建立作品索引');
    expect(wrapper.text()).toContain('影视库：正在建立…');

    const cancel = wrapper
      .findAll('.library-local-index button')
      .find((button) => button.text() === '取消建立');
    await cancel?.trigger('click');
    await settle();

    expect(h.cancel).toHaveBeenCalledTimes(1);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it('投影从 pending 变 ready 后自动载入并渲染真实列表', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'pending') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    expect(wrapper.find('.work-row').exists()).toBe(false);

    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const rows = wrapper.findAll('.work-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('甲');
    expect(rows[0].text()).toContain('3 个视频');
    expect(rows[0].text()).toContain('影视库');
    expect(wrapper.text(), '工具行念的是投影里真实的部数').toContain('2 部作品');
  });

  it('条目不可点：列表行里没有可点元素，点击也不会跳详情', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(2));

    expect(wrapper.findAll('.work-row a')).toHaveLength(0);
    expect(wrapper.findAll('.work-row button')).toHaveLength(0);
    await wrapper.find('.work-row').trigger('click');
    await settle();
    expect(routerMocks.push).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('作品条目还不能点开');
  });

  it('有字幕与有缺失的标记按条目据实出现', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('丙', { hasSubtitle: true, hasMissing: true })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));

    const text = wrapper.find('.work-row').text();
    expect(text).toContain('有匹配字幕');
    expect(text).toContain('有缺失文件');
    expect(text).not.toContain('需补充授权');
  });

  it('重建失败说清是哪个根，并把重试接回排队入口', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'failed') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();

    expect(useLibraryStore().localIndexState).toBe('failed');
    expect(emptyStateTitle(wrapper)).toBe('作品索引建立失败');
    expect(wrapper.text()).toContain('影视库：桥接读目录失败');

    const retry = wrapper
      .findAll('.empty-state__action')
      .find((button) => button.text() === '重试建立索引');
    await retry?.trigger('click');
    await settle();

    expect(h.ensureForKnownRoots).toHaveBeenCalledTimes(1);
  });

  it('有根就绪但有根失败时列表照出，并明说这一屏不是全部', async () => {
    h.statuses.value = {
      'lr:a': makeStatus('lr:a', 'ready'),
      'lr:b': makeStatus('lr:b', 'failed'),
    };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(2));

    expect(wrapper.find('.library-local-notes').text()).toContain('的索引没建起来');
  });
});

describe('LibraryView HM-02B 筛选弹层与未生效披露', () => {
  it('地址带着本批给不出真值的维度时，界面明说未生效而不是静默应用', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'movie', yearFrom: '1990' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('没有参与筛选与排序');
    expect(note).toContain('MD-01');
    expect(useLibraryStore().localIgnoredFilters).toEqual(['year', 'mediaKind']);
    // 查询照发，但服务层拿到的年份/类型条件不参与筛选：这里断的是「没被当成筛过了」的界面证据
    expect(wrapper.findAll('.library-active-filters__chip').map((chip) => chip.text()).join()).toContain('（未生效）');
  });

  it('本地筛选按钮打开弹层，应用后条件写进查询并同步地址', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    const callsBefore = queryMock.mock.calls.length;

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    expect(wrapper.find('.sheet').exists()).toBe(true);

    await clickSheetButton(wrapper, '有匹配字幕');
    await clickSheetButton(wrapper, '应用');

    const library = useLibraryStore();
    expect(library.localQuery.hasSubtitle).toBe(true);
    expect(lastReplaceQuery()).toEqual({ mode: 'local', subtitle: '1' });
    expect(queryMock.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0]).toMatchObject({
      hasSubtitle: true,
      cursor: null,
    });
  });

  it('弹层里未接入的维度禁用不可选，但地址里带过的值仍看得见', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', versions: 'multi' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();

    const multi = wrapper
      .findAll('.sheet button')
      .find((button) => button.text() === '多版本');
    expect(multi?.attributes('disabled')).toBeDefined();
    expect(multi?.classes()).toContain('filter-chip--active');
    expect(wrapper.find('.sheet').text()).toContain('MD-01');

    const countBefore = queryMock.mock.calls.length;
    await multi?.trigger('click');
    await settle();
    expect(useLibraryStore().localQuery.versionCount).toBe('multi');
    expect(queryMock.mock.calls.length).toBe(countBefore);
  });

  it('清除未生效条件后地址回到干净形状', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'series' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    await clickSheetButton(wrapper, '清除');
    await clickSheetButton(wrapper, '应用');

    expect(useLibraryStore().localQuery.mediaKind).toBeNull();
    expect(useLibraryStore().localIgnoredFilters).toEqual([]);
    expect(lastReplaceQuery()).toEqual({ mode: 'local' });
  });

  it('索引就绪但一条都不命中时，说的是「没有符合条件的本地作品」而不是「没有索引」', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({ items: [], nextCursor: null, hasMore: false, scanTruncated: false });
    goLibrary({ mode: 'local', subtitle: '1' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    expect(emptyStateTitle(wrapper)).toBe('没有符合条件的本地作品');
    expect(wrapper.text()).not.toContain('还没有本地作品索引');

    const clear = wrapper
      .findAll('.empty-state__action')
      .find((button) => button.text() === '清除筛选');
    await clear?.trigger('click');
    await settle();

    expect(useLibraryStore().localQuery.hasSubtitle).toBeNull();
    expect(lastReplaceQuery()).toEqual({ mode: 'local' });
  });
});
