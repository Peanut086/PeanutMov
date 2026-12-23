<script setup lang="ts">
/**
 * 媒体库海报墙（页面蓝图 §3）
 *
 * 分类 Tab + 工具行（源选择 / 筛选 / 刷新）+ 2:3 海报网格 + 无限滚动。
 * 四态：loading 骨架（Tab/工具行保持真实渲染）/ empty（每种原因分别给行动）/
 * error（已有数据保留）/ offline（缓存 + hasMore=false）。
 * 批次 C 起，分类与内容各自披露实况（坏了 / 退回缓存），两格互不顶替。
 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, nextTick } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import type { CollectionItemInput, LibraryFilters, LocalRootRecord, MediaItem } from '@/types';
import { isDerivableKind, localFacetFilterActive, localIdentityFilterActive } from '@/types/libraryQuery';
import type {
  LibraryAvailabilityFilter,
  LibraryQueryInput,
  LibraryVersionFilter,
  LocalParseReviewTarget,
  LocalPosterTarget,
  LocalWorkListItem,
} from '@/types/libraryQuery';

import AppHeader from '@/components/layout/AppHeader.vue';
import SafeArea from '@/components/layout/SafeArea.vue';
import OfflineBanner from '@/components/common/OfflineBanner.vue';
import { LIBRARY_SORT_LABELS } from '@/components/common/format';
import BottomSheet from '@/components/common/BottomSheet.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadMoreFooter from '@/components/common/LoadMoreFooter.vue';
import PullToRefresh from '@/components/common/PullToRefresh.vue';
import PosterGrid from '@/components/media/PosterGrid.vue';
import PosterPeek from '@/components/media/PosterPeek.vue';
import CategoryTabs from '@/components/media/CategoryTabs.vue';
import FilterSheet from '@/components/media/FilterSheet.vue';
import HueSpectrumBar from '@/components/media/HueSpectrumBar.vue';
import LocalWorkList from '@/components/library/LocalWorkList.vue';
import VersionSheet from '@/components/library/VersionSheet.vue';
import LocalParseReviewSheet from '@/components/library/LocalParseReviewSheet.vue';
import LocalPosterSheet from '@/components/library/LocalPosterSheet.vue';
import LibraryFilterSheet from '@/components/library/LibraryFilterSheet.vue';
import CollectionSheet from '@/components/collections/CollectionSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import SegmentedControl from '@/components/common/SegmentedControl.vue';
import HealthBadge from '@/components/source/HealthBadge.vue';
import IconRefresh from '@/components/icons/IconRefresh.vue';
import IconChevron from '@/components/icons/IconChevron.vue';
import IconClose from '@/components/icons/IconClose.vue';
import { localWorkProjectionService } from '@/services/localWorkProjectionService';
import { searchDiagnostics } from '@/services/searchDiagnostics';
import { localRootService } from '@/services/localRootService';
import {
  listLocalSavedViews,
  removeLocalSavedView,
  renameLocalSavedView,
  sameSavedViewQuery,
  saveLocalSavedView,
  type LocalSavedView,
} from '@/services/localSavedViewService';
import type { PeekActive, PeekClip, PeekDismissReason, PeekRequest } from '@/services/peekPreviewService';
import {
  buildLibraryQuery,
  hasLibraryQuery,
  parseLibraryQuery,
  sameLibraryQuery,
  type RouteQueryLike,
} from '@/services/libraryRouteQuery';
import { useDownloadStore } from '@/stores/downloadStore';
import { useFavoriteStore } from '@/stores/favoriteStore';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useUiStore } from '@/stores/uiStore';
import { useInfiniteScroll } from '@/composables/useInfiniteScroll';
import { useDebounce } from '@/composables/useDebounce';
import { HUE_WINDOW_DEFAULT, HUE_WINDOWS, useHueWall } from '@/composables/useHueWall';
import { useOnlineStatus } from '@/composables/useOnlineStatus';
import { useToast } from '@/composables/useToast';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';

/* 详情页返回要缓存实例（App.vue 的 KeepAlive include），名字必须显式声明 */
defineOptions({ name: 'LibraryView' });

const router = useRouter();
const route = useRoute();
const library = useLibraryStore();
const sources = useSourceStore();
const downloads = useDownloadStore();
const favorites = useFavoriteStore();
const ui = useUiStore();
const toast = useToast();
const { isOffline } = useOnlineStatus();

const filterOpen = ref(false);
const sourceOpen = ref(false);
const sourceSearchKeyword = ref('');
/**
 * 源选择的生效关键词：输入框跟手，过滤 + `localeCompare` 全表重排延后 300ms。
 * 定制订阅常有几十上百个源，每敲一个键重排一次的代价不该由键盘节奏来付。
 */
const committedSourceKeyword = ref('');
const commitSourceKeyword = useDebounce(() => {
  committedSourceKeyword.value = sourceSearchKeyword.value;
}, 300);

watch(sourceSearchKeyword, (next) => {
  // 清空要立刻生效：点「清除」不该再等一个防抖周期
  if (next.trim() === '') {
    resetSourceSearch();
    return;
  }
  commitSourceKeyword();
});

/** 关键词作废（关弹层、切源）：挂起的那一次也一起作废 */
function resetSourceSearch(): void {
  commitSourceKeyword.cancel();
  sourceSearchKeyword.value = '';
  committedSourceKeyword.value = '';
}
const quickSheetOpen = ref(false);
const quickItem = ref<MediaItem | null>(null);
const refreshing = ref(false);
/** G-B02：正在放映的那一份（一次只可能有一块舞台——它盖住整屏，长按不可能叠第二层） */
const peekPayload = ref<PeekActive | null>(null);

/**
 * G-B01 色相墙：一个视图层的浏览模式。
 *
 * 排序只发生在传给孩子的那份数组上，`library.items` 本身一字未动——所以退出模式就回到
 * 进入前的顺序，滚动位置也天然是原来的（虚拟列表按序号取窗口，重排不改序号语义）。
 * 色相模式下关掉卡片入场动画：重排会改 `--i`，入场动画的延迟跟着变会让已播完的卡片
 * 被拉回「动画还没开始」的状态（整屏闪空）。位移交给 FLIP，观感也更对。
 */
const hueOn = ref(false);
const hueCenter = ref(210);
const hueWindow = ref<number>(HUE_WINDOW_DEFAULT);
const hueWindowChoice = computed({
  get: () => String(hueWindow.value),
  set: (value: string) => {
    hueWindow.value = Number(value);
  },
});
const hueWall = useHueWall(() => library.items, {
  enabled: () => hueOn.value,
  center: hueCenter,
  window: hueWindow,
});
const hueItems = hueWall.ordered;
const hueStats = hueWall.stats;

/**
 * 卡片入场动画只在「新列表」上播：KeepAlive 回插会让已有卡片整批重播
 * （转场里看着像先空一屏再逐张弹出来），所以离开页面就关掉，
 * 换分类（列表整体换掉）时再打开。
 */
const cellsEnter = ref(true);

onBeforeRouteLeave(() => {
  cellsEnter.value = false;
  // KeepAlive 会保住这块 DOM：不收起的话，从详情页返回时屏幕上还盖着一层上周的放映台
  peekPayload.value = null;
});

watch(
  () => library.currentCategoryId,
  () => {
    cellsEnter.value = true;
  },
);

const filters = computed<LibraryFilters>(() => library.filters);
const localQuery = computed(() => library.localQuery);
const libraryModeChoice = computed({
  get: () => (library.localMode ? 'local' : 'source'),
  set: (value: string) => {
    void setLibraryMode(value === 'local');
  },
});
const libraryModeOptions = computed(() => [
  { value: 'source', label: '在线源' },
  /*
   * MuMu 验收 D1（界面侧）：标签不能拿「投影已就绪」当开关——投影失败 / 从没建过时，
   * 恢复入口（重试建立索引那一屏）恰恰只在这个标签里，禁用等于把失败屏焊死。
   * 有授权目录就放进来：就绪时是列表，没就绪时是带出路的 pending / failed / none 三屏。
   */
  {
    value: 'local',
    label: '本地片库',
    disabled: !library.localAvailable && localRootService.roots.value.length === 0,
  },
]);

async function setLibraryMode(local: boolean): Promise<void> {
  filterOpen.value = false;
  localFilterOpen.value = false;
  localReviewOpen.value = false;
  sourceOpen.value = false;
  try {
    await library.setMode(local);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/* ---------- HM-02B 批次 D：本地片库这一侧的界面派生数据 ---------- */

const localFilterOpen = ref(false);
/** MD-01 批次 C：待确认面板的目标目录（`null` = 没开）。整行仍不可点，只有徽标能开它 */
const localReviewOpen = ref(false);
const localReviewTarget = ref<LocalParseReviewTarget | null>(null);
/** MD-03 批次 C：换封面面板的目标目录。每行都有入口，所以它与待确认面板互不相干 */
const localPosterOpen = ref(false);
const localPosterTarget = ref<LocalPosterTarget | null>(null);
/** PL-01：选集 + 选版本面板。目录还不是播放通道，面板先把它降维成一个具体文件 */
const versionOpen = ref(false);
const versionTarget = ref<{ workId: string; title: string } | null>(null);
/** HI-02 批次 D：把这一行收进片单。弹层自己认片单，这里只递作品快照 */
const collectionSheetOpen = ref(false);
const collectionTarget = ref<CollectionItemInput | null>(null);
/** 目录名只在本地模式用得着，进页/回页时补拉一次；拉不到就留空，chip 会退回「未命名目录」 */
const localRoots = ref<LocalRootRecord[]>([]);

function openLocalReview(target: LocalParseReviewTarget): void {
  // rootId 缺失（投影行没有归属）时不开面板：宁可没入口，也不给一个取不到文件的空壳
  if (!target.rootId) return;
  localReviewTarget.value = target;
  localReviewOpen.value = true;
}

function openLocalPoster(target: LocalPosterTarget): void {
  // 同上：没有归属根就列不出这个目录里的图片，给了入口也只会得到一个空面板
  if (!target.rootId) return;
  localPosterTarget.value = target;
  localPosterOpen.value = true;
}

/**
 * 本地作品收进片单（HI-02 批次 D）。
 *
 * 三处刻意的「不给」：
 * - **封面留空**：这一行的图是 `localPosterCache` 现算的会话级 `blob:`，写进条目就是存一个
 *   换页即失效的地址，卡上会裂一个洞；宁缺。
 * - **只给单文件正片起播线索**：`episodeId` 缺省时播放页按 `'movie'` 解析，多集目录没有这一组，
 *   点了只会得到「文件已不在索引里」这种误导性报错。要知道播哪一集得读整目录的文件，
 *   而那正是版本面板该做的事——所以剧集卡不挂线索，点它只说清「去媒体库选集」。
 * - **`fileId` 为空**：本机身份不进片单（决策 U1），跨设备时条目仍在，只是不起播。
 */
function collectLocalWork(work: LocalWorkListItem): void {
  collectionTarget.value = {
    title: work.title,
    posterUrl: null,
    type: work.mediaKind ?? 'other',
    year: work.year,
    nav: work.mediaKind === 'movie'
      ? {
        origin: 'local',
        sourceId: null,
        mediaId: work.workId,
        episodeId: 'movie',
        lineId: 'local',
        taskId: null,
        fileId: null,
      }
      : null,
    sourceIds: [],
  };
  collectionSheetOpen.value = true;
}

function onVersionSelected(target: { workId: string; episodeKey: string; versionId: string }): void {
  void router.push({
    name: 'player',
    params: { mediaId: target.workId },
    query: { local: '1', work: target.workId, ep: target.episodeKey, file: target.versionId },
  });
}

const localRootNames = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {};
  for (const root of localRoots.value) map[root.id] = root.displayName;
  return map;
});

