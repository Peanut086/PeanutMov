/**
 * HM-02B 批次 D：媒体库本地模式的界面接线。
 *
 * A 批的契约继续有效（地址可进本地查询态、源工具栏不被污染、chips 只清自己那一维），
 * 本批把这些换成真界面：
 * - 四屏按 `localIndexState` 分（未接入 / 建立中 / 失败 / 正常列表），
 *   「索引没建」绝不能长得像「本地没有内容」；
 * - 列表用 `LocalWorkList`（不是海报墙），作品名可点开版本面板（PL-01）；MD-01 批次 C 之后
 *   行里唯一的可点元素是「N 个待确认」徽标，它开的是识别确认面板，与播放入口无关；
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

/**
 * 命名视图的存储层（SE-02 批次 E）。视图这一层只钉接线：列表渲染、应用走 store、
 * 保存/改名/删除各调对服务。上限、归一化、脏数据读回都在 `tests/unit/localSavedViewService.spec.ts`。
 */
const viewH = vi.hoisted(() => ({
  list: vi.fn(async () => [] as Array<{ id: string; name: string; query: Record<string, unknown> }>),
  save: vi.fn(async (name: string, _query?: Record<string, unknown>) => ({ id: 'v-new', name })),
  rename: vi.fn(async () => undefined),
  remove: vi.fn(async () => true),
  same: vi.fn((_stored: Record<string, unknown>, _current: unknown) => false),
}));
vi.mock('@/services/localSavedViewService', () => ({
  listLocalSavedViews: viewH.list,
  saveLocalSavedView: viewH.save,
  renameLocalSavedView: viewH.rename,
  removeLocalSavedView: viewH.remove,
  sameSavedViewQuery: viewH.same,
}));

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
const categoryMocks = vi.hoisted(() => {
  const listCategories = vi.fn(async () => []);
  return {
    listCategories,
    listCategoriesWithMeta: vi.fn(async () => ({
      categories: await listCategories(),
      fromCache: false,
      error: null,
    })),
  };
});

/**
 * 换封面面板的 IO（MD-03 批次 C）。视图这一层只钉接线：徽标 → 面板 → 收起时请一次重建。
 * 候选口径、指定落库、搬家跟文件，都在 `tests/unit/localPosterService.spec.ts`。
 */
const posterH = vi.hoisted(() => {
  type ChoiceRow = { fileId: string; revision: number; name: string; relativePath: string };
  const blank = () => ({
    candidates: [] as ChoiceRow[],
    imageCount: 0,
    unusableCount: 0,
    truncated: false,
    currentFileId: null as string | null,
  });
  return {
    blank,
    choices: blank(),
    listChoices: vi.fn(),
    pick: vi.fn(),
    reset: vi.fn(),
    requestRefresh: vi.fn(),
  };
});

vi.mock('@/services/localPosterService', () => ({ localPosterService: posterH }));

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return {
    ...mod,
    libraryService: {
      ...mod.libraryService,
      browse: browseMock,
      queryLocalLibrary: queryMock,
      ...categoryMocks,
      listAreas: vi.fn(async () => []),
      listRecent: vi.fn(async () => []),
      pickFallbackSource: vi.fn(async () => null),
    },
  };
});

import LibraryView from '@/views/LibraryView.vue';
import LocalParseReviewSheet from '@/components/library/LocalParseReviewSheet.vue';
import LocalPosterSheet from '@/components/library/LocalPosterSheet.vue';
import CollectionSheet from '@/components/collections/CollectionSheet.vue';
import { buildReviewItems, type LocalIdentityReviewItem } from '@/services/localIdentityService';
import { localParseReviewService } from '@/services/localParseReviewService';
import { useLibraryStore } from '@/stores/libraryStore';
import { useUiStore } from '@/stores/uiStore';
import type { LocalFileEntry, MediaItem } from '@/types';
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
    poster: null,
    mediaKind: null,
    year: null,
    rootIds: ['lr:a'],
    dirPath: '',
    parseConfidence: null,
    needsReviewCount: 0,
    episodeCount: null,
    fileCount: 3,
    versionCount: null,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    lastScannedAt: Date.now(),
    totalSize: null,
    addedAt: null,
    lastWatchedAt: null,
    ...over,
  };
}

/**
 * 面板行由真函数造（口径同 `tests/components/LocalParseReviewSheet.spec.ts`）：
 * 视图这一层测的是「徽标 → 面板 → 重建」的接线，判定本身不在这里重复。
 */
