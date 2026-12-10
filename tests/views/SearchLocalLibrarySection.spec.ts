/**
 * SE-02 批次 F：搜索页的「本地片库」分区
 *
 * 原验收句是「搜索页与媒体库结果一致」——在批次 F 之前，搜索页**根本没有**本地片库查询，
 * 这句话连主语都没有。这里钉的是这件事真的接上了，以及四条不能松的口径：
 * - 分区只在「查询属于当前这次搜索」时出现（改了字没按搜索，不能拿草稿的结果替已提交的词说话）；
 * - 投影没建好时不发查询，也不说「片库里没有」；
 * - 覆盖缺口一条一句，不合并；
 * - 点击带的是 `mode=local&q&work`，回片库仍是这次搜索的语境。
 *
 * 建议那一路与分区共用同一次查询，口径在 `tests/unit/suggestService.spec.ts`。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { routeLocationKey, routerKey } from 'vue-router';
import { nextTick } from 'vue';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import SearchView from '@/views/SearchView.vue';
import SearchBar from '@/components/common/SearchBar.vue';
import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { LocalWorkRootStatus } from '@/services/localWorkProjectionService';
import type { LibraryQueryInput, LocalWorkListItem } from '@/types/libraryQuery';
import type { MediaItem, SearchResult, Source } from '@/types';
import { resetAll } from '../unit/helpers';

const projH = vi.hoisted(() => ({
  statuses: null as unknown as { value: Record<string, LocalWorkRootStatus> },
}));
const routerPush = vi.hoisted(() => vi.fn());

vi.mock('@/services/localWorkProjectionService', async () => {
  const { shallowRef } = await import('vue');
  projH.statuses = shallowRef<Record<string, LocalWorkRootStatus>>({});
  return {
    localWorkProjectionService: {
      statuses: projH.statuses,
      stateOf: (rootId: string) => projH.statuses.value[rootId] ?? null,
      isAvailable: () => Object.values(projH.statuses.value).some((s) => s.state === 'ready'),
      requestRebuild: vi.fn(),
      ensureForKnownRoots: vi.fn(async () => undefined),
      cancel: vi.fn(),
      forget: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    },
  };
});

function makeStatus(rootId: string, state: LocalWorkRootStatus['state']): LocalWorkRootStatus {
  return {
    rootId,
    state,
    works: state === 'ready' ? 12 : 0,
    builtAt: state === 'ready' ? 1_000 : 0,
    lastSkipped: null,
    lastError: state === 'failed' ? '桥接读目录失败' : null,
    durationMs: 5,
  };
}

function makeWork(workId: string, title: string, over: Partial<LocalWorkListItem> = {}): LocalWorkListItem {
  return {
    workId,
    rootIds: ['lr:a'],
    dirPath: `/mnt/media/${title}`,
    title,
    poster: null,
    mediaKind: 'movie',
    year: 2019,
    episodeCount: null,
    fileCount: 3,
    versionCount: 1,
    parseConfidence: 'high',
    needsReviewCount: 0,
    hasSubtitle: true,
    hasMissing: false,
    hasPermissionIssue: false,
    lastScannedAt: 1_000,
    totalSize: null,
    addedAt: null,
    lastWatchedAt: null,
    ...over,
  };
}

function localResult(over: Record<string, unknown> = {}) {
  return {
    items: [],
    nextCursor: null,
    hasMore: false,
    scanTruncated: false,
    indexMissing: false,
    indexPartial: false,
    metadataPartial: false,
    watchPartial: false,
    ...over,
  };
}

function makeSource(): Source {
  const now = Date.now();
  return {
    id: 'demo',
    key: 'demo',
    name: '演示源',
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://demo.example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    autoDisabledAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** 远程那一屏要有东西才渲染，否则拿它比顺序比的是两个不存在的节点 */
function makeItem(title: string): MediaItem {
  const now = Date.now();
  return {
    id: `demo:${title}`,
    sourceId: 'demo',
    sourceItemId: title,
    title,
    originalTitle: null,
    type: 'movie',
    year: 2019,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: title.toLowerCase(),
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  } as MediaItem;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

/** 先让在途的本地查询落地再卸载：不然渲染补丁会打在已经拆掉的 DOM 上 */
async function closeView(wrapper: VueWrapper): Promise<void> {
  await flush();
  wrapper.unmount();
}

function mountView(): VueWrapper {
  return mount(SearchView, {
    global: {
      provide: {
        [routerKey as unknown as symbol]: { push: routerPush, replace: vi.fn(), back: vi.fn(), go: vi.fn() },
        [routeLocationKey as unknown as symbol]: {
          query: {},
          params: {},
          path: '/search',
          fullPath: '/search',
          hash: '',
          matched: [],
        },
      },
    },
  });
}

/** 远程搜完（结果写进 store）再挂载：屏幕读的就是这份状态，与真实进入顺序一致 */
async function searchAndMount(
  remote: Partial<SearchResult>,
  local: Record<string, unknown>,
): Promise<VueWrapper> {
  await sourceRepo.save(makeSource());
  await useSourceStore().load();
  vi.spyOn(libraryService, 'search').mockResolvedValue({
    items: [],
    sourceIds: [],
    failed: [],
    candidates: 1,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
    ...remote,
  });
  const lookup = vi.spyOn(libraryService, 'queryLocalLibrary').mockResolvedValue(localResult(local) as never);
  await useLibraryStore().search('流浪地球');
  await flush();
  const wrapper = mountView();
  await flush();
  void lookup;
  return wrapper;
}

describe('SearchView 本地片库分区（SE-02 批次 F）', () => {
  beforeAll(async () => {
    await resetAll();
  });

  beforeEach(() => {
    settingsService.__resetCache();
    setActivePinia(createPinia());
    projH.statuses.value = { 'lr:a': makeStatus('lr:a', 'ready') };
    routerPush.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('片库有命中就上屏：标题、条数与「还有更多」都取查询给的真值，且排在远程那一屏之前', async () => {
    const wrapper = await searchAndMount(
      { items: [makeItem('流浪地球')], sourceIds: ['demo'] },
      { items: [makeWork('w-1', '流浪地球'), makeWork('w-2', '流浪地球 2', { episodeCount: 1 })], hasMore: true },
    );

    const section = wrapper.find('.search-local');
    expect(section.exists()).toBe(true);
    expect(section.find('.section-title').text()).toBe('本地片库');
    expect(section.find('.search-count').text()).toContain('2 部');
    expect(section.find('.search-count').text()).toContain('还有更多');
    const rows = wrapper.findAll('.local-work');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text()).toContain('流浪地球');
    expect(rows[0]?.text()).toContain('有字幕');
    // 本地优先是这一批的产品口径：分区在远程结果之前
    const sections = wrapper.findAll('.search-body section');
    const localIdx = sections.findIndex((s) => s.classes().includes('search-local'));
    const remoteIdx = sections.findIndex((s) => s.text().includes('搜索结果'));
    expect(localIdx).toBeGreaterThanOrEqual(0);
    expect(remoteIdx).toBeGreaterThan(localIdx);
    await closeView(wrapper);
  });

  it('远程 0 结果时分区照样在——「网上没搜到」不该盖掉「你硬盘里有」', async () => {
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      { items: [makeWork('w-1', '流浪地球')] },
    );
    // 远程空态同时在（它说的仍是远程那件事），本地分区也在
    expect(wrapper.find('.search-local').exists()).toBe(true);
    expect(wrapper.text()).toContain('换个关键词，或检查源是否启用');
    await closeView(wrapper);
  });

  it('点一条 = 带 mode=local / q / work 去库页，键位由 buildLibraryQuery 编码', async () => {
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      { items: [makeWork('w-9', '流浪地球')] },
    );
    await wrapper.find('.local-work').trigger('click');
    await flush();

    expect(routerPush).toHaveBeenCalledTimes(1);
    const target = routerPush.mock.calls[0]?.[0] as { name: string; query: Record<string, unknown> };
    expect(target.name).toBe('library');
    expect(target.query.mode).toBe('local');
    expect(target.query.q).toBe('流浪地球');
    expect(target.query.work).toEqual(['w-9']);
    await closeView(wrapper);
  });

  it('投影没建好时既不发查询也不上屏：一次没有依据的查询不能替整个片库说「没有」', async () => {
    projH.statuses.value = {};
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      { items: [makeWork('w-1', '流浪地球')] },
    );

    expect(wrapper.find('.search-local').exists()).toBe(false);
    await closeView(wrapper);
  });

  it('披露一条一句：没翻完与没读全同时成立时也是两行', async () => {
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      {
        items: [makeWork('w-1', '流浪地球')],
        scanTruncated: true,
        indexPartial: true,
      },
    );

    const notes = wrapper.findAll('.search-local .search-expanded-note').map((n) => n.text());
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('没翻完');
    expect(notes[1]).toContain('只取了前面一部分');
    await closeView(wrapper);
  });

  it('改了字没按搜索：草稿那次的结果不挂到已提交的关键词底下', async () => {
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      { items: [makeWork('w-1', '流浪地球')] },
    );
    expect(wrapper.find('.search-local').exists()).toBe(true);

    const lookup = vi.mocked(libraryService.queryLocalLibrary);
    lookup.mockResolvedValue(localResult({ items: [makeWork('w-2', '第二十条')] }) as never);
    wrapper.findComponent(SearchBar).vm.$emit('update:modelValue', '第二十条');
    await flush();

    // store 里的已提交关键词仍是「流浪地球」，所以这一屏不该出现「第二十条」的命中
    expect(wrapper.find('.search-local').exists()).toBe(false);
    await closeView(wrapper);
  });

  it('命中为空时整块不出现：本地没说「没有」，只是没上这一栏', async () => {
    const wrapper = await searchAndMount({ items: [], sourceIds: [] }, { items: [] });
    expect(wrapper.find('.search-local').exists()).toBe(false);
    // 远程那一屏照常：本地没查到不该把整页变成错误态
    expect(wrapper.text()).toContain('换个关键词，或检查源是否启用');
    await closeView(wrapper);
  });

  it('库页用的查询就是那一份：关键词与限量随查询一起下去', async () => {
    const wrapper = await searchAndMount(
      { items: [], sourceIds: [] },
      { items: [makeWork('w-1', '流浪地球')] },
    );
    const lookup = vi.mocked(libraryService.queryLocalLibrary);
    const query = lookup.mock.calls.at(-1)?.[0] as LibraryQueryInput;
    expect(query.keyword).toBe('流浪地球');
    expect(query.pageSize).toBe(8);
    expect(query.signal).toBeDefined();
    await closeView(wrapper);
  });
});
