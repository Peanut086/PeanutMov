/**
 * 搜索页交互增量（SE-STOP / SE-SORT / SE-UX）
 *
 * 覆盖三件界面上必须看得见的动作：
 * - 一条结果都没上屏时也要能停止（原先只有「取消」，而取消等于退出页面）；
 * - 排序菜单切档后**渲染顺序**真的跟着变，且默认档等于原序；
 * - 冷进入且屏上没有结果时抢一次焦点（带结果返程不抢）。
 */
import { createPinia, setActivePinia } from 'pinia';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mount } from '@vue/test-utils';
import { routeLocationKey, routerKey } from 'vue-router';
import { nextTick } from 'vue';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import SearchView from '@/views/SearchView.vue';
import { libraryService } from '@/services/libraryService';
import { lineQualityService } from '@/services/lineQualityService';
import { playabilityService } from '@/services/playabilityService';
import { settingsService } from '@/services/settingsService';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import type { MediaItem, SearchResult, Source } from '@/types';
import { resetAll } from '../unit/helpers';

vi.mock('@/services/localWorkProjectionService', () => ({
  localWorkProjectionService: {
    statuses: { value: {} },
    stateOf: () => null,
    isAvailable: () => false,
    requestRebuild: vi.fn(),
    ensureForKnownRoots: vi.fn(async () => undefined),
    cancel: vi.fn(),
    forget: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  },
}));

