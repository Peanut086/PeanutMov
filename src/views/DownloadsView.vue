<script setup lang="ts">
/**
 * 下载页（页面蓝图 §7）
 *
 * 汇总卡 + 状态筛选（Segmented）+ 任务列表 + 全部暂停/继续。
 * 四态：loading 骨架 / empty 引导 / error 汇总区错误卡（列表仍可操作）/ offline 横幅。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import type { CleanupUndoEntry, DownloadTask } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import SafeArea from '@/components/layout/SafeArea.vue';
import OfflineBanner from '@/components/common/OfflineBanner.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import PullToRefresh from '@/components/common/PullToRefresh.vue';
import DownloadSummary from '@/components/download/DownloadSummary.vue';
import { formatBytes } from '@/components/common/format';
import { readHeadroom, type HeadroomView } from '@/services/storageHeadroom';
import DownloadItem from '@/components/download/DownloadItem.vue';
import PosterImage from '@/components/common/PosterImage.vue';
import IconSearch from '@/components/icons/IconSearch.vue';
import IconChevron from '@/components/icons/IconChevron.vue';
import SkeletonPoster from '@/components/media/SkeletonPoster.vue';
import { useDownloadStore } from '@/stores/downloadStore';
import { useOnlineStatus } from '@/composables/useOnlineStatus';
import { useToast } from '@/composables/useToast';
import { useHaptic } from '@/composables/useHaptic';
import { useCompletionCeremony } from '@/composables/useCompletionCeremony';
import { attachSparkCanvas } from '@/services/sparkField';
import { useUiStore } from '@/stores/uiStore';
import { toErrorShape } from '@/shared/errors';
import {
  buildDownloadRecordGroups,
  downloadBatchLabel,
  downloadRecordGroupKey,
  planCompletionToasts,
} from '@/services/downloadBatch';
import type { DownloadRecordBatch, DownloadRecordFilter, DownloadRecordGroup } from '@/services/downloadBatch';
import type { StorageUsage } from '@/services/downloadService';
import { downloadService } from '@/services/downloadService';
import { appEvents, type OfflineOptimizeSnapshot } from '@/services/events';
import { getOfflineOptimizeState } from '@/services/offlineRemuxMigration';
import { listCleanedEntries, restoreCleaned } from '@/services/autoCleanupService';
import { formatRelativeTime } from '@/shared/time';
import { isRepairableTsTask } from '@/services/localTsRepair';
import { integrityLabelOf, isSuspectTask } from '@/shared/downloadIntegrity';
import { useDebounce } from '@/composables/useDebounce';

const router = useRouter();
const downloads = useDownloadStore();
const toast = useToast();
const ui = useUiStore();
const { isOffline } = useOnlineStatus();
const { haptic } = useHaptic();

const filter = ref<DownloadRecordFilter>('all');
const searchQuery = ref('');
const sortMode = ref<'recent' | 'title'>('recent');
const expandedMedia = ref<Set<string>>(new Set());
const collapsedMedia = ref<Set<string>>(new Set());
const searchCollapsedMedia = ref<Set<string>>(new Set());
const expandedCompleted = ref<Set<string>>(new Set());
const collapsedCompleted = ref<Set<string>>(new Set());
const searchCollapsedCompleted = ref<Set<string>>(new Set());
const menuOpen = ref(false);
const detailTask = ref<DownloadTask | null>(null);
const detailOpen = ref(false);
const refreshing = ref(false);

/**
 * OPT-05：任务详情说明转封装结果。此前只有成功才落库，失败/跳过完全无痕迹——
 * 用户只会看到「开了转封装但文件一直是 .ts」，分不清是没生效、跳过了还是出了错。
 */
function remuxDetailText(remux: NonNullable<DownloadTask['remux']>): string {
  if (remux.status === 'done') {
    return `已转封装为 MP4（耗时 ${((remux.durationMs ?? 0) / 1000).toFixed(1)}s）`;
  }
  if (remux.status === 'failed') return `转封装失败${remux.reason ? `（${remux.reason}）` : ''}，文件保留为 TS`;
  if (remux.status === 'skipped') return `转封装已跳过${remux.reason ? `（${remux.reason}）` : ''}`;
  return '';
}

const detailRemuxText = computed(() => (detailTask.value?.remux ? remuxDetailText(detailTask.value.remux) : ''));
const detailRepairable = computed(() => (detailTask.value ? isRepairableTsTask(detailTask.value) : false));
/** B5：详情弹层里的自检结论行 + 「重下入口」是否出现 */
const detailIntegrityNote = computed(() => (detailTask.value ? integrityLabelOf(detailTask.value.integrity) : ''));
const detailSuspect = computed(() => (detailTask.value ? isSuspectTask(detailTask.value) : false));
const detailRepairBusy = ref(false);
const detailRedownloadBusy = ref(false);
const detailBusy = computed(() => detailRepairBusy.value || detailRedownloadBusy.value);

/** 功能扩展-10：批量模式 */
const batchMode = ref(false);
const selectedIds = ref<Set<string>>(new Set());
const batchOperating = ref(false);
const storageUsage = ref<StorageUsage | null>(null);
/** B2③：`storageHeadroom` 的水位读数（入队闸门的同一份数据） */
const headroom = ref<HeadroomView | null>(null);

const DOWNLOAD_STATUS_LABELS: Record<DownloadTask['status'], string> = {
  downloading: '下载中',
  queued: '排队中',
  paused: '已暂停',
  failed: '失败',
  completed: '已完成',
  canceled: '已取消',
};
const detailStatusLabel = computed(() => (detailTask.value ? DOWNLOAD_STATUS_LABELS[detailTask.value.status] : ''));

const FILTER_OPTIONS_BASE: Array<{ value: DownloadRecordFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '下载中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
];

const loading = computed(() => downloads.state === 'idle');
const isEmpty = computed(() => downloads.state === 'empty' || downloads.tasks.length === 0);

/**
 * C-11 完成收尾仪式：一次只完成一项 → 那一行放收尾动画；一次完成一批 → 只有汇总卡庆祝，
 * 各行静默变勾。触觉与 Toast 不在这里发，由下面的完成提示窗口统一发。
 */
const { celebrateId, celebrateSummary, observe: observeCompletions } = useCompletionCeremony();
const sparkCanvas = ref<HTMLCanvasElement | null>(null);

/**
 * P2-4：完成提示按批聚合。
 *
 * 仪式（`observeCompletions`）必须在完成的那一刻按 tick 判定，动画才跟得上；提示则攒一个
 * 短窗口再一起算——缓存整季时逐条报片名的十几条 toast 收敛成一条批次进展，触觉也只震一次。
 * `NOTICE_MAX_WAIT_MS` 是兜底上限：持续有新集落地时，先到的那条提示不至于被一直推后。
 */
const NOTICE_WINDOW_MS = 1200;
const NOTICE_MAX_WAIT_MS = 3000;
const noticeBuffer = new Map<string, DownloadTask>();
let noticeEarliestAt = 0;

function flushCompletionNotices(): void {
  const fresh = [...noticeBuffer.values()];
  noticeBuffer.clear();
  noticeEarliestAt = 0;
  const lines = planCompletionToasts(fresh);
  if (lines.length === 0) return;
  haptic('medium');
  for (const line of lines) toast.success(line);
}

const scheduleNoticeFlush = useDebounce(flushCompletionNotices, NOTICE_WINDOW_MS);