/** 逐根投影明细（按根筛选时只剩那一条）：聚合状态说不清的「哪个根建了多少」在这里念 */
const localIndexDetail = computed(() => {
  const scoped = Object.values(localWorkProjectionService.statuses.value).filter((status) => {
    const rootId = library.localQuery.rootId;
    return !rootId || status.rootId === rootId;
  });
  return scoped.sort((a, b) => b.builtAt - a.builtAt);
});

const localReadyRoots = computed(() => localIndexDetail.value.filter((s) => s.state === 'ready'));

const localWorksTotal = computed(() =>
  localReadyRoots.value.reduce((sum, status) => sum + status.works, 0),
);

/** 工具行那句摘要：只说这一屏当前据实知道的事，不预告「还会有多少」 */
const localSummaryText = computed(() => {
  const state = library.localIndexState;
  if (state === 'ready') {
    const rootPart = `${localReadyRoots.value.length} 个目录`;
    return `${localWorksTotal.value.toLocaleString()} 部作品 · ${rootPart}已建索引`;
  }
  if (state === 'pending') return '正在建立作品索引';
  if (state === 'failed') return '作品索引建立失败';
  return '还没有作品索引';
});

/** 「本轮没重建」的原因码 → 人话。真值出处是投影服务写进 `lastSkipped` 的那几个字面量 */
const SKIPPED_LABEL: Record<string, string> = {
  dirty_run: '上一轮扫描没有跑干净（取消或失败），已保留旧的索引内容',
  not_clean_terminal: '上一轮扫描有目录没走完，已保留旧的索引内容',
  fenced: '该目录后来又开始了新一轮扫描，旧结果不再适用',
};

const localIndexNote = computed(() => {
  const skipped = localIndexDetail.value.find((s) => s.lastSkipped !== null);
  if (!skipped?.lastSkipped) return null;
  const name = localRootNames.value[skipped.rootId] ?? '某个目录';
  const reason = SKIPPED_LABEL[skipped.lastSkipped] ?? `未重建（${skipped.lastSkipped}）`;
  return `${name}：${reason}。`;
});

/** 给不出真值的维度（用户确认 / nfo / 文件名三种来源都给不出的）：地址里带了就必须明说 */
const IGNORED_LABEL: Record<string, string> = {
  mediaKind: '类型',
};

const localIgnoredNote = computed(() => {
  const keys = library.localIgnoredFilters;
  if (keys.length === 0) return null;
  const names = keys.map((key) => IGNORED_LABEL[key] ?? key).join('、');
  return `${names} 还拿不到可靠数据，已保留在地址里但没有参与筛选与排序；等外部元数据能判出动漫 / 综艺这类类型后自动生效。`;
});

/**
 * 「类型 / 年代」的口径说明。两项都真的参与筛选了，但只筛**认得出来**的作品——
 * 不说这句，选中「电影」后片库少一半会被读成「那半边不是电影」，而实情是「还不知道」。
 */
const localIdentityFilterNote = computed(() => {
  if (!localIdentityFilterActive(library.localQuery)) return null;
  return '类型与年代只筛认得出来源的作品（用户确认、目录里的 nfo 或文件名）；认不出的不在结果里，可在作品行的「待确认」里补全。';
});

/**
 * 元数据行数触到扫描上限：年代/类型这次主动没参与。
 * 话要和 `scanTruncated` 分开——那句是「可能还有作品没列全」，这句是「列全了，但按年代排/筛没做」。
 *
 * 四维（SE-02 批次 G）走的是同一张 `workMetadata` 与同一个上限，所以触顶时跟着一起退场，
 * 原因同一处（元数据没读全），分不成两句还不指向同一个原因。但只有真筛了才把这四维报进句子：
 * 没选它们时不必替用户解释一个他没用的条件，句子也保持批次 C 原来的写法。
 */
const localMetadataNote = computed(() => {
  if (!library.localMetadataPartial) return null;
  const facetActive = localFacetFilterActive(library.localQuery);
  if (library.localQuery.keyword !== null) {
    // 带关键词时列表本来就走相关度，不能说「已改回按最近扫描排序」
    return facetActive
      ? '本地作品太多，这一轮没读全它们的元数据：年代、类型与题材 / 地区 / 演员 / 导演的筛选本次未生效，这些筛选结果仍按相关度排序。'
      : '本地作品太多，这一轮没读全它们的年代与类型：这两个筛选本次未生效，结果仍按相关度排序。';
  }
  return facetActive
    ? '本地作品太多，这一轮没读全它们的元数据：年代、类型与题材 / 地区 / 演员 / 导演的筛选与按年代排序本次未生效，已改回按最近扫描排序。'
    : '本地作品太多，这一轮没读全它们的年代与类型：按年代排序和这两个筛选本次未生效，已改回按最近扫描排序。';
});

/**
 * 四维的口径说明（SE-02 批次 G）：与 `localIdentityFilterNote` 分开各写一句。
 *
 * 两句都是「少了一批作品」，原因不同——那句是「认不出年代/类型」，这句是「目录压根没采到 nfo」。
 * 合成一句，用户会以为补一次识别就能把演员筛出来，而实情是要有 nfo 文件。
 */
const localFacetNote = computed(() => {
  if (!localFacetFilterActive(library.localQuery)) return null;
  return '题材 / 地区 / 演员 / 导演只筛目录里 nfo 写明了的作品：没写这些标签或还没采到元数据的不在结果里。';
});

/**
 * 续播记录触到扫描上限：「最近观看」这一轮整档退场（SE-02 批次 C 的披露位）。
 *
 * 与 `localMetadataNote` 各说各话，不合并成一句「本地作品太多」：那句是年代/类型没读全，
 * 这句是看过与否没读全——合成一句，用户就分不清到底哪一半不可信。
 */
const localWatchNote = computed(() => {
  if (!library.localWatchPartial) return null;
  if (library.localQuery.keyword !== null) {
    // 带关键词时主键本来就是相关度，退场的是「同分之间按什么排」那一格
    return '本地续播记录太多，这一轮没读全它们：「最近观看」没参与排序，同分的作品改按最近扫描断开。';
  }
  return '本地续播记录太多，这一轮没读全它们：按「最近观看」排序本次未生效，已改回按最近扫描排序。';
});

/**
 * 关键词与用户所选排序共存的那句解释（SE-02 批次 A 的界面兑现）。
 *
 * 不写这句，「我明明选了按文件大小排，最大的却没在最上面」就是一句无解的投诉：
 * 相关度是主键，文件大小只在同分之间说话。
 */
const localRelevanceNote = computed(() => {
  const q = library.localQuery;
  if (q.keyword === null || q.sort.by === 'lastScannedAt') return null;
  return `带关键词时先按相关度排序，「${LIBRARY_SORT_LABELS[q.sort.by]}」只在同分的作品之间生效。`;
});

const localTruncatedNote = computed(() => {
  if (!library.localScanTruncated) return null;
  return '这一页为了响应速度提前收工了，列表可能不完整——缩小目录范围或改用「名称」排序再看。';
});

const localNotes = computed(() =>
  [
    localIgnoredNote.value,
    localIdentityFilterNote.value,
    localFacetNote.value,
    localMetadataNote.value,
    localWatchNote.value,
    localRelevanceNote.value,
    localTruncatedNote.value,
    localSearchNote.value,
    localPartialNote.value,
    localIndexNote.value,
  ].filter((note): note is string => note !== null),
);

/* ---------- SE-01：本地片库关键词（跟手输入、300ms 后发查询） ---------- */
const localKeywordDraft = ref('');
let localKeywordTimer: ReturnType<typeof setTimeout> | null = null;

function onLocalKeywordInput(event: Event): void {
  localKeywordDraft.value = (event.target as HTMLInputElement).value;
  if (localKeywordTimer !== null) clearTimeout(localKeywordTimer);
  localKeywordTimer = setTimeout(() => {
    localKeywordTimer = null;
    void library.setLocalQuery({ keyword: localKeywordDraft.value.trim() || null });
  }, 300);
}

function clearLocalKeyword(): void {
  if (localKeywordTimer !== null) {
    clearTimeout(localKeywordTimer);
    localKeywordTimer = null;
  }
  localKeywordDraft.value = '';
  void library.setLocalQuery({ keyword: null });
}

watch(
  () => library.localQuery.keyword,
  (keyword) => {
    if (keyword !== localKeywordDraft.value) localKeywordDraft.value = keyword ?? '';
  },
);

onBeforeUnmount(() => {
  if (localKeywordTimer !== null) clearTimeout(localKeywordTimer);
  cancelRenderProbe();
});

/**
 * SE-03 批次 B：阶梯各档采纳后要说的那句话（决策 D4：不加常驻诊断面板，但每档都得有一句人话）。
 *
 * 键是档位，所以「没降级」（0）与「未知档位」都取不到值——调用方按 `undefined` 处理。
 * 方案原文的「减少字段」不再单列一档（19k 档实测不减扫行也不减候选，见
 * `LOCAL_SEARCH_DEGRADE_LADDER` 的注释），它合并进下面这两档，所以两档都同时说了
 * 「窄到哪儿」与「按什么找」。
 */
const LOCAL_DEGRADE_NOTE: Record<number, string> = {
  1: '这次命中太多，只按片名和解析标题找，并只保留了最相关的一部分结果。',
  2: '这次命中太多，只按片名整串找，分词片段没用上。',
};
/** 方案要求的最后一句：降到底仍触顶时，用户能做的只有补充条件，不是等它自己变快 */
const LOCAL_TOO_MANY_NOTE = '结果过多，请补充条件——换个更长或更具体的词。';

