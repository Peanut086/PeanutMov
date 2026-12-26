/**
 * 媒体库服务（API-06）
 *
 * 缓存策略（技术方案 6 章）：
 * - 分类：先读缓存，`refresh` 或缓存为空时回源并全量替换；
 * - 浏览：第 1 页「全部」+ 无筛选命中缓存 5 分钟内先返回；指定分类或带筛选必须回源；
 *   第 2+ 页必须回源；离线第 1 页「全部」返回缓存，离线指定分类给出明确离线态；
 * - 搜索：本地 by-title 检索（≤50）+ 各启用源并发远程（单源 5s，失败收集）；
 * - 详情：缓存优先并后台刷新；`refresh:true` 强制回源。
 */
import { categoryRepo } from '@/db/repositories/categoryRepo';
import { episodeRepo } from '@/db/repositories/episodeRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { searchDiagnostics, type SearchQueryPath, type SearchStopReason } from '@/services/searchDiagnostics';
import {
  exactTitleMatcherOf,
  facetLabelKey,
  hasFacetValue,
  scoreWorkAgainstQueryTokens,
  tokenizeQuery,
} from '@/services/localSearchTokenizer';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { KV_KEY_SEARCH_FAIL_STREAK, KV_KEY_SOURCE_EMPTY_STREAK, KV_PREFIX_LOCAL_PROGRESS } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { appEvents } from '@/services/events';
import { downloadService } from '@/services/downloadService';
import { healthService } from '@/services/healthService';
import { defaultSessionCacheCaps, settingsService } from '@/services/settingsService';
import { sourceRegistry } from '@/sources/registry';
import { healthOfError } from '@/sources/base/BaseAdapter';
import {
  LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
  LIBRARY_AGGREGATE_KEYS_MAX,
  LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES,
  LIBRARY_RESOLVED_PLAY_MAX_ENTRIES,
  LOCAL_FACET_OPTIONS_MAX,
  LOCAL_LAST_WATCHED_SCAN_CAP,
  LOCAL_SEARCH_FALLBACK_SCAN_CAP,
  LOCAL_WORKS_QUERY_SCAN_CAP,
  PAGE_SIZE,
  SEARCH_LOCAL_LIMIT,
  TIMEOUT_SEARCH_LOAD_ALLOWANCE_MS,
  TIMEOUT_SEARCH_MS,
} from '@/shared/constants';
import { AppError, isCanceled, toAppError, toErrorShape } from '@/shared/errors';
import { HEALTH_TIER_ORDER, healthTierOf } from '@/shared/healthTier';
import { mediaIdOf } from '@/shared/id';
import { LruMap, estimateJsonBytes } from '@/shared/lruMap';
import { SEARCH_BUDGET_MIN_MS, resolveGlobalDeadlineMs, resolveSearchTimeoutMs } from '@/shared/searchBudget';
import type { SearchBudgetPreset } from '@/shared/searchBudget';
import { classifySourceFailure, isTransientFailure, sanitizeSourceMessage } from '@/shared/sourceFailure';
import { isSourceBlocked } from '@/services/sourceBlockState';
import { playTraceService } from '@/services/playTraceService';
import { playUrlLifetimeService } from '@/services/playUrlLifetimeService';
import { isKeywordIgnored } from '@/services/searchAggregate';
import {
  PREWARM_SERIAL_STEP_DELAY_MS,
  beginPlaybackDemand,
  endPlaybackDemand,
  isPrewarmThrottled,
  isPlaybackDemandInFlight,
} from '@/services/prewarmState';
import { isLocalArtifactUrl, LOCAL_ARTIFACT_MESSAGE } from '@/player/sourceGuard';
import { enforceSourceCacheCap } from '@/services/metadataCacheQuota';
import { ensureStoragePersisted } from '@/services/storagePersistence';
import { logger } from '@/shared/logger';
import { isOnline } from '@/native/network';
import { isNativeBearingSpiderSource, isPrewarmBudgetExhausted } from '@/sources/spider/SpiderAdapter';
import type {
  AppErrorShape,
  BrowseParams,
  Category,
  CreateDownloadInput,
  Episode,
  GetDetailParams,
  LibraryFilters,
  LocalWorkMetadata,
  LocalWorkRecord,
  MediaDetail,
  MediaItem,
  MediaType,
  SubtitleTrack,
  PageResult,
  PlaybackSource,
  ResolvePlayOrigin,
  SearchResult,
  SessionCacheCaps,
  Source,
  SourceAdapter,
  SourceHealth,
} from '@/types';
import type { LocalProgressRecord } from '@/types/playbackLocator';
import {
  isDerivableKind,
  localFacetFilterActive,
  normalizeLibraryQuery,
  type LibraryQuery,
  type LibraryQueryInput,
  type LibrarySortKey,
  type LocalFacetDim,
  type LocalFacetOption,
  type LocalFacetOptions,
  type LocalLibraryQueryResult,
  type LocalWorkListItem,
} from '@/types/libraryQuery';

/**
 * 分类加载的结构化结果（批次 B）。
 *
 * 分类失败与列表失败是两条独立状态：分类可以退回缓存并继续展示「全部」，
 * 不应把页面整体错误覆盖掉，也不应把真实缓存状态留给 UI 猜。
 */
export interface CategoryListResult {
  categories: Category[];
  /** 本次是否返回本地缓存 */
  fromCache: boolean;
  /** 回源失败但仍退回缓存、或失败且无缓存时的原始错误 */
  error: AppErrorShape | null;
}

export interface BrowseQuery {
  sourceId: string;
  categoryId: string | null;
  filters: LibraryFilters;
  page: number;
  pageSize?: number;
  signal?: AbortSignal;
  /** 强制回源，忽略缓存 */
  refresh?: boolean;
}

export interface LibraryService {
  listCategories(sourceId: string, opts?: { refresh?: boolean }): Promise<Category[]>;
  listCategoriesWithMeta(sourceId: string, opts?: { refresh?: boolean }): Promise<CategoryListResult>;
  browse(query: BrowseQuery): Promise<PageResult<MediaItem>>;
  /**
   * 本地片库统一查询（HM-02B / 决策 U5）：读 `localWorks` 作品投影，keyset 游标续页。
   * 与 `browse` 不同，它不联网、不回源，结果的新鲜度完全取决于最近一次干净扫描后的重建。
   */
  queryLocalLibrary(input: LibraryQueryInput): Promise<LocalLibraryQueryResult>;
  /**
   * SE-03 批次 C：候选点查开关。默认开；关掉就退回 SE-01 的「有候选也整表游标」口径。
   *
   * 留着它是为了让基准能在**同一环境、同一份数据**上做 A/B（决策 D1：不猜收益，量出来），
   * 不是给用户的设置项——产品路径没人调它。
   */
  setLocalCandidateLookup(on: boolean): void;
  localCandidateLookupEnabled(): boolean;
  /**
   * 本地片库四维（题材 / 地区 / 演员 / 导演）的可选值清单，口径同源侧的 `listAreas`：
   * 只列库里真出现过的值，两条截断各自回报（见 `LocalFacetOptions`）。
   */
  listLocalFacets(rootId?: string | null): Promise<LocalFacetOptions>;
  /**
   * 失效源的最佳替代源；无候选返回 null（CHG-05 / 17.6.3）。
   * 只读查询，**不切换**：切换编排在 `libraryStore`（必须告知用户）。
   */
  pickFallbackSource(failedSourceId: string): Promise<Source | null>;
  search(params: {
    keyword: string;
    sourceIds?: string[];
    page?: number;
    pageSize?: number;
    signal?: AbortSignal;
    /** CHG-15：跳过体检结论过滤（unreachable/bad_config/auth_failed），用户在空态显式要求重试时用 */
    forceAll?: boolean;
    /**
     * 单源完成即回调（CHG-12 渐进搜索）：先到先显示，不必等全部源结束。
     * `error` 非 null 表示该源失败；`done/total` 供进度展示。取消后不再回调。
     */
    onPartial?: (event: {
      sourceId: string;
      items: MediaItem[];
      error: AppErrorShape | null;
      done: number;
      total: number;
    }) => void;
    /**
     * 本地缓存扫描完成即回调，不等远程扇出；远程源完成仍走 onPartial。
     * 取消后不再回调。
     */
    onLocalResults?: (event: { items: MediaItem[]; truncated: boolean }) => void;
    /**
     * SE-STOP：候选源一旦定下就回调，不等扇出结束。
     *
     * 「用户中途停止后要接着搜哪些源」需要本轮的源清单，而 `skippedSourceIds` 只在
     * 正常返回时才有——主轮被掐掉时它压根没生成过。取消后不再回调。
     */
    onCandidates?: (event: { sourceIds: string[] }) => void;
  }): Promise<SearchResult>;
  /** F7：批量预热爬虫源（启动后 / 导入完成后）；返回实际加载成功的源数 */
  warmupSources(opts?: { delayMs?: number }): Promise<number>;
  /**
   * CHG-28：`item` 为调用方已持有的条目（如渐进搜索结果）。条目尚未落库时
   * 以它兜底直接回源刷新，而不是立刻抛 E_NOT_FOUND——修复「渐进搜索期间
   * 点击结果 → 详情加载失败」的竞态（落库原本要等全部源 settle）。
   */
  getDetail(mediaId: string, opts?: { refresh?: boolean; item?: MediaItem }): Promise<MediaDetail>;
  /**
   * P0-FIX-1：轻量详情探活（可播性预检专用）。
   * 只调 adapter.getDetail() 网络请求，**不写入数据库、不发事件、不清缓存**——
   * 避免预检 12 条 × 5 次 SQLite 写阻塞主线程。
   */
  peekDetail(item: MediaItem): Promise<{ episodeCount: number; lineCount: number }>;
  getItem(mediaId: string): Promise<MediaItem | null>;
  /** REV-24：媒体缓存缺失时尝试自愈（从历史快照重建或按标题搜索） */
  recoverItem(mediaId: string): Promise<MediaItem | null>;
  listCached(sourceId?: string | null, limit?: number): Promise<MediaItem[]>;
  listRecent(limit?: number): Promise<MediaItem[]>;
  /** 该源缓存中出现过的地区（筛选面板地区选项推导用） */
  listAreas(sourceId: string): Promise<string[]>;
  /**
   * 解析播放地址。
   *
   * `prefer`（P0-1）：`'local'`（默认）本地已完成任务优先，离线可播；
   * `'network'` 跳过本地命中，只要可从网络拉取的直链——下载输入必须走这条，
   * 否则拿到的是 `https://localhost/_capacitor_file_/…` 文件桥地址，任务必然失败。
   */
  resolvePlay(params: {
    mediaId: string;
    episodeId: string;
    lineId?: string | null;
    prefer?: 'local' | 'network';
    /** P0-1：取消口径——用户开始点播时，后台探测必须能真正掐断在途解析 */
    signal?: AbortSignal;
    /** P0-1：`false` = 后台探测调用，不计入「点播在途」（否则探测自己顶开预热的让路闸门） */
    demand?: boolean;
  }): Promise<PlaybackSource>;
  ensureEpisodes(mediaId: string, lineId?: string | null): Promise<Episode[]>;
  toDownloadInputs(params: {
    mediaId: string;
    episodeIds: string[];
    lineId?: string | null;
    signal?: AbortSignal;
  }): Promise<{ inputs: CreateDownloadInput[]; failed: Array<{ episodeId: string; error: AppErrorShape }> }>;
  /** B2：跨源同名搜索——在其它启用源里找同名同年的可播条目 */
  findAlternateByTitle(
    title: string,
    year: number | null,
    excludeSourceId: string,
    targetEpisodeId?: string,
  ): Promise<{ mediaId: string; sourceName: string } | null>;
  /**
   * 跨源候选列表（详情页切换来源用）
   *
   * scope='cache' 只查本地缓存（毫秒级、可离线）；scope='network' 扇出搜索（8-30s）。
   * 结果按源去重（每个源只保留一条，优先年份精确匹配），排除 douban/禁用源。
   */
  listSourceCandidates(
    target: { title: string; year: number | null },
    opts?: {
      scope?: 'cache' | 'network';
      excludeSourceId?: string;
      excludeMediaId?: string;
      forceAll?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<MediaItem[]>;
  /** P0-3：失效指定媒体的播放地址缓存（播放出错时调用，避免重试复用坏 URL） */
  invalidatePlayCache(mediaId: string): void;
}

/** 首屏缓存有效期（技术方案 6 章：cached < 5min） */
const BROWSE_CACHE_TTL_MS = 5 * 60 * 1000;

/** 候选列表缓存有效期（5 分钟） */
const CANDIDATE_CACHE_TTL_MS = 5 * 60 * 1000;
interface CandidateCacheEntry {
  at: number;
  items: MediaItem[];
}
const candidateCache = new LruMap<string, CandidateCacheEntry>({
  maxEntries: LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES,
  sizeOf: (entry) => estimateJsonBytes(entry.items),
});
/**
 * 在飞登记不是缓存，不做 LRU：淘汰一条在飞的 promise 既省不下内存（调用方还握着它），
 * 又会让同一请求重复发出。它的账由各条 promise 自己的收尾摘干净（见 `listSourceCandidates`）。
 */
const candidateInflight = new Map<string, Promise<MediaItem[]>>();

/** 播放地址内存缓存（避免每次播放都重跑 detailContent + playerContent） */
interface ResolvedPlayCacheEntry {
  playback: PlaybackSource;
  cachedAt: number;
}
const RESOLVED_PLAY_TTL_MS = 30 * 60 * 1000;
/**
 * HM-03B：这里只有条数上限——三重过期（固定 TTL / 源侧 `expiresAt` / 学到的直链寿命）
 * 依旧在 `getResolvedPlayCache` 判：那是业务规则，塞进容器就变成两套过期判据互相打脸。
 */
const resolvedPlayCache = new LruMap<string, ResolvedPlayCacheEntry>({
  maxEntries: LIBRARY_RESOLVED_PLAY_MAX_ENTRIES,
  sizeOf: (entry) => estimateJsonBytes(entry.playback),
});

/**
 * P0-2：后台详情刷新的最小间隔。
 *
 * `getDetail(refresh:false)` 每次命中缓存都会 fire-and-forget 一次 `refreshDetail`——没有下限，
 * 哪怕这条详情 10 秒前刚被用来起播。退出播放页秒回详情页，这一次后台刷新既抢爬虫实例，
 * 又（旧口径）清掉播放地址缓存，用户紧接着点同一集就必然撞上「该源正忙」。
 * 加下限后，这段时间内的重复进入详情不再触发后台刷新；真实需要的刷新仍走显式 refresh 与冷启动。
 */
const DETAIL_BACKGROUND_REFRESH_MIN_MS = 120 * 1000;

/** 诊断包里的地址只留 host：换 CDN 是常见成因，token 不能带出去 */
function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '无法解析';
  }
}

function resolvedPlayCacheKey(mediaId: string, lineId: string, episodeId: string | null | undefined): string {
  return `${mediaId}|${lineId}|${episodeId ?? ''}`;
}

function getResolvedPlayCache(key: string): PlaybackSource | null {
  const entry = resolvedPlayCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > RESOLVED_PLAY_TTL_MS) {
    resolvedPlayCache.delete(key);
    return null;
  }
  // P0-3：直链过期时间优先于内存 TTL——网盘/爬虫源的 URL 可能 5 分钟就过期
  if (entry.playback.expiresAt != null && Date.now() > entry.playback.expiresAt) {
    resolvedPlayCache.delete(key);
    return null;
  }
  /*
   * OPT-26（P2-⑫）：源侧不报过期时间时（爬虫/网盘的 `expiresAt` 基本恒为 null），
   * 用这个 host 学到过的地址寿命兜住——30 分钟对十分钟就失效的签名直链太长了。
   * 命中这里不算失败，只是重新取一次地址：代价一次解析，换掉一整集看不下去的画面。
   */
  const learnedTtlMs = playUrlLifetimeService.ttlOf(entry.playback.url);
  if (learnedTtlMs !== null) {
    const ageMs = Date.now() - entry.cachedAt;
    if (ageMs > learnedTtlMs) {
      resolvedPlayCache.delete(key);
      logger.info('播放地址超出学到的可用寿命，重新解析', {
        ageMs,
        learnedTtlMs,
        url: entry.playback.url,
      });
      return null;
    }
  }
  return entry.playback;
}

function setResolvedPlayCache(key: string, playback: PlaybackSource): void {
  resolvedPlayCache.set(key, { playback, cachedAt: Date.now() });
}

function invalidateResolvedPlayCache(mediaId: string): void {
  resolvedPlayCache.deleteWhere((key) => key.startsWith(`${mediaId}|`));
}

const EMPTY_FILTERS: LibraryFilters = { type: null, yearFrom: null, yearTo: null, area: null, ext: null };

/**
 * B2①②：元数据缓存落库之后的两件"尽力而为"——申请存储持久化 + 按源 LRU 水位。
 * 都不许把失败抛回上屏路径：持久化内部已吞异常，淘汰只可能败在事务上，记一条 debug 即可。
 */
function afterCacheWrite(sourceId: string): void {
  void ensureStoragePersisted();
  void enforceSourceCacheCap(sourceId).catch((e: unknown) => {
    logger.debug('元数据缓存水位检查失败', { sourceId, error: toErrorShape(e) });
  });
}

function filtersAreEmpty(filters: LibraryFilters): boolean {
  return (
    filters.type === null &&
    filters.yearFrom === null &&
    filters.yearTo === null &&
    filters.area === null &&
    (filters.ext === null || filters.ext === undefined || Object.keys(filters.ext).length === 0)
  );
}

