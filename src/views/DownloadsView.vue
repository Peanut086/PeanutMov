<script setup lang="ts">
/**
 * 下载页（页面蓝图 §7）
 *
 * 汇总卡 + 状态筛选（Segmented）+ 任务列表 + 全部暂停/继续。
 * 四态：loading 骨架 / empty 引导 / error 汇总区错误卡（列表仍可操作）/ offline 横幅。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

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
  compareCompletedTasks,
  countDownloadRecords,
  downloadBatchLabel,
  downloadRecordGroupKey,
  matchesRecordStatus,
  parseDownloadRecordFilter,
  planCompletionNotices,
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
import { downloadStatusLabel } from '@/shared/downloadLabels';
import { useDebounce } from '@/composables/useDebounce';
import { prefersReducedMotion } from '@/composables/useSpring';

const router = useRouter();
const route = useRoute();
const downloads = useDownloadStore();
const toast = useToast();
const ui = useUiStore();
const { isOffline } = useOnlineStatus();
const { haptic } = useHaptic();

const filter = ref<DownloadRecordFilter>('all');
const searchQuery = ref('');
const sortMode = ref<'recent' | 'title'>('recent');
/**
 * R6｜折叠意图归一（原来四个 Set 顶同一件事）：一份意图一个来源。
 * 键是组键，值是用户显式选定的展开态；没进映射 = 用户没表过态，才走各档默认。
 */
const groupReveal = ref<Map<string, boolean>>(new Map());
const completedReveal = ref<Map<string, boolean>>(new Map());
/**
 * 搜索期的临时压低，键带簇前缀避免两组同键互串。它只影响渲染，不改写上面两份意图，
 * 且搜索词一变就重置——所以每次搜索都从「自动展开」起步，退出搜索回到用户原来放的位置。
 */
const searchSuppressed = ref<Set<string>>(new Set());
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

const detailStatusLabel = computed(() =>
  detailTask.value ? downloadStatusLabel(detailTask.value, { offline: isOffline.value }) : '',
);

/**
 * UI-D-A 命名改动：「下载中」实际筛的是 downloading + queued + paused 三种，改成「进行中」
 * 与汇总卡、组内小节同名；「失败」改成「需处理」，口径等于 `attentionCount`（failed + canceled），
 * 顺带让已取消的任务第一次有了能筛到它的页签。
 */
const FILTER_OPTIONS_BASE: Array<{ value: DownloadRecordFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '需处理' },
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
  const notices = planCompletionNotices(fresh);
  if (notices.length === 0) return;
  haptic('medium');
  for (const notice of notices) {
    // D-F：提示不再只是「说一声」——带得上任务就挂「查看」滚到那一行；
    // 记录在本页已经没了（清过/删过）就退回纯文案，不承诺一个到不了的落点
    const target = notice.taskIds.find((id) => downloads.tasks.some((task) => task.id === id));
    if (!target) {
      toast.success(notice.text);
      continue;
    }
    toast.action(notice.text, { label: '查看', onClick: () => void locateTask(target) }, 'success');
  }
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
/**
 * 页签计数与汇总卡同源（UI-D-A）：数的是全量任务、不受当前页签影响，否则切一个页签
 * 其余数字就跟着变；口径由 `countDownloadRecords` 与列表过滤共用同一个谓词。
 */
const recordCounts = computed(() => countDownloadRecords(downloads.tasks));
/** 可疑记录被删掉/重下完就没了页签，停在上面只剩空列表 → 退回「全部」 */
watch(hasSuspect, (on) => {
  if (!on && filter.value === 'suspect') filter.value = 'all';
});

/** 搜索期是否临时压住了某一簇的某一组 */
function isSearchSuppressed(cluster: 'grp' | 'cmp', key: string): boolean {
  return searchSuppressed.value.has(`${cluster}:${key}`);
}

function toggleSearchSuppress(cluster: 'grp' | 'cmp', key: string): void {
  const mapKey = `${cluster}:${key}`;
  if (searchSuppressed.value.has(mapKey)) searchSuppressed.value.delete(mapKey);
  else searchSuppressed.value.add(mapKey);
}

function isMediaExpanded(group: DownloadRecordGroup): boolean {
  // 搜索期只看临时压低，用户的组意图原样留着（R6：压低 ≠ 改写）
  if (hasQuery.value) return !isSearchSuppressed('grp', group.key);
  const explicit = groupReveal.value.get(group.key);
  if (explicit !== undefined) return explicit;
  return filter.value !== 'all' || group.activeCount > 0 || group.attentionCount > 0;
}