/** 索引没建好 / 没读全要各自说清，不能让一次搜索看起来像「片库里没有」 */
const localSearchNote = computed(() => {
  if (library.localQuery.keyword === null) return null;
  if (library.localIndexMissing) {
    // SE-03 决策②：兜底只翻前 `LOCAL_SEARCH_FALLBACK_SCAN_CAP` 行，扫穿过就不许再讲「整个片库」
    if (library.localScanTruncated) {
      return '搜索索引还没建好，这次只翻了片库前面一部分，结果可能不完整——稍后索引建好会自动变准。';
    }
    return '搜索索引还没建好，这次按全表逐条找；结果仍是整个片库，只是会慢一些。';
  }
  const degrade = LOCAL_DEGRADE_NOTE[library.localDegradeLevel];
  // 触顶时先说「降到了哪一档」再说「该怎么办」：只讲后半句，用户不知道这次的结果为什么少
  if (library.localTooMany) return degrade ? `${degrade} ${LOCAL_TOO_MANY_NOTE}` : LOCAL_TOO_MANY_NOTE;
  if (degrade) return degrade;
  if (library.localIndexPartial) return '搜索索引这一轮没读全，结果可能不完整——换个更具体的词或稍后重试。';
  return null;
});

/* ---------- SE-03 批次 A：渲染耗时（数据落定 → 第二帧画完） ---------- */
/**
 * 为什么要两帧：`localItems` 变化只说明**状态**落了，Vue 的 DOM 更新排在微任务里，
 * 本帧的 rAF 回调可能跑在它前面。第二帧再读，量到的才是「用户看见列表」的时刻。
 *
 * 观测层只回填最近一条样本，所以这里多触发一次（筛选、翻页哨兵）也不会把耗时记错人家头上；
 * 但句柄必须留着取消——离场后还挂一个 rAF 就是 `lifecycleGuards` 要拦的那类泄漏。
 */
let renderProbeFrame = 0;
function cancelRenderProbe(): void {
  if (renderProbeFrame !== 0) {
    cancelAnimationFrame(renderProbeFrame);
    renderProbeFrame = 0;
  }
}
function probeRenderOnce(): void {
  cancelRenderProbe();
  renderProbeFrame = requestAnimationFrame(() => {
    renderProbeFrame = requestAnimationFrame(() => {
      renderProbeFrame = 0;
      searchDiagnostics.attachRenderMs();
    });
  });
}

watch(
  () => [library.localItems, library.localState, library.localQuery.keyword] as const,
  () => probeRenderOnce(),
);

/**
 * 逐根明细行（pending / failed 两屏用）：聚合状态只能说「有一个根就绪就算能查」，
 * 用户想知道的是「哪个还没好」，这里给的就是那一层。
 */
const localPendingLines = computed(() =>
  localIndexDetail.value.map((status) => {
    const name = localRootNames.value[status.rootId] ?? '未命名目录';
    if (status.state === 'ready') return `${name}：已建 ${status.works.toLocaleString()} 部`;
    if (status.state === 'failed') return `${name}：${status.lastError ?? '重建未成功'}`;
    if (status.state === 'pending') return `${name}：正在建立…`;
    return `${name}：还没建立过`;
  }),
);

/** 有根失败但整屏仍可查：列表照出，但必须说清「这不是全部」 */
const localPartialNote = computed(() => {
  if (library.localIndexState !== 'ready') return null;
  const failed = localIndexDetail.value.filter((s) => s.state === 'failed');
  if (failed.length === 0) return null;
  const names = failed.map((s) => localRootNames.value[s.rootId] ?? '未命名目录').join('、');
  return `${names} 的索引没建起来，这一屏只包含已建好目录的内容。`;
});

const showLocalSkeleton = computed(
  () => library.localState === 'loading' && library.localItems.length === 0,
);

/** 「列表空」与「索引没建」是两件事：前者才说「没有符合条件的内容」（外层已按索引状态分好支） */
const showLocalEmpty = computed(
  () => library.localState === 'empty' && !showLocalSkeleton.value,
);

const localEmptyReason = computed<'filtered' | 'no-works'>(() => {
  const q = library.localQuery;
  const filtered =
    // 关键词也算「条件」：只打关键词没命中时，该说「查过了没有」，而不是「这些目录里没有片子」
    q.keyword !== null ||
    q.rootId !== null ||
    q.hasSubtitle !== null ||
    q.availability !== null ||
    q.workIds.length > 0 ||
    q.genre !== null ||
    q.country !== null ||
    q.actor !== null ||
    q.director !== null ||
    isDerivableKind(q.mediaKind) ||
    q.yearRange.from !== null ||
    q.yearRange.to !== null;
  return filtered ? 'filtered' : 'no-works';
});

/**
 * 「查过了但没命中」那一屏的说法；带关键词时多教一句拼音首字母（X10）。
 *
 * 只在空结果时说，不做常驻提示：输入框占位文案在窄屏会被截断，而空屏正是用户
 * 想知道「那我还能怎么打」的那一刻。
 */
const localFilteredEmptyDescription = computed(() => {
  const base =
    '索引里有内容，但当前条件（关键词 / 目录 / 字幕 / 可用性 / 类型 / 年代）一条都没命中。放宽条件或清除筛选试试；选了类型或年代时，文件名认不出的作品本来就不在结果里。';
  return localQuery.value.keyword === null
    ? base
    : `${base}关键词也可以只打片名的拼音首字母，比如 sbtj 能找到《士兵突击》。`;
});

async function loadLocalRoots(): Promise<void> {
  try {
    localRoots.value = await localRootService.list();
  } catch {
    // 目录名只是几行文字的出处，取不到就退回「未命名目录」，不把整页变成报错
    localRoots.value = localRootService.roots.value;
  }
}