function noticeCompletions(fresh: DownloadTask[]): void {
  const now = Date.now();
  if (noticeBuffer.size === 0) noticeEarliestAt = now;
  for (const task of fresh) noticeBuffer.set(task.id, task);
  if (now - noticeEarliestAt >= NOTICE_MAX_WAIT_MS) scheduleNoticeFlush.flush();
  else scheduleNoticeFlush();
}

/** OPT-16: 去掉 deep:true（store 每次不可变替换数组，浅 watch 已能触发） */
watch(
  () => downloads.tasks,
  (tasks) => {
    const { fresh } = observeCompletions(tasks);
    if (fresh.length > 0) noticeCompletions(fresh);
  },
);

const hasQuery = computed(() => searchQuery.value.trim().length > 0);
const mediaGroups = computed(() => buildDownloadRecordGroups(downloads.tasks, {
  filter: filter.value,
  query: searchQuery.value,
  sort: sortMode.value,
}));
const allMediaCount = computed(() => new Set(downloads.tasks.map(downloadRecordGroupKey)).size);
const visibleTaskCount = computed(() => mediaGroups.value.reduce((sum, group) => sum + group.visibleCount, 0));
const filtered = computed(() => mediaGroups.value.flatMap((group) => [
  ...group.activeBatches.flatMap((batch) => batch.tasks),
  ...group.attentionBatches.flatMap((batch) => batch.tasks),
  ...group.completedTasks,
]));

const activeDownloading = computed(() => downloads.tasks.some((t) => t.status === 'downloading'));
const hasPaused = computed(() => downloads.tasks.some((t) => t.status === 'paused'));
const hasFailed = computed(() => downloads.tasks.some((t) => t.status === 'failed'));
/** B5：自检标了「疑似不完整」的任务存在时才亮出对应筛选页签（否则点了是空列表） */
const hasSuspect = computed(() => downloads.tasks.some(isSuspectTask));
const FILTER_OPTIONS = computed(() =>
  hasSuspect.value ? [...FILTER_OPTIONS_BASE, { value: 'suspect' as const, label: '不完整' }] : FILTER_OPTIONS_BASE,
);
/** 可疑记录被删掉/重下完就没了页签，停在上面只剩空列表 → 退回「全部」 */
watch(hasSuspect, (on) => {
  if (!on && filter.value === 'suspect') filter.value = 'all';
});

function isMediaExpanded(group: DownloadRecordGroup): boolean {
  if (hasQuery.value) return !searchCollapsedMedia.value.has(group.key);
  if (collapsedMedia.value.has(group.key)) return false;
  return filter.value !== 'all'
    || group.activeCount > 0
    || group.attentionCount > 0
    || expandedMedia.value.has(group.key);
}

function setMediaExpanded(group: DownloadRecordGroup, expanded: boolean): void {
  if (expanded) {
    collapsedMedia.value.delete(group.key);
    expandedMedia.value.add(group.key);
  } else {
    expandedMedia.value.delete(group.key);
    collapsedMedia.value.add(group.key);
  }
}

function toggleMedia(group: DownloadRecordGroup): void {
  if (hasQuery.value) {
    if (searchCollapsedMedia.value.has(group.key)) searchCollapsedMedia.value.delete(group.key);
    else searchCollapsedMedia.value.add(group.key);
    return;
  }
  setMediaExpanded(group, !isMediaExpanded(group));
}

function isCompletedExpanded(group: DownloadRecordGroup): boolean {
  if (hasQuery.value) return !searchCollapsedCompleted.value.has(group.key);
  if (filter.value === 'completed') return !collapsedCompleted.value.has(group.key);
  return expandedCompleted.value.has(group.key);
}

function setCompletedExpanded(group: DownloadRecordGroup, expanded: boolean): void {
  if (expanded) {
    collapsedCompleted.value.delete(group.key);
    expandedCompleted.value.add(group.key);
  } else {
    expandedCompleted.value.delete(group.key);
    collapsedCompleted.value.add(group.key);
  }
}

function toggleCompleted(group: DownloadRecordGroup): void {
  if (hasQuery.value) {
    if (searchCollapsedCompleted.value.has(group.key)) searchCollapsedCompleted.value.delete(group.key);
    else searchCollapsedCompleted.value.add(group.key);
    return;
  }
  setCompletedExpanded(group, !isCompletedExpanded(group));
}

function completedPreview(group: DownloadRecordGroup): DownloadTask[] {
  return isCompletedExpanded(group) ? group.completedTasks : group.completedTasks.slice(-2);
}

function completedRemaining(group: DownloadRecordGroup): number {
  return isCompletedExpanded(group) ? 0 : Math.max(0, group.completedTasks.length - 2);
}

const completedToggleLabel = computed(() => {
  if (hasQuery.value) return '搜索自动展开';
  const eligible = mediaGroups.value.filter((group) => group.completedTasks.length > 0);
  if (eligible.length === 0) return '暂无已完成';
  return eligible.every((group) => isCompletedExpanded(group)) ? '收起已完成' : '展开已完成';
});

function toggleAllCompleted(): void {
  if (hasQuery.value) return;
  const eligible = mediaGroups.value.filter((group) => group.completedTasks.length > 0);
  const collapse = eligible.every((group) => isCompletedExpanded(group));
  for (const group of eligible) {
    setCompletedExpanded(group, !collapse);
    if (!collapse) setMediaExpanded(group, true);
  }
}

function clearSearch(): void {
  searchQuery.value = '';
  searchCollapsedMedia.value.clear();
  searchCollapsedCompleted.value.clear();
}

function resetResults(): void {
  if (hasQuery.value) clearSearch();
  else filter.value = 'all';
}

function toggleSort(): void {
  sortMode.value = sortMode.value === 'recent' ? 'title' : 'recent';
}

const resultCountText = computed(() => hasQuery.value
  ? `找到 ${visibleTaskCount.value} 项 · ${mediaGroups.value.length} 部内容`
  : `${mediaGroups.value.length} 部内容 · ${visibleTaskCount.value} 项`);

const storageSize = computed(() => storageUsage.value ? formatBytes(storageUsage.value.totalBytes) : '计算中…');

const storageTight = computed(() => Boolean(headroom.value?.measured && !headroom.value.enough));
const storageTightText = computed(() => {
  const view = headroom.value;
  if (!view) return '';
  return `剩余 ${formatBytes(view.freeBytes)}，低于入队水位 ${formatBytes(view.minFreeBytes)}：新建下载已拦截，清理空间后重试`;
});

// EXT-04：限速展示
const speedLimitText = computed(() => {
  const { limit } = downloadService.getSpeedLimit();
  switch (limit) {
    case 'low':
      return '慢速 512KB/s';
    case 'medium':
      return '中速 2MB/s';
    case 'high':
      return '快速 5MB/s';
    default:
      return '不限速';
  }
});

const currentSpeedText = computed(() => {
  const { totalBps } = downloadService.getCurrentSpeed();
  if (totalBps <= 0) return '—';
  const kb = totalBps / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB/s`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB/s`;
});

/** 功能扩展-10：批量选择相关 */
const selectedCount = computed(() => selectedIds.value.size);
const canBatchDelete = computed(() => selectedCount.value > 0);

