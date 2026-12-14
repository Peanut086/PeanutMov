/**
 * HM-01 + IM-01 批次 C：首页本地片库工作台
 *
 * 锁住这两批的方向边界：
 * 1. 「目录授权」「文件索引」两行念的都是服务层事实（授权来自缓存，条数来自库里真实计数）；
 *    「修复队列」行与卡读 `localScanReportService`（IM-04 批次 A），同样只念服务层给的事实；
 * 2. 主按钮只在有能力的端可点，且在点击里直接拉起选择器（用户手势约束）；
 * 3. 豆瓣入口从首屏主位下移到继续观看之后；
 * 4. 跨源缓存区块暂命名为「最近内容」，避免误称本地扫描入库结果。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { DownloadTask, HistoryRecord, LocalRootRecord, MediaItem } from '@/types';
import type { LocalRootOverview } from '@/services/localLibraryOverviewService';

/**
 * 就绪卡只消费服务层的缓存与两个动作，mock 掉就不必为一张卡片打开 fake IndexedDB，
 * 也不依赖 happy-dom 是否提供 `showDirectoryPicker`（真实环境里两种分支都要测到）。
 */
const h = vi.hoisted(() => ({
  supported: true,
  addCalls: 0,
  rootsRef: null as unknown as { value: LocalRootRecord[] },
  runsRef: null as unknown as { value: Record<string, unknown> },
  counts: {} as Record<string, number>,
  /** rootId → 整根核对结果；没写的根按「没有台账」处理 */
  overviews: {} as Record<string, unknown>,
  overviewCalls: 0,
  invalidations: 0,
  /** rootId → 扫描报告读数（IM-04 批次 A）；没写的根按「没有台账」处理 */
  reports: {} as Record<string, unknown>,
  reportCalls: 0,
  reportInvalidations: 0,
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

vi.mock('@/services/localScanService', async () => {
  const { shallowRef } = await import('vue');
  const runs = shallowRef<Record<string, unknown>>({});
  h.runsRef = runs;
  return {
    localScanService: {
      runs,
      get: (rootId: string) => runs.value[rootId] ?? null,
      loadLatest: async (ids: string[]) => {
        for (const id of ids) if (!(id in runs.value)) runs.value[id] = null;
        return runs.value;
      },
      history: async () => [],
      countFiles: async (rootId: string) => h.counts[rootId] ?? 0,
    },
  };
});

/**
 * 概览服务只订「取数」这一层：`summarize` 是纯函数，用真实现，
 * 免得测试里的合并口径和线上是两套。
 */
vi.mock('@/services/localLibraryOverviewService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/localLibraryOverviewService')>();
  const blank = (rootId: string): LocalRootOverview => ({
    rootId,
    status: 'no_run',
    total: 0,
    kindCounts: { video: 0, subtitle: 0, nfo: 0, image: 0 },
    missing: 0,
    permissionRequired: 0,
    recent: [],
    scanned: 0,
    durationMs: 0,
  });
  const read = (rootId: string): LocalRootOverview =>
    (h.overviews[rootId] as LocalRootOverview | undefined) ?? blank(rootId);
  return {
    ...actual,
    localLibraryOverviewService: {
      ...actual.localLibraryOverviewService,
      overviewOf: async (rootId: string) => read(rootId),
      overviewOfAll: async (ids: string[]) => {
        h.overviewCalls += 1;
        return Object.fromEntries(ids.map((id) => [id, read(id)]));
      },
      invalidate: () => {
        h.invalidations += 1;
      },
    },
  };
});

/**
 * 报告读模型同上：只替取数那一层（`reportOfAll` / `invalidate`），
 * `summarize` 用真实现——首页行内那一句与卡内数字必须走同一份合并口径。
 */
vi.mock('@/services/localScanReportService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/localScanReportService')>();
  // 类别清单吃标签层的顺序，加一类不必再改桩
  const { LOCAL_REPORT_ISSUE_ORDER: KINDS } = await import('@/shared/localScanLabels');
  const blankReport = (rootId: string) => ({
    rootId,
    status: 'no_run' as const,
    runId: null,
    runState: null,
    finishedAt: null,
    categories: Object.fromEntries(
      KINDS.map((kind) => [kind, { kind, evidence: 'unavailable', count: null, items: [], truncated: false, note: null }]),
    ),
    pendingKinds: [],
    anyUnknown: true,
    failedDirs: null,
    durationMs: 0,
  });
  return {
    ...actual,
    localScanReportService: {
      ...actual.localScanReportService,
      reportOfAll: async (ids: string[]) => {
        h.reportCalls += 1;
        return Object.fromEntries(ids.map((id) => [id, h.reports[id] ?? blankReport(id)]));
      },
      invalidate: () => {
        h.reportInvalidations += 1;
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
import { LOCAL_REPORT_ISSUE_ORDER } from '@/shared/localScanLabels';
import { appEvents } from '@/services/events';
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

/** 整根核对结果替身：默认是「一根台账都没有」，需要的用例自己覆盖 */
function makeOverview(rootId: string, overrides: Partial<LocalRootOverview> = {}): LocalRootOverview {
  return {
    rootId,
    status: 'ready',
    total: 0,
    kindCounts: { video: 0, subtitle: 0, nfo: 0, image: 0 },
    missing: 0,
    permissionRequired: 0,
    recent: [],
    scanned: 0,
    durationMs: 12,
    ...overrides,
  };
}

/**
 * 「最近入库」的排序键是 `firstSeenAt` 倒序、同值再按路径升序（`localLibraryOverviewService.summarize`）。
 * 逐条现取 `Date.now()` 会让这一批 fixture 的先后取决于造这 8 个对象花了多久：跨过一毫秒就把
 * 「前 6 条」换一批人，满载的全量套件里必红（单跑三次也未必绿）。整份文件共用一个戳，
 * 顺序就成了排序口径的结果而不是时钟的运气，「刚刚」那类相对时间也照旧成立。
 */
const RECENT_STAMP = Date.now();

function makeRecent(
  rootId: string,
  name: string,
  overrides: Partial<LocalRootOverview['recent'][number]> = {},
) {
  return {
    id: `${rootId}/${name}`,
    rootId,
    name,
    relativePath: `子目录/${name}`,
    size: 1_500_000_000,
    mtimeMs: RECENT_STAMP,
    firstSeenAt: RECENT_STAMP,
    hasSubtitle: false,
    ...overrides,
  };
}

/** 取卡片里某一行的读数（同名标签在卡里出现多次，按行取才不会出现测错对象的红） */
function rowValue(card: { findAll: (s: string) => Array<{ findAll: (s: string) => Array<{ text(): string }> }> }, label: string): string {
  for (const li of card.findAll('li')) {
    const cells = li.findAll('.local-card__label');
    if (cells.length === 1 && cells[0]?.text() === label) {
      const value = li.findAll('.local-card__value');
      return value.length === 1 ? value[0]!.text() : '';
    }
  }
  return '';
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
  h.runsRef.value = {};
  h.counts = {};
  h.overviews = {};
  h.overviewCalls = 0;
  h.invalidations = 0;
  h.reports = {};
  h.reportCalls = 0;
  h.reportInvalidations = 0;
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
    // 一个目录都没加时不该摆修复队列：那会儿「尚未核对」是废话（IM-04 批次 A）
    expect(rowValue(localCard, '修复队列')).toBe('未接入');
    expect(localCard.find('[data-repair-queue]').exists()).toBe(false);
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

  // ===== IM-02 批次 D：「文件索引」行从占位变成事实 =====

  it('有目录但一轮都没扫过：索引行写「未扫描」，队列行如实说「还没有扫描记录」', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('未扫描');
    expect(localCard.text()).toContain('可暂停、可续、可取消');
    // 没有台账就不摆数字：这一行说的是「还没核对」，不是「核对过、没问题」
    expect(rowValue(localCard, '修复队列')).toBe('还没有扫描记录');
    expect(localCard.text()).not.toContain('尚未接入');
    expect(localCard.find('[data-repair-queue]').exists()).toBe(true);
    expect(localCard.find('.repair-queue__list').exists()).toBe(false);
  });

  it('索引条数取库里的真实计数，不是某一轮扫描的统计', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 4_210;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'completed',
        stats: { seen: 9, written: 9, skippedByExt: 0, dirs: 1, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('4,210 条');
    expect(localCard.text()).not.toContain('入库 9');
    expect(localCard.find('.local-card__value--ok').exists()).toBe(true);
  });

  it('扫描在跑：索引行实时说「扫描中」，并给出入口而不是假进度', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 120;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'running',
        stats: { seen: 200, written: 120, skippedByExt: 80, dirs: 3, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('扫描中 · 已入库 120');
    expect(localCard.text()).not.toContain('%');
  });

  it('有轮次失败或中断：索引数字照给，但底色与提示说出来处', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.counts['lr:local-fs:Movies'] = 800;
    h.runsRef.value = {
      'lr:local-fs:Movies': {
        id: 'r1',
        rootId: 'lr:local-fs:Movies',
        state: 'interrupted',
        stats: { seen: 800, written: 800, skippedByExt: 0, dirs: 9, failedDirs: 0, skippedByDepth: 0 },
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('800 条');
    expect(localCard.find('.local-card__value--warn').exists()).toBe(true);
    expect(localCard.text()).toContain('1 轮扫描失败或已中断');
  });

  it('「本地扫描」按钮跳到控制页', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');
    const button = localCard.findAll('button').find((b) => b.text() === '本地扫描');

    expect(button).toBeTruthy();
    await button!.trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings/local-scan');
  });
});

describe('HomeView 本地片库工作台 · 整根核对与最近入库（HM-01 批次 A/C/D）', () => {
  const MOVIE_ROOT = 'lr:local-fs:Movies';

  it('内容构成行念整根核对的四类数字与异常分档', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      total: 5,
      kindCounts: { video: 2, subtitle: 1, nfo: 1, image: 1 },
      missing: 2,
      permissionRequired: 1,
    });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('视频 2 · 字幕 1 · 其他 2 · 缺失 2 · 待授权 1');
    expect(localCard.find('.local-card__value--warn').exists()).toBe(true);
  });

  it('没有异常时构成行是安全色，且「其他」为 0 就不占位', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      total: 3,
      kindCounts: { video: 2, subtitle: 1, nfo: 0, image: 0 },
    });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('视频 2 · 字幕 1 · 缺失 0 · 待授权 0');
    expect(localCard.text()).not.toContain('其他');
    expect(localCard.find('.local-card__value--ok').exists()).toBe(true);
  });

  it('核对失败：构成行写「暂不可用」，不拿 0 冒充「片库是空的」', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, { status: 'failed' });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('暂不可用');
    expect(localCard.text()).not.toContain('视频 0');
  });

  it('一轮都还没落定：构成行说「扫描中 · 完成后核对」，不报半轮数字', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'running', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, { status: 'running' });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('扫描中 · 完成后核对');
    // 在跑的时候索引行仍是「扫描中 · 已入库 N」，两处不该互相打脸
    expect(localCard.text()).not.toContain('视频 0');
  });

  it('最近入库只摆前 6 条，但总数照实说', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      total: 4_210,
      kindCounts: { video: 1_208, subtitle: 900, nfo: 0, image: 0 },
      recent: Array.from({ length: 8 }, (_, i) => makeRecent(MOVIE_ROOT, `第${i + 1}集.mp4`)),
    });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('共 1,208 条 · 显示前 6 条');
    expect(localCard.findAll('.local-card__recent-item')).toHaveLength(6);
    expect(localCard.text()).toContain('第1集.mp4');
    expect(localCard.text()).not.toContain('第7集.mp4');
  });

  it('最近入库是只读列表：索引路径不是可播通道，就不给可点的入口', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      kindCounts: { video: 1, subtitle: 1, nfo: 0, image: 0 },
      recent: [makeRecent(MOVIE_ROOT, '大片.mp4', { hasSubtitle: true })],
    });
    const wrapper = await mountHome();
    const recent = wrapper.get('.local-card__recent');

    expect(recent.findAll('button')).toHaveLength(0);
    expect(recent.findAll('a')).toHaveLength(0);
    expect(recent.find('.local-card__recent-item').element.tagName).toBe('LI');
    expect(recent.text()).toContain('含字幕');
    // 体积与目录都念得出来，null 不折算成 0
    expect(recent.text()).toContain('子目录 · 1.4 GB');
  });

  it('体积 / 时间取不到就写「未知」，字幕判定未知时整条不给标记', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      kindCounts: { video: 2, subtitle: 5, nfo: 0, image: 0 },
      recent: [
        makeRecent(MOVIE_ROOT, 'unknown.mkv', { size: null, mtimeMs: null, hasSubtitle: null }),
        makeRecent(MOVIE_ROOT, 'plain.mp4', { hasSubtitle: false }),
      ],
    });
    const wrapper = await mountHome();
    const recent = wrapper.get('.local-card__recent');

    expect(recent.text()).toContain('体积未知 · 时间未知');
    expect(recent.findAll('.local-card__recent-badge')).toHaveLength(0);
  });

  it('字幕触顶（判定未知）时提示说「未判定」，不含糊成「没发现字幕」', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      kindCounts: { video: 1, subtitle: 5_000, nfo: 0, image: 0 },
      recent: [makeRecent(MOVIE_ROOT, 'unknown.mkv', { hasSubtitle: null })],
    });
    const wrapper = await mountHome();
    const recent = wrapper.get('.local-card__recent');

    expect(recent.text()).toContain('字幕条目超过本轮核对上限');
    expect(recent.text()).not.toContain('没有发现字幕侧车文件');
  });

  it('字幕确实一条没配时，提示才说「没有发现字幕侧车文件」', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      kindCounts: { video: 1, subtitle: 0, nfo: 0, image: 0 },
      recent: [makeRecent(MOVIE_ROOT, 'plain.mp4', { hasSubtitle: false })],
    });
    const wrapper = await mountHome();
    const recent = wrapper.get('.local-card__recent');

    expect(recent.text()).toContain('没有发现字幕侧车文件');
    expect(recent.text()).not.toContain('超过本轮核对上限');
  });

  it('没有视频条目时不摆空列表，只留状态行', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      total: 4,
      kindCounts: { video: 0, subtitle: 2, nfo: 1, image: 1 },
    });
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.find('.local-card__recent').exists()).toBe(false);
    expect(localCard.text()).toContain('视频 0 · 字幕 2 · 其他 2');
  });

  it('最近一轮行念台账：状态词 + 相对时间，失败时带机器码', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: {
        id: 'r1',
        rootId: MOVIE_ROOT,
        state: 'failed',
        updatedAt: Date.now(),
        finishedAt: Date.now(),
        errorCode: 'E_ABORTED',
        errorMessage: '条目数已达上限',
      },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).toContain('最近一轮');
    expect(localCard.text()).toContain('失败 · 刚刚 · E_ABORTED');
    expect(localCard.text()).not.toContain('条目数已达上限');
    expect(localCard.find('.local-card__value--bad').exists()).toBe(true);
  });

  it('本地目录早已可用：说明文字不能再写"IM-03 起接入"', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(localCard.text()).not.toContain('IM-03 起');
    expect(localCard.text()).toContain('文件索引已建立');
    // 修复队列不再是占位：没有报告读数时它得说「还没有扫描记录」，而不是「尚未接入」
    expect(rowValue(localCard, '修复队列')).toBe('还没有扫描记录');
    expect(localCard.text()).not.toContain('尚未接入');
  });

  it('轮次落定与授权变化都会重取整根核对，不靠定时器', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    const wrapper = await mountHome();
    const before = h.overviewCalls;
    expect(before).toBeGreaterThan(0);

    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, {
      total: 1,
      kindCounts: { video: 1, subtitle: 0, nfo: 0, image: 0 },
      recent: [makeRecent(MOVIE_ROOT, '新扫进来的.mp4')],
    });
    appEvents.emit('localScan:changed', { rootId: MOVIE_ROOT, runId: 'r1', state: 'completed' });
    await flushPromises();

    expect(h.overviewCalls).toBeGreaterThan(before);
    expect(wrapper.get('[data-home-section="local"]').text()).toContain('新扫进来的.mp4');
    wrapper.unmount();
  });

  it('授权结构变化先丢概览缓存再重取', async () => {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies' })];
    const wrapper = await mountHome();
    expect(h.overviewCalls).toBe(1);
    const callsBefore = h.overviewCalls;

    appEvents.emit('localRoots:changed', { rootId: null, state: 'granted', reason: null });
    await flushPromises();

    expect(h.invalidations).toBeGreaterThan(0);
    expect(h.overviewCalls).toBeGreaterThan(callsBefore);
    wrapper.unmount();
  });
});

