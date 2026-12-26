/**
 * 媒体库 Store（API-14）
 *
 * 页面四态（LoadState）与分页由 Store 维护，数据请求全部经 `libraryService`。
 */
import { defineStore } from 'pinia';
import { computed, ref, shallowRef, watch } from 'vue';

import {
  libraryService,
  EMPTY_LIBRARY_FILTERS,
  markSourceFailedByError,
  type CategoryListResult,
} from '@/services/libraryService';
import { localWorkProjectionService, type LocalWorkRootState } from '@/services/localWorkProjectionService';
import {
  buildTailSuggestions,
  failedSourceIds,
  groupSearchResults,
  normalizeSearchKeyword,
  selectRepresentative,
} from '@/services/searchAggregate';
import { playabilityService } from '@/services/playabilityService';
import { mediaMergeService } from '@/services/mediaMerge';
import { mediaOverlayService } from '@/services/mediaOverlay';
import { expansionCandidates } from '@/services/queryExpansion';
import { lookupAliases } from '@/services/aliasService';
import { lineHealthService } from '@/services/lineHealthService';
import { lineQualityService } from '@/services/lineQualityService';
import { appEvents } from '@/services/events';
import { useSourceStore } from '@/stores/sourceStore';
import {
  PAGE_SIZE,
  SEARCH_AGGREGATE_MERGE_MS,
  SEARCH_EXPANSION_DEADLINE_MS,
  SEARCH_LOCAL_LIMIT,
} from '@/shared/constants';
import { AppError, isCanceled, toAppError, toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { isOnline } from '@/native/network';
import type { PlayabilityStatus } from '@/services/playabilityService';
import {
  createDefaultLibraryQuery,
  localIgnoredDimensions,
  normalizeLibraryQuery,
  type LibraryQuery,
  type LibraryQueryInput,
  type LocalWorkListItem,
} from '@/types/libraryQuery';
import type {
  AppErrorShape,
  Category,
  CreateDownloadInput,
  LibraryFilters,
  LoadState,
  MediaDetail,
  MediaItem,
  PageResult,
  PlaybackSource,
  SearchScope,
  SearchResultGroup,
  SearchSortMode,
  SourceType,
} from '@/types';

export const useLibraryStore = defineStore('library', () => {
  const categories = ref<Category[]>([]);
  const currentCategoryId = ref<string | null>(null);
  const filters = ref<LibraryFilters>({ ...EMPTY_LIBRARY_FILTERS });
  const items = ref<MediaItem[]>([]);
  const page = ref(0);
  const hasMore = ref(false);
  const state = ref<LoadState>('idle');
  const error = ref<AppErrorShape | null>(null);
  const categoryState = ref<LoadState>('idle');
  const categoryError = ref<AppErrorShape | null>(null);
  const categoriesFromCache = ref(false);
  const itemsFromCache = ref(false);
  const itemsCacheError = ref<AppErrorShape | null>(null);
  /**
   * 自动换源策略。手动选源时进入 `manual`，避免用户明确点开的坏源在首屏失败后
   * 立刻被悄悄换成另一个源；其它入口保持既有 `auto`。
   */
  const fallbackPolicy = ref<'auto' | 'manual'>('auto');

  /** 当前源缓存推导的地区选项（筛选面板用；源侧 filter 配置优先，此处兜底） */
  const areaOptions = ref<string[]>([]);

  /* ---------- HM-02B：本地片库查询状态（与源浏览完全隔离） ---------- */
  const localMode = ref(false);
  const localQuery = ref<LibraryQuery>(createDefaultLibraryQuery());
  const localItems = ref<LocalWorkListItem[]>([]);
  const localHasMore = ref(false);
  const localNextCursor = ref<string | null>(null);
  const localScanTruncated = ref(false);
  /** MD-02：元数据触上限，本轮年代/类型维度主动没参与（界面另说一句，不与上面那句混） */
  const localMetadataPartial = ref(false);
  /** SE-01：关键词本轮没用上索引（退回全表扫描）/ 索引命中触上限 */
  const localIndexMissing = ref(false);
  const localIndexPartial = ref(false);
  /**
   * SE-03：本轮采纳的降级档位（0 = 未降级）。续页取**最大值**而不是覆盖——
   * 首页降到 L2、续页回到 L0 时，界面那句「已缩小搜索范围」不该被后一页抹掉。
   */
  const localDegradeLevel = ref(0);
  /** SE-03：降到底仍触顶，界面要说「结果过多，请补充条件」 */
  const localTooMany = ref(false);
  /** SE-02 批次 C：续播键触扫描上限，「最近观看」这一轮没读全，界面按它单独说一句 */
  const localWatchPartial = ref(false);
  const localState = ref<LoadState>('idle');
  const localError = ref<AppErrorShape | null>(null);
  let localRequestSeq = 0;
  let localController: AbortController | null = null;

  /**
   * 本地作品投影相对**当前查询范围**整体处于哪个阶段。
   *
   * 界面上的四句话（未接入 / 索引待建立 / 正常列表 / 重建失败）只能由它起头，不能由
   * 「查出来 0 条」起头——后者在投影没建好时等于用一次没依据的查询替整个片库说「没有」。
   * 指定了 `rootId` 就只看那个根（筛选面板按根查时，别的根就绪与否不该掩盖本根的事实）。
   *
   * 聚合优先级 `ready > pending > failed > none`：只要有一个根的投影可用，列表就能出真话，
   * 另一个根失败是**那一个根**的事（`localWorkProjectionService.statuses` 里有逐根明细）。
   */
  const localIndexState = computed<LocalWorkRootState>(() => {
    const all = Object.values(localWorkProjectionService.statuses.value);
    const rootId = localQuery.value.rootId;
    const scope = rootId ? all.filter((s) => s.rootId === rootId) : all;
    if (scope.some((s) => s.state === 'ready')) return 'ready';
    if (scope.some((s) => s.state === 'pending')) return 'pending';
    if (scope.some((s) => s.state === 'failed')) return 'failed';
    return 'none';
  });
  /** 投影就绪才认为「本地片库可查」：未就绪时列表分支一律不渲染，也不发查询 */
  const localAvailable = computed(() => localIndexState.value === 'ready');
  /**
   * 地址或筛选里带着、但仍给不出真值的维度（NFO 判不出的那三类类型）。
   *
   * 处理方式与搜索侧 `keyword_ignored` 同一口径：不静默丢掉，也不擅自实现一个假筛选——
   * 界面按这份清单明说「本轮未生效」；版本数自 PL-01 起已退出这份清单。
   */
  const localIgnoredFilters = computed(() => localIgnoredDimensions(localQuery.value));

  const searchKeyword = ref('');
  const searchState = ref<LoadState>('idle');
  const searchFailed = ref<Array<{ sourceId: string; error: AppErrorShape }>>([]);
  /** P2-9：只重试失败源时的进行中标记（不打断已上屏结果） */
  const searchRetrying = ref(false);
  /** CHG-15：最近一次搜索实际参与的源数 / 被过滤掉的启用源数（空态诊断用） */
  const searchCandidates = ref(0);
  const searchFilteredOut = ref(0);
  /** SO-02：全局截止（28s）后因超时未启动搜索的源 ID */
  const searchSkippedIds = ref<string[]>([]);
  /**
   * B1：这轮截止后的自动补搜是否正在跑。
   *
   * 与 `searchRetrying` 分开：后者是「用户点了重试/补搜」，界面据此禁用按钮；
   * 前者只用来把披露卡从「剩余 N 个未搜索」改成「正在自动补搜剩余 N 个」，
   * 否则自动跑的那一轮在屏幕上等于没发生，用户会以为覆盖数就是这样。
   */
  const searchAutoSkipped = ref(false);
  /**
   * SE-STOP：这一轮的覆盖缺口是用户点「停止搜索」造成的，不是超时没收住。
   *
   * 披露卡与空态描述都按「剩余 N 个因超时未搜索」归因，主动停止时这句是假账——把用户
   * 自己的操作记在系统头上（12-26 真机验收时用户指出）。只影响措辞，不参与任何判定：
   * 新一轮搜索、清空输入、点「继续搜索剩余」都会清掉它，之后的缺口就回归超时口径。
   */
  const searchStopped = ref(false);
  /**
   * OPT-21：本地子串扫描被时间预算截断（库里可能有已缓存的片名没翻到）。
   *
   * 与 `searchSkippedIds` 分开：那是"远程还有源没试"，这是"本地只扫了前面一段记录"，
   * 两者的下一步动作不一样，合成一句会两头都说不清。
   */
  const searchLocalTruncated = ref(false);
  /** C-12：搜不到时的尾词建议芯片（如"今天也是太阳雨"→"今天也是太阳"/"今天"/"太阳雨"） */
  const searchTailSuggestions = ref<string[]>([]);
  /** SO-ALIAS：原词 0 结果时，某扩展词救回结果则记录该词（UI 显示"按「××」找到"） */
  const searchExpandedNote = ref<string | null>(null);
  /* ---------- v2.0/P0-P1：聚合检索重构 ---------- */
  /** 未去重的完整结果（分组视图的数据源） */
  const searchResultsAll = ref<MediaItem[]>([]);
  /**
   * P1-5：分组计算真正消费的快照。
   *
   * 渐进扇出下 `searchResultsAll` 每到一个源就整体换一次数组，直接喂给 `searchGroups`
   * 等于每批都重跑一遍「去重 + 分组 + 三级排序」——96 个源就是几十次全量重算，
   * 是搜索期间主线程长任务的集中来源。这里把追加按窗口合并成一批再发布，
   * 到达顺序只影响上屏节奏、不影响终态；搜索结束前用 `publishSearchResults()` 强制对齐。
   */
  const searchResultsBatch = shallowRef<MediaItem[]>([]);
  /** 组卡视图（默认）/ 按源平铺视图 */
  const searchViewMode = ref<'grouped' | 'flat'>('grouped');
  /** SE-SORT：结果排序方式（会话级，与 `searchViewMode` 同待遇，不进设置也不落库） */
  const searchSortMode = ref<SearchSortMode>('relevance');
  /** 检索范围：全部 / 仅站点 / 仅爬虫 / 仅豆瓣 / 选定源 */
  const searchScope = ref<SearchScope>('all');
  const searchSelectedSourceIds = ref<string[]>([]);
  /** P1-7：仅看可播（过滤掉代表未确认可播的组） */
  const searchPlayableOnly = ref(false);

  const playabilityOf = (mediaId: string): PlayabilityStatus => playabilityService.statusOf(mediaId);

  /** 合并窗口内的待发布时间点；null = 窗口未开 */
  let aggregatePublishTimer: ReturnType<typeof setTimeout> | null = null;

  /** 立刻发布最新结果快照（作废窗口内未触发的批次），保证读取派生值时拿到的就是终态 */
  function publishSearchResults(): void {
    if (aggregatePublishTimer !== null) {
      clearTimeout(aggregatePublishTimer);
      aggregatePublishTimer = null;
    }
    searchResultsBatch.value = searchResultsAll.value;
  }

  watch(
    searchResultsAll,
    (items) => {
      if (items.length === 0 || searchResultsBatch.value === items) return;
      // 当前快照还没有任何结果时，首批直接发布，不等合并窗口
      if (searchResultsBatch.value.length === 0) {
        publishSearchResults();
        return;
      }
      // 窗口已开就不续期：结果源源不断时也保证每窗口至少发布一次，不会被饿死
      if (aggregatePublishTimer !== null) return;
      aggregatePublishTimer = setTimeout(() => {
        aggregatePublishTimer = null;
        searchResultsBatch.value = searchResultsAll.value;
      }, SEARCH_AGGREGATE_MERGE_MS);
    },
    { flush: 'post' },
  );

  /**
   * 聚合分组（v2.0：可播性 → 画质档 → 健康 tier → 延迟排序）；数据源是节流后的快照。
   *
   * B9 两点接在这里，是因为这是「卡片文案」的唯一生成点：
   * - `mediaMergeService.table` 作为归组的第 6 个入参（手动关系优先，读它即建立响应依赖，
   *   合并/拆分后自动重算，不需要额外事件总线）；
   * - 用户自定义元数据在**归组之后**投影。顺序不能反：投影会改 `title`，若在归组前生效，
   *   改个片名就等于换了根标题，反而把同一部作品拆成两组。
   */
  const searchGroups = computed<SearchResultGroup[]>(() => {
    if (searchResultsBatch.value.length === 0) return [];
    // PERF-0：聚合重算耗时（>8ms 才记，防渐进回调刷屏）
    const aggregateT0 = performance.now();
    const groups = groupSearchResults(
      searchResultsBatch.value,
      searchKeyword.value,
      (sourceId) => sourceStore.sources.find((s) => s.id === sourceId)?.health ?? 'unknown',
      (sourceId) => sourceStore.latencyOf(sourceId),
      playabilityOf,
      mediaMergeService.table.value,
      (item) => lineQualityService.rankOfItem(item),
    );
    const aggregateMs = performance.now() - aggregateT0;
    if (aggregateMs > 8) {
      logger.scope('searchPerf').info('aggregate', {
        ms: Math.round(aggregateMs),
        items: searchResultsBatch.value.length,
      });
    }
    return groups.map((group) => {
      const items = mediaOverlayService.withOverlayAll(group.items);
      // 组名跟着「排序最靠前的那个带自定义片名的条目」——代表项未自定义时保持字面口径的组名
      const named = items.find((entry) => entry.overlay?.title);
      if (!named) return group;
      return { ...group, items, title: named.overlay?.title ?? group.title };
    });
  });

  /** 平铺视图：每组的代表条目（可播优先），computed 实时派生 */
  const searchResults = computed<MediaItem[]>(() => {
    const reliabilityOf = (sourceId: string) => lineHealthService.sourceReliability(sourceId);
    const groups = searchPlayableOnly.value
      ? searchGroups.value.filter((g) => {
          const rep = selectRepresentative(g, playabilityOf, reliabilityOf);
          if (!rep) return false;
          // SO-07：未检测/检测中不过滤，只排除确认不可播（empty/error）
          const status = playabilityOf(rep.id);
          return status === 'playable' || status === 'unknown' || status === 'verifying';
        })
      : searchGroups.value;
    return groups
      .map((g) => selectRepresentative(g, playabilityOf, reliabilityOf))
      .filter((item): item is MediaItem => item !== undefined);
  });

  /** 搜索结果稳定后触发可播性预检（防抖：渐进返回不再反复起波） */
  let playabilityDebounce: ReturnType<typeof setTimeout> | null = null;
  watch(searchResultsAll, (items) => {
    if (playabilityDebounce !== null) clearTimeout(playabilityDebounce);
    playabilityDebounce = setTimeout(() => {
      playabilityDebounce = null;
      if (items.length === 0 || !isOnline()) return;
      // SO-07：扩大预检范围，前 30 条（原 12 条太少导致后续条目始终显示"未检测"）
      const candidates = items.slice(0, 30);
      void playabilityService.ensureMany(candidates);
    }, 400);
  }, { flush: 'post' });

  const detail = ref<MediaDetail | null>(null);
  const detailState = ref<LoadState>('idle');

  /**
   * 详情请求代次：并发调用 loadDetail 时，只有最新一次的结果会写入 store。
   * 避免后台链路（如换源兜底）的迟到响应覆盖当前页面的详情。
   */
  let detailSeq = 0;

  const posterItems = computed(() => items.value);
  const isEmpty = computed(() => items.value.length === 0 && state.value === 'success');

  /* ---------- 首页（P0-4 跨源聚合） ---------- */

  /** 首页「最近添加」条数 */
  const HOME_RECENT_LIMIT = 20;

  const homeRecent = ref<MediaItem[]>([]);
  const homeState = ref<LoadState>('idle');
  const homeError = ref<AppErrorShape | null>(null);

  /**
   * 首页加载：直接读跨源缓存（毫秒级上屏，离线也能出内容）；有缓存时后台预热
   * 当前源首页并静默刷新（stale-while-revalidate）。无缓存才回源当前源首屏——
   * 适配层有超时兜底，失败进错误态而非永远骨架屏。
   */
  async function loadHome(): Promise<void> {
    homeError.value = null;
    homeState.value = homeRecent.value.length > 0 ? 'refreshing' : 'loading';
    try {
      homeRecent.value = await libraryService.listRecent(HOME_RECENT_LIMIT);
      if (homeRecent.value.length > 0) {
        homeState.value = 'success';
        void warmCurrentSource();
      } else {
        await openSource(null);
        homeRecent.value = await libraryService.listRecent(HOME_RECENT_LIMIT);
        if (homeRecent.value.length > 0) {
          homeState.value = 'success';
        } else if (error.value) {
          // 无缓存且回源失败：错误态（而非「还没有内容」，避免掩盖源故障）
          homeError.value = error.value;
          homeState.value = 'error';
        } else {
          homeState.value = 'empty';
        }
      }
    } catch (e) {
      homeError.value = toErrorShape(e);
      homeState.value = homeRecent.value.length > 0 ? 'success' : 'error';
    }
  }

  /** 后台预热当前源首页（只写 mediaRepo 缓存，不触碰媒体库页状态），完成后刷新最近列表 */
  async function warmCurrentSource(): Promise<void> {
    try {
      await sourceStore.load();
      const sourceId = sourceStore.currentSource?.id ?? null;
      if (!sourceId || !isOnline()) return;
      await libraryService.browse({
        sourceId,
        categoryId: null,
        filters: { ...EMPTY_LIBRARY_FILTERS },
        page: 1,
        pageSize: PAGE_SIZE,
      });
      homeRecent.value = await libraryService.listRecent(HOME_RECENT_LIMIT);
    } catch {
      /* 预热失败静默：首页继续展示缓存 */
    }
  }

  let requestSeq = 0;
  let sourceController: AbortController | null = null;
  /** 进行中的搜索控制器：新搜索前 abort 旧的，避免旧请求继续占用源（REV-06） */
  let searchController: AbortController | null = null;
  /** SO-ALIAS：空结果查询扩展的后台通道（新搜索/输入清空时中止，防止过期结果上屏） */
  let expansionController: AbortController | null = null;
  /**
   * B1：被截止源自动补搜的后台通道。
   *
   * 单独一个控制器而不是复用 `searchController`：主轮已经结束了才轮到它跑，
   * 但用户在这期间发起新搜索或清空输入时必须能掐掉，否则上一轮的尾巴会往新词的结果里灌条目。
   */
  let autoSkippedController: AbortController | null = null;
  /** OPT-04：只重试失败源的那一趟（HM-03A 起可中止，以前掐不掉） */
  let retryController: AbortController | null = null;
  /** 用户手动点「继续搜索剩余源」的那一趟（同上，自动那一轮走 `autoSkippedController`） */
  let manualSkippedController: AbortController | null = null;
  /**
   * SE-STOP：本轮主搜的候选源清单，以及已经结算（成功/失败，不含被掐掉的在途）的源。
   *
   * 只有主搜那一趟写它——失败重试、补搜、扩展扇出的 `sourceIds` 都是子集，
   * 让它们覆盖会变成「停止后只剩几个源可继续」。
   */
  let searchCandidateIds: string[] = [];
  let searchSettledIds = new Set<string>();
  /** 渐进搜索进度（CHG-12）：已完成的源 / 总源数，结束为 null */
  const searchProgress = ref<{ done: number; total: number } | null>(null);
  const sourceStore = useSourceStore();

  /*
   * HM-03A：搜索的三条代次计数器。
   *
   * 光有 AbortController 不够——`clearSearch()` 把控制器置成 null 之后，在途那一轮
   * 认不出自己已经过期；而 `retryFailedSources()` 压根没有控制器。三种过期各自收口：
   * - `searchRequestId`：一轮「关键词搜索」及其派生的扩展/补搜共享同一号，新搜索/清空输入即作废；
   * - `autoRoundSeq` / `supplementSeq`：标记位（`searchAutoSkipped` / `searchRetrying`）
   *   只能由**最后一轮**落地清除，否则旧轮次收口时会把新轮次的标记假清掉
   *   （口径见 `tests/unit/searchAutoSkippedRound.spec.ts:259`「中止要等在途 promise 收口才落标记」）。
   */
  let searchRequestId = 0;
  let autoRoundSeq = 0;
  let supplementSeq = 0;

  /** 中止搜索族的全部通道（主搜 / 扩展 / 自动补搜 / 失败重试 / 手动补搜） */
  function abortSearchChannels(): void {
    for (const controller of [
      searchController,
      expansionController,
      autoSkippedController,
      retryController,
      manualSkippedController,
    ]) {
      controller?.abort();
    }
    searchController = null;
    expansionController = null;
    autoSkippedController = null;
    retryController = null;
    manualSkippedController = null;
  }

  /**
   * 这一批结果还属于「当前这轮搜索」吗？
   *
   * 三重判据缺一不可：代次（新搜索/清空输入）、关键词（外部直接改 `searchKeyword`，
   * 如深链与测试）、signal（本轮被单独掐掉）。关键词两侧都过 `normalizeSearchKeyword`：
   * 主搜索发给服务层的是去括号后的词，只比 `trim()` 会让「《庆余年》」这种输入永远判成过期。
   */
  function isCurrentSearch(requestId: number, keyword: string, signal?: AbortSignal | null): boolean {
    return (
      requestId === searchRequestId &&
      !signal?.aborted &&
      normalizeSearchKeyword(searchKeyword.value) === keyword
    );
  }

  /** 源侧故障码（17.6.2 条件 2）：只有这些错误才考虑自动换源 */
  const FALLBACK_ERROR_CODES: ReadonlySet<string> = new Set([
    'E_SOURCE_UNAVAILABLE',
    'E_NETWORK',
    'E_TIMEOUT',
    'E_HTTP_5XX',
    // 地址失效的典型表现（AC-109「B（地址失效）」）：404 属源侧故障，必须参与自动跳过。
    // 契约 17.6.2 的枚举漏列，按 AC 原文补入（CHG-05 勘误，不改错误码语义）。
    'E_HTTP_404',
    'E_PARSE',
    'E_UNSUPPORTED_FORMAT',
  ]);

  /**
   * 会话内已尝试过的 `(fromId → toId)` 组合（内存态，不落库、不进备份）。
   * 同一组合最多自动切换一次，避免源连环失效导致页面反复跳变。
   */
  const fallbackPairs = new Set<string>();

  function pairKey(fromId: string, toId: string): string {
    return `${fromId}→${toId}`;
  }

  /** 用户手动切源时清空该源相关的组合记录（17.6.4 防抖重置） */
  function clearFallbackPairsOf(sourceId: string): void {
    const prefix = `${sourceId}→`;
    for (const key of [...fallbackPairs]) {
      if (key.startsWith(prefix)) fallbackPairs.delete(key);
    }
  }

  function activeSourceId(): string | null {
    return sourceStore.currentSource?.id ?? null;
  }

  async function openSource(
    sourceId: string | null,
    hydrate?: { categoryId?: string | null; filters?: Partial<LibraryFilters> },
    opts?: { allowFallback?: boolean },
  ): Promise<void> {
    if (localMode.value) {
      localController?.abort();
      localController = null;
      localMode.value = false;
    }
    fallbackPolicy.value = opts?.allowFallback === false ? 'manual' : 'auto';
    if (sourceId !== null) clearFallbackPairsOf(sourceId);
    await sourceStore.load();
    await sourceStore.select(sourceId);
    // B11：带条件从地址进来时，条件要在首次拉取**之前**铺好，否则先空手拉一次无筛选的第 1 页
    currentCategoryId.value = hydrate?.categoryId ?? null;
    filters.value = { ...EMPTY_LIBRARY_FILTERS, ...(hydrate?.filters ?? {}) };
    items.value = [];
    page.value = 0;
    hasMore.value = false;
    categories.value = [];
    categoryState.value = 'idle';
    categoryError.value = null;
    categoriesFromCache.value = false;
    itemsFromCache.value = false;
    itemsCacheError.value = null;
    areaOptions.value = [];
    await loadCategories(false);
    // 地址里的分类在源上已经不存在时（`loadCategories` 会剔掉它），绑在那个分类上的
    // 服务端维度筛选也不能留——维度 key 是分类私有的，留着等于拿 A 分类的值去筛 B
    if (hydrate?.categoryId && currentCategoryId.value === null && filters.value.ext) {
      filters.value = { ...filters.value, ext: null };
    }
    void loadAreaOptions();
    await loadFirstPage(false);
  }

  /** 从同源缓存收集地区选项；失败静默（筛选面板回退到当前页数据推导） */
  async function loadAreaOptions(): Promise<void> {
    const sourceId = activeSourceId();
    if (!sourceId) return;
    try {
      areaOptions.value = await libraryService.listAreas(sourceId);
    } catch {
      areaOptions.value = [];
    }
  }

  async function loadCategoriesMeta(sourceId: string, refresh: boolean): Promise<CategoryListResult> {
    const withMeta = (libraryService as Partial<typeof libraryService>).listCategoriesWithMeta;
    if (typeof withMeta === 'function') return withMeta.call(libraryService, sourceId, { refresh });

    try {
      const categories = await libraryService.listCategories(sourceId, { refresh });
      return { categories, fromCache: false, error: null };
    } catch (e) {
      return { categories: [], fromCache: false, error: toErrorShape(e) };
    }
  }

  async function loadCategories(refresh = false): Promise<void> {
    const sourceId = activeSourceId();
    if (!sourceId) {
      categories.value = [];
      categoryState.value = 'idle';
      categoryError.value = null;
      categoriesFromCache.value = false;
      return;
    }
    categoryState.value = 'loading';
    const result = await loadCategoriesMeta(sourceId, refresh);
    categories.value = result.categories;
    categoryError.value = result.error;
    categoriesFromCache.value = result.fromCache;

    if (currentCategoryId.value && !categories.value.some((c) => c.id === currentCategoryId.value)) {
      currentCategoryId.value = null;
    }
    if (result.error && categories.value.length === 0) {
      categoryState.value = 'error';
    } else if (categories.value.length === 0) {
      categoryState.value = 'empty';
    } else {
      categoryState.value = 'success';
    }
  }

  async function setCategory(id: string | null): Promise<void> {
    currentCategoryId.value = id;
    // 服务端筛选维度按分类不同而不同，选中值不能跨分类保留
    if (filters.value.ext) filters.value = { ...filters.value, ext: null };
    await loadFirstPage(false);
  }

  async function setFilters(f: Partial<LibraryFilters>): Promise<void> {
    filters.value = { ...filters.value, ...f };
    await loadFirstPage(false);
  }

  async function resetFilters(): Promise<void> {
    filters.value = { ...EMPTY_LIBRARY_FILTERS };
    await loadFirstPage(false);
  }

  /**
   * 按地址一次性铺好「分类 + 筛选」（B11）
   *
   * 与 `setCategory` 再 `setFilters` 的差别只有一处：这里只拉一次第 1 页（两步各拉一次会把
   * 同一页请求打两遍）。分类要对着**已加载**的 `categories` 校验——地址里的分类可能已在源上
   * 不存在（源改过配置 / 链接是手写的），留着它等于拿不存在的分类去拉页，界面看着像源坏了。
   * 分类认不出来时，绑在原分类上的服务端维度值也一起丢：维度 key 是分类私有的。
   */
  async function applyLibraryState(patch: {
    categoryId?: string | null;
    filters?: Partial<LibraryFilters>;
  }): Promise<void> {
    abortLocalRequest();
    localMode.value = false;
    const wantCategory = patch.categoryId ?? null;
    const known = wantCategory === null || categories.value.some((c) => c.id === wantCategory);
    currentCategoryId.value = known ? wantCategory : null;
    const next: LibraryFilters = { ...EMPTY_LIBRARY_FILTERS, ...(patch.filters ?? {}) };
    if (!known) next.ext = null;
    filters.value = next;
    await loadFirstPage(false);
  }

  function clearLocalResults(): void {
    localItems.value = [];
    localHasMore.value = false;
    localNextCursor.value = null;
    localScanTruncated.value = false;
    localMetadataPartial.value = false;
    localIndexMissing.value = false;
    localIndexPartial.value = false;
    localDegradeLevel.value = 0;
    localTooMany.value = false;
    localWatchPartial.value = false;
    localError.value = null;
    // `idle` 而不是 `empty`：投影没就绪时这一屏是「还没查」，不是「查了没有符合条件的作品」。
    // 「未接入 / 待建立 / 重建失败」由 `localIndexState` 说，不让列表状态兼职讲这件事。
    localState.value = 'idle';
  }

  /** 当前在飞的库页请求（`cancelPendingBrowse` 据此判断要不要作废、作废后怎么收尾） */
  let pendingBrowse: { kind: 'first' | 'next'; controller: AbortController } | null = null;
  /** 首屏请求离场被取消 → 回到库页时补发一次 */
  let browseNeedsFirstPage = false;

  function abortSourceRequest(): void {
    sourceController?.abort();
    sourceController = null;
  }

  function abortLocalRequest(): void {
    localController?.abort();
    localController = null;
  }

  /**
   * HM-03A：在库页被 KeepAlive 失活（进详情/播放页）时作废当次分页。
   *
   * `LibraryView` 在 `App.vue` 的 KeepAlive 名单里，离开路由**不会**卸载它，
   * 页面挂掉的只是 UI；不主动掐掉的话，一次没人看的请求继续占着爬虫池和源锁。
   *
   * 取消是「主动作废」而不是失败，所以这里不写 `error`、不写错误态：
   * - 下一页被取消：已上屏的条目和 `hasMore` 原样留着，回来靠哨兵自己续页；
   * - 首屏被取消：记一笔 `browseNeedsFirstPage`，回来时重发第 1 页；
   *   没有旧数据时保持 `loading`（用户离开时看到的就是骨架屏，不该在半路改成空态）。
   */
  function cancelPendingBrowse(): void {
    if (localMode.value) {
      // 离场掐掉在飞的本地查询，游标和已上屏条目原样留着（回来由无限滚动哨兵续页）。
      // 状态必须落地：停在 `loading` 就是一屏没人看的骨架屏一直转——本地查询是毫秒级读表，
      // 但用户在扫描跑动、投影刚被重建的瞬间离开，就正好卡在那一帧上。
      abortLocalRequest();
      localState.value = localItems.value.length > 0 ? 'success' : 'idle';
      return;
    }
    const pending = pendingBrowse;
    if (!pending) return;
    pendingBrowse = null;
    requestSeq += 1;
    pending.controller.abort();
    if (sourceController === pending.controller) sourceController = null;
    if (pending.kind === 'first') browseNeedsFirstPage = true;
    if (items.value.length === 0 && pending.kind === 'next') state.value = 'idle';
    else if (items.value.length > 0) state.value = 'success';
  }

  /** 回到库页：把离场时取消掉的首屏补回来（下一页交给无限滚动哨兵，不抢跑） */
  async function resumePendingBrowse(): Promise<void> {
    if (localMode.value) {
      if (localState.value === 'idle' && localItems.value.length === 0) await loadLocalFirstPage(false);
      return;
    }
    if (!browseNeedsFirstPage) return;
    browseNeedsFirstPage = false;
    await loadFirstPage(false);
  }

  /**
   * 本地片库首页（HM-02B）。
   *
   * 与源浏览同一套请求纪律：代次 + `AbortController` 双保险，每个 await 之后先认自己是不是
   * 当前那一次；投影没就绪时**不发查询**，只把结果清空回 `idle`，免得把「没建索引」渲染成空列表。
   */
  async function loadLocalFirstPage(refresh = false): Promise<void> {
    abortLocalRequest();
    const seq = ++localRequestSeq;
    if (!localAvailable.value) {
      clearLocalResults();
      return;
    }
    const controller = new AbortController();
    localController = controller;
    localState.value = refresh ? 'refreshing' : 'loading';
    localError.value = null;
    try {
      const result = await libraryService.queryLocalLibrary({
        ...localQuery.value,
        cursor: null,
        signal: controller.signal,
      });
      if (seq !== localRequestSeq || controller.signal.aborted) return;
      localItems.value = result.items;
      localHasMore.value = result.hasMore;
      localNextCursor.value = result.nextCursor;
      localScanTruncated.value = result.scanTruncated;
      localMetadataPartial.value = result.metadataPartial;
      localIndexMissing.value = result.indexMissing;
      localIndexPartial.value = result.indexPartial;
      localDegradeLevel.value = result.degradeLevel;
      localTooMany.value = result.tooMany;
      localWatchPartial.value = result.watchPartial;
      localState.value = result.items.length === 0 ? 'empty' : 'success';
    } catch (e) {
      if (seq !== localRequestSeq || controller.signal.aborted) return;
      localError.value = toErrorShape(e);
      localState.value = 'error';
    } finally {
      if (localController === controller) localController = null;
    }
  }

  /**
   * 本地片库续页（HM-02B）：用不透明游标而不是页号。
   *
   * 游标只对**当前排序方式**有效，所以换排序/换筛选必须走 `setLocalQuery` 回首页——那条路径
   * 本来就会把 `localNextCursor` 清掉。去重后新增 0 条时强制停住（同源侧 CHG-14）：
   * 投影在翻页中途被整根重建过，同一批作品会重新出现在游标之后，不停就是无限滚动。
   */
  async function loadLocalNextPage(): Promise<void> {
    const cursor = localNextCursor.value;
    if (!localAvailable.value || !localHasMore.value || !cursor) return;
    if (localState.value === 'loading' || localState.value === 'refreshing') return;
    abortLocalRequest();
    const seq = ++localRequestSeq;
    const controller = new AbortController();
    localController = controller;
    localState.value = 'refreshing';
    localError.value = null;
    try {
      const result = await libraryService.queryLocalLibrary({
        ...localQuery.value,
        cursor,
        signal: controller.signal,
      });
      if (seq !== localRequestSeq || controller.signal.aborted) return;
      const seen = new Set(localItems.value.map((item) => item.workId));
      const fresh = result.items.filter((item) => !seen.has(item.workId));
      localItems.value = [...localItems.value, ...fresh];
      localHasMore.value = result.hasMore && fresh.length > 0;
      localNextCursor.value = result.nextCursor;
      localScanTruncated.value = localScanTruncated.value || result.scanTruncated;
      localMetadataPartial.value = localMetadataPartial.value || result.metadataPartial;
      localIndexMissing.value = localIndexMissing.value || result.indexMissing;
      localIndexPartial.value = localIndexPartial.value || result.indexPartial;
      localDegradeLevel.value = Math.max(localDegradeLevel.value, result.degradeLevel);
      localTooMany.value = localTooMany.value || result.tooMany;
      localWatchPartial.value = localWatchPartial.value || result.watchPartial;
      localState.value = localItems.value.length === 0 ? 'empty' : 'success';
    } catch (e) {
      if (seq !== localRequestSeq || controller.signal.aborted) return;
      localError.value = toErrorShape(e);
      // 已有条数不因为续页失败就退回错误态，只在下面提示；一条没有才算整屏失败
      localState.value = localItems.value.length > 0 ? 'success' : 'error';
    } finally {
      if (localController === controller) localController = null;
    }
  }

  /**
   * 用户主动点「建立索引 / 重试」：只排队重建，不在这里等它跑完。
   *
   * 整根读可能几十秒，把按钮挂在一个 promise 上等于把一个不确定的时长交给一次点击。
   * 排队后状态立刻变 `pending`，重建成功后由下面的 `watch(localIndexState)` 自动补一次查询，
   * 用户不必回来再点一遍。
   */
  async function rebuildLocalIndex(): Promise<void> {
    const rootId = localQuery.value.rootId;
    if (rootId) {
      localWorkProjectionService.requestRebuild(rootId);
      return;
    }
    await localWorkProjectionService.ensureForKnownRoots();
  }

  /** 取消排队与在跑的投影重建（与扫描侧「离场就收手」同一口径） */
  function cancelLocalRebuild(): void {
    localWorkProjectionService.cancel();
  }

  // 投影从「不可用」变成「可用」的这一刻把当前查询跑一遍：点了「建立索引」→ 跑完直接看到列表
  const stopLocalIndexWatch = watch(localIndexState, (next, prev) => {
    if (next === 'ready' && prev !== 'ready' && localMode.value) void loadLocalFirstPage(true);
  });

  async function setLocalQuery(patch: LibraryQueryInput): Promise<void> {
    localQuery.value = normalizeLibraryQuery({ ...localQuery.value, ...patch });
    await loadLocalFirstPage(false);
  }

  async function resetLocalQuery(): Promise<void> {
    localQuery.value = createDefaultLibraryQuery();
    await loadLocalFirstPage(false);
  }

  async function applyLocalLibraryState(input: LibraryQueryInput = {}): Promise<void> {
    abortSourceRequest();
    abortLocalRequest();
    localMode.value = true;
    localQuery.value = normalizeLibraryQuery(input);
    await loadLocalFirstPage(false);
  }

  async function setMode(local: boolean): Promise<void> {
    if (local === localMode.value) return;
    abortSourceRequest();
    abortLocalRequest();
    localMode.value = local;
    if (local) {
      await loadLocalFirstPage(false);
      return;
    }
    if (items.value.length === 0) await loadFirstPage(false);
  }

  /**
   * 失效自动跳过（CHG-05 / 17.6.2）
   *
   * 全部条件满足才返回替代源 id：在线、源侧故障码、会话内该组合未尝试过、存在候选。
   * 副作用：落库失败态 → 选中替代源 → 发 Toast（**必须**，不得静默切换）。
   * 返回 null 时调用方**原样抛出原始错误**（不改 code、不包装）。
   * `allowSwitch` 为 false 时只记录真实故障，保留用户明确选择的源。
   *
   * HM-03A 带上 `signal`：被取消的请求根本走不到这里（调用方先判），但一旦进入，
   * `markSourceFailedByError` 记的是**源侧真实故障**，照旧落库；切源、`fallbackPairs` 登记和
   * Toast 属于「当前这次浏览」的动作，所以之后每个 await 之后都再判一次取消——
   * 否则人都在详情页了，屏幕底下悄悄换了一个源。
   */
  async function tryFallbackSource(
    failedSourceId: string,
    cause: unknown,
    signal?: AbortSignal,
    allowSwitch = true,
  ): Promise<string | null> {
    if (!isOnline()) return null;
    const code = cause instanceof AppError ? cause.code : null;
    if (code === null || !FALLBACK_ERROR_CODES.has(code)) return null;

    // ① 先落库失败态（E_PARSE / E_UNSUPPORTED_FORMAT → bad_config，网络类 → unreachable）
    await markSourceFailedByError(failedSourceId, cause);
    if (signal?.aborted || !allowSwitch) return null;

    // ② 只读查询候选；无候选不切换
    const fallback = await libraryService.pickFallbackSource(failedSourceId);
    if (signal?.aborted) return null;
    if (!fallback) return null;

    // ③ 同一 (from → to) 组合在本次会话内最多切一次
    const key = pairKey(failedSourceId, fallback.id);
    if (fallbackPairs.has(key)) return null;
    fallbackPairs.add(key);

    const failed = sourceStore.sources.find((source) => source.id === failedSourceId);
    await sourceStore.select(fallback.id);

    // ④ 必须告知（bootstrap.bindAppToasts 已把 toast 事件桥接到 uiStore）
    appEvents.emit('toast', {
      text: `「${failed?.name ?? '当前源'}」暂不可用，已自动切换到「${fallback.name}」`,
      type: 'info',
    });

    return fallback.id;
  }

  async function loadFirstPage(refresh = false): Promise<void> {
    if (localMode.value) return;
    const sourceId = activeSourceId();
    abortSourceRequest();
    // 任何一次真正的首屏拉取都作废「离场待补发」标记（含筛选/分类/切源触发的重拉）
    browseNeedsFirstPage = false;
    if (!sourceId) {
      items.value = [];
      page.value = 0;
      hasMore.value = false;
      pendingBrowse = null;
      itemsFromCache.value = false;
      itemsCacheError.value = null;
      state.value = 'empty';
      return;
    }
    const seq = ++requestSeq;
    const controller = new AbortController();
    sourceController = controller;
    pendingBrowse = { kind: 'first', controller };
    state.value = refresh ? 'refreshing' : 'loading';
    error.value = null;
    itemsFromCache.value = false;
    itemsCacheError.value = null;
    try {
      let result: PageResult<MediaItem>;
      try {
        result = await libraryService.browse({
          sourceId,
          categoryId: currentCategoryId.value,
          filters: filters.value,
          page: 1,
          pageSize: PAGE_SIZE,
          refresh,
          signal: controller.signal,
        });
      } catch (e) {
        if (seq !== requestSeq || controller.signal.aborted) return;
        const fallbackId = await tryFallbackSource(
          sourceId,
          e,
          controller.signal,
          fallbackPolicy.value === 'auto',
        );
        // 取消/过期发生在换源途中：不再切源，也不让旧请求写状态
        if (seq !== requestSeq || controller.signal.aborted) return;
        // 无候选 / 防抖命中 / 非源侧故障 / 用户明确选源 → 原样抛出，保持既有错误语义
        if (fallbackId === null) throw e;
        // 切换后重跑分类 + 第 1 页，**只重试一次**（第二次失败不再切换）
        await loadCategories(false);
        if (seq !== requestSeq || controller.signal.aborted) return;
        result = await libraryService.browse({
          sourceId: fallbackId,
          categoryId: currentCategoryId.value,
          filters: filters.value,
          page: 1,
          pageSize: PAGE_SIZE,
          refresh,
          signal: controller.signal,
        });
      }
      if (seq !== requestSeq || controller.signal.aborted) return;
      items.value = result.items;
      page.value = 1;
      hasMore.value = result.hasMore;
      itemsFromCache.value = result.fromCache === true;
      itemsCacheError.value = result.cacheError ?? null;
      state.value = result.items.length === 0 ? 'empty' : 'success';
    } catch (e) {
      if (seq !== requestSeq || controller.signal.aborted) return;
      error.value = toErrorShape(e);
      itemsFromCache.value = false;
      itemsCacheError.value = null;
      state.value = error.value.code === 'E_NETWORK' ? 'offline' : 'error';
    } finally {
      if (sourceController === controller) sourceController = null;
      if (pendingBrowse?.controller === controller) pendingBrowse = null;
    }
  }

  async function loadNextPage(): Promise<void> {
    if (localMode.value) return;
    const sourceId = activeSourceId();
    if (!sourceId || !hasMore.value || state.value === 'loading' || state.value === 'refreshing') return;
    abortSourceRequest();
    const seq = ++requestSeq;
    const controller = new AbortController();
    sourceController = controller;
    pendingBrowse = { kind: 'next', controller };
    const nextPage = page.value + 1;
    state.value = 'refreshing';
    error.value = null;
    try {
      const result = await libraryService.browse({
        sourceId,
        categoryId: currentCategoryId.value,
        filters: filters.value,
        page: nextPage,
        pageSize: PAGE_SIZE,
        signal: controller.signal,
      });
      if (seq !== requestSeq || controller.signal.aborted) return;
      const seen = new Set(items.value.map((item) => item.id));
      const fresh = result.items.filter((item) => !seen.has(item.id));
      items.value = [...items.value, ...fresh];
      page.value = nextPage;
      // CHG-14：去重后新增 0 条（服务端忽略 pg 重复返回/已到底）→ 强制停止，
      // 防止无限滚动对同一页反复请求
      hasMore.value = result.hasMore && fresh.length > 0;
      if (typeof result.fromCache === 'boolean') itemsFromCache.value = result.fromCache;
      if (result.cacheError !== undefined) itemsCacheError.value = result.cacheError;
      state.value = items.value.length === 0 ? 'empty' : 'success';
    } catch (e) {
      if (seq !== requestSeq || controller.signal.aborted) return;
      error.value = toErrorShape(e);
      itemsCacheError.value = null;
      state.value = items.value.length > 0 ? 'success' : 'error';
    } finally {
      if (sourceController === controller) sourceController = null;
      if (pendingBrowse?.controller === controller) pendingBrowse = null;
    }
  }

  async function retry(): Promise<void> {
    await loadFirstPage(false);
  }

  function appendSearchResults(items: MediaItem[], filterSource = false): void {
    if (items.length === 0) return;
    const seen = new Set(searchResultsAll.value.map((item) => item.id));
    const fresh = items.filter((item) => {
      if (seen.has(item.id)) return false;
      if (filterSource) {
        const source = sourceStore.sources.find((s) => s.id === item.sourceId);
        if (!source || !source.enabled) return false;
      }
      seen.add(item.id);
      return true;
    });
    if (fresh.length > 0) {
      searchResultsAll.value = [...searchResultsAll.value, ...fresh];
    }
  }

  async function search(
    keyword: string,
    opts?: { forceAll?: boolean; sourceIds?: string[] },
  ): Promise<void> {
    const trimmed = normalizeSearchKeyword(keyword);
    searchKeyword.value = keyword;
    // 代次先于中止：被掐掉的旧轮次收口时已经认不出自己过期，就不会把标记假清掉
    const requestId = ++searchRequestId;
    abortSearchChannels();
    searchExpandedNote.value = null;
    if (trimmed.length === 0) {
      searchProgress.value = null;
      searchResultsAll.value = [];
      publishSearchResults();
      searchFailed.value = [];
      searchState.value = 'idle';
      searchTailSuggestions.value = [];
      return;
    }
    searchState.value = 'loading';
    const controller = new AbortController();
    searchController = controller;
    searchResultsAll.value = [];
    publishSearchResults();
    searchFailed.value = [];
    searchSkippedIds.value = [];
    searchStopped.value = false;
    searchLocalTruncated.value = false;
    searchTailSuggestions.value = [];
    searchCandidateIds = [];
    searchSettledIds = new Set();
    try {
      const result = await libraryService.search({
        keyword: trimmed,
        signal: controller.signal,
        forceAll: opts?.forceAll === true,
        sourceIds: opts?.sourceIds ?? scopeSourceIds(),
        // SE-STOP：候选清单先记下来，中途停止时「还剩哪些没搜」要靠它算（skipped 只在正常返回时才有）
        onCandidates: ({ sourceIds }) => {
          if (!isCurrentSearch(requestId, trimmed, controller.signal)) return;
          searchCandidateIds = sourceIds;
          searchCandidates.value = sourceIds.length;
        },
        onPartial: ({ sourceId, items, error: sourceError, done, total }) => {
          if (!isCurrentSearch(requestId, trimmed, controller.signal)) return;
          searchSettledIds.add(sourceId);
          searchProgress.value = { done, total };
          if (sourceError) {
            searchFailed.value = [...searchFailed.value, { sourceId, error: sourceError }];
            recordTimeoutStreak(sourceId, sourceError.code);
            return;
          }
          appendSearchResults(items);
        },
        onLocalResults: ({ items, truncated }) => {
          if (!isCurrentSearch(requestId, trimmed, controller.signal)) return;
          if (truncated) searchLocalTruncated.value = true;
          appendSearchResults(items, true);
        },
      });
      if (!isCurrentSearch(requestId, trimmed, controller.signal)) return;
      for (const failure of result.failed) recordTimeoutStreak(failure.sourceId, failure.error.code);
      searchFailed.value = result.failed;
      searchCandidates.value = result.candidates;
      searchFilteredOut.value = result.filteredOut;
      searchSkippedIds.value = result.skippedSourceIds;
      searchLocalTruncated.value = result.localTruncated;

      // 阶段 5：最终结果再对齐一次——早到的本地命中已在回调中上屏，这里兜底去重并过滤不可用来源
      appendSearchResults(result.items, true);

      // P1-5：扇出已结束，先把最后一批结果发布再判终态，不能让空态/成功态基于旧快照
      publishSearchResults();
      searchState.value = searchResults.value.length === 0 ? 'empty' : 'success';

      // C-12：搜不到时给尾词建议芯片（去掉尾字优先，最多 3 条，算不出则不显示）
      searchTailSuggestions.value = searchState.value === 'empty' ? buildTailSuggestions(trimmed) : [];

      /**
       * SO-ALIAS：原词 0 结果时的查询扩展补偿（后台跑，最多 2 个扩展词）。
       *
       * 抽成函数而不是就地跑：B1 的自动补搜要先占住这一轮的空态判定，扩展扇出排在它后面，
       * 否则两路并发会把 8 线程的爬虫池同时打满，补搜自己就会被挤进下一次超时。
       */
      const kickEmptyExpansion = (): void => {
        if (searchState.value !== 'empty' || !isCurrentSearch(requestId, trimmed, controller.signal)) return;
        const expansion = new AbortController();
        expansionController = expansion;
        void expandEmptySearch(trimmed, expansion.signal, requestId);
      };

      // B1：全局截止（默认 28s）之后还有源根本没启动 → 自动追加一轮补搜。
      // 只在正常返回的这一支挂：全源失败是抛错回来的（错误态要留着给诊断卡），
      // 且这一支的 skipped 来自 meta，用户手动入口照旧。
      if (searchSkippedIds.value.length > 0) {
        void runAutoSkippedRound(controller.signal, requestId).finally(kickEmptyExpansion);
      } else {
        kickEmptyExpansion();
      }
    } catch (e) {
      // 已被新搜索/清空输入作废：一个字都不写，也不替新一轮清进度
      if (!isCurrentSearch(requestId, trimmed, controller.signal)) return;
      if (isCanceled(e)) {
        publishSearchResults();
        return;
      }
      searchResultsAll.value = [];
      publishSearchResults();
      searchFailed.value = [];
      searchState.value = 'error';
      error.value = toErrorShape(e);
      // OPT-13：全源失败时服务层是「抛错」而不是返回结果，未启动的源/candidates 会随
      // 结果一起丢——错误态下「继续搜索剩余」就永远没数据。从异常的 meta 里捞回来。
      const meta = toAppError(e).meta;
      const skipped = meta?.skippedSourceIds;
      if (Array.isArray(skipped)) {
        searchSkippedIds.value = skipped.filter((id): id is string => typeof id === 'string');
      }
      if (typeof meta?.candidates === 'number') searchCandidates.value = meta.candidates;
      if (typeof meta?.filteredOut === 'number') searchFilteredOut.value = meta.filteredOut;
      // OPT-21：本地扫描截断同样随抛错丢失，错误态下「库里其实有」的披露要靠 meta 接回来
      if (meta?.localTruncated === true) searchLocalTruncated.value = true;
    } finally {
      if (searchController === controller) searchController = null;
      if (requestId === searchRequestId) searchProgress.value = null;
    }
  }

  /**
   * SE-STOP：用户点「停止」——把已经搜到的东西当终态收下，并给「继续搜索剩余源」留好数据。
   *
   * 三处不能省：
   * - 终态必须自己落。取消分支指望不上：`isCurrentSearch` 把 aborted 判成过期，在途各轮
   *   收口时一律早退，谁都不会替这一轮把 `searchState` 从 loading 里摘出来。
   * - `searchRequestId` 不递增。递增等于连「继续搜索剩余」那一路的代次一起作废，按钮就永远点不动。
   * - 剩余口径按「候选 − 已结算」算。被掐掉的在途源结果已经丢了，算进「搜过了」是假账。
   */
  function stopSearch(): void {
    const inflight =
      searchState.value === 'loading' || searchRetrying.value || searchAutoSkipped.value;
    if (!inflight) return;
    abortSearchChannels();
    searchProgress.value = null;
    searchStopped.value = true;
    if (searchCandidateIds.length > 0) {
      searchCandidates.value = searchCandidateIds.length;
      searchSkippedIds.value = searchCandidateIds.filter((id) => !searchSettledIds.has(id));
    }
    publishSearchResults();
    searchState.value = searchResults.value.length === 0 ? 'empty' : 'success';
    logger.info('用户停止搜索，保留已出结果', {
      keyword: searchKeyword.value,
      items: searchResultsAll.value.length,
      remaining: searchSkippedIds.value.length,
    });
  }

  /**
   * SO-ALIAS：空结果查询扩展的补偿扇出。
   *
   * 原词 0 结果才跑，与主搜索共用中止信号（新搜索一开始就整体停）；
   * 每个扩展词自带 15s 预算（比常规 28s 截止更紧——救回来是赚，救不回不该拖住空态）。
   * 命中即并入现有结果、撤掉尾词建议并标注「按「××」找到」；失败与无结果都静默：
   * 空态诊断口径仍以原词为准，扩展不记超时连击、不污染退避。
   */
  async function expandEmptySearch(keyword: string, outer: AbortSignal, requestId: number): Promise<void> {
    // 扩展扇出的结果属于「原词那一轮」，过期判据用原词而不是扩展词
    const ownerKeyword = keyword;
    let aliases: string[] = [];
    try {
      aliases = await lookupAliases(keyword);
    } catch {
      aliases = [];
    }
    for (const variant of expansionCandidates(keyword, aliases, 2)) {
      if (!isCurrentSearch(requestId, ownerKeyword, outer)) return;
      const controller = new AbortController();
      const abort = () => controller.abort();
      outer.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, SEARCH_EXPANSION_DEADLINE_MS);
      try {
        const result = await libraryService.search({
          keyword: variant,
          signal: controller.signal,
          sourceIds: scopeSourceIds(),
        });
        if (!isCurrentSearch(requestId, ownerKeyword, outer)) return;
        const seenIds = new Set(searchResultsAll.value.map((item) => item.id));
        const fresh = result.items.filter((item) => {
          if (seenIds.has(item.id)) return false;
          const source = sourceStore.sources.find((s) => s.id === item.sourceId);
          if (!source || !source.enabled) return false;
          seenIds.add(item.id);
          return true;
        });
        if (fresh.length === 0) continue;
        searchResultsAll.value = [...searchResultsAll.value, ...fresh];
        publishSearchResults();
        searchTailSuggestions.value = [];
        searchExpandedNote.value = variant;
        searchState.value = 'success';
        return;
      } catch {
        return;
      } finally {
        clearTimeout(timer);
        outer.removeEventListener('abort', abort);
      }
    }
  }

  /* ---------- v1.7/CHG-20：范围筛选与会话级退避 ---------- */

  /**
   * P2-9 / OPT-04：只重试失败的源。
   *
   * 真机实测一轮全量聚合搜索有 40+ 源失败，用户看到「N 个源失败」后没有下一步动作；
   * 全量重搜又要等 20~30s。这里只对失败源再扇出一次，并把结果并入当前列表
   * （已上屏内容不闪空、不重排）。
   *
   * - `sourceIds` 取失败源的去重集合 → 不重查成功的源；
   * - `forceAll` 跳过体检结论过滤（失败源多半带 unreachable 结论，否则永远翻不了案）；
   * - 重试成功的源同时清掉会话退避/超时连击计数，下一轮全量搜索不再被跳过；
   * - 全量搜索进行中不并发重试（会与同一批源抢网络，且结果重复上屏）。
   */
  async function retryFailedSources(): Promise<void> {
    const kw = normalizeSearchKeyword(searchKeyword.value);
    const ids = failedSourceIds(searchFailed.value);
    if (kw.length === 0 || ids.length === 0 || searchRetrying.value) return;
    if (searchState.value === 'loading') return;
    const requestId = searchRequestId;
    retryController?.abort();
    const controller = new AbortController();
    retryController = controller;
    const supplement = ++supplementSeq;
    searchRetrying.value = true;
    try {
      const result = await libraryService.search({
        keyword: kw,
        forceAll: true,
        sourceIds: ids,
        pageSize: SEARCH_LOCAL_LIMIT,
        signal: controller.signal,
      });
      // HM-03A：以前这一支毫无校验——用户换了词，旧重试的结果照样并进当前列表
      if (!isCurrentSearch(requestId, kw, controller.signal)) return;
      const seenIds = new Set(searchResultsAll.value.map((item) => item.id));
      const freshAll = result.items.filter((item) => {
        if (seenIds.has(item.id)) return false;
        seenIds.add(item.id);
        return true;
      });
      if (freshAll.length > 0) searchResultsAll.value = [...searchResultsAll.value, ...freshAll];
      for (const failure of result.failed) recordTimeoutStreak(failure.sourceId, failure.error.code);
      searchFailed.value = result.failed;
      const stillFailed = new Set(result.failed.map((failure) => failure.sourceId));
      for (const id of ids) {
        if (stillFailed.has(id)) continue;
        searchTimeoutStreak.delete(id);
        searchBackoffSources.value.delete(id);
      }
      publishSearchResults();
      searchState.value = searchResults.value.length === 0 ? 'empty' : 'success';
      // OPT-21：增量入口也会重跑本地扫描并把命中并上屏，截断只能在事后补披露，不能改回 false
      if (result.localTruncated) searchLocalTruncated.value = true;
    } catch (e) {
      if (!isCurrentSearch(requestId, kw, controller.signal)) return;
      // 增量入口整体失败也要把已上屏的结果对齐到快照：否则节流窗口会让列表"少一截"
      publishSearchResults();
      if (isCanceled(e)) return;
      error.value = toErrorShape(e);
      appEvents.emit('toast', { text: '重试失败源未成功，可稍后再试或到源管理检查', type: 'info' });
    } finally {
      if (retryController === controller) retryController = null;
      if (supplement === supplementSeq) searchRetrying.value = false;
    }
  }

  /**
   * SO-02：继续搜索因全局截止（28s）而未启动的源。
   *
   * 与 retryFailedSources 类似：增量搜索 skipped 源，结果并入当前列表（不闪空）。
   * 搜索中的源不再重复搜索（skipped 源就是没启动的那些）。
   *
   * B1 起这条路径有两个入口：用户点「继续搜索剩余源」（默认参数），以及一轮搜索收口后
   * 系统自动追加的那一轮（`auto: true` + `signal`）。自动那一轮静默失败——它没经过用户手，
   * 弹一条「继续搜索未成功」只会让人以为是自己点错了；覆盖缺口本来就在披露卡上。
   */
  async function continueSearchSkipped(opts?: {
    auto?: boolean;
    signal?: AbortSignal;
    requestId?: number;
  }): Promise<void> {
    const auto = opts?.auto === true;
    const kw = normalizeSearchKeyword(searchKeyword.value);
    const ids = searchSkippedIds.value;
    const requestId = opts?.requestId ?? searchRequestId;
    if (kw.length === 0 || ids.length === 0 || searchRetrying.value) return;
    if (searchState.value === 'loading') return;
    if (requestId !== searchRequestId) return;
    // 自动那一轮的控制器由 `runAutoSkippedRound` 持有；手动入口以前没有，现在补上
    const ownController = opts?.signal ? null : new AbortController();
    if (ownController) manualSkippedController = ownController;
    const signal = opts?.signal ?? ownController?.signal;
    const supplement = ++supplementSeq;
    searchRetrying.value = true;
    // 补搜一启动，剩下的缺口就回归「超时」口径：再写「已停止」是拿旧归因说新账
    searchStopped.value = false;
    try {
      const result = await libraryService.search({
        keyword: kw,
        forceAll: true,
        sourceIds: ids,
        pageSize: SEARCH_LOCAL_LIMIT,
        signal,
      });
      // 补搜期间用户换了词或新起一轮搜索：这一批结果属于旧关键词，不能进当前列表
      if (!isCurrentSearch(requestId, kw, signal)) return;
      const seenIds = new Set(searchResultsAll.value.map((item) => item.id));
      const freshAll = result.items.filter((item) => {
        if (seenIds.has(item.id)) return false;
        seenIds.add(item.id);
        return true;
      });
      if (freshAll.length > 0) searchResultsAll.value = [...searchResultsAll.value, ...freshAll];
      for (const failure of result.failed) recordTimeoutStreak(failure.sourceId, failure.error.code);
      searchFailed.value = [...searchFailed.value, ...result.failed];
      // 从 skipped 里移除已搜的（无论成败）
      const searched = new Set(ids);
      searchSkippedIds.value = searchSkippedIds.value.filter((id) => !searched.has(id));
      // 追加新一轮的 skipped（如果这批也有源被截止）
      if (result.skippedSourceIds.length > 0) {
        searchSkippedIds.value = [...searchSkippedIds.value, ...result.skippedSourceIds];
      }
      // OPT-21：同上，增量搜索的本地命中也是"扫了一部分"的产物
      if (result.localTruncated) searchLocalTruncated.value = true;
      publishSearchResults();
      searchState.value = searchResults.value.length === 0 ? 'empty' : 'success';
    } catch (e) {
      if (!isCurrentSearch(requestId, kw, signal)) return;
      publishSearchResults();
      if (isCanceled(e)) return;
      error.value = toErrorShape(e);
      if (auto) {
        logger.debug('自动补搜未成功（剩余源仍走手动入口）', {
          keyword: kw,
          skipped: ids.length,
          error: toErrorShape(e),
        });
        return;
      }
      appEvents.emit('toast', { text: '继续搜索未成功，可稍后再试', type: 'info' });
    } finally {
      if (ownController && manualSkippedController === ownController) manualSkippedController = null;
      // 只有最后一轮能落标记：旧轮次收口时把新一轮的闸门关掉，等于让按钮假就绪
      if (supplement === supplementSeq) searchRetrying.value = false;
    }
  }

  /**
   * B1：一轮搜索收口后，对「被全局截止、根本没启动」的源自动追加一轮。
   *
   * 真机口径：96 源全量扇出在默认 28s 窗口里只发得出 18~31 个源，剩下的全靠用户点
   * 「继续搜索剩余源」。多数用户看不到那行披露，也就永远拿不到那部分覆盖。
   * 这里只补一轮，第二轮之后的缺口仍然只由手动入口承接——无限追加等于把
   * 爬虫池和用户的等待时间一起挂在慢源上，而覆盖收益每轮递减。
   */
  async function runAutoSkippedRound(parentSignal: AbortSignal, requestId: number): Promise<void> {
    if (parentSignal.aborted || requestId !== searchRequestId || searchSkippedIds.value.length === 0) return;
    const controller = new AbortController();
    autoSkippedController = controller;
    const abort = (): void => controller.abort();
    parentSignal.addEventListener('abort', abort, { once: true });
    const round = ++autoRoundSeq;
    searchAutoSkipped.value = true;
    try {
      await continueSearchSkipped({ auto: true, signal: controller.signal, requestId });
    } finally {
      parentSignal.removeEventListener('abort', abort);
      if (autoSkippedController === controller) autoSkippedController = null;
      // 被中止的旧轮次要等自己的 promise 收口才落标记（不提前假清），但不能替新一轮落
      if (round === autoRoundSeq) searchAutoSkipped.value = false;
    }
  }

  /** 同源连续超时阈值（会话内记忆；达到后本次会话跳过该源） */
  const SEARCH_BACKOFF_STREAK = 3;
  const searchTimeoutStreak = new Map<string, number>();

  function recordTimeoutStreak(sourceId: string, code: string): void {
    if (code !== 'E_TIMEOUT') {
      searchTimeoutStreak.delete(sourceId);
      return;
    }
    const streak = (searchTimeoutStreak.get(sourceId) ?? 0) + 1;
    searchTimeoutStreak.set(sourceId, streak);
    if (streak >= SEARCH_BACKOFF_STREAK) searchBackoffSources.value.add(sourceId);
  }

  const searchBackoffSources = ref(new Set<string>());

  /** 范围筛选 + 退避排除 → libraryService 的 sourceIds（undefined = 全部） */
  function scopeSourceIds(): string[] | undefined {
    const all = sourceStore.sources;
    const scopeType: Partial<Record<SearchScope, SourceType[]>> = {
      site: ['site'],
      spider: ['spider'],
      douban: ['douban'],
    };
    let ids: string[] | undefined;
    if (searchScope.value === 'selected') {
      ids = searchSelectedSourceIds.value;
    } else if (scopeType[searchScope.value]) {
      const types = scopeType[searchScope.value]!;
      ids = all.filter((s) => types.includes(s.type)).map((s) => s.id);
    }
    if (searchBackoffSources.value.size === 0) return ids;
    const exclude = (list: string[]): string[] => list.filter((id) => !searchBackoffSources.value.has(id));
    return ids === undefined ? exclude(all.map((s) => s.id)) : exclude(ids);
  }

  function setSearchScope(scope: SearchScope, selectedIds?: string[]): void {
    searchScope.value = scope;
    if (selectedIds) searchSelectedSourceIds.value = selectedIds;
  }

  function setSearchViewMode(mode: 'grouped' | 'flat'): void {
    searchViewMode.value = mode;
  }

  function setSearchSortMode(mode: SearchSortMode): void {
    searchSortMode.value = mode;
  }

  function clearSearch(): void {
    searchRequestId += 1;
    // 以前只掐主搜与自动补搜：扩展扇出（15s 预算）能在清空输入之后继续往列表里灌条目
    abortSearchChannels();
    searchCandidateIds = [];
    searchSettledIds = new Set();
    searchProgress.value = null;
    searchKeyword.value = '';
    searchResultsAll.value = [];
    publishSearchResults();
    searchFailed.value = [];
    searchPlayableOnly.value = false;
    searchState.value = 'idle';
    searchExpandedNote.value = null;
    searchSkippedIds.value = [];
    searchStopped.value = false;
    searchTailSuggestions.value = [];
    playabilityService.clear();
  }

  /**
   * HM-03A：应用卸载（含 App.vue HMR）时的收口。
   *
   * 命名沿用仓库既有约定（`sourceStore` 等 6 个 store 都导出 `$dispose`）。注意 setup store
   * 返回的同名属性会**盖掉 Pinia 自带的 `$dispose`**（pinia 是 `assign(store, setupStore)`），
   * 所以这里只清本 store 的在飞请求与定时器，不负责把实例从 `pinia._s` 里摘除——
   * 这恰是想要的效果：卸载重装后 CHG-28 的「返回保留结果」仍然成立。
   *
   * 标记位（`searchRetrying` / `searchAutoSkipped`）在这里直接落下：调用方已经不再关心
   * 在途请求，没有「等收口再落标记」的对象了。
   */
  function $dispose(): void {
    abortSearchChannels();
    abortSourceRequest();
    abortLocalRequest();
    requestSeq += 1;
    localRequestSeq += 1;
    detailSeq += 1;
    searchRequestId += 1;
    autoRoundSeq += 1;
    supplementSeq += 1;
    pendingBrowse = null;
    browseNeedsFirstPage = false;
    // 投影就绪自动补查的那个监听也要停：测试里 store 会被反复重建，
    // 留着就是「上一轮的实例跟着下一轮的投影事件发查询」
    stopLocalIndexWatch();
    if (aggregatePublishTimer !== null) {
      clearTimeout(aggregatePublishTimer);
      aggregatePublishTimer = null;
    }
    if (playabilityDebounce !== null) {
      clearTimeout(playabilityDebounce);
      playabilityDebounce = null;
    }
    searchProgress.value = null;
    searchRetrying.value = false;
    searchAutoSkipped.value = false;
    searchStopped.value = false;
    fallbackPairs.clear();
    searchTimeoutStreak.clear();
    searchBackoffSources.value.clear();
  }

  function setSearchPlayableOnly(value: boolean): void {
    searchPlayableOnly.value = value;
  }

  async function loadDetail(mediaId: string, refresh = false): Promise<void> {
    const seq = ++detailSeq;
    detailState.value = refresh ? 'refreshing' : 'loading';
    error.value = null;
    try {
      // CHG-28：渐进搜索结果可能尚未落库，把本会话已有的条目作为兜底传入，
      // 避免「点进详情 → E_NOT_FOUND」的竞态（见 libraryService.getDetail）
      const hint = searchResultsAll.value.find((item) => item.id === mediaId) ?? undefined;
      const result = await libraryService.getDetail(mediaId, { refresh, item: hint });
      // 过期结果丢弃：后发先至的更新请求已启动，本次结果不再写入
      if (seq !== detailSeq) return;
      detail.value = result;
      detailState.value = 'success';
    } catch (e) {
      const code = toErrorShape(e).code;
      // REV-24：E_NOT_FOUND 时尝试自愈（从历史快照重建或按标题搜索）
      if (code === 'E_NOT_FOUND' && !refresh) {
        try {
          const recovered = await libraryService.recoverItem(mediaId);
          if (seq !== detailSeq) return; // 自愈期间有新请求，丢弃
          if (recovered) {
            // 自愈成功，重新加载详情
            const result = await libraryService.getDetail(mediaId, { refresh: false, item: recovered });
            if (seq !== detailSeq) return;
            detail.value = result;
            detailState.value = 'success';
            return;
          }
        } catch {
          // 自愈失败，继续走原错误路径
        }
      }

      if (seq !== detailSeq) return; // 错误处理前再次检查，避免覆盖新请求的结果
      detail.value = null;
      detailState.value = 'error';
      error.value = toErrorShape(e);
      // B3：详情失败也落健康态（与 browse 一致），让源管理可见异常源
      if (
        code === 'E_PARSE' ||
        code === 'E_SOURCE_UNAVAILABLE' ||
        code === 'E_NOT_FOUND' ||
        code === 'E_HTTP_404' ||
        code === 'E_HTTP_5XX'
      ) {
        const cachedItem = await libraryService.getItem(mediaId);
        if (seq !== detailSeq) return;
        if (cachedItem) {
          await markSourceFailedByError(cachedItem.sourceId, e);
        }
      }
    }
  }

  async function resolvePlay(
    mediaId: string,
    episodeId: string,
    lineId?: string | null,
  ): Promise<PlaybackSource> {
    return libraryService.resolvePlay({ mediaId, episodeId, lineId: lineId ?? null });
  }

  /** P0-3：失效播放地址缓存（播放出错时调用，重试不再复用坏 URL） */
  function invalidatePlayCache(mediaId: string): void {
    libraryService.invalidatePlayCache(mediaId);
  }

  async function toDownloadInputs(
    mediaId: string,
    episodeIds: string[],
    lineId?: string | null,
  ): Promise<CreateDownloadInput[]> {
    const result = await libraryService.toDownloadInputs({ mediaId, episodeIds, lineId: lineId ?? null });
    if (result.inputs.length === 0 && result.failed.length > 0) {
      const first = result.failed[0];
      throw new AppError(first?.error.code ?? 'E_NO_PLAY_URL', first?.error.message);
    }
    return result.inputs;
  }

  return {
    categories,
    currentCategoryId,
    filters,
    items,
    page,
    hasMore,
    state,
    error,
    categoryState,
    categoryError,
    categoriesFromCache,
    itemsFromCache,
    itemsCacheError,
    fallbackPolicy,
    searchKeyword,
    searchResults,
    searchResultsAll,
    searchState,
    searchFailed,
    searchRetrying,
    searchProgress,
    searchCandidates,
    searchFilteredOut,
    searchSkippedIds,
    searchAutoSkipped,
    searchStopped,
    searchLocalTruncated,
    continueSearchSkipped,
    searchTailSuggestions,
    searchExpandedNote,
    searchViewMode,
    searchSortMode,
    searchScope,
    searchSelectedSourceIds,
    searchGroups,
    searchPlayableOnly,
    setSearchScope,
    setSearchViewMode,
    setSearchSortMode,
    setSearchPlayableOnly,
    detail,
    detailState,
    posterItems,
    isEmpty,
    areaOptions,
    homeRecent,
    homeState,
    homeError,
    openSource,
    loadCategories,
    setCategory,
    setFilters,
    resetFilters,
    applyLibraryState,
    loadFirstPage,
    loadNextPage,
    cancelPendingBrowse,
    resumePendingBrowse,
    retry,
    localMode,
    localIndexState,
    localAvailable,
    localIgnoredFilters,
    localQuery,
    localItems,
    localHasMore,
    localNextCursor,
    localScanTruncated,
    localMetadataPartial,
    localIndexMissing,
    localIndexPartial,
    localDegradeLevel,
    localTooMany,
    localWatchPartial,
    localState,
    localError,
    setMode,
    setLocalQuery,
    resetLocalQuery,
    applyLocalLibraryState,
    loadLocalFirstPage,
    loadLocalNextPage,
    rebuildLocalIndex,
    cancelLocalRebuild,
    search,
    stopSearch,
    retryFailedSources,
    clearSearch,
    loadDetail,
    resolvePlay,
    invalidatePlayCache,
    toDownloadInputs,
    loadHome,
    $dispose,
  };
});

export type LibraryStore = ReturnType<typeof useLibraryStore>;