/** P0-1：离线文件后台优化（.ts → .mp4）状态 */
const optimizing = ref<OfflineOptimizeSnapshot>(getOfflineOptimizeState());
const optimizingText = computed(() => {
  const s = optimizing.value;
  const base = `正在优化离线文件 ${s.done + 1}/${s.total}`;
  return s.percent > 0 ? `${base} · ${Math.round(s.percent * 100)}%` : base;
});
const offOptimize = appEvents.on('offline:optimize', (state) => {
  const wasActive = optimizing.value.active;
  optimizing.value = state;
  // 优化结束：文件路径与体积都变了，刷新列表与占用统计
  if (wasActive && !state.active) {
    void downloads.load().catch(() => undefined);
    void loadStorageUsage();
  }
});

/**
 * B6：自动清理的撤销入口。
 *
 * 清理跑在启动后 20s，用户多半不在本页，所以不做 toast，改用这条能挂 7 天的横幅——
 * 回来时仍能看到"删了什么、什么时候删的"并提供撤销。记录过期后 `listCleanedEntries`
 * 就不再返回，横幅随之消失。
 */
const cleanedEntries = ref<CleanupUndoEntry[]>([]);
const cleanupSheetOpen = ref(false);
const cleanupBusyId = ref<string | null>(null);
const cleanedFreedBytes = computed(() => cleanedEntries.value.reduce((sum, e) => sum + e.freedBytes, 0));

async function loadCleanedEntries(): Promise<void> {
  try {
    cleanedEntries.value = await listCleanedEntries();
  } catch {
    // 读台账失败不影响下载列表本身，最坏是这一轮不显示撤销入口
    cleanedEntries.value = [];
  }
}

/** 撤销 = 用快照重新入队（`create()` 会重新校验源与空间，失败原样抛给 toast 说话） */
async function restoreCleanedTask(taskId: string): Promise<void> {
  cleanupBusyId.value = taskId;
  try {
    await restoreCleaned(taskId);
    await loadCleanedEntries();
    await downloads.load();
    void loadStorageUsage();
    toast.success('已重新加入下载队列');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    cleanupBusyId.value = null;
  }
}

const offCleanup = appEvents.on('cleanup:auto', () => {
  void loadCleanedEntries();
  void downloads.load().catch(() => undefined);
  void loadStorageUsage();
});
/**
 * P2-3：占用数字要跟着队列动。旧实现只在进页面时算一次，删完 8 个集数字还挂在屏幕上，
 * 看起来就是「删除没生效」。一次批量操作会连发多条队列事件，防抖 400ms 合并成一次查库。
 */
const reloadUsage = useDebounce(() => void loadStorageUsage(), 400);
const offUsageDirty = appEvents.on('downloads:changed', () => reloadUsage());
onBeforeUnmount(() => {
  offOptimize();
  offUsageDirty();
  offCleanup();
  // 火花画布是模块级单例：切走页面必须交还，否则 rAF 循环会留在后台空转
  attachSparkCanvas(null);
});