async function applyLocalFilters(next: LibraryQueryInput): Promise<void> {
  localFilterOpen.value = false;
  try {
    await library.setLocalQuery(next);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function rebuildLocalIndex(): Promise<void> {
  try {
    await library.rebuildLocalIndex();
    toast.info('已开始建立本地作品索引');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function cancelLocalRebuild(): void {
  library.cancelLocalRebuild();
  toast.info('已取消建立索引');
}

async function loadLocalNextPage(): Promise<void> {
  try {
    await library.loadLocalNextPage();
    if (library.localState === 'error' && library.localItems.length === 0) {
      toast.error(library.localError?.message ?? '加载失败');
    }
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function localYearLabel(from: number | null, to: number | null): string {
  if (from !== null && to !== null) return `${from}–${to}`;
  if (from !== null) return `${from} 年后`;
  return `${to} 年前`;
}

const activeLocalFilterCount = computed(() => {
  const q = localQuery.value;
  let n = 0;
  if (q.rootId) n += 1;
  if (q.mediaKind) n += 1;
  if (q.yearRange.from !== null || q.yearRange.to !== null) n += 1;
  if (q.hasSubtitle !== null) n += 1;
  if (q.availability) n += 1;
  if (q.versionCount) n += 1;
  // 四维各算一项条件（SE-02 批次 G）：它们真的参与筛选，不计数就会出现「筛了三项却显示 2 个」
  if (q.genre !== null) n += 1;
  if (q.country !== null) n += 1;
  if (q.actor !== null) n += 1;
  if (q.director !== null) n += 1;
  if (q.workIds.length > 0) n += 1;
  return n;
});

const sourceFilterCount = computed(() => {
  let n = 0;
  if (filters.value.type) n += 1;
  if (filters.value.area) n += 1;
  if (filters.value.yearFrom !== null || filters.value.yearTo !== null) n += 1;
  if (filters.value.ext) n += Object.keys(filters.value.ext).length;
  return n;
});

const activeFilterCount = computed(() =>
  library.localMode ? activeLocalFilterCount.value : sourceFilterCount.value,
);

/** 当前分类的服务端筛选维度（无配置 → null，FilterSheet 回退本地模式） */
const currentDimensions = computed(() => {
  if (!library.currentCategoryId) return null;
  return library.categories.find((c) => c.id === library.currentCategoryId)?.filters ?? null;
});

/** 地区候选：源缓存推导优先，并并入当前页新出现的地区 */
const areas = computed(() => {
  const set = new Set<string>(library.areaOptions);
  for (const item of library.items) if (item.area) set.add(item.area);
  return [...set];
});

const TYPE_LABELS: Record<string, string> = {
  movie: '电影',
  series: '剧集',
  anime: '动漫',
  variety: '综艺',
  other: '其它',
};

/** 已选条件 chips：点击 × 即时清除该维度并重新加载 */
const sourceChips = computed(() => {
  const chips: Array<{ label: string; remove: () => void }> = [];
  const f = filters.value;
  if (f.type) {
    chips.push({ label: `类型：${TYPE_LABELS[f.type] ?? f.type}`, remove: () => removeFilter({ type: null }) });
  }
  if (f.yearFrom !== null || f.yearTo !== null) {
    const label =
      f.yearFrom !== null && f.yearTo !== null
        ? `${f.yearFrom}–${f.yearTo}`
        : f.yearFrom !== null
          ? `${f.yearFrom} 年后`
          : `${f.yearTo} 年前`;
    chips.push({ label: `年代：${label}`, remove: () => removeFilter({ yearFrom: null, yearTo: null }) });
  }
  if (f.area) {
    chips.push({ label: `地区：${f.area}`, remove: () => removeFilter({ area: null }) });
  }
  if (f.ext) {
    for (const [key, value] of Object.entries(f.ext)) {
      const dim = currentDimensions.value?.find((d) => d.key === key);
      const optLabel = dim?.options.find((o) => o.value === value)?.label ?? value;
      chips.push({
        label: `${dim?.name ?? key}：${optLabel}`,
        remove: () => {
          const ext = { ...f.ext };
          delete ext[key];
          removeFilter({ ext: Object.keys(ext).length > 0 ? ext : null });
        },
      });
    }
  }
  return chips;
});

const AVAILABILITY_LABELS: Record<LibraryAvailabilityFilter, string> = {
  available: '可播放',
  missing: '有缺失',
  permission_required: '需补充权限',
};

const VERSION_LABELS: Record<LibraryVersionFilter, string> = {
  single: '单版本',
  multi: '多版本',
};

const localChips = computed(() => {
  const chips: Array<{ label: string; remove: () => void }> = [];
  const q = localQuery.value;
  if (q.keyword) {
    chips.push({ label: `搜索：${q.keyword}`, remove: clearLocalKeyword });
  }
  if (q.rootId) {
    // 地址里存的是根 id（哈希），用户看不出来是哪个目录，所以 chip 念名字
    chips.push({
      label: `本地目录：${localRootNames.value[q.rootId] ?? '未命名目录'}`,
      remove: () => removeLocalFilter({ rootId: null }),
    });
  }
  if (q.mediaKind) {
    // 三种来源判得出的类型（电影 / 剧集）真的参与筛选了，「（未生效）」那三个字要摘掉；
    // 判不出的那三类仍带它，与上面的「本轮未生效的条件」说明同一口径
    const suffix = isDerivableKind(q.mediaKind) ? '' : '（未生效）';
    chips.push({
      label: `类型：${TYPE_LABELS[q.mediaKind] ?? q.mediaKind}${suffix}`,
      remove: () => removeLocalFilter({ mediaKind: null }),
    });
  }
  if (q.yearRange.from !== null || q.yearRange.to !== null) {
    chips.push({
      label: `年代：${localYearLabel(q.yearRange.from, q.yearRange.to)}`,
      remove: () => removeLocalFilter({ yearRange: { from: null, to: null } }),
    });
  }
  if (q.hasSubtitle !== null) {
    chips.push({
      label: `字幕：${q.hasSubtitle ? '有' : '无'}`,
      remove: () => removeLocalFilter({ hasSubtitle: null }),
    });
  }
  if (q.availability) {
    chips.push({
      label: `可用性：${AVAILABILITY_LABELS[q.availability]}`,
      remove: () => removeLocalFilter({ availability: null }),
    });
  }
  if (q.versionCount) {
    chips.push({
      label: `版本：${VERSION_LABELS[q.versionCount]}`,
      remove: () => removeLocalFilter({ versionCount: null }),
    });
  }
  // 四维（SE-02 批次 G）：chip 上原样念那一项的写法，不翻译也不归一——值是每个目录自己的 nfo 写的，
  // 改成「好看」的写法会让人以为筛的是另一个标签，而筛选确实是按整格相等比的。
  if (q.genre !== null) {
    chips.push({ label: `题材：${q.genre}`, remove: () => removeLocalFilter({ genre: null }) });
  }
  if (q.country !== null) {
    chips.push({ label: `地区：${q.country}`, remove: () => removeLocalFilter({ country: null }) });
  }
  if (q.actor !== null) {
    chips.push({ label: `演员：${q.actor}`, remove: () => removeLocalFilter({ actor: null }) });
  }
  if (q.director !== null) {
    chips.push({ label: `导演：${q.director}`, remove: () => removeLocalFilter({ director: null }) });
  }
  if (q.sort.by !== 'lastScannedAt') {
    // 排序不是一项「条件」，所以刻意不计进 `activeLocalFilterCount`（关键词 chip 同样不计）；
    // 但它必须能在这一屏被看见并被一键撤掉——用户看到的就是顺序，不该只能回弹层里改
    chips.push({
      label: `排序：${LIBRARY_SORT_LABELS[q.sort.by]}${q.sort.direction === 'asc' ? '（升序）' : ''}`,
      remove: () => removeLocalFilter({ sort: { by: 'lastScannedAt' } }),
    });
  }
  if (q.workIds.length > 0) {
    chips.push({
      label: `指定作品：${q.workIds.length} 项`,
      remove: () => removeLocalFilter({ workIds: [] }),
    });
  }
  return chips;
});

const activeChips = computed(() => (library.localMode ? localChips.value : sourceChips.value));

/* ---------- SE-02 批次 E：命名视图（把「筛选 + 排序」存成一键回得到的入口） ---------- */

/** 已存的视图。`[]` 有两种来源（真没存过 / 读失败），靠那句提示说明这一行是干什么的，不留看不懂的空白 */
const localViews = ref<LocalSavedView[]>([]);
/**
 * 正在应用哪一个。应用期间禁用整行 chip：`applyLocalLibraryState` 会中止上一轮请求，
 * 连点两下等于让第一下白跑，而用户看到的是两下都没反应。
 */
const applyingViewId = ref<string | null>(null);
/** 内联命名行的两种用途：`save` 存新视图、`rename` 只改名字。`null` = 收起 */
const viewForm = ref<{ mode: 'save' | 'rename'; viewId?: string } | null>(null);
const viewNameDraft = ref('');

/**
 * 命名输入行的默认文字：直接取屏上那几条已选 chip 的文案拼出来。
 * 不再另写一套读法——同一个条件在弹层、chip、视图名里念成三个样子，用户会数出三个功能。
 */
const viewNameSuggestion = computed(() =>
  localChips.value.length > 0 ? localChips.value.map((chip) => chip.label).join(' · ') : '全部作品',
);

async function reloadLocalViews(): Promise<void> {
  try {
    localViews.value = await listLocalSavedViews();
  } catch (e) {
    // 读不到视图只是少了几个快捷入口，不该把整个库页变成报错屏；但也不静默——留一行日志说明为什么是空的
    logger.warn('命名视图读取失败，本轮按没有视图处理', { error: e });
    localViews.value = [];
  }
}

function isViewActive(view: LocalSavedView): boolean {
  return sameSavedViewQuery(view.query, localQuery.value);
}

function openViewForm(mode: 'save' | 'rename', view?: LocalSavedView): void {
  viewForm.value = view ? { mode, viewId: view.id } : { mode };
  viewNameDraft.value = view ? view.name : viewNameSuggestion.value;
}

function closeViewForm(): void {
  viewForm.value = null;
  viewNameDraft.value = '';
}

async function commitViewForm(): Promise<void> {
  const form = viewForm.value;
  if (!form) return;
  try {
    if (form.mode === 'rename' && form.viewId) {
      await renameLocalSavedView(form.viewId, viewNameDraft.value);
      toast.success('已重命名视图');
    } else {
      const saved = await saveLocalSavedView(viewNameDraft.value, localQuery.value);
      toast.success(`已保存视图「${saved.name}」`);
    }
    closeViewForm();
  } catch (e) {
    // 空名 / 撞名 / 触顶的话术都在服务层，界面只负责念——两处各写一份就会说出不一样的人数
    toast.error(toErrorShape(e).message);
    return;
  }
  await reloadLocalViews();
}

async function applyView(view: LocalSavedView): Promise<void> {
  // 已经应用的视图再点一下 = 改名。应用它自己是可观察的无操作，那一下有空位；
  // 给每个 chip 再塞两个按钮会把这一行挤到看不见名字
  if (isViewActive(view)) {
    openViewForm('rename', view);
    return;
  }
  applyingViewId.value = view.id;
  try {
    // 归一化与回首页都在 store 里；地址回写走既有那条 `localQuery` 监视，这里不另拼一遍键
    await library.applyLocalLibraryState(view.query);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    applyingViewId.value = null;
  }
}

async function removeView(view: LocalSavedView): Promise<void> {
  const ok = await ui.confirm({
    title: `删除视图「${view.name}」？`,
    message: '只删这个快捷入口，片库内容和当前的筛选结果都不受影响。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    if (await removeLocalSavedView(view.id)) toast.success('已删除视图');
  } catch (e) {
    toast.error(toErrorShape(e).message);
    return;
  }
  await reloadLocalViews();
}

async function removeFilter(patch: Partial<LibraryFilters>): Promise<void> {
  try {
    await library.setFilters(patch);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function removeLocalFilter(patch: LibraryQueryInput): Promise<void> {
  try {
    await library.setLocalQuery(patch);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

const downloadedIds = computed(() =>
  downloads.tasks.filter((t) => t.status === 'completed').map((t) => t.mediaId),
);

const noEnabledSources = computed(() => sources.enabledSources.length === 0);
/**
 * 空态的原因分档（批次 C）。
 *
 * 旧的三档会把两件事说混：没选中分类时也叫「该分类暂无内容」，而「分类接口坏了」
 * 「源压根不给分类」「给了分类但这一页是空的」是三条不同的处置路径——
 * 第一条要先修连接或刷新订阅，第二条只能改走搜索，第三条换个分类就有。
 */
const sourceEmptyReason = computed<
  'no-source' | 'filtered' | 'category' | 'category-error' | 'search-only' | 'source'
>(() => {
  if (noEnabledSources.value) return 'no-source';
  if (sourceFilterCount.value > 0) return 'filtered';
  if (library.currentCategoryId) return 'category';
  if (library.categoryState === 'error') return 'category-error';
  if (library.categoryState === 'empty') return 'search-only';
  return 'source';
});

/**
 * 分类那一格的实况（批次 C）：坏在哪、是不是缓存，都要说得出，
 * 但不能因此把内容页一起判死——两者是独立的两件事。
 */
const categoryNotice = computed<{ tone: 'warning' | 'info'; text: string } | null>(() => {
  if (library.categoryState === 'error') {
    return {
      tone: 'warning',
      text: `分类没能加载：${library.categoryError?.message ?? '源侧分类接口异常'}。下方内容不受影响，可继续浏览或按片名搜索。`,
    };
  }
  if (library.categoriesFromCache && library.categoryError) {
    return {
      tone: 'info',
      text: `分类来自上次保存的缓存（本次刷新失败：${library.categoryError.message}）`,
    };
  }
  return null;
});

/** 内容这一格的来源：缓存就是缓存，附上本次回源失败的原文，不伪装成本次源数据 */
const itemsNotice = computed<{ tone: 'warning' | 'info'; text: string } | null>(() => {
  if (!library.itemsFromCache) return null;
  if (library.itemsCacheError) {
    return {
      tone: 'warning',
      text: `以下为本地缓存内容（本次未能从源刷新：${library.itemsCacheError.message}）`,
    };
  }
  return { tone: 'info', text: '以下为本地缓存内容，可能不是源上的最新列表' };
});

async function retryCategories(): Promise<void> {
  await library.loadCategories(true);
  if (library.categoryState === 'error') {
    toast.error(library.categoryError?.message ?? '分类仍然加载失败');
  }
}

function goSubscriptions(): void {
  void router.push({ name: 'subscriptions' });
}

const showSkeleton = computed(
  () => library.state === 'loading' && library.items.length === 0,
);
const showError = computed(() => library.state === 'error' && library.items.length === 0);
/**
 * 离线且无缓存（AC-92）：应展示空态「离线且无本地缓存」，而不是错误态「网络不可用 + 重试」。
 * 文案与 `StateView` 的 offline 分支保持一致。
 */
const showOfflineEmpty = computed(
  () => library.state === 'offline' && library.items.length === 0 && !showSkeleton.value,
);
const showEmpty = computed(
  () => library.state === 'empty' && !showSkeleton.value && !showError.value,
);
const stateText = computed(() => {
  if (isOffline.value) return '离线，仅显示缓存内容';
  return '没有更多了';
});

/**
 * 错误态补充说明（AC-110 / 17.6.4）：自动切换只会发生一次；手动选源则压根不换（批次 C）。
 * 停在错误态时明确告诉用户还有其它源可用，把决定权交回用户。
 */
const errorHint = computed(() => {
  if (library.error?.code === 'E_SOURCE_DISABLED') {
    return '可能原因：该源已被禁用。请在源管理中启用，或切换其他源。';
  }
  const alternatives = sources.enabledSources.filter(
    (source) => source.id !== sources.currentSourceId && source.health === 'ok',
  );
  if (library.fallbackPolicy === 'manual') {
    return alternatives.length > 0
      ? `这个源是你手动选中的，失败时不会自动换到别的源。可切换其他源（当前有 ${alternatives.length} 条标记为正常）。`
      : '这个源是你手动选中的，且没有其他标记为正常的线路。请到源管理检查或新增源。';
  }
  if (alternatives.length > 0) {
    return `可能原因：该线路已失效。可手动切换其他源（当前有 ${alternatives.length} 条可用线路）。`;
  }
  return '可能原因：该线路已失效，且没有其他可用线路。请到源管理检查或新增源。';
});

/*
 * 无限滚动的两条分页共用一个哨兵：本地模式用游标续作品投影，源模式用页号续爬虫结果。
 * 判据各走各的状态（`localHasMore` / `hasMore`），加载态也各判各的——混用会让本地翻到
 * 第二页时源侧的 `refreshing` 把哨兵卡住（或反过来）。
 */
const { sentinelRef, pause: pauseInfiniteScroll, resume: resumeInfiniteScroll } = useInfiniteScroll({
  hasMore: () => {
    if (library.localMode) return library.localHasMore && library.localIndexState === 'ready';
    return library.hasMore && !isOffline.value;
  },
  loading: () => {
    if (library.localMode) return library.localState === 'refreshing';
    return library.state === 'refreshing';
  },
  onLoadMore: async () => {
    if (library.localMode) {
      await loadLocalNextPage();
      return;
    }
    try {
      await library.loadNextPage();
      if (library.state === 'error') toast.error(library.error?.message ?? '加载失败');
    } catch (e) {
      toast.error(toErrorShape(e).message);
    }
  },
});

/*
 * HM-03A：离场即作废当次分页，返程补发被取消的首屏。
 *
 * 库页在 KeepAlive 名单里，去详情页不会卸载它——不主动收口的话，一次没人看的请求
 * 继续占着爬虫线程池（原生侧只有 8 条），而详情页正等着起播取址。
 * 与 `onBeforeRouteLeave` 的分工：那里清的是**视图装饰**（入场动画、放映台），
 * 这里清的是**数据请求**；用 activated/deactivated 而不是只在 route leave 里做，
 * 是因为 Tab 切走（库 → 首页）同样会失活，而那条路径不经过本页的 route leave 守卫。
 */
onDeactivated(() => {
  pauseInfiniteScroll();
  library.cancelPendingBrowse();
});

onActivated(() => {
  resumeInfiniteScroll();
  void library.resumePendingBrowse();
  if (library.localMode) {
    void loadLocalRoots();
    // 视图行同理：从详情页回来时可能已经在别处存过/删过，一次 kv 读不值一提，跳过的代价是列表假死
    void reloadLocalViews();
  }
});

onBeforeUnmount(() => {
  pauseInfiniteScroll();
  library.cancelPendingBrowse();
});

// 目录名有两个消费方：chips 的文案与筛选弹层的选项。进本地模式补拉一次，
// 否则「刚加的目录在筛选里看不见」；首装时这条也只多一次已缓存的读取。
watch(
  () => library.localMode,
  (local) => {
    if (!local) {
      // 离开本地模式把命名行收起：切回在线源再切回来，不该留着半截没提交的名字
      closeViewForm();
      return;
    }
    void loadLocalRoots();
    void reloadLocalViews();
  },
  { immediate: true },
);

/** 当前库页状态在地址上的形状（读写两端共用，免得两处各拼一份键） */
function currentLibraryQuery(): RouteQueryLike {
  return buildLibraryQuery({
    mode: library.localMode ? 'local' : 'source',
    sourceId: sources.currentSourceId ?? null,
    categoryId: library.currentCategoryId,
    filters: library.filters,
    localQuery: library.localQuery,
  });
}

/**
 * 把状态写回地址（B11）。用 `replace` 而不是 `push`：筛选不该往历史栈里堆，
 * 否则用户的返回键第一下只是「退掉一层筛选」，而不是离开这一页。
 */
function syncLibraryQuery(): void {
  void router.replace({ query: currentLibraryQuery() });
}

/**
 * 按地址恢复条件（B11）。
 *
 * 只在「这次路由变化确实落在库页」时读 query：`LibraryView` 在 `App.vue:271` 的
 * `KeepAlive :include` 名单里，失活后 setup 期建的 watcher 照常运行，而详情页跳转也带
 * `?sourceId=<条目所属源>`（`openDetail`）。不按路由名收口，从库页点进**异源**条目的详情
 * 就会让后台的库页切一次源，而切源会清掉分类与筛选（`libraryStore.openSource`），
 * 表现是「进详情再返回，自己筛的条件没了」。
 */
async function restoreLibraryQuery(): Promise<void> {
  const q = parseLibraryQuery(route.query as RouteQueryLike);
  if (q.mode === 'local') {
    await library.applyLocalLibraryState(q.localQuery);
    return;
  }
  if (q.sourceId && q.sourceId !== sources.currentSourceId) {
    await library.openSource(q.sourceId, { categoryId: q.categoryId, filters: q.filters });
  } else {
    await library.applyLibraryState({ categoryId: q.categoryId, filters: q.filters });
  }
}

onMounted(async () => {
  try {
    await sources.load();
    const query = route.query as RouteQueryLike;
    if (hasLibraryQuery(query)) {
      const q = parseLibraryQuery(query);
      if (q.mode === 'local') {
        await library.applyLocalLibraryState(q.localQuery);
      } else {
        await library.openSource(q.sourceId ?? sources.currentSource?.id ?? null, {
          categoryId: q.categoryId,
          filters: q.filters,
        });
      }
    } else {
      await library.openSource(sources.currentSource?.id ?? null);
    }
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
});

// 状态一变就同步进地址：分类 Tab、chips、筛选弹层、切源四条改法都走这一处收口。
// 不深 watch：`filters` 在 store 里只有整体替换（`libraryStore.ts:339/349/387/392/397/418`），
// 按对象身份比就能捕到每一次改动。
watch(
  () =>
    [
      library.localMode,
      sources.currentSourceId,
      library.currentCategoryId,
      library.filters,
      library.localQuery,
    ] as const,
  () => {
    if (route.name === 'library') syncLibraryQuery();
  },
);

// 地址是外部输入（刷新 / 粘贴链接 / 浏览器前进后退）：带条件就照它恢复，不带就保留现场并把地址补齐
watch(
  () => route.fullPath,
  () => {
    if (route.name !== 'library') return;
    const query = route.query as RouteQueryLike;
    if (!hasLibraryQuery(query)) {
      syncLibraryQuery();
      return;
    }
    if (sameLibraryQuery(query, currentLibraryQuery())) return;
    void restoreLibraryQuery();
  },
);

// 打开源选择时自动滚动到当前选中项
watch(sourceOpen, async (open) => {
  if (!open) return;
  resetSourceSearch();
  const currentId = sources.currentSourceId;
  if (!currentId) return;
  await nextTick();
  const el = document.querySelector(`[data-source-id="${currentId}"]`);
  el?.scrollIntoView({ block: 'center', behavior: 'instant' });
});

async function changeCategory(id: string | null): Promise<void> {
  try {
    await library.setCategory(id);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function applyFilters(next: LibraryFilters): Promise<void> {
  try {
    await library.setFilters(next);
    filterOpen.value = false;
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function resetFilters(): Promise<void> {
  filterOpen.value = false;
  localFilterOpen.value = false;
  if (library.localMode) {
    await library.resetLocalQuery();
    return;
  }
  await library.resetFilters();
}

/** 选择源列表：按名称排序 + 关键字过滤 */
const filteredSources = computed(() => {
  const keyword = committedSourceKeyword.value.trim().toLowerCase();
  const list = keyword
    ? sources.sources.filter((s) => s.name.toLowerCase().includes(keyword))
    : [...sources.sources];
  return list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
});

async function chooseSource(sourceId: string | null): Promise<void> {
  sourceOpen.value = false;
  resetSourceSearch();
  // 用户点名要这个源（批次 C 的 manual 档）：失败只记健康，不悄悄换成别的源
  await library.openSource(sourceId, undefined, { allowFallback: false });
  if (library.state === 'error') {
    toast.error(`${library.error?.message ?? '加载失败'}（已按你的选择停在该源，未自动切换）`);
  }
}

async function refresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    if (library.localMode) {
      await library.loadLocalFirstPage(true);
      if (library.localState === 'error') toast.error(library.localError?.message ?? '刷新失败');
    } else {
      await library.loadFirstPage(true);
      if (library.state === 'error') toast.error(library.error?.message ?? '刷新失败');
    }
  } finally {
    refreshing.value = false;
  }
}

function openDetail(item: MediaItem): void {
  void router.push({ name: 'detail', params: { mediaId: item.id }, query: { sourceId: item.sourceId } });
}

function openLongPress(item: MediaItem): void {
  quickItem.value = item;
  quickSheetOpen.value = true;
}

async function quickFavorite(): Promise<void> {
  const item = quickItem.value;
  if (!item) return;
  try {
    const added = await favorites.toggle({
      sourceId: item.sourceId,
      mediaId: item.id,
      title: item.title,
      posterUrl: item.posterUrl,
      type: item.type,
      year: item.year,
    });
    toast.success(added ? '已收藏' : '已取消收藏');
    quickSheetOpen.value = false;
  } catch (e) {
    // 写库失败必须出声：面板不关、卡片不变，用户只能从提示里知道这一下没存上
    toast.error(toErrorShape(e).message);
  }
}

function quickDownload(): void {
  const item = quickItem.value;
  if (!item) {
    return;
  }
  quickSheetOpen.value = false;
  void router.push({ name: 'detail', params: { mediaId: item.id }, query: { sourceId: item.sourceId } });
  toast.info('请在详情页选择需要下载的集数');
}

function quickDetail(): void {
  const item = quickItem.value;
  quickSheetOpen.value = false;
  if (item) openDetail(item);
}

/**
 * G-B02：长按海报起幕。
 * 量不到起点矩形（首帧前 / 无布局环境）就不凭空长一块舞台，直接给原来的长按菜单——
 * 入口比动效重要，宁可少一个效果也不能让「长按能做事」这条退化。
 */
function onPeek(payload: PeekRequest): void {
  if (!payload.rect) {
    openLongPress(payload.item);
    return;
  }
  peekPayload.value = { ...payload, rect: payload.rect };
}

function onPeekDismiss(reason: PeekDismissReason): void {
  const item = peekPayload.value?.item ?? null;
  peekPayload.value = null;
  // 松手没滑动 = 「我就是想先看一眼」，看完还是原来那三件事：收藏 / 下载 / 详情
  if (reason === 'release' && item) openLongPress(item);
}

/** 上滑播放：已下载直连本地文件（与下载页同一口径）；取不到帧则交给播放页自己找线路 */
function peekPlay(clip: PeekClip | null): void {
  const item = peekPayload.value?.item ?? null;
  peekPayload.value = null;
  if (!item) return;
  if (!clip) {
    void router.push({ name: 'player', params: { mediaId: item.id } });
    return;
  }
  void router.push({
    name: 'player',
    params: { mediaId: item.id, episodeId: clip.episodeId },
    query: { local: '1', ...(clip.lineId ? { lineId: clip.lineId } : {}) },
  });
}

/** 下滑收藏：直接复用长按面板的那一条，写库失败照样出声 */
function peekFavorite(): void {
  const item = peekPayload.value?.item ?? null;
  peekPayload.value = null;
  if (!item) return;
  quickItem.value = item;
  void quickFavorite();
}

function goSources(): void {
  void router.push('/settings');
}

function openSearch(): void {
  void router.push('/search');
}

function openSettings(): void {
  void router.push('/settings');
}
</script>

<template>
  <SafeArea tabbar data-route="library">
    <AppHeader title="媒体库" :settings="true" :search="true" command @search="openSearch" @settings="openSettings" @command="ui.openPalette()" />

    <OfflineBanner v-if="isOffline" />

    <div class="library-toolbar-wrap">
      <div class="library-mode-row">
        <SegmentedControl
          v-model="libraryModeChoice"
          :options="libraryModeOptions"
          label="片库查看方式"
          class="library-mode-row__control"
        />
        <p class="library-mode-row__hint">
          {{ library.localMode ? '按本地扫描结果浏览' : '按在线订阅源分类浏览' }}
        </p>
      </div>

      <template v-if="!library.localMode">
      <CategoryTabs
        :categories="library.categories"
        :model-value="library.currentCategoryId"
        @update:model-value="changeCategory"
      />

      <div class="library-toolbar">
        <button class="library-toolbar__btn" type="button" @click="sourceOpen = true">
          <span class="library-toolbar__label">源</span>
          <span class="library-toolbar__value truncate-1">
            {{ sources.currentSource?.name ?? '未选择' }}
          </span>
          <IconChevron :size="14" direction="down" />
        </button>

        <button class="library-toolbar__btn" type="button" @click="filterOpen = true">
          <span class="library-toolbar__label">筛选{{ activeFilterCount > 0 ? `（${activeFilterCount}）` : '' }}</span>
          <IconChevron :size="14" direction="down" />
        </button>

        <button
          class="library-toolbar__icon"
          type="button"
          aria-label="刷新"
          :disabled="refreshing"
          @click="refresh"
        >
          <IconRefresh :size="18" />
        </button>
      </div>

      <!-- G-B01：色相墙入口 -->
      <div class="library-hue">
        <button class="library-hue__toggle" type="button" :aria-pressed="hueOn" @click="hueOn = !hueOn">
          <span class="library-hue__rainbow" aria-hidden="true" />
          <span>色相墙</span>
        </button>
        <p v-if="!hueOn" class="library-hue__hint">按海报主色重排整面墙</p>
      </div>
      </template>

      <template v-else>
        <div class="library-toolbar">
          <input
            class="library-toolbar__search"
            type="search"
            :value="localKeywordDraft"
            placeholder="搜片名 / 目录 / 文件名"
            aria-label="搜索本地片库"
            @input="onLocalKeywordInput"
          />
          <button class="library-toolbar__btn" type="button" @click="localFilterOpen = true">
            <span class="library-toolbar__label">筛选{{ activeLocalFilterCount > 0 ? `（${activeLocalFilterCount}）` : '' }}</span>
            <IconChevron :size="14" direction="down" />
          </button>
          <p class="library-mode-row__local-summary truncate-1">{{ localSummaryText }}</p>
          <button
            class="library-toolbar__icon"
            type="button"
            aria-label="刷新"
            :disabled="refreshing"
            @click="refresh"
          >
            <IconRefresh :size="18" />
          </button>
        </div>

        <!--
          SE-02 批次 E：命名视图。放在工具栏这一行而不是筛选弹层里——弹层编辑的是一份草稿，
          「保存」要的是当前生效的条件，把入口做在草稿里等于让它去读别人的现场（也会被弹层自己挡住）。
        -->
        <div class="library-views">
          <div class="library-views__row">
            <span class="library-views__label">视图</span>
            <ul v-if="localViews.length > 0" class="library-views__list">
              <li
                v-for="view in localViews"
                :key="view.id"
                class="library-view"
                :class="{ 'library-view--active': isViewActive(view) }"
              >
                <button
                  class="library-view__main"
                  type="button"
                  :title="view.name"
                  :aria-label="isViewActive(view) ? `重命名视图 ${view.name}` : `应用视图 ${view.name}`"
                  :disabled="applyingViewId !== null"
                  :aria-pressed="isViewActive(view)"
                  @click="applyView(view)"
                >
                  <span class="truncate-1">{{ view.name }}</span>
                </button>
                <button
                  class="library-view__remove"
                  type="button"
                  :aria-label="`删除视图 ${view.name}`"
                  :disabled="applyingViewId !== null"
                  @click="removeView(view)"
                >
                  <IconClose :size="12" />
                </button>
              </li>
            </ul>
            <p v-else class="library-views__empty">还没有存过的条件</p>
            <button
              class="library-views__save"
              type="button"
              :aria-expanded="viewForm !== null"
              @click="viewForm ? closeViewForm() : openViewForm('save')"
            >
              {{ viewForm ? '收起' : '保存当前' }}
            </button>
          </div>

          <div v-if="viewForm" class="library-views__form">
            <input
              class="library-views__input"
              type="text"
              :value="viewNameDraft"
              :placeholder="viewForm.mode === 'rename' ? '视图名称' : '给这套条件起个名'"
              :aria-label="viewForm.mode === 'rename' ? '重命名视图' : '新视图名称'"
              @input="viewNameDraft = ($event.target as HTMLInputElement).value"
              @keyup.enter="commitViewForm"
              @keyup.esc="closeViewForm"
            />
            <button class="library-views__submit" type="button" @click="commitViewForm">
              {{ viewForm.mode === 'rename' ? '改名' : '保存' }}
            </button>
            <p class="library-views__hint">
              {{
                viewForm.mode === 'rename'
                  ? '只改名字，条件不动。'
                  : '存的是关键词、筛选与排序；翻到第几页不存，同名会覆盖成现在的条件。视图只在本机生效，不随备份换机。'
              }}
            </p>
          </div>
        </div>
      </template>
    </div>

    <!--
      批次 C：分类与内容各说各的实况。分类这一格坏了不再连带把内容页判死，
      但也不能闷着不吭声——用户看到的「少了分类 Tab」得有一句解释和两条出路。
    -->
    <div
      v-if="!library.localMode && categoryNotice"
      class="library-notice"
      :class="`library-notice--${categoryNotice.tone}`"
      :role="categoryNotice.tone === 'warning' ? 'alert' : 'status'"
    >
      <span class="library-notice__text">{{ categoryNotice.text }}</span>
      <button class="library-notice__btn" type="button" @click="retryCategories">重试分类</button>
      <button class="library-notice__btn" type="button" @click="openSearch">按片名搜索</button>
    </div>

    <template v-if="!library.localMode && hueOn">
      <div class="library-hue-panel">
        <HueSpectrumBar v-model:hue="hueCenter" :window="hueWindow" />
        <div class="library-hue-panel__row">
          <SegmentedControl v-model="hueWindowChoice" :options="HUE_WINDOWS" label="色相窗宽" />
          <p class="library-hue-panel__stats" role="status">
            命中 {{ hueStats.hit }}
            <template v-if="hueStats.outside > 0"> · 窗外 {{ hueStats.outside }}</template>
            <template v-if="hueStats.unknown > 0"> · 未取色 {{ hueStats.unknown }}</template>
            <template v-if="hueStats.probing > 0">（取色中 {{ hueStats.probing }}）</template>
          </p>
        </div>
        <p class="library-hue-panel__note">主色读自已有取色缓存，只为新载入的少量海报补取色；未取色的排在末尾。</p>
      </div>
    </template>

    <!-- 已选条件：点 × 即时清除（不必进筛选弹层） -->
    <div v-if="activeChips.length > 0" class="library-active-filters" role="list">
      <button
        v-for="chip in activeChips"
        :key="chip.label"
        class="library-active-filters__chip"
        type="button"
        role="listitem"
        :aria-label="`清除筛选 ${chip.label}`"
        @click="chip.remove"
      >
        <span class="truncate-1">{{ chip.label }}</span>
        <IconClose :size="12" />
      </button>
    </div>

    <!-- 本地模式的三句实况披露：条件未生效 / 这一页扫到上限 / 本轮没重建 -->
    <div v-if="library.localMode && localNotes.length > 0" class="library-local-notes">
      <p v-for="note in localNotes" :key="note">{{ note }}</p>
    </div>

    <PullToRefresh :loading="refreshing" @refresh="refresh">
    <div class="library-body" data-scroll="page">
      <template v-if="library.localMode">
        <!-- 索引已就绪：这一屏才是「查过了」，空与有都据实说 -->
        <template v-if="library.localIndexState === 'ready'">
          <div v-if="showLocalSkeleton" class="library-local-loading" role="status">
            <LoadingSpinner :size="22" label="正在查询本地片库" />
            <span>正在读取本地作品…</span>
          </div>

          <template v-else-if="showLocalEmpty">
            <EmptyState
              v-if="localEmptyReason === 'filtered'"
              variant="search"
              title="没有符合条件的本地作品"
              :description="localFilteredEmptyDescription"
              action-text="清除筛选"
              @action="resetFilters"
            />
            <EmptyState
              v-else
              variant="box"
              title="这些目录里没有可浏览的作品"
              description="索引已建立，但没有一个目录含可播放的视频文件。往目录里放好片子后，回首页跑一轮本地扫描即可。"
              action-text="重新查询"
              @action="refresh"
            />
          </template>

          <template v-else>
            <div v-if="library.localState === 'error'" class="library-inline-error" role="alert">
              <span>{{ library.localError?.message ?? '读取本地作品失败，以下为已取到的内容' }}</span>
              <button class="btn btn--secondary btn--sm" type="button" @click="refresh">重试</button>
            </div>

            <LocalWorkList
              :items="library.localItems"
              :root-names="localRootNames"
              @review="openLocalReview"
              @poster="openLocalPoster"
              @versions="(target) => { versionTarget = target; versionOpen = true; }"
              @collect="collectLocalWork"
            />

            <p class="library-local-tip">
              点作品名选择集数与文件版本；只有能从文件名认出集号的作品才能给出可靠的集列表。
            </p>

            <div ref="sentinelRef" class="library-sentinel" aria-hidden="true" />

            <LoadMoreFooter
              :loading="library.localState === 'refreshing'"
              :has-more="library.localHasMore"
              :failed="library.localState === 'error' && library.localItems.length > 0"
              :no-more-text="stateText"
              @load-more="loadLocalNextPage"
            />
          </template>
        </template>

        <!-- 排队或正在重建：给出逐根进度，并留一条取消路径 -->
        <div v-else-if="library.localIndexState === 'pending'" class="library-local-index" role="status">
          <div class="library-local-index__head">
            <LoadingSpinner :size="20" label="正在建立本地作品索引" />
            <p class="library-local-index__title">正在建立作品索引</p>
          </div>
          <p class="library-local-index__desc">
            一轮完整扫描跑完后，按目录重建作品投影；建好会自动载入这一屏。
          </p>
          <ul class="library-local-index__list">
            <li v-for="line in localPendingLines" :key="line">{{ line }}</li>
          </ul>
          <button class="btn btn--secondary btn--md" type="button" @click="cancelLocalRebuild">
            取消建立
          </button>
        </div>

        <!-- 重建失败：说清是哪一个根、为什么，不把失败说成「本地没内容」 -->
        <template v-else-if="library.localIndexState === 'failed'">
          <EmptyState
            variant="source"
            title="作品索引建立失败"
            :description="localPendingLines[0] ?? '投影重建过程出错，已有的扫描结果没有被覆盖。'"
            action-text="重试建立索引"
            @action="rebuildLocalIndex"
          />
          <ul v-if="localPendingLines.length > 1" class="library-local-index__list">
            <li v-for="line in localPendingLines" :key="line">{{ line }}</li>
          </ul>
          <div class="library-local-index__actions">
            <button class="btn btn--secondary btn--md" type="button" @click="setLibraryMode(false)">
              返回在线源
            </button>
          </div>
        </template>

        <!-- 从没建过投影：这一屏是「还没查」，不是「查了没有」 -->
        <template v-else>
          <EmptyState
            variant="box"
            title="还没有本地作品索引"
            description="媒体库需要一轮完整扫描才能按目录列出本地作品。建立索引只会读取已授权目录的现有扫描结果，不会重新扫描文件。"
            action-text="建立索引"
            @action="rebuildLocalIndex"
          />
          <div class="library-local-index__actions">
            <button class="btn btn--secondary btn--md" type="button" @click="setLibraryMode(false)">
              返回在线源
            </button>
          </div>
        </template>
      </template>

      <template v-else>
      <!-- loading -->
      <template v-if="showSkeleton">
        <PosterGrid :items="[]" loading :skeleton-count="6" />
      </template>

      <!-- 离线且无缓存（AC-92）：空态而非错误态 -->
      <EmptyState
        v-else-if="showOfflineEmpty"
        variant="box"
        title="离线且无本地缓存"
        description="当前没有网络，本地也没有缓存内容；连接网络后刷新即可加载。"
        action-text="连接网络后刷新"
        @action="refresh"
      />

      <!-- error（无缓存） -->
      <ErrorState
        v-else-if="showError"
        :error="library.error"
        :hint="errorHint"
        back-text="返回首页"
        @retry="refresh"
        @back="router.replace('/')"
      >
        <template #extra>
          <button class="btn btn--secondary btn--md" type="button" @click="sourceOpen = true">
            切换其他源
          </button>
        </template>
      </ErrorState>

      <!-- empty：按原因分开给话（批次 C），每条都要有能立刻做的下一步 -->
      <template v-else-if="showEmpty">
        <EmptyState
          v-if="sourceEmptyReason === 'no-source'"
          variant="source"
          title="没有启用的源"
          description="去源管理启用一个源，或新增你自己的源"
          action-text="去启用"
          @action="goSources"
        />
        <EmptyState
          v-else-if="sourceEmptyReason === 'filtered'"
          variant="search"
          title="没有符合条件的内容"
          description="试试放宽筛选条件，或清除筛选后刷新"
          action-text="清除筛选"
          secondary-action-text="按片名搜索"
          @action="resetFilters"
          @secondary-action="openSearch"
        />
        <EmptyState
          v-else-if="sourceEmptyReason === 'category-error'"
          variant="source"
          title="分类接口没打通，这一屏列不出东西"
          description="内容是单独的一格：上方要是有海报，那是本地缓存的。可以先按片名搜索，或去订阅管理刷新一次这个源。"
          action-text="按片名搜索"
          secondary-action-text="更新订阅"
          @action="openSearch"
          @secondary-action="goSubscriptions"
        />
        <EmptyState
          v-else-if="sourceEmptyReason === 'search-only'"
          variant="source"
          title="这个源没给出可浏览的分类"
          description="不少订阅源只提供搜索与播放，不提供分类列表——这类源从搜索进去是能播的。要恢复分类墙可去订阅管理刷新一次。"
          action-text="按片名搜索"
          secondary-action-text="更新订阅"
          @action="openSearch"
          @secondary-action="goSubscriptions"
        />
        <EmptyState
          v-else-if="sourceEmptyReason === 'source'"
          variant="box"
          title="这个源没有返回可浏览的内容"
          description="分类是正常的，但首页列表是空的，多半是源侧线路调整。可以先换个分类，或按片名搜索。"
          action-text="刷新"
          secondary-action-text="按片名搜索"
          @action="refresh"
          @secondary-action="openSearch"
        />
        <EmptyState
          v-else
          variant="box"
          title="该分类暂无内容"
          description="换个分类或刷新试试"
          action-text="刷新"
          secondary-action-text="看全部"
          @action="refresh"
          @secondary-action="changeCategory(null)"
        />
      </template>

      <!-- success -->
      <template v-else>
        <div v-if="library.state === 'error' || library.error" class="library-inline-error" role="alert">
          <span>{{ library.error?.message ?? '刷新失败，以下为上次加载的内容' }}</span>
          <button class="btn btn--secondary btn--sm" type="button" @click="refresh">重试</button>
        </div>

        <div
          v-if="itemsNotice"
          class="library-notice"
          :class="`library-notice--${itemsNotice.tone}`"
          :role="itemsNotice.tone === 'warning' ? 'alert' : 'status'"
        >
          <span class="library-notice__text">{{ itemsNotice.text }}</span>
          <button class="library-notice__btn" type="button" @click="refresh">从源刷新</button>
        </div>

        <PosterGrid
          :items="hueOn ? hueItems : library.items"
          :downloaded-ids="downloadedIds"
          :enter-animation="cellsEnter && !hueOn"
          :flip="hueOn"
          :peek="true"
          @select="openDetail"
          @longpress="openLongPress"
          @peek="onPeek"
        />

        <div ref="sentinelRef" class="library-sentinel" aria-hidden="true" />

        <LoadMoreFooter
          :loading="library.state === 'refreshing'"
          :has-more="library.hasMore && !isOffline"
          :failed="library.state === 'error' && library.items.length > 0"
          :no-more-text="stateText"
          @load-more="library.loadNextPage()"
        />
      </template>
      </template>
    </div>
    </PullToRefresh>

    <!-- 源选择 -->
    <BottomSheet v-model="sourceOpen" title="选择源">
      <div class="source-picker">
        <div class="source-picker__search">
          <svg class="source-picker__search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4.35-4.35" />
          </svg>
          <input
            v-model="sourceSearchKeyword"
            class="source-picker__search-input"
            type="search"
            placeholder="搜索源名称…"
            autocomplete="off"
          />
          <button
            v-if="sourceSearchKeyword"
            class="source-picker__search-clear"
            type="button"
            aria-label="清除搜索"
            @click="resetSourceSearch"
          >
            <IconClose :size="14" />
          </button>
        </div>
        <ul class="sheet-list source-picker__list">
          <li v-if="!sourceSearchKeyword">
            <button
              class="sheet-list__item"
              :class="{ 'sheet-list__item--active': sources.currentSourceId === null }"
              type="button"
              @click="chooseSource(null)"
            >
              全部已启用源
            </button>
          </li>
          <li v-for="source in filteredSources" :key="source.id" :data-source-id="source.id">
            <button
              class="sheet-list__item"
              :class="{
                'sheet-list__item--active': sources.currentSourceId === source.id,
                'sheet-list__item--disabled': !source.enabled,
              }"
              type="button"
              :disabled="!source.enabled"
              @click="chooseSource(source.id)"
            >
              <span class="truncate-1 source-picker__item-name">{{ source.name }}</span>
              <!--
                批次 C：体检过但没通过的源照样留在名单里，只是把状态念出来。
                藏掉它等于让用户以为订没有——「下拉里没有」比「下拉里有但标了红」更难解释。
              -->
              <HealthBadge
                v-if="source.enabled"
                class="source-picker__health"
                :health="source.health"
                :last-error-code="source.lastErrorCode"
              />
              <span v-if="!source.enabled" class="sheet-list__hint">已禁用</span>
            </button>
          </li>
        </ul>
        <p v-if="filteredSources.length === 0" class="sheet-empty">
          {{ sourceSearchKeyword ? '没有匹配的源' : '还没有配置任何源' }}
        </p>
        <p v-else class="source-picker__note">
          选中的源失败时只标记健康状态，不会自动换成别的源；标为「无法连接」「空壳」的源也可以选，只是大概率打不开。
        </p>
      </div>
    </BottomSheet>

    <!-- 筛选 -->
    <FilterSheet
      v-model="filterOpen"
      :filters="filters"
      :dimensions="currentDimensions"
      :areas="areas"
      @apply="applyFilters"
      @reset="resetFilters"
    />

    <!-- 本地片库筛选：只消费 LibraryQuery，本批给不出真值的维度在弹层里禁用并写明原因 -->
    <LibraryFilterSheet
      v-if="library.localMode"
      v-model="localFilterOpen"
      :query="localQuery"
      @apply="applyLocalFilters"
      @reset="resetFilters"
    />

    <!-- 识别结果待确认面板（MD-01 批次 C）：只由作品行的徽标打开，与播放入口无关 -->
    <LocalParseReviewSheet
      v-if="library.localMode"
      v-model="localReviewOpen"
      :target="localReviewTarget"
      :root-name="localRootNames[localReviewTarget?.rootId ?? ''] ?? null"
    />

    <!-- 换封面面板（MD-03 批次 C）：同样只由作品行的按钮打开 -->
    <LocalPosterSheet
      v-if="library.localMode"
      v-model="localPosterOpen"
      :target="localPosterTarget"
      :root-name="localRootNames[localPosterTarget?.rootId ?? ''] ?? null"
    />

    <!-- PL-01：选集 + 选版本，选中后带 work/ep/file 进播放页 -->
    <VersionSheet
      v-if="library.localMode"
      v-model="versionOpen"
      :work-id="versionTarget?.workId ?? null"
      :title="versionTarget?.title ?? ''"
      @select="onVersionSelected"
    />

    <!-- HI-02：收进片单。只由作品行的按钮打开，片单归属由弹层自己记账 -->
    <CollectionSheet v-if="library.localMode" v-model="collectionSheetOpen" :target="collectionTarget" />

    <!-- 长按快捷 -->
    <BottomSheet v-model="quickSheetOpen" :title="quickItem?.title ?? '操作'">
      <ul class="sheet-list">
        <li>
          <button class="sheet-list__item" type="button" @click="quickFavorite">
            {{ quickItem && favorites.isFavorite(quickItem.sourceId, quickItem.id) ? '取消收藏' : '收藏' }}
          </button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="quickDownload">下载</button>
        </li>
        <li>
          <button class="sheet-list__item" type="button" @click="quickDetail">查看详情</button>
        </li>
      </ul>
    </BottomSheet>

    <!-- 长按放映（G-B02）：起点是卡片海报区，收起后按原因决定要不要接上上面的面板 -->
    <PosterPeek
      v-if="peekPayload"
      :key="peekPayload.item.id"
      :item="peekPayload.item"
      :anchor="peekPayload.rect"
      :origin="peekPayload.origin"
      @play="peekPlay"
      @favorite="peekFavorite"
      @dismiss="onPeekDismiss"
    />
  </SafeArea>
</template>

<style scoped>
.library-toolbar-wrap {
  flex: 0 0 auto;
  border-bottom: var(--border-default);
}

.library-mode-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 52px;
  padding: var(--space-2) var(--layout-page-padding-x) 0;
}

.library-mode-row__control {
  flex: 0 0 auto;
}

.library-mode-row__hint {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
}

.library-mode-row__local-summary {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-14);
}

.library-active-filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-2) var(--layout-page-padding-x) 0;
}

.library-active-filters__chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  max-width: 100%;
  min-height: 28px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-brand-soft);
  border: 1px solid var(--color-brand);
  color: var(--color-brand-text);
  font: var(--text-caption);
}

.library-active-filters__chip span {
  min-width: 0;
}

.library-toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 40px;
  padding: 0 var(--layout-page-padding-x) 0;
}

.library-toolbar__btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  max-width: 46%;
  height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font: var(--text-caption);
  font-family: var(--font-family-base);
  font-size: var(--font-size-14);
}

.library-toolbar__search {
  flex: 1 1 auto;
  min-width: 96px;
  height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-family: var(--font-family-base);
  font-size: var(--font-size-14);
  outline: none;
}

.library-toolbar__search::placeholder {
  color: var(--color-text-tertiary);
}

.library-toolbar__search:focus-visible {
  box-shadow: 0 0 0 2px var(--color-accent);
}

.library-toolbar__label {
  color: var(--color-text-tertiary);
}

.library-toolbar__value {
  min-width: 0;
  color: var(--color-text-primary);
  font-weight: var(--font-weight-medium);
}

.library-toolbar__icon {
  margin-left: auto;
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--color-text-secondary);
}

.library-toolbar__icon:active {
  background-color: var(--color-overlay-press-strong);
}

/*
 * SE-02 批次 E：命名视图行。
 * 整行横向可滑而不是换行——这一行下面已经跟着条件 chip 与说明文字，
 * 视图 chip 折成两三行会把「筛选结果」挤出首屏，而视图是低频操作。
 */
.library-views {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0 var(--layout-page-padding-x) var(--space-2);
}

.library-views__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.library-views__label {
  flex: 0 0 auto;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  font-family: var(--font-family-base);
}

.library-views__list {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  gap: var(--space-2);
  overflow-x: auto;
  /* 上下各留 2px：chip 的 `::after` 触控扩展不能被 overflow 裁掉 */
  padding: 2px 0;
  scrollbar-width: none;
}

.library-views__list::-webkit-scrollbar {
  display: none;
}

.library-views__empty {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
}

.library-views__save {
  flex: 0 0 auto;
  height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-brand-text);
  font: var(--text-caption);
  font-family: var(--font-family-base);
}

.library-views__save:active {
  background-color: var(--color-overlay-press);
}

.library-view {
  display: inline-flex;
  align-items: stretch;
  flex: 0 0 auto;
  height: 32px;
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
}

.library-view__main {
  position: relative;
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 190px;
  padding: 0 var(--space-1) 0 var(--space-3);
  color: var(--color-text-primary);
  font: var(--text-caption);
  font-family: var(--font-family-base);
}

/* 名字可能长达 24 字，视觉上截断后完整名称要还能读到（标题悬浮 + 无障碍名都取全名） */
.library-view__main span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.library-view__main::after {
  content: '';
  position: absolute;
  inset: -2px 0;
}

/* 当前正对着这一屏的视图：整枚 chip 着色，而不是只把文字换色——半颗药丸变色像是坏了 */
.library-view--active {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
}

.library-view--active .library-view__main {
  color: var(--color-brand-text);
  font-weight: var(--font-weight-medium);
}

.library-view__main:disabled,
.library-view__remove:disabled {
  color: var(--color-text-disabled);
}

.library-view__remove {
  position: relative;
  flex: 0 0 auto;
  width: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 0 var(--radius-full) var(--radius-full) 0;
  color: var(--color-text-tertiary);
  transition: var(--transition-color);
}

.library-view__remove::after {
  content: '';
  position: absolute;
  inset: -2px;
}

.library-view__remove:active {
  color: var(--color-text-primary);
  background-color: var(--color-overlay-press);
}

.library-views__form {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.library-views__input {
  flex: 1 1 140px;
  min-width: 0;
  height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font-family: var(--font-family-base);
  font-size: var(--font-size-14);
  outline: none;
}

.library-views__input::placeholder {
  color: var(--color-text-tertiary);
}

.library-views__input:focus-visible {
  box-shadow: 0 0 0 2px var(--color-accent);
}

.library-views__submit {
  flex: 0 0 auto;
  height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-brand);
  color: var(--color-brand-ink);
  font: var(--text-caption);
  font-family: var(--font-family-base);
}

.library-views__hint {
  flex: 1 1 100%;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
}

/* G-B01：色相墙。入口常驻工具区（跟着 sticky 头部一起滚不丢），面板在头部下方展开。 */
.library-hue {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 0 var(--layout-page-padding-x) var(--space-3);
}

.library-hue__toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  height: 32px;
  padding: 0 var(--space-3);
  border: 1px solid transparent;
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  color: var(--color-text-secondary);
  font-family: var(--font-family-base);
  font-size: var(--font-size-14);
}

.library-hue__toggle[aria-pressed='true'] {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
}

/* 色相环摊平的一条，关掉/打开都在——它是这个开关的「图标」，也提醒这里会动颜色 */
.library-hue__rainbow {
  width: 26px;
  height: 8px;
  border-radius: var(--radius-full);
  background-image: linear-gradient(
    90deg,
    hsl(0deg 75% 55%),
    hsl(60deg 75% 50%),
    hsl(130deg 60% 42%),
    hsl(190deg 70% 48%),
    hsl(240deg 75% 60%),
    hsl(300deg 65% 55%),
    hsl(360deg 75% 55%)
  );
}

.library-hue__hint {
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
}

.library-hue-panel {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--layout-page-padding-x);
  border-bottom: var(--border-default);
}

.library-hue-panel__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.library-hue-panel__stats {
  color: var(--color-text-secondary);
  font-size: var(--font-size-12);
}

.library-hue-panel__note {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-12);
}