function reviewItemOf(relativePath: string): LocalIdentityReviewItem {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const entry: LocalFileEntry = {
    id: `f:${relativePath}`,
    rootId: 'lr:a',
    relativePath,
    name,
    ext: name.slice(name.lastIndexOf('.') + 1),
    kind: 'video',
    documentId: `doc:${relativePath}`,
    mimeType: 'video/mp4',
    size: 1_024,
    mtimeMs: 1,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 'run-1',
  };
  const [item] = buildReviewItems([entry]);
  if (!item) throw new Error(`构造面板行失败：${relativePath}`);
  return item;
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
  queryMock.mockResolvedValue({ items: [makeWork('甲'), makeWork('乙')], nextCursor: null, hasMore: false, scanTruncated: false, metadataPartial: false });
  h.statuses.value = {};
  h.requestRebuild.mockReset();
  h.ensureForKnownRoots.mockReset();
  h.ensureForKnownRoots.mockResolvedValue(undefined);
  h.cancel.mockReset();
  h.roots.value = [makeRoot('lr:a', '影视库')];
  h.list.mockReset();
  h.list.mockResolvedValue([makeRoot('lr:a', '影视库')]);
  // 换封面的桩实现装在每轮开头：`afterEach` 的 `vi.restoreAllMocks()` 会把上一轮挂的收回去，
  // 留着不重装的话 `listChoices()` 返回 `undefined`，面板渲染时直接炸在候选读取上
  posterH.choices = posterH.blank();
  posterH.listChoices.mockImplementation(async () => posterH.choices);
  posterH.pick.mockImplementation(async () => true);
  posterH.reset.mockImplementation(async () => undefined);
  route = reactive({ name: 'library', path: '/library', params: {}, query: {}, fullPath: '/library' });
  routeBox.current = route;
  goLibrary();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  activeLibrary?.$dispose();
  activeLibrary = null;
  // 确认面板那两个 spy 打在真服务单例上：不收回去，后面的用例会读到上一轮的桩实现
  vi.restoreAllMocks();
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

  it('作品名打开版本面板，行本身不跳详情：只有按钮算入口', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(2));

    expect(wrapper.findAll('.work-row a')).toHaveLength(0);
    // PL-01 起每行两个按钮：作品名开版本面板，「换封面」开指定封面面板；
    // HI-02 起再加「收进片单」，于是每行三个入口
    const buttons = wrapper.findAll('.work-row button');
    expect(buttons).toHaveLength(6);
    expect(buttons.filter((b) => b.classes().includes('work-row__title--action'))).toHaveLength(2);
    await wrapper.find('.work-row').trigger('click');
    await settle();
    expect(routerMocks.push).not.toHaveBeenCalled();
    expect(wrapper.findComponent(LocalPosterSheet).props('modelValue')).toBe(false);
    expect(wrapper.findComponent(CollectionSheet).props('modelValue')).toBe(false);
    expect(wrapper.text()).toContain('选择集数与文件版本');
  });

  it('待确认徽标按条目出现，确认过的那行另有标记；每行只有徽标可点', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [
        makeWork('甲', { needsReviewCount: 3 }),
        makeWork('乙', { parseConfidence: 'user' }),
        makeWork('丙'),
        makeWork('丁', { poster: { fileId: 'f:丁/x.jpg', revision: 2, source: 'user' } }),
      ],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(4));

    const rows = wrapper.findAll('.work-row');
    expect(rows[0].find('.work-tag--review').text()).toContain('3 个待确认');
    expect(rows[0].find('.work-tag--review').attributes('aria-label')).toContain('打开确认面板');
    // `'user'` 那档要说「按你的确认」，但不能反过来冒出待确认按钮——徽标只念待确认数
    expect(rows[1].text()).toContain('已按你的确认显示');
    expect(rows[1].find('.work-tag--review').exists()).toBe(false);
    // 每行三个入口：作品名开版本面板、换封面开指定封面面板、收进片单开归属面板；徽标只念待确认数
    expect(rows[2].findAll('button')).toHaveLength(3);
    expect(rows[2].findAll('button')[0]?.classes()).toContain('work-row__title--action');
    expect(rows[2].findAll('button')[1]?.classes()).toContain('work-tag--poster');
    expect(rows[2].findAll('button')[2]?.classes()).toContain('work-tag--collect');
    // 用户指定过封面的行要说「封面由你指定」，按钮文案也跟着改成「改封面」
    expect(rows[3].text()).toContain('封面由你指定');
    expect(rows[3].find('.work-tag--poster').text()).toBe('改封面');
  });

  it('点「收进片单」只开归属面板：线索按识别结果给，认不出集数的作品不给起播线索', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [
        makeWork('沙丘', { mediaKind: 'movie' }),
        makeWork('士兵突击', { mediaKind: 'series', episodeCount: 4 }),
      ],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(2));
    const sheet = () => wrapper.findComponent(CollectionSheet);

    await wrapper.findAll('.work-row')[0].find('.work-tag--collect').trigger('click');
    await settle();
    // 单文件正片才带线索：`fileId` 留空（本机身份不进片单，决策 U1），播哪一集由播放页自己定
    expect(sheet().props('modelValue')).toBe(true);
    expect(sheet().props('target')).toMatchObject({
      title: '沙丘',
      type: 'movie',
      posterUrl: null,
      nav: {
        origin: 'local',
        sourceId: null,
        mediaId: 'lw:沙丘',
        episodeId: 'movie',
        lineId: 'local',
        fileId: null,
      },
    });

    // 多集目录不带线索：缺 `ep` 时播放页按 `'movie'` 解析，剧集目录没这一组，
    // 点了只会得到「文件已不在索引里」这种误导性报错
    sheet().vm.$emit('update:modelValue', false);
    await settle();
    await wrapper.findAll('.work-row')[1].find('.work-tag--collect').trigger('click');
    await settle();
    expect(sheet().props('modelValue')).toBe(true);
    expect(sheet().props('target')).toMatchObject({ title: '士兵突击', type: 'series', nav: null });
    expect(routerMocks.push).not.toHaveBeenCalled();
  });

  it('点「换封面」只开换封面面板：读的是那一格的根 + 目录，且不跳详情', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    posterH.choices = {
      candidates: [
        { fileId: 'f:沙丘/x.jpg', revision: 1, name: 'x.jpg', relativePath: '沙丘/x.jpg' },
        { fileId: 'f:沙丘/y.jpg', revision: 3, name: 'y.jpg', relativePath: '沙丘/y.jpg' },
      ],
      imageCount: 2,
      unusableCount: 0,
      truncated: false,
      currentFileId: 'f:沙丘/y.jpg',
    };
    queryMock.mockResolvedValue({
      items: [makeWork('沙丘', { dirPath: '沙丘' })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));

    await wrapper.find('.work-tag--poster').trigger('click');
    await settle();

    const sheet = wrapper.findComponent(LocalPosterSheet);
    expect(sheet.exists()).toBe(true);
    expect(sheet.props('modelValue')).toBe(true);
    // 面板拿到的就是这一行：归属取行的第一个根，目录取投影里的 `dirPath`
    expect(sheet.props('target')).toEqual({ rootId: 'lr:a', dirPath: '沙丘', title: '沙丘' });
    expect(posterH.listChoices).toHaveBeenCalledWith('lr:a', '沙丘');
    expect(wrapper.findAll('.ps-name').map((n) => n.text())).toEqual(['x.jpg', 'y.jpg']);
    // 「当前使用」标在生效那张上，不是标在第一张
    expect(wrapper.find('.ps-pick[aria-pressed="true"] .ps-name')?.text()).toBe('y.jpg');
    expect(routerMocks.push).not.toHaveBeenCalled();
  });

  it('换封面面板里挑一张后收起，重建请求才发一次（一次会话换几张不该折叠几次）', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    posterH.choices = {
      candidates: [
        { fileId: 'f:沙丘/x.jpg', revision: 1, name: 'x.jpg', relativePath: '沙丘/x.jpg' },
        { fileId: 'f:沙丘/y.jpg', revision: 1, name: 'y.jpg', relativePath: '沙丘/y.jpg' },
      ],
      imageCount: 2,
      unusableCount: 0,
      truncated: false,
      currentFileId: null,
    };
    queryMock.mockResolvedValue({
      items: [makeWork('沙丘', { dirPath: '沙丘' })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));
    expect(posterH.requestRefresh).not.toHaveBeenCalled();

    await wrapper.find('.work-tag--poster').trigger('click');
    await settle();
    const first = wrapper.findAll('.ps-pick')[0];
    await first?.trigger('click');
    await settle();
    expect(posterH.pick).toHaveBeenCalledWith('lr:a', '沙丘', 'f:沙丘/x.jpg');
    // 挑完只是落库，卡片要等整根折叠才换：这期间不发重建，面板里先给一句话说明
    expect(posterH.requestRefresh).not.toHaveBeenCalled();
    expect(wrapper.find('.ps-notice').text()).toContain('收起面板后');

    await wrapper.find('.ps-close').trigger('click');
    await settle();
    expect(posterH.requestRefresh).toHaveBeenCalledTimes(1);
    expect(posterH.requestRefresh).toHaveBeenCalledWith('lr:a');
  });

  it('没挑过图时收起面板不请重建：只开只看，投影没必要为一次读重跑整根', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('沙丘', { dirPath: '沙丘' })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));

    await wrapper.find('.work-tag--poster').trigger('click');
    await settle();
    await wrapper.find('.ps-close').trigger('click');
    await settle();

    expect(posterH.requestRefresh).not.toHaveBeenCalled();
  });

  it('点徽标只开确认面板：读的是那一格的根 + 目录，且不跳详情', async () => {
    const list = vi
      .spyOn(localParseReviewService, 'listReviewItems')
      .mockResolvedValue({ items: [reviewItemOf('沙丘/花絮.mp4')], truncated: false });
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('沙丘', { needsReviewCount: 1, dirPath: '沙丘' })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));

    await wrapper.find('.work-tag--review').trigger('click');
    await settle();

    const sheet = wrapper.findComponent(LocalParseReviewSheet);
    expect(sheet.exists()).toBe(true);
    expect(sheet.props('modelValue')).toBe(true);
    // 面板拿到的就是这一行：归属取行的第一个根，目录取投影里的 `dirPath`
    expect(sheet.props('target')).toEqual({ rootId: 'lr:a', dirPath: '沙丘', title: '沙丘' });
    expect(list).toHaveBeenCalledWith('lr:a', '沙丘');
    expect(wrapper.find('.rv-name').text()).toBe('花絮.mp4');
    expect(routerMocks.push).not.toHaveBeenCalled();
  });

  it('面板里确认后收起，请求落到投影服务：徽标才会跟着降', async () => {
    vi.spyOn(localParseReviewService, 'listReviewItems').mockResolvedValue({
      items: [reviewItemOf('沙丘/花絮.mp4')],
      truncated: false,
    });
    const confirm = vi.spyOn(localParseReviewService, 'confirm').mockResolvedValue(true);
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('沙丘', { needsReviewCount: 1, dirPath: '沙丘' })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(wrapper.findAll('.work-row')).toHaveLength(1));
    expect(h.requestRebuild).not.toHaveBeenCalled();

    await wrapper.find('.work-tag--review').trigger('click');
    await settle();
    await wrapper.find('.rv-head').trigger('click');
    await settle();
    const asParsed = wrapper
      .findAll('.rv-actions button')
      .find((b) => b.text().includes('按原样确认'));
    await asParsed?.trigger('click');
    await settle();
    expect(confirm).toHaveBeenCalledWith({ rootId: 'lr:a', fileId: 'f:沙丘/花絮.mp4' });

    await wrapper.find('.rv-close').trigger('click');
    await settle();

    expect(h.requestRebuild).toHaveBeenCalledTimes(1);
    expect(h.requestRebuild).toHaveBeenCalledWith('lr:a');
  });

  it('有字幕与有缺失的标记按条目据实出现', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('丙', { hasSubtitle: true, hasMissing: true })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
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
  it('地址带着版本数时它真的参与筛选，类型与年代念口径；未生效只留给判不出的类型', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'movie', yearFrom: '1990', versions: 'multi' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    // PL-01 起版本数有真值：不再出现在「未生效」说明里，也不再加（未生效）后缀
    expect(note).not.toContain('版本数 还拿不到');
    expect(note).toContain('只筛认得出来源的作品');
    expect(useLibraryStore().localIgnoredFilters).toEqual([]);

    const chips = wrapper.findAll('.library-active-filters__chip').map((chip) => chip.text());
    expect(chips.join()).toContain('类型：电影');
    expect(chips.join()).toContain('年代：');
    expect(chips.filter((t) => t.includes('（未生效）'))).toHaveLength(0);
    // 查询条件原样交给服务层：版本数自 PL-01 起也是真话
    expect(queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0]).toMatchObject({
      mediaKind: 'movie',
      yearRange: { from: 1990, to: null },
      versionCount: 'multi',
    });
  });

  it('地址带着两种来源都判不出的类型时，界面明说未生效；年代与电影/剧集类型已生效', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'anime', yearFrom: '1990' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('类型 还拿不到可靠数据');
    expect(note).toContain('没有参与筛选与排序');
    expect(useLibraryStore().localIgnoredFilters).toEqual(['mediaKind']);
    // 只有类型带「未生效」后缀；年代已经是真话，不该再挂这个标记
    const chips = wrapper.findAll('.library-active-filters__chip').map((chip) => chip.text());
    expect(chips.join()).toContain('类型：动漫（未生效）');
    expect(chips.join()).toContain('年代：1990 年后');
    expect(chips.find((text) => text.includes('年代'))).not.toContain('未生效');
  });

  it('弹层里年代与类型可以选，应用后写进查询与地址', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    const callsBefore = queryMock.mock.calls.length;

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    await clickSheetButton(wrapper, '剧集');
    await clickSheetButton(wrapper, '近 10 年');
    await clickSheetButton(wrapper, '应用');

    const library = useLibraryStore();
    const now = new Date().getFullYear();
    expect(library.localQuery.mediaKind).toBe('series');
    expect(library.localQuery.yearRange).toEqual({ from: now - 9, to: null });
    expect(library.localIgnoredFilters).toEqual([]);
    expect(lastReplaceQuery()).toEqual({ mode: 'local', kind: 'series', yearFrom: String(now - 9) });
    // 条件真的交给了服务层，并回首页重查，不只是在界面上画了个 chip
    expect(queryMock.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0]).toMatchObject({
      mediaKind: 'series',
      yearRange: { from: now - 9, to: null },
      cursor: null,
    });
  });

  it('元数据触顶时说明「年代/类型这一轮没参与」，与「列表可能不全」是两句话', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('甲', { year: 1997 })],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: true,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('没读全它们的年代与类型');
    expect(note).not.toContain('列表可能不完整');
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

  it('弹层里版本数已生效可选，只有判不出来源的类型仍禁用', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', versions: 'multi' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();

    const multi = wrapper
      .findAll('.sheet button')
      .find((button) => button.text() === '多版本');
    expect(multi?.attributes('disabled')).toBeUndefined();
    expect(multi?.classes()).toContain('filter-chip--active');
    // 禁用说明里只剩「动漫 / 综艺 / 其他」这一类，版本数不再等 PL-01
    expect(wrapper.find('.sheet').text()).not.toContain('PL-01');
    expect(wrapper.find('.sheet').text()).toContain('版本数按');

    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.versionCount).toBe('multi');
  });

  it('年代起止填了就参与筛选，非法或反向当没填（回显「不限」）', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const inputs = wrapper.findAll('.filter-years__input');
    await inputs[0]?.setValue('2000');
    await inputs[1]?.setValue('2010');
    await settle();
    expect(wrapper.find('.filter-years__state').text()).toBe('2000–2010');
    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.yearRange).toEqual({ from: 2000, to: 2010 });
    expect(lastReplaceQuery()).toEqual({ mode: 'local', yearFrom: '2000', yearTo: '2010' });
    expect(queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0]).toMatchObject({
      yearRange: { from: 2000, to: 2010 },
    });

    // 反向区间：不擅自交换也不夹到边界，当作没填（读法回「不限」，连「清除」按钮都不再出现）
    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const again = wrapper.findAll('.filter-years__input');
    await again[0]?.setValue('2020');
    await again[1]?.setValue('1980');
    await settle();
    expect(wrapper.find('.filter-years__state').text()).toBe('不限');
    expect(wrapper.find('.filter-clear').exists()).toBe(false);
    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.yearRange).toEqual({ from: null, to: null });
    expect(lastReplaceQuery()).toEqual({ mode: 'local' });

    // 合法区间填了再手动清掉：地址同样回到干净形状
    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const third = wrapper.findAll('.filter-years__input');
    await third[0]?.setValue('1990');
    await settle();
    expect(wrapper.find('.filter-years__state').text()).toBe('1990 年起');
    await clickSheetButton(wrapper, '清除');
    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.yearRange).toEqual({ from: null, to: null });
    expect(lastReplaceQuery()).toEqual({ mode: 'local' });
  });

  it('清除未生效条件只清判不出的类型，已生效的版本数留着', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', versions: 'multi', kind: 'anime' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    await wrapper.find('.filter-clear--unready').trigger('click');
    await settle();
    await clickSheetButton(wrapper, '应用');

    const library = useLibraryStore();
    // 版本数自 PL-01 起是生效条件，不该被「清除未生效」顺手带走
    expect(library.localQuery.versionCount).toBe('multi');
    expect(library.localQuery.mediaKind).toBeNull();
    expect(lastReplaceQuery()).toEqual({ mode: 'local', versions: 'multi' });
  });

  it('清除未生效条件只清未生效的：已生效的年代留着', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'anime', yearFrom: '1990' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    // 两个「清除」按钮语义不同，点未生效那一组的那个：年代组的那个只清年代
    await wrapper.find('.filter-clear--unready').trigger('click');
    await settle();
    await clickSheetButton(wrapper, '应用');

    const library = useLibraryStore();
    expect(library.localQuery.mediaKind).toBeNull();
    expect(library.localQuery.yearRange).toEqual({ from: 1990, to: null });
    expect(library.localIgnoredFilters).toEqual([]);
    expect(lastReplaceQuery()).toEqual({ mode: 'local', yearFrom: '1990' });
  });

  it('索引就绪但一条都不命中时，说的是「没有符合条件的本地作品」而不是「没有索引」', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({ items: [], nextCursor: null, hasMore: false, scanTruncated: false, metadataPartial: false });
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

describe('LibraryView SE-01 本地关键词搜索', () => {
  it('输入走防抖：窗口内不发查询，到点才把关键词发下去并写进地址', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();
    const library = useLibraryStore();
    const callsBefore = queryMock.mock.calls.length;

    await wrapper.find('.library-toolbar__search').setValue('士兵');
    await settle();
    expect(queryMock.mock.calls.length, '防抖没到点就发查询，等于每敲一个字重查一次片库').toBe(callsBefore);

    await new Promise((resolve) => setTimeout(resolve, 360));
    await settle();

    expect(library.localQuery.keyword).toBe('士兵');
    expect(lastReplaceQuery()).toEqual({ mode: 'local', q: '士兵' });
    expect(queryMock.mock.calls[callsBefore]?.[0]).toMatchObject({ keyword: '士兵' });
  });

  it('地址里的 q 会渲染成可清除的搜索 chip，清除后关键词归零', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const chip = wrapper
      .findAll('.library-active-filters__chip')
      .find((button) => button.text().includes('搜索：士兵'));
    expect(chip, '关键词要看得见，否则用户以为筛没生效').toBeTruthy();
    expect((wrapper.find('.library-toolbar__search').element as HTMLInputElement).value).toBe('士兵');

    await chip?.trigger('click');
    await settle();

    expect(useLibraryStore().localQuery.keyword).toBeNull();
    expect(lastReplaceQuery()).toEqual({ mode: 'local' });
  });

  it('元数据触顶 + 关键词时说「仍按相关度排序」，不许说成退回扫描时间', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: true,
      indexMissing: false,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('没读全它们的年代与类型');
    expect(note).toContain('仍按相关度排序');
    expect(note).not.toContain('已改回按最近扫描排序');
  });

  it('元数据触顶 + 四维筛选时，那一句要把四维一起报出来，不再只提年代与类型', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('甲')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: true,
      indexMissing: false,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local', genre: '剧情', actor: '张三' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    // 同一原因（元数据没读全）退场的维度合并成一句报，但必须点名是哪几维
    expect(note).toContain('题材 / 地区 / 演员 / 导演');
    expect(note).toContain('已改回按最近扫描排序');
    expect(note).not.toContain('没读全它们的年代与类型');
  });

  it('没选四维时那句保持原样：不替用户解释一个他没用的条件', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('甲')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: true,
      indexMissing: false,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('没读全它们的年代与类型');
    expect(note).not.toContain('演员');
  });

  it('索引缺失时说明「这次按全表找」，与「列表可能不完整」分开播报', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: true,
      indexPartial: false,
      watchPartial: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('按全表逐条找');
    expect(note).not.toContain('列表可能不完整');
  });

  it('兜底扫到上限时不许再说「整个片库」：索引没建好且扫穿 = 结果可能不全', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: true,
      metadataPartial: false,
      indexMissing: true,
      indexPartial: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('只翻了片库前面一部分');
    expect(note).not.toContain('结果仍是整个片库');
  });

  it('降过档时说清降到哪一档，并给出「结果过多，请补充条件」', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: true,
      degradeLevel: 2,
      tooMany: true,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    // 两句都要在：只讲「请补充条件」用户不知道结果为什么少，只讲档位用户不知道该做什么
    expect(note).toContain('只按片名整串找');
    expect(note).toContain('结果过多，请补充条件');
    expect(note).not.toContain('按全表逐条找');
    // 超预算不许白屏：候选照旧渲染
    expect(wrapper.text()).toContain('士兵突击');
  });

  it('降了档但没触顶：只说这一档做了什么，不催用户补充条件', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
      degradeLevel: 1,
      tooMany: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    const note = wrapper.find('.library-local-notes').text();
    expect(note).toContain('只按片名和解析标题找');
    expect(note).not.toContain('结果过多');
  });

  it('没降级时不多嘴：三档都没触顶就不出现降级那句', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('士兵突击')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
      degradeLevel: 0,
      tooMany: false,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    // 无话可说时整块不渲染（容器带 `v-if`，别把它退化成「渲染了但空着」）
    expect(wrapper.find('.library-local-notes').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('结果过多');
    expect(wrapper.text()).not.toContain('只按片名');
    expect(wrapper.text()).toContain('士兵突击');
  });
});

