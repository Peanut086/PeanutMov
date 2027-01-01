<script setup lang="ts">
/**
 * 搜索（页面蓝图 §4）
 *
 * - 输入防抖 300ms；关键词为空显示历史
 * - 结果按「本地 → 远程」分段；本地结果先出（mock 下二者同源）
 * - 部分源失败：结果正常展示 + 底部黄字可点开明细
 * - 离线：只搜本地缓存并提示
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import type { MediaItem, SearchResultGroup, SearchScope, SearchSortMode } from '@/types';
import type { PlayabilityStatus } from '@/services/playabilityService';
// SE-02 批次 F：搜索页的「本地片库」分区直接走库页同一套查询模型
import { normalizeLibraryQuery, type LocalLibraryQueryResult, type LocalWorkListItem } from '@/types/libraryQuery';

import OfflineBanner from '@/components/common/OfflineBanner.vue';
import SearchBar from '@/components/common/SearchBar.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import PosterImage from '@/components/common/PosterImage.vue';
import { IMG_W_INLINE } from '@/shared/imageSize';
import SearchFailurePanel from '@/components/search/SearchFailurePanel.vue';
import SearchSkippedDisclosure from '@/components/search/SearchSkippedDisclosure.vue';
import IconChevron from '@/components/icons/IconChevron.vue';
import IconClose from '@/components/icons/IconClose.vue';
import { lineQualityService } from '@/services/lineQualityService';
// B2：结果行高不等（标签会折行、连载与换源按钮会多一行），走测量式虚拟滚动
import { useMeasuredRows } from '@/components/media/useMeasuredRows';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useOnlineStatus } from '@/composables/useOnlineStatus';
import { useUiStore } from '@/stores/uiStore';
import { useToast } from '@/composables/useToast';
import { useDebounce } from '@/composables/useDebounce';
import { mediaSubtitle } from '@/components/common/format';
import { MEDIA_TYPE_LABELS } from '@/components/common/format';
import { libraryService } from '@/services/libraryService';
import { buildLibraryQuery } from '@/services/libraryRouteQuery';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import { getHost } from '@/shared/url';
import { playabilityService } from '@/services/playabilityService';
import {
  buildTailSuggestions,
  countDirectGroupMatches,
  countDirectItemMatches,
  groupRelevanceScore,
  matchesActor,
  relevanceScoreOf,
  scoreRelevance,
  sortResultsForDisplay,
} from '@/services/searchAggregate';
// P3-2：进度行里的「约 N 秒内收口」必须和设置页/服务层是同一个数
import { SEARCH_BUDGET_DEFAULT, emptyResultNote, resolveGlobalDeadlineMs } from '@/shared/searchBudget';
// SHARE-CODE / SO-ALIAS：口令解析与别名学习
import { decodeShareCode, looksLikeShareCode } from '@/services/shareCodeService';
import { resolveShareCodeMatch, type ShareCodeChoice } from '@/services/shareCodeMatch';
import { createShareImportSession, discardShareImportSession, takeShareImportSession } from '@/services/shareImportSession';
import { learnPair } from '@/services/aliasService';
// OPT-07：搜索建议服务
import { getSearchSuggestions, getHotSearchTags } from '@/services/suggestService';
// 功能扩展-7：来源切换弹层
import SourceSwitchSheet from '@/components/media/SourceSwitchSheet.vue';
import { buildSourceCandidates, type SourceCandidate } from '@/components/media/sourceCandidates';
// E1 结果显影：stagger + blur-up 入场指令
import { reveal as vReveal } from '@/directives/reveal';

defineOptions({ name: 'SearchView' });

const router = useRouter();
const route = useRoute();
const library = useLibraryStore();
const settings = useSettingsStore();
const sources = useSourceStore();
const ui = useUiStore();
const toast = useToast();
const { isOffline } = useOnlineStatus();

// CHG-28：URL 带 q 用 q（入口搜索），否则回退 store 里上次搜索的关键词——
// 从详情返回重建时（无 KeepAlive 命中的场景，如进程被杀后恢复）不丢搜索状态
const queryKeyword = typeof route.query.q === 'string' && route.query.q.trim().length > 0 ? route.query.q : '';
const keyword = ref(queryKeyword || library.searchKeyword);

/**
 * 口令带订阅地址但本机没找到作品 → 跳订阅导入页时留下一次内存会话。
 * 搜索页在 KeepAlive 名单里，返程不重跑 onMounted；只有导入页明确点「继续查找」
 * 才回到这里重搜，普通返回或取消不触发第二次搜索。
 */
const shareCodeChoices = ref<ShareCodeChoice[]>([]);
const activeShareCode = ref<ReturnType<typeof decodeShareCode>>(null);
let shareCodeSeq = 0;

function clearShareCodePrompt(): void {
  shareCodeChoices.value = [];
  activeShareCode.value = null;
}

function cancelShareCodePrompt(): void {
  shareCodeSeq += 1;
  clearShareCodePrompt();
}

const history = computed(() => settings.settings?.searchHistory ?? []);
const isSearching = computed(() => library.searchState === 'loading');
const hasResults = computed(() => library.searchResults.length > 0);
const showInitial = computed(() => keyword.value.trim().length === 0);
const showEmpty = computed(
  () => !showInitial.value && library.searchState === 'empty' && !isSearching.value,
);

/* ---------- SE-02 批次 F：本地片库分区 + 同源的建议 ---------- */

/**
 * 分区只给「一眼看得完」的量。要更多去库页——那里有分页、筛选、逐根明细和整套披露；
 * 在搜索页复刻一份半成品只会多出第二套口径。
 */
const LOCAL_SECTION_LIMIT = 8;
/** 命中的作品，以及它们属于哪一个关键词（对不上就不上屏：挂到别的词底下等于假结论） */
const localWorks = ref<LocalWorkListItem[]>([]);
const localWorksKeyword = ref('');
const localWorksHasMore = ref(false);
/** 覆盖缺口逐条独立成句——合成一句就说不清是哪一半不可信 */
const localWorkNotes = ref<string[]>([]);
let localLookupSeq = 0;
let localLookupController: AbortController | null = null;

/**
 * 分区只在「这次查询确实属于当前这次搜索」时出现。
 *
 * 输入框里的草稿和已提交的关键词可以不一样（改了字没按搜索），拿草稿的结果挂在
 * 已提交关键词那一屏，等于替用户说「你搜的那个词片库里有」——那是没说过的话。
 */
const showLocalSection = computed(() =>
  !showInitial.value &&
  localWorks.value.length > 0 &&
  localWorksKeyword.value === library.searchKeyword.trim(),
);

async function runLocalLookup(raw: string): Promise<void> {
  const kw = raw.trim();
  const seq = ++localLookupSeq;
  localLookupController?.abort();
  localLookupController = null;
  if (kw.length === 0 || !library.localAvailable) {
    // 投影没建好就不查，也不说「片库里没有」：那是一次没有依据的查询替整个片库下结论
    localWorks.value = [];
    localWorksKeyword.value = '';
    localWorksHasMore.value = false;
    localWorkNotes.value = [];
    return;
  }
  const controller = new AbortController();
  localLookupController = controller;
  try {
    const result = await libraryService.queryLocalLibrary({
      keyword: kw,
      pageSize: LOCAL_SECTION_LIMIT,
      signal: controller.signal,
    });
    if (seq !== localLookupSeq || controller.signal.aborted) return;
    localWorks.value = result.items;
    localWorksKeyword.value = kw;
    localWorksHasMore.value = result.hasMore;
    localWorkNotes.value = localDisclosureOf(result);
  } catch (e) {
    if (seq !== localLookupSeq) return;
    // 这一区查不成只是少一栏，不该把远程结果一起判死；但也不静默——日志留一行说明为什么是空的
    localWorks.value = [];
    localWorksKeyword.value = '';
    localWorksHasMore.value = false;
    localWorkNotes.value = [];
    logger.debug('搜索页本地片库分区查询失败（不影响远程结果）', { error: (e as Error)?.message });
  } finally {
    if (localLookupController === controller) localLookupController = null;
  }
}

/** 五个披露位各说各话，一条一句，顺序固定：先「没翻完」再「没用上索引」，最后才是没参与的条件 */
function localDisclosureOf(result: LocalLibraryQueryResult): string[] {
  const notes: string[] = [];
  if (result.scanTruncated) notes.push('本地片库这一轮没翻完，可能还有没列出来的作品。');
  if (result.indexMissing) notes.push('本地片库的搜索索引还没建好，这次是按全表逐条找的，会慢一些。');
  if (result.indexPartial) notes.push('索引命中太多，这一屏只取了前面一部分——把片名打全会收窄。');
  if (result.metadataPartial) notes.push('年代与类型这次没读全（元数据没采完），所以这一区没有按它们筛。');
  if (result.watchPartial) notes.push('看过与否没读全，所以这一区没有按「最近观看」排。');
  return notes;
}

/**
 * 打字时防抖查本地，提交时立刻查：建议要在停手后马上有内容（等一次远程扇出太晚），
 * 而提交那一刻的结果必须对得上刚按下的那个词，不能被挂起的防抖延掉。
 */
const debouncedLocalLookup = useDebounce((value: string) => void runLocalLookup(value), 200);

/* ---------- OPT-07：搜索建议与热门标签 ---------- */
const suggestions = computed(() => getSearchSuggestions(
  keyword.value,
  8,
  settings.settings?.searchHistory ?? [],
  // 建议的片名来自本地片库投影，与上面那个分区同一次查询、同一套归一化
  localWorks.value,
));
const hotSearchTags = computed(() => getHotSearchTags(10));

/** 点本地条目 = 去库页定位这一部（带关键词，回到片库时用户看到的仍是这次搜索的语境） */
function openLocalWork(work: LocalWorkListItem): void {
  void router.push({
    name: 'library',
    query: buildLibraryQuery({
      mode: 'local',
      sourceId: null,
      categoryId: null,
      filters: library.filters,
      localQuery: normalizeLibraryQuery({ keyword: localWorksKeyword.value, workIds: [work.workId] }),
    }),
  });
}

/* ---------- 功能扩展-7：搜索组内换源 ---------- */
const sourcePickerGroup = ref<SearchResultGroup | null>(null);
const sourcePickerOpen = computed({
  get: () => sourcePickerGroup.value !== null,
  set: (v: boolean) => { if (!v) sourcePickerGroup.value = null; },
});

function openSourcePicker(group: SearchResultGroup): void {
  sourcePickerGroup.value = group;
}

const sourcePickerCandidates = computed<SourceCandidate[]>(() => {
  const group = sourcePickerGroup.value;
  if (!group) return [];
  return buildSourceCandidates(group.items, {
    sources: sources.sources,
    playabilityOf: (mediaId) => playabilityService.statusOf(mediaId),
    latencyOf: (sourceId) => sources.latencyOf(sourceId),
  });
});

