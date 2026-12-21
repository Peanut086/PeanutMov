/**
 * B2｜下载页的展开意图与「封顶渲染」。
 *
 * 原来这套状态散在 `DownloadsView.vue` 里：三份 Map/Set、四个折叠判断、折叠预览的取最近两集。
 * 搬到这里的直接原因是那一屏已经顶在体量棘轮上（script 块 1,084 行，一行都加不下），而 B2 要加的
 * 「已完成整段展开后也别一次挂上千行」正好是这套状态的延伸，不是新发明。
 *
 * 三条既有口径原样保留，都是别人踩出来的：
 * - **折叠意图与搜索期压低是两份账**（R6）：用户的展开/收起选择存在 Map 里，搜索期的临时压低
 *   另存一个带簇前缀的 Set，只影响渲染不改写意图，且查询词一变就整份重置；
 * - **折叠预览取「最近完成的两集」**，不是集号最大的两集；选出来仍按集号升序渲染，收起态与
 *   展开态不分成两套顺序；
 * - **「已完成」页签默认整段铺开**，其它页签只露两集，避免长列表顶掉进行中的任务。
 *
 * 新增的一条：展开后按 `COMPLETED_RENDER_CHUNK` 封顶渲染。一个 200 集的剧在「已完成」页签里
 * 会一次挂 200 个 `DownloadItem`（每个都带自己的派生读数），而用户一次看得到的只有十几行；
 * 往下翻是显式动作，所以给「再显示 N 集」而不是自动加载——自动扩展会让滚动条在手指底下变长。
 * `?taskId=` 定位会先把目标那一集放进窗口（定位优先于封顶），否则深链会指着一行不存在的记录。
 */
import { ref, watch, type Ref } from 'vue';

import type { DownloadTask } from '@/types';
import {
  compareCompletedTasks,
  type DownloadRecordFilter,
  type DownloadRecordGroup,
} from '@/services/downloadBatch';

/** 展开态一次渲染多少条已完成记录（其余靠「再显示」按需放行） */
export const COMPLETED_RENDER_CHUNK = 60;
/** 折叠态预览的条数（设计稿的「最近两集」） */
const COLLAPSED_PREVIEW_COUNT = 2;

export interface DownloadReveal {
  isMediaExpanded: (group: DownloadRecordGroup) => boolean;
  setMediaExpanded: (group: DownloadRecordGroup, expanded: boolean) => void;
  toggleMedia: (group: DownloadRecordGroup) => void;
  isCompletedExpanded: (group: DownloadRecordGroup) => boolean;
  setCompletedExpanded: (group: DownloadRecordGroup, expanded: boolean) => void;
  toggleCompleted: (group: DownloadRecordGroup) => void;
  completedVisible: (group: DownloadRecordGroup) => DownloadTask[];
  /** 折叠态还没露出来的条数（「展开其余 N 集」） */
  completedRemaining: (group: DownloadRecordGroup) => number;
  /** 展开态被封顶挡住的条数（「再显示 N 集」） */
  completedHidden: (group: DownloadRecordGroup) => number;
  revealMoreCompleted: (group: DownloadRecordGroup) => void;
  /** 定位某一行前先把它放进窗口（`?taskId=` 与完成提示的「查看」共用） */
  revealTask: (group: DownloadRecordGroup, taskId: string) => void;
  /** 搜索期的临时压低：读、翻、以及定位前清掉某一组的两处压低 */
  isSearchSuppressed: (cluster: 'grp' | 'cmp', key: string) => boolean;
  toggleSearchSuppress: (cluster: 'grp' | 'cmp', key: string) => void;
  clearSearchSuppress: (key: string) => void;
}

