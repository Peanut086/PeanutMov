/**
 * 批量下载与容量裁决（EXT-04 / FR-61 / D-05）
 *
 * 设计要点：
 * - **状态机不动**：`DownloadQueue` 的并发/重试/状态流转保持原样，容量是服务层策略，
 *   在这里做"入队前裁决"，队列只负责执行；
 * - 单次批量上限 50、队列非终态任务上限默认 200（`settings.download.maxQueueTasks` 可调）；
 * - 超容量集进入 `rejected`（`E_INVALID_STATE` + "队列已满(n)"），**不整批失败**（AC-144）；
 * - 批内重试只挑 `failed`（`canceled` 不参与），按集号升序（AC-145）。
 */
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { DOWNLOAD_BATCH_MAX, DOWNLOAD_QUEUE_MAX } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { isSuspectTask, onDiskBytesOf } from '@/shared/downloadIntegrity';
// P3-3：作品身份口径与搜索归组（P1-7）共用同一套根标题/季号判定
import { showIdentityOf } from '@/services/searchAggregate';
import type { DownloadSettings, DownloadTask } from '@/types';

/** 非终态 = 仍占用队列容量的任务（completed / canceled 之外） */
const TERMINAL_STATUSES: ReadonlySet<DownloadTask['status']> = new Set(['completed', 'canceled']);

export interface BatchQueueState {
  before: number;
  after: number;
  capacity: number;
  full: boolean;
}

export interface BatchProgress {
  total: number;
  completed: number;
  failed: number;
  active: number;
  canceled: number;
}

/** `batch_${ts}_${rand}`（API-16 §3.1.2 缺省格式） */
export function createBatchId(now: number = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `batch_${now}_${rand}`;
}

/** 单次批量上限校验（超限抛 E_INVALID_INPUT） */
export function assertBatchSize(count: number): void {
  if (count <= 0 || count > DOWNLOAD_BATCH_MAX) {
    throw new AppError('E_INVALID_INPUT', `单次批量需为 1~${DOWNLOAD_BATCH_MAX} 集`);
  }
}

/** 队列上限：设置值优先；非法值回落默认 200 */
export function resolveQueueCapacity(settings: Pick<DownloadSettings, 'maxQueueTasks'> | null | undefined): number {
  const value = settings?.maxQueueTasks;
  return value === 50 || value === 100 || value === 200 || value === 500 ? value : DOWNLOAD_QUEUE_MAX;
}

/** 当前占用队列容量的任务数（非终态） */
export async function countOccupied(all?: DownloadTask[]): Promise<number> {
  const rows = all ?? (await downloadRepo.listAll());
  return rows.reduce((count, task) => (TERMINAL_STATUSES.has(task.status) ? count : count + 1), 0);
}

/** 按 batchId 取批内任务（按集号升序，集号缺失排后） */
export async function tasksOfBatch(batchId: string, all?: DownloadTask[]): Promise<DownloadTask[]> {
  const rows = all ?? (await downloadRepo.listAll());
  return rows
    .filter((task) => task.batchId === batchId)
    .sort((a, b) => {
      const left = a.episodeNumber ?? Number.MAX_SAFE_INTEGER;
      const right = b.episodeNumber ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
      return a.createdAt - b.createdAt;
    });
}

/** 批内可重试项：仅 failed，按集号升序（AC-145） */
export function selectRetryable(tasks: DownloadTask[]): DownloadTask[] {
  return tasks
    .filter((task) => task.status === 'failed')
    .sort((a, b) => {
      const left = a.episodeNumber ?? Number.MAX_SAFE_INTEGER;
      const right = b.episodeNumber ?? Number.MAX_SAFE_INTEGER;
      if (left !== right) return left - right;
      return a.createdAt - b.createdAt;
    });
}

/** 批内可清理项：仅 completed（"删除本批已完成"） */
export function selectCompleted(tasks: DownloadTask[]): DownloadTask[] {
  return tasks.filter((task) => task.status === 'completed');
}