function pickSource(candidate: SourceCandidate): void {
  const group = sourcePickerGroup.value;
  if (!group) return;
  sourcePickerGroup.value = null;
  const item = group.items.find((i) => i.id === candidate.mediaId);
  if (item) openDetail(item);
}
/** CHG-15：0 个源实际参与搜索（启用源全被体检结论/类型支持性过滤）→ 结果不可信，给诊断 */
const zeroCandidates = computed(
  () => showEmpty.value && library.searchCandidates === 0 && library.searchFilteredOut > 0,
);
/** SO-02：有因全局截止而未搜索的源 */
/**
 * OPT-21：本地子串扫描被时间预算截断时的一句话说明（结果态与空态共用，样式沿用软提示）。
 *
 * 口径要点：漏掉的是主键序靠后的那一段（按源聚成片），不是均匀尾批；而前缀命中走 `by-title`
 * 索引、完全不受预算影响——所以"把片名开头打全"是用户唯一能自己补足本地的动作。
 */
const localScanNote = computed(() =>
  library.searchLocalTruncated
    ? '本地缓存只扫描了前面一部分记录，靠后的没翻到；把片名开头打全可走完整索引'
    : null,
);
/**
 * P3-2：把「还要等多久」写成看得见的数。
 *
 * 真机 96 源全量扇出跑到 44.8s 才收敛，屏幕上只有「仍在搜索其它源（94/96）」——既不知道
 * 会不会停在这一秒，也不知道 28s 这个数字从哪来。这里取与设置页「总窗口」同一个函数的值，
 * 服务层也已让这笔预算真的约束到在跑的每一路，屏幕上的数和实际收口时间从此是一对。
 */
const searchWindowSec = computed(() => {
  const preset = settings.settings?.searchBudget ?? SEARCH_BUDGET_DEFAULT;
  return Math.round(resolveGlobalDeadlineMs(preset) / 1000);
});
/** P0-1：忽略关键词的源数量 */
const keywordIgnoredCount = computed(() =>
  library.searchFailed.filter((f) => f.error.code === 'E_KEYWORD_IGNORED').length,
);
const emptyDescription = computed(() => {
  return emptyResultNote({
    candidates: library.searchCandidates,
    filteredOut: library.searchFilteredOut,
    keywordIgnored: keywordIgnoredCount.value,
    skippedCount: library.searchSkippedIds.length,
    stopped: library.searchStopped,
    autoRunning: library.searchAutoSkipped,
    localScanTruncated: library.searchLocalTruncated,
  });
});
/** S2：已有结果但被「仅看可播」全部筛掉——给专属空态与清除筛选，不重新搜索 */
const showFilteredEmpty = computed(
  () =>
    !showInitial.value &&
    !isSearching.value &&
    library.searchState !== 'error' &&
    library.searchPlayableOnly &&
    library.searchResults.length === 0 &&
    library.searchGroups.length > 0,
);
function clearPlayableOnly(): void {
  library.setSearchPlayableOnly(false);
}
const showError = computed(
  () =>
    !showInitial.value &&
    library.searchState === 'error' &&
    library.searchResults.length === 0,
);

/* ---------- P2-9 / OPT-04：失败源汇总、折叠明细、只重试失败源 ----------
 * 展示逻辑收敛在 SearchFailurePanel（含原因聚类、折叠、重试按钮）；
 * 这里只负责把失败列表与重试动作接上 store。
 */

/** 重试仍失败的源（OPT-04：只重跑失败源，不重搜全部） */
async function retryFailed(): Promise<void> {
  await library.retryFailedSources();
}

/** SO-02：继续搜索因全局截止而未启动的源 */
async function continueSkipped(): Promise<void> {
  await library.continueSearchSkipped();
}

// SO-08：输入不再自动远程扇出，仅清空结果；远程搜索交给 submitSearch
// SE-02 批次 F：本地片库不受这条约束——它没有扇出成本，且建议要在停手就能看到，所以照常防抖查
watch(keyword, (value) => {
  if (value.trim().length === 0) {
    library.clearSearch();
    debouncedLocalLookup.cancel();
    void runLocalLookup('');
    return;
  }
  debouncedLocalLookup(value);
  // 关键词变化时清空旧结果，避免展示与当前输入无关的内容
  if (library.searchKeyword !== value.trim()) {
    library.clearSearch();
  }
});

/* ---------- SE-UX：冷进入抢一次焦点 ---------- */

const searchBarRef = ref<InstanceType<typeof SearchBar> | null>(null);

onBeforeUnmount(() => {
  debouncedLocalLookup.cancel();
  localLookupController?.abort();
});