.library-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--layout-page-padding-x) var(--layout-tabbar-safe);
}

.library-inline-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.library-inline-error span {
  flex: 1 1 auto;
  min-width: 0;
}

/* ---------- 批次 C：分类/缓存来源的实况披露 ---------- */

.library-notice {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: var(--space-2) var(--layout-page-padding-x) 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.library-notice--warning {
  background-color: var(--color-warning-soft);
  border-color: var(--color-warning);
}

.library-notice--info {
  background-color: var(--color-info-soft);
  border-color: var(--color-info);
}

.library-notice__text {
  flex: 1 1 auto;
  min-width: 0;
}

.library-notice__btn {
  flex: 0 0 auto;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-caption);
  white-space: nowrap;
}

.library-notice__btn:active {
  background-color: var(--color-bg-pressed);
}

.library-sentinel {
  height: 1px;
}

/* ---------- HM-02B 批次 D：本地片库这一侧的三句披露与三屏占位 ---------- */

.library-local-notes {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: var(--space-2) var(--layout-page-padding-x) 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.library-local-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 120px;
  padding: var(--space-5) 0;
  font: var(--text-label);
  color: var(--color-text-secondary);
}

/* 列表底部那句「为什么点不开」：说明性文字，比每行挂个禁用态更安静 */
.library-local-tip {
  margin-top: var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.library-local-index {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
}

.library-local-index__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.library-local-index__title {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.library-local-index__desc {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.library-local-index__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-secondary);
  list-style: disc;
  padding-left: var(--space-4);
}

.library-local-index__actions {
  display: flex;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--layout-page-padding-x) var(--space-5);
}

