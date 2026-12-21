/**
 * B2｜`useDownloadReveal` 的账目：三条既有口径不能被搬动弄丢，新增的封顶要能算清。
 *
 * 这份 composable 是从 `DownloadsView.vue` 里搬出来的，搬的时候最容易丢的是「为什么这么算」，
 * 所以用例直接钉行为而不是钉实现：
 * - 折叠意图与搜索期压低是两份账（R6），压低不能改写意图；
 * - 折叠预览取「最近完成的两集」，不是集号最大的两集，且渲染仍按集号升序；
 * - 「已完成」页签默认整段铺开，其它页签默认只露两集；
 * - 展开态封顶 + 「再显示」+ 深链定位先放行（定位优先于封顶）。
 */
import { describe, expect, it } from 'vitest';
import { nextTick, ref } from 'vue';

import { COMPLETED_RENDER_CHUNK, useDownloadReveal } from '@/composables/useDownloadReveal';
import type { DownloadRecordFilter, DownloadRecordGroup } from '@/services/downloadBatch';
import type { DownloadTask } from '@/types';

const BASE = 1_700_000_000_000;

function task(episodeNumber: number, overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: `t${episodeNumber}`,
    episodeNumber,
    status: 'completed',
    createdAt: BASE,
    updatedAt: BASE,
    completedAt: BASE + episodeNumber * 1000,
    ...overrides,
  } as DownloadTask;
}

function tasks(n: number): DownloadTask[] {
  return Array.from({ length: n }, (_, i) => task(i + 1));
}

function group(completedTasks: DownloadTask[], overrides: Partial<DownloadRecordGroup> = {}): DownloadRecordGroup {
  return {
    key: 'g1',
    mediaId: 'm1',
    title: '测试作品',
    activeCount: 0,
    attentionCount: 0,
    completedTasks,
    ...overrides,
  } as DownloadRecordGroup;
}

function harness(initialFilter: DownloadRecordFilter = 'all', initialQuery = '') {
  const filter = ref<DownloadRecordFilter>(initialFilter);
  const searchQuery = ref(initialQuery);
  const reveal = useDownloadReveal({
    hasQuery: () => searchQuery.value.trim().length > 0,
    filter,
    searchQuery,
  });
  return { filter, searchQuery, reveal };
}

describe('展开意图的各档默认（照搬视图原口径）', () => {
  it('「全部」页签下没有进行中的组默认收起，有进行中的默认展开', () => {
    const { reveal } = harness();
    expect(reveal.isMediaExpanded(group([], { activeCount: 0, attentionCount: 0 }))).toBe(false);
    expect(reveal.isMediaExpanded(group([], { activeCount: 1 }))).toBe(true);
    expect(reveal.isMediaExpanded(group([], { attentionCount: 1 }))).toBe(true);
  });

  it('非「全部」页签默认整组展开，但已完成只在 completed 页签默认铺开', () => {
    const active = harness('active');
    expect(active.reveal.isMediaExpanded(group([]))).toBe(true);
    expect(active.reveal.isCompletedExpanded(group(tasks(5)))).toBe(false);
    const done = harness('completed');
    expect(done.reveal.isCompletedExpanded(group(tasks(5)))).toBe(true);
    expect(done.reveal.completedRemaining(group(tasks(5)))).toBe(0);
  });

  it('正控制：用户表过态之后不再走默认档', () => {
    const { reveal } = harness('completed');
    const g = group(tasks(5));
    reveal.setCompletedExpanded(g, false);
    expect(reveal.isCompletedExpanded(g)).toBe(false);
    expect(reveal.completedRemaining(g)).toBe(3);
  });
});