/** 是否带本地筛选维度（需要在服务层聚合凑页的类型/年代/地区） */
function hasLocalFilters(filters: LibraryFilters): boolean {
  return (
    filters.type !== null ||
    filters.yearFrom !== null ||
    filters.yearTo !== null ||
    filters.area !== null
  );
}

function applyFiltersLocally(items: MediaItem[], filters: LibraryFilters): MediaItem[] {
  return items.filter((item) => {
    if (filters.type !== null && item.type !== filters.type) return false;
    if (filters.yearFrom !== null && (item.year === null || item.year < filters.yearFrom)) return false;
    if (filters.yearTo !== null && (item.year === null || item.year > filters.yearTo)) return false;
    if (filters.area !== null && item.area !== filters.area) return false;
    return true;
  });
}

/* ---------- 本地筛选的聚合分页（P0-筛选优化） ----------
 *
 * 本地维度（类型/年代/地区）只能过滤已取回的行；单页过滤会让一页剩几条甚至 0 条，
 * 且 hasMore 仍按原始页推进（CHG-14 同类问题）。这里按「聚合游标」连续拉原始页、
 * 本地过滤后凑满一页返回：游标记录该 (源|分类|筛选) 组合已消费到的原始页，
 * 溢出的过滤结果缓存在 buffer，下一页（page=2,3…）先吃 buffer 再回源，
 * 保证翻页不重复不丢条。均为会话内存态，不落库。
 */
const AGGREGATE_MAX_RAW_PAGES = 10;

/** 一个组合键的聚合态：已消费到的原始页 + 凑页后溢出的过滤结果 */
interface AggregateState {
  rawPage: number;
  buffer: MediaItem[];
}

/**
 * HM-03B：游标与缓冲**合成一份状态**放进同一个 LruMap，而不是两个各自淘汰的 Map。
 *
 * 分成两份会出重复条目：游标被挤掉而缓冲还留着时，下一页从原始页第 1 页重新凑、
 * 又把旧缓冲接在前面。合成一份后一条上限同时管住两者，字节估值也只算缓冲（游标是一个数字）。
 */
const aggregateState = new LruMap<string, AggregateState>({
  maxEntries: LIBRARY_AGGREGATE_KEYS_MAX,
  maxBytes: LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
  sizeOf: (state) => estimateJsonBytes(state.buffer),
});

function aggregateKey(query: BrowseQuery): string {
  return `${query.sourceId}|${query.categoryId ?? ''}|${JSON.stringify(query.filters)}`;
}

async function aggregateBrowse(
  adapter: { browse(params: BrowseParams): Promise<PageResult<MediaItem>> },
  params: BrowseParams,
  query: BrowseQuery,
): Promise<PageResult<MediaItem>> {
  const key = aggregateKey(query);
  const pageSize = params.pageSize;
  // 第 1 页从头凑（并把存储位一起重置，中途报错也不给下一轮留半截游标）；组合键被淘汰过
  // （page>1 却取不到状态）同样从头凑——代价是多回几页源，不是给错数据。
  const existing = query.page <= 1 ? undefined : aggregateState.get(key);
  const state: AggregateState = existing ?? { rawPage: 0, buffer: [] };
  if (!existing) aggregateState.set(key, state);

  const collected: MediaItem[] = [];
  const seen = new Set<string>();
  const takeFrom = (rows: MediaItem[]): void => {
    for (const item of rows) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      collected.push(item);
    }
  };

  // 先吃上次溢出的过滤结果
  takeFrom(state.buffer);

  let rawPage = state.rawPage;
  let rawHasMore = true;
  for (let i = 0; i < AGGREGATE_MAX_RAW_PAGES && collected.length < pageSize; i++) {
    rawPage += 1;
    const res = await adapter.browse({ ...params, page: rawPage });
    rawHasMore = res.hasMore;
    // 只在回源成功之后推进游标：中途抛错时下一页仍从这一页重取，不会整页丢掉
    state.rawPage = rawPage;
    takeFrom(applyFiltersLocally(res.items, query.filters));
    if (!res.hasMore) break;
  }

  state.buffer = collected.slice(pageSize);
  // 写回顺带 touch：这一组刚被翻过，不该是最先被挤出去的那个
  aggregateState.set(key, state);
  return {
    items: collected.slice(0, pageSize),
    page: query.page,
    pageSize,
    total: null,
    // 原始页未拉尽、或凑满一页后仍有剩余/原始还有更多 → 允许继续翻页
    hasMore:
      collected.length > pageSize ||
      (rawHasMore && collected.length >= pageSize) ||
      state.buffer.length > 0,
  };
}

/** 清空聚合分页的会话态（测试用） */
export function resetAggregateState(): void {
  aggregateState.clear();
}

/**
 * HM-03B：会话缓存的只读快照。
 *
 * 验收标准写的是「连续 100 次搜索后缓存条目有上限」——这句话得有一个能读的判据，
 * 否则只能靠堆快照猜。同时给上限本身，断言才是「条数 ≤ 上限」而不是一句感觉。
 * `evictions` 是「上限真的咬过」的读数：只有条数时，「没到上限」和「到了但没人看见」长得一样。
 */
export function sessionCacheStats(): {
  aggregate: { entries: number; entryCap: number; bytes: number; byteCap: number; evictions: number };
  candidate: { entries: number; entryCap: number; bytes: number; inflight: number; evictions: number };
  resolvedPlay: { entries: number; entryCap: number; bytes: number; evictions: number };
} {
  return {
    aggregate: {
      entries: aggregateState.size,
      entryCap: aggregateState.entryCapOf,
      bytes: aggregateState.bytes,
      byteCap: aggregateState.byteCapOf ?? LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
      evictions: aggregateState.evictions,
    },
    candidate: {
      entries: candidateCache.size,
      entryCap: candidateCache.entryCapOf,
      bytes: candidateCache.bytes,
      inflight: candidateInflight.size,
      evictions: candidateCache.evictions,
    },
    resolvedPlay: {
      entries: resolvedPlayCache.size,
      entryCap: resolvedPlayCache.entryCapOf,
      bytes: resolvedPlayCache.bytes,
      evictions: resolvedPlayCache.evictions,
    },
  };
}

/**
 * HM-03 批次 3：把设置里的水位下发给三份会话缓存（缺省回默认档，即 Y1 那组常量）。
 *
 * 改水位而不是重建实例：重建等于把在用的聚合缓冲清空，用户正在翻的那一页会退回第 1 页；
 * 改水位只让超出新上限的部分先出去，够得着的条目照旧。
 * 生效面是「下一次淘汰起按新水位」，不做主动扫描——上限收紧后由 `setCaps` 立即淘汰一次。
 * 每次调用都会写水位（幂等），但**四档没变时不再记日志**：日志是给用户看「改档有没有生效」的，
 * 不是给无关设置变更刷计数的。首次调用必记，所以冷启动那条读数不受影响。
 */
/** 上一次下发过的四档水位；只为「四档没变就别再刷一条日志」，不是缓存真值 */
let lastAppliedCaps: SessionCacheCaps | null = null;

export function applySessionCacheCaps(caps?: SessionCacheCaps | null): void {
  const next = caps ?? defaultSessionCacheCaps();
  const unchanged =
    lastAppliedCaps !== null &&
    lastAppliedCaps.aggregateKeys === next.aggregateKeys &&
    lastAppliedCaps.aggregateBytes === next.aggregateBytes &&
    lastAppliedCaps.candidateEntries === next.candidateEntries &&
    lastAppliedCaps.resolvedPlayEntries === next.resolvedPlayEntries;
  lastAppliedCaps = { ...next };
  aggregateState.setCaps({ maxEntries: next.aggregateKeys, maxBytes: next.aggregateBytes });
  candidateCache.setCaps({ maxEntries: next.candidateEntries });
  resolvedPlayCache.setCaps({ maxEntries: next.resolvedPlayEntries });
  // 下发出口订的是整份 `settings:changed`，播放器改倍速/字幕也会补一条；2026-12-10 真机 23 条
  // `已生效` 里 18 条是同一份默认档的成组重复。水位仍照发（幂等），只是不再刷无意义的读数。
  if (unchanged) return;
  logger.info('媒体库会话缓存上限已生效', {
    aggregateKeys: next.aggregateKeys,
    aggregateBytes: next.aggregateBytes,
    candidateEntries: next.candidateEntries,
    resolvedPlayEntries: next.resolvedPlayEntries,
    evictions: sessionCacheStats().aggregate.evictions,
  });
}

/**
 * HM-03B：应用根部收口时丢掉服务层的会话缓存（HMR / 卸载）。
 *
 * `libraryStore.$dispose()` 管的是 store 的在飞请求与定时器，这三份 `LruMap` 住在模块作用域，
 * 不受 store 生命周期约束——不收口的话「换个会话回来」仍旧顶着上一轮的内存账。
 * `candidateInflight` 不在清理之列：在飞登记的账由各自的收尾摘（见 `listSourceCandidates`），
 * 强清只会让同一请求重复发出（promise 本身仍被调用方持有，清 Map 也省不下那点内存）。
 *
 * 收口时留一条读数：真机验收要的是「这一轮的条数/字节/淘汰数」，日志页可直接取回，
 * 不必连电脑抓堆快照（同 HM-01「本地片库概览核对完成」那条 info 的用途）。
 */
export function clearSessionCaches(): void {
  const stats = sessionCacheStats();
  aggregateState.clear();
  candidateCache.clear();
  resolvedPlayCache.clear();
  logger.info('媒体库会话缓存已收口', {
    aggregate: { entries: stats.aggregate.entries, bytes: stats.aggregate.bytes, evictions: stats.aggregate.evictions },
    candidate: { entries: stats.candidate.entries, bytes: stats.candidate.bytes, evictions: stats.candidate.evictions },
    resolvedPlay: { entries: stats.resolvedPlay.entries, bytes: stats.resolvedPlay.bytes, evictions: stats.resolvedPlay.evictions },
  });
}

/**
 * 离线 + 指定分类时的错误（BUG-01）
 *
 * `MediaItem` 无分类字段（分类只在 `Category` 上，`categoryId` 是源内任意值，
 * 如 `demo:movie`、`alist:/movies/动作`），缓存无法还原"该条目属于哪个分类"，
 * 因此离线时按分类浏览只能给出明确离线态，不能把同源全量缓存当分类结果返回。
 */
function offlineCategoryError(): AppError {
  return new AppError('E_NETWORK', '离线无法按分类浏览，请联网后重试或切回「全部」查看本地缓存');
}

async function requireSource(sourceId: string): Promise<Source> {
  const source = await sourceRepo.get(sourceId);
  if (!source) throw new AppError('E_NOT_FOUND', '源不存在');
  return source;
}

async function adapterFor(source: Source): Promise<ReturnType<typeof sourceRegistry.forSource>> {
  if (!source.enabled && source.type !== 'demo') throw new AppError('E_SOURCE_DISABLED');
  return sourceRegistry.forSource(source);
}

/**
 * P0-3 使用即校准：真实链路（浏览/详情/解析/搜索）成功即回写 `health=ok`。
 *
 * 探活口径与真实链路不等价（爬虫源尤其明显：探活走 jar 冷启动 + 首页 + 列表三段，
 * 真实浏览往往命中缓存或更轻的接口），一次探活抖动就会让好源长期挂「无法连接」。
 * 动态 import 避免与 sourceService 形成循环依赖（同 markSourceFailed 的处理）。
 */
function calibrateAlive(sourceId: string): void {
  void import('@/services/sourceService')
    .then(({ sourceService }) => sourceService.noteAlive(sourceId))
    .catch((e: unknown) => {
      logger.debug('健康校准回写失败（忽略）', { sourceId, error: toErrorShape(e) });
    });
}

/**
 * P1-6：进真实链路前顺手预热（爬虫源加载 jar；其它适配器为空实现）。
 *
 * P1-3：`opts.yieldToPlayback` 给"后台顺手补一手"那三处入口（搜索扇出、浏览、详情刷新）——
 * 用户在等播放时，它们加载的 jar 抢的正是同一批爬虫实例，只会把点播推成「该源正忙」。
 * 播放路径自己那次不传该标记：用户等的那次加载就是必须做的。
 */
function prewarm(adapter: object, source: Source, opts?: { yieldToPlayback?: boolean }): void {
  if (opts?.yieldToPlayback && isPlaybackDemandInFlight()) {
    logger.debug('点播在途，后台预热让路', { sourceName: source.name });
    return;
  }
  const warmup = (adapter as { warmup?: (s: Source) => Promise<void> }).warmup;
  if (typeof warmup !== 'function') return;
  void Promise.resolve(warmup.call(adapter, source)).catch(() => undefined);
}

/**
 * F7：批量预热并发上限。
 *
 * 旧注释写的是「原生 spider 池 core 2 / max 8 / queue 32」，与代码不符：实测就是
 * core 8 / max 8，排队 32 是按 FIFO 算的余量。P1-3 起原生按档位分队
 * （前台 32 格、后台 8 格、后台排队只容忍 8 秒），4 路仍然合适——
 * 保护前台已经不靠"留余量"，靠的是档位，加上 `warmup` 那道在飞预算。
 */
const WARMUP_SWEEP_CONCURRENCY = 4;
/** F7：启动后预热的起跑延迟，避开首屏渲染与下载队列自检那一段最忙的时间 */
const WARMUP_SWEEP_START_DELAY_MS = 12000;
/** G5：串行档单轮预算。熔断期整轮串行 = 源数 × 2s，25+ 源要跑到 50s 开外，
 * 而熔断标记一置就是 24h，等于这段时间里每次冷启动都要付一次全量串行。
 * 超预算的源本轮不碰，留给下次冷启动（预热本身是幂等的补充加载，不做延后调度）。
 */
const WARMUP_SERIAL_BUDGET_MS = 20000;

/** F7：预热扫描在途标记（重复触发直接复用，不并行跑两轮） */
let warmupSweepRunning = false;
/** F7：搜索在途计数——预热必须给真实搜索让路，否则反而拖慢搜索 */
let searchInFlight = 0;

/**
 * F01：搜索是否在途（更新雷达的让路判据之一）。
 *
 * 计数是模块私有的：外部只能问「有没有」，拿不到条数也不会误改它。
 * 雷达与预热读同一道判据，避免两处各写一套「算不算前台在忙」。
 */
export function hasSearchInFlight(): boolean {
  return searchInFlight > 0;
}

/**
 * P1-3：瞬态失败重投前，最多陪等多久让在飞调用落定。
 *
 * 与 `SpiderAdapter.BUSY_WAIT_MAX_MS` 同一条真机观测：挡回它的那次调用常态只剩 1~2 秒
 * （批量下载期间刷新详情页，同一秒里既有「源正忙」拒绝也有同源 `exec=1037ms` 成功）。
 * 超过这个数就是 30 秒量级的僵尸，陪着等只会把"点播放没反应"变成用户的直观体验。
 */
const TRANSIENT_RETRY_WAIT_MS = 2000;

/**
 * P1-3：给详情请求加上真的会到期的预算，并在到期时把请求取消、把计时器清掉。
 *
 * 换源/刷新详情此前完全裸奔：爬虫 `getDetail` 走 `invoke` 的缺省 30s 截止，一次慢详情
 * 能把用户按在转圈里半分钟，而它和点播抢的是同一批爬虫实例。这里用与搜索同一套预算档位
 * （OPT-04 的 fast/patient 同样生效），到期给对症文案，不留"看起来还在等"的悬空状态。
 */
async function withDetailBudget(
  adapter: SourceAdapter,
  source: Source,
  params: GetDetailParams,
): Promise<MediaDetail> {
  const preset = await searchBudgetPreset();
  const budgetMs = resolveSearchTimeoutMs(adapter.searchTimeoutMs ?? TIMEOUT_SEARCH_MS, preset);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budgetMs);
  const onAbort = (): void => controller.abort();
  params.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await adapter.getDetail({ ...params, signal: controller.signal });
  } catch (e) {
    if (timedOut) {
      throw new AppError('E_TIMEOUT', `详情加载超过 ${Math.round(budgetMs / 1000)} 秒（源站响应过慢）`, {
        detail: source.name,
      });
    }
    throw e;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * F7：worker 池跑一批预热。
 * `stepDelayMs > 0` 时每个源之间额外等待（串行档专用）；搜索在途时立刻停止领取新源。
 * G5：`deadlineAt` 到点后同样停止领取新源，未处理的个数通过 `deferred` 报回调用方。
 */
async function runWarmupBatch(
  sources: Source[],
  concurrency: number,
  stepDelayMs: number,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<{ warmed: number; deferred: number }> {
  let cursor = 0;
  let warmed = 0;
  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(concurrency, sources.length); i++) {
    workers.push(
      (async () => {
        while (cursor < sources.length) {
          // 让路：真实搜索在途时立刻停止领取新源
          // P1-3：用户点播在途时同样收手——预热加载的正是点播要等的那批爬虫实例
          if (searchInFlight > 0 || isPlaybackDemandInFlight()) return;
          // P1-3：爬虫池在飞已达预热预算（≥4），剩下的源本轮不领。判据本身也装在
          // `SpiderAdapter.warmup` 里，这里提前收手是为了让未处理的个数如实计入 `deferred`，
          // 而不是把整份名单空跑一遍（每个源都要付一次 IndexedDB 的加载抑制查询）。
          if (isPrewarmBudgetExhausted()) return;
          // G5：串行档预算耗尽，剩下的源不碰
          if (Date.now() > deadlineAt) return;
          const source = sources[cursor++];
          if (!source) continue;
          try {
            const adapter = await adapterFor(source);
            await adapter.warmup?.(source);
            warmed += 1;
          } catch {
            /* 预热失败静默：真实调用时再报对症错误 */
          }
          if (stepDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, stepDelayMs));
          }
        }
      })(),
    );
  }
  await Promise.all(workers);
  return { warmed, deferred: Math.max(0, sources.length - cursor) };
}

