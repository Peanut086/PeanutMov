/**
 * 搜索结果行徽读「组里证据最好那条」（真机验收 2026-12-24 报出的缺口 2）
 *
 * 组内排序把可播性压在画质之前（`sortGroupItems`），所以首位条目常常是「能播但没测过」的那一条，
 * 而组里另一个源可能早就攒到 1080P 实测。行徽原先只读 `group.items[0]`，
 * 于是这一格永远空着——用户最关心的信号被排序规则吃掉了。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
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
import type { MediaItem, Source } from '@/types';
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

function makeItem(sourceId: string, title: string): MediaItem {
  const now = Date.now();
  return {
    id: `${sourceId}:${title}`,
    sourceId,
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

async function searchAndMount(items: MediaItem[]): Promise<VueWrapper> {
  await sourceRepo.save(makeSource('demo'));
  await sourceRepo.save(makeSource('demo2'));
  await useSourceStore().load();
  vi.spyOn(libraryService, 'search').mockResolvedValue({
    items,
    sourceIds: ['demo', 'demo2'],
    failed: [],
    candidates: 2,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
  });
  await useLibraryStore().search('流浪地球');
  await flush();
  const wrapper = mount(SearchView, {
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
  await flush();
  return wrapper;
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

describe('聚合视图行徽的取值面', () => {
  it('首位没证据但组里有实测：行徽画那一条而不是留空', async () => {
    // 可播性压在画质之前，所以「能播但没测过」的 demo 条目排在前，实测的 demo2 在后
    vi.spyOn(playabilityService, 'statusOf').mockImplementation((mediaId: string) =>
      mediaId.startsWith('demo:') ? 'playable' : 'empty',
    );
    lineQualityService.recordMeasured('demo2', '流浪地球', '线路1', 1080);

    const wrapper = await searchAndMount([makeItem('demo', '流浪地球'), makeItem('demo2', '流浪地球')]);
    const group = useLibraryStore().searchGroups[0]!;
    expect(group.items[0]!.sourceId).toBe('demo');
    expect(lineQualityService.chipOf(group.items[0]!)).toBeNull();

    const chip = wrapper.find('.result-row .quality-chip');
    expect(chip.text()).toBe('1080P');
    expect(chip.classes()).toContain('quality-chip--measured');
    wrapper.unmount();
  });

  it('整组都没证据时不画占位，行徽那格干脆不出现', async () => {
    const wrapper = await searchAndMount([makeItem('demo', '流浪地球'), makeItem('demo2', '流浪地球')]);
    expect(wrapper.findAll('.result-row .quality-chip')).toHaveLength(0);
    wrapper.unmount();
  });
});