describe('R6｜搜索期压低与用户意图是两份账', () => {
  it('搜索期折叠只压低，清空搜索后回到用户原来放的位置', async () => {
    const { searchQuery, reveal } = harness('all');
    const g = group(tasks(5));
    reveal.setMediaExpanded(g, true);
    searchQuery.value = '测试';
    await nextTick();
    expect(reveal.isMediaExpanded(g)).toBe(true);
    reveal.toggleMedia(g);
    expect(reveal.isMediaExpanded(g)).toBe(false);
    searchQuery.value = '';
    await nextTick();
    expect(reveal.isMediaExpanded(g)).toBe(true);
  });

  it('两组同键互不干扰（簇前缀），clearSearchSuppress 一次清掉两处', () => {
    const { reveal } = harness('all', '测试');
    const g = group(tasks(5));
    reveal.toggleSearchSuppress('grp', g.key);
    expect(reveal.isSearchSuppressed('grp', g.key)).toBe(true);
    expect(reveal.isSearchSuppressed('cmp', g.key)).toBe(false);
    reveal.toggleSearchSuppress('cmp', g.key);
    reveal.clearSearchSuppress(g.key);
    expect(reveal.isSearchSuppressed('grp', g.key)).toBe(false);
    expect(reveal.isSearchSuppressed('cmp', g.key)).toBe(false);
  });

  it('搜索词一变，压低与封顶放行一起重来（每组回到自动展开）', async () => {
    const { searchQuery, reveal } = harness('all');
    const g = group(tasks(200));
    reveal.setCompletedExpanded(g, true);
    reveal.revealMoreCompleted(g);
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK * 2);
    searchQuery.value = '测试';
    await nextTick();
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK);
    expect(reveal.completedHidden(g)).toBe(200 - COMPLETED_RENDER_CHUNK);
  });
});

describe('折叠预览取「最近完成的两集」', () => {
  it('按完成时间取两集，渲染仍按集号升序', () => {
    const { reveal } = harness('all');
    const g = group([
      task(1), task(2, { completedAt: BASE + 90_000 }), task(3),
      task(4, { completedAt: BASE + 80_000 }), task(5),
    ]);
    expect(reveal.completedVisible(g).map((t) => t.episodeNumber)).toEqual([2, 4]);
  });

  it('打乱传入顺序不影响预览取哪两集（读的是完成时间，不是数组下标）', () => {
    const { reveal } = harness('all');
    const ordered = tasks(5);
    const shuffled = group([ordered[4]!, ordered[2]!, ordered[0]!, ordered[3]!, ordered[1]!]);
    expect(reveal.completedVisible(group(ordered)).map((t) => t.episodeNumber))
      .toEqual(reveal.completedVisible(shuffled).map((t) => t.episodeNumber));
  });

  it('老记录没有 completedAt 时退回集号大者优先，仍可重现', () => {
    const { reveal } = harness('all');
    const legacy = [1, 2, 3].map((n) => task(n, { completedAt: undefined, updatedAt: BASE }));
    expect(reveal.completedVisible(group(legacy)).map((t) => t.episodeNumber)).toEqual([2, 3]);
  });

  it('正控制：同一轮里的重复取用命中备忘，换数组才重算（B3）', () => {
    const { reveal } = harness('all');
    const list = tasks(5);
    const g = group(list);
    const first = reveal.completedVisible(g);
    expect(reveal.completedVisible(g)).toBe(first);
    const nextRound = group([...list]);
    expect(reveal.completedVisible(nextRound)).not.toBe(first);
    expect(reveal.completedVisible(nextRound).map((t) => t.id)).toEqual(first.map((t) => t.id));
  });
});