onMounted(async () => {
  // SE-UX：冷进入且屏上没有结果时抢一次焦点（从详情返回带着结果回来不抢——弹键盘会盖住正要看的东西）。
  // 只挂在 onMounted：SearchView 在 KeepAlive 名单里，onActivated 会让每次返程都弹键盘。
  if (library.searchResults.length === 0) searchBarRef.value?.focus();
  try {
    await sources.load();
    if (!settings.settings) await settings.load();
    const resumed = takeShareImportSession();
    if (resumed?.continueToSearch) {
      void consumeShareCode(resumed.text, true);
      return;
    }
    // CHG-28：store 已持有本次关键词的结果（进程恢复/非缓存重建）时直接复用，不重搜
    const keywordRestored = queryKeyword === '' && keyword.value.trim().length > 0;
    const hasSessionResults =
      keywordRestored && library.searchKeyword === keyword.value.trim() && library.searchResultsAll.length > 0;
    if (keyword.value.trim().length === 0) return;
    if (hasSessionResults) {
      // 远程复用会话结果不重搜，但本地这一栏是这里自己查的：不补一次就整块空着
      void runLocalLookup(keyword.value);
      return;
    }
    await runSearch(keyword.value, false);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
});

// SHARE-CODE-IMPORT：只有导入页明确确认「继续查找」才在返程重搜一次。
// 只挂在 onActivated：搜索页被 KeepAlive 缓存，返程不重跑 onMounted。
onActivated(() => {
  const resumed = takeShareImportSession();
  if (resumed?.continueToSearch) void consumeShareCode(resumed.text, true);
});

async function runSearch(value: string, recordHistory: boolean): Promise<void> {
  const kw = value.trim();
  if (kw.length === 0) return;
  // SHARE-CODE：提交内容带口令时按「坐标」动作消费——不记历史，也不把口令当搜索词
  if (looksLikeShareCode(kw)) {
    void consumeShareCode(kw);
    return;
  }
  shareCodeSeq += 1;
  clearShareCodePrompt();
  discardShareImportSession();
  // 本地这一路不等远程：取消挂起的防抖，按刚按下的那个词立刻查一次
  debouncedLocalLookup.cancel();
  void runLocalLookup(kw);
  try {
    await library.search(kw);
    if (recordHistory) await pushHistory(kw);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function playShareCodeChoice(
  code: NonNullable<ReturnType<typeof decodeShareCode>>,
  choice: ShareCodeChoice,
  seq: number,
): Promise<void> {
  const query: Record<string, string> = {};
  if (code.episodeNumber !== null) query.ep = String(code.episodeNumber);
  if (code.positionSec !== null && code.positionSec > 0) query.t = String(code.positionSec);

  let chosenItem = choice.items[0]!;
  if (code.episodeNumber !== null) {
    let missingDetailItem: MediaItem | null = null;
    let foundEpisode = false;
    let lastError: unknown = null;
    for (const item of choice.items.slice(0, 3)) {
      try {
        const detail = await libraryService.getDetail(item.id, { item });
        if (seq !== shareCodeSeq || keyword.value.trim() !== code.title) return;
        if (detail.episodes.some((episode) => episode.number === code.episodeNumber)) {
          chosenItem = item;
          foundEpisode = true;
          break;
        }
        missingDetailItem ??= item;
      } catch (error) {
        lastError = error;
      }
    }
    if (seq !== shareCodeSeq || keyword.value.trim() !== code.title) return;
    if (!foundEpisode) {
      if (missingDetailItem) {
        toast.info(`当前来源没有第 ${code.episodeNumber} 集，请先选择其它来源或集数`);
        void router.push({
          name: 'detail',
          params: { mediaId: missingDetailItem.id },
          query: { sourceId: missingDetailItem.sourceId },
        });
      } else {
        toast.error(toErrorShape(lastError).message);
      }
      return;
    }
  }

  const located = code.episodeNumber !== null ? ` · 第${code.episodeNumber}集` : '';
  toast.success(`已按口令找到《${choice.title}》${located}，你的订阅决定能否播出`);
  void router.push({ name: 'player', params: { mediaId: chosenItem.id }, query });
}

function chooseShareCodeChoice(choice: ShareCodeChoice): void {
  const code = activeShareCode.value;
  if (!code) return;
  const seq = ++shareCodeSeq;
  clearShareCodePrompt();
  void playShareCodeChoice(code, choice, seq);
}

/**
 * 口令消费：按片名搜索 → 只有唯一明确匹配才直达播放器；同名、年份/季号冲突或
 * 缺少作品身份时让用户选择。指定集号还要先确认目标来源确实有这一集，避免播放器
 * 按默认逻辑落到首集。
 *
 * SHARE-CODE-IMPORT：口令附了订阅地址且这里没找到作品时，把用户送到**现有的**
 * 订阅导入页，并只保留一次性内存会话；返程由导入页明确的「继续查找」触发重搜。
 */
async function consumeShareCode(text: string, afterImport = false): Promise<void> {
  const code = decodeShareCode(text);
  if (code === null) {
    toast.error('口令无法识别，请粘贴完整口令文本');
    return;
  }
  const seq = ++shareCodeSeq;
  clearShareCodePrompt();
  keyword.value = code.title;
  try {
    await library.search(code.title);
  } catch (e) {
    if (seq !== shareCodeSeq || keyword.value.trim() !== code.title) return;
    toast.error(toErrorShape(e).message);
    return;
  }
  if (seq !== shareCodeSeq || keyword.value.trim() !== code.title) return;

  const groups = library.searchGroups;
  const resolution = groups.length > 0 ? resolveShareCodeMatch(code, groups) : ({ kind: 'none' } as const);
  if (resolution.kind === 'none') {
    if (code.sourceUrl && !afterImport) {
      const session = createShareImportSession(text, code.title, code.sourceUrl);
      toast.info(
        `没在你的订阅里找到「${code.title}」，带你去导入这条口令附带的订阅（${getHost(code.sourceUrl)}）`,
      );
      void router.push({
        path: '/settings/sources/import',
        query: { url: code.sourceUrl, shareImport: String(session.id) },
      });
      return;
    }
    toast.info(
      afterImport && code.sourceUrl
        ? `还是没搜到「${code.title}」，确认那条订阅已导入，或换个关键词试试`
        : `没在你的订阅里找到「${code.title}」，先导入包含这部影片的源再回来试试`,
    );
    return;
  }
  if (resolution.kind === 'choose') {
    activeShareCode.value = code;
    shareCodeChoices.value = resolution.choices;
    toast.info('找到多个同名候选，请选择口令对应的作品');
    return;
  }
  await playShareCodeChoice(code, resolution.choice, seq);
}

async function pushHistory(kw: string): Promise<void> {
  const current = settings.settings?.searchHistory ?? [];
  const next = [kw, ...current.filter((v) => v !== kw)].slice(0, 10);
  try {
    await settings.update({ searchHistory: next });
  } catch {
    /* 历史写入失败不影响搜索 */
  }
}

function submitSearch(value: string): void {
  void runSearch(value, true);
}

function chooseHistory(word: string): void {
  keyword.value = word;
  void runSearch(word, true);
}

// OPT-07：选中建议项
function selectSuggestion(word: string): void {
  keyword.value = word;
  void runSearch(word, true);
}

// OPT-07：删除建议（从历史中移除）
async function deleteSuggestion(word: string): Promise<void> {
  const current = settings.settings?.searchHistory ?? [];
  try {
    await settings.update({ searchHistory: current.filter((v) => v !== word) });
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function removeHistory(word: string): Promise<void> {
  const current = settings.settings?.searchHistory ?? [];
  try {
    await settings.update({ searchHistory: current.filter((v) => v !== word) });
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function clearHistory(): Promise<void> {
  const ok = await ui.confirm({
    title: '清空搜索历史？',
    message: '清空后不可恢复。',
    confirmText: '清空',
    danger: true,
  });
  if (!ok) return;
  try {
    await settings.update({ searchHistory: [] });
    toast.success('已清空搜索历史');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function openDetail(item: MediaItem): void {
  // SO-ALIAS：「搜索词 → 点击片名」是唯一学习信号（点击即确认）；
  // 隐私开关与形态相似度围栏都在 learnPair 内部，失败静默
  const kw = keyword.value.trim().length > 0 ? keyword.value : library.searchKeyword;
  if (kw.trim().length > 0 && !looksLikeShareCode(kw)) void learnPair(kw, item.title);
  void router.push({ name: 'detail', params: { mediaId: item.id }, query: { sourceId: item.sourceId } });
}

function sourceName(sourceId: string): string {
  return sources.sources.find((s) => s.id === sourceId)?.name ?? '本地源';
}

function goBack(): void {
  // CHG-28：直接退出，不再「先清结果再退」——返回详情/上一层是用户预期，
  // 清空关键词交给输入框的清除按钮（watcher 会同步清 store）
  if (globalThis.history.length > 1) router.back();
  else void router.replace('/');
}

function retry(): void {
  void runSearch(keyword.value, false);
}

/** CHG-15：跳过体检结论过滤重搜（用户在空态显式要求） */
async function forceSearch(): Promise<void> {
  try {
    await library.search(keyword.value, { forceAll: true });
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/** C-12：用尾词建议立即重搜（点芯片后不该再停在空态） */
function searchWithTail(tail: string): void {
  keyword.value = tail;
  void runSearch(tail, false);
}

/**
 * C-12：相关度徽章。分数口径与组间排序同一个函数（4 精确 > 3 前缀 > 2 包含 > 1 分词），
 * 所以徽章序列必然与列表顺序一致。
 *
 * 标题完全不沾但主演命中时标「主演」——这类结果是按演员搜回来的，不是拆词凑数，
 * 让它们顶着空白徽章混在结果里，用户没法判断为什么出现在这儿。
 */
const RELEVANCE_LABELS: Record<number, string> = { 4: '精确', 3: '前缀', 2: '包含', 1: '分词' };
function badgeOf(titleScore: number, actorHit: boolean): { score: number; label: string } {
  if (titleScore === 0 && actorHit) return { score: 2, label: '主演' };
  return { score: titleScore, label: RELEVANCE_LABELS[titleScore] ?? '' };
}
function groupBadge(group: SearchResultGroup): { score: number; label: string } {
  const actorHit = group.items.some((item) => matchesActor(item.actors, library.searchKeyword));
  return badgeOf(scoreRelevance(group.title, library.searchKeyword), actorHit);
}
function itemBadge(item: MediaItem): { score: number; label: string } {
  return badgeOf(scoreRelevance(item.title, library.searchKeyword), matchesActor(item.actors, library.searchKeyword));
}

/** C-12：空态标题带上用户原词，让"没找到什么"没有歧义 */
const emptyTitle = computed(() => {
  if (zeroCandidates.value) return '没有源参与搜索';
  const kw = library.searchKeyword.trim();
  return kw.length > 0 ? `没找到「${kw}」` : '没有找到相关内容';
});

/* ---------- v1.7/CHG-20：范围筛选与视图切换 ---------- */

const scopeOptions: Array<{ value: SearchScope; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'site', label: '站点' },
  { value: 'spider', label: '爬虫' },
  { value: 'douban', label: '豆瓣' },
  { value: 'selected', label: '选定' },
];

// SO-04：选定源多选弹层
const sourceSelectOpen = ref(false);
const sourceSelectIds = ref<string[]>([]);

function applyScope(scope: SearchScope): void {
  if (scope === 'selected') {
    // 打开源多选弹层，不立即搜索
    sourceSelectIds.value = [...library.searchSelectedSourceIds];
    sourceSelectOpen.value = true;
    return;
  }
  library.setSearchScope(scope);
  if (keyword.value.trim().length > 0) void runSearch(keyword.value, false);
}

function confirmSourceSelect(): void {
  library.setSearchScope('selected', sourceSelectIds.value);
  sourceSelectOpen.value = false;
  if (keyword.value.trim().length > 0) void runSearch(keyword.value, false);
}

function toggleSourceId(id: string): void {
  const idx = sourceSelectIds.value.indexOf(id);
  if (idx >= 0) {
    sourceSelectIds.value.splice(idx, 1);
  } else {
    sourceSelectIds.value.push(id);
  }
}

const selectedSourceCount = computed(() => library.searchSelectedSourceIds.length);

function toggleViewMode(): void {
  library.setSearchViewMode(library.searchViewMode === 'grouped' ? 'flat' : 'grouped');
}

const viewToggleLabel = computed(() => (library.searchViewMode === 'grouped' ? '平铺' : '聚合'));

/* ---------- P0-P1：可播性徽章、相关度折叠、仅看可播 ---------- */

/** 画质角标：没有证据就不画——一行一个「未知」等于没有行 */
function qualityChipText(entry: MediaItem | undefined): string {
  return entry ? lineQualityService.chipOf(entry)?.text ?? '' : '';
}

/** 实测档强调色，「宣称」虚线；与线路表、来源切换弹层同一套形制 */
function qualityChipClass(entry: MediaItem | undefined): string {
  const chip = entry ? lineQualityService.chipOf(entry) : null;
  return chip?.measured ? 'quality-chip--measured' : 'quality-chip--declared';
}

/**
 * 聚合视图的行徽：读**组内证据最好那条**而不是首位条目。
 * 组内是「可播优先」，首位往往是没测过的源，只读首位会让角标永远空着。
 */
function groupQualityText(group: SearchResultGroup): string {
  return lineQualityService.chipOfGroup(group.items)?.text ?? '';
}

function groupQualityClass(group: SearchResultGroup): string {
  return lineQualityService.chipOfGroup(group.items)?.measured
    ? 'quality-chip--measured'
    : 'quality-chip--declared';
}

function playabilityStatus(mediaId: string): PlayabilityStatus {
  return playabilityService.statusOf(mediaId);
}

function playabilityDotClass(status: PlayabilityStatus): string {
  switch (status) {
    case 'playable': return 'play-dot--playable';
    case 'verifying': return 'play-dot--verifying';
    case 'empty': return 'play-dot--empty';
    case 'error': return 'play-dot--error';
    default: return '';
  }
}

function playabilityLabel(status: PlayabilityStatus): string {
  switch (status) {
    case 'playable': return '可播';
    case 'verifying': return '检测中';
    case 'empty': return '无剧集';
    case 'error': return '加载失败';
    default: return '';
  }
}

/** P0-4：相关度 > 0 的组（精确/前缀/包含/分词，主演命中算包含档） */
const relevantGroups = computed(() =>
  library.searchGroups.filter((g) => groupRelevanceScore(g, library.searchKeyword) > 0),
);

/** P0-4：相关度 = 0 的组（折叠到"其它匹配"） */
const otherGroups = computed(() =>
  library.searchGroups.filter((g) => groupRelevanceScore(g, library.searchKeyword) === 0),
);

/**
 * P2-8：整屏没有一条「精确/前缀/包含」命中时，这些结果全是拆词沾边的噪声，不能当有效命中摆出来。
 *
 * 查询扩展救回的那一批不适用（原词本就 0 结果，屏上已有「已按××扩展查找」说明）。
 * 主演命中计入直接命中：按演员搜时标题必然不含关键词，纯标题口径会误报「没有直接匹配」。
 */
const directGroupCount = computed(() => countDirectGroupMatches(library.searchGroups, library.searchKeyword));
const weakGroupCount = computed(() => library.searchGroups.length - directGroupCount.value);
const directItemCount = computed(() => countDirectItemMatches(library.searchResults, library.searchKeyword));
const noDirectMatch = computed(
  () =>
    hasResults.value &&
    !isSearching.value &&
    !library.searchExpandedNote &&
    directGroupCount.value === 0,
);
const noDirectSuggestions = computed(() =>
  noDirectMatch.value ? buildTailSuggestions(library.searchKeyword) : [],
);

/** P0-1：相关度 0 的结果默认折叠，不再自动展开 */
const otherGroupsExpanded = ref(false);

function toggleOtherGroups(): void {
  otherGroupsExpanded.value = !otherGroupsExpanded.value;
}

/** P0-1：平铺视图也按相关度分流（主演命中不折叠，与分组视图同口径） */
const relevantFlat = computed(() =>
  library.searchResults.filter((item) => relevanceScoreOf(item, library.searchKeyword) > 0),
);
const otherFlat = computed(() =>
  library.searchResults.filter((item) => relevanceScoreOf(item, library.searchKeyword) === 0),
);
const otherFlatExpanded = ref(false);
function toggleOtherFlat(): void {
  otherFlatExpanded.value = !otherFlatExpanded.value;
}

function togglePlayableOnly(): void {
  library.setSearchPlayableOnly(!library.searchPlayableOnly);
}

/** 聚合行副标题：`2024 · 科幻 · 3 个来源` */
function groupMeta(group: SearchResultGroup): string {
  const parts: string[] = [];
  if (group.year !== null) parts.push(String(group.year));
  const genre = group.items[0]?.genres[0];
  if (genre) parts.push(genre);
  parts.push(`${group.items.length} 个来源`);
  return parts.join(' · ');
}

/** 平铺行副标题：`2024 · 电影 · 科幻 · 源名` */
function itemMeta(item: MediaItem): string {
  const parts: string[] = [mediaSubtitle(item)];
  const genre = item.genres[0];
  if (genre) parts.push(genre);
  parts.push(sourceName(item.sourceId));
  return parts.join(' · ');
}

/** 评分的数：与 `ratingText` 同一个来源，排序键和卡片上显示的那个数不会各说各话 */
function ratingValueOf(item: MediaItem | undefined): number | null {
  const rating = item?.rating;
  if (typeof rating !== 'number' || !Number.isFinite(rating) || rating <= 0) return null;
  return rating;
}

function ratingText(item: MediaItem | undefined): string | null {
  const rating = ratingValueOf(item);
  return rating === null ? null : rating.toFixed(1);
}

function openSourceManage(): void {
  void router.push({ name: 'settings', query: { sources: '1' } });
}

/* ---------- SE-SORT / SE-STOP / B2：用户排序、中途停止、结果行窗口化 ---------- */

const SORT_OPTIONS: Array<{ value: SearchSortMode; label: string }> = [
  { value: 'relevance', label: '相关度' },
  { value: 'year', label: '年份（新→旧）' },
  { value: 'rating', label: '评分（高→低）' },
  { value: 'quality', label: '画质（高→低）' },
];
const sortOpen = ref(false);
const sortLabel = computed(
  () => SORT_OPTIONS.find((option) => option.value === library.searchSortMode)?.label ?? '相关度',
);
const sortIsDefault = computed(() => library.searchSortMode === 'relevance');

function applySort(mode: SearchSortMode): void {
  library.setSearchSortMode(mode);
  sortOpen.value = false;
}

/** 组级画质档取组内最高：与 `groupQualityText`「读组内证据最好那条」同一个口径 */
function groupQualityRank(group: SearchResultGroup): number {
  let rank = 0;
  for (const item of group.items) rank = Math.max(rank, lineQualityService.rankOfItem(item));
  return rank;
}

const groupSortAccessors = {
  titleOf: (group: SearchResultGroup) => group.title,
  yearOf: (group: SearchResultGroup) => group.year,
  ratingOf: (group: SearchResultGroup) => ratingValueOf(group.items[0]),
  qualityOf: (group: SearchResultGroup) => groupQualityRank(group),
};

const itemSortAccessors = {
  titleOf: (item: MediaItem) => item.title,
  yearOf: (item: MediaItem) => item.year,
  ratingOf: (item: MediaItem) => ratingValueOf(item),
  qualityOf: (item: MediaItem) => lineQualityService.rankOfItem(item),
};

// 排序只重排展示层：store 的归组与 8 元组一个字都不动，切回「相关度」即原序
const sortedRelevantGroups = computed(() =>
  sortResultsForDisplay(relevantGroups.value, library.searchSortMode, library.searchKeyword, groupSortAccessors),
);
const sortedOtherGroups = computed(() =>
  sortResultsForDisplay(otherGroups.value, library.searchSortMode, library.searchKeyword, groupSortAccessors),
);
const sortedRelevantFlat = computed(() =>
  sortResultsForDisplay(relevantFlat.value, library.searchSortMode, library.searchKeyword, itemSortAccessors),
);
const sortedOtherFlat = computed(() =>
  sortResultsForDisplay(otherFlat.value, library.searchSortMode, library.searchKeyword, itemSortAccessors),
);

/** `.result-row` 的 min-height；标签折行、换源按钮那些多出来的高度由逐行测量兜 */
const RESULT_ROW_ESTIMATE = 88;

const {
  listRef: groupListRef,
  rows: windowedGroups,
  padTop: groupPadTop,
  padBottom: groupPadBottom,
  active: groupVirtualized,
  scrollToKey: groupScrollToKey,
} = useMeasuredRows(sortedRelevantGroups, { keyOf: (group) => group.key, estimate: RESULT_ROW_ESTIMATE });

const {
  listRef: otherGroupListRef,
  rows: windowedOtherGroups,
  padTop: otherGroupPadTop,
  padBottom: otherGroupPadBottom,
  active: otherGroupVirtualized,
  scrollToKey: otherGroupScrollToKey,
} = useMeasuredRows(sortedOtherGroups, { keyOf: (group) => group.key, estimate: RESULT_ROW_ESTIMATE });

const {
  listRef: flatListRef,
  rows: windowedFlat,
  padTop: flatPadTop,
  padBottom: flatPadBottom,
  active: flatVirtualized,
  scrollToKey: flatScrollToKey,
} = useMeasuredRows(sortedRelevantFlat, { keyOf: (item) => item.id, estimate: RESULT_ROW_ESTIMATE });

const {
  listRef: otherFlatListRef,
  rows: windowedOtherFlat,
  padTop: otherFlatPadTop,
  padBottom: otherFlatPadBottom,
  active: otherFlatVirtualized,
  scrollToKey: otherFlatScrollToKey,
} = useMeasuredRows(sortedOtherFlat, { keyOf: (item) => item.id, estimate: RESULT_ROW_ESTIMATE });

/* S3：同词同排序下后台追加结果时钉住首张可见卡片，用户换词/换排序/换筛选按新列表定位 */
const searchResultContext = computed(() =>
  [
    library.searchKeyword,
    library.searchSortMode,
    library.searchViewMode,
    library.searchPlayableOnly ? '1' : '0',
    library.searchScope,
    library.searchSelectedSourceIds.join(','),
  ].join('|'),
);
type SearchListApi = { listRef: typeof groupListRef; scrollToKey: (key: string, top: number) => boolean };
type SearchAnchor = { key: string; offset: number; api: SearchListApi };
const resultLists: SearchListApi[] = [
  { listRef: groupListRef, scrollToKey: groupScrollToKey },
  { listRef: otherGroupListRef, scrollToKey: otherGroupScrollToKey },
  { listRef: flatListRef, scrollToKey: flatScrollToKey },
  { listRef: otherFlatListRef, scrollToKey: otherFlatScrollToKey },
];
let pendingAnchor: SearchAnchor | null = null;
let lastAnchorContext = searchResultContext.value;

function searchVisibleTop(): number {
  const head = document.querySelector('.search-head');
  return head ? Math.max(0, head.getBoundingClientRect().bottom) : 0;
}

function captureSearchAnchor(): SearchAnchor | null {
  const visibleTop = searchVisibleTop();
  const rows = document.querySelectorAll<HTMLElement>('.search-page .result-list > [data-vrow]');
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= visibleTop + 1 || rect.top >= window.innerHeight) continue;
    const key = row.dataset.vrow;
    const api = resultLists.find((entry) => entry.listRef.value === row.parentElement);
    if (key && api) return { key, offset: rect.top - visibleTop, api };
  }
  return null;
}

watch(
  () => [
    searchResultContext.value,
    sortedRelevantGroups.value,
    sortedOtherGroups.value,
    sortedRelevantFlat.value,
    sortedOtherFlat.value,
  ] as const,
  ([context]) => {
    if (context !== lastAnchorContext) {
      lastAnchorContext = context;
      pendingAnchor = null;
      return;
    }
    if (pendingAnchor) return;
    const anchor = captureSearchAnchor();
    if (!anchor) return;
    pendingAnchor = anchor;
    void nextTick(() => {
      if (pendingAnchor !== anchor) return;
      pendingAnchor = null;
      anchor.api.scrollToKey(anchor.key, searchVisibleTop() + anchor.offset);
    });
  },
  { flush: 'pre' },
);

/** 补搜/重试那一趟也在 `canStop` 范围内：主搜早已收口，用户同样会想「就停在这儿」 */
const canStop = computed(
  () => isSearching.value || library.searchRetrying || library.searchAutoSkipped,
);

function stopSearch(): void {
  library.stopSearch();
  if (library.searchSkippedIds.length > 0) {
    toast.info(
      `已停止，保留 ${library.searchResults.length} 条结果 · 还有 ${library.searchSkippedIds.length} 个源没搜`,
    );
  } else {
    toast.info('已停止搜索');
  }
}
</script>

<template>
  <main class="search-page" data-route="search">
    <header class="search-head">
      <div class="search-head__bar">
        <SearchBar
          ref="searchBarRef"
          v-model="keyword"
          placeholder="搜索片名、演员…"
          :suggestions="suggestions"
          @search="submitSearch"
          @select-suggestion="selectSuggestion"
          @delete-suggestion="deleteSuggestion"
        />
        <button class="search-cancel" type="button" @click="goBack">返回</button>
      </div>

      <div class="scope-row">
        <div class="scope-row__scroll" aria-label="搜索范围">
          <button
            v-for="scope in scopeOptions"
            :key="scope.value"
            class="scope-chip"
            :class="{ 'scope-chip--active': library.searchScope === scope.value }"
            type="button"
            :aria-pressed="library.searchScope === scope.value"
            @click="applyScope(scope.value)"
          >
            {{ scope.label }}<span v-if="scope.value === 'selected' && selectedSourceCount > 0" class="scope-chip__count">{{ selectedSourceCount }}</span>
          </button>
        </div>
      </div>

      <OfflineBanner v-if="isOffline" />
    </header>

    <div class="search-body" data-scroll="page">
      <!--
        SE-02 批次 F：本地片库分区。放在远程那一屏之前，且远程报错/空结果时照样在——
        「网上没搜到」和「你硬盘里有」是两件事，后者不该被前者的界面吃掉。
      -->
      <section v-if="showLocalSection" class="search-section search-local">
        <div class="section-head">
          <h2 class="section-title">本地片库</h2>
          <span class="search-count">
            {{ localWorks.length }} 部<template v-if="localWorksHasMore"> · 还有更多</template>
          </span>
        </div>
        <ul class="local-work-list">
          <li v-for="work in localWorks" :key="work.workId">
            <button
              class="local-work"
              type="button"
              :aria-label="`在本地片库中打开 ${work.title}`"
              @click="openLocalWork(work)"
            >
              <span class="local-work__title truncate-1">{{ work.title }}</span>
              <span class="local-work__facts">
                <span>{{ work.fileCount }} 个视频</span>
                <span v-if="work.mediaKind">{{ MEDIA_TYPE_LABELS[work.mediaKind] }}</span>
                <span v-if="work.year">{{ work.year }}</span>
                <span v-if="work.episodeCount !== null">{{ work.episodeCount }} 集</span>
                <span v-if="work.hasSubtitle">有字幕</span>
              </span>
            </button>
          </li>
        </ul>
        <!-- 每条披露各占一行：合并成一句就说不清是哪一半不可信 -->
        <p v-for="note in localWorkNotes" :key="note" class="search-expanded-note" role="status">{{ note }}</p>
      </section>

      <!-- 初始：搜索历史 -->
      <template v-if="showInitial">
        <section v-if="history.length > 0" class="search-section">
          <div class="section-head">
            <h2 class="section-title">搜索历史</h2>
            <button class="section-head__action" type="button" @click="clearHistory">清空</button>
          </div>
          <ul class="history-chips">
            <li v-for="word in history" :key="word" class="history-chip">
              <button class="history-chip__main" type="button" @click="chooseHistory(word)">
                <svg class="history-chip__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="8.4" />
                  <path d="M12 7.6V12l3 2" />
                </svg>
                <span class="truncate-1">{{ word }}</span>
              </button>
              <button
                class="history-chip__remove"
                type="button"
                :aria-label="`删除历史 ${word}`"
                @click="removeHistory(word)"
              >
                <IconClose :size="12" />
              </button>
            </li>
          </ul>
        </section>

        <section v-else class="search-suggest">
          <p class="search-suggest__title">热门搜索</p>
          <div class="search-suggest__chips">
            <button
              v-for="word in hotSearchTags"
              :key="word"
              class="suggest-chip suggest-chip--hot"
              type="button"
              @click="chooseHistory(word)"
            >
              <svg class="suggest-chip__fire" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 2c-1 4-4 6-4 10a4 4 0 0 0 8 0c0-4-3-6-4-10z" />
              </svg>
              {{ word }}
            </button>
          </div>
          <p class="search-suggest__hint">试试搜索片名、演员或年份</p>
        </section>
      </template>

      <!-- 搜索中：骨架行，避免空白等待 -->
      <div v-else-if="isSearching && !hasResults" class="search-loading" role="status">
        <span class="sr-only">正在搜索…</span>
        <ul class="result-list" aria-hidden="true">
          <li v-for="n in 3" :key="`sk-${n}`" class="skeleton-row">
            <span class="skeleton skeleton-row__poster" />
            <span class="skeleton-row__lines">
              <span class="skeleton skeleton-row__line" style="width: 62%" />
              <span class="skeleton skeleton-row__line skeleton-row__line--short" style="width: 40%" />
            </span>
          </li>
        </ul>
        <!-- SE-STOP：一条结果都没上屏的那 10 秒最想收手，可原先这儿只有「取消」（等于退出页面） -->
        <button class="search-stop" type="button" @click="stopSearch">停止搜索，保留已出结果</button>
      </div>

      <!-- 错误 -->
      <template v-else-if="showError">
        <ErrorState
          :error="library.error ?? { code: 'E_UNKNOWN', message: '搜索失败', detail: null, retryable: true, httpStatus: null }"
          back-text="返回"
          @retry="retry"
          @back="goBack"
        />
        <!-- OPT-13：全源失败是「抛错」返回的，此前错误态没有任何覆盖缺口披露，
             用户看不到「还有 N 个源根本没试」，也没有对应的下一步动作 -->
        <SearchSkippedDisclosure
          :candidates="library.searchCandidates"
          :skipped-count="library.searchSkippedIds.length"
          :auto-running="library.searchAutoSkipped"
          :stopped="library.searchStopped"
          :retrying="library.searchRetrying"
          :busy="isSearching"
          @continue="continueSkipped"
        />
      </template>

      <!-- S2：仅看可播把已有结果全部筛掉——恢复结果而不是重搜 -->
      <template v-else-if="showFilteredEmpty">
        <EmptyState
          variant="search"
          title="当前筛选下没有可播结果"
          :description="`共搜到 ${library.searchGroups.length} 部作品（${library.searchResultsAll.length} 条结果），但都被「仅看可播」过滤了；清除筛选即可查看。`"
          action-text="清除筛选"
          @action="clearPlayableOnly"
        />
      </template>

      <!-- 空结果 -->
      <template v-else-if="showEmpty">
        <EmptyState
          :variant="zeroCandidates ? 'search' : 'aperture'"
          :title="emptyTitle"
          :description="emptyDescription"
          :action-text="zeroCandidates ? '仍要搜索全部源' : '返回'"
          @action="zeroCandidates ? forceSearch() : goBack()"
        >
          <!-- C-12：尾词建议芯片（最多 3 个；算不出就不显示） -->
          <div v-if="library.searchTailSuggestions.length > 0" class="search-tail-chips">
            <p class="search-tail-chips__label">换个说法试试</p>
            <div class="search-tail-chips__row">
              <button
                v-for="tail in library.searchTailSuggestions"
                :key="tail"
                class="suggest-chip"
                type="button"
                @click="searchWithTail(tail)"
              >
                {{ tail }}
              </button>
            </div>
            <p class="search-tail-chips__hint">建议来自「去掉尾字重试」——中文搜索最后一字打错概率最高</p>
          </div>
        </EmptyState>
        <!-- CHG-15：0 源参与时给出诊断与去路；失败明细在空结果下也要可查 -->
        <button
          v-if="zeroCandidates"
          class="search-diagnose"
          type="button"
          @click="openSourceManage"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="8.4" />
            <path d="M12 8v5M12 16.2v.2" />
          </svg>
          被跳过的源有 {{ library.searchFilteredOut }} 个，打开源管理检查
        </button>
        <!-- P2-9 / OPT-04：失败源汇总（空结果下同样可展开明细 / 只重试失败源） -->
        <SearchFailurePanel
          v-else-if="library.searchFailed.length > 0"
          class="search-failed-panel"
          :failures="library.searchFailed"
          :name-of="sourceName"
          :retrying="library.searchRetrying"
          :busy="isSearching"
          @retry="retryFailed"
        />
        <!-- SO-02 / F5：全局截止未搜索源披露（已抽成组件，结果态同样会渲染） -->
        <SearchSkippedDisclosure
          :candidates="library.searchCandidates"
          :skipped-count="library.searchSkippedIds.length"
          :auto-running="library.searchAutoSkipped"
          :stopped="library.searchStopped"
          :retrying="library.searchRetrying"
          :busy="isSearching"
          @continue="continueSkipped"
        />
      </template>

      <!-- 结果 -->
      <template v-else-if="hasResults">
        <div v-if="isOffline" class="search-offline-hint">离线，仅搜索本地缓存</div>

        <section
          v-if="shareCodeChoices.length > 0"
          class="search-section share-code-choices"
          role="region"
          aria-label="请选择口令对应的作品"
        >
          <div class="section-head">
            <h2 class="section-title">请选择口令对应的作品</h2>
          </div>
          <p class="field__hint">搜索到多个同名候选，请先确认年份或季数，再继续播放。</p>
          <ul class="history-chips">
            <li v-for="choice in shareCodeChoices" :key="choice.key" class="history-chip">
              <button class="history-chip__main" type="button" @click="chooseShareCodeChoice(choice)">
                <span class="truncate-1">
                  {{ choice.title }}
                  <template v-if="choice.year">（{{ choice.year }}）</template>
                  <template v-else>（年份未知）</template>
                  <template v-if="choice.season !== null"> · 第 {{ choice.season }} 季</template>
                </span>
              </button>
            </li>
          </ul>
          <button class="btn btn--ghost btn--sm" type="button" @click="cancelShareCodePrompt">取消</button>
        </section>

        <!-- OPT-04：失败源汇总置顶，明细默认折叠；重试只重跑失败源 -->
        <SearchFailurePanel
          v-if="library.searchFailed.length > 0"
          class="search-failed-panel"
          :failures="library.searchFailed"
          :name-of="sourceName"
          :retrying="library.searchRetrying"
          :busy="isSearching"
          @retry="retryFailed"
        />

        <!-- F5：有结果时也要披露「剩余源未搜索」——此前该提示只挂在空结果分支，
             实测候选 133 个、实际只扇出 18~31 个源，用户完全看不到覆盖缺口 -->
        <SearchSkippedDisclosure
          :candidates="library.searchCandidates"
          :skipped-count="library.searchSkippedIds.length"
          :auto-running="library.searchAutoSkipped"
          :stopped="library.searchStopped"
          :retrying="library.searchRetrying"
          :busy="isSearching"
          @continue="continueSkipped"
        />

        <!-- OPT-21：本地缓存的覆盖缺口与远程覆盖缺口是两件事，并排放在一起各自说清 -->
        <div v-if="localScanNote" class="search-expanded-note" role="status">{{ localScanNote }}</div>

        <!-- SO-ALIAS：原词 0 结果、由查询扩展救回的来源标注（不藏着掖着，也不打断结果浏览） -->
        <div v-if="library.searchExpandedNote" class="search-expanded-note" role="status">
          原词没搜到，已按「{{ library.searchExpandedNote }}」扩展查找
        </div>

        <!-- P2-8：整屏只有拆词沾边的命中时先把话说清楚，别让用户把噪声当成结果 -->
        <div v-if="noDirectMatch" class="search-no-direct" role="status">
          <p class="search-no-direct__title">没有与「{{ library.searchKeyword }}」直接匹配的片名</p>
          <p class="search-no-direct__desc">
            这 {{ library.searchGroups.length }} 部都只是按关键词拆词后沾边凑出来的，未必有你要找的那一部。
          </p>
          <div v-if="noDirectSuggestions.length > 0" class="search-tail-chips">
            <p class="search-tail-chips__label">换个说法试试</p>
            <div class="search-tail-chips__row">
              <button
                v-for="tail in noDirectSuggestions"
                :key="tail"
                class="suggest-chip"
                type="button"
                @click="searchWithTail(tail)"
              >
                {{ tail }}
              </button>
            </div>
          </div>
        </div>

        <section class="search-section">
          <div class="section-head">
            <h2 class="section-title">搜索结果</h2>
            <div class="section-head__tools">
              <span class="search-count">
                <template v-if="library.searchViewMode === 'grouped'">
                  <template v-if="directGroupCount > 0">
                    {{ directGroupCount }} 部<template v-if="weakGroupCount > 0"> · 另有 {{ weakGroupCount }} 部仅沾边</template>
                  </template>
                  <template v-else>{{ library.searchGroups.length }} 部沾边候选</template>
                  · 来源 {{ library.searchResultsAll.length }} 条
                </template>
                <template v-else-if="directItemCount > 0">{{ directItemCount }} 条</template>
                <template v-else>{{ library.searchResults.length }} 条沾边候选</template>
              </span>
              <div class="sort-picker">
                <button
                  class="sort-picker__btn"
                  :class="{ 'sort-picker__btn--active': !sortIsDefault }"
                  type="button"
                  aria-haspopup="true"
                  :aria-expanded="sortOpen"
                  aria-label="结果排序方式"
                  @click="sortOpen = !sortOpen"
                >
                  {{ sortLabel }}
                  <IconChevron :size="12" class="sort-picker__arrow" :class="{ 'sort-picker__arrow--open': sortOpen }" />
                </button>
                <button
                  v-if="sortOpen"
                  class="sort-picker__scrim"
                  type="button"
                  aria-label="关闭排序菜单"
                  @click="sortOpen = false"
                />
                <ul v-if="sortOpen" class="sort-picker__menu" role="menu">
                  <li v-for="option in SORT_OPTIONS" :key="option.value">
                    <button
                      class="sort-picker__item"
                      :class="{ 'sort-picker__item--checked': library.searchSortMode === option.value }"
                      type="button"
                      role="menuitemradio"
                      :aria-checked="library.searchSortMode === option.value"
                      @click="applySort(option.value)"
                    >
                      {{ option.label }}
                    </button>
                  </li>
                </ul>
              </div>
              <button
                class="view-toggle"
                type="button"
                :aria-label="`切换到${viewToggleLabel}视图`"
                @click="toggleViewMode"
              >
                <svg v-if="library.searchViewMode === 'grouped'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
                  <rect x="4" y="4" width="6.5" height="6.5" rx="1.6" />
                  <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6" />
                  <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6" />
                  <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6" />
                </svg>
                <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                  <path d="M4 6.5h16M4 12h16M4 17.5h16" />
                </svg>
                {{ viewToggleLabel }}
              </button>
              <button
                class="playable-toggle"
                :class="{ 'playable-toggle--active': library.searchPlayableOnly }"
                type="button"
                :aria-pressed="library.searchPlayableOnly"
                @click="togglePlayableOnly"
              >
                仅看可播
              </button>
            </div>
          </div>

          <!-- 聚合视图：同片跨源归并，点行进详情换源 -->
          <template v-if="library.searchViewMode === 'grouped'">
            <ul
              ref="groupListRef"
              class="result-list"
              :style="{ paddingTop: `${groupPadTop}px`, paddingBottom: `${groupPadBottom}px` }"
            >
              <li
                v-for="(group, i) in windowedGroups"
                :key="group.key"
                :data-vrow="group.key"
                v-reveal="groupVirtualized ? null : i"
              >
                <button class="result-row" type="button" @click="openDetail(group.items[0]!)">
                  <span class="result-row__poster">
                    <PosterImage
                      :src="group.items[0]!.posterUrl"
                      :alt="group.title"
                      :fallback-title="group.title"
                      :source-id="group.items[0]!.sourceId"
                      :width-px="IMG_W_INLINE"
                    />
                  </span>
                  <span class="result-row__body">
                    <span class="result-row__title">
                      {{ group.title }}
                      <span
                        v-if="playabilityStatus(group.items[0]!.id) !== 'unknown'"
                        class="play-dot"
                        :class="playabilityDotClass(playabilityStatus(group.items[0]!.id))"
                        :aria-label="playabilityLabel(playabilityStatus(group.items[0]!.id))"
                      />
                    </span>
                    <span class="result-row__meta">
                      <span
                        v-if="groupQualityText(group)"
                        :class="['quality-chip', groupQualityClass(group)]"
                      >{{ groupQualityText(group) }}</span>
                      <span class="relevance-tag" :data-score="groupBadge(group).score" aria-hidden="true">{{ groupBadge(group).label }}</span>
                      {{ groupMeta(group) }}
                      <span v-if="group.items[0]!.tags.length > 0" class="item-tags">
                        <span v-for="tag in group.items[0]!.tags.slice(0, 3)" :key="tag" class="item-tag">{{ tag }}</span>
                      </span>
                      <span v-if="group.items[0]!.episodeCount" class="item-ep-count">
                        {{ group.items[0]!.episodeCount >= 100 ? '连载中' : `全${group.items[0]!.episodeCount}集` }}
                      </span>
                      <button
                        v-if="group.items.length > 1"
                        class="source-count-btn"
                        type="button"
                        @click.stop="openSourcePicker(group)"
                      >
                        切换
                        <IconChevron :size="12" class="source-count-btn__arrow" />
                      </button>
                    </span>
                  </span>
                  <span class="result-row__tail">
                    <span
                      v-if="ratingText(group.items[0])"
                      class="rating-tag"
                      :aria-label="`评分 ${ratingText(group.items[0])}`"
                    >
                      {{ ratingText(group.items[0]) }}
                    </span>
                    <IconChevron :size="16" class="result-row__chevron" />
                  </span>
                </button>
              </li>
            </ul>

            <!-- P0-4：相关度 0 的结果折叠 -->
            <div v-if="otherGroups.length > 0" class="other-groups-section">
              <button class="other-groups-toggle" type="button" @click="toggleOtherGroups">
                其它匹配（{{ otherGroups.length }}）
                <IconChevron :size="14" class="other-groups-toggle__arrow" :class="{ 'other-groups-toggle__arrow--open': otherGroupsExpanded }" />
              </button>
              <ul
                v-if="otherGroupsExpanded"
                ref="otherGroupListRef"
                class="result-list result-list--muted"
                :style="{ paddingTop: `${otherGroupPadTop}px`, paddingBottom: `${otherGroupPadBottom}px` }"
              >
                <li
                  v-for="(group, i) in windowedOtherGroups"
                  :key="group.key"
                  :data-vrow="group.key"
                  v-reveal="otherGroupVirtualized ? null : i"
                >
                  <button class="result-row" type="button" @click="openDetail(group.items[0]!)">
                    <span class="result-row__poster">
                      <PosterImage
                        :src="group.items[0]!.posterUrl"
                        :alt="group.title"
                        :fallback-title="group.title"
                        :source-id="group.items[0]!.sourceId"
                        :width-px="IMG_W_INLINE"
                      />
                    </span>
                    <span class="result-row__body">
                      <span class="result-row__title">
                        {{ group.title }}
                        <span
                          v-if="playabilityStatus(group.items[0]!.id) !== 'unknown'"
                          class="play-dot"
                          :class="playabilityDotClass(playabilityStatus(group.items[0]!.id))"
                        />
                      </span>
                      <span class="result-row__meta">
                        <span
                          v-if="groupQualityText(group)"
                          :class="['quality-chip', groupQualityClass(group)]"
                        >{{ groupQualityText(group) }}</span>
                        {{ groupMeta(group) }}
                        <button
                          v-if="group.items.length > 1"
                          class="source-count-btn"
                          type="button"
                          @click.stop="openSourcePicker(group)"
                        >
                          切换
                          <IconChevron :size="12" class="source-count-btn__arrow" />
                        </button>
                      </span>
                    </span>
                    <span class="result-row__tail">
                      <IconChevron :size="16" class="result-row__chevron" />
                    </span>
                  </button>
                </li>
              </ul>
            </div>
          </template>

          <!-- 平铺视图：按相关度分流，无关项折叠 -->
          <template v-else>
            <ul
              ref="flatListRef"
              class="result-list"
              :style="{ paddingTop: `${flatPadTop}px`, paddingBottom: `${flatPadBottom}px` }"
            >
              <li
                v-for="(item, i) in windowedFlat"
                :key="item.id"
                :data-vrow="item.id"
                v-reveal="flatVirtualized ? null : i"
              >
                <button class="result-row" type="button" @click="openDetail(item)">
                  <span class="result-row__poster">
                    <PosterImage
                      :src="item.posterUrl"
                      :alt="item.title"
                      :fallback-title="item.title"
                      :source-id="item.sourceId"
                      :width-px="IMG_W_INLINE"
                    />
                  </span>
                  <span class="result-row__body">
                    <span class="result-row__title">
                      {{ item.title }}
                      <span
                        v-if="playabilityStatus(item.id) !== 'unknown'"
                        class="play-dot"
                        :class="playabilityDotClass(playabilityStatus(item.id))"
                      />
                    </span>
                    <span class="result-row__meta">
                      <span
                        v-if="qualityChipText(item)"
                        :class="['quality-chip', qualityChipClass(item)]"
                      >{{ qualityChipText(item) }}</span>
                      <span class="relevance-tag" :data-score="itemBadge(item).score" aria-hidden="true">{{ itemBadge(item).label }}</span>
                      {{ itemMeta(item) }}
                      <span v-if="item.tags.length > 0" class="item-tags">
                        <span v-for="tag in item.tags.slice(0, 3)" :key="tag" class="item-tag">{{ tag }}</span>
                      </span>
                    </span>
                  </span>
                  <span class="result-row__tail">
                    <span v-if="ratingText(item)" class="rating-tag" :aria-label="`评分 ${ratingText(item)}`">
                      {{ ratingText(item) }}
                    </span>
                    <IconChevron :size="16" class="result-row__chevron" />
                  </span>
                </button>
              </li>
            </ul>

            <div v-if="otherFlat.length > 0" class="other-groups-section">
              <button class="other-groups-toggle" type="button" @click="toggleOtherFlat">
                其它匹配（{{ otherFlat.length }}）
                <IconChevron :size="14" class="other-groups-toggle__arrow" :class="{ 'other-groups-toggle__arrow--open': otherFlatExpanded }" />
              </button>
              <ul
                v-if="otherFlatExpanded"
                ref="otherFlatListRef"
                class="result-list result-list--muted"
                :style="{ paddingTop: `${otherFlatPadTop}px`, paddingBottom: `${otherFlatPadBottom}px` }"
              >
                <li
                  v-for="(item, i) in windowedOtherFlat"
                  :key="item.id"
                  :data-vrow="item.id"
                  v-reveal="otherFlatVirtualized ? null : i"
                >
                  <button class="result-row" type="button" @click="openDetail(item)">
                    <span class="result-row__poster">
                      <PosterImage
                        :src="item.posterUrl"
                        :alt="item.title"
                        :fallback-title="item.title"
                        :source-id="item.sourceId"
                        :width-px="IMG_W_INLINE"
                      />
                    </span>
                    <span class="result-row__body">
                      <span class="result-row__title">
                        {{ item.title }}
                        <span
                          v-if="playabilityStatus(item.id) !== 'unknown'"
                          class="play-dot"
                          :class="playabilityDotClass(playabilityStatus(item.id))"
                        />
                      </span>
                      <span class="result-row__meta">
                        <span
                          v-if="qualityChipText(item)"
                          :class="['quality-chip', qualityChipClass(item)]"
                        >{{ qualityChipText(item) }}</span>
                        {{ itemMeta(item) }}
                      </span>
                    </span>
                    <span class="result-row__tail">
                      <IconChevron :size="16" class="result-row__chevron" />
                    </span>
                  </button>
                </li>
              </ul>
            </div>
          </template>
        </section>

        <div v-if="canStop" class="search-progress" role="status">
          <LoadingSpinner :size="16" />
          <span class="search-progress__text">
            <template v-if="isSearching">
              仍在搜索其它源{{
                library.searchProgress ? `（${library.searchProgress.done}/${library.searchProgress.total}）` : '…'
              }}
              · 约 {{ searchWindowSec }} 秒内收口
            </template>
            <template v-else>还在搜剩余的源，可随时停止</template>
          </span>
          <!-- SE-STOP：就停在这儿——已出的结果留着，没搜的源交给下方「继续搜索剩余」 -->
          <button class="search-progress__stop" type="button" @click="stopSearch">停止</button>
        </div>
      </template>
    </div>

    <!-- 功能扩展-7：组内换源弹层 -->
    <SourceSwitchSheet
      v-model="sourcePickerOpen"
      :title="sourcePickerGroup?.title ?? '选择来源'"
      :candidates="sourcePickerCandidates"
      :can-search-more="false"
      @select="pickSource"
    />

    <!-- SO-04：选定源多选弹层 -->
    <Teleport to="body">
      <Transition name="sheet-fade">
        <div v-if="sourceSelectOpen" class="source-select-sheet" @click.self="sourceSelectOpen = false">
          <div class="source-select-sheet__panel">
            <div class="source-select-sheet__head">
              <h3 class="source-select-sheet__title">选定搜索源</h3>
              <button class="source-select-sheet__close" type="button" @click="sourceSelectOpen = false">
                <IconClose />
              </button>
            </div>
            <div class="source-select-sheet__actions">
              <button class="btn btn--ghost btn--sm" type="button" @click="sourceSelectIds = sources.enabledSources.map(s => s.id)">全选</button>
              <button class="btn btn--ghost btn--sm" type="button" @click="sourceSelectIds = []">清空</button>
            </div>
            <ul class="source-select-sheet__list">
              <li
                v-for="source in sources.enabledSources"
                :key="source.id"
                class="source-select-sheet__item"
                :class="{ 'source-select-sheet__item--checked': sourceSelectIds.includes(source.id) }"
                @click="toggleSourceId(source.id)"
              >
                <span class="source-select-sheet__check">
                  <svg v-if="sourceSelectIds.includes(source.id)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </span>
                <span class="source-select-sheet__name">{{ source.name }}</span>
                <span class="source-select-sheet__type">{{ source.type }}</span>
              </li>
            </ul>
            <div class="source-select-sheet__footer">
              <button class="btn btn--primary" type="button" :disabled="sourceSelectIds.length === 0" @click="confirmSourceSelect">
                搜索选定的 {{ sourceSelectIds.length }} 个源
              </button>
            </div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </main>
</template>

<style scoped>
.search-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background-color: var(--color-bg-base);
}

/* ---------- 顶部：搜索框 + 取消 + 范围筛选（吸顶） ---------- */
.search-head {
  position: sticky;
  top: 0;
  z-index: var(--z-header);
  flex: 0 0 auto;
  padding-top: var(--safe-top);
  background-color: var(--color-bg-base);
}

/* 内容滚到顶部时的软过渡，避免硬切 */
.search-head::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -10px;
  height: 10px;
  background: linear-gradient(180deg, var(--color-bg-base) 0%, transparent 100%);
  pointer-events: none;
}

.search-head__bar {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) var(--layout-page-padding-x);
}

.search-head__bar :deep(.search-bar) {
  flex: 1 1 auto;
  min-width: 0;
}

.search-cancel {
  flex: 0 0 auto;
  min-height: 44px;
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  font: var(--text-label-strong);
  color: var(--color-brand-text);
  transition: var(--transition-color);
}

.search-cancel:active {
  color: var(--color-brand-strong);
}

.scope-row {
  display: flex;
  padding: 0 var(--layout-page-padding-x) var(--space-2);
}

.scope-row__scroll {
  display: flex;
  flex: 1 1 auto;
  gap: var(--space-2);
  overflow-x: auto;
  margin: 0 calc(var(--layout-page-padding-x) * -1);
  padding: 0 var(--layout-page-padding-x);
  scrollbar-width: none;
}

.scope-row__scroll::-webkit-scrollbar {
  display: none;
}

.scope-chip {
  position: relative;
  flex: 0 0 auto;
  height: 34px;
  padding: 0 14px;
  border-radius: var(--radius-full);
  border: 1px solid var(--color-border);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--font-weight-medium) 13px / 18px var(--font-family-base);
  transition: var(--transition-color), border-color var(--duration-fast) var(--ease-standard);
}

/* 视觉 34，命中区补到 44 */
.scope-chip::after {
  content: '';
  position: absolute;
  inset: -5px 0;
}

.scope-chip:active {
  background-color: var(--color-bg-pressed);
}

.scope-chip--active {
  background-color: var(--color-brand-soft);
  border-color: rgba(240, 168, 46, 0.42);
  color: var(--color-brand-text);
  font-weight: 600;
}

.search-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-1) var(--layout-page-padding-x) calc(var(--space-6) + var(--safe-bottom));
}

/* ---------- 区块标题 ---------- */
.search-section + .search-section {
  margin-top: var(--space-5);
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin: var(--space-4) 0 var(--space-3);
}

.section-head__tools {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.section-head__action {
  position: relative;
  min-height: 32px;
  padding: 0 var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  transition: var(--transition-color);
}

.section-head__action::after {
  content: '';
  position: absolute;
  inset: -6px;
}

.section-head__action:active {
  color: var(--color-text-primary);
}

.search-count {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.view-toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--text-caption);
  transition: var(--transition-color);
}

.view-toggle svg {
  width: 14px;
  height: 14px;
}

.view-toggle::after {
  content: '';
  position: absolute;
  inset: -7px;
}

.view-toggle:active {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

/* ---------- SE-SORT：排序菜单（贴在工具行里，不新开一屏） ---------- */

.sort-picker {
  position: relative;
  display: inline-flex;
}

.sort-picker__btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 30px;
  padding: 0 9px;
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--text-caption);
  white-space: nowrap;
  transition: var(--transition-color);
}

.sort-picker__btn::after {
  content: '';
  position: absolute;
  inset: -7px;
}

.sort-picker__btn:active {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

.sort-picker__btn--active {
  border-color: var(--color-brand);
  color: var(--color-brand-text);
}

.sort-picker__arrow {
  width: 12px;
  height: 12px;
  transform: rotate(90deg);
  transition: transform var(--duration-fast);
}

.sort-picker__arrow--open {
  transform: rotate(270deg);
}

.sort-picker__scrim {
  position: fixed;
  inset: 0;
  z-index: 20;
  border: none;
  background: none;
}

.sort-picker__menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 21;
  min-width: 148px;
  margin: 0;
  padding: var(--space-1) 0;
  list-style: none;
  border-radius: var(--radius-md);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  box-shadow: var(--shadow-lg, 0 10px 28px rgba(0, 0, 0, 0.18));
}

.sort-picker__item {
  display: block;
  width: 100%;
  padding: 9px var(--space-3);
  background: none;
  border: none;
  text-align: left;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.sort-picker__item:active {
  background-color: var(--color-bg-pressed);
}

.sort-picker__item--checked {
  color: var(--color-brand-text);
  font-weight: var(--font-weight-semibold, 600);
}

/* ---------- 搜索历史 / 建议 ---------- */
.history-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.history-chip {
  display: inline-flex;
  align-items: stretch;
  max-width: 100%;
  height: 40px;
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
}

.history-chip__main {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  padding: 0 var(--space-1) 0 var(--space-3);
  color: var(--color-text-primary);
  font: var(--text-label);
}

.history-chip__main::after {
  content: '';
  position: absolute;
  inset: -2px 0;
}

.history-chip__main:active {
  color: var(--color-brand-text);
}

.history-chip__icon {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
}

.history-chip__remove {
  position: relative;
  flex: 0 0 auto;
  width: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 0 var(--radius-full) var(--radius-full) 0;
  color: var(--color-text-tertiary);
  transition: var(--transition-color);
}

.history-chip__remove::after {
  content: '';
  position: absolute;
  inset: -2px;
}

.history-chip__remove:active {
  color: var(--color-text-primary);
  background-color: var(--color-overlay-press);
}

.search-suggest {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-6) 0;
}

.search-suggest__title {
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

.search-suggest__chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.suggest-chip {
  position: relative;
  height: 40px;
  padding: 0 var(--space-4);
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--text-label);
  transition: var(--transition-color);
}

.suggest-chip::after {
  content: '';
  position: absolute;
  inset: -2px 0;
}

.suggest-chip:active {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

/* OPT-07：热门搜索标签 */
.suggest-chip--hot {
  background-color: var(--color-warning-soft);
  border-color: rgba(251, 191, 36, 0.22);
  color: var(--color-warning);
}

.suggest-chip--hot:active {
  background-color: rgba(251, 191, 36, 0.22);
}

.suggest-chip__fire {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
}

.search-suggest__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  padding-top: var(--space-1);
}

/* ---------- 加载骨架 / 结果列表 ---------- */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.search-loading {
  padding-top: var(--space-2);
}

/* ---------- SE-02 批次 F：本地片库分区 ---------- */
.local-work-list {
  display: flex;
  flex-direction: column;
  /* 行按压反馈铺满整屏宽，与 .result-list 同一形态 */
  margin: 0 calc(var(--layout-page-padding-x) * -1);
}

.local-work {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 100%;
  min-height: 44px;
  padding: 10px var(--layout-page-padding-x);
  text-align: left;
  background: none;
  border: 0;
  border-bottom: 1px solid var(--border-default);
  color: inherit;
  transition: background-color var(--transition-color);
}

.local-work:active {
  background-color: var(--color-overlay-press);
}

.local-work__title {
  font-size: var(--font-size-14);
  color: var(--color-text-primary);
}

.local-work__facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: var(--text-caption);
  color: var(--color-text-tertiary);
}