function setMediaExpanded(group: DownloadRecordGroup, expanded: boolean): void {
  groupReveal.value.set(group.key, expanded);
}

function toggleMedia(group: DownloadRecordGroup): void {
  if (hasQuery.value) {
    toggleSearchSuppress('grp', group.key);
    return;
  }
  setMediaExpanded(group, !isMediaExpanded(group));
}

function isCompletedExpanded(group: DownloadRecordGroup): boolean {
  if (hasQuery.value) return !isSearchSuppressed('cmp', group.key);
  const explicit = completedReveal.value.get(group.key);
  if (explicit !== undefined) return explicit;
  // 默认只在「已完成」页签整段铺开：全部页签默认只露两集，避免长列表顶掉进行中
  return filter.value === 'completed';
}

function setCompletedExpanded(group: DownloadRecordGroup, expanded: boolean): void {
  completedReveal.value.set(group.key, expanded);
}

function toggleCompleted(group: DownloadRecordGroup): void {
  if (hasQuery.value) {
    toggleSearchSuppress('cmp', group.key);
    return;
  }
  setCompletedExpanded(group, !isCompletedExpanded(group));
}

/**
 * 折叠时预览哪两集：设计稿要的是「最近完成的两集」，不是集号最大的两集（`slice(-2)`）。
 * 选出来仍按集号升序渲染，收起态与展开态的先后顺序不分成两套。
 */
function completedPreview(group: DownloadRecordGroup): DownloadTask[] {
  if (isCompletedExpanded(group)) return group.completedTasks;
  const recency = (task: DownloadTask): number => task.completedAt ?? task.updatedAt ?? task.createdAt;
  const latest = [...group.completedTasks].sort((a, b) => {
    const span = recency(b) - recency(a);
    // 同一时刻完成（老记录没有 completedAt）退回集号大者优先，保持可重现
    return span !== 0 ? span : (b.episodeNumber ?? 0) - (a.episodeNumber ?? 0);
  }).slice(0, 2);
  return latest.sort(compareCompletedTasks);
}

function completedRemaining(group: DownloadRecordGroup): number {
  return isCompletedExpanded(group) ? 0 : Math.max(0, group.completedTasks.length - 2);
}

/**
 * D-F｜把一个任务滚到眼前（`?taskId=` 与完成提示的「查看」共用一条路）
 *
 * 行锚点是 `DownloadItem` 自己挂的 `data-task-row`，但这里的 id 来自路由参数、外部可控——
 * 所以不拿它拼 CSS 选择器，改成遍历已渲染的行比对属性。
 *
 * 两道折叠都得先解：组收起时那一行在 `v-show` 的容器里（滚不动），已完成整段收起时只渲染
 * 最近两集（那一行压根不在 DOM 里）。
 */
const LOCATE_FLASH_MS = 1600;
const locatedId = ref<string | null>(null);
let locateTimer: ReturnType<typeof setTimeout> | null = null;

function findTaskRow(taskId: string): Element | null {
  for (const row of document.querySelectorAll('[data-task-row]')) {
    if (row.getAttribute('data-task-row') === taskId) return row;
  }
  return null;
}

async function locateTask(taskId: string): Promise<void> {
  const task = downloads.tasks.find((item) => item.id === taskId);
  if (!task) return;
  // 任务不在当前页签的口径里就先放宽：定位优先于筛选，否则「查看」点了像没生效
  if (!matchesRecordStatus(task, filter.value)) filter.value = 'all';
  const key = downloadRecordGroupKey(task);
  const group = mediaGroups.value.find((item) => item.key === key);
  if (!group) return;
  searchSuppressed.value.delete(`grp:${key}`);
  searchSuppressed.value.delete(`cmp:${key}`);
  setMediaExpanded(group, true);
  if (task.status === 'completed') setCompletedExpanded(group, true);
  await nextTick();
  const row = findTaskRow(taskId);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  locatedId.value = taskId;
  if (locateTimer !== null) clearTimeout(locateTimer);
  locateTimer = setTimeout(() => {
    locatedId.value = null;
    locateTimer = null;
  }, LOCATE_FLASH_MS);
}

/**
 * 入口联动：`?filter=` 决定落在哪个页签，`?taskId=` 决定滚到哪一行。
 *
 * 两件事都排在数据到手之后——列表还没载入就筛，首帧会先铺一遍全量再收起；而「不完整」
 * 是有货才出现的页签，没货时按参数切过去只剩一张空列表。
 */
async function applyRouteEntry(): Promise<void> {
  const wanted = parseDownloadRecordFilter(route.query.filter);
  if (wanted && (wanted !== 'suspect' || hasSuspect.value)) filter.value = wanted;
  const taskId = typeof route.query.taskId === 'string' ? route.query.taskId : '';
  if (taskId) await locateTask(taskId);
}