onMounted(async () => {
  attachSparkCanvas(sparkCanvas.value);
  try {
    await downloads.load();
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
  // B6：清理多半发生在用户离开本页之后，进页面时把可撤销台账捞出来
  void loadCleanedEntries();
});

/** 功能扩展-10：加载存储占用 */
async function loadStorageUsage(): Promise<void> {
  try {
    storageUsage.value = await downloads.calculateStorageUsage();
  } catch {
    storageUsage.value = null;
  }
  // B2③：与入队闸门共用一次探测（force 让进页面时拿到的是当前实况而不是 5s 前的缓存）
  headroom.value = await readHeadroom({ force: true }).catch(() => null);
}

/** 功能扩展-10：切换批量模式 */
function toggleBatchMode(): void {
  batchMode.value = !batchMode.value;
  if (!batchMode.value) {
    selectedIds.value.clear();
  }
}

/** 功能扩展-10：切换单个选择 */
function toggleSelect(task: DownloadTask): void {
  if (selectedIds.value.has(task.id)) {
    selectedIds.value.delete(task.id);
  } else {
    selectedIds.value.add(task.id);
  }
}

/** 功能扩展-10：全选当前筛选 */
function selectAll(): void {
  for (const task of filtered.value) {
    selectedIds.value.add(task.id);
  }
}

/** 功能扩展-10：取消全选 */
function deselectAll(): void {
  selectedIds.value.clear();
}

/** 功能扩展-10：反选 */
function invertSelection(): void {
  const newSet = new Set<string>();
  for (const task of filtered.value) {
    if (!selectedIds.value.has(task.id)) {
      newSet.add(task.id);
    }
  }
  selectedIds.value = newSet;
}

/** 功能扩展-10：批量删除 */
async function batchDelete(): Promise<void> {
  if (selectedCount.value === 0 || batchOperating.value) return;
  const ok = await ui.confirm({
    title: `删除 ${selectedCount.value} 个任务？`,
    message: '将删除选中的下载任务与本地文件，此操作不可撤销。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  batchOperating.value = true;
  try {
    const { removed, filesLeftBehind, failed } = await downloads.removeMany(
      Array.from(selectedIds.value),
      true,
    );
    const parts = [`已删除 ${removed} 个任务`];
    if (failed > 0) parts.push(`${failed} 个未能删除`);
    if (filesLeftBehind > 0) parts.push(`${filesLeftBehind} 个本地文件没删掉，需手动清理`);
    const text = parts.join('，');
    if (failed > 0 || filesLeftBehind > 0) toast.error(text);
    else toast.success(text);
    selectedIds.value.clear();
    batchMode.value = false;
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    batchOperating.value = false;
  }
}

async function retryRecordBatch(batch: DownloadRecordBatch): Promise<void> {
  if (batchOperating.value) return;
  const failed = batch.tasks.filter((task) => task.status === 'failed');
  if (failed.length === 0) {
    toast.info('本批没有失败项');
    return;
  }

  batchOperating.value = true;
  try {
    if (batch.batchId) {
      const result = await downloadService.retryBatch(batch.batchId);
      if (result.retried > 0) toast.success(`已重试 ${result.retried} 个失败任务`);
      else toast.info('没有可重试的任务');
      return;
    }

    let retried = 0;
    let firstError: string | null = null;
    for (const task of failed) {
      try {
        await downloads.retry(task.id);
        retried += 1;
      } catch (e) {
        firstError ??= toErrorShape(e).message;
      }
    }
    if (retried > 0) toast.success(`已重试 ${retried} 个失败任务`);
    if (firstError) toast.error(firstError);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    batchOperating.value = false;
  }
}

async function deleteCompletedGroup(group: DownloadRecordGroup): Promise<void> {
  if (batchOperating.value) return;
  const tasks = downloads.tasks.filter(
    (task) => task.status === 'completed' && downloadRecordGroupKey(task) === group.key,
  );
  if (tasks.length === 0) return;
  const ok = await ui.confirm({
    title: `删除《${group.title}》的已完成任务？`,
    message: `将删除 ${tasks.length} 个任务与本地文件，此操作不可撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  batchOperating.value = true;
  try {
    const { removed, filesLeftBehind, failed } = await downloads.removeMany(
      tasks.map((task) => task.id),
      true,
    );
    const parts = [`已删除 ${removed} 个任务`];
    if (failed > 0) parts.push(`${failed} 个未能删除`);
    if (filesLeftBehind > 0) parts.push(`${filesLeftBehind} 个本地文件没删掉，需手动清理`);
    const text = parts.join('，');
    if (failed > 0 || filesLeftBehind > 0) toast.error(text);
    else toast.success(text);
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    batchOperating.value = false;
  }
}

/** 功能扩展-10：清理失败任务 */
async function clearFailed(): Promise<void> {
  menuOpen.value = false;
  const failedCount = downloads.tasks.filter((t) => t.status === 'failed').length;
  if (failedCount === 0) {
    toast.info('没有失败的任务');
    return;
  }
  const ok = await ui.confirm({
    title: `清理 ${failedCount} 个失败任务？`,
    message: '将删除所有状态为"失败"的任务记录与文件。',
    confirmText: '清理',
    danger: true,
  });
  if (!ok) return;
  try {
    const { removed, filesLeftBehind } = await downloads.clearFailed();
    const parts = [`已清理 ${removed} 个失败任务`];
    if (filesLeftBehind > 0) parts.push(`${filesLeftBehind} 个残留文件没删掉，需手动清理`);
    const text = parts.join('，');
    if (filesLeftBehind > 0) toast.error(text);
    else toast.success(text);
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function refresh(): Promise<void> {
  refreshing.value = true;
  try {
    await downloads.load();
    // P2-3：手动刷新是用户唯一的「重算一次」入口，占用数字必须一起重算
    await loadStorageUsage();
  } finally {
    refreshing.value = false;
  }
}

async function pauseAll(): Promise<void> {
  menuOpen.value = false;
  await downloads.pauseAll();
  toast.info('已暂停全部下载');
}

async function resumeAll(): Promise<void> {
  menuOpen.value = false;
  await downloads.resumeAll();
  toast.info('已继续全部下载');
}

async function clearCompleted(): Promise<void> {
  menuOpen.value = false;
  const ok = await ui.confirm({
    title: '清除已完成记录？',
    message: '将删除全部已完成任务的记录与本地文件（释放存储空间），此操作不可撤销。',
    confirmText: '清除',
    danger: true,
  });
  if (!ok) return;
  try {
    const { removed, filesLeftBehind } = await downloads.clearCompleted();
    const parts = [`已清除 ${removed} 条记录`];
    if (filesLeftBehind > 0) parts.push(`${filesLeftBehind} 个本地文件没删掉，需手动清理`);
    const text = parts.join('，');
    if (filesLeftBehind > 0) toast.error(text);
    else toast.success(text);
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function onPause(task: DownloadTask): Promise<void> {
  try {
    await downloads.pause(task.id);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function onResume(task: DownloadTask): Promise<void> {
  try {
    await downloads.resume(task.id);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function onRetry(task: DownloadTask): Promise<void> {
  try {
    await downloads.retry(task.id);
    toast.info('已重新加入队列');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function onRepairIndex(): Promise<void> {
  const task = detailTask.value;
  if (!task || !detailRepairable.value || detailBusy.value) return;
  detailRepairBusy.value = true;
  try {
    const result = await downloadService.repairLocalIndex(task.id, { force: true });
    if (result.status === 'repaired') toast.success(result.message);
    else toast.info(result.message);
    await downloads.load();
    detailTask.value = downloads.tasks.find((entry) => entry.id === task.id) ?? detailTask.value;
    if (result.status === 'repaired' || result.status === 'already') detailOpen.value = false;
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    detailRepairBusy.value = false;
  }
}

async function onSafeRedownload(): Promise<void> {
  const task = detailTask.value;
  if (!task || !detailRepairable.value || detailBusy.value) return;
  const ok = await ui.confirm({
    title: '安全重新下载？',
    message: '将新建独立候选任务；下载并复检通过后才替换当前文件。失败或取消不会影响原文件。',
    confirmText: '开始候选下载',
  });
  if (!ok) return;
  detailRedownloadBusy.value = true;
  try {
    await downloadService.safeRedownload(task.id);
    detailOpen.value = false;
    detailTask.value = null;
    toast.success('候选下载已加入队列，原文件暂未改动');
    await downloads.load();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    detailRedownloadBusy.value = false;
  }
}

/**
 * B5：产物被自检判为「疑似不完整」的直链/非 TS 任务没有可修复的本地索引，走安全候选没有意义
 * （`safeRedownload` 依赖旧产物做基线）。这里直接复用 `redownload` 清空进度重新入队，
 * 旧产物按 `redownload` 既有语义清理；用户主动发起，不受自检「不自动删」约束。
 */
async function onIntegrityRedownload(): Promise<void> {
  const task = detailTask.value;
  if (!task || !isSuspectTask(task) || detailBusy.value) return;
  const ok = await ui.confirm({
    title: '重新下载这一集？',
    message: `${integrityLabelOf(task.integrity)}。将清空进度并重新下载，原文件会被覆盖。`,
    confirmText: '重新下载',
  });
  if (!ok) return;
  detailRedownloadBusy.value = true;
  try {
    await downloadService.redownload(task.id);
    detailOpen.value = false;
    detailTask.value = null;
    toast.success('已重新加入下载队列');
    await downloads.load();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    detailRedownloadBusy.value = false;
  }
}

/**
 * A6③：把本地产物交给系统分享（Android）或浏览器另存（Web）。
 *
 * 关掉弹层再发起：系统选择器要占满整屏，留着弹层会在返回时吃掉第一下点击。
 * 用户在面板按返回不算失败——`exportFile` 已经把 `Share canceled` 收成正常返回。
 */
async function onDetailExport(): Promise<void> {
  const task = detailTask.value;
  if (!task) return;
  detailOpen.value = false;
  try {
    await downloadService.exportFile(task.id);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/**
 * P3-1：置顶。
 *
 * 提示只承诺「下一个空出的下载位」——并发上限 2 时正在跑的两路不会因为置顶提前结束，
 * 说「开始下载」就是在骗人。置顶后任务会在所属媒体总组内按队列次序更新。
 */
async function onFront(task: DownloadTask): Promise<void> {
  try {
    await downloadService.bringToFront(task.id);
    haptic('light');
    toast.info('已置顶：下一个空出的下载位先跑这一集');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function onRemove(task: DownloadTask): Promise<void> {
  const ok = await ui.confirm({
    title: '删除下载？',
    message: `将删除「${task.title}${task.episodeNumber !== null ? ` 第 ${task.episodeNumber} 集` : ''}」的本地文件与记录。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const { fileLeftBehind } = await downloads.remove(task.id, true);
    detailOpen.value = false;
    detailTask.value = null;
    // 记录删了但文件还在：不说就等于在本地留了个谁也找不到的孤儿
    if (fileLeftBehind) toast.error('记录已删除，但本地文件没删掉，需手动清理');
    else toast.success('已删除');
    await loadStorageUsage();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function onPlay(task: DownloadTask): void {
  if (task.status !== 'completed') return;
  void router.push({
    name: 'player',
    params: { mediaId: task.mediaId, episodeId: task.episodeId },
    // 带上任务当初解析到的线路：本地文件缺失时才会退回在线播放，
    // 没有这个提示就只能落到第一条线路，而那一线路未必有这一集
    query: { local: '1', ...(task.lineId ? { lineId: task.lineId } : {}) },
  });
}

function onDetails(task: DownloadTask): void {
  // 多选态下任何"查看详情"入口都视为选择动作，避免弹层打断勾选
  if (batchMode.value) {
    toggleSelect(task);
    return;
  }
  detailTask.value = task;
  detailOpen.value = true;
}

function onDetailPlay(): void {
  const task = detailTask.value;
  detailOpen.value = false;
  if (task) onPlay(task);
}

function goLibrary(): void {
  void router.push('/library');
}
</script>

<template>
  <SafeArea tabbar data-route="downloads">
    <AppHeader title="下载">
      <template #actions>
        <!-- 功能扩展-10：批量模式切换 -->
        <button
          v-if="!isEmpty"
          class="header-batch"
          type="button"
          :aria-label="batchMode ? '退出批量' : '批量操作'"
          :aria-pressed="batchMode"
          @click="toggleBatchMode"
        >
          <svg v-if="!batchMode" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M3 5h2V3c-1.1 0-2 .9-2 2zm0 8h2v-2H3v2zm4 8h2v-2H7v2zM3 9h2V7H3v2zm10-6h-2v2h2V3zm6 0v2h2c0-1.1-.9-2-2-2zM5 21v-2H3c0 1.1.9 2 2 2zm-2-4h2v-2H3v2zM9 3H7v2h2V3zm2 18h2v-2h-2v2zm8-8h2v-2h-2v2zm0 8c1.1 0 2-.9 2-2h-2v2zm0-12h2V7h-2v2zm0 8h2v-2h-2v2zm-4 4h2v-2h-2v2zm0-16h2V3h-2v2z" />
          </svg>
          <svg v-else viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" />
          </svg>
        </button>
        <button class="header-menu" type="button" aria-label="下载操作" @click="menuOpen = true">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5.5" cy="12" r="1.7" />
            <circle cx="12" cy="12" r="1.7" />
            <circle cx="18.5" cy="12" r="1.7" />
          </svg>
        </button>
      </template>
    </AppHeader>

    <PullToRefresh :loading="refreshing" @refresh="refresh">
    <div class="downloads-body" data-scroll="page">
      <OfflineBanner v-if="isOffline" text="离线模式，已完成内容可正常播放" />

      <!-- B2③：可用空间低于入队水位时，「点了下载却没动」需要一个当场可见的解释。
           放在状态分支之前：空列表（记录一条都没落上）才是最需要这句话的一态。 -->
      <div v-if="storageTight" class="downloads-error" role="status" data-test="storage-tight-hint">
        <span class="downloads-error__text">{{ storageTightText }}</span>
      </div>

      <!-- loading -->
      <template v-if="loading">
        <div class="summary-skeleton">
          <div class="skeleton summary-skeleton__line" />
          <div class="skeleton summary-skeleton__bar" />
          <div class="skeleton summary-skeleton__line summary-skeleton__line--short" />
        </div>
        <div class="list-skeleton">
          <SkeletonPoster v-for="n in 4" :key="`dl-sk-${n}`" />
        </div>
      </template>

      <!-- empty -->
      <EmptyState
        v-else-if="isEmpty"
        variant="download"
        title="还没有下载任务"
        description="在详情页选择集数即可离线观看"
        action-text="去媒体库"
        @action="goLibrary"
      />

      <!-- success -->
      <template v-else>
        <div v-if="downloads.error" class="downloads-error" role="alert">
          <span class="downloads-error__text">{{ downloads.error.message }}</span>
          <button class="btn btn--secondary btn--sm" type="button" @click="refresh">重试</button>
        </div>

        <DownloadSummary
          class="state-enter"
          :summary="downloads.summary"
          :media-count="allMediaCount"
          :storage-label="storageSize"
          :celebrate="celebrateSummary"
        />

        <div v-if="optimizing.active" class="optimizing-hint" role="status">
          <span class="optimizing-hint__spinner" aria-hidden="true" />
          <span class="optimizing-hint__text">{{ optimizingText }}</span>
        </div>

        <!-- B6：本轮/近期被自动清理的记录，7 天内可撤销 -->
        <div v-if="cleanedEntries.length > 0" class="cleanup-hint" role="status">
          <span class="cleanup-hint__text">
            已清理 {{ cleanedEntries.length }} 集看完的离线文件（约 {{ formatBytes(cleanedFreedBytes) }}）
          </span>
          <button class="btn btn--secondary btn--sm" type="button" @click="cleanupSheetOpen = true">查看</button>
        </div>

        <div class="search-row">
          <label class="search-box" for="downloadSearch">
            <IconSearch :size="17" />
            <input
              id="downloadSearch"
              v-model="searchQuery"
              type="search"
              placeholder="搜索剧名、集数或批次"
              autocomplete="off"
              aria-label="搜索下载记录"
            >
            <button
              v-if="hasQuery"
              class="search-clear"
              type="button"
              aria-label="清除搜索内容"
              @click="clearSearch"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </label>
          <button
            class="sort-button"
            type="button"
            :aria-label="sortMode === 'recent' ? '当前按最近活动排序，点击切换为剧名排序' : '当前按剧名排序，点击切换为最近活动排序'"
            title="切换排序"
            @click="toggleSort"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M7 4v16m0 0-3-3m3 3 3-3M17 20V4m0 0-3 3m3-3 3 3" />
            </svg>
          </button>
        </div>

        <div class="filter-tabs" role="group" aria-label="下载状态筛选">
          <button
            v-for="option in FILTER_OPTIONS"
            :key="option.value"
            class="filter-tab"
            type="button"
            :data-filter="option.value"
            :aria-pressed="filter === option.value"
            @click="filter = option.value"
          >
            {{ option.label }}
          </button>
        </div>

        <div v-if="activeDownloading" class="downloads-speed">
          <span class="speed-label">限速：{{ speedLimitText }}</span>
          <span class="speed-value">当前：{{ currentSpeedText }}</span>
        </div>

        <div class="list-meta">
          <span class="list-meta__count" aria-live="polite">{{ resultCountText }}</span>
          <button
            class="text-button"
            type="button"
            :disabled="hasQuery || !mediaGroups.some((group) => group.completedTasks.length > 0)"
            @click="toggleAllCompleted"
          >
            {{ completedToggleLabel }}
          </button>
        </div>

        <div v-if="mediaGroups.length > 0" class="media-list state-enter">
          <section
            v-for="group in mediaGroups"
            :key="group.key"
            class="media-group"
            :data-media-group="group.key"
            :aria-label="`${group.title} 下载记录`"
          >
            <button
              class="media-group__toggle"
              type="button"
              :aria-expanded="isMediaExpanded(group)"
              :aria-controls="`media-${group.key}`"
              @click="toggleMedia(group)"
            >
              <span class="media-group__poster" aria-hidden="true">
                <PosterImage
                  :src="group.posterUrl"
                  :alt="group.title"
                  :fallback-title="group.title"
                  :rounded="false"
                  :width-px="104"
                />
              </span>
              <span class="media-group__body">
                <span class="media-group__title-row">
                  <span class="media-group__title truncate-1">{{ group.title }}</span>
                  <span v-if="group.quality !== '—'" class="quality-badge">{{ group.quality }}</span>
                </span>
                <span class="media-group__meta">
                  <span>已下载 {{ group.completedCount }} 项</span>
                  <span v-if="group.activeCount > 0" class="is-active">{{ group.activeCount }} 项进行中</span>
                  <span v-if="group.attentionCount > 0" class="is-failed">{{ group.attentionCount }} 项待处理</span>
                </span>
                <span class="media-group__progress">
                  <span class="progress-track">
                    <span :style="{ width: `${Math.round(group.progress * 100)}%` }" />
                  </span>
                  <small>{{ formatBytes(group.sizeBytes) }}</small>
                </span>
              </span>
              <span class="media-group__chevron">
                <IconChevron :size="17" :direction="isMediaExpanded(group) ? 'down' : 'right'" />
              </span>
            </button>

            <div v-show="isMediaExpanded(group)" :id="`media-${group.key}`" class="media-group__content">
              <section v-if="group.activeBatches.length > 0" class="record-section" aria-label="进行中下载">
                <div class="section-head">
                  <span class="section-title"><i></i>进行中 <span class="section-count">{{ group.activeCount }}</span></span>
                  <span class="section-count">按批次保留</span>
                </div>
                <div v-for="batch in group.activeBatches" :key="batch.key" class="download-batch">
                  <div class="batch-meta">
                    <span class="batch-badge">{{ batch.label }}</span>
                    <span>{{ batch.range }}</span>
                    <span v-if="batch.quality !== '—'" class="batch-quality">{{ batch.quality }}</span>
                    <span>{{ batch.tasks.length }} 项</span>
                  </div>
                  <TransitionGroup tag="div" name="dl-flip" class="task-list">
                    <DownloadItem
                      v-for="task in batch.tasks"
                      :key="task.id"
                      :task="task"
                      :batch-label="batch.label"
                      :offline="isOffline"
                      :batch-mode="batchMode"
                      :selected="selectedIds.has(task.id)"
                      :celebrate="task.id === celebrateId"
                      :postprocess="downloads.postprocess[task.id] ?? null"
                      @play="onPlay"
                      @pause="onPause"
                      @resume="onResume"
                      @retry="onRetry"
                      @details="onDetails"
                      @toggle-select="toggleSelect"
                    />
                  </TransitionGroup>
                </div>
              </section>

              <section v-if="group.attentionBatches.length > 0" class="record-section record-section--failed" aria-label="需处理下载">
                <div class="section-head">
                  <span class="section-title"><i></i>需处理 <span class="section-count">{{ group.attentionCount }}</span></span>
                  <span class="section-count">可单独重试</span>
                </div>
                <div v-for="batch in group.attentionBatches" :key="batch.key" class="download-batch">
                  <div class="batch-meta">
                    <span class="batch-badge">{{ batch.label }}</span>
                    <span>{{ batch.range }}</span>
                    <span v-if="batch.quality !== '—'" class="batch-quality">{{ batch.quality }}</span>
                    <span>{{ batch.tasks.length }} 项</span>
                    <button
                      v-if="batch.tasks.some((task) => task.status === 'failed')"
                      class="batch-retry"
                      type="button"
                      :disabled="batchOperating"
                      @click="retryRecordBatch(batch)"
                    >
                      重试本批
                    </button>
                  </div>
                  <TransitionGroup tag="div" name="dl-flip" class="task-list">
                    <DownloadItem
                      v-for="task in batch.tasks"
                      :key="task.id"
                      :task="task"
                      :batch-label="batch.label"
                      :offline="isOffline"
                      :batch-mode="batchMode"
                      :selected="selectedIds.has(task.id)"
                      :celebrate="task.id === celebrateId"
                      :postprocess="downloads.postprocess[task.id] ?? null"
                      @play="onPlay"
                      @pause="onPause"
                      @resume="onResume"
                      @retry="onRetry"
                      @details="onDetails"
                      @toggle-select="toggleSelect"
                    />
                  </TransitionGroup>
                </div>
              </section>

              <section v-if="group.completedTasks.length > 0" class="record-section record-section--completed" aria-label="已完成下载">
                <div class="section-head">
                  <button
                    class="section-toggle"
                    type="button"
                    :aria-expanded="isCompletedExpanded(group)"
                    :aria-controls="`completed-${group.key}`"
                    @click="toggleCompleted(group)"
                  >
                    <span class="section-title"><i></i>已完成 <span class="section-count">{{ group.completedTasks.length }}</span></span>
                    <span class="section-toggle__meta">
                      {{ formatBytes(group.sizeBytes) }}
                      <IconChevron :size="14" :direction="isCompletedExpanded(group) ? 'down' : 'right'" />
                    </span>
                  </button>
                  <button
                    class="section-delete"
                    type="button"
                    :disabled="batchOperating"
                    @click="deleteCompletedGroup(group)"
                  >
                    删除已完成
                  </button>
                </div>
                <div :id="`completed-${group.key}`">
                  <TransitionGroup tag="div" name="dl-flip" class="task-list">
                    <DownloadItem
                      v-for="task in completedPreview(group)"
                      :key="task.id"
                      :task="task"
                      :batch-label="downloadBatchLabel(task)"
                      :offline="isOffline"
                      :batch-mode="batchMode"
                      :selected="selectedIds.has(task.id)"
                      :celebrate="task.id === celebrateId"
                      :postprocess="downloads.postprocess[task.id] ?? null"
                      @play="onPlay"
                      @pause="onPause"
                      @resume="onResume"
                      @retry="onRetry"
                      @details="onDetails"
                      @toggle-select="toggleSelect"
                    />
                  </TransitionGroup>
                  <button
                    v-if="completedRemaining(group) > 0"
                    class="completed-more"
                    type="button"
                    @click="toggleCompleted(group)"
                  >
                    展开其余 {{ completedRemaining(group) }} 项
                  </button>
                </div>
              </section>
            </div>
          </section>
        </div>

        <EmptyState
          v-if="mediaGroups.length === 0"
          variant="search"
          :title="hasQuery ? '没有找到相关下载' : '该状态下没有任务'"
          :description="hasQuery ? `没有匹配“${searchQuery}”的剧名、集数或批次。` : '切换到「全部」查看其它下载记录。'"
          :action-text="hasQuery ? '清除搜索' : '查看全部'"
          @action="resetResults"
        />

        <p v-if="refreshing" class="downloads-refreshing">正在刷新…</p>
      </template>
    </div>
    </PullToRefresh>

    <BottomSheet v-model="menuOpen" title="下载操作">
      <ul class="sheet-list">
        <li>
          <button class="sheet-list__item" type="button" :disabled="!activeDownloading" @click="pauseAll">
            全部暂停
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" :disabled="!hasPaused" @click="resumeAll">
            全部继续
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="clearCompleted">清除已完成记录</button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" :disabled="!hasFailed" @click="clearFailed">
            清理失败任务
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="refresh">刷新</button>
        </li>
      </ul>
    </BottomSheet>

    <BottomSheet v-model="detailOpen" :title="detailTask?.title ?? '任务'">
      <div v-if="detailTask" class="task-detail">
        <p class="task-detail__line">
          集号：{{ detailTask.episodeNumber !== null ? `第 ${detailTask.episodeNumber} 集` : '单片' }}
        </p>
        <p class="task-detail__line">状态：{{ detailStatusLabel }}</p>
        <p v-if="detailRemuxText" class="task-detail__line">{{ detailRemuxText }}</p>
        <p v-if="detailRepairable" class="task-detail__line">
          修复拖动索引会只读扫描原文件；时间轴不可靠时不会改写文件。
        </p>
        <p v-if="detailIntegrityNote" class="task-detail__line task-detail__line--warn" data-test="integrity-line">
          {{ detailIntegrityNote }}
        </p>
        <p v-if="detailTask.errorMessage" class="task-detail__line task-detail__line--error">
          {{ detailTask.errorMessage }}
        </p>
      </div>
      <ul class="sheet-list">
        <li v-if="detailTask?.status === 'downloading'">
          <button class="sheet-list__item" type="button" @click="detailTask && onPause(detailTask)">暂停</button>
        </li>
        <li v-if="detailTask?.status === 'paused'">
          <button class="sheet-list__item" type="button" @click="detailTask && onResume(detailTask)">继续</button>
        </li>
        <li v-if="detailTask?.status === 'queued'">
          <button class="sheet-list__item" type="button" @click="detailTask && onFront(detailTask)">置顶到队列前面</button>
        </li>
        <li v-if="detailTask?.status === 'failed'">
          <button class="sheet-list__item" type="button" @click="detailTask && onRetry(detailTask)">重试</button>
        </li>
        <li v-if="detailTask?.status === 'completed'">
          <button
            class="sheet-list__item"
            type="button"
            :disabled="detailBusy"
            @click="onDetailPlay"
          >
            播放
          </button>
        </li>
        <li v-if="detailTask?.status === 'completed'">
          <button
            class="sheet-list__item"
            type="button"
            data-test="detail-export"
            @click="onDetailExport"
          >
            分享视频文件
          </button>
        </li>
        <li v-if="detailRepairable">
          <button
            class="sheet-list__item"
            type="button"
            :disabled="detailBusy"
            @click="onRepairIndex"
          >
            {{ detailRepairBusy ? '正在扫描原文件…' : '重新扫描并修复拖动索引' }}
          </button>
        </li>
        <li v-if="detailRepairable">
          <button
            class="sheet-list__item"
            type="button"
            :disabled="detailBusy"
            @click="onSafeRedownload"
          >
            {{ detailRedownloadBusy ? '正在创建候选任务…' : '安全重新下载' }}
          </button>
        </li>
        <!-- 非 TS 的疑似不完整任务没有可修复索引，安全候选又依赖旧产物，这里给直接重下入口 -->
        <li v-if="detailSuspect && !detailRepairable">
          <button
            class="sheet-list__item"
            type="button"
            :disabled="detailBusy"
            data-test="integrity-redownload"
            @click="onIntegrityRedownload"
          >
            {{ detailRedownloadBusy ? '正在重新排队…' : '重新下载（产物疑似不完整）' }}
          </button>
        </li>
        <li>
          <button
            class="sheet-list__item sheet-list__item--danger"
            type="button"
            :disabled="detailBusy"
            @click="detailTask && onRemove(detailTask)"
          >
            删除任务与文件
          </button>
        </li>
      </ul>
    </BottomSheet>

    <!-- B6：自动清理台账与撤销 -->
    <BottomSheet v-model="cleanupSheetOpen" title="自动清理记录">
      <ul class="cleanup-list">
        <li v-for="entry in cleanedEntries" :key="entry.taskId" class="cleanup-item">
          <div class="cleanup-item__info">
            <p class="cleanup-item__title">{{ entry.title }}</p>
            <p class="cleanup-item__meta">
              {{ entry.episodeTitle || `第 ${entry.input.episodeNumber ?? '?'} 集` }}
              · 看完于 {{ formatRelativeTime(entry.finishedAt) }}
              · 清理于 {{ formatRelativeTime(entry.removedAt) }}
            </p>
            <p v-if="!entry.fileDeleted" class="cleanup-item__warn">文件未能删除，仅清理了任务记录</p>
          </div>
          <button
            class="btn btn--secondary btn--sm"
            type="button"
            :disabled="cleanupBusyId !== null"
            @click="restoreCleanedTask(entry.taskId)"
          >
            {{ cleanupBusyId === entry.taskId ? '入队中…' : '撤销' }}
          </button>
        </li>
      </ul>
      <p class="sheet-hint">撤销是把这一集重新加入下载队列（会再次消耗流量）。记录保留 7 天，过期后需自行重新下载；观看进度从未删除。</p>
    </BottomSheet>

    <!-- 功能扩展-10：批量操作栏 -->
    <Transition name="batch-bar">
      <div v-if="batchMode && !isEmpty" class="batch-bar">
        <div class="batch-bar__controls">
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="selectAll">全选</button>
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="deselectAll">取消全选</button>
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="invertSelection">反选</button>
        </div>
        <div class="batch-bar__actions">
          <span class="batch-bar__count">已选 {{ selectedCount }} 项</span>
          <button
            class="batch-bar__btn batch-bar__btn--danger"
            type="button"
            :disabled="!canBatchDelete || batchOperating"
            @click="batchDelete"
          >
            删除
          </button>
        </div>
      </div>
    </Transition>

    <!-- C-11：全页共享的火花画布（各任务行只往它撒粒子，自己不建 canvas） -->
    <canvas ref="sparkCanvas" class="downloads-sparks" aria-hidden="true" />
  </SafeArea>
</template>

<style scoped>
.header-menu {
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--color-text-primary);
}

.header-menu svg {
  width: 20px;
  height: 20px;
}

/* C-11 火花层：盖在内容之上、页面框架之下，不吃事件 */
.downloads-sparks {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: calc(var(--z-content) + 1);
  pointer-events: none;
}

.downloads-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--space-4) var(--layout-tabbar-safe);
}

.summary-skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
}

.summary-skeleton__line {
  height: var(--line-height-14);
  width: 60%;
}

.summary-skeleton__line--short {
  width: 40%;
}

.summary-skeleton__bar {
  height: 4px;
  border-radius: var(--radius-full);
}

.list-skeleton {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-3);
  margin-top: var(--space-5);
}

.downloads-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  border: 1px solid var(--color-danger-border);
}