.result-list {
  display: flex;
  flex-direction: column;
  /* 行按压反馈铺满整屏宽 */
  margin: 0 calc(var(--layout-page-padding-x) * -1);
}

/* E1 结果显影：stagger + blur-up 入场（IO 仅首次 reveal） */
.result-list > li[data-reveal] {
  opacity: 0;
  transform: translateY(12px);
  filter: blur(6px);
  transition: opacity 200ms var(--ease-decelerate) var(--rv-delay, 0ms),
    transform 200ms var(--ease-decelerate) var(--rv-delay, 0ms),
    filter 200ms var(--ease-decelerate) var(--rv-delay, 0ms);
}

.result-list > li[data-reveal='in'] {
  opacity: 1;
  transform: none;
  filter: none;
}

.skeleton-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 10px var(--layout-page-padding-x);
}

.skeleton-row__poster {
  flex: 0 0 auto;
  width: 46px;
  height: 69px;
  border-radius: 9px;
}

.skeleton-row__lines {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.skeleton-row__line {
  height: 12px;
  border-radius: var(--radius-sm);
}

.skeleton-row__line--short {
  height: 10px;
}

.result-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  min-height: 88px;
  padding: 10px var(--layout-page-padding-x);
  text-align: left;
  transition: background-color var(--duration-fast) var(--ease-standard);
}