describe('LibraryView SE-02 批次 D：三档新排序、版本数组位与两条新披露', () => {
  /** 弹层里三档新排序都真的可选、可选完真的进查询与地址（不是摆着好看的档位） */
  it('弹层新增「文件大小 / 最近添加 / 最近观看」，应用后写进查询与地址', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const sheet = wrapper.find('.sheet');
    for (const label of ['文件大小', '最近添加', '最近观看']) {
      expect(sheet.text()).toContain(label);
      // 新档位不许靠「禁用 + 待接入」糊过去：真给不出值就不该出现在生效组里
      const chip = sheet.findAll('button').find((node) => node.text() === label);
      expect(chip?.attributes('disabled')).toBeUndefined();
    }

    await clickSheetButton(wrapper, '文件大小');
    expect(sheet.text()).toContain('体积是目录内视频文件之和');
    await clickSheetButton(wrapper, '应用');

    expect(useLibraryStore().localQuery.sort).toEqual({ by: 'totalSize', direction: 'desc' });
    expect(lastReplaceQuery()).toEqual({ mode: 'local', sort: 'size' });
    const last = queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0] as Record<string, unknown>;
    expect(last.sort).toEqual({ by: 'totalSize', direction: 'desc' });
    expect(last.cursor).toBeNull();
  });

  /** 验收 9：弹层不再骗人——版本数搬到生效组，并且真的计入「应用（N）」 */
  it('版本数搬到生效组：未生效区不再有它，点一下计入条件数', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    const groups = wrapper.findAll('.filter-group');
    const unready = groups.find((group) => group.text().includes('未生效的条件'));
    expect(unready?.text()).not.toContain('单版本');
    const versionGroup = groups.find((group) => group.find('h3').text() === '版本');
    expect(versionGroup?.text()).toContain('版本数按');

    expect(wrapper.find('.filter-actions__apply').text()).toBe('应用');
    await clickSheetButton(wrapper, '单版本');
    expect(wrapper.find('.filter-actions__apply').text()).toBe('应用（1）');
    await clickSheetButton(wrapper, '单版本');
    expect(wrapper.find('.filter-actions__apply').text()).toBe('应用');

    await clickSheetButton(wrapper, '多版本');
    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.versionCount).toBe('multi');
    expect(lastReplaceQuery()).toEqual({ mode: 'local', versions: 'multi' });
  });

  /** 验收 5：`watchPartial` 单独成句，且不与既有四句合并 */
  it('watchPartial 单独播报一句', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('甲')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
      watchPartial: true,
    });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    const notes = wrapper.findAll('.library-local-notes p').map((node) => node.text());
    expect(notes).toContain(
      '本地续播记录太多，这一轮没读全它们：按「最近观看」排序本次未生效，已改回按最近扫描排序。',
    );
    // 元数据那句没被顺手合并进来（本轮 metadataPartial=false，两个 flag 各说各话）
    expect(notes.join(' ')).not.toContain('年代与类型');
  });

  it('两条披露同时为真时仍是两句，各说各的', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue({
      items: [makeWork('甲')],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: true,
      indexMissing: false,
      indexPartial: false,
      watchPartial: true,
    });
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await settle();

    const notes = wrapper.findAll('.library-local-notes p').map((node) => node.text());
    const meta = notes.find((text) => text.includes('年代与类型'));
    const watch = notes.find((text) => text.includes('「最近观看」没参与排序'));
    expect(meta).toBeDefined();
    expect(watch).toBeDefined();
    expect(meta).not.toBe(watch);
    // 带关键词时元数据那句本来就说「仍按相关度排序」，观看那句不能冒充它是同一件事
    expect(meta).toContain('结果仍按相关度排序');
  });

  /** 验收 2 的列表侧：相关度是主键这件事要在列表上念出来，且排序能被一键撤掉 */
  it('带关键词时念出「先按相关度」，排序 chip 一撤就回默认档', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', q: '士兵', sort: 'size' });
    const wrapper = await mountView();
    await settle();

    expect(wrapper.find('.library-local-notes').text()).toContain(
      '带关键词时先按相关度排序，「文件大小」只在同分的作品之间生效。',
    );
    const chip = wrapper
      .findAll('.library-active-filters__chip')
      .find((node) => node.text().includes('排序：文件大小'));
    expect(chip).toBeDefined();

    await chip?.trigger('click');
    expect(useLibraryStore().localQuery.sort).toEqual({ by: 'lastScannedAt', direction: 'desc' });
    expect(lastReplaceQuery()).toEqual({ mode: 'local', q: '士兵' });
    // 关键词是工具栏那一栏的事，撤排序不许把它一起撤掉
    expect(useLibraryStore().localQuery.keyword).toBe('士兵');
  });

  it('弹层应用时带着关键词说明，且不改写工具栏那个词', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', q: '士兵' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());

    await wrapper.find('.library-toolbar__btn').trigger('click');
    await settle();
    // 验收 2 的弹层侧：同一句话在弹层里也念得出来
    expect(wrapper.find('.sheet').text()).toContain('这一轮带着关键词「士兵」');

    await clickSheetButton(wrapper, '最近观看');
    await clickSheetButton(wrapper, '应用');
    expect(useLibraryStore().localQuery.keyword).toBe('士兵');
    expect(useLibraryStore().localQuery.sort.by).toBe('lastWatchedAt');
    expect(lastReplaceQuery()).toEqual({ mode: 'local', q: '士兵', sort: 'watched' });
  });
});