.downloads-error__text {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.search-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
}

.search-box {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  height: 46px;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-1) 0 var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  transition: border-color var(--duration-base) var(--ease-standard), box-shadow var(--duration-base) var(--ease-standard);
}

.search-box:focus-within {
  border-color: var(--color-brand);
  box-shadow: var(--shadow-focus);
}

.search-box > :deep(.icon) {
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
}

.search-box:focus-within > :deep(.icon) {
  color: var(--color-brand-text);
}

.search-box input {
  flex: 1 1 auto;
  min-width: 0;
  height: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--color-text-primary);
  font-size: var(--font-size-14);
}

.search-box input::placeholder {
  color: var(--color-text-tertiary);
}

.search-box input::-webkit-search-cancel-button {
  display: none;
}

.search-clear {
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-control);
  color: var(--color-text-secondary);
}

.search-clear svg {
  width: 14px;
  height: 14px;
}

.sort-button {
  width: 46px;
  height: 46px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  transition: var(--transition-color), transform var(--duration-fast) var(--ease-standard);
}

.sort-button:active {
  transform: scale(0.94);
}

.sort-button svg {
  width: 18px;
  height: 18px;
}

.filter-tabs {
  display: grid;
  /* B5 的「不完整」页签只在有标记时出现（4 ↔ 5 个），auto-fit 让两种数量都等分 */
  grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
  gap: var(--space-1);
  height: 50px;
  margin-top: var(--space-3);
  padding: 2px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
}