.result-row:active {
  background-color: var(--color-bg-pressed);
}

.result-row__poster {
  flex: 0 0 auto;
  width: 46px;
  border-radius: 9px;
  overflow: hidden;
}

.result-row__poster :deep(.poster-image) {
  border-radius: 9px;
}

.result-row__body {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.result-row__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--font-weight-semibold) 14.5px / 1.35 var(--font-family-base);
  letter-spacing: var(--letter-spacing-tight);
  color: var(--color-text-primary);
}

.result-row__meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.result-row__tail {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--color-text-tertiary);
}

.result-row__chevron {
  color: var(--color-text-tertiary);
  opacity: 0.65;
}

.rating-tag {
  height: 20px;
  padding: 0 7px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
  font: var(--font-weight-semibold) 11px / 1 var(--font-family-number);
  font-variant-numeric: tabular-nums;
}

/* ---------- 进程提示条 ---------- */
.search-progress {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  margin-top: var(--space-4);
  padding: 10px var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-brand);
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
  font: var(--text-caption);
  text-align: left;
}

/* SE-STOP：文案吃掉剩余宽度，停止按钮固定不随文字长度被挤窄 */
.search-progress__text {
  flex: 1 1 auto;
  min-width: 0;
}

.search-progress__stop {
  flex: 0 0 auto;
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  border: 1px solid currentColor;
  background: none;
  color: inherit;
  font: var(--text-caption);
  font-weight: var(--font-weight-semibold, 600);
  white-space: nowrap;
}

