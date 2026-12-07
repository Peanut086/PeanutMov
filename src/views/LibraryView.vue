<script setup lang="ts">
/**
 * 媒体库海报墙（页面蓝图 §3）
 *
 * 分类 Tab + 工具行（源选择 / 筛选 / 刷新）+ 2:3 海报网格 + 无限滚动。
 * 四态：loading 骨架（Tab/工具行保持真实渲染）/ empty（三种原因分别给行动）/
 * error（已有数据保留）/ offline（缓存 + hasMore=false）。
 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, nextTick } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import type { LibraryFilters, MediaItem } from '@/types';
import type {
  LibraryAvailabilityFilter,
  LibraryQueryInput,
  LibraryVersionFilter,
} from '@/types/libraryQuery';

import AppHeader from '@/components/layout/AppHeader.vue';
import SafeArea from '@/components/layout/SafeArea.vue';
import OfflineBanner from '@/components/common/OfflineBanner.vue';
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
import SegmentedControl from '@/components/common/SegmentedControl.vue';
import IconRefresh from '@/components/icons/IconRefresh.vue';
import IconChevron from '@/components/icons/IconChevron.vue';
import IconClose from '@/components/icons/IconClose.vue';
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
import { useInfiniteScroll } from '@/composables/useInfiniteScroll';
import { useDebounce } from '@/composables/useDebounce';
import { HUE_WINDOW_DEFAULT, HUE_WINDOWS, useHueWall } from '@/composables/useHueWall';
import { useOnlineStatus } from '@/composables/useOnlineStatus';
import { useToast } from '@/composables/useToast';
import { toErrorShape } from '@/shared/errors';

/* 详情页返回要缓存实例（App.vue 的 KeepAlive include），名字必须显式声明 */
defineOptions({ name: 'LibraryView' });

const router = useRouter();
const route = useRoute();
const library = useLibraryStore();
const sources = useSourceStore();
const downloads = useDownloadStore();
const favorites = useFavoriteStore();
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
  { value: 'local', label: '本地片库', disabled: !library.localAvailable },
]);

async function setLibraryMode(local: boolean): Promise<void> {
  filterOpen.value = false;
  sourceOpen.value = false;
  try {
    await library.setMode(local);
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
  if (q.rootId) {
    chips.push({ label: `本地目录：${q.rootId}`, remove: () => removeLocalFilter({ rootId: null }) });
  }
  if (q.mediaKind) {
    chips.push({
      label: `类型：${TYPE_LABELS[q.mediaKind] ?? q.mediaKind}`,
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
  if (q.workIds.length > 0) {
    chips.push({
      label: `指定作品：${q.workIds.length} 项`,
      remove: () => removeLocalFilter({ workIds: [] }),
    });
  }
  return chips;
});

const activeChips = computed(() => (library.localMode ? localChips.value : sourceChips.value));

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
const sourceEmptyReason = computed<'no-source' | 'filtered' | 'category'>(() => {
  if (noEnabledSources.value) return 'no-source';
  if (sourceFilterCount.value > 0) return 'filtered';
  return 'category';
});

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
 * 错误态补充说明（AC-110 / 17.6.4）：自动切换只会发生一次；
 * 停在错误态时明确告诉用户还有其它源可用，把决定权交回用户。
 */
const errorHint = computed(() => {
  if (library.error?.code === 'E_SOURCE_DISABLED') {
    return '可能原因：该源已被禁用。请在源管理中启用，或切换其他源。';
  }
  const alternatives = sources.enabledSources.filter(
    (source) => source.id !== sources.currentSourceId && source.health === 'ok',
  );
  if (alternatives.length > 0) {
    return `可能原因：该线路已失效。可手动切换其他源（当前有 ${alternatives.length} 条可用线路）。`;
  }
  return '可能原因：该线路已失效，且没有其他可用线路。请到源管理检查或新增源。';
});

const { sentinelRef, pause: pauseInfiniteScroll, resume: resumeInfiniteScroll } = useInfiniteScroll({
  hasMore: () => !library.localMode && library.hasMore && !isOffline.value,
  loading: () => library.state === 'refreshing',
  onLoadMore: async () => {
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
});

onBeforeUnmount(() => {
  pauseInfiniteScroll();
  library.cancelPendingBrowse();
});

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
  if (library.localMode) {
    await library.resetLocalQuery();
    filterOpen.value = false;
    return;
  }
  await library.resetFilters();
  filterOpen.value = false;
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
  await library.openSource(sourceId);
  if (library.state === 'error') toast.error(library.error?.message ?? '加载失败');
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
    <AppHeader title="媒体库" :settings="true" :search="true" @search="openSearch" @settings="openSettings" />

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

      <div v-else class="library-toolbar">
        <div class="library-mode-row__local-summary">
          本地查询条件 {{ activeFilterCount }} 项
        </div>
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

    <PullToRefresh :loading="refreshing" @refresh="refresh">
    <div class="library-body" data-scroll="page">
      <template v-if="library.localMode">
        <EmptyState
          variant="source"
          title="本地片库尚未接入"
          description="当前版本已经保存本地查询条件，但 v9 本地扫描数据域尚未建立，因此不会把「没有数据」说成「没有符合条件的内容」。"
          action-text="返回在线源"
          @action="setLibraryMode(false)"
        />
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

      <!-- empty：三种原因 -->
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
          @action="resetFilters"
        />
        <EmptyState
          v-else
          variant="box"
          title="该分类暂无内容"
          description="换个分类或刷新试试"
          action-text="刷新"
          @action="refresh"
        />
      </template>

      <!-- success -->
      <template v-else>
        <div v-if="library.state === 'error' || library.error" class="library-inline-error" role="alert">
          <span>{{ library.error?.message ?? '刷新失败，以下为上次加载的内容' }}</span>
          <button class="btn btn--secondary btn--sm" type="button" @click="refresh">重试</button>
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
              <span class="truncate-1">{{ source.name }}</span>
              <span v-if="!source.enabled" class="sheet-list__hint">已禁用</span>
            </button>
          </li>
        </ul>
        <p v-if="filteredSources.length === 0" class="sheet-empty">
          {{ sourceSearchKeyword ? '没有匹配的源' : '还没有配置任何源' }}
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

.library-sentinel {
  height: 1px;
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
</style>