/**
 * R1｜计数单位：组里有集号就说「集」，单片/电影那类 episodeNumber 为 null 的记录仍说「项」。
 * 设计稿把「已下载 5 项」改成「5 集」是为了消掉同页混用，不是为了统一而把电影说成一集。
 */
function unitOf(group: DownloadRecordGroup): '集' | '项' {
  const batches = [...group.activeBatches, ...group.attentionBatches];
  const numbered = group.completedTasks.some((task) => task.episodeNumber !== null)
    || batches.some((batch) => batch.tasks.some((task) => task.episodeNumber !== null));
  return numbered ? '集' : '项';
}

/** R3｜禁用态自带原因：按钮还留着，但要点明白为什么点不动 */
const completedToggleTitle = computed(() => {
  if (hasQuery.value) return '搜索期已自动展开所有已完成记录，清除搜索后可用';
  if (!mediaGroups.value.some((group) => group.completedTasks.length > 0)) return '当前筛选下没有已完成的下载';
  return '一次展开或收起所有内容的已完成记录';
});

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
}

/**
 * 搜索期的临时压低是一次性的：查询词一变（含清空）就重来，每组回到「自动展开」。
 * 挂在这里而不是 clearSearch 里，是因为返回键、清空按钮、失焦都可能改词——漏一条
 * 就会让上一轮搜索手动折叠的组，在新搜索里仍然是折叠的，读起来像搜索没生效。
 */
watch(searchQuery, () => {
  searchSuppressed.value.clear();
});

function resetResults(): void {
  if (hasQuery.value) clearSearch();
  else filter.value = 'all';
}

/** 空态的第二条路：词留着但页签收回「全部」，用来区分「搜不到」和「被筛走了」 */
function relaxToAll(): void {
  filter.value = 'all';
}

/**
 * R9｜空态回显当前生效的页签与搜索词。原句一字不动，只在前面补上下文：
 * 「该状态下没有任务」单独看是读不出「哪个状态」的，用户只能靠页签高亮反推。
 */
const filterLabel = computed(
  () => FILTER_OPTIONS.value.find((option) => option.value === filter.value)?.label ?? '全部',
);

const filteredEmptyDescription = computed(() => (hasQuery.value
  ? `已筛「${filterLabel.value}」· 没有匹配“${searchQuery.value.trim()}”的剧名、集数或批次。`
  : `已筛「${filterLabel.value}」，该状态下没有任务。切换到「全部」查看其它下载记录。`));

/** R3｜坏消息自带可带走的凭据：错误码一直在 store 里，只是从没上过屏 */
async function copyErrorCode(): Promise<void> {
  const error = downloads.error;
  if (!error) return;
  const text = [
    `code=${error.code}`,
    `message=${error.message}`,
    `detail=${error.detail ?? ''}`,
    `http=${error.httpStatus ?? ''}`,
  ].join('\n');
  // 非安全上下文里 `navigator.clipboard` 是 undefined：`?.` 会把表达式短路成 undefined
  // 而不抛错，于是报「已复制」却什么都没写。缺剪贴板要和写入被拒一样退到可见文案。
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    toast.info(text);
    return;
  }
  try {
    await clipboard.writeText(text);
    toast.success('已复制错误码');
  } catch {
    toast.info(text);
  }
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

/**
 * R7｜删除先报账的三条读数。口径说明：
 * - 释放量只算「现在真的占着盘」的字节：完成项按总大小（与组头 `sizeBytes` 同一把尺），
 *   未完成项按已落盘部分——报总大小会把没下完的高估成整集，报 0 又低估了断点文件。
 * - 「无本地文件」= 既没有路径也没有 blob，且一个字节都没落盘：这类删掉只是清记录，
 *   不释放空间，混在「释放约 X」里就是假账。
 */
function onDiskBytesOf(task: DownloadTask): number {
  return task.status === 'completed' ? task.totalBytes ?? task.downloadedBytes : task.downloadedBytes;
}

const selectedTasks = computed(() => downloads.tasks.filter((task) => selectedIds.value.has(task.id)));
const selectedReleaseBytes = computed(() =>
  selectedTasks.value.reduce((sum, task) => sum + onDiskBytesOf(task), 0),
);
const selectedPartialCount = computed(
  () => selectedTasks.value.filter((task) => task.status !== 'completed').length,
);
const selectedFilelessCount = computed(() => selectedTasks.value.filter(
  (task) => !task.filePath && !task.blobKey && onDiskBytesOf(task) === 0,
).length);