.search-progress__stop::after {
  content: '';
  position: absolute;
  inset: -9px;
}

.search-progress__stop:active {
  background-color: var(--color-bg-pressed);
}

.search-stop {
  display: inline-flex;
  align-self: flex-start;
  align-items: center;
  min-height: 32px;
  margin-top: var(--space-2);
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.search-stop:active {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

.search-offline-hint {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-info-soft);
  font: var(--text-caption);
  color: var(--color-info);
}

.search-expanded-note {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-info-soft);
  font: var(--text-caption);
  color: var(--color-info);
}

/* P2-8：拆词噪声提示——比中性说明更醒一档，但不用告警色（不是故障，是"结果未必是你要的"） */
.search-no-direct {
  margin-top: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
}

.search-no-direct__title {
  font: var(--text-footnote-medium);
  color: var(--color-text-primary);
}

.search-no-direct__desc {
  margin-top: var(--space-1);
  font: var(--text-caption);
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.search-diagnose {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 44px;
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid rgba(251, 191, 36, 0.22);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--text-caption);
}

.search-diagnose svg {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}

.search-diagnose:active {
  background-color: rgba(251, 191, 36, 0.22);
}

/* C-12：空态尾词建议芯片（复用 .suggest-chip，40px + ::after 补足 44px 命中区） */
.search-tail-chips {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  margin-top: var(--space-4);
}

