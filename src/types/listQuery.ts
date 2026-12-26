import type { AppErrorShape } from './error';
import type { Source } from './source';
import type { MediaItem, MediaType } from './media';

/* ---------- 列表查询 ---------- */
export type LibraryFilterType = 'type' | 'year' | 'area';

export interface LibraryFilters {
  type: MediaType | null;
  yearFrom: number | null;
  yearTo: number | null;
  area: string | null;
  /**
   * 服务端筛选选中值（维度 key → 选项 value），仅在当前分类带 `Category.filters`
   * 配置时由 UI 生成，site/spider 适配器透传给源；其余维度为本地筛选。
   */
  ext?: Record<string, string> | null;
}

export interface PageQuery {
  page: number;
  pageSize: number;
  signal?: AbortSignal;
}

export interface PageResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number | null;
  hasMore: boolean;
  /** 结果来自本地缓存而不是本次源侧请求 */
  fromCache?: boolean;
  /** 本次回源失败但仍成功展示缓存时的原始错误 */
  cacheError?: AppErrorShape | null;
}

export interface BrowseParams extends PageQuery {
  source: Source;
  categoryId: string | null;
  filters: LibraryFilters;
}

export interface SearchParams extends PageQuery {
  source: Source;
  keyword: string;
  /** SO-05：计算后的单源预算（ms），透传给 crawl/invoke 内部超时 */
  budgetMs?: number;
}

export interface GetDetailParams {
  source: Source;
  sourceItemId: string;
  signal?: AbortSignal;
  /**
   * P2-⑪：发起场景。后台探活（可播性、体检第二轮）传 `probe`，爬虫闸门就会让它给
   * 在飞的点播让路；缺省 `foreground` 与点播/详情页同一条路。
   */
  origin?: ResolvePlayOrigin;
}

/**
 * OPT-26（P0-③-1）：一次取址是谁发起的。
 *
 * `probe` 是详情页后台线路探测——它 8 秒拿不到结果就丢，用户点播放还会立刻把它打断。
 * 这条信息决定爬虫闸门怎么记那笔未完成调用（详见 `SpiderAdapter.busyKindOf`）：
 * 探测被打断留下的调用一定会自己落定，等它就有空位；按 30 秒保守锁住源，
 * 等于用户每次「探测没等到 → 点播放」都自锁半分钟。
 */
export type ResolvePlayOrigin = 'probe' | 'foreground';

/**
 * OPT-26（P0-③-2）：适配器报告的原生占用状态。
 *
 * `kind` 与 `SpiderAdapter.NativeBusyKind` 同一口径（那边是私有实现，这里只暴露界面需要的档位）：
 * - `busy`：另一个调用还在跑，排队等得到空位；
 * - `zombie`：超时/被放弃的调用仍在原生线程里，等不到确定时刻；
 * - `probe_abort`：探测被点播放打断，一定会自己落定（不会登记闸门，故界面侧 `retryAfterMs` 为 0）；
 * - `null`：此刻没有登记到的占用。
 *
 * `retryAfterMs` 只在闸门真实存在时非 0；界面用它做倒计时与到点自动重试，不许自己猜秒数。
 */
export type SourceBusyKind = 'busy' | 'zombie' | 'probe_abort';

export interface SourceBusyState {
  inFlightMs: number;
  queueDepth: number;
  kind: SourceBusyKind | null;
  retryAfterMs: number;
  /**
   * P2-⑪：这一源上此刻是否压着前台调用（含 JS 侧已放弃、原生仍在跑的那条）。
   * 后台让路的全部依据就是这个读数：为真时探测不开口，日志里也能看出"排不上是因为有人在播"。
   */
  foregroundInFlight?: boolean;
}

export interface ResolvePlayParams {
  source: Source;
  mediaId: string;
  sourceItemId: string;
  episodeId: string;
  lineId: string;
  /** P0-4: 剧集序号（用于 id 匹配失败时的兜底定位） */
  episodeNumber?: number;
  signal?: AbortSignal;
  /** OPT-26（P0-③-1）：缺省按 `foreground`（用户请求）处理 */
  origin?: ResolvePlayOrigin;
}

export interface SearchResult {
  items: MediaItem[];
  /** 返回结果的源 ID 列表 */
  sourceIds: string[];
  failed: Array<{ sourceId: string; error: AppErrorShape }>;
  /** CHG-15：实际参与远程搜索的源数量；0 时结果不可信，UI 需给出诊断 */
  candidates: number;
  /** 因体检失效/类型不支持/关闭搜索被过滤掉的启用源数量 */
  filteredOut: number;
  /** v1.7/CHG-20：按「归一化片名+年份」聚合的分组视图（items 为组内按源质量排序的条目） */
  groups?: SearchResultGroup[];
  /** SO-02：全局截止（28s）后因超时未启动搜索的源 ID */
  skippedSourceIds: string[];
  /**
   * OPT-21：本地库的子串扫描被时间预算截断。
   *
   * 与 `skippedSourceIds` 是两件事：那是"远程还有源没试"，这是"本地只翻了前面一段记录"。
   * 截断按主键序（= 源分组顺序），丢的是靠后的整片源而不是均匀尾批，UI 必须说出去，
   * 否则「库里明明有」会被读成「没搜到」。
   */
  localTruncated: boolean;
}

/** 一次本地搜索扫描的结果（OPT-21：`visited` / `truncated` 用来说明"没扫完"这件事） */
export interface LocalSearchScan {
  items: MediaItem[];
  /** 子串兜底这一趟走过的记录数（前缀阶段就凑满 limit 时为 0） */
  visited: number;
  /** 时间预算耗尽、表没扫完：`items` 只覆盖主键序靠前的一段 */
  truncated: boolean;
}

/** v1.7/CHG-20 聚合检索：检索范围 */
export type SearchScope = 'all' | 'site' | 'spider' | 'douban' | 'selected';

/**
 * SE-SORT：结果排序方式。`relevance` 是既有口径（searchAggregate 的 8 元组），
 * 其余三项只在展示层重排，不改归组与组内排序。
 */
export type SearchSortMode = 'relevance' | 'year' | 'rating' | 'quality';

/** 跨源聚合分组（同一部片在不同源的结果归并） */
export interface SearchResultGroup {
  /** 归一化片名 + `:`` + 年份（缺失为 unknown） */
  key: string;
  /** 归组用的根标题（手动合并折叠后的有效根）；`title` 是给人看的代表名，两者口径不同 */
  root: string;
  title: string;
  year: number | null;
  /** 组内条目，按源健康 tier → 延迟 → sort 排序 */
  items: MediaItem[];
}
