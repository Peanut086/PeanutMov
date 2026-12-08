/**
 * 媒体库统一查询模型（HM-02A）
 *
 * 源浏览继续使用 `MediaItem` 与 `LibraryFilters`；本地片库使用作品投影模型。
 * HM-02A 只交付类型、地址恢复与状态隔离，查询实现依赖 v9 本地数据域（HM-02B）。
 */
import type { LocalParseConfidence, LocalPosterRef, MediaType } from '@/types';

export type LibraryMode = 'source' | 'local';

export type LibraryAvailabilityFilter = 'available' | 'missing' | 'permission_required';

export type LibraryVersionFilter = 'single' | 'multi';

export type LibrarySortKey =
  | 'lastScannedAt'
  | 'title'
  | 'year'
  | 'fileCount'
  | 'versionCount';

export interface LibrarySort {
  by: LibrarySortKey;
  direction: 'asc' | 'desc';
}

export interface LibraryYearRange {
  from: number | null;
  to: number | null;
}

export interface LibraryQueryInput {
  workIds?: readonly string[] | null;
  rootId?: string | null;
  mediaKind?: MediaType | null;
  yearRange?: Partial<LibraryYearRange> | null;
  hasSubtitle?: boolean | null;
  availability?: LibraryAvailabilityFilter | null;
  versionCount?: LibraryVersionFilter | null;
  sort?: Partial<LibrarySort> | null;
  cursor?: string | null;
  pageSize?: number | null;
  signal?: AbortSignal;
}

/** 本地片库查询的规范化形状：字段一律以 `null` 表示“不设限” */
export interface LibraryQuery {
  workIds: string[];
  rootId: string | null;
  mediaKind: MediaType | null;
  yearRange: LibraryYearRange;
  hasSubtitle: boolean | null;
  availability: LibraryAvailabilityFilter | null;
  versionCount: LibraryVersionFilter | null;
  sort: LibrarySort;
  cursor: string | null;
  pageSize: number;
}

/**
 * 片库列表项（界面消费的形状）。
 *
 * `mediaKind` / `year` / `episodeCount` 自 MD-01 起有真值就给；仍然给不出来源的一律 `null`：
 * `versionCount`（PL-01）。**空就是「还不知道」**，界面据此显示占位而不是猜一个，更不能拿
 * `0` 或 `'other'` 冒充真值——那会把「没接入」显示成「这片没有集数」。
 */
export interface LocalWorkListItem {
  workId: string;
  /** 目录名（决策 U1 的展示主名） */
  title: string;
  /**
   * 封面身份（MD-03 批次 A）。这里**只有身份、没有地址**：`blob:` 是会话级产物，
   * 要等读图回来才存在，不能当成查询结果的一部分。渲染侧拿 `fileId + revision`
   * 去 `localPosterCache` 现取现算（批次 B），取不到就退占位图。
   *
   * `null` = 这个目录没有可用图片（也没有用户换过的封面），界面显示占位。
   */
  poster: LocalPosterRef | null;
  mediaKind: MediaType | null;
  year: number | null;
  rootIds: string[];
  /** 该作品在根下的目录相对路径。待确认面板要按它取文件，`workId` 是不透明串，界面无从拆 */
  dirPath: string;
  episodeCount: number | null;
  fileCount: number;
  versionCount: number | null;
  /** 六格结论合起来的把握度；`null` = 这一行是 MD-01 之前建的投影，压根没算过 */
  parseConfidence: LocalParseConfidence | null;
  /** 需要用户过目的文件条数，界面上的「N 个待确认」徽标；`0` 就是没有，不显示徽标 */
  needsReviewCount: number;
  hasSubtitle: boolean;
  hasMissing: boolean;
  hasPermissionIssue: boolean;
  lastScannedAt: number;
}

/**
 * 待确认面板的入口参数（MD-01 批次 C）。
 *
 * 为什么不直接传 `workId`：它是不透明串（`rootId` + 目录路径的散列），面板要按
 * `rootId` + `dirPath` 去 `localFiles` 取那一批文件，界面无从把它拆回来。
 * `title` 只为面板念标题，不参与任何判定。
 */
export interface LocalParseReviewTarget {
  rootId: string;
  dirPath: string;
  title: string;
}

/**
 * 换封面面板的入口参数（MD-03 批次 C）。
 *
 * 形状与上面那个一样，理由也是同一条：`workId` 是不透明串，面板要按 `rootId` + `dirPath`
 * 去 `localFiles` 取那一批图片。分开命名是因为两者的语义不同——待确认的目标由投影算出来
 * （`needsReviewCount > 0` 才给入口），换封面则每一行都该给入口。
 */
export interface LocalPosterTarget {
  rootId: string;
  dirPath: string;
  title: string;
}

export interface LocalLibraryQueryResult {
  items: LocalWorkListItem[];
  /** 不透明游标（`排序值|workId`）：只对当前 `sort` 有效，换排序方式必须回首页 */
  nextCursor: string | null;
  hasMore: boolean;
  /** 为凑这一页扫到上限就收工了（结果可能不全），界面要说明「可能还有未列出的作品」 */
  scanTruncated: boolean;
}

/**
 * 给不出真值、因此**不参与筛选与排序**的维度。
 *
 * MD-01 之前这里还包括 `year` / `mediaKind`，现在那两项已有真值、退出了这份清单——只剩
 * `versionCount`（等 PL-01）。地址里带了清单上的维度时不能悄悄丢掉（用户会以为筛过了）：
 * 界面按这份清单明说「本轮未生效」，并指出归属的后续项。
 */
