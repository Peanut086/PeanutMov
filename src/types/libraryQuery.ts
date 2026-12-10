/**
 * 媒体库统一查询模型（HM-02A）
 *
 * 源浏览继续使用 `MediaItem` 与 `LibraryFilters`；本地片库使用作品投影模型。
 * HM-02A 只交付类型、地址恢复与状态隔离，查询实现依赖 v9 本地数据域（HM-02B）。
 */
import type { LocalParseConfidence, LocalPosterRef, MediaType } from '@/types';
import { LOCAL_FACET_VALUE_MAX_LEN, LOCAL_SEARCH_KEYWORD_MAX_LEN } from '@/shared/constants';

export type LibraryMode = 'source' | 'local';

export type LibraryAvailabilityFilter = 'available' | 'missing' | 'permission_required';

export type LibraryVersionFilter = 'single' | 'multi';

export type LibrarySortKey =
  | 'lastScannedAt'
  | 'title'
  | 'year'
  | 'fileCount'
  | 'versionCount'
  | 'totalSize'
  | 'addedAt'
  | 'lastWatchedAt';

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
  /** SE-01：本地片库关键词；空 / 超长都归一成 null（纯浏览） */
  keyword?: string | null;
  mediaKind?: MediaType | null;
  yearRange?: Partial<LibraryYearRange> | null;
  hasSubtitle?: boolean | null;
  availability?: LibraryAvailabilityFilter | null;
  versionCount?: LibraryVersionFilter | null;
  /** SE-02 批次 G：目录级 nfo 的四维。值是「清单里那一项」而非子串，超长/空串归一成 null */
  genre?: string | null;
  country?: string | null;
  actor?: string | null;
  director?: string | null;
  sort?: Partial<LibrarySort> | null;
  cursor?: string | null;
  pageSize?: number | null;
  signal?: AbortSignal;
}

/** 本地片库查询的规范化形状：字段一律以 `null` 表示“不设限” */
export interface LibraryQuery {
  workIds: string[];
  rootId: string | null;
  keyword: string | null;
  mediaKind: MediaType | null;
  yearRange: LibraryYearRange;
  hasSubtitle: boolean | null;
  availability: LibraryAvailabilityFilter | null;
  versionCount: LibraryVersionFilter | null;
  /** 四维筛选（SE-02 批次 G）：`null` = 这一维不设限；有值时按「整格相等」比对 */
  genre: string | null;
  country: string | null;
  actor: string | null;
  director: string | null;
  sort: LibrarySort;
  cursor: string | null;
  pageSize: number;
}