/** 批次进度汇总（UI「已完成 n/总数」） */
export function summarizeBatch(tasks: DownloadTask[]): BatchProgress {
  let completed = 0;
  let failed = 0;
  let active = 0;
  let canceled = 0;
  for (const task of tasks) {
    switch (task.status) {
      case 'completed':
        completed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'canceled':
        canceled += 1;
        break;
      default:
        active += 1;
    }
  }
  return { total: tasks.length, completed, failed, active, canceled };
}

export interface CompletedMediaGroup {
  mediaId: string;
  label: string;
  tasks: DownloadTask[];
}

export type DownloadRecordFilter = 'all' | 'active' | 'completed' | 'failed' | 'suspect';
export type DownloadRecordSort = 'recent' | 'title';

/**
 * `?filter=` 接受的词表（D-F）。
 *
 * 页签的档位会随「不完整」有没有货而增减（`FILTER_OPTIONS`），参数词表却是固定的五档——
 * 两处都从 `DownloadRecordFilter` 这一个类型出发，不再各抄一份字符串。
 */
export const DOWNLOAD_RECORD_FILTER_VALUES: readonly DownloadRecordFilter[] = [
  'all',
  'active',
  'completed',
  'failed',
  'suspect',
];

/** 路由参数解析：认得回来的值，不认得就什么也不改（不能因为一个错参数把列表筛空） */
export function parseDownloadRecordFilter(raw: unknown): DownloadRecordFilter | null {
  if (typeof raw !== 'string') return null;
  return (DOWNLOAD_RECORD_FILTER_VALUES as readonly string[]).includes(raw)
    ? (raw as DownloadRecordFilter)
    : null;
}

export interface DownloadRecordBatch {
  key: string;
  batchId: string;
  label: string;
  range: string;
  quality: string;
  createdAt: number;
  tasks: DownloadTask[];
}

export interface DownloadRecordGroup {
  key: string;
  mediaId: string;
  title: string;
  posterUrl: string | null;
  quality: string;
  totalCount: number;
  visibleCount: number;
  completedCount: number;
  activeCount: number;
  attentionCount: number;
  progress: number;
  sizeBytes: number;
  lastActivity: number;
  activeBatches: DownloadRecordBatch[];
  attentionBatches: DownloadRecordBatch[];
  completedTasks: DownloadTask[];
}

export interface DownloadRecordOptions {
  filter?: DownloadRecordFilter;
  query?: string;
  sort?: DownloadRecordSort;
  now?: number;
}

/** 一条批次完成提示：文案 + 这一条覆盖到的任务（D-F 的「查看」据此滚到行） */
export interface CompletionNotice {
  text: string;
  taskIds: string[];
}

function compareDownloadText(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true });
}

/** 已完成任务的组内排序口径（集号升序，无集号退到完成时间）——视图侧算「最近两集」预览时复用同一把尺 */
export function compareCompletedTasks(a: DownloadTask, b: DownloadTask): number {
  const left = a.episodeNumber ?? Number.MAX_SAFE_INTEGER;
  const right = b.episodeNumber ?? Number.MAX_SAFE_INTEGER;
  if (left !== right) return left - right;
  const leftCompleted = a.completedAt ?? a.createdAt;
  const rightCompleted = b.completedAt ?? b.createdAt;
  if (leftCompleted !== rightCompleted) return leftCompleted - rightCompleted;
  return compareDownloadText(a.id, b.id);
}

export function downloadTaskQuality(task: DownloadTask): string {
  if (task.hlsQuality === 'max') return '最高画质';
  if (task.hlsQuality) return task.hlsQuality.toUpperCase();
  if (task.selectedHeight && task.selectedHeight > 0) return `${task.selectedHeight}P`;
  return task.quality?.trim().toUpperCase() || '—';
}

function batchTimestamp(task: DownloadTask): number {
  const match = task.batchId?.match(/^batch_(\d+)_/);
  const parsed = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : task.createdAt;
}