.filter-tab {
  min-width: 0;
  min-height: 44px;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
  font-weight: var(--font-weight-medium);
  transition: var(--transition-color), transform var(--duration-fast) var(--ease-standard);
}

.filter-tab:active {
  transform: scale(0.96);
}

.filter-tab[aria-pressed='true'] {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-1);
}

.list-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 44px;
  padding: var(--space-1) 2px 2px;
}

.list-meta__count {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-11);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.text-button {
  min-height: 44px;
  padding: 0 var(--space-1);
  flex: 0 0 auto;
  color: var(--color-brand-text);
  font-size: var(--font-size-11);
  font-weight: var(--font-weight-semibold);
}

.text-button:disabled {
  color: var(--color-text-disabled);
}

.media-list {
  display: grid;
  gap: var(--space-3);
}

.media-group {
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
}

.media-group__toggle {
  width: 100%;
  min-height: 104px;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  text-align: left;
  transition: background-color var(--duration-fast) var(--ease-standard);
}

.media-group__toggle:hover {
  background-color: var(--color-overlay-subtle);
}

.media-group__toggle:active {
  background-color: var(--color-overlay-press);
}

.media-group__poster {
  width: 52px;
  height: 76px;
  flex: 0 0 auto;
  overflow: hidden;
  border-radius: 10px;
  box-shadow: var(--shadow-2);
}