/** 批量栏的账：R1 一个数一个口径，「已选」是项数、「释放约」是字节 */
const batchBarText = computed(() => (selectedCount.value === 0
  ? '已选 0 项 · 先勾选要删除的任务'
  : `已选 ${selectedCount.value} 项 · 删除后释放约 ${formatBytes(selectedReleaseBytes.value)}`));
const batchDeleteTitle = computed(() => (batchOperating.value
  ? '批量操作进行中，请稍候'
  : canBatchDelete.value
    ? ''
    : '先勾选要删除的任务'));

const downloadingCount = computed(() => downloads.tasks.filter((t) => t.status === 'downloading').length);
const manualPausedCount = computed(() => downloads.tasks
  .filter((task) => task.status === 'paused' && task.pausedBy === 'user').length);

/** R7｜一句话说清释放量：一个字节都不省的时候不许写「释放约 0 MB」 */
function releasePhrase(bytes: number): string {
  return bytes > 0 ? `释放约 ${formatBytes(bytes)}` : '不释放存储空间';
}

/** D-E：操作面板两项破坏性动作的账，口径与批量栏、组头「已完成部分」同一把尺 */
const completedReleaseBytes = computed(() => downloads.tasks
  .filter((task) => task.status === 'completed')
  .reduce((sum, task) => sum + onDiskBytesOf(task), 0));
/** 只认 `failed` 一个状态：页签「需处理」含已取消，但 `clearFailed` 只删 failed，混用会多报（R1） */
const failedTasks = computed(() => downloads.tasks.filter((task) => task.status === 'failed'));
const failedReleaseBytes = computed(() => failedTasks.value
  .reduce((sum, task) => sum + onDiskBytesOf(task), 0));
/**
 * D-E｜操作面板每项的行内副文案（草稿口径：触屏上没有 title，数量/释放量/置灰原因全部上屏）。
 */
const pauseAllHint = computed(() => (activeDownloading.value
  ? `${downloadingCount.value} 个在飞`
  : '当前没有下载中的任务'));
const resumeAllHint = computed(() => (hasPaused.value
  ? `${recordCounts.value.paused} 个已暂停${manualPausedCount.value ? `（含 ${manualPausedCount.value} 个手动）` : ''}`
  : '当前没有已暂停的任务'));
const clearCompletedHint = computed(() => (recordCounts.value.completed === 0
  ? '没有已完成的记录'
  : `${recordCounts.value.completed} 条 · ${releasePhrase(completedReleaseBytes.value)}`));
const clearFailedHint = computed(() => (failedTasks.value.length === 0
  ? '没有失败任务'
  : `${failedTasks.value.length} 个 · ${releasePhrase(failedReleaseBytes.value)}`));

/** P0-1：离线文件后台优化（.ts → .mp4）状态 */
const optimizing = ref<OfflineOptimizeSnapshot>(getOfflineOptimizeState());
const optimizingText = computed(() => {
  const s = optimizing.value;
  const base = `正在优化离线文件 ${s.done + 1}/${s.total}`;
  return s.percent > 0 ? `${base} · ${Math.round(s.percent * 100)}%` : base;
});
/**
 * 设计稿要求「正在优化」把代价说清（会不会抢带宽、能不能暂停）。这里只写
 * `offlineRemuxMigration` 里已成立的事实：每次转封装前重新确认队列空闲、串行一个；
 * 它没有暂停入口，就不能按稿子的示意文案写「可暂停」。
 */
const optimizingCost = '只在下载队列空闲时进行 · 不可手动暂停';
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
/**
 * D-E：撤销成功后这条记录在服务侧就没了——行直接消失看着像「撤销没生效」。
 * 留行只到本轮打开台账为止，台账真值的主人仍是 `autoCleanupService`：重开面板按真值显示。
 */
const restoredEntries = ref<CleanupUndoEntry[]>([]);
const cleanupRows = computed(() => [
  ...restoredEntries.value.map((entry) => ({ entry, restored: true })),
  ...cleanedEntries.value.map((entry) => ({ entry, restored: false })),
]);