.search-tail-chips__label {
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.search-tail-chips__row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}

.search-tail-chips__hint {
  font: var(--text-caption);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--color-text-disabled);
}

/* 画质角标（`lineQualityService` 的记忆档）：与相关度徽章并排，不替它说话 */
.quality-chip {
  display: inline-block;
  margin-right: var(--space-1);
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  font: var(--font-weight-medium) 10px / 1.4 var(--font-family-base);
  background-color: var(--color-bg-surface);
  color: var(--color-text-tertiary);
}

.quality-chip--measured {
  color: var(--color-brand-text);
  border: 1px solid var(--color-border);
}

.quality-chip--declared {
  border-bottom: 1px dashed var(--color-border);
  border-radius: 0;
}

/* C-12：相关度徽章——档位来自 scoreRelevance，与列表排序同一个口径 */
.relevance-tag {
  display: inline-block;
  margin-right: var(--space-1);
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  font: var(--font-weight-medium) 10px / 1.4 var(--font-family-base);
  background-color: var(--color-bg-surface);
  color: var(--color-text-tertiary);
}

.relevance-tag[data-score='4'] {
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.relevance-tag[data-score='3'] {
  background-color: var(--color-info-soft);
  color: var(--color-info);
}

.relevance-tag[data-score='2'] {
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
}

/* OPT-04：失败源面板与上下内容的间距（面板自身样式在组件内） */
.search-failed-panel {
  margin-top: var(--space-3);
}

/* ---------- 功能扩展-7：组内换源 ---------- */
.source-count-btn {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: var(--space-2);
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
  font: var(--text-caption);
  border: none;
  cursor: pointer;
  transition: background-color var(--duration-fast);
}

.source-count-btn:active {
  background-color: var(--color-brand-soft-hover, rgba(40, 160, 80, 0.25));
}

.source-count-btn__arrow {
  transform: rotate(90deg);
}

/* ---------- P0-P1：可播性徽章与标签 ---------- */

.play-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  margin-left: 5px;
  vertical-align: middle;
  flex: 0 0 auto;
}