.media-group__poster :deep(.poster-image) {
  width: 100%;
  height: 100%;
}

.media-group__body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
}

.media-group__title-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.media-group__title {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-primary);
  font-size: var(--font-size-15);
  font-weight: var(--font-weight-semibold);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.quality-badge {
  flex: 0 0 auto;
  padding: 1px 5px;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  font-size: 9px;
  line-height: 1.4;
}

.media-group__meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  margin-top: var(--space-1);
  color: var(--color-text-tertiary);
  font-size: 10.5px;
}

.media-group__meta .is-active {
  color: var(--color-brand-text);
}

.media-group__meta .is-failed {
  color: var(--color-danger);
}

.media-group__progress {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.progress-track {
  flex: 1 1 auto;
  height: 3px;
  overflow: hidden;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-track);
}

.progress-track > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--color-brand), var(--color-brand-strong));
  transition: width var(--duration-slow) var(--ease-standard);
}

.media-group__progress small {
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
  font-family: var(--font-family-number);
  font-size: 9.5px;
}

.media-group__chevron {
  width: 30px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
}

.media-group__content {
  padding: 0 var(--space-3) var(--space-3);
  border-top: 1px solid var(--color-divider);
}

.record-section + .record-section {
  margin-top: var(--space-3);
}

.section-head {
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.section-title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--color-text-secondary);
  font-size: var(--font-size-11);
  font-weight: var(--font-weight-semibold);
}