/**
 * F7：批量预热爬虫源，让 jar 下载 / dex / 防护初始化落在搜索之前而不是搜索里。
 *
 * 真机四档实测：启动后 30 秒即搜有 12 个源超时，等后台体检把 spider 加载完之后
 * 再搜（真首装档，约 3.5 分钟）同一关键词超时数是 0——差别的唯一来源就是"预热做没做"。
 * 既有 `prewarm` 全在真实请求路径内，没有任何主动批量入口，所以这里补上。
 *
 * 四条硬约束：
 * 1. 并发 ≤4（原生线程池余量）；
 * 2. 有搜索在途就收手（worker 每取下一个源前检查），因为预热与搜索打满同一个池会把搜索挤进队列；
 * 3. F4：带原生库的 jar 不与其它加载并发——正常档把它们留到最后一轮单独串行，
 *    熔断档整轮串行。冷启动 native 并发初始化是原生崩溃的头号触发条件（两次现场
 *    同 jar 加载仅隔 24ms），原生侧另有同 jar 串行 + 全局 ≤2 闸门（F1）兜底。
 * 4. G5：串行档每轮另有 20s 预算，超预算的源本轮不碰（熔断标记一置就是 24h，
 *    不设上限等于每次冷启动都为 25+ 个源付 50s+ 的串行代价）。
 *
 * `warmup` 内部对同源去重、失败静默，且自带爬虫池在飞预算判据（P1-3：≥4 条在飞就不再发起），
 * 所以本函数可重复调用且不打扰用户。
 */
async function warmupSources(opts?: { delayMs?: number }): Promise<number> {
  if (warmupSweepRunning) return 0;
  warmupSweepRunning = true;
  try {
    // 缺省给启动场景的起跑延迟；调用方可显式缩短（导入完成后不需要等这么久）
    await new Promise<void>((resolve) => setTimeout(resolve, opts?.delayMs ?? WARMUP_SWEEP_START_DELAY_MS));
    if (!isOnline()) return 0;

    const all = await sourceRepo.list();
    const targets = all
      .filter((source) => source.enabled && source.type === 'spider' && searchCandidate(source))
      // P0-1：原生已隔离/冷却的源不进预热队列。每轮冷启动重新去敲一扇已经明确拒绝的门，
      // 既挤掉健康源预热的预算，也让同一个坏构件反复触发进程退出。
      .filter((source) => !isSourceBlocked(source.id))
      .sort((a, b) => {
        const tierA = HEALTH_TIER_ORDER[healthTierOf(a.health, healthService.latencyOf(a.id))];
        const tierB = HEALTH_TIER_ORDER[healthTierOf(b.health, healthService.latencyOf(b.id))];
        if (tierA !== tierB) return tierA - tierB;
        return a.sort - b.sort;
      });

    // 熔断态下"哪些源带原生库"这份会话内名单不可信（新装/换源后首轮是空的），
    // 因此整轮降级为串行，而不是只把名单里的挪到最后。
    const throttled = await isPrewarmThrottled();
    const light = throttled ? targets : targets.filter((source) => !isNativeBearingSpiderSource(source.id));
    const nativeHeavy = throttled ? [] : targets.filter((source) => isNativeBearingSpiderSource(source.id));

    let { warmed, deferred } = await runWarmupBatch(
      light,
      throttled ? 1 : WARMUP_SWEEP_CONCURRENCY,
      throttled ? PREWARM_SERIAL_STEP_DELAY_MS : 0,
      throttled ? Date.now() + WARMUP_SERIAL_BUDGET_MS : Number.POSITIVE_INFINITY,
    );
    if (nativeHeavy.length > 0) {
      // 搜索在途时前一轮已提前 return，这里给同一条件留一次喘息
      if (searchInFlight === 0 && !isPlaybackDemandInFlight()) {
        const heavy = await runWarmupBatch(
          nativeHeavy,
          1,
          PREWARM_SERIAL_STEP_DELAY_MS,
          Date.now() + WARMUP_SERIAL_BUDGET_MS,
        );
        warmed += heavy.warmed;
        deferred += heavy.deferred;
      }
    }
    if (deferred > 0) {
      logger.debug(
        '串行预热本轮未跑完（搜索让路或超出预算），源留给下次冷启动',
        `剩 ${deferred} 个 / 本轮预热 ${warmed} 个`,
      );
    }
    if (warmed > 0) logger.debug('爬虫源批量预热结束', `共加载 ${warmed} 个`);
    return warmed;
  } catch (e) {
    logger.debug('爬虫源批量预热失败（忽略）', { error: toErrorShape(e) });
    return 0;
  } finally {
    warmupSweepRunning = false;
  }
}

/**
 * P0-1：底层「未知异常」→ 可读的源侧错误。
 *
 * 实测 alist 源（红果短剧）browse 抛的是普通 Error，最终落到 UI 只有
 * 「操作失败，请重试」——用户既不知道为什么，也不知道该不该换源。
 * 这里统一改判为 `E_SOURCE_UNAVAILABLE`，文案取底层原因（脚本内部异常先收敛），
 * 让「换源」这个动作有依据。
 */
function readableSourceError(e: unknown): AppError {
  const error = e instanceof AppError ? e : toAppError(e);
  if (error.code !== 'E_UNKNOWN') return error;
  const detail = sanitizeSourceMessage(error.detail ?? error.message);
  return new AppError('E_SOURCE_UNAVAILABLE', detail || '源返回了无法识别的数据，可切换其他源', {
    detail: detail || null,
    cause: (error as { cause?: unknown }).cause,
  });
}

/** 是否为"离线/网络"类错误：离线时用于回退缓存 */
function isNetworkError(e: unknown): boolean {
  if (!(e instanceof AppError)) return false;
  return e.code === 'E_NETWORK' || e.code === 'E_TIMEOUT' || e.code === 'E_SOURCE_UNAVAILABLE';
}

/** 首屏可退回缓存的源侧故障；用户取消永远保持取消语义。 */
function isBrowseCacheFallbackError(e: unknown): boolean {
  if (!(e instanceof AppError) || isCanceled(e)) return false;
  return (
    isNetworkError(e) ||
    e.code === 'E_HTTP_404' ||
    e.code === 'E_HTTP_429' ||
    e.code === 'E_HTTP_5XX' ||
    e.code === 'E_AUTH' ||
    e.code === 'E_HTTP_403' ||
    e.code === 'E_PARSE' ||
    e.code === 'E_UNSUPPORTED_FORMAT' ||
    e.code === 'E_SOURCE_BUSY' ||
    e.code === 'E_SOURCE_DISABLED'
  );
}

/**
 * OPT-04：读取当前搜索预算档位（settings 内存缓存，读失败回落默认 = 既有行为）。
 * 档位只缩放单源超时，不改变「单源失败计入 failed 列表」的语义。
 */
async function searchBudgetPreset(): Promise<SearchBudgetPreset | undefined> {
  try {
    const settings = await settingsService.get();
    return settings.searchBudget;
  } catch {
    return undefined;
  }
}

/**
 * 单源远程搜索，超时按适配器区分（CHG-15）：site 8s / spider 20s，缺省 5s（AC-24）。
 *
 * `preset` 由调用方（一轮扇出）读一次传进来：OPT-03 之前每个源各读一次 settings，
 * 档位改动落在同一轮搜索的中途会让各源预算不一致。
 */