export function downloadBatchLabel(task: DownloadTask, now: number = Date.now()): string {
  if (!task.batchId) return '单独下载';
  const date = new Date(batchTimestamp(task));
  const current = new Date(now);
  const sameDay = date.getFullYear() === current.getFullYear()
    && date.getMonth() === current.getMonth()
    && date.getDate() === current.getDate();
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return `今天 ${time}`;
  if (date.getFullYear() === current.getFullYear()) return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

function dominantQuality(tasks: DownloadTask[]): string {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    const quality = downloadTaskQuality(task);
    if (quality !== '—') counts.set(quality, (counts.get(quality) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || compareDownloadText(a[0], b[0]))[0]?.[0] ?? '—';
}

function episodeRange(tasks: DownloadTask[]): string {
  const episodes = [...new Set(tasks
    .map((task) => task.episodeNumber)
    .filter((episode): episode is number => typeof episode === 'number' && Number.isFinite(episode)))]
    .sort((a, b) => a - b);
  if (episodes.length === 0) return tasks.length === 1 ? '正片' : `${tasks.length} 项`;
  if (episodes.length === 1) return `第 ${episodes[0]} 集`;
  const contiguous = episodes.every((episode, index) => index === 0 || episode === episodes[index - 1] + 1);
  return contiguous
    ? `第 ${episodes[0]}–${episodes[episodes.length - 1]} 集`
    : `第 ${episodes.join('、')} 集`;
}

function groupBatches(tasks: DownloadTask[], now: number, order: 'priority' | 'createdAt' = 'createdAt'): DownloadRecordBatch[] {
  const batches = new Map<string, DownloadTask[]>();
  for (const task of tasks) {
    const key = task.batchId || `solo:${task.id}`;
    const bucket = batches.get(key);
    if (bucket) bucket.push(task);
    else batches.set(key, [task]);
  }
  return [...batches].map(([key, rows]) => {
    rows.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt || compareDownloadText(a.id, b.id));
    const first = rows[0];
    return {
      key,
      batchId: first.batchId ?? '',
      label: downloadBatchLabel(first, now),
      range: episodeRange(rows),
      quality: dominantQuality(rows),
      createdAt: batchTimestamp(first),
      tasks: rows,
    };
  }).sort((a, b) => {
    const left = order === 'priority' ? a.tasks[0]?.priority ?? Number.MAX_SAFE_INTEGER : a.createdAt;
    const right = order === 'priority' ? b.tasks[0]?.priority ?? Number.MAX_SAFE_INTEGER : b.createdAt;
    return left - right || compareDownloadText(a.key, b.key);
  });
}

function normalizeRecordQuery(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

/**
 * 状态页签的命中口径（UI-D-A）。
 *
 * `failed` 页签念「需处理」，与组内 `attentionCount` 同为 `failed + canceled`：按旧口径
 * 已取消的任务在任何页签都筛不到，只在组内小节露一下。页签计数与列表过滤必须走这同一个
 * 函数，否则「同名不同数」。
 */
export function matchesRecordStatus(task: DownloadTask, filter: DownloadRecordFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'active') return task.status === 'downloading' || task.status === 'queued' || task.status === 'paused';
  if (filter === 'suspect') return isSuspectTask(task);
  if (filter === 'failed') return task.status === 'failed' || task.status === 'canceled';
  return task.status === filter;
}

/** 状态页签与汇总卡共用的计数口径（UI-D-A：同名必须同数） */
export interface DownloadRecordCounts {
  all: number;
  active: number;
  completed: number;
  failed: number;
  suspect: number;
  /** 不是页签：汇总卡把「已暂停」从「进行中」里单列出来 */
  paused: number;
}

/**
 * 单条任务在各读数里的归属（B3）：页签计数与队列汇总共用这一份谓词，
 * 否则两处各写一遍 `matchesRecordStatus`，改口径时必漏一边（UI-D-A：同名必须同数）。
 */
function statusFlagsOf(task: DownloadTask) {
  return {
    active: matchesRecordStatus(task, 'active'),
    completed: matchesRecordStatus(task, 'completed'),
    /** 页签「需处理」= failed + canceled */
    attention: matchesRecordStatus(task, 'failed'),
    suspect: matchesRecordStatus(task, 'suspect'),
    paused: task.status === 'paused',
  };
}

export function countDownloadRecords(tasks: DownloadTask[]): DownloadRecordCounts {
  const counts: DownloadRecordCounts = { all: 0, active: 0, completed: 0, failed: 0, suspect: 0, paused: 0 };
  for (const task of tasks) {
    const flags = statusFlagsOf(task);
    counts.all += 1;
    if (flags.active) counts.active += 1;
    if (flags.completed) counts.completed += 1;
    if (flags.attention) counts.failed += 1;
    if (flags.suspect) counts.suspect += 1;
    if (flags.paused) counts.paused += 1;
  }
  return counts;
}

/**
 * B3｜下载页的全部「整表读数」，一趟遍历算完。
 *
 * 原来这些数各自是一个 computed（媒体数、在飞/暂停/失败/可疑的有无与条数、两类释放量、失败清单），
 * 每个都单独扫一遍 `downloads.tasks`，而下载进度是按秒刷新的。合成一趟之后视图侧只留一个 computed，
 * 读数按字段取。实测这点是**收益里最小的一块**（500 条：十来趟廉价扫描合起来只占约 7µs，
 * 见 `downloadRecordGroupKey` 的标题备忘）——合趟真正的价值是口径只有一份（UI-D-A 同名必须同数）
 * 和视图里少掉十来条 computed，不是 CPU。
 *
 * 两把尺子刻意分开：`counts.failed` 是页签「需处理」（含已取消），`failedTasks` / `failedOnly`
 * 只认 `failed` 状态，因为 `clearFailed` 只删 failed，混用会把释放量报多（R1）。
 */
export interface DownloadQueueSummary extends DownloadRecordCounts {
  /** 只认 `failed` 状态的任务（`clearFailed` 的口径） */
  failedTasks: DownloadTask[];
  failedOnly: number;
  downloading: number;
  manualPaused: number;
  /** 按 `downloadRecordGroupKey` 归组后的作品数（组头汇总用） */
  mediaCount: number;
  completedBytes: number;
  failedBytes: number;
}

export function summarizeDownloadQueue(tasks: DownloadTask[]): DownloadQueueSummary {
  const summary: DownloadQueueSummary = {
    all: 0,
    active: 0,
    completed: 0,
    failed: 0,
    suspect: 0,
    paused: 0,
    failedTasks: [],
    failedOnly: 0,
    downloading: 0,
    manualPaused: 0,
    mediaCount: 0,
    completedBytes: 0,
    failedBytes: 0,
  };
  const media = new Set<string>();
  for (const task of tasks) {
    const flags = statusFlagsOf(task);
    summary.all += 1;
    if (flags.active) summary.active += 1;
    if (flags.attention) summary.failed += 1;
    if (flags.suspect) summary.suspect += 1;
    if (flags.paused) summary.paused += 1;
    media.add(downloadRecordGroupKey(task));
    if (task.status === 'downloading') summary.downloading += 1;
    if (flags.completed) {
      summary.completed += 1;
      summary.completedBytes += onDiskBytesOf(task);
    }
    if (task.status === 'failed') {
      summary.failedOnly += 1;
      summary.failedTasks.push(task);
      summary.failedBytes += onDiskBytesOf(task);
    }
    if (task.status === 'paused' && task.pausedBy === 'user') summary.manualPaused += 1;
  }
  summary.mediaCount = media.size;
  return summary;
}

/**
 * 下载记录的分组键（组头汇总、`allMediaCount`、分组渲染共用）。
 * B3 实测这里是下载页整表读数的全部成本：每条都要洗一次标题，而洗名是七八趟正则。
 * 洗名口径不变（仍是 `showIdentityOf`），只在键这一层按标题备忘——一部剧 500 集只算一次。
 * 上限同 `showIdentityOf`：下载表标题去重后的量级远小于它，取满也占不了多少。
 */
const GROUP_KEY_CACHE_LIMIT = 4_096;
const groupKeyCache = new Map<string, string | null>();

export function downloadRecordGroupKey(task: DownloadTask): string {
  const title = task.title.trim();
  if (!title) return `media:${task.mediaId}`;
  const cached = groupKeyCache.get(title);
  if (cached !== undefined) return cached ?? `media:${task.mediaId}`;
  const identity = showIdentityOf(title);
  const key = identity.root
    ? `show:${encodeURIComponent(identity.root)}:${identity.season ?? '-'}:${identity.crossSeason ? 'all' : 'single'}`
    : null;
  if (groupKeyCache.size >= GROUP_KEY_CACHE_LIMIT) {
    const oldest = groupKeyCache.keys().next().value;
    if (oldest !== undefined) groupKeyCache.delete(oldest);
  }
  groupKeyCache.set(title, key);
  return key ?? `media:${task.mediaId}`;
}

export function buildDownloadRecordGroups(
  rows: DownloadTask[],
  options: DownloadRecordOptions = {},
): DownloadRecordGroup[] {
  const filter = options.filter ?? 'all';
  const sort = options.sort ?? 'recent';
  const query = normalizeRecordQuery(options.query ?? '');
  const now = options.now ?? Date.now();
  const media = new Map<string, DownloadTask[]>();
  for (const task of rows) {
    const key = downloadRecordGroupKey(task);
    const bucket = media.get(key);
    if (bucket) bucket.push(task);
    else media.set(key, [task]);
  }

  const groups: DownloadRecordGroup[] = [];
  for (const [key, tasks] of media) {
    const mediaId = tasks[0].mediaId;
    const title = tasks.map((task) => task.title.trim()).filter(Boolean).sort(compareDownloadText)[0] || '未命名内容';
    const completedTasks = tasks.filter((task) => task.status === 'completed').sort(compareCompletedTasks);
    const visibleTasks = tasks.filter((task) => {
      if (!matchesRecordStatus(task, filter)) return false;
      if (!query) return true;
      const episode = task.episodeNumber === null ? '' : `第${task.episodeNumber}集`;
      const batchDate = new Date(batchTimestamp(task));
      const month = String(batchDate.getMonth() + 1).padStart(2, '0');
      const day = String(batchDate.getDate()).padStart(2, '0');
      const dateText = task.batchId
        ? `${batchDate.getFullYear()}年${month}月${day}日 ${month}月${day}日 ${batchDate.getFullYear()}-${month}-${day}`
        : '';
      return normalizeRecordQuery([
        title,
        episode,
        task.episodeTitle,
        downloadBatchLabel(task, now),
        dateText,
        task.batchId,
        downloadTaskQuality(task),
      ].join(' ')).includes(query);
    });
    if (visibleTasks.length === 0) continue;

    const active = visibleTasks.filter((task) => task.status === 'downloading' || task.status === 'queued' || task.status === 'paused');
    const attention = visibleTasks.filter((task) => task.status === 'failed' || task.status === 'canceled');
    const visibleCompleted = visibleTasks.filter((task) => task.status === 'completed').sort(compareCompletedTasks);
    groups.push({
      key,
      mediaId,
      title,
      posterUrl: tasks.find((task) => task.posterUrl)?.posterUrl ?? null,
      quality: dominantQuality(tasks),
      totalCount: tasks.length,
      visibleCount: visibleTasks.length,
      completedCount: completedTasks.length,
      activeCount: active.length,
      attentionCount: attention.length,
      progress: tasks.length > 0 ? completedTasks.length / tasks.length : 0,
      sizeBytes: completedTasks.reduce((sum, task) => sum + (task.totalBytes ?? task.downloadedBytes), 0),
      lastActivity: Math.max(...tasks.map((task) => task.updatedAt ?? task.completedAt ?? task.createdAt)),
      activeBatches: groupBatches(active, now, 'priority'),
      attentionBatches: groupBatches(attention, now),
      completedTasks: visibleCompleted,
    });
  }

  return groups.sort((a, b) => sort === 'title'
    ? compareDownloadText(a.title, b.title) || compareDownloadText(a.key, b.key)
    : b.lastActivity - a.lastActivity || compareDownloadText(a.title, b.title) || compareDownloadText(a.key, b.key));
}

export function groupCompletedByMedia(rows: DownloadTask[]): CompletedMediaGroup[] {
  const groups = new Map<string, DownloadTask[]>();
  for (const task of rows) {
    if (task.status !== 'completed') continue;
    const bucket = groups.get(task.mediaId);
    if (bucket) bucket.push(task);
    else groups.set(task.mediaId, [task]);
  }

  return Array.from(groups, ([mediaId, tasks]) => {
    tasks.sort(compareCompletedTasks);
    const label = tasks
      .map((task) => task.title.trim())
      .filter(Boolean)
      .sort(compareDownloadText)[0] || '未命名内容';
    return { mediaId, label, tasks };
  }).sort((a, b) => compareDownloadText(a.label, b.label) || compareDownloadText(a.mediaId, b.mediaId));
}

/**
 * 完成提示的分组键（P2-4）：同一次「缓存整季」归一条，无批号的任务自成一组。
 * 前缀区分两种命名空间，避免某个任务的 id 恰好等于别人的 batchId 时被并成一条。
 */
export function completionGroupKey(task: DownloadTask): string {
  return task.batchId ? `batch:${task.batchId}` : `solo:${task.id}`;
}

/** 一集在提示里的名字：优先用与列表同源的分集标题，退化到集号 */
function episodeLabelOf(task: DownloadTask): string {
  const title = task.episodeTitle?.trim();
  if (title) return title;
  if (task.episodeNumber !== null && task.episodeNumber !== undefined) return `第 ${task.episodeNumber} 集`;
  return '';
}

/**
 * 把「刚完成的任务」压成提示（P2-4 + D-F）
 *
 * 旧口径逐项各弹一条 `「片名」下载完成`：真机实测 13 集的批次里两集完成就弹了两条一模一样的
 * 「绝命毒师 第四季」下载完成——看不出是哪一集，也把真正需要单独通知的下载淹掉了。
 *
 * 现在按批分组（同批在一个提示窗口内只出一条），且文案点名到集：
 * - 单集：`「剧名」第 3 集已下载`
 * - 同批多集：`「剧名」第 1 集、第 2 集、第 3 集等已下载（共 5 集）`
 * - 没有分集概念的单文件：维持 `「片名」下载完成`
 *
 * D-F 给每条提示带上 `taskIds`：提示上的「查看」要滚到那一行，而「哪一集属于这一条」
 * 只有分组现场知道——在调用方按文案反查任务会造出第二个分组口径。
 *
 * @param fresh 本提示窗口内新完成的任务
 * @returns 至多「分组数」条提示，按 `completionGroupKey` 的先后
 */
export function planCompletionNotices(fresh: DownloadTask[]): CompletionNotice[] {
  const groups = new Map<string, DownloadTask[]>();
  for (const task of fresh) {
    const key = completionGroupKey(task);
    const bucket = groups.get(key);
    if (bucket) bucket.push(task);
    else groups.set(key, [task]);
  }

  const notices: CompletionNotice[] = [];
  const push = (text: string, items: DownloadTask[]): void => {
    notices.push({ text, taskIds: items.map((task) => task.id) });
  };
  for (const items of groups.values()) {
    const title = items[0]?.title?.trim() || '下载';
    const labels = items.map((task) => episodeLabelOf(task));
    if (labels.some((label) => label === '')) {
      // 单文件下载（无集号）维持原话术；混着有集号的批次按项数报
      push(items.length === 1 ? `「${title}」下载完成` : `「${title}」${items.length} 项下载完成`, items);
      continue;
    }
    if (items.length === 1) {
      push(`「${title}」${labels[0]}已下载`, items);
      continue;
    }
    const head = labels.slice(0, 3).join('、');
    push(`「${title}」${head}${labels.length > 3 ? '等' : ''}已下载（共 ${items.length} 集）`, items);
  }
  return notices;
}

/** 只要文案的一层（既有调用与断言的口径不变） */
export function planCompletionToasts(fresh: DownloadTask[]): string[] {
  return planCompletionNotices(fresh).map((notice) => notice.text);
}

/**
 * 容量裁决：给定"想创建的集数"，返回本次可入队条数与队列前后水位。
 * 已存在任务不计入 `requested`（由调用方先剔除并计入 `skipped`）。
 */
export function adjudicateCapacity(before: number, requested: number, capacity: number): {
  accepted: number;
  queue: BatchQueueState;
} {
  const room = Math.max(0, capacity - before);
  const accepted = Math.min(requested, room);
  return {
    accepted,
    queue: {
      before,
      after: before + accepted,
      capacity,
      full: before + accepted >= capacity,
    },
  };
}

/**
 * 批量创建用的"已存在"判定键：同 `mediaId+episodeId` 的非 canceled 任务视为已存在（AC-70）。
 */
export function existingKeyOf(mediaId: string, episodeId: string): string {
  return `${mediaId}::${episodeId}`;
}

/* ---------- P3-3：换线路重复下载 ---------- */

/**
 * `existingKeyOf` 只认字面 `mediaId+episodeId`：换一条线路（不同源、不同 id）就判不出重复，
 * 于是本地可以攒下同一集的若干份。这里按「同一部作品 + 同一集」比对，让下单前能把这件事
 * 说清楚——不阻断，用户换线路往往正因为上一份下不动。
 *
 * 作品身份复用 P1-7 归组同一口径（`showIdentityOf`）：搜索里合并成一组的内容，在这里也不算两部。
 */
export interface EpisodeProbe {
  mediaId: string;
  /** 作品标题（含季号写法） */
  title: string;
  episodeNumber?: number | null;
  episodeTitle?: string | null;
}

/** 已在列表里的那一条：多带状态，用于挑「以哪条为准提示用户」 */
export interface ExistingEpisodeProbe extends EpisodeProbe {
  status?: DownloadTask['status'];
}

export interface CrossLineDuplicate<P extends EpisodeProbe, R extends EpisodeProbe> {
  planned: P;
  existing: R;
}

/** 内容标题里的集号（`第5集` / `EP05` / `5集` / `05话`） */
const EPISODE_NO_IN_TITLE =
  /(?:第\s*([0-9]{1,4})\s*[集话期]|ep\.?\s*([0-9]{1,4})|([0-9]{1,4})\s*[集话期])/i;

/** 集号：优先显式 `episodeNumber`，其次从分集标题取；都没有返回 null */
function episodeNoOf(row: EpisodeProbe): number | null {
  const direct = row.episodeNumber;
  if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return Math.trunc(direct);
  const match = (row.episodeTitle ?? '').match(EPISODE_NO_IN_TITLE);
  if (!match) return null;
  const n = parseInt(match[1] ?? match[2] ?? match[3] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 标题兜底比对用的写法：去空白与标点，只留字面和数字 */
function episodeTextOf(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/**
 * 同一集的判定：两边都有集号按集号；否则按归一化后的分集标题。
 *
 * 两边都拿不出分集信息（电影常见的只有片名一条）时按「同一部内容」算——那正是换线路重复
 * 下载最频繁的形态。只有一边拿得出来就不判：宁可漏报，也不把用户正在下的东西拦下来。
 */
function isSameEpisode(a: EpisodeProbe, b: EpisodeProbe): boolean {
  const noA = episodeNoOf(a);
  const noB = episodeNoOf(b);
  if (noA !== null && noB !== null) return noA === noB;
  const textA = episodeTextOf(a.episodeTitle ?? '');
  const textB = episodeTextOf(b.episodeTitle ?? '');
  if (noA === null && noB === null && textA === '' && textB === '') return true;
  if (textA === '' || textB === '') return false;
  return textA === textB;
}

/** 作品键（根标题 + 季号）；跨季打包条目不参与比对——它覆盖整部，集号不可比 */
function workKeyOf(identity: { root: string; season: number | null; crossSeason: boolean }): string | null {
  if (identity.root === '' || identity.crossSeason) return null;
  return `${identity.root}#${identity.season ?? '-'}`;
}

/**
 * 找出「本次要下的这些集里，哪些在别线路上已经下过」。
 *
 * 同一 `mediaId`（同一条线路）的重复不在这里报——`createMany` 会直接跳过并提示「已在下载列表中」。
 * 已取消的任务不算：它没有留下的成品。
 */
export function findCrossLineDuplicates<P extends EpisodeProbe, R extends ExistingEpisodeProbe>(
  planned: P[],
  existing: R[],
): Array<CrossLineDuplicate<P, R>> {
  if (planned.length === 0 || existing.length === 0) return [];

  const byWork = new Map<string, R[]>();
  for (const row of existing) {
    if (row.status === 'canceled') continue;
    const key = workKeyOf(showIdentityOf(row.title));
    if (!key) continue;
    const bucket = byWork.get(key);
    if (bucket) bucket.push(row);
    else byWork.set(key, [row]);
  }

  const out: Array<CrossLineDuplicate<P, R>> = [];
  for (const row of planned) {
    const key = workKeyOf(showIdentityOf(row.title));
    if (!key) continue;
    const candidates = (byWork.get(key) ?? []).filter((other) => other.mediaId !== row.mediaId);
    const hit = candidates.find((other) => isSameEpisode(row, other));
    if (hit) out.push({ planned: row, existing: hit });
  }
  return out;
}

/**
 * 把重复项压成下单前的一句确认文案（P3-3）。
 *
 * 只说三件用户决策要用的事：几集重复、跟列表里哪条重复、重复的部分大概占多少空间。
 * 体积全未知时不报「约 …」——空口说"会占空间"不如不说。
 */
export function describeCrossLineDuplicates(
  matches: Array<CrossLineDuplicate<EpisodeProbe, DownloadTask>>,
  formatSize: (bytes: number) => string,
): string {
  if (matches.length === 0) return '';

  const sizeOf = (task: DownloadTask): number | null => {
    const bytes = task.totalBytes ?? task.downloadedBytes;
    return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : null;
  };
  const labelOf = (task: DownloadTask): string => episodeLabelOf(task) || '整部内容';

  const groups = new Map<string, Array<CrossLineDuplicate<EpisodeProbe, DownloadTask>>>();
  for (const m of matches) {
    const key = m.existing.title.trim() || '已下载内容';
    const bucket = groups.get(key);
    if (bucket) bucket.push(m);
    else groups.set(key, [m]);
  }

  const parts: string[] = [];
  let totalBytes = 0;
  let anySize = false;
  for (const [title, rows] of groups) {
    const labels = rows.map((r) => labelOf(r.existing));
    const head = labels.slice(0, 2).join('、');
    const more = labels.length > 2 ? ` 等 ${labels.length} 项` : '';
    parts.push(`「${title}」的${head}${more}`);
    for (const r of rows) {
      const bytes = sizeOf(r.existing);
      if (bytes !== null) {
        totalBytes += bytes;
        anySize = true;
      }
    }
  }

  const sizeHint = anySize ? `（约 ${formatSize(totalBytes)}）` : '';
  return `本次要下的内容与下载列表重复：${parts.join('；')}${sizeHint}。\n换线路会再下一份，同样的空间占两次，确定继续吗？`;
}

export const downloadBatch = {
  createBatchId,
  assertBatchSize,
  resolveQueueCapacity,
  countOccupied,
  tasksOfBatch,
  selectRetryable,
  selectCompleted,
  summarizeBatch,
  adjudicateCapacity,
  existingKeyOf,
  findCrossLineDuplicates,
  describeCrossLineDuplicates,
};

export type DownloadBatch = typeof downloadBatch;