.section-title i {
  width: 6px;
  height: 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-brand);
}

.record-section--failed .section-title i {
  background-color: var(--color-danger);
}

.record-section--completed .section-title i {
  background-color: var(--color-success);
}

.section-count {
  color: var(--color-text-tertiary);
  font-family: var(--font-family-number);
  font-size: 10px;
  font-weight: var(--font-weight-regular);
}

.section-toggle {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  text-align: left;
}

.section-toggle__meta {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--color-text-tertiary);
  font-size: 10px;
}

.section-delete {
  min-height: 44px;
  padding: 0 var(--space-1);
  color: var(--color-danger);
  font-size: 10px;
}

.section-delete:disabled {
  color: var(--color-text-disabled);
}

.download-batch + .download-batch {
  margin-top: var(--space-2);
}

.batch-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  min-height: 28px;
  padding: var(--space-1) 2px var(--space-1);
  color: var(--color-text-tertiary);
  font-size: 9.5px;
}

.batch-badge {
  padding: 2px 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-neutral);
  color: var(--color-text-secondary);
  font-size: 9px;
  font-weight: var(--font-weight-semibold);
}

.batch-quality {
  color: var(--color-text-secondary);
}

.batch-retry {
  min-height: 44px;
  margin-left: auto;
  padding: 0 var(--space-1);
  color: var(--color-danger);
  font-size: 10px;
  font-weight: var(--font-weight-semibold);
}

.batch-retry:disabled {
  color: var(--color-text-disabled);
}

.task-list {
  display: flex;
  flex-direction: column;
}

.completed-more {
  width: 100%;
  min-height: 44px;
  margin-top: var(--space-1);
  border-top: 1px dashed var(--color-border);
  color: var(--color-text-secondary);
  font-size: 10.5px;
}

/* E2：队列 reorder FLIP —— 排序变化时行体平滑位移（200ms） */
.dl-flip-move {
  transition: transform var(--duration-base) var(--ease-standard);
}

.downloads-refreshing {
  padding: var(--space-3);
  text-align: center;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.sheet-list {
  display: flex;
  flex-direction: column;
}

.sheet-list__item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 52px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  text-align: left;
}

.sheet-list__item:disabled {
  color: var(--color-text-disabled);
}

.sheet-list__item--danger {
  color: var(--color-danger);
}

.task-detail {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-bottom: var(--space-3);
}

.task-detail__line {
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.task-detail__line--error {
  color: var(--color-danger);
}

.task-detail__line--warn {
  color: var(--color-warning);
}

/* 功能扩展-10：批量模式按钮 */
.header-batch {
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--color-text-primary);
}

.header-batch svg {
  width: 20px;
  height: 20px;
}

.header-batch[aria-pressed='true'] {
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
}

/* P0-1：离线文件优化提示 */
.optimizing-hint {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  margin-top: var(--space-2);
  border-radius: var(--radius-md);
  background-color: var(--color-brand-soft);
}

.optimizing-hint__text {
  font: var(--text-label);
  color: var(--color-brand-text);
}

.optimizing-hint__spinner {
  flex: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--color-brand-soft);
  border-top-color: var(--color-brand-text);
  animation: optimizing-spin 0.9s linear infinite;
}

@keyframes optimizing-spin {
  to {
    transform: rotate(360deg);
  }
}

/* B6：自动清理提示与撤销台账 */
.cleanup-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  margin-top: var(--space-2);
  border-radius: var(--radius-md);
  background-color: var(--color-info-soft);
}

.cleanup-hint__text {
  flex: 1 1 auto;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.cleanup-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  margin: 0;
  padding: 0;
}

.cleanup-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: 1px solid var(--color-border);
}

.cleanup-item__info {
  min-width: 0;
}

.cleanup-item__title {
  margin: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cleanup-item__meta {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.cleanup-item__warn {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-danger);
}

@media (prefers-reduced-motion: reduce) {
  .optimizing-hint__spinner {
    animation: none;
  }

  .dl-flip-move {
    transition: none;
  }
}

/* 功能扩展-10：批量操作栏 */
.batch-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: var(--layout-tabbar-safe);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--layout-page-padding-x) calc(var(--space-3) + env(safe-area-inset-bottom, 0));
  background-color: var(--color-bg-surface);
  border-top: 1px solid var(--color-border);
  box-shadow: 0 -2px 8px rgba(0, 0, 0, 0.08);
  z-index: calc(var(--z-tabbar) + 1);
}

.batch-bar__controls {
  display: flex;
  gap: var(--space-2);
}

.batch-bar__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.batch-bar__count {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.batch-bar__btn {
  min-height: 44px;
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-md);
  font: var(--text-caption);
  font-weight: 500;
  transition: background-color 0.15s ease;
}

.batch-bar__btn--text {
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border);
}

.batch-bar__btn--text:active {
  background-color: var(--color-bg-hover);
}

.batch-bar__btn--danger {
  background-color: var(--color-danger);
  color: white;
}

.batch-bar__btn--danger:active {
  background-color: var(--color-danger-dark);
}

.batch-bar__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 批量栏进出动画 */
.batch-bar-enter-active,
.batch-bar-leave-active {
  transition: transform 0.25s ease, opacity 0.25s ease;
}

.batch-bar-enter-from,
.batch-bar-leave-to {
  transform: translateY(100%);
  opacity: 0;
}

/* EXT-04：限速展示 */
.downloads-speed {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: var(--space-2) var(--space-3);
  margin-bottom: var(--space-2);
  background-color: var(--color-bg-surface);
  border-radius: var(--radius-md);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.downloads-speed .speed-label {
  color: var(--color-text-secondary);
}

.downloads-speed .speed-value {
  color: var(--color-brand-text);
  font-weight: var(--font-weight-medium);
}
</style>