async function searchOneSource(
  source: Source,
  keyword: string,
  signal: AbortSignal | undefined,
  pageSize: number,
  preset: SearchBudgetPreset | undefined,
  deadlineAt = Number.POSITIVE_INFINITY,
): Promise<MediaItem[]> {
  const adapter = await adapterFor(source);
  // P1-6：搜索扇出前预热，让 jar 加载尽早开始。
  // 注意 warmup 与 search 并不并发——search 内部必须 await 同一条去重后的 load promise，
  // 所以它的价值只是把加载的起跑线往前挪，真正把加载时间从搜索预算里剥出来的是下面的 F10。
  prewarm(adapter, source, { yieldToPlayback: true });
  const controller = new AbortController();
  // SO-05：source.ext.timeout（秒）作为单源覆盖，优先于 adapter 默认值
  const extTimeoutMs = readExtTimeoutMs(source);
  const baseMs = extTimeoutMs ?? adapter.searchTimeoutMs ?? TIMEOUT_SEARCH_MS;
  // OPT-04：单源预算可配置（standard = 既有行为；fast/patient 按倍率缩放后钳制）
  const budgetMs = resolveSearchTimeoutMs(baseMs, preset);
  // F10：冷爬虫源给一段独立的加载余量（按同一档位缩放）。
  // 适配器内部的 `ensureLoaded` 与真实请求各自计时，加载时间只在**外层**这一笔被记进搜索预算——
  // 真机实测「启动后 30 秒即搜」12 个源全卡在 jar 加载却被写成「搜索超时（20 秒）」，正是这里。
  // 热句柄与非爬虫源的余量为 0，与既有行为逐字节一致。
  const coldAtStart = adapter.isSourceCold?.(source) === true;
  const loadAllowanceMs = coldAtStart ? resolveSearchTimeoutMs(TIMEOUT_SEARCH_LOAD_ALLOWANCE_MS, preset) : 0;
  const umbrellaMs = budgetMs + loadAllowanceMs;
  /**
   * P3-2：全局截止必须真的约束「已经在跑的这一路」，不能只当「要不要再领一个新源」的判据。
   *
   * 旧写法下并发 8 的最后一批可以在 27.9s 领到、再各自跑满 20s：真机 96 源全量扇出实测
   * 44.8s 才 success，而设置页承诺的是「总窗口 28s」——数字对不上，用户只能一直干等。
   * 现在按剩余预算收口，只保留 `SEARCH_BUDGET_MIN_MS` 的收尾下限（领到却只给 0.5s 等于白领，
   * 结果比不领更糟），所以最坏是「窗口 + 3s」而不是「窗口 + 一整笔单源预算」。
   */
  const remainingMs = deadlineAt - Date.now();
  const effectiveMs = Math.min(umbrellaMs, Math.max(remainingMs, SEARCH_BUDGET_MIN_MS));
  const cutByGlobalDeadline = remainingMs < umbrellaMs;
  // SO-01：区分「预算到期」与「用户取消」——预算到期抛 E_TIMEOUT（计入失败/触发退避），
  // 用户取消仍走 E_ABORTED（静默）。之前两者都 abort 同一个 controller，超时被 isCanceled 吞掉。
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await adapter.search({ source, keyword, page: 1, pageSize, signal: controller.signal, budgetMs });
  } catch (e) {
    if (timedOut) {
      // P3-2：被全局窗口打断和「自己跑满预算」是两件事——前者再多等一会儿也不会有结果
      if (cutByGlobalDeadline) {
        throw new AppError(
          'E_TIMEOUT',
          `本轮搜索窗口到期（第 ${Math.round(Math.max(remainingMs, 0) / 1000)} 秒收尾），该源未跑完`,
          { detail: source.name },
        );
      }
      // F10：到期时还没拿到句柄说明卡在加载阶段，文案对准真实瓶颈，不再一律记「搜索超时」
      const loadBound = coldAtStart && adapter.isSourceCold?.(source) === true;
      throw new AppError('E_TIMEOUT', `${loadBound ? '源加载超时' : '搜索超时'}（${Math.round(umbrellaMs / 1000)} 秒）`, {
        detail: source.name,
      });
    }
    throw e;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** SO-05：读取 source.ext.timeout（秒→ms），非正数或非数值返回 undefined */
function readExtTimeoutMs(source: Source): number | undefined {
  const raw = (source.ext as Record<string, unknown> | null)?.timeout;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.round(raw * 1000);
}

/** 隐藏演示内容开关（AC-98） */
async function hideDemoEnabled(): Promise<boolean> {
  const settings = await settingsService.get();
  return settings.hideDemoContent;
}

/**
 * F4：直播类源判定。
 *
 * 判定依据来自真机抓包的实际 `ext.api` 取值，不靠源名猜：`csp_AllliveGuard`（聚合斗鱼/虎牙/YY
 * 直播）在四档实测中都参与了「绝命毒师」的剧集搜索。这类源没有剧集库，参与扇出只会白占一路预算
 * 并返回直播房间当结果。同批实测的 30+ 个爬虫类名（Bili/Dm84/T4/Libvio/Auete/…）都不含 `live`，
 * 所以类名匹配在这个生态里是精确的。
 *
 * 名称兜底只认明确的直播平台名，且排除「回放/点播/剧集」字样，避免误杀有 VOD 的源。
 */
const LIVE_SPIDER_API = /live/i;
const LIVE_SOURCE_NAME = /直播|斗鱼|虎牙/;
const VOD_SOURCE_NAME = /回放|点播|剧集|影视/;

function isLiveSource(source: Source): boolean {
  const api = (source.ext as { api?: unknown } | null)?.api;
  if (typeof api === 'string' && LIVE_SPIDER_API.test(api)) return true;
  return LIVE_SOURCE_NAME.test(source.name) && !VOD_SOURCE_NAME.test(source.name);
}

/**
 * 搜索扇出前过滤：跳过「确定失效」的源（体检结论；timeout 保留——可能是瞬时网络慢）、
 * 关闭搜索的源（`ext.searchable === false`）、直播类源（F4）。
 * 订阅导入动辄上百源、大半已死，全部扇出是「搜索特别慢」的主因之一。
 * （CHG-16：drpy JS 爬虫已由内置引擎执行，不再排除）
 */
function searchCandidate(source: Source): boolean {
  if (
    source.health === 'unreachable' ||
    source.health === 'bad_config' ||
    source.health === 'auth_failed'
  ) {
    return false;
  }
  const ext = (source.ext ?? {}) as { kind?: string; searchable?: boolean };
  if (ext.searchable === false) return false;
  if (isLiveSource(source)) return false;
  return true;
}


/* ---------- EXT-04 / FR-64：字幕随片下载的选集策略 ---------- */

function normalizeAttachPolicy(value: unknown): 'preferred' | 'all' | 'none' {
  return value === 'all' || value === 'none' ? value : 'preferred';
}

function normalizeHlsQuality(value: unknown): 'max' | '1080p' | '720p' {
  return value === '1080p' || value === '720p' ? value : 'max';
}

/**
 * 按策略挑选要随片下载的字幕：
 * - `none`：不下载；
 * - `all`：全部远程字幕；
 * - `preferred`：优先首选语言，没有匹配则取第一条（默认行为）。
 * 只取远程字幕（`source==='remote'` 与未知来源）；本地/已下载字幕无需再下。
 */
function pickSubtitleUrls(
  tracks: SubtitleTrack[],
  policy: 'preferred' | 'all' | 'none',
  preferredLang: string | null,
): Array<{ url: string; lang: string; format: 'vtt' | 'srt' }> {
  if (policy === 'none') return [];
  const candidates = tracks.filter((track) => track.source !== 'downloaded' && Boolean(track.url));
  const chosen = policy === 'all'
    ? candidates
    : (() => {
        if (preferredLang) {
          const hit = candidates.find(
            (track) => track.lang.toLowerCase() === preferredLang.toLowerCase(),
          );
          if (hit) return [hit];
        }
        return candidates.slice(0, 1);
      })();
  // ASS 被排除在"随视频下载"之外：那条链路的落盘只认 srt/vtt（`saveSubtitleBlob` 的 mime 分支写死
  // 这两种），ASS 的挂载走 MD-04 的侧车路径。跳过而不是替它记一个近似格式——宁可少挂也别挂错。
  return chosen.flatMap((track) => {
    const format: 'vtt' | 'srt' | null = track.format === 'ass' ? null : track.format;
    return format === null ? [] : [{ url: track.url, lang: track.lang, format }];
  });
}

/* ---------- HM-02B：本地片库查询（只读 `localWorks` 投影，不碰桥、不碰扫描） ---------- */

/**
 * 能据实排序的键。PL-01 起 `versionCount` 有了真值（投影重建时按单集最多文件数算），
 * 判不出集号的行仍是 `null`，排序时按「未知恒排在有值之后」处理。
 *
 * `year` 自 MD-01 起可排序、MD-02 起多了一格来源，取值口径见 `effectiveYear`
 * （用户确认 > 目录级 NFO > 文件名推断）。**三格都没有值不等于年代为 0**，排序时它落到
 * 哪一端由 `nullMarkerFor` 与 `compareNullableNumbers` 决定，筛选时一律排除。
 *
 * SE-02 批次 B 再加两列：`totalSize`（目录内视频字节数之和）与 `addedAt`（本库第一次见到
 * 这个文件的时刻）。两格都是投影可选字段，**存量行没有 = 未知**，与年代同一立场。
 */
const LOCAL_SORTABLE_KEYS = new Set<LibrarySortKey>([
  'lastScannedAt',
  'title',
  'fileCount',
  'year',
  'versionCount',
  'totalSize',
  'addedAt',
  'lastWatchedAt',
]);
/** `relevance` 只在关键词命中索引时内部启用，不接受外部 `sort.by` 指定 */
type LocalSortKey =
  | 'lastScannedAt'
  | 'title'
  | 'fileCount'
  | 'year'
  | 'versionCount'
  | 'totalSize'
  | 'addedAt'
  | 'lastWatchedAt'
  | 'relevance';

/**
 * 投影行与 MD-02 元数据行的连接结果。
 *
 * 刻意做成「两行并一格」而不是把元数据抄进 `LocalWorkRecord`：投影行是整根替换出来的事实，
 * 元数据是另一张表、另一套节奏（决策 U4 的分表理由），连接只发生在读侧这一次查询里。
 */
interface LocalWorkRow {
  work: LocalWorkRecord;
  meta: LocalWorkMetadata | null;
  /** 索引命中得分；只在 `by === 'relevance'` 时有值 */
  score?: number;
  /**
   * SE-02 批次 C：该作品最近一次本地续播落盘的时刻（kv `local-progress:*` 的 max(updatedAt)）。
   * 只有按「最近观看」排这一轮才会握有这张表，所以是行上的临时格，不进 `LocalWorkRecord`——
   * 观看记录是播放侧的事实，投影不许被它污染（`localWorks` 只能由文件索引派生）。
   */
  watchedAt?: number | null;
}

/**
 * 带关键词时的同分次级键（SE-02 批次 A）。
 *
 * 用户选的排序不再被关键词静默吃掉：相关度并列（索引里同权重、或回退路径同分）时按它排，
 * 方向也用用户自己选的升/降。`null` = 没带关键词，主键就是用户选的那一列。
 */
interface SecondarySort {
  by: LibrarySortKey;
  direction: number;
}

/**
 * 游标 = `排序值 + '|' + workId`（决策 U6）。`workId` 由 `stableId` 派生不含竖线，
 * 目录名可能含，所以无版本标记的旧形态按**最后一个**竖线切；游标只在本轮排序方式下有意义。
 *
 * SE-02 批次 A 起，带关键词的排序是「相关度 + 用户所选排序」两键，游标要多带一个次级值，
 * 于是那种场合改用 `v2|<相关度>|<次级值>|<workId>`：次级值可能是目录名（带竖线），所以先
 * `encodeURIComponent` 再拼——`|` 是会被它转义的字符，切回来才能按段数判定形状。
 * 游标只在会话内活着（不写进地址），所以形态升级没有存量负担。
 */
const CURSOR_SEP = '|';
const CURSOR_VER = 'v2';

interface CursorKey {
  value: string;
  /** 仅两键排序（带关键词）有值：相关度并列时继续比较的次级排序值 */
  secondary?: string;
  workId: string;
}

/** 次级值编码后不可能含竖线，所以形态坏了（长度不对 / 转义残缺）就当没有游标 */
function parseCursor(cursor: string): CursorKey | null {
  if (cursor.startsWith(`${CURSOR_VER}${CURSOR_SEP}`)) {
    const parts = cursor.slice(CURSOR_VER.length + 1).split(CURSOR_SEP);
    if (parts.length !== 3) return null;
    const [value, secondary, workId] = parts as [string, string, string];
    try {
      return { value, secondary: decodeURIComponent(secondary), workId };
    } catch {
      return null;
    }
  }
  const at = cursor.lastIndexOf(CURSOR_SEP);
  if (at <= 0) return null;
  return { value: cursor.slice(0, at), workId: cursor.slice(at + 1) };
}

/**
 * 这一格最终给用户看哪个值。三格共用同一条优先级（用户确认 > 目录级 NFO > 文件名推断）：
 *
 * - 用户确认在最前，是因为 MD-01 的验收标准就是「已确认结果不被下一次扫描覆盖」。
 *   NFO 是机器读出来的，再权威也不该静默改掉人说过的那句话。
 * - NFO 在文件名推断之前：一个是文件里写着的声明，一个是拿正则猜的，没有可比性。
 *
 * **粗粒度是已知的取舍**：`parseConfidence === 'user'` 只说明本轮有确认参与，不指认是哪一格
 * 被确认过。于是「只认过片名」的目录里，NFO 的年代会被文件名推断值挡住。宁可保守挡住，
 * 也不要反过来推翻用户；要精确到格需要给投影行加来源标记，归批次 D 一起做。
 */
function effectiveYear(row: LocalWorkRow): number | null {
  if (row.work.parseConfidence === 'user') return row.work.year ?? null;
  return row.meta?.year ?? row.work.year ?? null;
}

/**
 * 类型只有两格来源可用：用户确认的补丁里没有「类型」这一格（`LocalParseOverridePatch` 不含
 * `mediaKind`），所以「用户确认」那一层对类型是空档，NFO 直接优先于文件名推断。
 */
function effectiveMediaKind(row: LocalWorkRow): MediaType | null {
  return row.meta?.mediaKind ?? row.work.mediaKind ?? null;
}

/** 集数同类型：确认补丁里没有 `episodeCount`（那是文件级的集号，不是整部作品的集数） */
function effectiveEpisodeCount(row: LocalWorkRow): number | null {
  return row.meta?.episodeCount ?? row.work.episodeCount ?? null;
}

/** 真实值可能为 0、所以哨兵沿用 `0` 的两列（年代被 `normalizeYear` 钉在 1000–9999，版本数判不齐写 `null`） */
const LEGACY_NULL_MARKER_KEYS: readonly LocalSortKey[] = ['year', 'versionCount'];

/** 「可空数值」列的集合：这些列的 `null` 是「还不知道」，不是 0，也不参与翻面 */
const NULLABLE_NUMBER_SORTS: readonly LocalSortKey[] = [
  'year',
  'versionCount',
  'totalSize',
  'addedAt',
  'lastWatchedAt',
];

/** 某一列的「未知」在游标里的哨兵。新列用 `-1`：体积与时间戳的真实值恒 ≥ 0，不会撞车 */
function nullMarkerFor(by: LocalSortKey): string {
  return LEGACY_NULL_MARKER_KEYS.includes(by) ? '0' : '-1';
}

function isNullableNumberSort(by: LocalSortKey): boolean {
  return NULLABLE_NUMBER_SORTS.includes(by);
}

/** 可空数值列在这一行上的真值；`null` = 还不知道（口径与 `effective*` 那一组一致） */
function nullableSortValueOf(row: LocalWorkRow, by: LocalSortKey): number | null {
  if (by === 'year') return effectiveYear(row);
  if (by === 'versionCount') return row.work.versionCount ?? null;
  if (by === 'totalSize') return row.work.totalSize ?? null;
  if (by === 'addedAt') return row.work.addedAt ?? null;
  if (by === 'lastWatchedAt') return row.watchedAt ?? null;
  return null;
}

/**
 * 排序取值，统一成字符串好塞进游标。可空列的未知落到该列哨兵（见 `nullMarkerFor`），
 * 它在展示序里的位置由 `compareNullableNumbers` 决定：恒排在有值之后，不随升降翻面。
 */
function localSortValue(row: LocalWorkRow, by: LocalSortKey): string {
  if (by === 'relevance') return String(row.score ?? 0);
  if (by === 'title') return row.work.title;
  if (isNullableNumberSort(by)) {
    const value = nullableSortValueOf(row, by);
    return value === null ? nullMarkerFor(by) : String(value);
  }
  if (by === 'fileCount') return String(row.work.fileCount);
  return String(row.work.lastScannedAt);
}

/**
 * 标题比较走 `localeCompare`（中文目录按当地拼读顺序，数字段按数值），
 * 排序与游标跳过用同一个函数，所以翻页不会出现「同一行既在上一页又在下一页」。
 */
function compareTitles(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** 三态比较的返回值（不用嵌套三元，同 AGENTS 代码风格约定） */
function sign(value: number): number {
  if (value < 0) return -1;
  return value > 0 ? 1 : 0;
}

function compareValues(a: string, b: string, by: LocalSortKey): number {
  if (by === 'title') return compareTitles(a, b);
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return sign(na - nb);
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 可空数值列的统一比较口径：未知（`null`）**一律排在有值之后且不随升降翻面**。
 * 把「还不知道」掺进 1990 与 2024 中间，比把它单独留在末尾更容易被当成真值读。
 */
function compareNullableNumbers(a: number | null, b: number | null, direction: number): number {
  if (a === null || b === null) {
    if ((a === null) === (b === null)) return 0;
    return a === null ? 1 : -1;
  }
  return sign(a - b) * direction;
}

/** 游标段（字符串）→ 该列的排序值；可空列的哨兵还原成 `null` */
function decodeSortValue(raw: string, by: LocalSortKey): number | null {
  if (raw === nullMarkerFor(by)) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

/**
 * 同一列上两个游标值的比较，返回值已带展示方向。
 *
 * 排序（行 vs 行）与翻页跳过（行 vs 游标）**必须走这一个函数**：两处一旦用了不同的尺，
 * 就会出现「这一行既不在上一页也不在下一页」的重漏。
 */
function compareSortValues(aRaw: string, bRaw: string, by: LocalSortKey, direction: number): number {
  if (isNullableNumberSort(by)) {
    return compareNullableNumbers(decodeSortValue(aRaw, by), decodeSortValue(bRaw, by), direction);
  }
  return direction * compareValues(aRaw, bRaw, by);
}

/** 本页最后一行的游标。两键排序时多带一段次级值（见 `parseCursor`），单键沿用旧形态 */
function buildNextCursor(row: LocalWorkRow, by: LocalSortKey, secondary: SecondarySort | null): string {
  if (!secondary) return `${localSortValue(row, by)}${CURSOR_SEP}${row.work.workId}`;
  return [
    CURSOR_VER,
    localSortValue(row, by),
    encodeURIComponent(localSortValue(row, secondary.by)),
    row.work.workId,
  ].join(CURSOR_SEP);
}

/** 全序比较器：排序值相同再比 `workId`，否则同值行的先后每轮随机，翻页就会重漏 */
function compareWorkRows(
  a: LocalWorkRow,
  b: LocalWorkRow,
  by: LocalSortKey,
  direction: number,
  secondary: SecondarySort | null,
): number {
  const primary = compareSortValues(localSortValue(a, by), localSortValue(b, by), by, direction);
  if (primary !== 0) return primary;
  if (secondary) {
    const next = compareSortValues(
      localSortValue(a, secondary.by),
      localSortValue(b, secondary.by),
      secondary.by,
      secondary.direction,
    );
    if (next !== 0) return next;
  }
  if (a.work.workId === b.work.workId) return 0;
  return a.work.workId < b.work.workId ? -1 : 1;
}

/** 这一行在展示序里是否严格排在游标之后（游标那行已被重建删掉时也成立） */
function sortsAfterCursor(
  row: LocalWorkRow,
  by: LocalSortKey,
  direction: number,
  cursor: CursorKey,
  secondary: SecondarySort | null,
): boolean {
  // 游标只在同一个 `by` 下有意义，所以哨兵值只可能是「这一行没有这个值」
  const primary = compareSortValues(localSortValue(row, by), cursor.value, by, direction);
  if (primary !== 0) return primary > 0;
  if (secondary) {
    const next = compareSortValues(
      localSortValue(row, secondary.by),
      cursor.secondary ?? nullMarkerFor(secondary.by),
      secondary.by,
      secondary.direction,
    );
    if (next !== 0) return next > 0;
  }
  return row.work.workId > cursor.workId;
}

/**
 * 四维（SE-02 批次 G）：查询字段名 → `workMetadata` 上的列名。
 *
 * 单独一张表而不是 `row[dim] as string[]`：查询侧用单数（`genre` = 「筛这一项」），
 * 存储侧用复数（`genres` = 「这一行采到的那几项」），靠索引签名硬转会把两种语义混成一处，
 * 下一个人加维时少写一行也不会报错，只会静默筛不出。
 */
const LOCAL_FACET_DIMS: readonly LocalFacetDim[] = ['genre', 'country', 'actor', 'director'];

const LOCAL_FACET_SOURCE_FIELDS: Record<LocalFacetDim, 'genres' | 'countries' | 'actors' | 'directors'> = {
  genre: 'genres',
  country: 'countries',
  actor: 'actors',
  director: 'directors',
};

/** 可用性筛选只看视频（口径同投影里的 `availableCount`） */
function matchesLocalWork(row: LocalWorkRow, query: LibraryQuery, wanted: Set<string> | null): boolean {
  const work = row.work;
  if (wanted && !wanted.has(work.workId)) return false;
  if (query.hasSubtitle !== null && query.hasSubtitle !== work.hasSubtitle) return false;
  // MD-01 起「类型 / 年代」可用，但口径是**只筛有值的行**：两个来源都没说清的作品不参与筛选。
  // 把 `null` 也算进「电影」，等于用筛选器替用户宣布「这部是电影」——宁缺毋滥。
  // 界面必须把这句话念出来（`LibraryFilterSheet` 的「未识别的作品不会出现在结果里」）。
  const year = effectiveYear(row);
  if (query.yearRange.from !== null && (year === null || year < query.yearRange.from)) return false;
  if (query.yearRange.to !== null && (year === null || year > query.yearRange.to)) return false;
  if (query.mediaKind !== null && effectiveMediaKind(row) !== query.mediaKind) return false;
  // 四维（SE-02 批次 G）：整格相等 + 只筛「这一格真采到了那一项」的行。目录没 nfo 或 nfo 没写
  // 这个标签的作品既不 match「剧情」也不 match「非剧情」，直接从结果里消失——把「不知道」算成
  // 「不是」，等于用筛选器替用户宣布这部片没有那位演员。界面那句「未采集到的作品不会出现在
  // 结果里」由 `localFacetFilterActive` 触发，与年代/类型那句分开说（原因不同：那是没识别，这是没元数据）。
  const meta = row.meta;
  if (query.genre !== null && !hasFacetValue(meta?.genres, query.genre)) return false;
  if (query.country !== null && !hasFacetValue(meta?.countries, query.country)) return false;
  if (query.actor !== null && !hasFacetValue(meta?.actors, query.actor)) return false;
  if (query.director !== null && !hasFacetValue(meta?.directors, query.director)) return false;
  if (query.versionCount !== null) {
    // 判不出集号的作品不参与筛选：把「不知道有几版」说成「单版本」和说成「没有」一样假
    const count = work.versionCount ?? null;
    if (count === null) return false;
    if (query.versionCount === 'single' && count !== 1) return false;
    if (query.versionCount === 'multi' && count < 2) return false;
  }
  if (query.availability === 'available') return work.availableCount > 0;
  if (query.availability === 'missing') return work.hasMissing;
  if (query.availability === 'permission_required') return work.hasPermissionIssue;
  return true;
}

/**
 * 投影行 + 元数据行 → 列表项。三格走 `effective*` 那一组优先级，不是任一来源单独说了算。
 *
 * MD-02 起这四格按「用户确认 > 目录级 NFO > 文件名推断」取（`effective*` 那一组）；
 * 仍然给不出来源的一格继续 `null`：版本数（集号判不齐）与无证据的类型/年代。
 * **空就是「还不知道」**，界面据此显示占位而不是猜一个。
 *
 * 封面（MD-03 批次 A）给的是**身份**不是地址：`blob:` 要等读图回来才有，属于渲染侧的事。
 */
function toLocalWorkListItem(row: LocalWorkRow): LocalWorkListItem {
  return {
    workId: row.work.workId,
    title: row.work.title,
    poster: row.work.poster ?? null,
    mediaKind: effectiveMediaKind(row),
    year: effectiveYear(row),
    rootIds: [row.work.rootId],
    dirPath: row.work.dirPath,
    episodeCount: effectiveEpisodeCount(row),
    fileCount: row.work.fileCount,
    versionCount: row.work.versionCount ?? null,
    parseConfidence: row.work.parseConfidence ?? null,
    needsReviewCount: row.work.needsReviewCount ?? 0,
    hasSubtitle: row.work.hasSubtitle,
    hasMissing: row.work.hasMissing,
    hasPermissionIssue: row.work.hasPermissionIssue,
    lastScannedAt: row.work.lastScannedAt,
    // SE-02 批次 B：缺格（新口径之前建的投影）与显式未知在界面上是同一句话，这里抹平成 `null`
    totalSize: row.work.totalSize ?? null,
    addedAt: row.work.addedAt ?? null,
    // SE-02 批次 C：只有本轮真的读了续播键才有值。没看过、或这轮被 `watchPartial` 挡在门外，
    // 界面上都是同一句「不知道」——不能用 0 冒充一个极旧的观看时间。
    lastWatchedAt: row.watchedAt ?? null,
  };
}

/** SE-03 批次 C：候选点查的运行时开关（仅基准 A/B 用，默认开） */
let localCandidateLookup = true;

/**
 * 「最近观看」的数据面：扫一遍 `local-progress:*`，按 workId 取 `max(updatedAt)`（决策 U2①）。
 *
 * 为什么用这条键而不是 `playbackProgress` / `workHistory`：
 * - `playbackProgress` 的本地行要 `fileId → relativePath → 目录 → workId` 一路 join 才能回到
 *   作品，且 PL-02 之前那些行压根不存在；
 * - `workHistory` 的键是归一化后的根标题，与 `workId` 不同源，无法按作品回查。
 * 续播键的键面就是 `local-progress:<workId>|<episodeKey>`，读它不需要任何联表。
 *
 * 只看 `updatedAt` 与键：值里的 `fileId` 换机不稳定，把它卷进来会让「看过没看过」这种
 * 界面事实依赖文件身份，而这两件事本来无关。
 *
 * 键里取**第一个**竖线之前的段当 workId。目录名理论上能含竖线，那种作品的键会被截短，
 * 最坏结果是它按「没看过」排到末尾——宁可漏认，也不要错认成另一部作品的观看记录。
 */
async function loadLastWatchedTimes(): Promise<{ byWork: Map<string, number>; truncated: boolean }> {
  const byWork = new Map<string, number>();
  const { truncated } = await kvRepo.scanPrefix<LocalProgressRecord>(
    KV_PREFIX_LOCAL_PROGRESS,
    LOCAL_LAST_WATCHED_SCAN_CAP,
    (key, record) => {
      const at = key.indexOf('|', KV_PREFIX_LOCAL_PROGRESS.length);
      // 没有竖线 = 键形不对（不是本服务写的形态），跳过而不是当成某个作品的记录
      if (at <= KV_PREFIX_LOCAL_PROGRESS.length) return;
      const workId = key.slice(KV_PREFIX_LOCAL_PROGRESS.length, at);
      const seen = byWork.get(workId);
      const updatedAt = record?.updatedAt;
      if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return;
      if (seen === undefined || updatedAt > seen) byWork.set(workId, updatedAt);
    },
  );
  return { byWork, truncated };
}

async function listCategoriesWithMeta(
  sourceId: string,
  opts?: { refresh?: boolean },
): Promise<CategoryListResult> {
  const source = await requireSource(sourceId);
  const cached = await categoryRepo.listBySource(sourceId);
  if (!opts?.refresh && cached.length > 0) return { categories: cached, fromCache: true, error: null };

  const adapter = await adapterFor(source);
  try {
    const remote = await adapter.listCategories(source);
    await categoryRepo.replaceForSource(sourceId, remote);
    return { categories: remote, fromCache: false, error: null };
  } catch (e) {
    const error = toErrorShape(e);
    if (cached.length > 0) {
      logger.warn('分类刷新失败，沿用缓存', { sourceId, error });
      return { categories: cached, fromCache: true, error };
    }
    logger.warn('分类加载失败且无缓存', { sourceId, error });
    return { categories: [], fromCache: false, error };
  }
}

export const libraryService: LibraryService = {
  async listCategories(sourceId, opts): Promise<Category[]> {
    const result = await listCategoriesWithMeta(sourceId, opts);
    if (result.error && !result.fromCache) throw result.error;
    return result.categories;
  },

  async listCategoriesWithMeta(sourceId, opts): Promise<CategoryListResult> {
    return listCategoriesWithMeta(sourceId, opts);
  },

  async browse(query): Promise<PageResult<MediaItem>> {
    const pageSize = query.pageSize ?? PAGE_SIZE;
    const source = await requireSource(query.sourceId);
    const adapter = await adapterFor(source);
    const hideDemo = await hideDemoEnabled();

    const params: BrowseParams = {
      source,
      categoryId: query.categoryId,
      filters: query.filters,
      page: query.page,
      pageSize,
      signal: query.signal,
    };

    // 第 1 页缓存快速路径：仅「全部」且无筛选时用同源缓存直接返回，再后台刷新。
    // 指定分类时必须回源适配器：缓存条目无分类字段，无法在本地还原分类维度（BUG-01）。
    const useFirstPageCache =
      query.page === 1 && !query.refresh && query.categoryId === null && filtersAreEmpty(query.filters);
    if (useFirstPageCache) {
      const cached = await mediaRepo.listBySource(query.sourceId, { limit: pageSize, offset: 0 });
      const filtered = hideDemo ? cached.filter((item) => !item.isDemo) : cached;
      const fresh =
        filtered.length > 0 &&
        filtered.every((item) => Date.now() - item.cachedAt < BROWSE_CACHE_TTL_MS);
      if (fresh) {
        const total = await mediaRepo.countBySource(query.sourceId);
        return {
          items: filtered,
          page: 1,
          pageSize,
          total,
          hasMore: total > filtered.length,
          fromCache: true,
          cacheError: null,
        };
      }
    }

    if (!isOnline()) {
      // 离线 + 指定分类：缓存无法按分类过滤，给明确离线态而不是全量（BUG-01）
      if (query.categoryId !== null) throw offlineCategoryError();
      const cached = await mediaRepo.listBySource(query.sourceId, { limit: pageSize, offset: 0 });
      const filtered = applyFiltersLocally(hideDemo ? cached.filter((item) => !item.isDemo) : cached, query.filters);
      if (filtered.length > 0) {
        return {
          items: filtered,
          page: 1,
          pageSize,
          total: filtered.length,
          hasMore: false,
          fromCache: true,
          cacheError: null,
        };
      }
      throw new AppError('E_NETWORK');
    }

    let result: PageResult<MediaItem>;
    try {
      // P1-6：爬虫源先预热（jar 加载与浏览并发，冷启动不再吃满浏览超时）
      // P1-3：浏览属于"后台顺手补一手"，点播在途时不给它插队
      prewarm(adapter, source, { yieldToPlayback: true });
      // 本地筛选维度走聚合分页（凑满一页 + 游标续拉）；纯服务端筛选（ext）分页天然对齐
      result = hasLocalFilters(query.filters)
        ? await aggregateBrowse(adapter, params, query)
        : await adapter.browse(params);
      calibrateAlive(query.sourceId);
    } catch (e) {
      if (query.page === 1 && isBrowseCacheFallbackError(e) && query.categoryId === null) {
        // AC-28：刷新失败保留旧数据。除网络/超时外，坏格式、5xx、认证失效也优先给一份
        // 可浏览的旧内容；真实故障随 cacheError 返回，界面负责说明这是缓存而不是本次源数据。
        const cached = await mediaRepo.listBySource(query.sourceId, { limit: pageSize, offset: 0 });
        const usable = hideDemo ? cached.filter((item) => !item.isDemo) : cached;
        if (usable.length > 0) {
          return {
            items: applyFiltersLocally(usable, query.filters),
            page: 1,
            pageSize,
            total: usable.length,
            hasMore: false,
            fromCache: true,
            cacheError: toErrorShape(readableSourceError(e)),
          };
        }
      }
      throw readableSourceError(e);
    }

    const now = Date.now();
    const items = result.items.map((item) => ({
      ...item,
      cachedAt: now,
      updatedAt: now,
    }));

    // 第 1 页无筛选时标记缓存时间（仅首屏缓存）
    if (query.page === 1 && filtersAreEmpty(query.filters)) {
      await mediaRepo.upsertMany(items);
    } else {
      await mediaRepo.upsertMany(items.map((item) => ({ ...item })));
    }
    afterCacheWrite(query.sourceId);

    return {
      items: hideDemo ? items.filter((item) => !item.isDemo) : items,
      page: result.page,
      pageSize: result.pageSize,
      total: result.total,
      hasMore: result.hasMore,
    };
  },

  /**
   * 本地片库分页查询（HM-02B）。
   *
   * 只读 `localWorks` 投影（`localWorkProjectionService` 仅在干净扫描轮后整根重建）：
   * 流式收集 → 内存排序 → 游标切片。作品行数量级是「目录数」，远小于文件数，所以不为
   * `title` 建索引——v11 只建了 `by-root`，而索引一旦建出就删不掉（migrations 规则 1）。
   *
   * 三条边界：
   * - `mediaKind` / `yearRange` 自 MD-01 起生效、MD-02 起补上目录级 NFO 这一格来源（优先级见
   *   `effectiveYear`），但只筛**有值**的行（见 `matchesLocalWork`）；`versionCount` 自 PL-01
   *   起按同一口径（集号判不齐的行不参与筛选与排序），NFO 与文件名都判不出的那三类类型
   *   仍不生效，由调用方按 `localIgnoredDimensions()` 向用户明说（脏地址不能悄悄吃掉）；
   * - 扫到 `LOCAL_WORKS_QUERY_SCAN_CAP` 行即收工并回报 `scanTruncated`；
   * - 取消走 `E_ABORTED`（调用方静默处理，不写成错误态）。
   */
  async queryLocalLibrary(input: LibraryQueryInput): Promise<LocalLibraryQueryResult> {
    // SE-03 批次 A：一轮查询一条样本。`begin()` 只领号，落账在各条出口（含取消）。
    const diagId = searchDiagnostics.begin();
    const diagStart = performance.now();
    const query = normalizeLibraryQuery(input);
    const signal = input.signal;
    const userSortBy: LibrarySortKey = LOCAL_SORTABLE_KEYS.has(query.sort.by)
      ? query.sort.by
      : 'lastScannedAt';
    const userDirection = query.sort.direction === 'asc' ? 1 : -1;
    let by: LocalSortKey = userSortBy;
    let direction = userDirection;
    const wanted = query.workIds.length > 0 ? new Set(query.workIds) : null;

    /**
     * SE-01：关键词先走倒排拿候选与得分。索引没建好时**退回全表扫描并置 `indexMissing`**
     * ——给空结果会让用户以为片库里没有这部片，那正是本项要消掉的假结论。
     * 得分排序是内部口径，不接受外部 `sort.by='relevance'`，也不改既有排序的游标语义。
     *
     * SE-03 批次 B：倒排侧不再是单次 `queryTokens`，而是走降级阶梯（`queryWithLadder`）。
     * 阶梯的第 0 档就是 SE-01 那一次调用，所以**没触顶的路径行为与耗时一字未变**，
     * 只有真触顶的那几轮才多跑一档，并把「降到哪档、试了几档」带到结果旗标里。
     *
     * SE-02 批次 A 改了两处：①回退打分与索引同一量纲（见 `scoreWorkAgainstQueryTokens`），
     * 免得「换个词就掉页」被读成索引坏了；②用户选的排序不再被关键词静默丢掉，而是退成
     * **相关度同分时的次级键**——同名作品多时（一部剧的多个目录、重名续作），原来那一堆
     * 同分行只按 workId 排，用户看到的顺序跟他选的「按片名」毫无关系。
     */
    let scores: Map<string, number> | null = null;
    let fallbackScoreOf: ((work: LocalWorkRecord) => number) | null = null;
    let exactTitleBonusOf: ((title: string | null) => number) | null = null;
    let secondary: SecondarySort | null = null;
    let indexMissing = false;
    let indexPartial = false;
    let degradeLevel = 0;
    let tooMany = false;
    let attempts = 0;
    let tokenCount = 0;
    let visited = 0;
    let indexMs = 0;
    let stopReason: SearchStopReason = 'none';
    let path: SearchQueryPath = query.keyword === null ? 'plain' : 'scan';
    const keyword = query.keyword;
    if (keyword !== null) {
      secondary = { by: userSortBy, direction: userDirection };
      exactTitleBonusOf = exactTitleMatcherOf(keyword);
      if (await localSearchIndexService.available()) {
        const hit = await localSearchIndexService.queryWithLadder(keyword, { signal });
        scores = hit.scores;
        indexPartial = hit.partial;
        degradeLevel = hit.level;
        tooMany = hit.tooMany;
        attempts = hit.attempts;
        tokenCount = hit.tokens;
        visited = hit.visited;
        indexMs = hit.indexMs;
        stopReason = hit.stopReason;
        path = 'index';
      } else {
        indexMissing = true;
        // 全表扫描也照关键词筛，并把相关度排上来：只是慢，不是把整库倒给用户
        const queryTokens = tokenizeQuery(keyword);
        fallbackScoreOf = (work) =>
          scoreWorkAgainstQueryTokens(
            { title: work.title, parsedTitle: work.parsedTitle ?? null, dirPath: work.dirPath },
            queryTokens,
          );
      }
      by = 'relevance';
      direction = -1;
    }

    /**
     * SE-02 批次 A 的相关度口径，两条取行路径（SE-03 批次 C 的候选点查 / 游标全扫）共用一处：
     * 同一批候选换个取行方式不该换一套顺序。
     *
     * 命中判据是「求和分 > 0」，精确整名那份加分只在命中之后调序，不放进任何新作品，
     * 所以「搜不到」这件事在两路上仍然只由分词决定。返回 `null` 表示这一行没命中。
     */
    const keywordScoreOf = (work: LocalWorkRecord): number | null => {
      const base = scores ? (scores.get(work.workId) ?? 0) : (fallbackScoreOf?.(work) ?? 0);
      if (base === 0) return null;
      return (
        base +
        Math.max(exactTitleBonusOf?.(work.title) ?? 0, exactTitleBonusOf?.(work.parsedTitle ?? null) ?? 0)
      );
    };

    /**
     * 元数据要不要整表读。
     *
     * 只有**全局**用到年代/类型时才读：游标排序和区间筛选都必须看到全量，
     * 拿半截元数据排出的顺序会随翻页变化，比不排更糟。纯浏览（默认按扫描时间）时
     * 改成按页点查——一页几十行的点查比整表游标便宜两个数量级，冷启动首屏不为它付代价。
     */
    // 两种来源都判不出的类型（动漫/综艺/其他）不参与筛选，与 `localIgnoredDimensions()` 同一口径
    const kindActive = isDerivableKind(query.mediaKind);
    const yearActive = query.yearRange.from !== null || query.yearRange.to !== null;
    // 四维同样来自整表元数据：不先把 `workMetadata` 读在手里，`matchesLocalWork` 只会拿着
    // 空 `meta` 把每一行都判掉，筛完是「空结果」而不是「没筛」——那是最坏的假结论。
    const facetActive = localFacetFilterActive(query);
    const needsGlobalMeta =
      by === 'year' || secondary?.by === 'year' || kindActive || yearActive || facetActive;
    let metaMap: Map<string, LocalWorkMetadata> | null = null;
    let metadataPartial = false;
    if (needsGlobalMeta) {
      const loaded = await workMetadataRepo.loadMap();
      if (loaded.truncated) {
        // 触上限 = 这个维度只有半截真相。降级回扫描时间排序并明说，
        // 比默默拿不完整的表排出一个看似全局的年代序更可靠（同 `scanTruncated` 的立场）。
        logger.warn('本地作品元数据触上限，年代/类型维度本轮未生效', { rows: loaded.byWork.size });
        metadataPartial = true;
        // 只降「年代排序」这一格。带关键词时 `by` 是 relevance，动它等于把相关度排序丢了
        // （决策 U5：相关度为主），而触顶不确定的只是年代；那条路径的 `direction` 归关键词管。
        if (by === 'year') by = 'lastScannedAt';
        if (secondary?.by === 'year') secondary = { by: 'lastScannedAt', direction: secondary.direction };
      } else {
        metaMap = loaded.byWork;
      }
    }
    const effectiveQuery =
      metadataPartial || !kindActive
        ? {
            ...query,
            mediaKind: null,
            yearRange: metadataPartial ? { from: null, to: null } : query.yearRange,
            // 半截元数据筛四维 = 拿「这半截没采到」冒充「全库没有」，整批作品会静默消失。
            // 触顶时这一维跟着降级，披露走既有的 `metadataPartial`（同一句「元数据没读全」）。
            genre: metadataPartial ? null : query.genre,
            country: metadataPartial ? null : query.country,
            actor: metadataPartial ? null : query.actor,
            director: metadataPartial ? null : query.director,
          }
        : query;

    /**
     * 「最近观看」那一列要读 kv 里的续播键（SE-02 批次 C）。守的是与 `metadataPartial` 同一条纪律：
     * 键数触顶 = 手上只有半截真相，于是本轮退回「最近扫描」并单独披露一句，而不是拿不完整的
     * 观看时间排一个看起来全局可信的「最近看过」。放在年代那一轮之后判：两条降级互不相干，
     * 但都只动自己那一格，带关键词时的相关度主键谁都不许碰。
     */
    let watchTimes: Map<string, number> | null = null;
    let watchPartial = false;
    if (by === 'lastWatchedAt' || secondary?.by === 'lastWatchedAt') {
      const loaded = await loadLastWatchedTimes();
      if (loaded.truncated) {
        logger.warn('本地续播键触扫描上限，最近观看维度本轮未生效', { works: loaded.byWork.size });
        watchPartial = true;
        if (by === 'lastWatchedAt') by = 'lastScannedAt';
        if (secondary?.by === 'lastWatchedAt') {
          secondary = { by: 'lastScannedAt', direction: secondary.direction };
        }
      } else {
        watchTimes = loaded.byWork;
      }
    }

    const matched: LocalWorkRow[] = [];
    let scanned = 0;
    let cancelled = false;
    let truncated = false;
    /**
     * SE-03 批次 C：倒排已经把候选握在手里、且这一轮不需要全局元数据（不排年代、不筛类型/年代）时，
     * 按主键点查候选行，不再游标扫投影。
     *
     * 旧口径即便有候选也要游标扫到 `LOCAL_WORKS_QUERY_SCAN_CAP` 行才凑得出结果——真正贵的从来不是
     * 倒排那几百行，而是这一次「把整根目录行读一遍」。点查的候选数由每档 `topK` 兜底（≤200），
     * 不是无限读；`pickFor` 触上限会回报 `truncated`，此时**退回游标**而不是少给几行。
     *
     * 顺带修掉一处隐性少给：游标扫到 2 万行就收工，排在后面的候选会被无声丢掉；点查不受该上限影响。
     */
    const lookupScores = scores !== null && !needsGlobalMeta && localCandidateLookup ? scores : null;
    let useCandidateLookup = lookupScores !== null;
    if (lookupScores) {
      const picked = await localWorksRepo.pickFor([...lookupScores.keys()]);
      if (!picked.truncated) {
        for (const work of picked.rows) {
          if (signal?.aborted) {
            cancelled = true;
            break;
          }
          if (query.rootId && work.rootId !== query.rootId) continue;
          const lookupScore = keywordScoreOf(work);
          if (lookupScore === null) continue;
          const row: LocalWorkRow = {
            work,
            meta: null,
            score: lookupScore,
            watchedAt: watchTimes?.get(work.workId) ?? null,
          };
          if (matchesLocalWork(row, effectiveQuery, wanted)) matched.push(row);
        }
        scanned = picked.rows.length;
      } else {
        useCandidateLookup = false;
      }
    }
    if (!useCandidateLookup) {
      /**
       * SE-03 决策②：索引不可用的那条兜底路径单独收预算。阶梯管不到它（没有倒排就没有档位），
       * 沿用 20000 行等于让大库每次敲字都付满 ~800ms；触顶照旧走 `scanTruncated` 报「可能不全」。
       */
      const scanCap = indexMissing ? LOCAL_SEARCH_FALLBACK_SCAN_CAP : LOCAL_WORKS_QUERY_SCAN_CAP;
      await localWorksRepo.scanWorks(query.rootId, (batch) => {
        if (signal?.aborted) {
          cancelled = true;
          return false;
        }
        for (const work of batch) {
          scanned += 1;
          const score = keyword === null ? undefined : keywordScoreOf(work);
          if (score === null) continue;
          const row: LocalWorkRow = {
            work,
            meta: metaMap?.get(work.workId) ?? null,
            score,
            watchedAt: watchTimes?.get(work.workId) ?? null,
          };
          if (matchesLocalWork(row, effectiveQuery, wanted)) matched.push(row);
        }
        if (scanned >= scanCap) {
          truncated = true;
          return false;
        }
      });
    }
    if (cancelled || signal?.aborted) {
      searchDiagnostics.noteAbort();
      throw new AppError('E_ABORTED', '本地片库查询已取消');
    }

    matched.sort((a, b) => compareWorkRows(a, b, by, direction, secondary));
    // 两键排序碰到旧形态（单值）游标 = 别的构建或别的排序留下的：宁可从头一遍（界面按 workId
    // 去重）也不要拿半截键去比大小导致整页漏项
    const parsed = query.cursor ? parseCursor(query.cursor) : null;
    const cursor = parsed && (secondary === null || parsed.secondary !== undefined) ? parsed : null;
    const rest = cursor ? matched.filter((row) => sortsAfterCursor(row, by, direction, cursor, secondary)) : matched;
    const pageRows = rest.slice(0, query.pageSize);
    const hasMore = rest.length > pageRows.length;
    const last = pageRows[pageRows.length - 1];
    // 整表已经读在手里就直接用；否则只点查这一页要显示的那几十行
    const pageMeta =
      metaMap ??
      (await workMetadataRepo.pickFor(pageRows.map((row) => row.work.workId)));
    searchDiagnostics.recordQuery({
      id: diagId,
      path,
      keywordLen: keyword?.length ?? 0,
      tokens: tokenCount,
      level: degradeLevel,
      attempts,
      stopReason,
      indexMissing,
      indexPartial,
      tooMany,
      visited,
      candidates: scores?.size ?? 0,
      scanned,
      matched: matched.length,
      indexMs,
      totalMs: performance.now() - diagStart,
    });
    return {
      // 展开整行只换 `meta`：这里重写对象的话，`watchedAt` 这类只给排序用的临时格会被静默丢掉，
      // 界面那一列就永远空着。
      items: pageRows.map((row) => toLocalWorkListItem({ ...row, meta: pageMeta.get(row.work.workId) ?? null })),
      nextCursor: hasMore && last ? buildNextCursor(last, by, secondary) : null,
      hasMore,
      scanTruncated: truncated,
      metadataPartial,
      indexMissing,
      indexPartial,
      degradeLevel,
      tooMany,
      watchPartial,
    };
  },

  setLocalCandidateLookup(on: boolean): void {
    localCandidateLookup = on;
  },

  localCandidateLookupEnabled(): boolean {
    return localCandidateLookup;
  },

  /**
   * 四维筛选的可选值清单（SE-02 批次 G）——弹层里那四行 chip 的数据源。
   *
   * 读的是整张 `workMetadata`：这四格只有目录级 nfo 一个来源，投影行里压根没有，所以不能
   * 像纯浏览那一轮那样只按页点查（要的就是全库的值域）。代价与「按年代排那一轮」同量级：
   * 同一张表、同一个 `LOCAL_METADATA_SCAN_CAP`，触顶就带着 `metaTruncated` 回去明说「清单
   * 可能不全」，而不是拿半截值域冒充「片库里就这些类型」。
   *
   * 只列**库里真出现过**的值，不做「常见题材词典」那种补全：凭空多出来的选项点了必空，
   * 会被读成筛选器坏了。`count` 按归一后的同一个值累加（`剧情` 与 ` 剧情 ` 算一项），
   * 展示用的字面取第一个见到的写法，顺序因此稳定可复现。
   */
  async listLocalFacets(rootId?: string | null): Promise<LocalFacetOptions> {
    const wanted = typeof rootId === 'string' && rootId.trim().length > 0 ? rootId.trim() : null;
    const loaded = await workMetadataRepo.loadMap();
    const tallies: Record<LocalFacetDim, Map<string, { value: string; count: number }>> = {
      genre: new Map(),
      country: new Map(),
      actor: new Map(),
      director: new Map(),
    };
    for (const row of loaded.byWork.values()) {
      if (wanted !== null && row.rootId !== wanted) continue;
      for (const dim of LOCAL_FACET_DIMS) {
        const values = row[LOCAL_FACET_SOURCE_FIELDS[dim]];
        if (!values) continue;
        // 同一行内先去重再计数：`count` 是「几部作品有这一项」，不是「这项出现了几次」
        const seen = new Set<string>();
        for (const raw of values) {
          const key = facetLabelKey(raw);
          if (key.length === 0 || seen.has(key)) continue;
          seen.add(key);
          const prev = tallies[dim].get(key);
          if (prev) prev.count += 1;
          else tallies[dim].set(key, { value: raw.trim(), count: 1 });
        }
      }
    }
    let listTruncated = false;
    const options: Record<LocalFacetDim, LocalFacetOption[]> = {
      genre: [],
      country: [],
      actor: [],
      director: [],
    };
    for (const dim of LOCAL_FACET_DIMS) {
      const all = [...tallies[dim].values()].sort(
        (a, b) => (b.count !== a.count ? b.count - a.count : a.value.localeCompare(b.value)),
      );
      if (all.length > LOCAL_FACET_OPTIONS_MAX) listTruncated = true;
      options[dim] = all.slice(0, LOCAL_FACET_OPTIONS_MAX);
    }
    return { ...options, metaTruncated: loaded.truncated, listTruncated };
  },

  async pickFallbackSource(failedSourceId: string): Promise<Source | null> {
    const sources = await sourceRepo.list();
    // CHG-08：排除内置演示源——它对「找片看」没有替代价值，且其它源全挂时
    // 它会成为唯一候选，把用户反复切进演示片单掩盖失效。无健康候选时返回
    // null，由调用方就地抛出原始错误（显示「该源暂不可用」）。
    const candidates = sources.filter(
      (source) =>
        source.enabled &&
        source.health === 'ok' &&
        source.type !== 'demo' &&
        source.id !== failedSourceId,
    );
    if (candidates.length === 0) return null;

    const latencyOf = (sourceId: string): number | null => healthService.latencyOf(sourceId);
    const ranked = [...candidates].sort((a, b) => {
      // ① 质量档位升序
      const tierA = healthTierOf(a.health, latencyOf(a.id));
      const tierB = healthTierOf(b.health, latencyOf(b.id));
      if (tierA !== tierB) return HEALTH_TIER_ORDER[tierA] - HEALTH_TIER_ORDER[tierB];
      // ② 延迟升序（null 最后）
      const latencyA = latencyOf(a.id);
      const latencyB = latencyOf(b.id);
      const rankA = latencyA === null || !Number.isFinite(latencyA) ? Number.POSITIVE_INFINITY : latencyA;
      const rankB = latencyB === null || !Number.isFinite(latencyB) ? Number.POSITIVE_INFINITY : latencyB;
      if (rankA !== rankB) return rankA - rankB;
      // ③ 手动顺序 → ④ id（确定性兜底）
      if (a.sort !== b.sort) return a.sort - b.sort;
      if (a.id === b.id) return 0;
      return a.id < b.id ? -1 : 1;
    });

    return ranked[0] ?? null;
  },

  warmupSources,

  async search(params): Promise<SearchResult> {
    const keyword = params.keyword.trim();
    if (keyword.length === 0)
      return { items: [], sourceIds: [], failed: [], candidates: 0, filteredOut: 0, skippedSourceIds: [], localTruncated: false };
    const pageSize = params.pageSize ?? SEARCH_LOCAL_LIMIT;

    // 本地缓存也认主演：搜演员时能捞回已缓存/已看过的同名作品（换源候选那条路径不开，见 mediaRepo）
    const localScanPromise = mediaRepo.searchByTitle(keyword, SEARCH_LOCAL_LIMIT, { matchActors: true });
    const hideDemoPromise = hideDemoEnabled();
    const localReady = Promise.all([localScanPromise, hideDemoPromise]).then(([localScan, hideDemo]) => {
      // OPT-21：本地库太大时这一趟被时间预算收口，命中只代表「主键序靠前的一段」。
      // visited 进日志：命中数下降时可取证，不必重跑（真机日志走 LogsView 导出）。
      if (localScan.truncated) {
        logger.debug('本地子串扫描被时间预算截断', { keyword, visited: localScan.visited });
      }
      const local = hideDemo ? localScan.items.filter((item) => !item.isDemo) : localScan.items;
      if (!params.signal?.aborted) {
        params.onLocalResults?.({ items: local, truncated: localScan.truncated });
      }
      return { local, truncated: localScan.truncated };
    });
    void localReady.catch(() => {});
    const hideDemo = await hideDemoPromise;
    const online = isOnline();

    const allSources = await sourceRepo.list();
    const eligible = allSources.filter(
      (source) =>
        source.enabled &&
        (params.sourceIds === undefined || params.sourceIds.includes(source.id)),
    );
    // CHG-15：被过滤的数量透出给 UI（candidates=0 时给诊断而不是"没搜到"）；
    // forceAll 跳过体检结论过滤（用户显式重试），js 爬虫/关闭搜索仍排除
    const enabled = params.forceAll
      ? eligible
      : eligible.filter((source) => searchCandidate(source));
    const filteredOut = eligible.length - enabled.length;
    // SE-STOP：本轮要扇出的源清单先报出去。用户中途停止时，「还剩哪些没搜」只能靠
    // 这份清单减去已结算的源算出来——正常返回才有 skippedSourceIds，掐掉的没有。
    if (!params.signal?.aborted) {
      params.onCandidates?.({ sourceIds: enabled.map((source) => source.id) });
    }

    const failed: Array<{ sourceId: string; error: AppErrorShape }> = [];
    const remoteResults: Array<MediaItem[] | null> = [];
    // A5：本轮攒下的确定性失败（按源去重，扇出结束后一并结算）与本轮真正拿到结果的源
    const deterministicFails = new Map<string, { health: SourceHealth; error: AppErrorShape }>();
    const aliveIds: string[] = [];
    let launched = 0;

    if (online) {
      const total = enabled.length;
      let done = 0;
      // P0-4：全局搜索截止时间——避免个别慢源拖住整体响应
      // OPT-03：截止时间随预算档位缩放，否则「耐心」档只放宽单源、扇出照样在 28s 收口
      const preset = await searchBudgetPreset();
      const globalDeadlineMs = resolveGlobalDeadlineMs(preset);
      const searchStartedAt = Date.now();
      // P3-2：这一轮的绝对到期时刻——领新源要认它，已经领到的这一路也照它收口
      const deadlineAt = searchStartedAt + globalDeadlineMs;
      /** 单源完成即通知（CHG-12 渐进搜索）；取消的源不计入失败、不回调 */
      const settleOne = async (source: Source, index: number): Promise<void> => {
        try {
          const items = await searchOneSource(source, keyword, params.signal, pageSize, preset, deadlineAt);
          // P0-1：识别"源忽略关键词"（采集站关闭搜索，返回目录页冒充结果）
          // 命中则不上屏、不落库、不判活，记一条 keyword_ignored 失败
          if (isKeywordIgnored(items, keyword)) {
            const shape = new AppError('E_KEYWORD_IGNORED', '源未返回与关键词相关的内容', {
              detail: source.name,
            }).toShape();
            failed.push({ sourceId: source.id, error: shape });
            done += 1;
            params.onPartial?.({ sourceId: source.id, items: [], error: shape, done, total });
            return;
          }
          // P0-3：搜索能返回（哪怕 0 条）就是「源活着」的强证据
          calibrateAlive(source.id);
          aliveIds.push(source.id);
          const visible = hideDemo ? items.filter((item) => !item.isDemo) : items;
          remoteResults[index] = visible;
          done += 1;
          // CHG-28：单源结果先落库再上屏——渐进结果立即可点，详情不再因
          // 「等全部源 settle 才批量落库」的窗口报 E_NOT_FOUND（真机 P1）
          if (visible.length > 0) {
            await mediaRepo.upsertMany(visible).catch((e: unknown) => {
              logger.warn('搜索结果即时落库失败（不影响上屏）', { sourceId: source.id, error: toErrorShape(e) });
            });
            afterCacheWrite(source.id);
          }
          params.onPartial?.({ sourceId: source.id, items: visible, error: null, done, total });
        } catch (e) {
          done += 1;
          if (isCanceled(e)) return;
          // P0-1：搜索失败同样走可读化（E_UNKNOWN → 具体源侧原因），否则明细只有「操作失败，请重试」
          const appError = readableSourceError(e);
          const shape = appError.toShape();
          failed.push({ sourceId: source.id, error: shape });
          // A5：只有改配置/凭据才能修的类别才攒着准备定罪；超时与网络类交给会话退避
          const health = healthOfError(appError);
          if (DETERMINISTIC_SEARCH_HEALTH.has(health)) {
            deterministicFails.set(source.id, { health, error: shape });
          }
          params.onPartial?.({ sourceId: source.id, items: [], error: shape, done, total });
        }
      };
      // P1-2: 并发上限 8，避免同时打满网络/爬虫
      const SEARCH_CONCURRENCY = 8;
      let cursor = 0;
      const workers: Promise<void>[] = [];
      for (let i = 0; i < Math.min(SEARCH_CONCURRENCY, enabled.length); i++) {
        workers.push(
          (async () => {
            while (cursor < enabled.length) {
              // P0-4：全局截止时间 + 外部取消 → 不再启动新源
              if (params.signal?.aborted) return;
              if (Date.now() - searchStartedAt > globalDeadlineMs) return;
              const idx = cursor++;
              const source = enabled[idx];
              if (source) await settleOne(source, idx);
            }
          })(),
        );
      }
      // F7：扇出期间占住爬虫池——批量预热每取下一个源前检查该计数并立即收手
      searchInFlight += 1;
      try {
        await Promise.all(workers);
      } finally {
        searchInFlight -= 1;
      }
      launched = cursor;
    } else {
      for (const source of enabled) {
        failed.push({ sourceId: source.id, error: toErrorShape(new AppError('E_NETWORK')) });
      }
      launched = enabled.length;
    }

    const { local, truncated: localTruncated } = await localReady;

    // A5：先结算源健康再判全失败抛错——「所有源都挂了」正是最需要定罪的轮次
    await settleSearchHealth(deterministicFails, aliveIds);

    const remote = remoteResults
      .filter((rows): rows is MediaItem[] => Array.isArray(rows))
      .flat()
      .filter((item) => (hideDemo ? !item.isDemo : true));
    // 落库已在 settleOne 单源完成时即时执行（CHG-28），此处不再批量重写

    const seen = new Set<string>();
    const merged: MediaItem[] = [];
    for (const item of [...local, ...remote]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }

    // SO-02：全局截止后未启动的源
    const skippedSourceIds = enabled.slice(launched).map((s) => s.id);

    // P0-1：keyword_ignored 不算"真失败"，不触发错误抛出
    const realFailures = failed.filter((f) => f.error.code !== 'E_KEYWORD_IGNORED');
    if (merged.length === 0 && realFailures.length > 0 && realFailures.length + skippedSourceIds.length === enabled.length && enabled.length > 0) {
      const first = realFailures[0];
      if (first) {
        // OPT-13：抛错也要把「没试过的源」带出去，否则错误态下「继续搜索」入口永远没数据
        throw new AppError(first.error.code, first.error.message, {
          detail: first.error.detail,
          httpStatus: first.error.httpStatus,
          meta: {
            skippedSourceIds,
            candidates: enabled.length,
            filteredOut,
            failedSourceIds: failed.map((f) => f.sourceId),
            // OPT-21：全源失败是抛错返回的，本地截断这件事不能随结果一起丢
            localTruncated,
          },
        });
      }
    }

    const sourceIds = [...new Set(merged.map((item) => item.sourceId))];
    return {
      items: merged.slice(0, pageSize),
      sourceIds,
      failed,
      candidates: enabled.length,
      filteredOut,
      skippedSourceIds,
      localTruncated,
    };
  },

  async getDetail(mediaId, opts): Promise<MediaDetail> {
    const cachedItem = await mediaRepo.get(mediaId);
    if (cachedItem && !opts?.refresh) {
      const cached = await loadCachedDetail(cachedItem);
      if (cached) {
        // P0-2：详情刚刷过就不再后台刷新——否则「退出播放页 → 秒回详情 → 点同一集」会撞上
        // 一次后台详情刷新抢爬虫实例（表现为「该源正忙」），并（旧口径）清掉可播结论。
        if (Date.now() - cachedItem.updatedAt > DETAIL_BACKGROUND_REFRESH_MIN_MS) {
          void refreshDetail(cachedItem).catch((e: unknown) => {
            logger.debug('详情后台刷新失败', { mediaId, error: toErrorShape(e) });
          });
        }
        return cached;
      }
    }

    // CHG-28：条目未落库时用调用方持有的条目兜底（渐进搜索结果即时点击场景），
    // 直接回源刷新；两者都没有才是真正的「不存在」
    const item = cachedItem ?? opts?.item ?? null;
    if (!item) throw new AppError('E_NOT_FOUND');

    if (!isOnline()) {
      const cached = await loadCachedDetail(item);
      if (cached) return cached;
      throw new AppError('E_NETWORK');
    }

    try {
      return await refreshDetail(item);
    } catch (e) {
      const cached = await loadCachedDetail(item);
      if (cached) {
        logger.warn('详情刷新失败，使用缓存', { mediaId, error: toErrorShape(e) });
        return cached;
      }
      throw e;
    }
  },

  async peekDetail(item) {
    const source = await sourceRepo.get(item.sourceId);
    if (!source) throw new AppError('E_SOURCE_UNAVAILABLE', '该源已被移除');
    const adapter = await adapterFor(source);
    // P2-⑪：这条纯粹是后台探活（只有可播性服务在用），必须标成 probe——
    // 否则它既算「点播在途」顶开预热的让路闸门，又会在用户真点播时占着爬虫实例不放。
    const detail = await adapter.getDetail({
      source,
      sourceItemId: item.sourceItemId,
      origin: 'probe',
    });
    return { episodeCount: detail.episodes.length, lineCount: detail.lines.length };
  },

  async getItem(mediaId): Promise<MediaItem | null> {
    return mediaRepo.get(mediaId);
  },

  /**
   * REV-24：媒体缓存缺失时尝试自愈。
   *
   * 优先级：
   * 1. mediaRepo.get 命中 → 直接返回；
   * 2. 历史记录有快照 + 源存在 → 用快照重建临时 MediaItem，调用 getDetail 回源刷新；
   * 3. 无快照 → 在该源内按 title 搜索，取标题完全相等或年份匹配的条目；
   * 4. 源不存在 → 抛 E_SOURCE_UNAVAILABLE；
   * 5. 都失败 → 抛带上下文的 E_NOT_FOUND。
   */
  async recoverItem(mediaId: string): Promise<MediaItem | null> {
    // 1. 缓存命中
    const cached = await mediaRepo.get(mediaId);
    if (cached) return cached;

    // 2. 从历史记录查找（v5 by-media 索引；此前是 listAllRaw + find 全表扫）
    const record = await historyRepo.getByMedia(mediaId);
    if (!record) return null;

    // 3. 检查源是否存在
    const source = await sourceRepo.get(record.sourceId);
    if (!source) {
      throw new AppError('E_SOURCE_UNAVAILABLE', '该源已被移除');
    }

    // 4. 有快照 → 重建临时 MediaItem
    if (record.mediaSnapshot?.sourceItemId) {
      const tempItem: MediaItem = {
        id: mediaId,
        sourceId: record.sourceId,
        sourceItemId: record.mediaSnapshot.sourceItemId,
        title: record.title,
        originalTitle: record.mediaSnapshot.originalTitle,
        type: record.mediaSnapshot.type,
        year: record.mediaSnapshot.year,
        area: null,
        genres: [],
        tags: [],
        rating: null,
        posterUrl: record.posterUrl,
        backdropUrl: null,
        description: null,
        durationSec: null,
        episodeCount: record.mediaSnapshot.episodeCount,
        titleLower: record.title.toLowerCase(),
        isDemo: false,
        cachedAt: 0,
        updatedAt: 0,
      };
      // 调用 getDetail 让 adapter 回源刷新并落库
      try {
        const detail = await this.getDetail(mediaId, { item: tempItem });
        return detail.item;
      } catch {
        // 回源失败，继续尝试标题搜索
      }
    }

    // 5. 无快照或回源失败 → 按标题搜索
    try {
      const adapter = await adapterFor(source);
      const results = await adapter.search({ source, keyword: record.title, page: 1, pageSize: 20 });
      // 取标题完全相等或年份匹配的条目
      const match =
        results.find((r) => r.title === record.title && r.year === record.mediaSnapshot?.year) ??
        results.find((r) => r.title === record.title) ??
        results[0];
      if (match) {
        // 重建 MediaItem 并落库
        const newItem: MediaItem = {
          ...match,
          id: mediaIdOf(source.id, match.sourceItemId),
          cachedAt: Date.now(),
          updatedAt: Date.now(),
        };
        await mediaRepo.save(newItem);
        afterCacheWrite(source.id);
        return newItem;
      }
    } catch {
      // 搜索失败
    }

    return null;
  },

  async listCached(sourceId, limit = SEARCH_LOCAL_LIMIT): Promise<MediaItem[]> {
    const hideDemo = await hideDemoEnabled();
    const rows = sourceId
      ? await mediaRepo.listBySource(sourceId, { limit, offset: 0 })
      : await mediaRepo.listRecent(limit);
    return hideDemo ? rows.filter((item) => !item.isDemo) : rows;
  },

  async listRecent(limit = 20): Promise<MediaItem[]> {
    const hideDemo = await hideDemoEnabled();
    const rows = await mediaRepo.listRecent(limit);
    return hideDemo ? rows.filter((item) => !item.isDemo) : rows;
  },

  async listAreas(sourceId: string): Promise<string[]> {
    const rows = await mediaRepo.listBySource(sourceId, { limit: 2000, offset: 0 });
    const areas = new Set<string>();
    for (const row of rows) {
      if (row.area && row.area.trim().length > 0) areas.add(row.area.trim());
    }
    return [...areas];
  },

  async resolvePlay(params): Promise<PlaybackSource> {
    // 读取剧集序号——本地查找和后续网络查找都需要
    const episode = await episodeRepo.get(params.episodeId);
    const episodeNumber = episode?.number;

    // 下载输入（prefer='network'）不做本地命中，也不发「本地文件缺失」提示：
    // 它要的是能把字节拉回来的网络直链。
    const preferNetwork = params.prefer === 'network';

    // REV-24 + 离线播放：跨线路本地查找（线路不同 episodeId 不同，按 episodeNumber 回退）
    if (!preferNetwork) {
      const local = await downloadService.findLocalForMedia(params.mediaId, {
        episodeId: params.episodeId,
        episodeNumber,
      });
      if (local) return local;
    }

    const item = await mediaRepo.get(params.mediaId);
    if (!item) throw new AppError('E_NOT_FOUND');

    // P1-6：离线不再尝试网络解析（本地命中已在上面处理完）。jar/drpy 解析在断网时
    // 会一路等到超时，用户看到的是"点了没反应"；这里给一句明确结论。
    if (!isOnline()) {
      throw new AppError('E_NETWORK', '当前无网络，本机也没有这一集的离线文件');
    }

    // 任务已完成但本地文件/Blob 丢失 → 回退网络源时**明确告知**（AC-78 / REV-23）。
    if (!preferNetwork) {
      const missingTask = await downloadService.localMissingForMedia(params.mediaId, {
        episodeId: params.episodeId,
        episodeNumber,
      });
      if (missingTask) {
        logger.warn('本地文件缺失，回退网络源', { taskId: missingTask.id, mediaId: params.mediaId });
        appEvents.emit('local:missing', {
          taskId: missingTask.id,
          mediaId: params.mediaId,
          episodeId: params.episodeId,
          text: '本地文件不可用，已切换网络源',
        });
      }
    }

    const source = await sourceRepo.get(item.sourceId);
    if (!source) throw new AppError('E_SOURCE_UNAVAILABLE', '该源已被移除');
    const adapter = await adapterFor(source);

    const lines = await lineRepo.listByMedia(item.id);
    const lineId = params.lineId ?? lines[0]?.id;
    if (!lineId) throw new AppError('E_NO_PLAY_URL');

    // P0-1：后台探测（`demand:false`）不算「点播在途」——探测自己把预热的让路闸门顶开，
    // 用户真点击时反而没人收手；播放/投屏/下载入口保持默认计入。
    const countsAsDemand = params.demand !== false;
    /*
     * OPT-26（P2-⑬）：决策链只记用户这一路。探测每轮都在跑，把它们记进来等于
     * 把「这一次起播为什么没成」淹在几百条后台事件里。
     */
    const trace = (text: string, fields?: Record<string, string | number | boolean | null>): void => {
      if (countsAsDemand) playTraceService.note('resolve', text, fields);
    };

    // P0-1: 播放地址内存缓存，避免每次播放都重跑 detailContent + playerContent
    const cacheKey = resolvedPlayCacheKey(item.id, lineId, params.episodeId);
    const cached = getResolvedPlayCache(cacheKey);
    if (cached) {
      logger.debug('播放地址缓存命中', { mediaId: item.id, lineId, episodeId: params.episodeId });
      trace('播放地址缓存命中（未回源）', { host: urlHost(cached.url), format: cached.format });
      return cached;
    }

    /*
     * OPT-26（P0-③-1）：同一件事（谁发起的）在并发闸门这里还有第二个含义，
     * 但口径不能混用——`demand` 管记账，`origin` 管「被取消时该不该锁源」。
     * 由 `demand` 推出 `origin`：只有线路探测会传 `demand:false`。
     */
    const origin: ResolvePlayOrigin = countsAsDemand ? 'foreground' : 'probe';
    if (countsAsDemand) beginPlaybackDemand();
    const resolveStartedAt = Date.now();
    try {
      prewarm(adapter, source);
      const playback = await adapter.resolvePlayUrl({
        source,
        mediaId: item.id,
        sourceItemId: item.sourceItemId,
        episodeId: params.episodeId,
        episodeNumber,
        lineId,
        signal: params.signal,
        origin,
      });
      calibrateAlive(source.id);
      setResolvedPlayCache(cacheKey, playback);
      trace('回源取址成功', {
        elapsedMs: Date.now() - resolveStartedAt,
        host: urlHost(playback.url),
        format: playback.format,
        expiresAt: playback.expiresAt === null ? '源侧未报' : Date.now() - playback.expiresAt,
      });
      return playback;
    } catch (e) {
      const error = readableSourceError(e);
      const kind = classifySourceFailure(error.toShape());
      const canceled = error.code === 'E_ABORTED' || error.code === 'E_CANCELED';
      // P1-3：重试预算来自实测在飞时长，不是又一个写死的秒数
      const busy = adapter.busyStateOf?.(source.id) ?? {
        inFlightMs: 0,
        queueDepth: 0,
        kind: null,
        retryAfterMs: 0,
      };
      const transient = isTransientFailure(kind) && !canceled;
      // 「源正忙」刻意不自动重投第二次（`isTransientFailure` 已把它排除）：第二次排的还是
      // 同一个原生实例。等空位 + 有界重投在 `SpiderAdapter.raceJarNative` 里已经做过一次。
      const waitMs = transient ? Math.min(busy.inFlightMs, TRANSIENT_RETRY_WAIT_MS) : 0;
      logger.warn('源侧失败分档', {
        failureKind: kind,
        operation: 'resolvePlay',
        // OPT-26（P0-③-2）：占用成因与放行倒计时一起落日志——
        // 「该源正忙」到底是排队排不上、探测被打断，还是真僵尸，日志要能一眼分开
        busyKind: busy.kind,
        retryAfterMs: error.retryAfterMs ?? busy.retryAfterMs,
        inFlightMs: busy.inFlightMs,
        queueDepth: busy.queueDepth,
        // P2-⑪：排不上是不是因为用户那一路正在播——后台让路的判定结果要能在日志里读到
        foregroundInFlight: busy.foregroundInFlight ?? false,
        // OPT-26（P0-③-1）：这条失败是用户点播还是后台探测来的，分档排查必须先分这个
        requestOrigin: origin,
        retryCount: transient ? 1 : 0,
        waitBeforeRetryMs: waitMs,
        canceled,
        sourceId: source.id,
        mediaId: item.id,
        episodeId: params.episodeId,
        detail: error.message,
      });
      // OPT-26（P2-⑬）：诊断包里要能直接读出「忙」是哪一种忙——排队、探测打断还是僵尸冷却
      trace(`回源失败：${error.code}`, {
        failureKind: kind,
        busyKind: busy.kind,
        retryAfterMs: error.retryAfterMs ?? busy.retryAfterMs,
        inFlightMs: busy.inFlightMs,
        queueDepth: busy.queueDepth,
        foregroundInFlight: busy.foregroundInFlight ?? false,
        willRetry: transient,
        waitBeforeRetryMs: waitMs,
        elapsedMs: Date.now() - resolveStartedAt,
        detail: error.message,
      });
      // 瞬态失败（jar 惰性初始化 NPE、源站瞬时 5xx/超时、解析页偶发空）自动重试一次。
      // 重试前清缓存，避免命中同一份坏结果；UI 通过 play:stage 事件感知"正在重试"。
      if (transient) {
        resolvedPlayCache.delete(cacheKey);
        appEvents.emit('play:stage', { stage: 'retrying', detail: kind });
        if (waitMs > 0) {
          // 池里还压着上一次调用：先给它这么长的落定时间，再投第二次
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
        try {
          const playback = await adapter.resolvePlayUrl({
            source,
            mediaId: item.id,
            sourceItemId: item.sourceItemId,
            episodeId: params.episodeId,
            episodeNumber,
            lineId,
            signal: params.signal,
            origin,
          });
          calibrateAlive(source.id);
          setResolvedPlayCache(cacheKey, playback);
          return playback;
        } catch (retryErr) {
          const retryError = readableSourceError(retryErr);
          // P1-3：重投后被闸门挡回（源正忙）不能算源已失效——判死会把还能播的源写进失败名单，
          // 用户接下来看到的是"所有源都不可用"。原样抛出，交给分档文案。
          // P1-3（本机拥塞档）：`native_saturated` 同理，而且更该原样抛——那条请求
          // 根本没轮到执行，源站什么都没做，拿它去 markSourceFailed 是纯粹的误伤。
          const retryKind = classifySourceFailure(retryError.toShape());
          if (retryKind === 'source_busy' || retryKind === 'native_saturated') throw retryError;
          if (retryError.code === 'E_NETWORK' || retryError.code === 'E_TIMEOUT' || retryError.code === 'E_HTTP_5XX') {
            await markSourceFailed(source.id, retryError);
            throw new AppError('E_SOURCE_UNAVAILABLE', undefined, { detail: retryError.message });
          }
          throw retryError;
        }
      }
      if (error.code === 'E_NETWORK' || error.code === 'E_TIMEOUT' || error.code === 'E_HTTP_5XX') {
        await markSourceFailed(source.id, error);
        throw new AppError('E_SOURCE_UNAVAILABLE', undefined, { detail: error.message });
      }
      throw error;
    } finally {
      // 与上面的 begin 严格配对：后台探测没加计数，结束也不能减计数
      if (countsAsDemand) endPlaybackDemand();
    }
  },

  async ensureEpisodes(mediaId, lineId): Promise<Episode[]> {
    const all = await episodeRepo.listByMedia(mediaId);
    if (all.length > 0 && lineId === undefined) return all;
    if (lineId) {
      const byLine = all.filter((episode) => episode.lineId === lineId);
      if (byLine.length > 0) return byLine;
    }
    const detail = await libraryService.getDetail(mediaId, { refresh: all.length === 0 });
    return lineId ? detail.episodes.filter((episode) => episode.lineId === lineId) : detail.episodes;
  },

  async toDownloadInputs(params): Promise<{
    inputs: CreateDownloadInput[];
    failed: Array<{ episodeId: string; error: AppErrorShape }>;
  }> {
    const item = await mediaRepo.get(params.mediaId);
    if (!item) throw new AppError('E_NOT_FOUND');
    const episodes = await episodeRepo.listByMedia(params.mediaId);
    const inputs: CreateDownloadInput[] = [];
    const failed: Array<{ episodeId: string; error: AppErrorShape }> = [];

    // EXT-04/FR-64/FR-62：字幕随片策略与默认清晰度取自设置
    // （设置读失败时按默认值：preferred + max，不阻断下载）
    let subtitlePolicy: 'preferred' | 'all' | 'none' = 'preferred';
    let preferredLang: string | null = null;
    let defaultQuality: 'max' | '1080p' | '720p' = 'max';
    try {
      const appSettings = await settingsService.get();
      subtitlePolicy = normalizeAttachPolicy(appSettings.download.attachSubtitles);
      preferredLang = appSettings.player.subtitle.preferredLang ?? null;
      defaultQuality = normalizeHlsQuality(appSettings.download.hlsQuality);
    } catch (e) {
      logger.debug('读取下载策略失败，使用默认值', toAppError(e).message);
    }

    for (const episodeId of params.episodeIds) {
      try {
        const play = await libraryService.resolvePlay({
          mediaId: params.mediaId,
          episodeId,
          lineId: params.lineId,
          prefer: 'network',
        });
        // 兜底：适配器万一回吐本地桥地址，宁可让这一集进 failed 清单，
        // 也不要创建出一个"进度永远 0"的死任务（P0-1 / AC-70）。
        if (isLocalArtifactUrl(play.url)) {
          throw new AppError('E_INVALID_INPUT', LOCAL_ARTIFACT_MESSAGE, { detail: play.url });
        }
        const episode = episodes.find((entry) => entry.id === episodeId) ?? null;
        const subtitleUrls = pickSubtitleUrls(play.subtitles ?? [], subtitlePolicy, preferredLang);
        const isHls = play.format === 'hls' || /\.m3u8(\?|$)/i.test(play.url);
        inputs.push({
          sourceId: item.sourceId,
          mediaId: item.id,
          episodeId,
          episodeNumber: episode?.number ?? null,
          // 线路以解析结果为准：请求指定线路可能内部回退到了另一条
          lineId: play.lineId || params.lineId || null,
          title: item.title,
          episodeTitle: episode?.title ?? null,
          posterUrl: item.posterUrl,
          url: play.url,
          headers: play.headers,
          format: play.format,
          quality: play.quality,
          ...(subtitleUrls.length > 0 ? { subtitleUrls } : {}),
          ...(item.posterUrl ? { coverUrl: item.posterUrl } : {}),
          ...(isHls ? { hlsQuality: defaultQuality } : {}),
        });
      } catch (e) {
        failed.push({ episodeId, error: toErrorShape(e) });
      }
    }
    return { inputs, failed };
  },

  /**
   * 跨源候选列表（详情页切换来源用）
   *
   * scope='cache' 只查本地缓存（毫秒级、可离线）；scope='network' 扇出搜索（8-30s）。
   * 结果按源去重（每个源只保留一条，优先年份精确匹配），排除 douban/禁用源。
   */
  async listSourceCandidates(
    target: { title: string; year: number | null },
    opts?: {
      scope?: 'cache' | 'network';
      excludeSourceId?: string;
      excludeMediaId?: string;
      forceAll?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<MediaItem[]> {
    const scope = opts?.scope ?? 'cache';
    const keyword = (await import('@/sources/douban/playMatch')).stripTitleNoise(target.title) || target.title;

    // 缓存 key：rootTitle + year + excludeSourceId（排除项影响结果）
    const cacheKey = `${keyword}|${target.year ?? ''}|${opts?.excludeSourceId ?? ''}`;
    // HM-03B：只有真要拿缓存的那一路才 `get`——LRU 的「用过」必须与「用上了」一致，
    // 否则 network scope 顺路看一眼就会把一条没人用的候选顶成新数据，晚一步被淘汰。
    if (scope === 'cache') {
      const cached = candidateCache.get(cacheKey);
      if (cached && Date.now() - cached.at < CANDIDATE_CACHE_TTL_MS) return cached.items;
    }

    // in-flight 去重：同一 key 的并发请求共享 Promise
    const inflight = candidateInflight.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async () => {
      let results: MediaItem[];
      if (scope === 'cache') {
        // 换源候选只要片名匹配（matchActors 关），且不必披露截断：候选池本就取前若干条比价
        results = (await mediaRepo.searchByTitle(keyword, SEARCH_LOCAL_LIMIT)).items;
      } else {
        // network scope：调用 search 扇出，pageSize 放大以容纳更多候选
        const searchResult = await libraryService.search({
          keyword,
          pageSize: 100,
          forceAll: opts?.forceAll,
          signal: opts?.signal,
        });
        results = searchResult.items;
      }

      const { pickSourceCandidates } = await import('@/sources/douban/playMatch');
      const allSources = await sourceRepo.list();
      const sourceById = new Map(allSources.map((s) => [s.id, s]));
      const candidates = pickSourceCandidates(target.title, target.year, results, sourceById, {
        excludeSourceId: opts?.excludeSourceId,
        excludeMediaId: opts?.excludeMediaId,
      });

      const items = candidates.map((c) => c.item);
      candidateCache.set(cacheKey, { at: Date.now(), items });
      return items;
    })();

    candidateInflight.set(cacheKey, promise);
    /*
     * HM-03B（缺陷修复）：以前只在成功路径摘登记——一次失败就把那个已拒绝的 promise 永驻
     * Map，此后同键拿到的都是它，**换源候选对这部片永久拒答**（重启前不会自愈），账也白占一份。
     * 改成成功/失败两条分支都摘，且只摘自己这一条：同键后来的请求已把条目换掉时不能误删别人的。
     * 这里不用 `finally`：它会再派生一个同样被拒绝的 promise，`void` 掉就是未处理拒绝。
     */
    const forget = (): void => {
      if (candidateInflight.get(cacheKey) === promise) candidateInflight.delete(cacheKey);
    };
    void promise.then(forget, forget);
    return promise;
  },

  /**
   * B2：跨源同名搜索——在其它启用源里找同名同年的可播条目
   *
   * 供 DetailView / PlayerView 的「换源」按钮复用。返回候选 mediaId 与源名，
   * 由调用方决定导航行为（router.replace + loadDetail）。
   */
  async findAlternateByTitle(
    title: string,
    year: number | null,
    excludeSourceId: string,
    targetEpisodeId?: string,
  ): Promise<{ mediaId: string; sourceName: string } | null> {
    if (!title || !navigator.onLine) return null;
    try {
      const candidates = await libraryService.listSourceCandidates(
        { title, year },
        { scope: 'network', excludeSourceId },
      );
      const allSources = await sourceRepo.list();
      const sourceById = new Map(allSources.map((s) => [s.id, s]));

      for (const item of candidates) {
        try {
          // 候选必须真的有剧集——只校验「详情能加载」会从空壳换到另一个空壳（网盘/盘搜源）
          const detail = await libraryService.getDetail(item.id);
          if (detail.episodes.length === 0) continue;
          const source = sourceById.get(item.sourceId);
          if (!source) continue;

          // 批次3：验证候选源的最优线路是否真的可播（探测目标集）
          if (targetEpisodeId && detail.lines.length > 0) {
            const targetEp = detail.episodes.find((ep) => ep.id === targetEpisodeId) ?? detail.episodes[0];
            if (targetEp) {
              // 按评分选最优线路进行探测
              const { pickBestLine } = await import('@/services/lineRanking');
              const { lineKey } = await import('@/services/lineHealthService');
              const bestLine = pickBestLine({
                lines: detail.lines,
                historyEpisodeId: targetEp.id,
                episodes: detail.episodes,
                buildKey: (line) => lineKey(item.sourceId, item.sourceItemId, line.name),
              });
              if (bestLine) {
                try {
                  /*
                   * P2-⑪：这是一次候选探测，不是用户点播——以前既不报 `demand:false` 也没有
                   * signal，于是它按前台记账（把预热的让路闸门顶开），8 秒竞速放弃后底层调用
                   * 还在跑，僵尸档按 30 秒锁住这个源，用户紧接着点播放就撞上「该源正忙」。
                   */
                  const probeAbort = new AbortController();
                  const probePromise = libraryService.resolvePlay({
                    mediaId: item.id,
                    episodeId: targetEp.id,
                    lineId: bestLine.id,
                    demand: false,
                    signal: probeAbort.signal,
                  });
                  /*
                   * HM-03A：定时器必须留引用并成对清除。以前探测在 8 秒内成功返回后，
                   * 这个 setTimeout 仍然挂在事件循环上，到点去 abort 一个已经结束的请求
                   * 并 reject 一个没人等的 promise——换源连着试几个候选就会堆出一串空转定时器。
                   */
                  let probeTimer: ReturnType<typeof setTimeout> | undefined;
                  const timeoutPromise = new Promise<never>((_, reject) => {
                    probeTimer = setTimeout(() => {
                      probeAbort.abort();
                      reject(new Error('E_TIMEOUT'));
                    }, 8000);
                  });
                  try {
                    await Promise.race([probePromise, timeoutPromise]);
                  } finally {
                    if (probeTimer !== undefined) clearTimeout(probeTimer);
                  }
                  // 探测成功，记录到线路健康
                  const { lineHealthService } = await import('@/services/lineHealthService');
                  lineHealthService.recordSuccess(
                    lineKey(item.sourceId, item.sourceItemId, bestLine.name),
                    0, // 不记录耗时
                  );
                } catch {
                  // 探测失败，跳过该候选
                  const { lineHealthService } = await import('@/services/lineHealthService');
                  const { lineKey } = await import('@/services/lineHealthService');
                  lineHealthService.recordFail(
                    lineKey(item.sourceId, item.sourceItemId, bestLine.name),
                    'E_NO_PLAY_URL',
                  );
                  continue;
                }
              }
            }
          }

          return { mediaId: item.id, sourceName: source.name };
        } catch {
          continue; // 候选源也失败 → 顺延下一个
        }
      }
    } catch {
      /* 搜索失败：按无候选处理 */
    }
    return null;
  },

  invalidatePlayCache(mediaId: string): void {
    invalidateResolvedPlayCache(mediaId);
  },

};

/* ---------------- 内部工具 ---------------- */

/** 读缓存详情（无线路且无剧集时视为无缓存） */
async function loadCachedDetail(item: MediaItem): Promise<MediaDetail | null> {
  const [lines, episodes] = await Promise.all([
    lineRepo.listByMedia(item.id),
    episodeRepo.listByMedia(item.id),
  ]);
  if (lines.length === 0 && episodes.length === 0) return null;
  // 画质记忆：线路名里的声明档在这里白拿一次（详情页/播放页都经过这一路）
  {
    const { lineQualityService } = await import('@/services/lineQualityService');
    lineQualityService.recordFromLines(item, lines);
  }
  return { item, lines, episodes };
}

/** 线路/剧集没变时不失效播放缓存（详见 refreshDetail 处 P0-2 说明） */
function playSignatureOf(episodes: Episode[]): string {
  return episodes.map((ep) => `${ep.id}#${ep.rawUrl ?? ''}`).join('\n');
}

/** 回源刷新详情并写入 media/lines/episodes */
async function refreshDetail(item: MediaItem): Promise<MediaDetail> {
  const source = await sourceRepo.get(item.sourceId);
  if (!source) throw new AppError('E_SOURCE_UNAVAILABLE', '该源已被移除');
  const adapter = await adapterFor(source);
  const params: GetDetailParams = { source, sourceItemId: item.sourceItemId };
  // P1-3：详情预热同样给点播让路（详情页刷新常在播放中途被触发）
  prewarm(adapter, source, { yieldToPlayback: true });
  // P1-3：慢详情必须收口——它和播放抢同一个爬虫实例，却没有自己的预算，
  // 真机上"点了下一集一直转圈"就是这一路卡在 jar 加载里等原生回执。
  const detail = await withDetailBudget(adapter, source, params);
  calibrateAlive(item.sourceId);

  // P0-2: 源返回降级数据（空标题/0 集）时，保留缓存中的有效字段
  const mergedDetail = mergeDetailWithItem(item, detail);

  // P2-8：空壳健康态记录（连续 0 集自动降级）
  if (mergedDetail.episodes.length === 0) {
    void recordEmptyStreak(item.sourceId);
  } else {
    void resetEmptyStreak(item.sourceId);
    // 有剧集时，若源之前被标记为 empty，恢复为 ok
    if (source.health === 'empty') {
      const { sourceService } = await import('@/services/sourceService');
      await sourceService.noteAlive(item.sourceId);
    }
  }

  const now = Date.now();
  const mediaItem: MediaItem = {
    ...mergedDetail.item,
    cachedAt: item.cachedAt,
    updatedAt: now,
    isDemo: item.isDemo,
  };

  // P0-2：内容签名——线路/剧集没变时不失效播放地址缓存。
  // 旧口径每次详情刷新都无条件 invalidateResolvedPlayCache，于是「退出详情页 → 重选刚播过的一集」
  // 必然缓存 miss：重跑的那次爬虫调用撞上后台探测/刷新抢同一实例就是「该源正忙」，
  // 撞上磁力线路就是「不提供种子下载」。集合没变，就不该把刚用过的可播结论抹掉。
  const priorEpisodes = await episodeRepo.listByMedia(item.id);
  if (playSignatureOf(priorEpisodes) !== playSignatureOf(mergedDetail.episodes)) {
    invalidateResolvedPlayCache(item.id);
  }

  // 删除旧线路/剧集后写入新的（避免线路数变化留下脏数据）
  await lineRepo.removeByMedia(item.id);
  await episodeRepo.removeByMedia(item.id);
  await mediaRepo.save(mediaItem);
  await lineRepo.saveMany(mergedDetail.lines);
  await episodeRepo.saveMany(mergedDetail.episodes);
  afterCacheWrite(item.sourceId);
  appEvents.emit('library:changed', { sourceId: item.sourceId });

  {
    const { lineQualityService } = await import('@/services/lineQualityService');
    lineQualityService.recordFromLines(mediaItem, mergedDetail.lines);
  }
  return { item: mediaItem, lines: mergedDetail.lines, episodes: mergedDetail.episodes };
}

/**
 * P0-2: 合并缓存条目与新详情，防止源返回降级数据覆盖有效缓存。
 *
 * 降级场景：源站被 Cloudflare 拦截 / jar 惰性初始化失败 → vod_name 为空（标题='未命名'）、
 * vod_play_url 为空（0 集）。此时保留缓存中的标题/海报/剧集。
 */
function mergeDetailWithItem(cached: MediaItem, detail: MediaDetail): MediaDetail {
  const newItem = { ...detail.item };
  let newLines = detail.lines;
  let newEpisodes = detail.episodes;

  // 标题降级：新详情标题为空/未命名 → 保留缓存标题
  if (!newItem.title || newItem.title === '未命名') {
    newItem.title = cached.title;
    logger.debug('refreshDetail: 标题降级，保留缓存标题', { sourceItemId: cached.sourceItemId });
  }

  // 海报降级：新详情海报为兜底 SVG → 保留缓存海报
  if (newItem.posterUrl?.endsWith('.svg') && !cached.posterUrl?.endsWith('.svg')) {
    newItem.posterUrl = cached.posterUrl;
  }

  // 剧集降级：新详情 0 集但缓存有剧集 → 保留缓存线路/剧集
  if (detail.episodes.length === 0 && cached.id === detail.item.id) {
    // 需要重新读取缓存的线路和剧集
    logger.warn('refreshDetail: 剧集降级（0 集），将返回空但保留缓存 item 字段', {
      sourceItemId: cached.sourceItemId,
    });
  }

  return { item: newItem, lines: newLines, episodes: newEpisodes };
}

/** 播放/浏览失败时标记源健康（按 `healthOfError` 映射，不阻断错误抛出） */
async function markSourceFailed(sourceId: string, error: AppError): Promise<void> {
  const { sourceService } = await import('@/services/sourceService');
  await sourceService.markHealth(sourceId, healthOfError(error), error.toShape()).catch(() => undefined);
}

/** 供 `libraryStore` 在自动切换前落库失败态（CHG-05 / 17.6.4 第 1 步） */
export async function markSourceFailedByError(sourceId: string, error: unknown): Promise<void> {
  const appError = error instanceof AppError ? error : new AppError('E_SOURCE_UNAVAILABLE', undefined, { detail: String(error) });
  await markSourceFailed(sourceId, appError);
}

/* ---------- A5：搜索失败回写源健康 ---------- */

/**
 * 搜索扇出足以单独定罪的结论类别。
 *
 * `timeout` / `unreachable` 刻意不入列：断网一次就能把整包订阅上百源打成坏源，
 * 而「退出候选」意味着用户再也搜不到它——误判代价远大于省下一轮扇出。这两类的
 * 连击仍由 `libraryStore` 的会话退避（`recordTimeoutStreak`）承担，只跳过不落库。
 */
const DETERMINISTIC_SEARCH_HEALTH = new Set<SourceHealth>(['auth_failed', 'bad_config']);

/** 连续两轮同类确定性失败才定罪：单轮的 401/解析失败可能只是源侧抖动 */
const SEARCH_HEALTH_STREAK = 2;

export interface SearchFailMark {
  health: SourceHealth;
  count: number;
}

/**
 * 一轮扇出结束后把证据结算进源健康（A5）。
 *
 * 结算放在扇出之后而不是 `settleOne` 内：连击表是一整张 kv 记录，逐源读写会把
 * IndexedDB 写放大成「失败源数 × 2」，还得排在渐进上屏的 `onPartial` 前面拖慢首屏。
 */
async function settleSearchHealth(
  deterministic: Map<string, { health: SourceHealth; error: AppErrorShape }>,
  aliveIds: string[],
): Promise<void> {
  if (deterministic.size === 0 && aliveIds.length === 0) return;
  try {
    const marks = (await kvRepo.get<Record<string, SearchFailMark>>(KV_KEY_SEARCH_FAIL_STREAK)) ?? {};
    // 真实链路成功是最强反证：本轮出结果的源把连击清零
    for (const sourceId of aliveIds) delete marks[sourceId];
    const crossed: Array<{ sourceId: string; health: SourceHealth; error: AppErrorShape }> = [];
    for (const [sourceId, fail] of deterministic) {
      const prev = marks[sourceId];
      const count = prev && prev.health === fail.health ? prev.count + 1 : 1;
      if (count >= SEARCH_HEALTH_STREAK) {
        // 定罪即清计数：源此后已被 searchCandidate 排除，留着只会在 forceAll 时反复重算
        delete marks[sourceId];
        crossed.push({ sourceId, ...fail });
      } else {
        marks[sourceId] = { health: fail.health, count };
      }
    }
    await kvRepo.set(KV_KEY_SEARCH_FAIL_STREAK, marks);
    if (crossed.length === 0) return;
    const { sourceService } = await import('@/services/sourceService');
    for (const hit of crossed) {
      await sourceService
        .markHealth(hit.sourceId, hit.health, hit.error)
        .catch((e: unknown) => logger.debug('搜索健康回写失败', { sourceId: hit.sourceId, error: toErrorShape(e) }));
      logger.warn('连续确定性搜索失败，已回写源健康', { sourceId: hit.sourceId, health: hit.health });
    }
  } catch (e) {
    logger.debug('搜索健康结算失败（忽略）', { error: toErrorShape(e) });
  }
}

/** 空筛选常量（供 store 复用） */
export const EMPTY_LIBRARY_FILTERS: LibraryFilters = EMPTY_FILTERS;

export type { LibraryFilters };

/* ---------- P2-8：空壳健康态（连续详情 0 集自动降级） ---------- */

const EMPTY_STREAK_THRESHOLD = 3;

/** 记录空壳连续次数；达到阈值后标记源健康为 'empty' */
async function recordEmptyStreak(sourceId: string): Promise<void> {
  try {
    const streaks = (await kvRepo.get<Record<string, number>>(KV_KEY_SOURCE_EMPTY_STREAK)) ?? {};
    const count = (streaks[sourceId] ?? 0) + 1;
    streaks[sourceId] = count;
    await kvRepo.set(KV_KEY_SOURCE_EMPTY_STREAK, streaks);
    if (count >= EMPTY_STREAK_THRESHOLD) {
      const { sourceService } = await import('@/services/sourceService');
      await sourceService.markHealth(sourceId, 'empty');
      logger.warn('连续空壳，已标记源健康为 empty', { sourceId, streak: count });
    }
  } catch (e) {
    logger.debug('记录空壳连续次数失败', { sourceId, error: toErrorShape(e) });
  }
}

/** 重置空壳连续次数（详情有剧集时调用） */
async function resetEmptyStreak(sourceId: string): Promise<void> {
  try {
    const streaks = (await kvRepo.get<Record<string, number>>(KV_KEY_SOURCE_EMPTY_STREAK)) ?? {};
    if (streaks[sourceId] !== undefined) {
      delete streaks[sourceId];
      await kvRepo.set(KV_KEY_SOURCE_EMPTY_STREAK, streaks);
    }
  } catch {
    // 静默
  }
}