function makeSource(id: string): Source {
  const now = Date.now();
  return {
    id,
    key: id,
    name: `源 ${id}`,
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: `https://${id}.example.com`,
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

function makeItem(title: string, overrides: Partial<MediaItem> = {}): MediaItem {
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
    ...overrides,
  } as MediaItem;
}

/** 两部都完整包含关键词（相关度同分），只有年份与评分不同——排序档的差异才裸得出来 */
const ROWS = [
  makeItem('测试片甲', { year: 2008, rating: 6.4 }),
  makeItem('测试片乙', { year: 2024, rating: 9.1 }),
];

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

function mountView(): ReturnType<typeof mount> {
  return mount(SearchView, {
    global: {
      provide: {
        [routerKey as unknown as symbol]: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), go: vi.fn() },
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

async function searchAndMount(items: MediaItem[]): Promise<ReturnType<typeof mount>> {
  await sourceRepo.save(makeSource('demo'));
  await useSourceStore().load();
  vi.spyOn(libraryService, 'search').mockResolvedValue({
    items,
    sourceIds: ['demo'],
    failed: [],
    candidates: 1,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
  } satisfies SearchResult);
  await useLibraryStore().search('测试片');
  await flush();
  const wrapper = mountView();
  await flush();
  return wrapper;
}

function renderedTitles(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll('.result-list .result-row__title').map((node) => node.text().trim());
}

beforeAll(async () => {
  await resetAll();
});

beforeEach(() => {
  settingsService.__resetCache();
  setActivePinia(createPinia());
  lineQualityService.__reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('停止搜索入口', () => {
  it('扇出中且还没有结果：骨架屏下方给出「停止搜索」，点了就收口', async () => {
    const store = useLibraryStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(libraryService, 'search').mockImplementation(async (params) => {
      params.onCandidates?.({ sourceIds: ['demo'] });
      await gate;
      return { items: [] } as unknown as SearchResult;
    });

    const pending = store.search('测试片');
    await vi.waitFor(() => expect(store.searchState).toBe('loading'), { timeout: 2000 });
    const wrapper = mountView();
    await flush();

    const stop = wrapper.find('.search-stop');
    expect(stop.exists()).toBe(true);
    expect(stop.text()).toContain('停止搜索');

    await stop.trigger('click');
    await flush();
    expect(store.searchState).toBe('empty');
    expect(wrapper.find('.search-stop').exists()).toBe(false);

    release();
    await pending;
    wrapper.unmount();
  });

  it('已有结果、仍在搜其它源：进度行尾部有停止，剩余源同时披露', async () => {
    const store = useLibraryStore();
    await sourceRepo.save(makeSource('demo'));
    await useSourceStore().load();
    store.searchKeyword = '测试片';
    store.searchResultsAll = [makeItem('测试片甲')];
    store.searchState = 'loading';
    store.searchCandidates = 3;
    store.searchSkippedIds = ['demo2', 'demo3'];

    const wrapper = mountView();
    await flush();

    const stop = wrapper.find('.search-progress__stop');
    expect(stop.exists()).toBe(true);
    expect(stop.text()).toBe('停止');
    await stop.trigger('click');
    expect(store.searchState).toBe('success');
    // 停止不改写已结算事实：剩下的两个源仍走「继续搜索剩余」
    expect(store.searchSkippedIds).toEqual(['demo2', 'demo3']);
    wrapper.unmount();
  });

  /**
   * SE-STOP 文案归因（12-26 真机验收指出）：用户自己按的停止，屏幕上却写「剩余 N 个因超时
   * 未搜索」——把自己的操作记成系统故障。标记要从 store 一路传到披露卡。
   */
  it('停止后披露卡按「已停止」归因，不再写超时', async () => {
    const store = useLibraryStore();
    await sourceRepo.save(makeSource('demo'));
    await useSourceStore().load();
    store.searchKeyword = '测试片';
    store.searchResultsAll = [makeItem('测试片甲')];
    store.searchState = 'loading';
    store.searchCandidates = 3;
    store.searchSkippedIds = ['demo2', 'demo3'];

    const wrapper = mountView();
    await flush();
    await wrapper.find('.search-progress__stop').trigger('click');
    await flush();

    const card = wrapper.find('.search-skipped-disclosure').text();
    expect(card).toContain('已停止搜索：搜了 1 / 3 个源');
    expect(card).not.toContain('因超时未搜索');
    wrapper.unmount();
  });

  it('视图接线（源码级守卫）：三处披露卡都接上停止归因，视图里不留第二份文案', () => {
    const view = readFileSync(join(process.cwd(), 'src/views/SearchView.vue'), 'utf8');
    expect(view.split(':skipped-count="library.searchSkippedIds.length"').length - 1).toBe(3);
    expect(view.split(':stopped="library.searchStopped"').length - 1).toBe(3);
    expect(view).not.toContain('因超时未搜索');
  });
});

describe('结果排序入口', () => {
  it('默认档保持相关度原序；切到年份后渲染顺序翻转', async () => {
    const wrapper = await searchAndMount(ROWS);
    expect(renderedTitles(wrapper)).toEqual(['测试片甲', '测试片乙']);

    await wrapper.find('.sort-picker__btn').trigger('click');
    const options = wrapper.findAll('.sort-picker__item');
    expect(options).toHaveLength(4);

    await options[1]!.trigger('click'); // 年份（新→旧）
    await flush();
    expect(renderedTitles(wrapper)).toEqual(['测试片乙', '测试片甲']);
    expect(wrapper.find('.sort-picker__btn').text()).toContain('年份');
    wrapper.unmount();
  });

  it('评分档按卡片上那个数排；切回相关度即回原序', async () => {
    const wrapper = await searchAndMount(ROWS);
    await wrapper.find('.sort-picker__btn').trigger('click');
    await wrapper.findAll('.sort-picker__item')[2]!.trigger('click'); // 评分（高→低）
    await flush();
    expect(renderedTitles(wrapper)).toEqual(['测试片乙', '测试片甲']);

    await wrapper.find('.sort-picker__btn').trigger('click');
    await wrapper.findAll('.sort-picker__item')[0]!.trigger('click'); // 相关度
    await flush();
    expect(renderedTitles(wrapper)).toEqual(['测试片甲', '测试片乙']);
    wrapper.unmount();
  });

  it('接了窗口化之后，量不到几何也要把整列渲染出来（空页比多渲染几十行糟得多）', async () => {
    // jsdom 里 clientHeight 恒为 0，`useMeasuredRows` 的 active 落不下来——这正是真机上
    // 「首帧还没量到」的那一档。此例只钉一件事：虚拟化不许把结果藏没，也不许垫出假高度。
    const many = Array.from({ length: 60 }, (_, i) =>
      makeItem(`测试片 ${String(i + 1).padStart(2, '0')}`),
    );
    const wrapper = await searchAndMount(many);
    expect(wrapper.findAll('.result-list .result-row__title')).toHaveLength(60);
    // 未生效时不许垫出假高度，否则列表底下会凭空多出一屏空白
    expect(wrapper.find('.result-list').attributes('style') ?? '').not.toMatch(/padding-top: [1-9]/);
    wrapper.unmount();
  });
});

describe('冷进入聚焦', () => {
  // 挂载时没有 attachTo document，jsdom 的 focus() 是空操作，activeElement 恒等于 body。
  // 因此断言「有没有把焦点交给输入框」只能看调用本身，否则反向用例永远假绿。
  it('屏上没有结果时进入搜索页抢一次焦点', async () => {
    const store = useLibraryStore();
    store.searchState = 'idle';
    store.searchResultsAll = [];
    const focus = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const wrapper = mountView();
    await flush();
    expect(focus).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('带着结果返程时不抢焦点（键盘不该盖住用户正要看的东西）', async () => {
    const store = useLibraryStore();
    await sourceRepo.save(makeSource('demo'));
    await useSourceStore().load();
    store.searchKeyword = '测试片';
    store.searchResultsAll = ROWS;
    store.searchState = 'success';
    // 派生链（searchResultsAll → batch → groups → results）走 post-flush watcher，
    // 不等一拍的话 onMounted 读到的是「屏上没有结果」，焦点断言就成了假阳性
    await flush();
    const focus = vi.spyOn(HTMLInputElement.prototype, 'focus');
    const wrapper = mountView();
    await flush();
    expect(focus).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

describe('空结果说明与返回文案（S1/U1）', () => {
  it('无关键词进入搜索页：顶部按钮写「返回」，不再写「取消」', async () => {
    const wrapper = mountView();
    await flush();
    expect(wrapper.find('.search-cancel').text()).toBe('返回');
    wrapper.unmount();
  });

  it('无关结果被过滤且用户已停止：空态把两件事合成一句，不把没搜的源说成未命中', async () => {
    await sourceRepo.save(makeSource('demo'));
    await useSourceStore().load();
    vi.spyOn(libraryService, 'search').mockResolvedValue({
      items: [],
      sourceIds: ['demo'],
      failed: [],
      candidates: 5,
      filteredOut: 0,
      skippedSourceIds: [],
      localTruncated: false,
    } satisfies SearchResult);
    // 冷进入时视图从 library.searchKeyword 取初值并触发一次搜索
    useLibraryStore().searchKeyword = '测试片';

    const wrapper = mountView();
    await flush();
    const store = useLibraryStore();
    await vi.waitFor(() => expect(store.searchState).toBe('empty'), { timeout: 2000 });
    store.searchFailed = [
      {
        sourceId: 's1',
        error: {
          code: 'E_KEYWORD_IGNORED',
          message: '返回内容与关键词无关',
          detail: null,
          retryable: false,
          httpStatus: null,
        },
      },
    ];
    store.searchSkippedIds = ['s2'];
    store.searchStopped = true;
    await flush();

    expect(wrapper.find('.empty-state__desc').text()).toBe(
      '已停止搜索：1 个源返回的内容与关键词无关（已过滤），还有 1 个源没搜',
    );
    wrapper.unmount();
  });
});

describe('仅看可播筛空空态（S2）', () => {
  it('已有结果被筛选全部过滤：给专属空态；清除筛选恢复结果且不重新搜索', async () => {
    vi.spyOn(playabilityService, 'statusOf').mockReturnValue('empty');
    await sourceRepo.save(makeSource('demo'));
    await useSourceStore().load();
    const searchSpy = vi.spyOn(libraryService, 'search').mockResolvedValue({
      items: [ROWS[0]!],
      sourceIds: ['demo'],
      failed: [],
      candidates: 1,
      filteredOut: 0,
      skippedSourceIds: [],
      localTruncated: false,
    } satisfies SearchResult);
    await useLibraryStore().search('测试片');
    await flush();
    const store = useLibraryStore();
    store.setSearchPlayableOnly(true);
    await flush();
    expect(store.searchResults).toHaveLength(0);
    expect(store.searchGroups).toHaveLength(1);

    const wrapper = mountView();
    await flush();
    expect(wrapper.text()).toContain('当前筛选下没有可播结果');
    expect(wrapper.text()).toContain('共搜到 1 部作品（1 条结果），但都被「仅看可播」过滤了');
    const action = wrapper.find('.empty-state__action');
    expect(action.text()).toBe('清除筛选');
    expect(wrapper.text()).not.toContain('换个关键词');

    await action.trigger('click');
    await flush();
    expect(store.searchPlayableOnly).toBe(false);
    expect(renderedTitles(wrapper)).toEqual(['测试片甲']);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});
