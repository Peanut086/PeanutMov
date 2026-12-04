/**
 * 搜索组卡的 B9 接线（store 层）
 *
 * `libraryStore.searchGroups` 是「卡片文案」的唯一生成点，B9 的两件事都挂在这里，
 * 而**顺序**本身就是要锁的东西：
 * 1. 手动合并表作为 `groupSearchResults` 的第 6 个入参参与归组；
 * 2. 自定义元数据在归组**之后**投影。
 *
 * 反了会怎样：投影会改 `title`，而 `rootTitleOf` 是按字面标题算根的——若在归组前生效，
 * 用户改一次片名就等于换了一个根，同一部作品反而被拆成两组（「越改越散」）。
 * 所以这里的判据是「改完名之后组数仍然是 1」，不是「组名显示成新名字」。
 *
 * 两张表都是模块级缓存，`resetAll()` 清不掉，每个用例都显式 `refresh()`。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { useLibraryStore } from '@/stores/libraryStore';
import { mediaMergeService } from '@/services/mediaMerge';
import { mediaOverlayService } from '@/services/mediaOverlay';
import { SEARCH_AGGREGATE_MERGE_MS } from '@/shared/constants';
import type { MediaItem } from '@/types';

import { resetAll } from './helpers';

function makeItem(sourceId: string, title: string): MediaItem {
  return {
    id: `${sourceId}:${title}`,
    sourceId,
    sourceItemId: title,
    title,
    originalTitle: null,
    type: 'series',
    year: null,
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
    cachedAt: 0,
    updatedAt: 0,
  } as MediaItem;
}

/**
 * 结果是一条条到达的，分组吃的是节流后的快照（`searchResultsBatch`），而强制对齐的
 * `publishSearchResults()` 没有对外暴露。所以这里用真实等待跨过 100ms 窗口——
 * 不开假定时器：`refresh()` 走 IDB，链路里有真实计时器会被 `useFakeTimers` 挂死。
 */
async function publish(items: MediaItem[], keyword: string): Promise<void> {
  const library = useLibraryStore();
  library.searchKeyword = keyword;
  library.searchResultsAll = items;
  await new Promise((resolve) => setTimeout(resolve, SEARCH_AGGREGATE_MERGE_MS + 50));
}

beforeEach(async () => {
  await resetAll();
  setActivePinia(createPinia());
  await mediaMergeService.refresh();
  await mediaOverlayService.refresh();
});

describe('searchGroups · 手动合并表', () => {
  it('没有边时两种写法各自成组（合并前的基线）', async () => {
    await publish([makeItem('s1', '琅琊榜 2015'), makeItem('s2', '风起长林 2017')], '琅琊榜');
    const groups = useLibraryStore().searchGroups;
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.items.length).sort()).toEqual([1, 1]);
  });

  it('表里有一条边，就并成一组', async () => {
    await kvRepo.set('media.merge.风起长林', { into: '琅琊榜', at: 1 });
    await mediaMergeService.refresh();
    await publish([makeItem('s1', '琅琊榜 2015'), makeItem('s2', '风起长林 2017')], '琅琊榜');

    const groups = useLibraryStore().searchGroups;
    expect(groups).toHaveLength(1);
    expect(groups[0]!.items).toHaveLength(2);
  });
});

describe('searchGroups · 自定义元数据投影', () => {
  it('改名不会把同一部作品拆成两组（投影在归组之后）', async () => {
    await kvRepo.set('media.overlay.s1:琅琊榜 2015', { title: '我自己起的名字' });
    await mediaOverlayService.refresh();
    await publish([makeItem('s1', '琅琊榜 2015'), makeItem('s2', '琅琊榜 2015')], '琅琊榜');

    const groups = useLibraryStore().searchGroups;
    expect(groups).toHaveLength(1);
    // 只钉「两个写法都还在同一组、且投影过的那条带着新名字」，顺序不是判据
    expect(groups[0]!.items.map((i) => i.title).sort()).toEqual(['琅琊榜 2015', '我自己起的名字'].sort());
  });

  it('组名跟着带自定义片名的条目走，未改名的组保持字面口径', async () => {
    await kvRepo.set('media.overlay.s1:琅琊榜 2015', { title: '我自己起的名字' });
    await mediaOverlayService.refresh();
    await publish([makeItem('s1', '琅琊榜 2015'), makeItem('s3', '白鹿原 2019')], '琅琊榜');

    const groups = useLibraryStore().searchGroups;
    const renamed = groups.find((g) => g.items.some((i) => i.sourceId === 's1'));
    expect(renamed?.title).toBe('我自己起的名字');
    const untouched = groups.find((g) => g.items.every((i) => i.sourceId !== 's1'));
    expect(untouched?.title).toBe('白鹿原 2019');
  });

  it('只改分集名不动组名（组卡上看不出条目被自定义过）', async () => {
    await kvRepo.set('media.overlay.s1:琅琊榜 2015', { episodeNames: { '1': '起飞' } });
    await mediaOverlayService.refresh();
    await publish([makeItem('s1', '琅琊榜 2015'), makeItem('s2', '琅琊榜 2015')], '琅琊榜');

    const group = useLibraryStore().searchGroups[0]!;
    expect(group.items).toHaveLength(2);
    expect(group.title).toBe('琅琊榜 2015');
  });
});