export type LibraryIgnoredDimension = 'versionCount' | 'sort:versionCount';

export function localIgnoredDimensions(query: LibraryQuery): LibraryIgnoredDimension[] {
  const out: LibraryIgnoredDimension[] = [];
  if (query.versionCount !== null) out.push('versionCount');
  if (query.sort.by === 'versionCount') out.push('sort:versionCount');
  return out;
}

/**
 * 「类型 / 年代」这两项自 MD-01 起生效，但口径是**只筛有识别结果的行**：
 * 未识别的作品既不 match「电影」也不 match「1990 年后」，直接从结果里消失。
 * 选中这两项时界面要念出这句话——筛掉一片库却不说原因，比不筛更糟。
 */
export function localIdentityFilterActive(query: LibraryQuery): boolean {
  return (
    query.mediaKind !== null || query.yearRange.from !== null || query.yearRange.to !== null
  );
}

export const LIBRARY_DEFAULT_PAGE_SIZE = 30;
export const LIBRARY_MIN_PAGE_SIZE = 20;
export const LIBRARY_MAX_PAGE_SIZE = 100;
export const LIBRARY_MAX_WORK_IDS = 500;

const VALID_MEDIA_KINDS: Record<MediaType, true> = {
  movie: true,
  series: true,
  anime: true,
  variety: true,
  other: true,
};

const VALID_AVAILABILITY: Record<LibraryAvailabilityFilter, true> = {
  available: true,
  missing: true,
  permission_required: true,
};

const VALID_VERSION_FILTERS: Record<LibraryVersionFilter, true> = {
  single: true,
  multi: true,
};

function normalizeTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeYear(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(n) && n >= 1000 && n <= 9999 ? n : null;
}

function normalizeYearRange(value: Partial<LibraryYearRange> | null | undefined): LibraryYearRange {
  const from = normalizeYear(value?.from);
  const to = normalizeYear(value?.to);
  // 外部输入（手改地址）不允许反向年份进入查询；降级成“不设限”比擅自交换更容易解释
  if (from !== null && to !== null && from > to) return { from: null, to: null };
  return { from, to };
}

function normalizeWorkIds(value: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value ?? []) {
    const id = normalizeTrimmedString(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= LIBRARY_MAX_WORK_IDS) break;
  }
  return out;
}

function normalizeMediaKind(value: unknown): MediaType | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VALID_MEDIA_KINDS, value)
    ? (value as MediaType)
    : null;
}

function normalizeAvailability(value: unknown): LibraryAvailabilityFilter | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VALID_AVAILABILITY, value)
    ? (value as LibraryAvailabilityFilter)
    : null;
}

function normalizeVersionFilter(value: unknown): LibraryVersionFilter | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VALID_VERSION_FILTERS, value)
    ? (value as LibraryVersionFilter)
    : null;
}

function normalizeHasSubtitle(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return null;
}

function normalizeSort(value: Partial<LibrarySort> | null | undefined): LibrarySort {
  const by =
    value?.by === 'lastScannedAt' ||
    value?.by === 'title' ||
    value?.by === 'year' ||
    value?.by === 'fileCount' ||
    value?.by === 'versionCount'
      ? value.by
      : 'lastScannedAt';
  return { by, direction: value?.direction === 'asc' ? 'asc' : 'desc' };
}

function normalizePageSize(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return LIBRARY_DEFAULT_PAGE_SIZE;
  return Math.min(LIBRARY_MAX_PAGE_SIZE, Math.max(LIBRARY_MIN_PAGE_SIZE, Math.trunc(value)));
}

export function createDefaultLibraryQuery(): LibraryQuery {
  return normalizeLibraryQuery();
}

export function normalizeLibraryQuery(input: LibraryQueryInput = {}): LibraryQuery {
  return {
    workIds: normalizeWorkIds(input.workIds),
    rootId: normalizeTrimmedString(input.rootId),
    mediaKind: normalizeMediaKind(input.mediaKind),
    yearRange: normalizeYearRange(input.yearRange),
    hasSubtitle: normalizeHasSubtitle(input.hasSubtitle),
    availability: normalizeAvailability(input.availability),
    versionCount: normalizeVersionFilter(input.versionCount),
    sort: normalizeSort(input.sort),
    cursor: normalizeTrimmedString(input.cursor),
    pageSize: normalizePageSize(input.pageSize),
  };
}

/** 两个已规范化查询是否等价（不含运行时 `signal`，可用于地址、缓存键与脏检查） */
export function sameNormalizedLibraryQuery(a: LibraryQuery, b: LibraryQuery): boolean {
  return (
    a.rootId === b.rootId &&
    a.mediaKind === b.mediaKind &&
    a.yearRange.from === b.yearRange.from &&
    a.yearRange.to === b.yearRange.to &&
    a.hasSubtitle === b.hasSubtitle &&
    a.availability === b.availability &&
    a.versionCount === b.versionCount &&
    a.sort.by === b.sort.by &&
    a.sort.direction === b.sort.direction &&
    a.cursor === b.cursor &&
    a.pageSize === b.pageSize &&
    a.workIds.length === b.workIds.length &&
    a.workIds.every((id, index) => id === b.workIds[index])
  );
}