/**
 * 片库列表项（界面消费的形状）。
 *
 * 三格按已定的优先级取值（用户确认 > 目录级 NFO > 文件名推断，见 `libraryService` 的
 * `effectiveYear` / `effectiveMediaKind` / `effectiveEpisodeCount`）：有可信来源就给真值；
 * **都没有就是 `null`**——空表示「还不知道」，不是「这部片没有年份」，界面必须显示成「未知」
 * 而不是补 `0` 或 `'other'`。
 *
 * `versionCount` 自 PL-01 起由投影按「单集最多文件数」算出；集号判不齐时仍为 `null`，
 * 既不参与筛选，也不拿目录里的文件数冒充集数。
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
  /**
   * SE-02 批次 B：目录内视频字节数之和（决策 U7）。`null` = 至少有一个视频读不到体积，
   * 或这一行还是新口径之前的投影；两种情形界面上都念「大小未知」，不做部分求和。
   */
  totalSize: number | null;
  /**
   * SE-02 批次 B：本库第一次见到该目录里任一文件的时刻（决策 U8，`min(firstSeenAt)`）。
   * 界面上叫「入库时间」——它不是文件系统的创建时间，`null` 同样是「还不知道」。
   */
  addedAt: number | null;
  /**
   * SE-02 批次 C：这一部最近一次「本地续播」落盘的时刻，来自 kv 的 `local-progress:*`
   * 键（决策 U2①：键面自带 workId，取 max(updatedAt) 不用 join 文件表）。
   *
   * 读它是一次整段前缀游标扫描，代价随续播键数走，所以**只在按「最近观看」排序那一轮才读**：
   * 其它排序下这一格恒为 `null`，界面不能拿它当「没看过」用——那是「本轮没查」，
   * 与「查了但没记录」两回事。真读了的时候，`null` 才是「本库没留过它的续播记录」
   * （没看过与记录被清在这里同义，界面上都念「没看过」，不假装区分两种拿不到的原因）。
   */
  lastWatchedAt: number | null;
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
  /**
   * 不透明游标：单键排序是 `排序值|workId`，带关键词的两键排序是 `v2|相关度|次级值|workId`
   * （SE-02 批次 A）。只对当前 `sort` 有效，换排序方式必须回首页；它只活在会话里，不写地址。
   */
  nextCursor: string | null;
  hasMore: boolean;
  /** 为凑这一页扫到上限就收工了（结果可能不全），界面要说明「可能还有未列出的作品」 */
  scanTruncated: boolean;
  /**
   * SE-01：关键词查询时索引不可用（还没建 / 版本不匹配 / 有根失败），本轮**退回全表扫描**。
   * 与 `scanTruncated` 分开：那句是「可能没列全」，这句是「没用上索引」。
   */
  indexMissing: boolean;
  /** 索引命中触到行上限或时间预算，结果可能不全；与 `indexMissing` 不会同时为真 */
  indexPartial: boolean;
  /**
   * SE-03：本轮采纳的降级档位（0 = 未降级，越大降得越多）。
   *
   * 与 `indexPartial` 分开：那句说「这一档自己触顶了」，这句说「为了拿到结果降到了第几档」。
   * 界面按它念出「已减少搜索范围（按片名/标题）」这类具体是哪一格生效的话。
   */
  degradeLevel: number;
  /**
   * SE-03：降到底仍触顶——候选是被预算/上限切过的，界面必须说「结果过多，请补充条件」。
   *
   * 这是阶梯最后一档的出口，不是错误态：结果照给，只是不假装完整（方案硬约束：
   * 不许拿无限 `getAll()` 当降级方案）。
   */
  tooMany: boolean;
  /**
   * 年代/类型维度本轮**主动没参与**：`workMetadata` 行数触到 `LOCAL_METADATA_SCAN_CAP`，
   * 半截元数据排不出可信的全局年代序，于是退回扫描时间排序并筛掉这两个条件。
   *
   * 与 `scanTruncated` 分开是因为话不一样：那句是「可能还有作品没列全」，
   * 这句是「列全了，但按年代排/筛这次没做」——混成一句会让用户以为作品在增减。
   */
  metadataPartial: boolean;
  /**
   * SE-02 批次 C：本地续播键触到 `LOCAL_LAST_WATCHED_SCAN_CAP`，本轮**主动没按「最近观看」排**，
   * 退回「最近扫描」。与 `metadataPartial` 同一形态、各说各话：那句是年代/类型没读全，
   * 这句是看过与否没读全——合成一句就说不清是哪一半不可信。
   */
  watchPartial: boolean;
}

/**
 * 给不出真值、因此**不参与筛选与排序**的维度。
 *
 * 年代、「电影 / 剧集」两类类型与版本数现在都有可信来源（版本数自 PL-01 起由投影按单集
 * 最多文件数算出，集号判不齐仍为 `null`），已退出这份清单；剩下的是两种来源都判不出的
 * 那三类媒体形态（动漫/综艺/其他）。地址里带了它们时不能悄悄丢掉（用户会以为筛过了）：
 * 界面按这份清单明说「本轮未生效」。
 *
 * 类型判不出时按「未生效」处理而不是「筛完为空」：后者会让用户以为自己片库里没有动漫，
 * 而真实情况是「还不知道哪部是动漫」——与 `year === null` 显示「未知」同一立场。
 */
export type LibraryIgnoredDimension = 'mediaKind';

/** 两种来源都判得出的类型（MD-02 决策 U2）；其余三类没有可信来源，不参与筛选 */
export const NFO_DERIVABLE_KINDS: readonly MediaType[] = ['movie', 'series'];

export function isDerivableKind(kind: MediaType | null): boolean {
  return kind !== null && NFO_DERIVABLE_KINDS.includes(kind);
}