// ===== IM-04 批次 A：修复队列行 + 队列卡 =====

describe('HomeView 修复队列（IM-04 批次 A）', () => {
  const MOVIE_ROOT = 'lr:local-fs:Movies';
  const KINDS = LOCAL_REPORT_ISSUE_ORDER;

  function makeQueueReport(
    rootId: string,
    overrides: Partial<Record<(typeof KINDS)[number], { count: number | null; items?: Array<{ path: string }>; truncated?: boolean }>> = {},
    status: 'ready' | 'running' | 'no_run' | 'failed' = 'ready',
  ) {
    const categories = {} as Record<string, unknown>;
    const pendingKinds: string[] = [];
    for (const kind of KINDS) {
      const over = overrides[kind];
      const count = over ? over.count : kind === 'subtitle_codec' ? null : 0;
      categories[kind] = {
        kind,
        evidence: over ? (count === null ? 'count_only' : 'items') : kind === 'subtitle_codec' ? 'unavailable' : 'items',
        count,
        items: (over?.items ?? []).map((i) => ({
          kind,
          level: 'dir',
          path: i.path,
          name: i.path,
          count: 1,
          total: 1,
          at: 100,
          note: null,
        })),
        truncated: over?.truncated ?? false,
        note: null,
        // 批次 C：ignored 是 LocalReportCategory 的必填字段，桩里恒 0（本组用例不覆盖忽略面）
        ignored: 0,
      };
      if (typeof count === 'number' && count > 0) pendingKinds.push(kind);
    }
    return {
      rootId,
      status,
      runId: status === 'ready' ? 'r1' : null,
      runState: status === 'ready' ? 'completed' : null,
      finishedAt: status === 'ready' ? Date.now() : null,
      categories,
      pendingKinds,
      anyUnknown: true,
      failedDirs: 0,
      durationMs: 3,
    };
  }

  function mountWithRoot(report: unknown) {
    h.rootsRef.value = [makeRoot({ uri: 'local-fs:Movies', displayName: 'Movies' })];
    h.runsRef.value = {
      [MOVIE_ROOT]: { id: 'r1', rootId: MOVIE_ROOT, state: 'completed', updatedAt: Date.now() },
    };
    h.overviews[MOVIE_ROOT] = makeOverview(MOVIE_ROOT, { missing: 2, permissionRequired: 1 });
    h.reports[MOVIE_ROOT] = report;
  }

  it('有待处理时：行内说类数，卡内逐类念数字与出处，且与概览同源', async () => {
    mountWithRoot(
      makeQueueReport(MOVIE_ROOT, {
        missing: { count: 2, items: [{ path: '庆余年/S1E01' }, { path: '漫长的季节' }] },
        permission: { count: 1 },
      }),
    );
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    // 七类里两类有读数、字幕编码未探测 ⇒ 「2 类待处理 · 1 类未知」
    expect(rowValue(localCard, '修复队列')).toBe('2 类待处理 · 1 类未知');
    expect(localCard.find('.local-card__value--warn').exists()).toBe(true);
    expect(localCard.findAll('.repair-queue__label').map((n) => n.text())).toEqual([
      '权限受限',
      '文件不存在',
      '字幕编码异常',
    ]);
    expect(localCard.findAll('.repair-queue__count').map((n) => n.text())).toEqual([
      '1 条',
      '2 条',
      '未知',
    ]);
    expect(localCard.find('.repair-queue__open').text()).toBe('查看扫描详情');
  });

  it('入口按钮跳报告页（IM-04 批次 D 落地）', async () => {
    mountWithRoot(makeQueueReport(MOVIE_ROOT, { missing: { count: 2 } }));
    const wrapper = await mountHome();

    await wrapper.get('.repair-queue__open').trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings/local-scan/report');
  });

  it('扫描在跑时队列行说「本轮不读数」，不拿半轮的数当结论', async () => {
    mountWithRoot(makeQueueReport(MOVIE_ROOT, {}, 'running'));
    const wrapper = await mountHome();

    expect(rowValue(wrapper.get('[data-home-section="local"]'), '修复队列')).toBe(
      '扫描进行中，本轮不读数',
    );
  });

  it('核对失败时给「读数暂不可用」，而不是「没有待处理」', async () => {
    mountWithRoot(makeQueueReport(MOVIE_ROOT, {}, 'failed'));
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(rowValue(localCard, '修复队列')).toBe('核对失败，读数暂不可用');
    expect(localCard.text()).not.toContain('没有待处理');
  });

  it('全 0 但仍有未探测的类：行内是「已核对的部分没有待处理」，卡不收起', async () => {
    mountWithRoot(makeQueueReport(MOVIE_ROOT));
    const wrapper = await mountHome();
    const localCard = wrapper.get('[data-home-section="local"]');

    expect(rowValue(localCard, '修复队列')).toBe('已核对的部分没有待处理');
    expect(localCard.find('[data-repair-queue]').exists()).toBe(true);
  });

  it('作品投影重建完成会让报告缓存失效并重取，行内数字跟着换', async () => {
    mountWithRoot(makeQueueReport(MOVIE_ROOT, { unparsed: { count: 5 } }));
    const wrapper = await mountHome();
    expect(rowValue(wrapper.get('[data-home-section="local"]'), '修复队列')).toBe(
      '1 类待处理 · 1 类未知',
    );
    const before = h.reportInvalidations;
    const callsBefore = h.reportCalls;

    appEvents.emit('localWorks:changed', { rootId: MOVIE_ROOT, builtAt: Date.now(), works: 12 });
    await flushPromises();

    expect(h.reportInvalidations).toBeGreaterThan(before);
    expect(h.reportCalls).toBeGreaterThan(callsBefore);
    wrapper.unmount();
  });
});