export function useDownloadReveal(options: {
  hasQuery: () => boolean;
  /** 当前页签：默认展开规则要看它（'completed' 页签整段铺开） */
  filter: Ref<DownloadRecordFilter>;
  /** 搜索词：变化即重置搜索期的临时压低 */
  searchQuery: Ref<string>;
}): DownloadReveal {
  /** 键是组键，值是用户显式选定的展开态；没进映射 = 没表过态，才走各档默认 */
  const groupReveal = ref<Map<string, boolean>>(new Map());
  const completedReveal = ref<Map<string, boolean>>(new Map());
  /** 搜索期的临时压低，键带簇前缀避免两组同键互串；只影响渲染，不改写上面的意图 */
  const searchSuppressed = ref<Set<string>>(new Set());
  /** 组键 → 已经额外放行过多少条已完成记录 */
  const completedExtra = ref<Map<string, number>>(new Map());

  watch(options.searchQuery, () => {
    searchSuppressed.value.clear();
    completedExtra.value.clear();
  });

  function isSearchSuppressed(cluster: 'grp' | 'cmp', key: string): boolean {
    return searchSuppressed.value.has(`${cluster}:${key}`);
  }

  function toggleSearchSuppress(cluster: 'grp' | 'cmp', key: string): void {
    const mapKey = `${cluster}:${key}`;
    if (searchSuppressed.value.has(mapKey)) searchSuppressed.value.delete(mapKey);
    else searchSuppressed.value.add(mapKey);
  }

  function clearSearchSuppress(key: string): void {
    searchSuppressed.value.delete(`grp:${key}`);
    searchSuppressed.value.delete(`cmp:${key}`);
  }

  function isMediaExpanded(group: DownloadRecordGroup): boolean {
    // 搜索期只看临时压低，用户的组意图原样留着（R6：压低 ≠ 改写）
    if (options.hasQuery()) return !isSearchSuppressed('grp', group.key);
    const explicit = groupReveal.value.get(group.key);
    if (explicit !== undefined) return explicit;
    return options.filter.value !== 'all' || group.activeCount > 0 || group.attentionCount > 0;
  }

  function setMediaExpanded(group: DownloadRecordGroup, expanded: boolean): void {
    groupReveal.value.set(group.key, expanded);
  }

  function toggleMedia(group: DownloadRecordGroup): void {
    if (options.hasQuery()) {
      toggleSearchSuppress('grp', group.key);
      return;
    }
    setMediaExpanded(group, !isMediaExpanded(group));
  }

  function isCompletedExpanded(group: DownloadRecordGroup): boolean {
    if (options.hasQuery()) return !isSearchSuppressed('cmp', group.key);
    const explicit = completedReveal.value.get(group.key);
    if (explicit !== undefined) return explicit;
    // 默认只在「已完成」页签整段铺开：全部页签默认只露两集，避免长列表顶掉进行中
    return options.filter.value === 'completed';
  }

  function setCompletedExpanded(group: DownloadRecordGroup, expanded: boolean): void {
    completedReveal.value.set(group.key, expanded);
  }

  function toggleCompleted(group: DownloadRecordGroup): void {
    if (options.hasQuery()) {
      toggleSearchSuppress('cmp', group.key);
      return;
    }
    setCompletedExpanded(group, !isCompletedExpanded(group));
  }

  /**
   * 折叠时预览哪两集：设计稿要的是「最近完成的两集」，不是集号最大的两集（`slice(-2)`）。
   * 选出来仍按集号升序渲染，收起态与展开态的先后顺序不分成两套。
   *
   * B3：模板每次渲染都会调一遍这里，而收起态的取法只看这一份数组——`buildDownloadRecordGroups`
   * 每轮都换新数组，所以拿数组本身作键备忘，同一轮里的重复渲染不再 copy+sort。
   */
  const previewCache = new WeakMap<DownloadTask[], DownloadTask[]>();

  function completedPreview(group: DownloadRecordGroup): DownloadTask[] {
    if (isCompletedExpanded(group)) return group.completedTasks;
    const source = group.completedTasks;
    const cached = previewCache.get(source);
    if (cached) return cached;
    const recency = (task: DownloadTask): number => task.completedAt ?? task.updatedAt ?? task.createdAt;
    const latest = [...source].sort((a, b) => {
      const span = recency(b) - recency(a);
      // 同一时刻完成（老记录没有 completedAt）退回集号大者优先，保持可重现
      return span !== 0 ? span : (b.episodeNumber ?? 0) - (a.episodeNumber ?? 0);
    }).slice(0, COLLAPSED_PREVIEW_COUNT);
    const out = latest.sort(compareCompletedTasks);
    previewCache.set(source, out);
    return out;
  }

  function completedVisible(group: DownloadRecordGroup): DownloadTask[] {
    const preview = completedPreview(group);
    if (!isCompletedExpanded(group)) return preview;
    const cap = COMPLETED_RENDER_CHUNK + (completedExtra.value.get(group.key) ?? 0);
    return preview.length > cap ? preview.slice(0, cap) : preview;
  }

  function completedRemaining(group: DownloadRecordGroup): number {
    return isCompletedExpanded(group)
      ? 0
      : Math.max(0, group.completedTasks.length - COLLAPSED_PREVIEW_COUNT);
  }

  function completedHidden(group: DownloadRecordGroup): number {
    if (!isCompletedExpanded(group)) return 0;
    return Math.max(0, group.completedTasks.length - completedVisible(group).length);
  }

  function revealMoreCompleted(group: DownloadRecordGroup): void {
    const next = (completedExtra.value.get(group.key) ?? 0) + COMPLETED_RENDER_CHUNK;
    completedExtra.value.set(group.key, Math.min(next, group.completedTasks.length));
  }

  function revealTask(group: DownloadRecordGroup, taskId: string): void {
    const index = group.completedTasks.findIndex((task) => task.id === taskId);
    if (index < 0) return;
    const current = completedExtra.value.get(group.key) ?? 0;
    const needed = Math.ceil(Math.max(0, index + 1 - COMPLETED_RENDER_CHUNK) / COMPLETED_RENDER_CHUNK)
      * COMPLETED_RENDER_CHUNK;
    if (needed > current) completedExtra.value.set(group.key, Math.min(needed, group.completedTasks.length));
  }

  return {
    isMediaExpanded,
    setMediaExpanded,
    toggleMedia,
    isCompletedExpanded,
    setCompletedExpanded,
    toggleCompleted,
    completedVisible,
    completedRemaining,
    completedHidden,
    revealMoreCompleted,
    revealTask,
    isSearchSuppressed,
    toggleSearchSuppress,
    clearSearchSuppress,
  };
}