watch(cleanupSheetOpen, (open) => {
  if (!open) restoredEntries.value = [];
});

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
    const snapshot = cleanedEntries.value.find((item) => item.taskId === taskId) ?? null;
    await restoreCleaned(taskId);
    // 先留行再刷新：`loadCleanedEntries()` 会把这条从台账刷掉，不留行就等于「按一下什么都没了」
    if (snapshot) restoredEntries.value = [...restoredEntries.value, snapshot];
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
  if (locateTimer !== null) {
    clearTimeout(locateTimer);
    locateTimer = null;
  }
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
  // D-F：带参数进来才落到指定页签/行；不带参数时这一步什么都不做
  await applyRouteEntry();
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
  // R7｜确认框先报账：范围（几项）+ 后果（释放多少、几项未下完、几项根本没有本地文件）
  const scope = [`将删除 ${selectedCount.value} 个任务`];
  if (selectedReleaseBytes.value > 0) scope.push(`预计释放约 ${formatBytes(selectedReleaseBytes.value)}`);
  else scope.push('不释放存储空间');
  if (selectedPartialCount.value > 0) scope.push(`${selectedPartialCount.value} 个未下完，删掉需重新下载`);
  if (selectedFilelessCount.value > 0) scope.push(`${selectedFilelessCount.value} 个没有本地文件`);
  const ok = await ui.confirm({
    title: `删除 ${selectedCount.value} 个任务？`,
    message: `${scope.join('；')}。此操作不可撤销。`,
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
  const groupBytes = tasks.reduce((sum, task) => sum + onDiskBytesOf(task), 0);
  const ok = await ui.confirm({
    title: `删除《${group.title}》的已完成任务？`,
    message: `将删除 ${tasks.length} 个任务与本地文件 · ${releasePhrase(groupBytes)}。此操作不可撤销。`,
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
  const failedCount = failedTasks.value.length;
  if (failedCount === 0) {
    toast.info('没有失败的任务');
    return;
  }
  const ok = await ui.confirm({
    title: `清理 ${failedCount} 个失败任务？`,
    message: `${failedCount} 项失败记录与其残留文件 · ${releasePhrase(failedReleaseBytes.value)}。此操作不可撤销。`,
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
  // D-E：刷新是操作面板里的一项，跑完面板仍开着会让人以为「没点上」——先收起再取数
  menuOpen.value = false;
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
    title: `清除 ${recordCounts.value.completed} 条已完成记录？`,
    message: `将删除已完成任务的记录与本地文件 · ${releasePhrase(completedReleaseBytes.value)}。观看进度从未删除，此操作不可撤销。`,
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
    title: `删除「${task.title}${task.episodeNumber !== null ? ` 第 ${task.episodeNumber} 集` : ''}」？`,
    message: `将删除它的本地文件与记录 · ${releasePhrase(onDiskBytesOf(task))}。观看进度从未删除，此操作不可撤销。`,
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

/** D-E：限速 / 仅 Wi-Fi / 队列上限全在设置页，本页读数受它们影响，原先没有桥 */
function goDownloadSettings(): void {
  menuOpen.value = false;
  void router.push('/settings');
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
    <div class="downloads-body" :class="{ 'downloads-body--batch': batchMode && !isEmpty }" data-scroll="page">
      <!-- R9｜离线横幅原来只有一句「可正常播放」，读完不知道下一步：补一个直达已完成的出口 -->
      <OfflineBanner v-if="isOffline" text="离线模式，已完成内容可正常播放">
        <template v-slot:action>
          <button v-if="filter !== 'completed'" class="banner-action" type="button" @click="filter = 'completed'">
            只看已完成
          </button>
        </template>
      </OfflineBanner>

      <!-- B2③：可用空间低于入队水位时，「点了下载却没动」需要一个当场可见的解释。
           放在状态分支之前：空列表（记录一条都没落上）才是最需要这句话的一态。
           R3 对称面：这句是「提示 + 出口」，不能占错误卡的皮——同屏真有错误时两级要分得开。 -->
      <div v-if="storageTight" class="downloads-note" role="status" data-test="storage-tight-hint">
        <span class="downloads-note__text">{{ storageTightText }}</span>
        <button class="btn btn--secondary btn--sm" type="button" @click="clearCompleted">清理已完成</button>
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
          <!-- R3｜不可重试的错误不给「重试」键，免得按下去只是把同一句话再弹一遍 -->
          <button
            v-if="downloads.error.retryable"
            class="btn btn--secondary btn--sm"
            type="button"
            @click="refresh"
          >
            重试
          </button>
          <button class="btn btn--secondary btn--sm" type="button" @click="copyErrorCode">复制错误码</button>
        </div>

        <DownloadSummary
          class="state-enter"
          :summary="downloads.summary"
          :counts="recordCounts"
          :media-count="allMediaCount"
          :storage-label="storageSize"
          :celebrate="celebrateSummary"
        />

        <div v-if="optimizing.active" class="optimizing-hint" role="status">
          <span class="optimizing-hint__spinner" aria-hidden="true" />
          <span class="optimizing-hint__text">{{ optimizingText }}</span>
          <span class="optimizing-hint__cost">{{ optimizingCost }}</span>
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
            {{ option.label }}<small>{{ recordCounts[option.value] }}</small>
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
            :title="completedToggleTitle"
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
              :aria-label="`${group.title} 下载记录，点按${isMediaExpanded(group) ? '折叠' : '展开'}`"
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
                  <span>已下载 {{ group.completedCount }} {{ unitOf(group) }}</span>
                  <span v-if="group.activeCount > 0" class="is-active">{{ group.activeCount }} {{ unitOf(group) }}进行中</span>
                  <span v-if="group.attentionCount > 0" class="is-failed">{{ group.attentionCount }} {{ unitOf(group) }}待处理</span>
                </span>
                <span class="media-group__progress">
                  <span class="progress-track">
                    <span :style="{ '--p': Math.round(group.progress * 100) / 100 }" />
                  </span>
                  <small>按{{ unitOf(group) }} {{ group.completedCount }}/{{ group.totalCount }} · <span class="tail">已完成部分</span> {{ formatBytes(group.sizeBytes) }}</small>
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
                      :located="task.id === locatedId"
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
                      :title="batchOperating ? '批量操作进行中，请稍候' : `重试本批 ${batch.tasks.filter((task) => task.status === 'failed').length} 个失败任务`"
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
                      :located="task.id === locatedId"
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
                    :aria-label="`已完成 ${group.completedTasks.length} ${unitOf(group)}，点按${isCompletedExpanded(group) ? '折叠' : '展开'}`"
                    :aria-controls="`completed-${group.key}`"
                    @click="toggleCompleted(group)"
                  >
                    <span class="section-title">
                      <i></i>已完成
                      <span class="section-count">{{ group.completedTasks.length }} {{ unitOf(group) }}</span>
                    </span>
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
                      :located="task.id === locatedId"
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
                    展开其余 {{ completedRemaining(group) }} {{ unitOf(group) }}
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
          :description="filteredEmptyDescription"
          :action-text="hasQuery ? '清除搜索' : '查看全部'"
          :secondary-action-text="hasQuery ? '放宽到「全部」' : ''"
          @action="resetResults"
          @secondary-action="relaxToAll"
        />

        <p v-if="refreshing" class="downloads-refreshing">正在刷新…</p>
      </template>
    </div>
    </PullToRefresh>

    <BottomSheet v-model="menuOpen" title="下载操作">
      <!-- D-E：破坏性两项带数量与释放量（R7）；无可操作对象时置灰并把原因写成行内副文案——
           触屏上没有 title，原先是点完才弹「没有失败的任务」；限速/仅 Wi-Fi/队列上限全在设置页，补一条桥 -->
      <ul class="sheet-list sheet-list--ops">
        <li>
          <button class="sheet-list__item" type="button" :disabled="!activeDownloading" @click="pauseAll">
            全部暂停<small>{{ pauseAllHint }}</small>
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" :disabled="!hasPaused" @click="resumeAll">
            全部继续<small>{{ resumeAllHint }}</small>
          </button>
        </li>
        <li>
          <button
            class="sheet-list__item sheet-list__item--danger"
            type="button"
            :disabled="recordCounts.completed === 0"
            @click="clearCompleted"
          >清除已完成记录<small>{{ clearCompletedHint }}</small></button>
        </li>
        <li>
          <button
            class="sheet-list__item sheet-list__item--danger"
            type="button"
            :disabled="!hasFailed"
            @click="clearFailed"
          >清理失败任务<small>{{ clearFailedHint }}</small></button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="refresh">
            刷新<small>重算占用与水位</small>
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="goDownloadSettings">
            下载设置<small>限速 / 仅 Wi-Fi / 队列</small>
          </button>
        </li>
      </ul>
    </BottomSheet>

    <BottomSheet v-model="detailOpen" :title="detailTask?.title ?? '任务'">
      <div v-if="detailTask" class="task-detail">
        <p class="task-detail__line">
          集号：{{ detailTask.episodeNumber !== null ? `第 ${detailTask.episodeNumber} 集` : '单片' }}
        </p>
        <p class="task-detail__line">状态：{{ detailStatusLabel }}</p>
        <!-- D-E：详情里原先只有错误原文——一句用户读不懂、又拄不走的技术文案。
             错误码/重试余量/线路是能被处置的字段（都在任务上，只是从未上屏），错误原文降为二级 -->
        <p v-if="detailTask.errorCode" class="task-detail__line task-detail__line--code" data-test="detail-error-code">
          错误码：{{ detailTask.errorCode }}
        </p>
        <p v-if="detailTask.status !== 'completed'" class="task-detail__line">
          重试：{{ detailTask.retries }}/{{ detailTask.maxRetries }} 次
        </p>
        <p class="task-detail__line">线路：{{ detailTask.lineId || '未记录' }}</p>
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
        <li
          v-for="row in cleanupRows"
          :key="row.entry.taskId"
          class="cleanup-item"
          :class="{ 'cleanup-item--restored': row.restored }"
        >
          <div class="cleanup-item__info">
            <p class="cleanup-item__title">{{ row.entry.title }}</p>
            <p class="cleanup-item__meta">
              {{ row.entry.episodeTitle || `第 ${row.entry.input.episodeNumber ?? '?'} 集` }}
              · 看完于 {{ formatRelativeTime(row.entry.finishedAt) }}
              · 清理于 {{ formatRelativeTime(row.entry.removedAt) }}
            </p>
            <p v-if="row.restored" class="cleanup-item__done" data-test="cleanup-restored">已撤销 · 已重新排队</p>
            <p v-else-if="!row.entry.fileDeleted" class="cleanup-item__warn">文件未能删除，仅清理了任务记录</p>
          </div>
          <button
            class="btn btn--secondary btn--sm"
            type="button"
            :disabled="row.restored || cleanupBusyId !== null"
            @click="restoreCleanedTask(row.entry.taskId)"
          >
            {{ row.restored ? '已撤销' : cleanupBusyId === row.entry.taskId ? '入队中…' : '撤销' }}
          </button>
        </li>
      </ul>
      <p class="sheet-hint">撤销是把这一集重新加入下载队列（会再次消耗流量）。记录保留 7 天，过期后需自行重新下载；观看进度从未删除。本轮已撤销的集会留在上面供核对，关掉面板后按台账实际记录显示。</p>
    </BottomSheet>

    <!-- 功能扩展-10：批量操作栏 -->
    <Transition name="batch-bar">
      <div v-if="batchMode && !isEmpty" class="batch-bar" role="toolbar" aria-label="批量操作">
        <div class="batch-bar__controls">
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="selectAll">全选</button>
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="deselectAll">取消全选</button>
          <button class="batch-bar__btn batch-bar__btn--text" type="button" @click="invertSelection">反选</button>
        </div>
        <div class="batch-bar__actions">
          <span class="batch-bar__count" aria-live="polite">{{ batchBarText }}</span>
          <button
            class="batch-bar__btn batch-bar__btn--danger"
            type="button"
            :disabled="!canBatchDelete || batchOperating"
            :title="batchDeleteTitle"
            :aria-label="batchDeleteTitle ? undefined : '删除已选任务'"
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
  width: var(--touch-min);
  height: var(--touch-min);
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

/* D-D②：批量栏是 `position: fixed` 浮在标签栏上方，滚动到底时最后一条记录会被它压住，
   所以按栏的实际高度（两行 44 + 行距 8 + 上下内距 24 + 描边）补一条等高留白 */
.downloads-body--batch {
  padding-bottom: calc(var(--layout-tabbar-safe) + 121px);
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

/* R3｜错误级独占 `.downloads-error` 的红：同一屏既有「读盘失败」又有「空间紧张」时，
   两级要一眼分得开。状态行沿用 `.cleanup-hint` 那套 info 底，不再借错误的皮。 */
.downloads-note {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-info-soft);
}

.downloads-note__text {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-caption);
  color: var(--color-text-primary);
}

/* 离线横幅里的下一步：32 高的条里只放得下紧凑文字按钮，靠 padding 撑出可点面积 */
.banner-action {
  flex: 0 0 auto;
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background-color: var(--color-bg-elevated);
  color: var(--color-info);
  font: var(--text-label);
  cursor: pointer;
}

.banner-action:active {
  opacity: 0.72;
}

.optimizing-hint__cost {
  flex: 0 0 auto;
  margin-left: auto;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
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
  width: var(--touch-min);
  height: var(--touch-min);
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

/* UI-D-A：等分整条 → 独立胶囊 + 常驻计数（计数用例号字体，与数字读法一致） */
.filter-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-top: var(--space-3);
}

.filter-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background-color: var(--color-bg-surface);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-11);
  font-weight: var(--font-weight-medium);
  white-space: nowrap;
  transition: var(--transition-color), transform var(--duration-fast) var(--ease-standard);
}

/* 视觉 26px，触达热区按设计口径用 ::after 撑到 44px；.filter-tab 因此不能设 overflow: hidden */
.filter-tab::after {
  content: "";
  position: absolute;
  top: 50%;
  right: 0;
  left: 0;
  height: var(--touch-min);
  transform: translateY(-50%);
}

.filter-tab small {
  margin-left: 3px;
  font-family: var(--font-family-number);
  opacity: 0.8;
}

.filter-tab:hover {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

.filter-tab:focus-visible {
  outline: none;
  box-shadow: var(--shadow-focus);
}

.filter-tab:active {
  transform: scale(0.96);
}

.filter-tab[aria-pressed='true'] {
  border-color: var(--color-border-strong);
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
  box-shadow: none;
}

.list-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: var(--touch-min);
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
  min-height: var(--touch-min);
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
  border-radius: var(--radius-md);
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
  font-size: var(--font-size-10);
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

/* 进度走 scaleX 而非 width：合成层动画，逐 tick 不触发布局（与播放器 HUD 进度条同一口径） */
.progress-track > span {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--color-brand), var(--color-brand-strong));
  transform-origin: 0 50%;
  transform: scaleX(var(--p, 0));
  transition: transform var(--duration-slow) var(--ease-standard);
}

.media-group__progress small {
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
  font-family: var(--font-family-number);
  font-size: var(--font-size-10);
}

/* R1｜进度读数带口径后比原来长一截，窄屏先让「已完成部分」四个字让位（设计稿的手机形态也只留数字），
   读数不能让进度条被挤到看不见，所以条子有个下限宽度。 */
.media-group__progress .progress-track {
  min-width: 24px;
}

@media (max-width: 380px) {
  .media-group__progress .tail {
    display: none;
  }
}

.media-group__chevron {
  width: 30px;
  height: var(--touch-min);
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
  min-height: var(--touch-min);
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
  font-size: var(--font-size-10);
  font-weight: var(--font-weight-regular);
}

.section-toggle {
  flex: 1 1 auto;
  min-width: 0;
  min-height: var(--touch-min);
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
  font-size: var(--font-size-10);
}

.section-delete {
  min-height: var(--touch-min);
  padding: 0 var(--space-1);
  color: var(--color-danger);
  font-size: var(--font-size-10);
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
  font-size: var(--font-size-10);
}

.batch-badge {
  padding: 2px 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-neutral);
  color: var(--color-text-secondary);
  font-size: var(--font-size-10);
  font-weight: var(--font-weight-semibold);
}

.batch-quality {
  color: var(--color-text-secondary);
}

.batch-retry {
  min-height: var(--touch-min);
  margin-left: auto;
  padding: 0 var(--space-1);
  color: var(--color-danger);
  font-size: var(--font-size-10);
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
  min-height: var(--touch-min);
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

/* D-E：操作项副文案靠右自成一档；置灰时仍要读得出原因 */
.sheet-list--ops .sheet-list__item small {
  margin-left: auto;
  padding-left: var(--space-2);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  font-weight: 400;
  text-align: right;
}

.sheet-list--ops .sheet-list__item:disabled small {
  color: var(--color-text-disabled);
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
  /* D-E：错误原文降为二级——能拿去处置的是错误码，原文只是线索 */
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.task-detail__line--code {
  color: var(--color-danger);
  font-family: var(--font-family-number);
}

.task-detail__line--warn {
  color: var(--color-warning);
}

/* 功能扩展-10：批量模式按钮 */
.header-batch {
  width: var(--touch-min);
  height: var(--touch-min);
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
  border-radius: var(--radius-full);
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

/* D-E：撤销后的行是已成事实，不是待处置项——标成成功态并把键关成读状态 */
.cleanup-item--restored {
  border-color: var(--color-success);
}

.cleanup-item__done {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-success);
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
  box-shadow: var(--shadow-bar-top);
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
  min-height: var(--touch-min);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-md);
  font: var(--text-caption);
  font-weight: 500;
  transition: var(--transition-color), filter var(--duration-fast) var(--ease-standard);
}

.batch-bar__btn--text {
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border);
}

.batch-bar__btn--text:active {
  background-color: var(--color-bg-pressed);
}

.batch-bar__btn--danger {
  background-color: var(--color-danger);
  /* 白字压在 --color-danger(#fb7185) 上只有 2.67:1，换品牌墨色档是 7.11:1；浅色档本就是白字 */
  color: var(--color-text-on-brand);
}

/* 原写法引用的 --color-danger-dark 从未声明，:active 整条落空；实色按钮的按压反馈按 global.css 的 filter 口径 */
.batch-bar__btn--danger:active {
  filter: brightness(0.94);
}

.batch-bar__btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 批量栏进出动画 */
.batch-bar-enter-active,
.batch-bar-leave-active {
  transition: var(--transition-transform), var(--transition-opacity);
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