describe('LibraryView SE-02 批次 E：命名视图行', () => {
  /**
   * 真 uiStore 的确认框要等全局 `ConfirmDialog` 来 resolve，页面级测试没挂它 —— 不接住这个
   * Promise 用例就一直悬着。这里只换答复，确认框长什么样不归这一层测。
   */
  function stubConfirm(answer: boolean) {
    return vi.spyOn(useUiStore(), 'confirm').mockResolvedValue(answer);
  }

  const blankQuery = {
    rootId: null,
    keyword: null,
    mediaKind: null,
    yearRange: { from: null, to: null },
    hasSubtitle: null,
    availability: null,
    versionCount: null,
    sort: { by: 'lastScannedAt', direction: 'desc' },
  };

  function makeView(over: Record<string, unknown> = {}) {
    return { id: 'v-1', name: '电影按年代', createdAt: 1, updatedAt: 1, query: blankQuery, ...over };
  }

  it('存过条件就出 chip，一个都没存时那句提示说明这一行是干什么的', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    expect(wrapper.find('.library-views__empty').text()).toContain('还没有存过的条件');

    viewH.list.mockResolvedValue([makeView(), makeView({ id: 'v-2', name: '追更' })]);
    // 换出再换回本地模式触发重读：刷新按钮只管作品列表，视图行读的是 kv，一次进页一读就够
    const library = useLibraryStore();
    library.localMode = false;
    await settle();
    library.localMode = true;
    await settle();
    const chips = wrapper.findAll('.library-view__main');
    expect(chips.map((node) => node.text())).toEqual(['电影按年代', '追更']);
    expect(wrapper.find('.library-views__empty').exists()).toBe(false);
    // 未应用的 chip 不该报「已按下」——那会让读屏以为这一屏就是它
    expect(chips[0]?.attributes('aria-pressed')).toBe('false');
  });

  it('点 chip 走 store 的整份应用：条件、地址、首页游标一起回位', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.list.mockResolvedValue([makeView({ query: { ...blankQuery, mediaKind: 'movie', sort: { by: 'year', direction: 'asc' } } })]);
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-view__main').trigger('click');
    await settle();
    expect(useLibraryStore().localQuery.mediaKind).toBe('movie');
    expect(useLibraryStore().localQuery.sort).toEqual({ by: 'year', direction: 'asc' });
    expect(lastReplaceQuery()).toEqual({ mode: 'local', kind: 'movie', sort: 'year', order: 'asc' });
    const last = queryMock.mock.calls[queryMock.mock.calls.length - 1]?.[0] as Record<string, unknown>;
    // 应用视图必须回首页：存进去的不含游标，带着旧游标查询就是拿上一份条件的翻页位置
    expect(last.cursor).toBeNull();
  });

  it('已应用的 chip 再点一下是改名，不是重跑一遍查询', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.list.mockResolvedValue([makeView({ query: { ...blankQuery, mediaKind: 'movie' } })]);
    viewH.same.mockImplementation((query: Record<string, unknown>) => query.mediaKind === 'movie');
    goLibrary({ mode: 'local', kind: 'movie' });
    const wrapper = await mountView();
    await settle();

    const chip = wrapper.find('.library-view__main');
    expect(chip.attributes('aria-pressed')).toBe('true');
    expect(chip.attributes('aria-label')).toBe('重命名视图 电影按年代');
    const before = queryMock.mock.calls.length;

    await chip.trigger('click');
    await settle();
    expect(queryMock.mock.calls.length).toBe(before);
    expect(wrapper.find('.library-views__input')?.attributes('aria-label')).toBe('重命名视图');
    // 名字预填现名，不是让用户重打一遍
    expect((wrapper.find('.library-views__input').element as HTMLInputElement).value).toBe('电影按年代');

    await wrapper.find('.library-views__input').setValue('  新名字  ');
    await wrapper.find('.library-views__submit').trigger('click');
    await settle();
    expect(viewH.rename).toHaveBeenCalledWith('v-1', '  新名字  ');
    expect(viewH.save).not.toHaveBeenCalled();
    expect(wrapper.find('.library-views__form').exists()).toBe(false);
  });

  it('保存当前：名字默认取屏上 chip 的文案，提交带的是当前条件', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    goLibrary({ mode: 'local', kind: 'movie', subtitle: '1' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-views__save').trigger('click');
    await settle();
    const input = wrapper.find('.library-views__input');
    expect((input.element as HTMLInputElement).value).toBe('类型：电影 · 字幕：有');

    await input.setValue('我的片单');
    await wrapper.find('.library-views__submit').trigger('click');
    await settle();
    expect(viewH.save).toHaveBeenCalledTimes(1);
    expect(viewH.save.mock.calls[0]?.[0]).toBe('我的片单');
    const savedQuery = viewH.save.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(savedQuery.mediaKind).toBe('movie');
    expect(savedQuery.hasSubtitle).toBe(true);
    expect(useLibraryStore().localQuery.mediaKind).toBe('movie');
    expect(toastMocks.success).toHaveBeenCalledWith('已保存视图「我的片单」');
    // 存完立刻重读：不重读的话新 chip 要等下次进页才出现
    expect(viewH.list.mock.calls.length).toBeGreaterThan(1);
  });

  it('服务层拒绝（超限 / 空名）时报错并留着输入行，不清用户刚打的字', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.save.mockRejectedValueOnce({ code: 'E_INVALID_INPUT', message: '视图最多保存 20 个，请先删除一个' });
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-views__save').trigger('click');
    await wrapper.find('.library-views__input').setValue('装不下的名字');
    await wrapper.find('.library-views__submit').trigger('click');
    await settle();

    expect(toastMocks.error).toHaveBeenCalledWith('视图最多保存 20 个，请先删除一个');
    expect(wrapper.find('.library-views__form').exists()).toBe(true);
    expect((wrapper.find('.library-views__input').element as HTMLInputElement).value).toBe('装不下的名字');
    expect(viewH.list.mock.calls.length).toBe(1);
  });

  it('删除要先确认；确认才落服务并重装列表，取消就什么都不动', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.list.mockResolvedValue([makeView()]);
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    const confirm = stubConfirm(true);
    confirm.mockResolvedValueOnce(false);
    await wrapper.find('.library-view__remove').trigger('click');
    await settle();
    expect(viewH.remove).not.toHaveBeenCalled();
    expect(wrapper.findAll('.library-view')).toHaveLength(1);

    // 第二下真删：服务层删完再读就是空表，chip 该随之消失、留那句提示
    viewH.list.mockResolvedValue([]);
    await wrapper.find('.library-view__remove').trigger('click');
    await settle();
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ danger: true, confirmText: '删除' }));
    expect(viewH.remove).toHaveBeenCalledWith('v-1');
    expect(wrapper.findAll('.library-view')).toHaveLength(0);
    expect(wrapper.find('.library-views__empty').exists()).toBe(true);
  });

  it('切回在线源时视图行整块消失，命名行也不会带着半截名字留下来', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.list.mockResolvedValue([makeView()]);
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    await wrapper.find('.library-views__save').trigger('click');
    await wrapper.find('.library-views__input').setValue('没提交的名字');
    expect(wrapper.find('.library-views__form').exists()).toBe(true);

    const library = useLibraryStore();
    library.localMode = false;
    await settle();
    expect(wrapper.find('.library-views').exists()).toBe(false);
    expect(wrapper.find('.category-tabs-stub').exists()).toBe(true);

    library.localMode = true;
    await settle();
    expect(wrapper.find('.library-views__form').exists()).toBe(false);
  });

  it('读视图列表失败不影响这一屏：列表照出，那一行退回空态', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    viewH.list.mockRejectedValueOnce(new Error('IndexedDB 被打断'));
    goLibrary({ mode: 'local' });
    const wrapper = await mountView();
    await settle();

    expect(wrapper.findAll('.work-row')).toHaveLength(2);
    expect(wrapper.find('.library-views__empty').exists()).toBe(true);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

describe('LibraryView X10 拼音首字母的可发现性', () => {
  const miss = () => ({ items: [], nextCursor: null, hasMore: false, scanTruncated: false, metadataPartial: false });

  it('只打关键词没命中也算「有条件」，并补一句首字母怎么打', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue(miss());
    goLibrary({ mode: 'local', q: 'sbtj' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    expect(emptyStateTitle(wrapper)).toBe('没有符合条件的本地作品');
    const desc = wrapper.find('.empty-state__desc').text();
    expect(desc).toContain('关键词');
    expect(desc).toContain('sbtj');
  });

  it('没打关键词时不说这句：那一屏的空和首字母无关', async () => {
    h.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    queryMock.mockResolvedValue(miss());
    goLibrary({ mode: 'local', subtitle: '1' });
    const wrapper = await mountView();
    await vi.waitFor(() => expect(queryMock).toHaveBeenCalled());
    await settle();

    expect(useLibraryStore().localQuery.keyword).toBeNull();
    expect(wrapper.find('.empty-state__desc').text()).not.toContain('首字母');
  });
});