export function localIgnoredDimensions(query: LibraryQuery): LibraryIgnoredDimension[] {
  const out: LibraryIgnoredDimension[] = [];
  if (query.mediaKind !== null && !isDerivableKind(query.mediaKind)) out.push('mediaKind');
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

/**
 * 四维筛选是否生效中（SE-02 批次 G）。
 *
 * 单独一个谓词而不是并进 `localIdentityFilterActive`：那句说的是「年代/类型认不出来的作品
 * 会被筛掉」，这一句的原因是**目录没采到 nfo**——同一个「少了一批」，两件事，两种说法，
 * 合成一句用户就分不清该去补识别还是该去补元数据。
 */
export function localFacetFilterActive(query: LibraryQuery): boolean {
  return (
    query.genre !== null || query.country !== null || query.actor !== null || query.director !== null
  );
}

/**
 * 四维筛选的候选值清单项（SE-02 批次 G）。
 *
 * `count` 是「采到这一项的作品数」，用来排序与在 chip 上念条数；它不是命中数——命中数还取决于
 * 其它筛选条件，弹层里那些条件都还没应用，写「N 部命中」就是预告一个假数。
 */
export interface LocalFacetOption {
  value: string;
  count: number;
}

/** 四维的维度名，与 `LibraryQuery` 上那四个字段同名（单数：一次只筛「那一项」） */
export type LocalFacetDim = 'genre' | 'country' | 'actor' | 'director';

/**
 * 弹层里那四行 chip 的数据源。两条截断分开报，因为漏的原因不同：
 * - `metaTruncated`：`workMetadata` 整表读触到 `LOCAL_METADATA_SCAN_CAP`，清单**可能漏项**
 *   （与查询结果里的 `metadataPartial` 同一判据、同一句话）；
 * - `listTruncated`：某一维的取值数触到 `LOCAL_FACET_OPTIONS_MAX`，只列了最常见的那几个，
 *   直接输入那个值仍然筛得到。
 */
export interface LocalFacetOptions {
  genre: LocalFacetOption[];
  country: LocalFacetOption[];
  actor: LocalFacetOption[];
  director: LocalFacetOption[];
  metaTruncated: boolean;
  listTruncated: boolean;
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

/**
 * 可排序的列（SE-02 批次 B 起含「文件大小 / 最近添加」，批次 C 起含「最近观看」）。
 * 做成 `Record` 是为了让编译器盯住这份清单——往 `LibrarySortKey` 加一列却忘了在这儿登记，
 * 这里就报错，不会静默降级成默认排序。
 */
const VALID_SORT_KEYS: Record<LibrarySortKey, true> = {
  lastScannedAt: true,
  title: true,
  year: true,
  fileCount: true,
  versionCount: true,
  totalSize: true,
  addedAt: true,
  lastWatchedAt: true,
};

function normalizeTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeKeyword(value: unknown): string | null {
  const raw = normalizeTrimmedString(value);
  return raw && raw.length <= LOCAL_SEARCH_KEYWORD_MAX_LEN ? raw : null;
}

/**
 * 四维筛选值：去空白后判长度，超长或空串归一成 `null`（= 这一维不设限）。
 * 与关键词同一口径——擅自截断会让用户以为自己筛的是那部 41 字的冷门标签。
 */
function normalizeFacetValue(value: unknown): string | null {
  const raw = normalizeTrimmedString(value);
  return raw && raw.length <= LOCAL_FACET_VALUE_MAX_LEN ? raw : null;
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

function normalizeSortKey(value: unknown): LibrarySortKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VALID_SORT_KEYS, value)
    ? (value as LibrarySortKey)
    : 'lastScannedAt';
}

function normalizeSort(value: Partial<LibrarySort> | null | undefined): LibrarySort {
  return {
    by: normalizeSortKey(value?.by),
    direction: value?.direction === 'asc' ? 'asc' : 'desc',
  };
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
    keyword: normalizeKeyword(input.keyword),
    mediaKind: normalizeMediaKind(input.mediaKind),
    yearRange: normalizeYearRange(input.yearRange),
    hasSubtitle: normalizeHasSubtitle(input.hasSubtitle),
    availability: normalizeAvailability(input.availability),
    versionCount: normalizeVersionFilter(input.versionCount),
    genre: normalizeFacetValue(input.genre),
    country: normalizeFacetValue(input.country),
    actor: normalizeFacetValue(input.actor),
    director: normalizeFacetValue(input.director),
    sort: normalizeSort(input.sort),
    cursor: normalizeTrimmedString(input.cursor),
    pageSize: normalizePageSize(input.pageSize),
  };
}

/** 两个已规范化查询是否等价（不含运行时 `signal`，可用于地址、缓存键与脏检查） */
export function sameNormalizedLibraryQuery(a: LibraryQuery, b: LibraryQuery): boolean {
  return (
    a.rootId === b.rootId &&
    a.keyword === b.keyword &&
    a.mediaKind === b.mediaKind &&
    a.yearRange.from === b.yearRange.from &&
    a.yearRange.to === b.yearRange.to &&
    a.hasSubtitle === b.hasSubtitle &&
    a.availability === b.availability &&
    a.versionCount === b.versionCount &&
    a.genre === b.genre &&
    a.country === b.country &&
    a.actor === b.actor &&
    a.director === b.director &&
    a.sort.by === b.sort.by &&
    a.sort.direction === b.sort.direction &&
    a.cursor === b.cursor &&
    a.pageSize === b.pageSize &&
    a.workIds.length === b.workIds.length &&
    a.workIds.every((id, index) => id === b.workIds[index])
  );
}