describe('展开态的封顶渲染（B2 新增）', () => {
  it('200 集的组展开后只挂 60 行，其余靠「再显示」按需放行', () => {
    const { reveal } = harness('completed');
    const g = group(tasks(200));
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK);
    expect(reveal.completedHidden(g)).toBe(200 - COMPLETED_RENDER_CHUNK);
    reveal.revealMoreCompleted(g);
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK * 2);
    expect(reveal.completedHidden(g)).toBe(200 - COMPLETED_RENDER_CHUNK * 2);
  });

  it('不足一档时不出现「再显示」，折叠态也不算封顶', () => {
    const { reveal } = harness('completed');
    const short = group(tasks(COMPLETED_RENDER_CHUNK));
    expect(reveal.completedHidden(short)).toBe(0);
    const collapsed = group(tasks(200));
    reveal.setCompletedExpanded(collapsed, false);
    expect(reveal.completedHidden(collapsed)).toBe(0);
    expect(reveal.completedVisible(collapsed)).toHaveLength(2);
  });

  it('定位优先于封顶：深链到第 150 集时先把它放进窗口', () => {
    const { reveal } = harness('completed');
    const g = group(tasks(200));
    expect(reveal.completedVisible(g).some((t) => t.id === 't150')).toBe(false);
    reveal.revealTask(g, 't150');
    const visible = reveal.completedVisible(g);
    expect(visible.some((t) => t.id === 't150')).toBe(true);
    // 放行按整档走：index 149 落在第三档（60 + 120）里，不是刚好截到 150
    expect(visible).toHaveLength(COMPLETED_RENDER_CHUNK * 3);
    // 窗口内第一档就命中的目标不必额外放行，也不会把已放行的收回去
    reveal.revealTask(g, 't5');
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK * 3);
  });

  it('正控制：定位不存在的行不动账，收起态也不放行', () => {
    const { reveal } = harness('completed');
    const g = group(tasks(200));
    reveal.revealTask(g, 'nope');
    expect(reveal.completedVisible(g)).toHaveLength(COMPLETED_RENDER_CHUNK);
    reveal.setCompletedExpanded(g, false);
    reveal.revealTask(g, 't150');
    expect(reveal.completedVisible(g)).toHaveLength(2);
  });

  it('封顶只影响渲染量，不改写已完成条数账（completedRemaining / hidden 互斥）', () => {
    const { reveal } = harness('all');
    const g = group(tasks(200));
    expect(reveal.completedRemaining(g)).toBe(198);
    expect(reveal.completedHidden(g)).toBe(0);
    reveal.setCompletedExpanded(g, true);
    expect(reveal.completedRemaining(g)).toBe(0);
    expect(reveal.completedHidden(g)).toBe(200 - COMPLETED_RENDER_CHUNK);
  });

  it('toggleCompleted 在非搜索期翻转意图，在搜索期翻转压低', async () => {
    const { searchQuery, reveal } = harness('all');
    const g = group(tasks(200));
    reveal.toggleCompleted(g);
    expect(reveal.isCompletedExpanded(g)).toBe(true);
    searchQuery.value = '测试';
    await nextTick();
    reveal.toggleCompleted(g);
    expect(reveal.isCompletedExpanded(g)).toBe(false);
    expect(reveal.completedVisible(g)).toHaveLength(2);
  });

  it('正控制：组键各自记账，A 组的放行不影响 B 组', () => {
    const { reveal } = harness('completed');
    const a = group(tasks(200), { key: 'a' });
    const b = group(tasks(200), { key: 'b' });
    reveal.revealMoreCompleted(a);
    expect(reveal.completedVisible(a)).toHaveLength(COMPLETED_RENDER_CHUNK * 2);
    expect(reveal.completedVisible(b)).toHaveLength(COMPLETED_RENDER_CHUNK);
  });

  it('页签切换会改默认档，但表过态的组跟着意图走', () => {
    const { filter, reveal } = harness('all');
    const g = group(tasks(5));
    expect(reveal.isCompletedExpanded(g)).toBe(false);
    filter.value = 'completed';
    expect(reveal.isCompletedExpanded(g)).toBe(true);
    reveal.setCompletedExpanded(g, false);
    filter.value = 'all';
    expect(reveal.isCompletedExpanded(g)).toBe(false);
    reveal.setCompletedExpanded(g, true);
    filter.value = 'all';
    expect(reveal.isCompletedExpanded(g)).toBe(true);
  });
});