.sheet-list {
  display: flex;
  flex-direction: column;
}

.sheet-list__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 52px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  text-align: left;
}

.sheet-list__item--active {
  color: var(--color-brand-text);
}

.sheet-list__item--disabled {
  color: var(--color-text-disabled);
}

.sheet-list__hint {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.sheet-empty {
  padding: var(--space-5) 0;
  text-align: center;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 源选择器：搜索 + 列表 */
.source-picker {
  display: flex;
  flex-direction: column;
}

.source-picker__search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 0 var(--space-3) var(--space-3);
}

.source-picker__search-icon {
  position: absolute;
  left: var(--space-3);
  width: 16px;
  height: 16px;
  color: var(--color-text-tertiary);
  pointer-events: none;
}

.source-picker__search-input {
  width: 100%;
  min-height: 40px;
  padding: 0 var(--space-6) 0 var(--space-8);
  border-radius: var(--radius-md);
  border: var(--border-default);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-body);
  outline: none;
  transition: var(--transition-color);
}

.source-picker__search-input:focus {
  border-color: var(--color-brand);
}

.source-picker__search-input::placeholder {
  color: var(--color-text-tertiary);
}

.source-picker__search-clear {
  position: absolute;
  right: var(--space-2);
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--color-text-tertiary);
  transition: var(--transition-color);
}

.source-picker__search-clear:hover {
  background-color: var(--color-bg-pressed);
  color: var(--color-text-secondary);
}

.source-picker__list {
  max-height: 50vh;
  overflow-y: auto;
}

.source-picker__item-name {
  flex: 0 1 auto;
  min-width: 0;
}

.source-picker__health {
  flex: 0 0 auto;
  margin-left: auto;
}

.source-picker__note {
  margin-top: var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