.play-dot--playable {
  background-color: var(--color-success, #34c759);
  box-shadow: 0 0 0 2px rgba(52, 199, 89, 0.18);
}

.play-dot--verifying {
  background-color: var(--color-warning, #f0a830);
  animation: play-dot-pulse 1.2s ease-in-out infinite;
}

.play-dot--empty {
  background-color: var(--color-text-tertiary, #999);
  opacity: 0.5;
}

.play-dot--error {
  background-color: var(--color-danger, #ff3b30);
  opacity: 0.6;
}

@keyframes play-dot-pulse {
  0%, 100% { opacity: 0.4; }
  50% { opacity: 1; }
}

.item-tags {
  display: inline-flex;
  gap: 4px;
  margin-left: 4px;
  vertical-align: middle;
}

.item-tag {
  display: inline-block;
  padding: 1px 5px;
  border-radius: 3px;
  background-color: rgba(128, 128, 128, 0.12);
  color: var(--color-text-secondary, #666);
  font: 500 10px / 1.4 var(--font-family-base);
  white-space: nowrap;
}

.item-ep-count {
  display: inline-block;
  margin-left: 4px;
  color: var(--color-text-tertiary, #999);
  font: 10px / 1.4 var(--font-family-base);
  white-space: nowrap;
}

.playable-toggle {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 10px;
  border-radius: 14px;
  border: 1px solid var(--color-border, #e0e0e0);
  background: none;
  color: var(--color-text-secondary, #666);
  font: 500 12px / 1 var(--font-family-base);
  cursor: pointer;
  transition: all var(--duration-fast);
  white-space: nowrap;
}

.playable-toggle:active {
  background-color: var(--color-bg-pressed);
}

.playable-toggle--active {
  background-color: var(--color-success-soft, rgba(52, 199, 89, 0.12));
  border-color: var(--color-success, #34c759);
  color: var(--color-success, #34c759);
}

/* ---------- P0-4：相关度 0 折叠区 ---------- */

.other-groups-section {
  margin-top: var(--space-3);
}

.other-groups-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: 10px var(--layout-page-padding-x);
  background: none;
  border: none;
  color: var(--color-text-tertiary, #999);
  font: 500 13px / 1 var(--font-family-base);
  cursor: pointer;
  text-align: left;
}

.other-groups-toggle:active {
  color: var(--color-text-secondary);
}

.other-groups-toggle__arrow {
  transition: transform var(--duration-fast);
  transform: rotate(90deg);
}

.other-groups-toggle__arrow--open {
  transform: rotate(270deg);
}

.result-list--muted {
  opacity: 0.7;
}

.result-list--muted .result-row__title {
  color: var(--color-text-secondary, #666);
}

/* ---------- SO-04：选定源 scope chip 计数 ---------- */
.scope-chip__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: var(--radius-full);
  background-color: var(--color-brand, #f0a82e);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
}

/* ---------- SO-04：选定源多选弹层 ---------- */
.source-select-sheet {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal, 1000);
  display: flex;
  align-items: flex-end;
  justify-content: center;
  background-color: rgba(0, 0, 0, 0.45);
}

.source-select-sheet__panel {
  width: 100%;
  max-height: 75vh;
  display: flex;
  flex-direction: column;
  background-color: var(--color-bg-surface, #fff);
  border-radius: var(--radius-xl, 16px) var(--radius-xl, 16px) 0 0;
  overflow: hidden;
}

.source-select-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-3, 12px) var(--space-4, 16px);
  border-bottom: 1px solid var(--color-border, #e5e5e5);
}

.source-select-sheet__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text-primary, #111);
}

.source-select-sheet__close {
  position: relative;
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: none;
  color: var(--color-text-secondary, #666);
  cursor: pointer;
  border-radius: var(--radius-full);
}

/* 视觉 32，命中区补到 44×44 */
.source-select-sheet__close::after {
  content: '';
  position: absolute;
  inset: -6px;
}

.source-select-sheet__close:active {
  background-color: var(--color-bg-pressed, #f0f0f0);
}

.source-select-sheet__actions {
  display: flex;
  gap: var(--space-2, 8px);
  padding: var(--space-2, 8px) var(--space-4, 16px);
}

.source-select-sheet__list {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 0 var(--space-2, 8px);
  margin: 0;
  list-style: none;
}

.source-select-sheet__item {
  display: flex;
  align-items: center;
  gap: var(--space-3, 12px);
  padding: var(--space-3, 12px);
  border-radius: var(--radius-md, 10px);
  cursor: pointer;
  transition: background-color var(--duration-fast, 150ms);
}

.source-select-sheet__item:active {
  background-color: var(--color-bg-pressed, #f0f0f0);
}

.source-select-sheet__item--checked {
  background-color: var(--color-brand-soft, rgba(240, 168, 46, 0.1));
}

.source-select-sheet__check {
  width: 22px;
  height: 22px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px solid var(--color-border, #ccc);
  border-radius: var(--radius-sm, 6px);
  color: var(--color-brand, #f0a82e);
  flex-shrink: 0;
}

.source-select-sheet__item--checked .source-select-sheet__check {
  border-color: var(--color-brand, #f0a82e);
  background-color: var(--color-brand, #f0a82e);
  color: #fff;
}

.source-select-sheet__check svg {
  width: 14px;
  height: 14px;
}

.source-select-sheet__name {
  flex: 1 1 auto;
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text-primary, #111);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.source-select-sheet__type {
  flex: 0 0 auto;
  font-size: 12px;
  color: var(--color-text-tertiary, #999);
  padding: 2px 8px;
  background-color: var(--color-bg-base, #f5f5f5);
  border-radius: var(--radius-full);
}

.source-select-sheet__footer {
  padding: var(--space-3, 12px) var(--space-4, 16px) calc(var(--space-3, 12px) + var(--safe-bottom, 0px));
  border-top: 1px solid var(--color-border, #e5e5e5);
}

.source-select-sheet__footer .btn {
  width: 100%;
}

/* sheet 过渡 */
.sheet-fade-enter-active,
.sheet-fade-leave-active {
  transition: opacity var(--duration-base) var(--ease-standard);
}

.sheet-fade-enter-active .source-select-sheet__panel,
.sheet-fade-leave-active .source-select-sheet__panel {
  transition: transform var(--duration-base) var(--ease-standard);
}

.sheet-fade-enter-from,
.sheet-fade-leave-to {
  opacity: 0;
}

.sheet-fade-enter-from .source-select-sheet__panel,
.sheet-fade-leave-to .source-select-sheet__panel {
  transform: translateY(100%);
}

@media (prefers-reduced-motion: reduce) {
  .result-list > li[data-reveal] {
    transform: none;
    filter: none;
    transition: opacity 200ms linear;
  }
}
</style>
