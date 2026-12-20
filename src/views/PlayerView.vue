<script setup lang="ts">
/**
 * 播放页（页面蓝图 §6 / 技术方案第 9 章）
 *
 * 竖屏：16:9 画面 + 控制条 + 下方标题/操作/选集（可滚动）。
 * 横屏/全屏：画面铺满，控制条叠加；Android 返回键先退全屏。
 *
 * 主链路：
 * route → libraryStore.resolvePlay → PlayerController.load → 播放
 * 进度：ProgressReporter 每 5s / 暂停 / 切页 / 结束写回 historyStore
 * 自动连播：ended + autoPlayNext → 3s 倒计时 → nextEpisode
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { useRoute, useRouter } from "vue-router";

import type {
  AppErrorShape,
  DownloadTask,
  Episode,
  GestureSettings,
  PlaybackRate,
  PlaybackSource,
  PlayerSettings,
  ResizeMode,
  SubtitleSettings,
} from "@/types";
import type {
  BootLane,
  PlayerLoadOptions,
  PlayerProgressIdentity,
} from "@/player/types";
import { formatPlayerClock } from "@/shared/time";
import { toErrorShape, isCanceled } from "@/shared/errors";
import { logger } from "@/shared/logger";
import { IMG_W_BLUR, sizedImage } from "@/shared/imageSize";

import PlayerSurface from "@/components/player/PlayerSurface.vue";
import PlayerControls from "@/components/player/PlayerControls.vue";
import PlayerDrawer from "@/components/player/PlayerDrawer.vue";
import GestureLayer from "@/components/player/GestureLayer.vue";
import PinchResizeHud from "@/components/player/PinchResizeHud.vue";
import GestureGuide from "@/components/player/GestureGuide.vue";
import GestureHelpOverlay from "@/components/player/GestureHelpOverlay.vue";
import PlayerHud from "@/components/player/PlayerHud.vue";
import SpeedSheet from "@/components/player/SpeedSheet.vue";
import SubtitleSheet from "@/components/player/SubtitleSheet.vue";
import SubtitleTrackMenu from "@/components/player/SubtitleTrackMenu.vue";
import AudioTrackMenu from "@/components/player/AudioTrackMenu.vue";
import QualitySheet from "@/components/player/QualitySheet.vue";
import DisplayModeSheet from "@/components/player/DisplayModeSheet.vue";
import SkipMarkSheet from "@/components/player/SkipMarkSheet.vue";
import AbLoopSheet from "@/components/player/AbLoopSheet.vue";
import LineSearchSheet from "@/components/player/LineSearchSheet.vue";
import PostcardSheet from "@/components/player/PostcardSheet.vue";
import ShareCodeSheet from "@/components/player/ShareCodeSheet.vue";
import SleepTimerSheet from "@/components/player/SleepTimerSheet.vue";
import PlayerErrorPanel from "@/components/player/PlayerErrorPanel.vue";
import PlayerScreenLock from "@/components/player/PlayerScreenLock.vue";
import NextEpisodePrompt from "@/components/player/NextEpisodePrompt.vue";
import BottomSheet from "@/components/common/BottomSheet.vue";
import ToggleSwitch from "@/components/common/ToggleSwitch.vue";
import UiSlider from "@/components/ui/UiSlider.vue";
import PosterImage from "@/components/common/PosterImage.vue";
import IconChevron from "@/components/icons/IconChevron.vue";
import EpisodeList from "@/components/media/EpisodeList.vue";
import LineSelector from "@/components/media/LineSelector.vue";
import { useDownloadStore } from "@/stores/downloadStore";
import { useFavoriteStore } from "@/stores/favoriteStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useLibraryStore } from "@/stores/libraryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSourceStore } from "@/stores/sourceStore";
import { castService } from "@/services/castService";
import { lineHealthService, lineKey } from "@/services/lineHealthService";
import { rankLines } from "@/services/lineRanking";
import { locatorTraceFields, playTraceService } from "@/services/playTraceService";
import { playUrlLifetimeService } from "@/services/playUrlLifetimeService";
import { skipMarkService, type SkipMarkTarget } from "@/services/skipMarkService";
import { exportLineCard, type LineCardContent } from "@/services/lineCardService";
import { useBackButton } from "@/composables/useBackButton";
import { useDebounce } from "@/composables/useDebounce";
import {
  hostOf,
  secondsOf,
  usePlayerDiagnostics,
} from "@/composables/usePlayerDiagnostics";
import { usePlaybackSession } from "@/composables/usePlaybackSession";
import { usePlayerController } from "@/composables/usePlayerController";
import { playEpisodeLeader } from "@/composables/useEpisodeLeader";
import { usePinchResize } from "@/composables/usePinchResize";
import { useSkipIntro } from "@/composables/useSkipIntro";
import { useAbLoop } from "@/composables/useAbLoop";
import { useDanmakuPanel } from "@/composables/useDanmakuPanel";
import { usePlayerChrome } from "@/composables/usePlayerChrome";
import { usePlayerTracks } from "@/composables/usePlayerTracks";
import { usePlayerKeyWheel } from "@/composables/usePlayerKeyWheel";
import { usePlayerPip } from "@/composables/usePlayerPip";
import { prefersReducedMotion } from "@/composables/useSpring";
import type { AmbilightBlockReason } from "@/composables/useAmbilight";
import {
  offlineEpisodeMessage,
  resolvePlaybackEpisode,
  resolvePlaybackLineId,
  resolveTargetEpisode,
} from "@/player/episodeFallback";
import {
  buildEpisodeNavigation,
  dedupeEpisodesByNumber,
  type EpisodeNavSource,
} from "@/player/localEpisodeCatalog";
import {
  buildLocalPlaybackOptions,
  downloadProgressIdentity,
} from "@/player/localPlayback";
import { playbackLocatorService } from "@/services/playbackLocatorService";
import { resolveVersionResume } from "@/services/playbackProgressService";
import {
  readSidecarTextForManager,
  sidecarBindingKey,
  sidecarTrackId,
  type LocalSubtitleCandidate,
} from "@/services/localSubtitleService";
import { decodeSubtitleBytes } from "@/player/subtitleCodec";
import { AppError } from "@/shared/errors";
import { DEFAULT_GESTURE_SETTINGS } from "@/shared/constants";
import { resolveDanmakuIdentity } from "@/player/danmakuIdentity";
import { createLocalPlayResources } from "@/player/localPlayResources";
import type { GestureIntent } from "@/player/GestureRecognizer";
import DanmakuSettingsSheet from "@/components/player/DanmakuSettingsSheet.vue";
import DanmakuStylePanel from "@/components/player/DanmakuStylePanel.vue";
import DanmakuActions from "@/components/player/DanmakuActions.vue";
import DanmakuSidecar from "@/components/player/DanmakuSidecar.vue";
import { useToast } from "@/composables/useToast";
import { useScopedPalette } from "@/composables/useScopedPalette";
import { useAuthedPoster } from "@/composables/useAuthedPoster";
import {
  finishSharedCover,
  rewindSharedCover,
} from "@/composables/useSharedElement";
import { useUiStore } from "@/stores/uiStore";
import { QUALITY_AUTO } from "@/player/constants";
/* P-G：音画页签的「画面比例」行补当前档名，取值走 `displayModes` 那份唯一口径，
   本视图不另写一张 值→中文 的表（稿 `di__v`，与弹层选项同源）。 */
import { displayModeLabel } from "@/player/displayModes";
import { BRIGHTNESS_MAX } from "@/player/brightness";
import {
  cancelFailoverRound,
  failoverAttemptKey,
  hasPendingFailoverNavigation,
} from "@/player/failoverSession";
import { localProxyUrl } from "@/native/localProxy";
import {
  describeMediaVerify,
  describeTsScan,
  isMediaToolAvailable,
  scanTsFile,
  verifyRemuxedMedia,
} from "@/native/mediaToolPlugin";
import {
  notePlayback,
  peekBlackbox,
  type BlackboxSnapshot,
} from "@/services/blackboxService";
import { buildShareText, type ShareCodePayload } from "@/services/shareCodeService";
import {
  downloadService,
  selectCompletedTask,
} from "@/services/downloadService";
import { appEvents } from "@/services/events";
import PlayLoadingBar from "@/components/player/PlayLoadingBar.vue";
import BingeCelebration from "@/components/player/BingeCelebration.vue";
import { useAchievementStore } from "@/stores/achievementStore";
import { useHaptic } from "@/composables/useHaptic";
import { playDing } from "@/services/sfxService";
// P3-3：换线路重复下载校验（与详情页同一个闸门）
import { useDownloadGuards } from "@/composables/useDownloadGuards";

const route = useRoute();
const router = useRouter();
const library = useLibraryStore();
const history = useHistoryStore();
const favorites = useFavoriteStore();
const downloads = useDownloadStore();
const settings = useSettingsStore();
const sources = useSourceStore();
const ui = useUiStore();
const toast = useToast();
// P3-3：换线路重复下载校验闸门（与详情页同一个入口）
const guards = useDownloadGuards();
const achievements = useAchievementStore();
const { haptic } = useHaptic();

const mediaId = computed(() =>
  typeof route.params.mediaId === "string" ? route.params.mediaId : "",
);
const episodeIdParam = computed(() =>
  typeof route.params.episodeId === "string" ? route.params.episodeId : null,
);
const lineIdParam = computed(() =>
  typeof route.query.lineId === "string" ? route.query.lineId : null,
);
const restart = computed(() => route.query.restart === "1");
/**
 * 口令深链参数：`?ep=<集号>` 直达某集、`?t=<秒>` 指定起播点。
 * 二者只在**进入播放页的首帧**生效（消费后从 URL 移除，见 consumeDeepLinkParams），
 * 后续换源/切集不应被口令残留值反复劫持。
 */
const epParam = computed(() => {
  const raw = typeof route.query.ep === "string" ? route.query.ep : null;
  const n = raw !== null ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(n) && n >= 1 ? n : null;
});
const tParamSec = computed(() => {
  const raw = typeof route.query.t === "string" ? route.query.t : null;
  const n = raw !== null ? Number.parseFloat(raw ?? "") : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
});

/**
 * 本地优先起播（`?local=1`）时锁定的真实播放身份，来自匹配上的那条下载任务。
 *
 * 之后详情才在后台加载完，`currentEpisode` 会随网络剧集列表变化；画面放的仍是本地这一集，
 * 标题、选集高亮、片头标记与进度写回都必须以这里为准，否则会把第 2 集记成第 1 集。
 * null = 当前播放内容来自在线解析。
 */
const localIdentity = ref<{
  episodeId: string;
  episodeNumber: number | null;
  episodeTitle?: string | null;
} | null>(null);

/**
 * PL-01：本地作品播放身份（不是下载任务、也不是在线条目）。
 * 有它时进度走 kv 轻量续播，不写 history，也不进「继续观看」。
 */
const localWorkIdentity = ref<{
  workId: string;
  episodeKey: string;
  episodeNumber: number | null;
  fileId: string | null;
  title: string;
} | null>(null);
/**
 * Web handle 的本地 blob 句柄账本（PL-04 批次 C）。
 *
 * 原来这里是一个 `localBlobRevoke` 加一个「被预载顶替」的 `localBlobPendingRevoke`：
 * 单槽互相顶替会挤掉没人再能撤销的句柄，且卸载后到达的装配会把地址写进死变量里悬着。
 * 现在登记只追加、销毁统一由账本负责，页面死后到达的句柄当场撤销。
 */
const localResources = createLocalPlayResources();
/** PL-01：当前本地文件的同目录字幕候选，交给 SubtitleManager 按轨 id 取字节 */
const localSidecars = ref<LocalSubtitleCandidate[]>([]);

/** 收回本地 blob 句柄：真正起播前清空上一集留下的全部句柄 */
function releaseLocalBlobs(): void {
  localResources.releaseAll();
}

const completedLocalTasks = computed(() =>
  downloads.tasks.filter(
    (task) => task.mediaId === mediaId.value && task.status === "completed",
  ),
);

/**
 * BB-01 黑匣子恢复点：进入播放页时读一次，为首帧提供「集号锚 + 线路 + 倍速」。
 * 首轮 `resolveAndLoad` 消费后即清空——它是"刚才那次中断"的上下文，
 * 不该继续参与本会话后续的手动切集/换线决策。
 */
const blackboxAnchor = ref<BlackboxSnapshot | null>(null);

/** 常亮锁持锁者令牌（本页实例唯一，交给 deviceService 判归属） */
const keepAwakeOwner = {};

/* ---------- 页面数据 ---------- */
const detailReady = ref(false);
const loadError = ref<string | null>(null);
/** P0-1/P1-4：解析失败的结构化错误（分类 + 磁力地址需要 detail，字符串不够用） */
const loadErrorShape = ref<AppErrorShape | null>(null);
const pageLoading = ref(true);

/**
 * REV-24：详情加载失败时，区分三种场景并给出可恢复的提示：
 * - 源已移除：sourceRepo 找不到该 sourceId → 明确告知，提供删除记录入口
 * - 缓存已清理：media 缺失但源存在 → 提示需要联网或内容已下线
 * - 内容下线：源存在但 adapter 报 E_NOT_FOUND → 提示内容已从源中移除
 */
const detailErrorKind = computed<
  "source-removed" | "cache-cleared" | "content-gone" | null
>(() => {
  if (library.detailState !== "error" || !library.error) return null;
  const code = library.error.code;
  if (code !== "E_NOT_FOUND" && code !== "E_SOURCE_UNAVAILABLE") return null;

  // 从历史记录中查找该 mediaId 对应的 sourceId
  const historyRecord = history.items.find((r) => r.mediaId === mediaId.value);
  if (!historyRecord) return "content-gone"; // 无历史记录 → 内容下线

  const source = sources.sources.find((s) => s.id === historyRecord.sourceId);
  if (!source) return "source-removed"; // 源不存在 → 源已移除

  return "cache-cleared"; // 源存在但 media 缺失 → 缓存已清理
});

/** REV-24：详情失败时的上下文文案（覆盖全局 E_NOT_FOUND 的 "资源不存在(404)"） */
const detailErrorMessage = computed(() => {
  const kind = detailErrorKind.value;
  if (kind === "source-removed") return "该源已被移除，无法继续播放";
  if (kind === "cache-cleared")
    return "本地缓存已清理，恢复失败（需要联网或内容已下线）";
  if (kind === "content-gone") return "该内容已从源中下线";
  return loadError.value;
});

/** REV-24：详情失败时的标题兜底（从历史记录取 title，不再显示"播放"） */
const fallbackTitle = computed(() => {
  if (item.value?.title) return item.value.title;
  const record = history.items.find((r) => r.mediaId === mediaId.value);
  return record?.title ?? "播放";
});

const item = computed(() => library.detail?.item ?? null);
const playingLocalTask = computed(() => {
  const episodeId = localIdentity.value?.episodeId;
  if (!episodeId) return null;
  return completedLocalTasks.value.find((task) => task.episodeId === episodeId) ?? null;
});
const mediaHistoryRecord = computed(
  () => history.items.find((record) => record.mediaId === mediaId.value) ?? null,
);
const mediaFavoriteRecord = computed(
  () => favorites.items.find((record) => record.mediaId === mediaId.value) ?? null,
);
const playbackMediaYear = computed<number | null | undefined>(() => {
  if (item.value) return item.value.year;
  if (mediaHistoryRecord.value?.mediaSnapshot) return mediaHistoryRecord.value.mediaSnapshot.year;
  return mediaFavoriteRecord.value?.year;
});
/** 染色作用域根节点：与详情页共用同一份取色缓存 */
const rootRef = ref<HTMLElement | null>(null);
useScopedPalette(
  rootRef,
  computed(() => item.value?.posterUrl ?? null),
  computed(() => item.value?.sourceId ?? null),
);
const lines = computed(() => library.detail?.lines ?? []);
const lineId = ref<string | null>(null);

/**
 * 线路优先级：用户显式切换 > 目标集所属线路 > 路由/历史线路 > 黑匣子锚点 > 首条。
 * 路由线路已消失时不能原样返回，否则当前线路为空，续播会直接卡在缺集披露态。
 */
const currentLineId = computed(() =>
  resolvePlaybackLineId({
    explicitLineId: lineId.value,
    episodes: library.detail?.episodes ?? [],
    lineIds: lines.value.map((line) => line.id),
    episodeId: episodeIdParam.value,
    requestedLineId: lineIdParam.value,
    anchorLineId: blackboxAnchor.value?.lineId ?? null,
  }),
);
const currentLine = computed(
  () => lines.value.find((l) => l.id === currentLineId.value) ?? null,
);

const episodes = computed<Episode[]>(() => {
  const det = library.detail;
  if (!det) return [];
  const id = currentLineId.value;
  const filtered = id
    ? det.episodes.filter((ep) => ep.lineId === id)
    : det.episodes;
  return filtered.sort((a, b) => a.number - b.number);
});

/**
 * 本地优先起播的导航来源：详情可得时给全集（集号去重，当前集 → 当前线路优先），
 * 否则返回空数组，由 `buildEpisodeNavigation` 退回「仅已下载」目录。
 */
function localNavSource(preferredEpisodeId: string | null): EpisodeNavSource[] {
  const all = library.detail?.episodes ?? [];
  if (all.length === 0) return [];
  return dedupeEpisodesByNumber(
    all.map((episode) => ({
      episodeId: episode.id,
      number: episode.number,
      title: episode.title,
      lineId: episode.lineId,
    })),
    { preferredEpisodeId, preferredLineId: currentLineId.value },
  );
}

/**
 * 本地优先起播的导航目录（全集 + 每集是否已下载）；在线播放时返回 null。
 * 「下一集」必须按集号 +1——只用已下载目录会越过未下载的集。
 */
const localNavigation = computed(() => {
  const identity = localIdentity.value;
  if (!identity) return null;
  return buildEpisodeNavigation({
    episodes: localNavSource(identity.episodeId),
    tasks: completedLocalTasks.value,
    preferredEpisodeId: identity.episodeId,
    preferredLineId: currentLineId.value,
  });
});

const navigationEpisodes = computed<Episode[]>(() => {
  const nav = localNavigation.value;
  if (!nav) return episodes.value;
  const onlineById = new Map(
    (library.detail?.episodes ?? []).map((episode) => [episode.id, episode]),
  );
  return nav.map(({ episode, localTask }) => {
    // 全集里有的集直接用在线条目（线路/字幕等字段齐全）
    const online = onlineById.get(episode.episodeId);
    if (online) return online;
    // 当前集来自别的源/线路、不在全集里：用本地任务合成一条，保证选集高亮与集号索引
    return {
      id: episode.episodeId,
      mediaId: mediaId.value,
      sourceId: localTask?.sourceId ?? "",
      lineId: localTask?.lineId ?? "local",
      number: episode.number,
      title: episode.title,
      durationSec: null,
      subtitles: [],
      updatedAt: localTask?.updatedAt ?? 0,
    };
  });
});

/**
 * 目标集定位（P1-1）：口径全部下沉到 `resolvePlaybackEpisode`，页面只负责披露。
 *
 * 过去"路由 id 在当前线路找不到就播首集"会让进度写回、弹幕匹配、下载入口一起
 * 记到第 1 集上，用户完全看不出来（真机日志 4 次「回退首集」都是这个形态）。
 * 现在定位失败即 `targetEpisodeMissing`，由 `resolveAndLoad` 拦在起播之前。
 */
const episodeResolution = computed(() =>
  resolvePlaybackEpisode({
    lineEpisodes: episodes.value,
    allEpisodes: library.detail?.episodes ?? [],
    routeEpisodeId: episodeIdParam.value,
    deepLinkNumber: epParam.value,
    historyNumber:
      episodeIdParam.value === null
        ? null
        : (history.items.find(
            (r) =>
              r.mediaId === mediaId.value &&
              r.episodeId === episodeIdParam.value,
          )?.episodeNumber ?? null),
    anchorNumber: blackboxAnchor.value?.episodeNumber ?? null,
    offlineNumber: offlineEpisodeNumber.value,
  }),
);

const currentEpisode = computed<Episode | null>(
  () => episodeResolution.value.episode,
);

/** 路由明确指向某一集，但当前线路里没有任何口径能定位到它 */
const targetEpisodeMissing = computed(
  () => !localIdentity.value && episodeResolution.value.missing,
);

/**
 * 正在播（或原本要播）的集号：当前集 > 路由 id 的历史集号 > 黑匣子集号锚。
 * 换线路/换源按它对齐——定位失败时不能拿"第 1 集"当代号，否则换出去的正是错集。
 */
const targetEpisodeNumber = computed<number | null>(() => {
  const ep = currentEpisode.value;
  if (ep) return ep.number;
  const wanted = episodeIdParam.value;
  if (wanted !== null) {
    const n = history.items.find(
      (r) => r.mediaId === mediaId.value && r.episodeId === wanted,
    )?.episodeNumber;
    if (n !== undefined && n !== null) return n;
  }
  return blackboxAnchor.value?.episodeNumber ?? null;
});

/**
 * 用户意图集号（P0-2 的会话锚定值）：只看路由与记录，不受本轮钉位影响。
 *
 * `targetEpisodeNumber` 会跟着 `pinnedNumber` 走，用它当锚会把"钉住"变成自我循环——
 * 用户真换了集也识别不出来。这里刻意从路由 id / `?ep` 反查，换季换片都能被看见。
 */
const routeEpisodeNumber = computed<number | null>(() => {
  const wanted = episodeIdParam.value;
  if (wanted !== null) {
    const byId = library.detail?.episodes.find(
      (ep) => ep.id === wanted,
    )?.number;
    if (byId !== undefined && byId !== null) return byId;
    const byHistory = history.items.find(
      (r) => r.mediaId === mediaId.value && r.episodeId === wanted,
    )?.episodeNumber;
    if (byHistory !== undefined && byHistory !== null) return byHistory;
  }
  return epParam.value ?? blackboxAnchor.value?.episodeNumber ?? null;
});

/** 正在播放的真实身份：本地优先起播以本地任务为准，在线解析以解析出的当前集为准。 */
const playingIdentity = computed<{
  episodeId: string;
  episodeNumber: number | null;
  episodeTitle?: string | null;
} | null>(() => {
  const local = localIdentity.value;
  if (local) return local;
  const ep = currentEpisode.value;
  return ep ? { episodeId: ep.id, episodeNumber: ep.number, episodeTitle: ep.title } : null;
});

const danmakuIdentity = computed(() => {
  const identity = playingIdentity.value;
  return resolveDanmakuIdentity({
    episodeId: identity?.episodeId ?? null,
    episodeNumber: identity?.episodeNumber ?? null,
    localTaskTitle: playingLocalTask.value?.title,
    detailTitle: item.value?.title,
    detailYear: item.value?.year,
    historyTitle: mediaHistoryRecord.value?.title,
    historyYear: mediaHistoryRecord.value?.mediaSnapshot?.year,
    favoriteYear: mediaFavoriteRecord.value?.year,
  });
});

/** 批次1：线路健康状态 Map（供 LineSelector 显示状态点） */
const lineStatuses = computed(() => {
  const it = item.value;
  if (!it)
    return new Map<
      string,
      import("@/services/lineHealthService").LineHealthStatus
    >();
  const map = new Map<
    string,
    import("@/services/lineHealthService").LineHealthStatus
  >();
  for (const line of lines.value) {
    const key = lineKey(it.sourceId, it.sourceItemId, line.name);
    map.set(line.id, lineHealthService.statusOf(key));
  }
  return map;
});

/** P1-4：线路最近一次探测耗时（ms）；未探测过的线路不给数字，不编造 */
const lineLatencies = computed(() => {
  const it = item.value;
  const map = new Map<string, number | null>();
  if (!it) return map;
  for (const line of lines.value) {
    const key = lineKey(it.sourceId, it.sourceItemId, line.name);
    const known = lineHealthService.statusOf(key) !== "unknown";
    map.set(
      line.id,
      known ? (lineHealthService.entryOf(key)?.lastResolveMs ?? null) : null,
    );
  }
  return map;
});

/** 批次1：推荐的线路 ID（评分最高） */
const recommendedLineId = computed(() => {
  const it = item.value;
  if (!it || lines.value.length === 0) return null;
  const ranked = rankLines({
    lines: lines.value,
    historyEpisodeId: null, // 评分推荐与续播线路解耦
    episodes: episodes.value,
    buildKey: (line) => lineKey(it.sourceId, it.sourceItemId, line.name),
  });
  return ranked[0]?.id ?? null;
});

/**
 * 历史记录的集号已超出当前源范围（AC-68）。
 *
 * 路由里的 `episodeId` 在详情加载后可能已经不存在（剧集下线/换线路）。
 * 只有「记录集号 > 当前最大集号」才算已下线；同集号但 id 变了属于正常重映射，
 * 由 `resolveTargetEpisode` 按集号命中，不打扰用户。
 */
const offlineEpisodeNumber = computed<number | null>(() => {
  const it = item.value;
  const param = episodeIdParam.value;
  const list = episodes.value;
  if (!it || !param || list.length === 0) return null;
  if (list.some((ep) => ep.id === param)) return null;
  const rec = history.progressOf(it.sourceId, it.id);
  if (!rec) return null;
  return resolveTargetEpisode({
    recordedEpisodeId: rec.episodeId,
    recordedNumber: rec.episodeNumber,
    episodes: list,
  }).offlineNumber;
});

/** 同一集号只提示一次（避免切线路/重载时重复弹） */
const announcedOffline = ref<number | null>(null);

/** 已下线提示：Toast 文案「看到第 N 集（已下线），已从第 1 集开始」 */
function announceOfflineEpisode(): void {
  const n = offlineEpisodeNumber.value;
  if (n === null || announcedOffline.value === n) return;
  announcedOffline.value = n;
  toast.info(offlineEpisodeMessage(n), 3600);
}

const historyLineUnavailable = computed(() => {
  const requested = lineIdParam.value;
  const recorded = mediaHistoryRecord.value?.lineId;
  return detailReady.value
    && requested !== null
    && recorded === requested
    && lines.value.length > 0
    && !lines.value.some((line) => line.id === requested);
});

const announcedHistoryLineFallback = ref<string | null>(null);

function announceHistoryLineFallback(): void {
  const requested = lineIdParam.value;
  if (!historyLineUnavailable.value || requested === null) return;
  if (announcedHistoryLineFallback.value === requested) return;
  announcedHistoryLineFallback.value = requested;
  toast.info("历史线路已不可用，已切换到可用线路", 3600);
}

/* ---------- 播放器 composable ---------- */
/**
 * 真实 `settingsStore` 在设置未就绪时 getter 返回 null（mock 返回默认值），
 * 因此这里显式兜底，避免首帧读 `.defaultRate` 抛错（契约字段不变，仅调用方适配）。
 */
const PLAYER_FALLBACK: PlayerSettings = {
  defaultRate: 1,
  autoPlayNext: true,
  seekStepSec: 10,
  longPressRate: 2,
  subtitle: {
    size: "medium",
    color: "white",
    background: "black",
    offsetSec: 0,
    preferredLang: null,
  },
  lastVolume: 100,
  resizeMode: "contain",
  autoSkipIntro: true,
  seekDetent: 60,
  ambilight: true,
  ambilightIntensity: 85,
};
const GESTURE_FALLBACK: GestureSettings = { ...DEFAULT_GESTURE_SETTINGS };

const playerSettings = computed<PlayerSettings>(
  () => settings.player ?? PLAYER_FALLBACK,
);
const gestureSettings = computed<GestureSettings>(
  () => settings.gesture ?? GESTURE_FALLBACK,
);

/** v1.8/CHG-25：实验性原生引擎（ExoPlayer）开关——注入 PlayerLoadOptions，控制器不读设置 */
const nativeEngineEnabled = computed(
  () => settings.settings?.experimentalNativePlayer === true,
);
/** 黑屏兜底：本次会话强制原生引擎（不改用户设置，仅本页有效） */
const forceNativeEngine = ref(false);
/** 黑屏提示是否已被用户关掉（换线路/继续听声音） */
const noVideoDismissed = ref(false);

const defaultRate = computed<PlaybackRate>(
  () => playerSettings.value.defaultRate ?? 1,
);
const autoPlayNext = computed(() => playerSettings.value.autoPlayNext);
const longPressRate = computed<PlaybackRate>(
  () => (playerSettings.value.longPressRate ?? 2) as PlaybackRate,
);
const subtitleSettings = computed<SubtitleSettings>(
  () => playerSettings.value.subtitle ?? PLAYER_FALLBACK.subtitle,
);
const currentResizeMode = computed(
  () => playerSettings.value.resizeMode ?? "contain",
);
/**
 * C-09 氛围光：减少动效下整层不挂载（不是"变慢一点"，是不做持续变化的效果）。
 * 取样失败时只降级这一轮播放（ambilightBlocked），不写设置。
 */
const ambilightBlocked = ref<AmbilightBlockReason | null>(null);
const ambilightEnabled = computed(
  () =>
    playerSettings.value.ambilight !== false &&
    !prefersReducedMotion() &&
    ambilightBlocked.value === null,
);
const ambilightIntensity = computed(
  () => playerSettings.value.ambilightIntensity ?? 85,
);
/** G-A03：进度条磁吸强度（0 = 关闭，拖动行为与该功能上线前一致） */
const seekDetent = computed(() => playerSettings.value.seekDetent ?? 60);

const stageRef = ref<HTMLElement | null>(null);

/** 封面共享元素转场：把入口页带来的浮层封面形变到舞台，再淡出交回真实画面 */
onMounted(() => {
  // 不用 rAF：页面被节流时 rAF 不回调，浮层会一直盖在播放页上
  void nextTick(() => finishSharedCover(stageRef.value));
});

const playerCtl = usePlayerController({
  saveProgress: async (input) => {
    const local = localWorkIdentity.value;
    if (local) {
      await playbackLocatorService.saveProgress(
        local.workId,
        local.episodeKey,
        local.fileId ?? "",
        input.positionSec,
        input.durationSec,
      );
      return;
    }
    await history.save(input);
  },
  fetchSubtitleText: async (track, charset) => {
    const candidate = localSidecars.value.find(
      (item) => sidecarTrackId(item.fileId, item.revision) === track.id,
    );
    if (candidate) return await readSidecarTextForManager(candidate, charset);
    // 非侧车轨保持原行为：这里只是注入口，不能借 PL-01 顺手改远程字幕的解码口径
    const res = await fetch(track.url);
    if (!res.ok) throw new AppError('E_NETWORK', `字幕加载失败(${res.status})`);
    const decoded = decodeSubtitleBytes(await res.arrayBuffer(), charset);
    return {
      text: decoded.text,
      format: track.format,
      charset: decoded.charset,
      confident: decoded.confident,
      evidence: decoded.evidence,
    };
  },
  // AC-52：全屏隐藏状态栏、退出恢复；Web 下 deviceService 自身为 no-op，异常不阻断全屏。
  // 用动态 import 延迟到首次进入全屏：避免把 Capacitor status-bar 插件拉进首屏模块图
  // （会让路由级测试的模块加载变慢）。
  setStatusBarVisible: (visible) =>
    import("@/services/deviceService")
      .then((m) => m.deviceService.setStatusBarVisible(visible))
      .catch(() => undefined),
  // 横屏全屏切 edge-to-edge：消除刘海安全边内缩露出的白色竖条；退出恢复系统栏
  setImmersive: (on) =>
    import("@/native/playerUi")
      .then((m) => m.setPlayerImmersive(on))
      .catch(() => undefined),
  // AC-53：播放时保持屏幕常亮；Web 下 no-op。
  // 带本页令牌：路由切换时新页先挂、旧页后卸，旧页的释放不该清掉新页的锁。
  // 这里刻意不 catch：动态 import 失败要让上层控制器看见，它才会按 1s/3s/9s 补发。
  setKeepAwake: (on) =>
    import("@/services/deviceService").then((m) =>
      m.deviceService.keepAwake(on, keepAwakeOwner),
    ),
  // API-12 二期：亮度写窗口背光、音量写媒体流档位。
  // 原生能力缺失时这些方法返回 false/null，播放器整体退回「遮罩 + 播放器倍率」。
  levels: {
    setBrightness: (percent) =>
      import("@/services/deviceService")
        .then((m) => m.deviceService.setBrightness(percent))
        .catch(() => false),
    releaseBrightness: () =>
      import("@/services/deviceService")
        .then((m) => m.deviceService.releaseBrightness())
        .catch(() => undefined),
    setVolume: (percent) =>
      import("@/services/deviceService")
        .then((m) => m.deviceService.setVolume(percent))
        .catch(() => null),
    readVolume: () =>
      import("@/services/deviceService")
        .then((m) => m.deviceService.readVolume())
        .catch(() => null),
  },
  subtitle: subtitleSettings.value,
  defaultRate: defaultRate.value,
  autoPlayNext: autoPlayNext.value,
  backgroundPlayback: playerSettings.value.backgroundPlayback === true,
  resizeMode: currentResizeMode.value,
  longPressRate: longPressRate.value,
  // P0-2：兜底链在飞时不排自动连播——本轮到底播没播成还没定，
  // 迟到的 `ended` 若直接连播会把用户带到下一集去。
  canAutoNext: () => {
    const round = failoverHandle();
    return !round || round.hasAdvanced();
  },
  describe: () => {
    // 页面卸载后不再写回进度，避免死实例拿错上下文污染历史记录
    if (!pageAlive) return null;
    // 切集加载中：画面可能还是旧集，此时的身份已是新集——写回会把旧集进度记到新集上
    if (player.loading) return null;
    const localWork = localWorkIdentity.value;
    if (localWork) {
      return {
        sourceId: "local",
        mediaId: localWork.workId,
        episodeId: localWork.episodeKey,
        episodeNumber: localWork.episodeNumber,
        episodeTitle: null,
        lineId: "local",
        title: localWork.title,
        posterUrl: null,
        totalEpisodes: navigationEpisodes.value.length > 0 ? navigationEpisodes.value.length : null,
      };
    }
    const it = item.value;
    // 用「正在播的这一集」而不是详情列表解析出的当前集：写错集号会让历史记录自增殖
    const identity = playingIdentity.value;
    const localTask = playingLocalTask.value;
    if (!it && !localTask) return null;
    return {
      sourceId: it?.sourceId ?? localTask?.sourceId ?? "",
      mediaId: it?.id ?? mediaId.value,
      episodeId: identity?.episodeId ?? null,
      episodeNumber: identity?.episodeNumber ?? null,
      episodeTitle: identity?.episodeTitle ?? null,
      lineId: currentPlayback.value?.lineId ?? currentLineId.value,
      title: it?.title ?? localTask?.title ?? "",
      posterUrl: it?.posterUrl ?? localTask?.posterUrl ?? null,
      totalEpisodes: navigationEpisodes.value.length > 0 ? navigationEpisodes.value.length : null,
      // REV-24：媒体快照，用于缓存清理后自愈；离线任务没有完整条目时不编造快照
      ...(it ? {
        mediaSnapshot: {
          sourceItemId: it.sourceItemId,
          type: it.type,
          year: it.year,
          episodeCount: it.episodeCount,
          originalTitle: it.originalTitle,
        },
      } : {}),
    };
  },
});

const {
  controller,
  player,
  noVideo,
  hud,
  controlsVisible,
  countdown,
  backgroundPaused,
  localSubtitles,
  resolvedQuality,
  canNext,
  canPrev,
  hasEpisodeNav,
  nextEpisodeId,
  prevEpisodeId,
  updateEpisodeNav,
  autoNextTarget,
  acknowledgeAutoNext,
  audioOnly,
  backgroundPlayback,
  remoteEpisodeTarget,
  stallSignal,
  acknowledgeRemoteEpisode,
  sleepTimer,
  setAudioOnly,
  setBackgroundPlayback,
  createController,
  load,
  togglePlay,
  seek,
  setRate,
  switchQuality,
  setResizeMode,
  selectSubtitle,
  selectSecondarySubtitle,
  retrySubtitle,
  addLocalSubtitle,
  setSubtitleOffset,
  setTrackSubtitleOffset,
  setSubtitleCharset,
  applySubtitleCharsetToOthers,
  toggleFullscreen,
  exitFullscreen,
  onGesture,
  onGesturePointerDown,
  cancelAutoNext,
  resumeFromBackground,
  pauseAutoHide,
  nudgeControls,
  setControlsVisible,
  setScrubbing,
} = playerCtl;

/**
 * P0-1：上下集按钮走路由更新，与选集/自动连播共用同一入口（episodeId watcher）。
 * 之前直接调 controller.switchTo 会导致 describe() / 进度写回 / 弹幕与路由不同步。
 */
function goToNextEpisode(): void {
  const id = nextEpisodeId.value;
  if (!id) return;
  const ep = navigationEpisodes.value.find((e) => e.id === id);
  if (ep) chooseEpisode(ep);
}

function goToPrevEpisode(): void {
  const id = prevEpisodeId.value;
  if (!id) return;
  const ep = navigationEpisodes.value.find((e) => e.id === id);
  if (ep) chooseEpisode(ep);
}

/** P0-1：自动连播倒计时结束后走路由更新 */
watch(autoNextTarget, (targetId) => {
  if (!targetId) return;
  const ep = navigationEpisodes.value.find((e) => e.id === targetId);
  acknowledgeAutoNext();
  if (ep) chooseEpisode(ep);
});

/** B1：通知栏/锁屏/线控的上下集，与自动连播共用同一条路由入口 */
watch(remoteEpisodeTarget, (targetId) => {
  if (!targetId) return;
  const ep = navigationEpisodes.value.find((e) => e.id === targetId);
  acknowledgeRemoteEpisode();
  if (ep) chooseEpisode(ep);
});

/**
 * 本地优先起播早于详情到达：起播时导航只能拿「仅已下载」目录，
 * 详情到齐后把它升级为「全集 + 下载标记」，上下集/自动连播才会按集号走。
 */
watch(localNavigation, (nav) => {
  if (!nav) return;
  updateEpisodeNav(
    nav.map((entry) => entry.episode),
    nav.length,
  );
});

/* ---------- F2：连看里程碑爆米花桶 ----------
 * 计数在 achievementStore（跨逐集重建存活）。达到 3 集即落徽章 + 置 pending；
 * 仪式择「暂停」或「片尾倒计时」播放，绝不干扰正在播放的画面。
 * 片尾触发时先停自动连播，仪式结束再续播下一集，保留连播体验。
 */
const bingeShow = ref(false);
const bingeHasPlayed = ref(false);
let bingeSuspendedNext = false;

function fireBinge(atEnded: boolean): void {
  if (bingeShow.value || !settings.easterEggsEnabled) return;
  achievements.clearBingePending();
  if (atEnded) {
    cancelAutoNext();
    bingeSuspendedNext = true;
  }
  bingeShow.value = true;
  haptic("medium");
  playDing();
}

function dismissBinge(): void {
  bingeShow.value = false;
  if (bingeSuspendedNext) {
    bingeSuspendedNext = false;
    goToNextEpisode();
  }
}

watch(
  () => player.playing,
  (playing) => {
    if (playing) {
      bingeHasPlayed.value = true;
    } else if (achievements.bingePending && bingeHasPlayed.value) {
      fireBinge(false);
    }
  },
);

watch(countdown, (val) => {
  if (val !== null && achievements.bingePending) fireBinge(true);
});

/** B2：后台播放开关——立即生效并写回设置（纯音频模式隐含后台播放，见 composable） */
function toggleBackgroundPlayback(): void {
  const next = !backgroundPlayback.value;
  setBackgroundPlayback(next);
  settings.updateNonBlocking({
    player: { ...playerSettings.value, backgroundPlayback: next },
  });
  ui.toast(next ? "切后台将继续播放" : "切后台将自动暂停", "info", 1500);
}

/** B3：睡眠定时——分钟档按真实时间走，「播完本集」等自然结束 */
const {
  choice: sleepChoice,
  remainingSec: sleepRemainingSec,
  active: sleepActive,
  label: sleepLabel,
} = sleepTimer;

function armSleepMinutes(minutes: number): void {
  sleepTimer.setMinutes(minutes);
  ui.toast(`${minutes} 分钟后自动暂停`, "info", 1800);
}

function armSleepEpisode(): void {
  sleepTimer.setFinishEpisode();
  ui.toast("本集播完后停止播放", "info", 1800);
}

function cancelSleep(): void {
  sleepTimer.cancel();
  ui.toast("已关闭睡眠定时", "info", 1500);
}

/* ---------- HUD 外壳（B3 第二批② 拆到 composable）：面板登记 / 手势帮助 / 屏幕锁 / 胶片预览 ---------- */

const {
  speedOpen,
  subtitleOpen,
  subtitleTrackOpen,
  audioTrackOpen,
  qualityOpen,
  displayModeOpen,
  drawerOpen,
  drawerTab,
  openDrawer,
  sleepOpen,
  pickerOpen,
  gestureHelpVisible,
  gestureHelpEnabled,
  maybeShowGestureHelp,
  showGestureHelp,
  closeGestureHelp,
  immersive,
  chromeState,
  screenLocked,
  toggleScreenLock,
  chromeVisible,
  seekPreviewUrl,
  seekFilm,
  seekCells,
  clearSeekPreview,
  onSeekPreview,
  onSeekCommit,
} = usePlayerChrome({
  loadError: () => loadError.value,
  pageLoading: () => pageLoading.value,
  playback: () => currentPlayback.value,
  seek: (sec) => void seek(sec),
  pauseAutoHide,
  controlsVisible: () => controlsVisible.value,
  setControlsVisible,
});

const downloading = ref(false);

const castSupported = ref<boolean | null>(null);
/** 最近一次解析出的播放源（投屏/分享用，避免再次解析触发网络请求） */
const currentPlayback = ref<PlaybackSource | null>(null);

/* ---------- G-C04 一帧明信片 ---------- */

const postcardOpen = ref(false);

/** 元信息一行：年份 · 地区 · 首个类型；缺项跳过，不留「· · 」这种空档 */
const postcardMeta = computed(() => {
  const it = item.value;
  if (!it) return null;
  const parts = [it.year ? String(it.year) : null, it.area || null, it.genres?.[0] || null];
  return parts.filter(Boolean).join(" · ") || null;
});

/** 只有一集（电影/正片）不写集号，票根上留空更干净 */
const postcardEpisodeLabel = computed(() => {
  if (episodes.value.length <= 1) return null;
  const n = playingIdentity.value?.episodeNumber ?? null;
  return n === null ? null : `第 ${n} 集`;
});

/** 抽帧只认本机成品文件，与 A-03 进度条胶片同一判断（blob sink 没有可随机读的容器） */
const postcardLocalPath = computed(() => {
  const source = currentPlayback.value;
  return source?.isLocal && source.localPath ? source.localPath : null;
});

/* ---------- 跳过片头 / 片尾（B-06） ---------- */

const skipMarkOpen = ref(false);
/** 片头/片尾标记按「正在播的这一集」存取；本地起播时不能被详情列表带偏 */
const playingEpisodeId = computed(
  () => playingIdentity.value?.episodeId ?? episodeIdParam.value ?? "",
);
/**
 * 标记归属：作品身份由标题解析（换源/换线路的同季条目共享一份标记），集号解析不出时
 * 退到「整季通用」。标题取条目原名——本地起播时它是下载时存下的那份快照。
 */
const skipTarget = computed<SkipMarkTarget>(() => {
  const it = item.value;
  const line = lines.value.find((l) => l.id === currentLineId.value);
  return {
    mediaId: mediaId.value,
    episodeNumber: playingIdentity.value?.episodeNumber ?? null,
    // 详情还没加载完（本地优先起播）就用下载任务里存的那份标题快照
    title: item.value?.title ?? playingLocalTask.value?.title ?? null,
    // P2：同指纹版本按原秒直传；偏置键复用线路健康那套口径，学到的经验只作用于这一条线路
    contentDigest: playingLocalTask.value?.contentDigest ?? null,
    biasKey: it && line ? lineKey(it.sourceId, it.sourceItemId, line.name) : null,
  };
});

const skipIntro = useSkipIntro({
  target: skipTarget,
  episodeId: playingEpisodeId,
  currentTime: computed(() => player.currentTime),
  duration: computed(() => player.duration),
  autoSkip: computed(() => playerSettings.value.autoSkipIntro),
  // 续播起播不当自动跳的触发条件：见 useSkipIntro 的 auto 闸门
  resumed: computed(() => player.resumeStartSec > 0),
  seek: (sec) => void seek(sec),
});
// 嵌套 ref 在模板里不会自动解包，摊平成顶层绑定再喂给控件
const skipMarks = skipIntro.marks;
const skipZone = skipIntro.zone;
const skipAuto = skipIntro.auto;
const skipTier = skipIntro.tier;

/**
 * 手动标记一次。
 * 源站返回体里没有章节载体（TVBox/爬虫都没有），所以现阶段只吃手动标记；
 * 将来有源站数据时在这里合并优先级，手动标记仍然最可信赖。
 */
async function onSkipMark(
  side: "intro" | "credits",
  sec: number,
): Promise<void> {
  const label = side === "intro" ? "片头结束于" : "片尾开始于";
  const ok =
    side === "intro"
      ? await skipMarkService.markIntroEnd(skipTarget.value, sec, player.duration)
      : await skipMarkService.markCreditsStart(
          skipTarget.value,
          sec,
          player.duration,
        );
  if (ok) toast.success(`${label} ${formatPlayerClock(sec)}，同季各版本按尾部锚点自动对齐`);
  else toast.error("这个位置离片头/片尾太近，标了也不会跳");
}

async function onSkipClear(side: "intro" | "credits"): Promise<void> {
  await skipMarkService.clearSide(skipTarget.value, side, player.duration);
}

/**
 * P1 人工校正三件套（微调 / 套用整季 / 锁定）。写库口径全在 skipMarkService 里，
 * 面板只发意图；失败只给一条 toast，不弹错误页——标记面板不该打断播放。
 */
async function onSkipNudge(side: "intro" | "credits", deltaSec: number): Promise<void> {
  const ok = await skipMarkService.nudgeSide(skipTarget.value, side, deltaSec, player.duration);
  if (!ok) toast.error("这一侧还没有标记，先点「此刻」标一个位置");
}

async function onSkipApplySeason(): Promise<void> {
  const ok = await skipMarkService.applyToSeason(skipTarget.value, player.duration);
  if (ok) toast.success("已把当前边界设为整季默认，同季各集按时长各自对齐");
  else toast.error("还没有可套用的边界");
}

async function onSkipLock(on: boolean): Promise<void> {
  const ok = await skipMarkService.setLock(skipTarget.value, on, player.duration);
  if (ok) {
    toast.success(on ? "已锁定：本集边界不再被自动校准覆盖" : "已解锁：自动校准可覆盖本集边界");
  } else {
    toast.error("还没有可锁定的边界");
  }
}

function onAutoSkipChange(value: boolean): void {
  settings.updateNonBlocking({
    player: { ...playerSettings.value, autoSkipIntro: value },
  });
}

/* ---------- 台词搜索与 A-B 复读（X6 / X9） ---------- */

const lineSearchOpen = ref(false);
const abLoopOpen = ref(false);

/**
 * 当前轨的台词。刻意先摸一遍 `player.subtitles`：cue 是异步解析出来的，解析完成会重发一次
 * 字幕状态——不挂这个依赖，面板可能一直拿着空的旧读数，用户看到的就是「明明有字幕却搜不到」。
 */
const subtitleCues = computed(() => {
  const active = player.subtitles.find((t) => t.id === player.activeSubtitleId);
  if (!active) return [];
  return controller.value?.getSubtitleCues() ?? [];
});
/** 无字幕 / 内嵌轨没有文本 → 入口整颗不出现（不是禁用）：禁用只会让人以为是 bug */
const canSearchLines = computed(() => subtitleCues.value.length > 0);
const activeSubtitleLabel = computed(() => {
  const active = player.subtitles.find((t) => t.id === player.activeSubtitleId);
  return active?.label ?? null;
});

const abLoop = useAbLoop({
  currentTime: computed(() => player.currentTime),
  duration: computed(() => player.duration),
  seekReliable: computed(() => player.seekReliable),
  controller: () => controller.value,
  notify: (text) => toast.info(text, 2400),
});
// 嵌套 ref 在模板里不会自动解包，摊平成顶层绑定（同 skipMarks 的处理）
const abA = abLoop.a;
const abB = abLoop.b;
const abRange = abLoop.range;
const abActive = abLoop.active;
const abReady = abLoop.ready;
const abHint = abLoop.hint;
const abSpan = abLoop.spanText;

/** 点命中项：跳过去，面板留着——逐条回看是常态，跳一次就关等于让人重开重搜 */
function onLineJump(sec: number): void {
  void seek(sec);
}

function onLineSetPoint(kind: "a" | "b", sec: number): void {
  if (kind === "a") abLoop.markA(sec);
  else abLoop.markB(sec);
  toast.info(`${kind.toUpperCase()} 点 = ${formatPlayerClock(sec)}`, 1600);
}

const lineCardBusy = ref(false);

async function onLineExport(content: LineCardContent): Promise<void> {
  if (lineCardBusy.value) return;
  lineCardBusy.value = true;
  const result = await exportLineCard(content);
  if (result.ok) toast.success(result.message, 2200);
  else toast.error(result.message, 2600);
  lineCardBusy.value = false;
}

/** 线路切换进行中（防连点造成两次并发加载，REV-05） */
/**
 * 「本地文件不可用」任务（AC-78 / REV-23）。
 *
 * `resolvePlay` 优先本地播放；若该集已有 `completed` 任务但解析结果仍是网络源，
 * 说明本地文件/Blob 已丢失（服务层同时发出 `local:missing` 事件弹全局 Toast）。
 * 这里记下 taskId，在页面上常驻一条提示条并给出「重新下载」按钮。
 */
const localMissingTaskId = ref<string | null>(null);
/**
 * P0-2：离线文件时间轴异常（`E_LOCAL_STALL`）的任务。
 *
 * 文件在、能打开、能出首帧，但位置永远不动——这类产物重试/换线都救不回来，
 * 页面上唯一有意义的出口是重新下载（重下会走新的转封装 + 自检链路）。
 */
const localStallTaskId = ref<string | null>(null);
const redownloading = ref(false);

/** 投屏能力探测（AC-84）：`isSupported()===false` 时按钮渲染为禁用态 */
async function detectCastSupport(): Promise<void> {
  try {
    castSupported.value = await castService.isSupported();
  } catch {
    castSupported.value = false;
  }
}

async function detectLocalMissing(): Promise<void> {
  const it = item.value;
  const ep = currentEpisode.value;
  const playback = currentPlayback.value;
  if (!it || !ep || !playback || playback.isLocal) {
    localMissingTaskId.value = null;
    return;
  }
  // 判定直接复用服务层的 localMissingForMedia：它与 resolvePlay 用同一个匹配口径
  // （selectCompletedTask），页面里再抄一份"唯一完成任务兜底"会把别的集误指认为本集。
  const missing = await downloadService.localMissingForMedia(it.id, {
    episodeId: ep.id,
    episodeNumber: ep.number,
  });
  if (currentPlayback.value !== playback) return; // 期间已切集/切线，结果作废
  localMissingTaskId.value = missing?.id ?? null;
}

/**
 * P0-2：把停滞的本地产物指回它自己的下载任务（与 `tryPlayLocalFirst` 同一匹配口径）。
 *
 * 只认"已完成"任务：暂停中/失败的任务不该出现在"重新下载"入口里。
 */
function armLocalStallRedownload(): void {
  const ep = currentEpisode.value;
  if (!ep) {
    localStallTaskId.value = null;
    return;
  }
  const record = history.items.find(
    (r) => r.mediaId === mediaId.value && r.episodeId === ep.id,
  );
  const completed = downloads.tasks.filter(
    (t) => t.mediaId === mediaId.value && t.status === "completed",
  );
  const task = selectCompletedTask(completed, {
    episodeId: ep.id,
    episodeNumber: record?.episodeNumber ?? ep.number,
  });
  localStallTaskId.value = task?.id ?? null;
}

/**
 * 重新下载（AC-78②）。
 *
 * 不直接 import `@/services/downloadService`（不在 UI 白名单），
 * 走白名单内的 `downloadStore.retry()`——已完成任务在 Service 内部即转入
 * `redownload()`（复用原记录：清空 blobKey/filePath、进度归零、重新入队）。
 */
async function onRedownload(): Promise<void> {
  const id = localStallTaskId.value ?? localMissingTaskId.value;
  if (!id || redownloading.value) return;
  redownloading.value = true;
  try {
    await downloads.retry(id);
    // 任务已回到 queued（blobKey=null），提示条随状态变化消失
    localMissingTaskId.value = null;
    localStallTaskId.value = null;
    toast.success("已重新加入下载队列", 3000);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    redownloading.value = false;
  }
}

/**
 * FIX-PLAY-C3：本地播放「文件自检」——按容器分工具诊断本机产物。
 *
 * 入口放在播放页「更多」菜单而不是下载列表：已完成任务点卡片是直接起播，
 * 详情弹层根本到不了；而怀疑文件坏掉的人本来就站在播放页里。
 *
 * P2-2：转封装交付的 `.mp4` 也进来——它要的正是轨道/时长/定位这三项，
 * 拿包级 TS 扫描去查它只会得到一句错的结论。
 */
const localScan = ref<{ running: boolean; text: string; path: string } | null>(
  null,
);
const canScanLocalFile = computed(() => {
  const pb = currentPlayback.value;
  return Boolean(
    pb?.isLocal &&
    /\.(ts|mp4)$/i.test(pb.localPath ?? "") &&
    isMediaToolAvailable(),
  );
});
/** 容器决定用哪把尺子：`.ts` 这个后缀在 fMP4 线路上不代表里面是 TS */
const localScanIsTs = computed(() => currentPlayback.value?.format === "ts");

async function runLocalFileScan(): Promise<void> {
  const playback = currentPlayback.value;
  const path = playback?.localPath;
  if (!path || localScan.value?.running) return;
  localScan.value = { running: true, text: "", path };
  try {
    /*
     * P0-4：自检工具跟着判定出来的容器走。`.ts` 这个名字在传输期与容器无关
     * （fMP4 线路的合并产物也叫 `.ts`），拿包级 TS 扫描去查一份 fMP4 只会得到
     * 「这个文件不是标准 TS 分片数据」这句错的结论。
     */
    if (!localScanIsTs.value) {
      const verdict = await verifyRemuxedMedia(path);
      localScan.value = {
        running: false,
        text: verdict ? describeMediaVerify(verdict) : "当前版本不支持文件自检",
        path,
      };
      return;
    }
    const result = await scanTsFile(path);
    localScan.value = {
      running: false,
      text: result ? describeTsScan(result) : "当前版本不支持文件自检",
      path,
    };
  } catch (e) {
    // 读文件/路径类失败是真实故障，不能伪装成结论
    localScan.value = null;
    toast.error(toErrorShape(e).message || "文件自检失败");
  }
}

/* ---------- OPT-26（P2-⑬）：一次播放决策链的一键导出诊断包（B3② 拆到 composable） ---------- */

const {
  exporting: playTraceExporting,
  exportPlayTrace,
  copyError,
} = usePlayerDiagnostics({
  playbackOf: () => currentPlayback.value,
  lineOf: () => currentLine.value,
  nativePreferred: () => nativeEngineEnabled.value || forceNativeEngine.value,
  danmakuReading: () => danmakuChipReading.value,
  controllerOf: () => playerCtl.controller.value,
});

watch(currentPlayback, () => {
  localScan.value = null;
});

/* ---------- 加载播放源 ---------- */
/**
 * 起播等待分级进度（问题一）：
 * resolvePlay → preparing → connecting → buffering → done，按阶段权重推进 progress。
 * 同一阶段内按已耗时秒数做对数渐进，避免视觉卡死。
 */
const loadingStageText = ref("正在加载…");
const loadingProgress = ref(0);
const loadingElapsed = ref(0);
let loadingStartTime = 0;
let loadingRafId = 0;
/** 当前所处阶段及其权重区间 [from, to] */
type StageKey = "resolving" | "preparing" | "connecting" | "buffering" | "done";
let currentStage: StageKey = "resolving";
const STAGE_RANGES: Record<StageKey, [number, number]> = {
  resolving: [0, 45],
  preparing: [45, 52],
  connecting: [52, 80],
  buffering: [80, 95],
  done: [95, 100],
};
const STAGE_TEXT: Record<StageKey, string> = {
  resolving: "正在解析播放地址…",
  preparing: "正在准备数据…",
  connecting: "正在连接播放器…",
  buffering: "正在缓冲首帧…",
  done: "即将播放",
};

/**
 * P-D（U6）｜起播阶段耗时戳：只在播放页内存活，不落库、不进日志导出。
 * 纯旁路——文案、`STAGE_RANGES` 权重、原有的五个 `setStage` 调用点一概没改；
 * 一个戳都没有时 `bootLanes` 给空数组，加载卡就是升级前的「单串文案 + 总耗时」。
 */
const stageMarks = ref<Partial<Record<StageKey, number>>>({});
/**
 * 首帧落地时刻（0 = 还没出画）。与 `done` 不同源：`load()` 返回只代表引擎接单，
 * 画面可能一秒都没走（P0-2 同一口径），所以分级卡最后一段只认这个戳。
 */
const firstFrameAt = ref(0);

function setStage(stage: StageKey, detail?: string): void {
  if (stage === currentStage && !detail) return;
  currentStage = stage;
  stageMarks.value = { ...stageMarks.value, [stage]: Date.now() };
  if (stage === "done") {
    loadingProgress.value = 100;
    loadingStageText.value = STAGE_TEXT.done;
    return;
  }
  loadingStageText.value = detail
    ? `${STAGE_TEXT[stage]}（${detail}）`
    : STAGE_TEXT[stage];
  // 阶段切换时把 progress 拉到区间起点，避免回退
  const [from] = STAGE_RANGES[stage];
  if (loadingProgress.value < from) loadingProgress.value = from;
}

function startLoadingProgress(): void {
  cancelLoadingProgress();
  loadingStartTime = Date.now();
  loadingProgress.value = 0;
  loadingElapsed.value = 0;
  currentStage = "resolving";
  stageMarks.value = { resolving: loadingStartTime };
  firstFrameAt.value = 0;
  loadingStageText.value = STAGE_TEXT.resolving;
  const tick = (): void => {
    const elapsedMs = Date.now() - loadingStartTime;
    loadingElapsed.value = Math.floor(elapsedMs / 1000);
    // P-D：`buffering` 原先是个死阶段（没人调用），首帧那一段全靠「正在连接播放器…」硬撑。
    // 地址已经交给引擎、引擎却说还没画面可给，就推进到「正在缓冲首帧…」；
    // 首帧只认引擎报回「在播」（P0-2 口径），`load()` 返回不算。
    if (currentStage === "connecting" && (player.loading || player.waiting)) {
      setStage("buffering");
    }
    if (currentStage === "buffering" && !firstFrameAt.value && player.playing) {
      firstFrameAt.value = Date.now();
    }
    const [from, to] = STAGE_RANGES[currentStage];
    const span = to - from;
    // 对数渐进：阶段内按 sqrt(elapsed/预算) 逼近上限，避免卡死感
    const stageBudgetMs = currentStage === "resolving" ? 10000 : 5000;
    const ratio = Math.min(1, Math.sqrt(elapsedMs / stageBudgetMs));
    const target = from + span * ratio * 0.9; // 留 10% 给事件驱动跳变
    if (target > loadingProgress.value) loadingProgress.value = target;
    // 6s 后升级文案（保留旧逻辑的"源响应较慢"提示）
    if (elapsedMs > 6000 && currentStage === "resolving") {
      loadingStageText.value = "源响应较慢，仍在连接…";
    }
    loadingRafId = requestAnimationFrame(tick);
  };
  loadingRafId = requestAnimationFrame(tick);
}

function cancelLoadingProgress(): void {
  if (loadingRafId) {
    cancelAnimationFrame(loadingRafId);
    loadingRafId = 0;
  }
}

// 监听 play:stage 事件（来自 libraryService 重试上报等）
const offPlayStage = appEvents.on("play:stage", (payload) => {
  if (payload.stage === "retrying") {
    setStage("resolving", "首次连接失败，正在重试…");
    loadingProgress.value = 20;
    loadingStartTime = Date.now(); // 重置已耗时
    // 取址戳跟着挪：分级卡与总耗时同一个时钟，都算「本轮」，不把首轮白等并进第一段
  }
});
onBeforeUnmount(offPlayStage);

/** 一格走了多久：亚秒给一位小数，十秒以上取整；不到 0.1 秒写「<0.1s」而不是冒充 0.0s */
function laneDurationText(ms: number): string {
  if (ms < 100) return "<0.1s";
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

/**
 * P-D｜起播三段（设计稿 note 06）：取址 → 线路握手 → 首帧，各带自己的耗时。
 * 段界只吃阶段戳，两端齐了才填数字，否则填「…」/「待出」；连第一个戳都没有时
 * 返回空数组，卡片整个退化成升级前的样子（U6 否决就是这条路径）。
 */
const bootLanes = computed<BootLane[]>(() => {
  const resolve = stageMarks.value.resolving;
  const prepare = stageMarks.value.preparing;
  const connect = stageMarks.value.connecting;
  const landed = firstFrameAt.value;
  if (resolve === undefined) return [];
  return [
    {
      key: "resolve",
      name: "取址",
      state: prepare === undefined ? "now" : "done",
      value: prepare === undefined ? "…" : laneDurationText(prepare - resolve),
    },
    {
      key: "handshake",
      name: "线路握手",
      state:
        connect !== undefined ? "done" : prepare === undefined ? "todo" : "now",
      value:
        connect !== undefined && prepare !== undefined
          ? laneDurationText(connect - prepare)
          : connect !== undefined
            ? "…"
            : "待出",
    },
    {
      key: "firstFrame",
      name: "首帧",
      state: landed ? "done" : connect === undefined ? "todo" : "now",
      value:
        landed && connect !== undefined
          ? laneDurationText(landed - connect)
          : connect === undefined
            ? "待出"
            : "…",
    },
  ];
});

/**
 * 起播卡的说明位（note 06 后半段）：这一段等待顺带交代「进度条能不能抽帧」。
 * 抽帧要三件事同时成立——本地文件、拿得到落盘路径、原生取帧能力在场；
 * 缺哪件就写清不给哪件，比在进度条上画一块灰格子诚实。
 * 判据与 `useSeekThumbnails` 的 `enabled` 同源，卡上不会说一套做一套。
 */
const bootNote = computed(() => {
  const playback = currentPlayback.value;
  if (!playback) return "";
  if (!playback.isLocal || !playback.localPath) {
    return "在线源无本地容器 · 首帧只能给缓冲进度，不给帧预览";
  }
  if (!isMediaToolAvailable()) {
    return "本机取帧能力不可用 · 进度条只给时间，不给帧预览";
  }
  return "本地容器已就绪 · 首帧出来后，胶片抽屉即可抽帧";
});

/**
 * 直链带防盗链头时经本机回环代理注入（P1-6）。
 * HLS 由 hls.js 的 xhrSetup 注入头，不需要；代理失败沿用原地址（与旧行为一致）。
 */
async function preparePlayback(
  playback: PlaybackSource,
): Promise<PlaybackSource> {
  const proxied = await localProxyUrl(playback);
  return proxied ? { ...playback, url: proxied } : playback;
}

/**
 * 加载代次（REV-28）：切集/切线并发触发时，过期任务只允许静默退出——
 * 既不能把错误面板盖到新画面上，也不能让慢的旧任务反过来顶掉新任务。
 */
let loadEpoch = 0;

/**
 * P0-2：一次性标记——下一次 `resolveAndLoad` 由用户明确动作触发（面板上的「重试」），
 * 应作废上一轮并重新开始预算。换线引起的路由重建不会置位，因此拿不到新预算。
 */
let nextLoadIsUserIntent = false;

/**
 * 页面存活守卫：卸载后所有异步续体必须自行退出，避免后台链路劫持路由/覆盖全局状态。
 * 与 loadEpoch 配合——卸载时 ++loadEpoch 作废在飞任务的代次校验。
 */
let pageAlive = true;
const pageAbort = new AbortController();

/**
 * REV-24：详情加载失败但本地有下载完成的任务时，直接加载本地播放。
 * 不走 resolveAndLoad（它依赖 item/episodes），而是直接构造播放参数。
 */
async function loadLocalPlay(task: DownloadTask): Promise<void> {
  const epoch = ++loadEpoch;
  localWorkIdentity.value = null;
  localSidecars.value = [];
  // 上一轮若是 Web 侧本地作品（blob 播的），转下载任务起播就把它收回
  releaseLocalBlobs();
  const identity = {
    episodeId: task.episodeId,
    episodeNumber: task.episodeNumber,
    episodeTitle: task.episodeTitle,
  };
  pageLoading.value = true;
  loadError.value = null;
  loadErrorShape.value = null;
  startLoadingProgress();
  // PL-03 批次 E：本地链路原先连决策链窗口都没开（`beginAttempt` 只在常规在线链路里调），
  // 「这一集今天播不了」在导出里是一片空白。窗口与常规链路同一归并口径：同集重算是同一次决策。
  playTraceService.beginAttempt({
    mediaId: mediaId.value ?? "local",
    title: task.title,
    episodeNumber: task.episodeNumber,
    episodeId: task.episodeId,
    lineId: lineIdParam.value ?? null,
    lineName: null,
  });
  playTraceService.note("attempt", "本地优先起播本集", {
    episode: task.episodeNumber,
    preferNative: nativeEngineEnabled.value || forceNativeEngine.value,
  });
  const localResolveStart = Date.now();
  try {
    // 切集瞬间旧画面还在播：先按「旧身份」暂停并把进度落库，
    // 否则 ProgressReporter 会用翻转后的新身份把第 N 集的进度写成第 N+1 集
    const ctl = controller.value;
    if (ctl) {
      ctl.pause();
      await ctl.flushProgress().catch(() => undefined);
    }
    const resolved = await playbackLocatorService.resolve({ kind: "download_task", task });
    if (!pageAlive || epoch !== loadEpoch) return;
    const prepared = await preparePlayback(resolved.playback);
    if (!pageAlive || epoch !== loadEpoch) return;
    // PL-03 批次 E：下载产物同样只记 locator / 容器 / 能力，不记文件路径
    playTraceService.note("resolve", "本地产物已交给播放器", {
      elapsedMs: Date.now() - localResolveStart,
      format: prepared.format,
      isLocal: true,
      ...locatorTraceFields({ locatorKind: resolved.locator.kind, playback: prepared }),
    });
    // 当前源精确记录优先；换源后按同作品、同季、同集读取续播
    const progressMatch = await history.resolveProgress({
      sourceId: task.sourceId,
      mediaId: mediaId.value ?? "local",
      title: task.title,
      year: playbackMediaYear.value ?? null,
      episodeNumber: task.episodeNumber,
      episodeTitle: task.episodeTitle,
    });
    if (!pageAlive || epoch !== loadEpoch) return;
    const record = progressMatch?.record;
    const sameEpisode = record?.episodeId === task.episodeId
      || (progressMatch?.episodeNumber != null && progressMatch?.episodeNumber === task.episodeNumber);
    // PL-02 批次 D：版本表优先。同一份文件自己看到哪最准；重下换了 taskId 时按同集别的版本借，
    // 参照时长用历史行那份（此刻唯一可得的「本集多长」）。命中过闸门判定就不再回退历史，
    // 因为版本表就是同一事实更新的那一份。`?t=` 一类的显式意图仍在调用方更高优先级处理。
    const versionResume = await resolveVersionResume(
      downloadProgressIdentity(task, mediaId.value ?? "local"),
      record?.durationSec ?? null,
    );
    if (!pageAlive || epoch !== loadEpoch) return;
    let start = 0;
    if (!restart.value) {
      if (versionResume.matchedBy) {
        start = versionResume.startSec;
      } else if (record && sameEpisode) {
        const ratio = record.durationSec > 0 ? record.positionSec / record.durationSec : 0;
        if (ratio > 0.05 && ratio < 0.95) start = record.positionSec;
      }
    }
    if (stageRef.value && !controller.value) {
      createController(stageRef.value);
    }
    const opts = buildLocalPlaybackOptions({
      mediaId: mediaId.value ?? "local",
      task,
      tasks: completedLocalTasks.value,
      playback: prepared,
      startPositionSec: start,
      preferNativeEngine: nativeEngineEnabled.value || forceNativeEngine.value,
      // 导航用全集：本地目录缺少的集标注为未下载，下一集按集号 +1
      allEpisodes: localNavSource(task.episodeId),
      loadTask: (candidate) => downloadService.taskToPlayback(candidate),
      preparePlayback,
    });
    currentPlayback.value = opts.playback;
    // 翻转播放身份紧贴 load：之前的等待/进度读取都还属于「旧集」
    localIdentity.value = identity;
    // P0-3：与 resolveAndLoad 走同一个组合式 load——自动起播与错误落点都在那条链里
    await load(opts);
  } catch (e) {
    if (isCanceled(e) || !pageAlive || epoch !== loadEpoch) return;
    loadError.value = toErrorShape(e, "E_NO_PLAY_URL").message;
  } finally {
    if (pageAlive && epoch === loadEpoch) {
      pageLoading.value = false;
      cancelLoadingProgress();
    }
  }
}

function sidecarTracksOf(sidecars: LocalSubtitleCandidate[]) {
  return sidecars.map((candidate) => ({
    id: sidecarTrackId(candidate.fileId, candidate.revision),
    label: candidate.name,
    lang: candidate.langHint ?? "",
    url: `sidecar:${candidate.fileId}:r${candidate.revision}`,
    format: candidate.format,
    source: "sidecar" as const,
    fileId: candidate.fileId,
    revision: candidate.revision,
    bindingKey: sidecarBindingKey(candidate.fileId),
  }));
}

/**
 * 把一次 Locator 解析结果装成播放参数（**纯装配**：不写本页身份）。
 *
 * 首播与预载（`resolveEpisode` 只服务于「下一集预载取址」）共用这一处；侧车列表与播放身份
 * 必须跟「真正 load」绑定，由 `bindLocatorIdentity` 在装配之后、`load()` 之前做——
 * 若在装配里顺手覆写身份，播放中的第 N 集会在预载触发的那一刻被第 N+1 集顶掉：
 * 5 秒节拍与离开 flush 全写进下一集的键，本集重进只能从头播（MuMu 验收 D2）。
 */
function locatorOptionsOf(
  workId: string,
  resolved: Awaited<ReturnType<typeof playbackLocatorService.resolve>>,
  startPositionSec: number,
): PlayerLoadOptions {
  if (resolved.locator.kind === "web_handle") {
    /*
     * 只追加登记。预载（`preloadNext`）也会走到这里，那一集当时还在播：账本不会因为
     * 新登记而挤掉在用的句柄，收回时机一律由下一次真正起播前的 `releaseLocalBlobs()` 定。
     */
    localResources.adopt(resolved.locator.revoke);
  }
  return {
    mediaId: workId,
    episodeId: resolved.episodeKey,
    lineId: "local",
    title: resolved.title,
    posterUrl: resolved.posterUrl,
    playback: { ...resolved.playback, subtitles: sidecarTracksOf(resolved.sidecars) },
    startPositionSec,
    totalEpisodes: resolved.episodes.length > 0 ? resolved.episodes.length : null,
    episodes: resolved.episodes,
    preferLocal: true,
    preferNativeEngine: nativeEngineEnabled.value || forceNativeEngine.value,
    /*
     * HI-01 决策 W3：本地片库这一族从此也写版本表（`origin: 'local'`，键
     * `localFileVersionKeyOf(fileId)` = `stableId('local', fileId)`）。
     * 令牌随这一次加载绑定（`ProgressReporter.bind` 的快照），写入不回看页面当前的集——
     * 与下载链路的 `downloadProgressIdentity` 同一口径：读位置与写位置必须用同一个算子，
     * 否则「记在 A 键、查 B 键」就是静默续播失败。起播位置仍然先看 kv 的轻量续播
     * （决策 D4 不改），版本表是它下面那层「这一份文件看到哪」的事实源，本批只要求
     * 它被写出来供作品级投影折算。切集走路由重建（`loadLocatorPlay` 重新装配并重绑身份）。
     */
    progressIdentity: {
      origin: "local",
      mediaId: workId,
      episodeId: resolved.episodeKey,
      episodeNumber: resolved.episodeNumber,
      lineId: "local",
      title: resolved.title,
      fileId: resolved.fileId,
      fileRevision: resolved.fileRevision,
      rootId: resolved.rootId,
    },
    /*
     * D3：Web handle 不预载。这条链上「预载下一集」= 提前把整片读进内存造一个 `blob:`，
     * 而 Web 端那个地址就是可播地址本身，没有「只解析不取流」的中间形态可留；
     * 真换集时页面走路由重建，那份预载结果也没有消费者。
     */
    disablePreload: resolved.locator.kind === "web_handle",
  };
}

/** 播放身份与侧车只在真正起播前绑定（预载的纯装配不碰它们，见 `locatorOptionsOf` 注释） */
function bindLocatorIdentity(
  workId: string,
  resolved: Awaited<ReturnType<typeof playbackLocatorService.resolve>>,
): void {
  localSidecars.value = resolved.sidecars;
  localWorkIdentity.value = {
    workId,
    episodeKey: resolved.episodeKey,
    episodeNumber: resolved.episodeNumber,
    fileId: resolved.fileId,
    title: resolved.title,
  };
}

/**
 * PL-01：本地作品起播（片库「选集 + 选版本」入口）。
 *
 * 与下载任务那条链并列：Locator 服务把「作品 + 集号 + 文件」降维成 PlaybackSource，
 * 本函数只负责页面身份、续播位置与资源撤销；进度写 kv 不写 history（决策 D4）。
 */
async function loadLocatorPlay(
  workId: string,
  episodeKey: string,
  versionId: string | null,
): Promise<void> {
  const epoch = ++loadEpoch;
  localIdentity.value = null;
  pageLoading.value = true;
  loadError.value = null;
  loadErrorShape.value = null;
  startLoadingProgress();
  try {
    const ctl = controller.value;
    if (ctl) {
      ctl.pause();
      await ctl.flushProgress().catch(() => undefined);
    }
    releaseLocalBlobs();
    /*
     * 离开下载任务链路：本地作品这一集的字幕来自侧车，`localSubtitlesOf` 再不会被触发，
     * 于是「换集就地回收」那道闸失效——上一集已下载字幕那批 `blob:`（每组都是一整份字幕文本）
     * 会一直挂到退出播放页。这里当场放掉，`downloadService` 的缓存与进程台账同时归零。
     */
    downloadService.releaseLocalSubtitles();

    const resolved = await playbackLocatorService.resolve(
      { kind: "local_work", workId, episodeKey },
      { preferredVersionId: versionId },
    );
    if (!pageAlive || epoch !== loadEpoch) {
      if (resolved.locator.kind === "web_handle") resolved.locator.revoke?.();
      return;
    }
    if (versionId) {
      void playbackLocatorService.rememberVersion(workId, episodeKey, versionId).catch(() => undefined);
    }
    /*
     * PL-03 批次 E：本地作品链路也要开决策链窗口——PL-03 判的就是本地文件，导出里不能只有
     * 在线那一段。放在 resolve 之后是按真值开窗口（`episodeNumber` 参与归并，提前开会拿到 null，
     * 换集就不清空窗口了）。locator 种类是这里最有用的一条：SAF / blob / 应用内文件。
     */
    playTraceService.beginAttempt({
      mediaId: workId,
      title: resolved.title,
      episodeNumber: resolved.episodeNumber,
      episodeId: resolved.episodeKey,
      lineId: "local",
      lineName: null,
    });
    playTraceService.note("resolve", "本地作品已定位到文件", {
      locatorVersion: versionId ?? "自动挑选",
      isLocal: true,
      ...locatorTraceFields({ locatorKind: resolved.locator.kind, playback: resolved.playback }),
    });

    const progress = await playbackLocatorService.readProgress(workId, episodeKey);
    let start = 0;
    if (
      progress && progress.fileId === resolved.fileId && !restart.value
      && progress.durationSec > 0
    ) {
      const ratio = progress.positionSec / progress.durationSec;
      if (ratio > 0.05 && ratio < 0.95) start = progress.positionSec;
    }

    if (stageRef.value && !controller.value) createController(stageRef.value);

    const opts: PlayerLoadOptions = {
      ...locatorOptionsOf(workId, resolved, start),
      // 只服务于「下一集预载取址」（真切集走路由 → `loadLocatorPlay`）：装配是纯的，
      // 侧车/播放身份不跟它换（D2），只有 blob 句柄照旧进账本等下一次起播统一收回
      resolveEpisode: async (nextEpisodeKey) => {
        const next = await playbackLocatorService.resolve({
          kind: "local_work",
          workId,
          episodeKey: nextEpisodeKey,
        });
        /*
         * 回来时这一轮已经不作数了（页面卸载，或被更新的加载取代）：这一集 never 上屏，
         * 句柄就地收回后作废。少了这道闸，卸载后到达的装配会把 `blob:` 写进一个没人引用的
         * 变量里——页面早没了，地址一直挂在进程上（PL-04 批次 C 的 G1）。
         */
        if (!pageAlive || epoch !== loadEpoch || !localResources.alive) {
          if (next.locator.kind === "web_handle") next.locator.revoke?.();
          throw new AppError("E_ABORTED", "播放页已离开，本次切集作废");
        }
        return locatorOptionsOf(workId, next, 0);
      },
    };
    // 身份与侧车贴着 load 翻转：预载走的纯装配不会到这里，播放中的集不被下一集顶掉（D2）
    bindLocatorIdentity(workId, resolved);
    currentPlayback.value = opts.playback;
    await load(opts);
  } catch (e) {
    if (isCanceled(e) || !pageAlive || epoch !== loadEpoch) return;
    loadError.value = toErrorShape(e).message;
    loadErrorShape.value = null;
  } finally {
    if (pageAlive && epoch === loadEpoch) {
      pageLoading.value = false;
      cancelLoadingProgress();
    }
  }
}

/**
 * P1-4：本地优先起播（下载列表 `local=1` 入口与 REV-24 详情失败兜底共用）。
 *
 * 常规链路必然 `await library.loadDetail()`——离线/慢源时它要等满 HTTP 超时，
 * 从下载列表点进来的已下载内容因此"一直卡住"。这里只查本机任务与本文件，
 * 一行网络请求都不发。返回 false 表示本机没有这一集（或文件已丢），
 * 由调用方回落到常规（网络）链路。
 */
async function tryPlayLocalFirst(episodeId: string): Promise<boolean> {
  /*
   * 本地导航目录已按集号标好「是否已下载」：控制器切过去的 `next` 可能来自详情里
   * 另一条线路的条目 id（与下载任务 id 不同），按 id 精确匹配会漏，于是先按导航条目取任务。
   */
  const navTask = localNavigation.value
    ?.find((entry) => entry.episode.episodeId === episodeId)?.localTask ?? null;
  const requestedEpisode = navigationEpisodes.value.find((ep) => ep.id === episodeId)
    ?? episodes.value.find((ep) => ep.id === episodeId);
  const requestedNumber = requestedEpisode?.number
    ?? history.items.find(
      (record) => record.mediaId === mediaId.value && record.episodeId === episodeId,
    )?.episodeNumber
    ?? null;
  // 与 resolvePlay 同一套匹配口径（P0-2）：宁可不起播，也不播成别的集
  const localTask = navTask ?? selectCompletedTask(completedLocalTasks.value, {
    episodeId,
    episodeNumber: requestedNumber,
    // 同集号兜底时优先当初解析到的那条线路，避免换上另一条线路的文件
    lineId: lineIdParam.value,
  });
  if (!localTask) return false;

  try {
    await loadLocalPlay(localTask);
    bindEmbeddedTracks();
    return true;
  } catch (e) {
    if (isCanceled(e)) return true;
    if (pageAlive) {
      pageLoading.value = false;
      cancelLoadingProgress();
      loadError.value = toErrorShape(e, "E_LOCAL_CORRUPT").message;
    }
    return true;
  }
}

/**
 * 解析并加载当前集/线路。
 * 返回是否成功：`resolvePlay` 抛错 → `loadError`；引擎加载失败 → `player.error`。
 * 线路切换需要据此判断是否回退原线路（AC-55 / REV-05）。
 */
async function resolveAndLoad(): Promise<boolean> {
  const epoch = ++loadEpoch;
  const userIntent = nextLoadIsUserIntent;
  nextLoadIsUserIntent = false;
  // 一旦走在线解析，画面就不再是本地下载任务那一集——身份必须交还给 currentEpisode
  localIdentity.value = null;
  localWorkIdentity.value = null;
  localSidecars.value = [];
  // 同上：在线解析接手画面后，本地 web_handle 的 blob 没有消费者了，立刻撤销
  releaseLocalBlobs();
  // 同上（PL-04 批次 D）：在线这一路的字幕由解析结果给，已下载字幕那批地址就地回收，不留到退出页面
  downloadService.releaseLocalSubtitles();
  const it = item.value;
  const ep = currentEpisode.value;
  /*
   * OPT-26（P2-⑬）：决策链窗口按「条目 + 集号」归并。兜底换线、停滞重取址都会再跑一遍
   * 这里，但那是同一次决策；换集/换条目才是新的一轮，前面的事件必须清空。
   */
  if (it) {
    playTraceService.beginAttempt({
      mediaId: it.id,
      title: it.title,
      episodeNumber: ep?.number ?? null,
      episodeId: ep?.id ?? null,
      lineId: currentLineId.value,
      lineName: currentLine.value?.name ?? null,
    });
  }
  if (targetEpisodeMissing.value) {
    // P1-1：目标集在当前线路定位不到——不起播，把选择权交回用户
    logger.warn("目标集在当前线路无法定位，已拦在起播前", {
      mediaId: mediaId.value,
      episodeId: episodeIdParam.value,
      lineId: currentLineId.value,
      episodeCount: episodes.value.length,
    });
    playTraceService.note("attempt", "目标集在当前线路定位不到，已拦在起播前", {
      episodeId: episodeIdParam.value,
      lineId: currentLineId.value,
      episodeCount: episodes.value.length,
    });
    loadError.value = "要播的这一集在当前线路里已经找不到了";
    loadErrorShape.value = null;
    pageLoading.value = false;
    return false;
  }
  if (!it || !ep) {
    loadError.value = "找不到要播放的内容";
    pageLoading.value = false;
    return false;
  }
  pageLoading.value = true;
  loadError.value = null;
  loadErrorShape.value = null;
  noVideoDismissed.value = false;
  startLoadingProgress();
  // P0-2：起播时刻即本轮预算的起算点；预算住在跨路由存活的会话里，重建不再归零
  noteFailoverLoad(
    failoverAttemptKey(it?.sourceId ?? "", currentLineId.value, ep.id),
    "resolveAndLoad",
    userIntent,
  );
  playTraceService.note("attempt", userIntent ? "用户点播本集" : "自动起播本集", {
    line: currentLine.value?.name ?? null,
    episode: ep.number,
    restart: restart.value,
    deepLinkSec: tParamSec.value,
    preferNative: nativeEngineEnabled.value || forceNativeEngine.value,
  });
  const resolveStartTime = Date.now();
  try {
    const resolved = await playbackLocatorService.resolve({
      kind: "http",
      playback: await library.resolvePlay(it.id, ep.id, currentLineId.value),
    });
    if (!pageAlive || epoch !== loadEpoch) return false;
    const playback = resolved.playback;
    setStage("preparing");
    const prepared = await preparePlayback(playback);
    if (!pageAlive || epoch !== loadEpoch) return false;
    setStage("connecting");
    currentPlayback.value = prepared;
    // OPT-26（P2-⑫）：从这一刻起计地址年龄——寿命学习判的是「这一条直链发给播放器后能撑多久」
    playUrlLifetimeService.noteAddressIssued(prepared.url);
    playTraceService.note("resolve", "地址已交给播放器", {
      elapsedMs: Date.now() - resolveStartTime,
      host: hostOf(prepared.url),
      format: prepared.format,
      isLocal: prepared.isLocal,
      // PL-03 批次 E：locator 与容器/能力/引擎链一起进诊断链（http 定位不会有容器结论，键缺席即「没判」）
      ...locatorTraceFields({ locatorKind: resolved.locator.kind, playback: prepared }),
      expiresAt: prepared.expiresAt === null ? "源侧未报" : null,
      learnedTtlSec: secondsOf(playUrlLifetimeService.ttlOf(prepared.url)),
    });
    // PL-02 批次 C/D：版本进度的身份令牌随「这一次加载的内容」绑定，读位置与写位置共用同一个
    // 算子。切集途中 `describe()` 会翻到新集（那挡住的是历史那一跳），令牌仍指向被看的那一集。
    const webIdentityOf = (
      episodeId: string,
      episodeNumber: number | null,
      lineId: string | null,
    ): PlayerProgressIdentity => ({
      origin: "web",
      sourceId: it.sourceId,
      mediaId: it.id,
      episodeId,
      episodeNumber,
      lineId,
      title: it.title,
    });
    const progressIdentity = webIdentityOf(ep.id, ep.number, prepared.lineId);
    const progressMatch = await history.resolveProgress({
      sourceId: it.sourceId,
      mediaId: it.id,
      title: it.title,
      year: it.year,
      episodeNumber: ep.number,
      episodeTitle: ep.title,
    });
    const rec = progressMatch?.record;
    const sameEpisode = rec?.episodeId === ep.id
      || (progressMatch?.episodeNumber != null && progressMatch.episodeNumber === ep.number);
    // PL-02 批次 D：版本表优先——同版本（同一 `sourceId:mediaId:episodeId`）直接用自己的位置，
    // 换线路导致 episodeId 漂移时按同集别的版本借（参照时长用历史行，其次用分集时长）。
    // 命中过闸门判定就不再回退历史：版本表是同一事实更新的那一份。
    const versionResume = await resolveVersionResume(
      progressIdentity,
      rec?.durationSec ?? ep.durationSec ?? null,
    );
    if (!pageAlive || epoch !== loadEpoch) return false;
    let start = 0;
    if (!restart.value) {
      // 口令深链 `?t=` 是显式意图，优先于一切记忆（切线路/换集后 query 会被重建，天然只生效一次）
      if (tParamSec.value !== null) {
        start = tParamSec.value;
      } else if (versionResume.matchedBy) {
        start = versionResume.startSec;
      } else if (rec && sameEpisode) {
        const duration =
          rec.durationSec > 0 ? rec.durationSec : (ep.durationSec ?? 0);
        const ratio = duration > 0 ? rec.positionSec / duration : 0;
        if (ratio > 0.05 && ratio < 0.95) start = rec.positionSec;
      }
      // BB-01：历史没接上（换线路后 episodeId 漂移、记录缺失）时按黑匣子集号锚兜底，
      // 口径与 history 相同的首尾闸门；`?ep=` 深链带显式 t 之外的一切首轮起播都适用
      if (start === 0 && tParamSec.value === null) {
        const bb = blackboxAnchor.value;
        if (
          bb &&
          (bb.episodeNumber === null || bb.episodeNumber === ep.number)
        ) {
          const ratio =
            bb.durationSec > 0 ? bb.positionSec / bb.durationSec : 0;
          if (ratio > 0.05 && ratio < 0.95) start = bb.positionSec;
        }
      }
    }
    // P0-7: 续播位置注入 PlaybackSource，原生引擎随 prepare 下发（省掉起播后 seek）
    if (start > 0) {
      prepared.startPositionMs = start * 1000;
    }

    const episodeRefs = episodes.value.map((e) => ({
      episodeId: e.id,
      number: e.number,
      title: e.title,
    }));

    const opts: PlayerLoadOptions = {
      mediaId: it.id,
      episodeId: ep.id,
      lineId: prepared.lineId,
      title: it.title,
      posterUrl: it.posterUrl,
      playback: prepared,
      startPositionSec: start,
      totalEpisodes: episodes.value.length > 0 ? episodes.value.length : null,
      episodes: episodeRefs,
      preferLocal: prepared.isLocal,
      preferNativeEngine: nativeEngineEnabled.value || forceNativeEngine.value,
      progressIdentity,
      resolveEpisode: async (targetEpisodeId) => {
        const target = episodes.value.find((e) => e.id === targetEpisodeId);
        if (!target) throw new Error("剧集不存在");
        const nextPlayback = await library.resolvePlay(
          it.id,
          target.id,
          currentLineId.value,
        );
        const nextPrepared = await preparePlayback(nextPlayback);
        return {
          mediaId: it.id,
          episodeId: target.id,
          lineId: nextPrepared.lineId,
          title: it.title,
          posterUrl: it.posterUrl,
          playback: nextPrepared,
          startPositionSec: 0,
          totalEpisodes: episodes.value.length,
          episodes: episodeRefs,
          preferLocal: nextPrepared.isLocal,
          preferNativeEngine:
            nativeEngineEnabled.value || forceNativeEngine.value,
          progressIdentity: webIdentityOf(
            target.id,
            target.number,
            nextPrepared.lineId,
          ),
        };
      },
    };

    await load(opts);
    if (!pageAlive || epoch !== loadEpoch) return false;
    setStage("done");
    // 「本地文件不可用，已切换网络源」时在页面给出「重新下载」入口（AC-78②）
    void detectLocalMissing();
    // `load()` 内部把失败写入 player.error 而不抛出，这里显式判定
    const ok = loadError.value === null && player.error === null;
    if (ok) {
      // P0-2：这里**不**算本轮成功——`load()` 返回 true 只表示引擎接单，画面可能一秒都没走。
      // 兜底额度的释放改由 `player.currentTime` 实际推进触发（见黑匣子那个 watcher）。
      // 批次1：记录线路成功
      const line = currentLine.value;
      if (line && it) {
        lineHealthService.recordSuccess(
          lineKey(it.sourceId, it.sourceItemId, line.name),
          Date.now() - resolveStartTime,
        );
      }
    }
    return ok;
  } catch (e) {
    if (!pageAlive || epoch !== loadEpoch) return false;
    // P0-3：解析失败也失效缓存，避免重试复用坏 URL
    library.invalidatePlayCache(mediaId.value);
    const shape = toErrorShape(e, "E_NO_PLAY_URL");
    // 批次1：记录线路失败（按错误分类）
    const line = currentLine.value;
    if (line && it) {
      lineHealthService.recordFail(
        lineKey(it.sourceId, it.sourceItemId, line.name),
        shape.code,
      );
    }
    // 失败换线时并发解析会双跑：先成功者已在播，后失败者（嗅探 15s 超时）若把
    // 错误面板盖上去，用户看到的是「有声音却报无播放地址」。播放中一律不覆盖。
    if (player.playing) return false;
    loadErrorShape.value = shape;
    loadError.value = shape.message;
    void runFailover(shape, "resolve");
    return false;
  } finally {
    // 只有最新一代负责收尾，避免旧任务把新任务的 loading 关掉
    if (pageAlive && epoch === loadEpoch) {
      pageLoading.value = false;
      cancelLoadingProgress();
    }
  }
}

/**
 * deviceService 延迟加载：与状态栏/常亮同一处理方式，避免把 Capacitor 插件拉进首屏模块图
 * （会让路由级测试的模块加载变慢）。
 */
function deviceApi(): Promise<
  typeof import("@/services/deviceService").deviceService
> {
  return import("@/services/deviceService").then((m) => m.deviceService);
}

/**
 * 进入播放页：确定亮度/音量的落点与起点（API-12 二期 + P1-4 音量记忆）。
 *
 * - 原生可用：亮度起点取系统当前背光（不写窗口覆盖，画面本来就停在系统亮度上），
 *   音量取系统当前档位（系统本身就记忆音量，回填 `lastVolume` 反而会覆盖
 *   用户在其它 App 里的调整）。
 * - 原生不可用（Web / 旧包 / 插件缺失）：落点退回「黑色遮罩 + 播放器倍率」，
 *   亮度满档即遮罩不生效（视觉上仍等同于系统亮度），音量按记忆值恢复。
 */
async function initPlaybackLevels(): Promise<void> {
  const levels = await deviceApi()
    .then((d) => d.readSystemLevels())
    .catch(() => null);

  if (!levels) {
    player.patch({
      levelSource: "app",
      brightness: BRIGHTNESS_MAX,
      volume: settings.player?.lastVolume ?? 100,
    });
    return;
  }

  player.patch({
    levelSource: "system",
    brightness: levels.brightness,
    volume: levels.volume,
  });
}

onMounted(async () => {
  void detectCastSupport();
  // REV-24：sources 用于详情失败时判断源是否存在
  await Promise.all([
    settings.load(),
    history.load(),
    favorites.load(),
    downloads.load(),
    sources.load(),
    achievements.load(),
  ]);
  // F2：连看计数（彩蛋开关 gate）。播放页逐集重建，计数落在 store 才能跨集累积。
  if (settings.easterEggsEnabled) {
    achievements.noteEpisodeEntry(
      mediaId.value,
      episodeIdParam.value,
      item.value?.title ?? null,
    );
  }
  // P1-4 + API-12：亮度/音量起点（必须在 createController 之前，决定引擎倍率的初值）
  await initPlaybackLevels();

  // PL-01：片库「选集 + 选版本」入口。没有在线条目，也不查下载任务，因此绝不能落到详情解析
  const workParam = typeof route.query.work === "string" ? route.query.work : "";
  if (workParam) {
    const episodeParam = typeof route.query.ep === "string" ? route.query.ep : "movie";
    const fileParam = typeof route.query.file === "string" ? route.query.file : null;
    detailReady.value = true;
    await loadLocatorPlay(workParam, episodeParam, fileParam);
    return;
  }

  // BB-01：详情加载前读黑匣子——首帧选集/线路的集号锚要用它
  if (!restart.value) {
    const resume = await peekBlackbox(mediaId.value);
    if (resume && pageAlive) blackboxAnchor.value = resume;
  }

  const episodeParam =
    typeof route.params.episodeId === "string" ? route.params.episodeId : "";
  // P1-4：下载列表入口（`?local=1`）先本地起播，详情后台补——离线时不再被网络解析吊住
  if (
    route.query.local === "1" &&
    episodeParam &&
    (await tryPlayLocalFirst(episodeParam))
  ) {
    detailReady.value = true;
    void library.loadDetail(mediaId.value);
    return;
  }

  await library.loadDetail(mediaId.value);
  detailReady.value = true;
  if (library.detailState === "error") {
    // REV-24：详情失败但本地有下载完成的任务时，允许直接本地播放
    if (episodeParam && (await tryPlayLocalFirst(episodeParam))) return;
    loadError.value = library.error?.message ?? "详情加载失败";
    pageLoading.value = false;
    return;
  }
  if (stageRef.value) createController(stageRef.value);
  // EXT-07：控制器建好后订阅内嵌轨道状态（切集由控制器自己重置）
  bindEmbeddedTracks();
  await resolveAndLoad();
  announceHistoryLineFallback();
  // BB-01：倍速记忆——只在进入页面这一次生效，之后用户手动调整不再被覆盖
  if (blackboxAnchor.value && blackboxAnchor.value.rate !== player.rate) {
    setRate(blackboxAnchor.value.rate);
  }
  // AC-68：记录集号已下线时明确提示，而不是静默从第 1 集起播
  announceOfflineEpisode();
});

/* ---------- 关闭时写回进度 ---------- */

/**
 * BB-01 黑匣子写入。
 *
 * `usePlayerController` 的卸载钩子先跑并 reset 播放器（音量同理），届时 `player.currentTime`
 * 已归零——所以播放中持续留一份最近快照，卸载时用 `force` 补写这份，而不是现场读引擎。
 * 落盘由服务内部 30s 节流，这里 10s 一拍只为缩短卸载瞬间的陈旧度。
 */
let blackboxLive: Omit<BlackboxSnapshot, "at"> | null = null;
function captureBlackbox(): void {
  const identity = playingIdentity.value;
  const durationSec = Math.floor(player.duration || 0);
  const positionSec = Math.floor(player.currentTime || 0);
  if (
    !identity ||
    !mediaId.value ||
    durationSec <= 0 ||
    positionSec > durationSec
  )
    return;
  blackboxLive = {
    mediaId: mediaId.value,
    episodeNumber: identity.episodeNumber,
    lineId: currentLineId.value,
    positionSec,
    durationSec,
    rate: player.rate,
  };
}
watch(
  () => player.currentTime,
  () => {
    if (!player.playing) return;
    captureBlackbox();
    // P0-2：本轮成功的唯一口径 = 画面真的在走（`load()` 返回 true 不算）
    notePlaybackAdvanced();
  },
);
// 换集/换线路的瞬间旧位置不再可信：置空，等新一集的第一个 timeupdate 再填
watch(currentPlayback, () => {
  blackboxLive = null;
});
const blackboxTimer = window.setInterval(() => {
  captureBlackbox();
  if (blackboxLive) void notePlayback(blackboxLive);
}, 10_000);

/**
 * P1-4 音量写回值。
 *
 * `usePlayerController` 的卸载钩子先跑（`player.reset()` 把音量打回 100），
 * 本钩子后跑，直接读 store 拿到的永远是默认值——这正是旧版「记忆音量/亮度」
 * 存下 100/100 的原因。这里同步留一份最后一次生效的值。
 */
let lastVolumeForMemory = 100;
watch(
  () => player.volume,
  (volume) => {
    lastVolumeForMemory = Math.round(volume);
  },
  { flush: "sync" },
);

onBeforeUnmount(() => {
  cancelAutoNext();
  clearSeekPreview();
  // BB-01：退出瞬间补写一次（此刻引擎已被 composable 复位，只能用播放期间留存的快照）
  window.clearInterval(blackboxTimer);
  if (blackboxLive) void notePlayback(blackboxLive, { force: true });
  // 起播进度 rAF 自续不受 finally 守卫保护：卸载会置反 pageAlive/epoch，
  // 不在这里显式取消就会留下常驻循环。
  cancelLoadingProgress();
  // 页面存活守卫：卸载后作废所有在飞异步链，防止后台链路劫持路由/覆盖全局状态
  pageAlive = false;
  ++loadEpoch;
  pageAbort.abort();
  // MD-04：已下载字幕的 Blob URL 记在 downloadService 的缓存里，不随组件销毁。
  // 换集时装配下一集会就地回收上一批，这里兜住"看完直接退出"——漏掉就把整场观看的字幕留在内存里。
  downloadService.releaseLocalSubtitles();
  // P0-2：换源搜索的超时器与在飞请求随实例收口；本轮预算只有在"不是自己引起的导航"
  // 时才收回——换线引起的重建必须把 deadline 与已试线路带过去，否则又回到无限重试。
  cancelAlternateSourceSearch();
  if (!hasPendingFailoverNavigation()) cancelFailoverRound("cancelled");
  // P1-4：音量记忆写回。音量在原生下由系统自己记住，这里存的值只在退回倍率路径时使用。
  settings.updateNonBlocking({
    player: {
      ...settings.player,
      lastVolume: lastVolumeForMemory,
    },
  });
});

/** 换源（切集/切线路）等于换了一部片子：预览层与保持计时都不该留在新画面上 */
watch(() => currentPlayback.value, clearSeekPreview);

/* ---------- 标题/集标签 ---------- */
const titleText = computed(() => fallbackTitle.value);

/**
 * 音频模式的背景层只是 `blur(28px)` 的色底，按原图请求纯属浪费；
 * 带鉴权的源（WebDAV / AList）还必须走 blob——`<img>` 没有注头通道，裸地址必 401。
 */
const { authedUrl: authedPoster, pending: authedPosterPending } = useAuthedPoster(
  computed(() => item.value?.sourceId ?? null),
  computed(() => item.value?.posterUrl ?? null),
);
// #86：字节还在飞时留空，先绑裸地址等于白送一条 401（`<img>` 没有注头通道）。
const audioBlurSrc = computed(() => {
  if (authedPoster.value) return authedPoster.value;
  if (authedPosterPending.value) return null;
  return sizedImage(item.value?.posterUrl ?? null, IMG_W_BLUR);
});
const episodeLabel = computed(() => {
  const identity = playingIdentity.value;
  if (!identity) return "";
  const ep = navigationEpisodes.value.find((entry) => entry.id === identity.episodeId);
  const number =
    identity.episodeNumber ??
    (ep?.id === identity.episodeId ? ep.number : null);
  if (number === null) return "";
  if (!hasEpisodeNav.value && navigationEpisodes.value.length <= 1) return "";
  // 副标题只有当目录里的这一集正是正在播的这一集时才可信
  const sub =
    ep && ep.number === number && ep.title && ep.title !== `第 ${number} 集`
      ? ` · ${ep.title}`
      : "";
  return `第 ${number} 集${sub}`;
});
/** chrome 摘要用的集号/总集数（1 起；单集影片不给集号） */
const epTotal = computed(() =>
  hasEpisodeNav.value ? navigationEpisodes.value.length : 0,
);
const epIndex = computed(() => {
  const identity = playingIdentity.value;
  if (!identity) return 0;
  const index = navigationEpisodes.value.findIndex((entry) => entry.id === identity.episodeId);
  return index >= 0 ? index + 1 : (identity.episodeNumber ?? 0);
});
/** 跳过条右侧的数字：片头给结束时刻，片尾给片尾长度 */
const skipTargetSec = computed(() => {
  const marks = skipMarks.value;
  if (!marks) return 0;
  if (skipZone.value === "credits") {
    return marks.creditsStartSec === null
      ? 0
      : Math.max(0, player.duration - marks.creditsStartSec);
  }
  return marks.introEndSec ?? 0;
});

/** 精细倍速滑杆会给出预设档之外的值（0.5~2，步进 0.05），引擎按浮点接受 */
function onSetRate(value: number): void {
  setRate(value as PlaybackRate);
}

/** 弹层滑杆与手势走同一条路：HUD、落点（app/system）、记忆都由 onGesture 统一处理 */
function onSetVolume(value: number): void {
  onGesture({ type: "volume", value, delta: value - player.volume });
}

function onSetBrightness(value: number): void {
  onGesture({ type: "brightness", value, delta: value - player.brightness });
}

/** ⑥ fold 常驻滑杆：input 给的是字符串，转数值后与手势走同一条路 */
function onFoldVolume(v: number): void {
  onSetVolume(v);
}

function onFoldBrightness(v: number): void {
  onSetBrightness(v);
}

/** 缓冲水位：player.buffered 是「已缓冲到的秒数」，换算成百分比才读得懂 */
const foldBufferPercent = computed(() =>
  player.duration > 0
    ? Math.round(
        Math.min(100, Math.max(0, (player.buffered / player.duration) * 100)),
      )
    : 0,
);

const qualityLabel = computed(() =>
  resolvedQuality.value === QUALITY_AUTO ? "自动" : resolvedQuality.value,
);

/**
 * P-A：顶栏源身份徽标。事实源是当前解析出的那一路播放源，不是会话意图——
 * 「本地文件不可用，已切换网络源」（AC-78）之后徽标必须跟着改口，否则绿档在骗人。
 */
const localSource = computed(() => currentPlayback.value?.isLocal === true);
/** 在线给源站名；订阅被删或还没拿到详情时退到「在线源」，徽标第一段不留空 */
const sourceTier = computed(() => {
  if (localSource.value) return "本地文件";
  const id = item.value?.sourceId;
  return (id && sources.sources.find((s) => s.id === id)?.name) || "在线源";
});

/* ---------- 操作 ---------- */

/**
 * 返回键 / 顶栏返回（AC-52 返回键分层）：
 * - 第 1 次：帮助浮层打开 → 只关浮层；
 * - 第 1 次：全屏中 → 只退全屏，保持播放页与播放状态；
 * - 第 2 次：退出播放页 → 先 `flushProgress()` 写回进度，再回详情。
 *
 * 同时注册到 `useBackButton`（Android 硬件返回键），使物理返回键与 UI 返回
 * 走完全相同的分支。
 */
function goBack(): void {
  // 帮助浮层打开时，返回键先撤浮层（与全屏同一套分层，AC-52）
  if (gestureHelpVisible.value) {
    closeGestureHelp();
    return;
  }
  if (player.fullscreen) {
    void exitFullscreen();
    return;
  }
  void playerCtl.controller.value?.flushProgress();
  // 封面飞回入口卡片：必须在导航发起前立浮层，App.vue 才会把滑入换成淡入
  rewindSharedCover(
    stageRef.value,
    mediaId.value,
    item.value?.posterUrl ?? null,
  );
  if (globalThis.history.length > 1) router.back();
  else
    void router.replace({ name: "detail", params: { mediaId: mediaId.value } });
}

useBackButton({
  // 始终消费：与顶栏返回按钮完全同一套分支（全屏→退全屏；否则写回进度→回详情），
  // 避免 Android 返回键走 useBackButton 默认的 router.back() 而跳过进度写回。
  handler: () => {
    goBack();
    return true;
  },
});

function openDetail(): void {
  void router.replace({ name: "detail", params: { mediaId: mediaId.value } });
}

/** REV-24：源已移除时，删除该历史记录并返回首页 */
async function removeHistoryAndGoBack(): Promise<void> {
  const record = history.items.find((r) => r.mediaId === mediaId.value);
  if (record) {
    await history.remove(record.id);
  }
  void router.replace({ name: "home" });
}

/* ---------- B3①：选集 / 换线 / 起播失败兜底链（拆到 usePlaybackSession） ---------- */
const {
  failoverRunning,
  pendingLineSwitchEpisode,
  pendingMediaSwitch,
  canHealthCheck,
  canSwitchSourceManual,
  loadErrorGuidance,
  loadErrorMagnet,
  loadErrorTechLine,
  loadErrorGateMs,
  loadErrorRetryLabel,
  canRetryNative,
  playbackStarted,
  failoverHandle,
  noteFailoverLoad,
  notePlaybackAdvanced,
  cancelAlternateSourceSearch,
  runFailover,
  playFromFirstEpisode,
  onSwitchLine,
  onSwitchLineById,
  onSwitchSource,
  retryWithNativeEngine,
} = usePlaybackSession({
  router,
  mediaId,
  episodeIdParam,
  lineIdParam,
  localFirst: () => route.query.local === "1" || localIdentity.value !== null,
  lineId,
  episodes,
  currentLine,
  currentLineId,
  currentEpisode,
  targetEpisodeNumber,
  routeEpisodeNumber,
  playback: currentPlayback,
  controller: () => playerCtl.controller.value,
  loadError,
  loadErrorShape,
  forceNativeEngine,
  pageAlive: () => pageAlive,
  pageAbort: pageAbort.signal,
  resolveAndLoad,
  armLocalStallRedownload,
  localStallTaskId,
});

function dismissNoVideo(): void {
  noVideoDismissed.value = true;
}

/** 外部应用打开（磁力交给下载器/播放器；失败给明确 Toast） */
async function openExternalUrl(url: string): Promise<void> {
  const result = await castService.openExternal(url);
  if (result.started) return;
  if (result.reason === "unsupported-platform") {
    toast.info("当前环境无法打开外部链接（仅 Android App 支持）");
    return;
  }
  toast.error(result.error?.message ?? "打开失败，请安装下载器后重试");
}

/** v1.8/CHG-26：跳设置页源管理区（一键禁用失效源入口） */
function goHealthCheck(): void {
  void router.push("/settings");
}

async function onCast(): Promise<void> {
  // 首版仅系统分享（API-11）；能力探测失败必须给出提示而不是抛错（AC-82）。
  try {
    const supported = await castService.isSupported();
    if (!supported) {
      castSupported.value = false;
      toast.info("当前平台不支持投屏，请在 Android App 内使用");
      return;
    }
    const playback = currentPlayback.value;
    if (!playback) {
      toast.info("暂无可投屏的内容");
      return;
    }
    playerCtl.controller.value?.pause();
    const result = await castService.cast({
      kind: "url",
      url: playback.url,
      mime: playback.format === "hls" ? "application/x-mpegURL" : "video/*",
      title: titleText.value,
      linkedUrl: playback.url,
    });
    if (!result.started) {
      toast.info(
        result.reason === "canceled" ? "已取消投屏" : "未找到可用的投屏目标",
      );
    }
  } catch (e) {
    toast.info(toErrorShape(e).message);
  }
}

async function onDownloadCurrent(): Promise<void> {
  const it = item.value;
  const ep = currentEpisode.value;
  if (!it || !ep) return;
  downloading.value = true;
  try {
    const inputs = await library.toDownloadInputs(it.id, [ep.id]);
    // P3-3：换一条线路（不同源、不同 id）时，`createMany` 的字面判重认不出来，本地能攒下
    // 同一集的若干份；下单前把重复摊开说清楚，但只确认不拦截——换线路常正因为上一份下不动。
    if (!(await guards.confirmCrossLineDuplicates(inputs, downloads.tasks)))
      return;
    // REV-07 / AC-76：Web 端 >1GB 在下单前提示改用 App；确认后仍可继续
    const largeFileHint = await downloads.checkLargeFile(inputs);
    if (largeFileHint !== null) {
      const goOn = await ui.confirm({
        title: "文件较大",
        message: largeFileHint,
        confirmText: "仍要下载",
      });
      if (!goOn) return;
    }
    // REV-15 / FR-30：重复下载给出明确提示，而不是静默忽略
    const { created, skipped } = await downloads.createMany(inputs);
    pickerOpen.value = false;
    if (created.length === 0 && skipped.length > 0) {
      toast.info("该集已在下载列表中");
      return;
    }
    toast.success(
      skipped.length > 0 ? "已加入下载（该集已在列表中）" : "已加入下载",
    );
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    downloading.value = false;
  }
}

/** 收藏写库在飞：双击会让「读存在性 → 写/删」交错，期间只处理第一次点击 */
const favoritePending = ref(false);

async function onToggleFavorite(): Promise<void> {
  const it = item.value;
  if (!it || favoritePending.value) return;
  favoritePending.value = true;
  try {
    const added = await favorites.toggle({
      sourceId: it.sourceId,
      mediaId: it.id,
      title: it.title,
      posterUrl: it.posterUrl,
      type: it.type,
      year: it.year,
    });
    toast.success(added ? "已收藏" : "已取消收藏");
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    favoritePending.value = false;
  }
}

const isFavorite = computed(() => {
  const it = item.value;
  return it ? favorites.isFavorite(it.sourceId, it.id) : false;
});

const downloadedIds = computed(() =>
  completedLocalTasks.value.map((task) => task.episodeId),
);

/**
 * SHARE-CODE：生成观影口令（G-C10 起带票根卡）。
 * 纯元数据（片名/年份/集号/时间点），不含任何播放地址、源或订阅——
 * 对方能否看到取决于其自有订阅，分享的是「坐标」，不是「资源」。
 *
 * 弹层里的「保存票根」取代了原来的纯文字系统分享：同一个分享面板，现在多带一张卡，
 * 而复制与卡上印的那串文本同源于 `buildShareText`，协议没有为卡片改动过任何字节。
 */
const shareCodeOpen = ref(false);
/** 打开弹层那一刻拍下坐标：播放还在走，口令不该跟着漂 */
const shareCodePayload = ref<ShareCodePayload | null>(null);
const shareCodeText = computed(() =>
  shareCodePayload.value ? buildShareText(shareCodePayload.value) : "",
);

function openShareCode(): void {
  const it = item.value;
  if (!it) return;
  shareCodePayload.value = {
    title: it.title,
    year: it.year ?? null,
    // 单集内容（电影/正片）不带集号；多线路长剧才需要定位到集
    episodeNumber:
      episodes.value.length <= 1
        ? null
        : (playingIdentity.value?.episodeNumber ?? null),
    positionSec: Math.floor(player.currentTime || 0),
  };
  drawerOpen.value = false;
  shareCodeOpen.value = true;
}

async function copyShareCode(): Promise<void> {
  const text = shareCodeText.value;
  shareCodeOpen.value = false;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast.success("观影口令已复制，粘到对方的搜索框即可续上");
  } catch {
    // 剪贴板被系统拒了（无焦点/无权限）：把文本原样摊出来，用户还能手选
    toast.info(text, 8000);
  }
}

/**
 * 字幕设置的持久化：字号/描边/偏移都是滑块，拖动一帧触发一次 `@input`，
 * 直接写存储会把 IDB 写打成一片。本地值保持即时（画面跟着动），落盘收敛成一次。
 */
const persistSubtitles = useDebounce(() => {
  settings.updateNonBlocking({
    player: { ...playerSettings.value, subtitle: { ...localSubtitles.value } },
  });
}, 300);
// 卸载时挂起的最后一次不能丢：useDebounce 自己的 onBeforeUnmount 只做 cancel，这里补 flush
onBeforeUnmount(() => persistSubtitles.flush());

function onSubtitleSettings(patch: Partial<SubtitleSettings>): void {
  localSubtitles.value = { ...localSubtitles.value, ...patch };
  if (patch.offsetSec !== undefined) setSubtitleOffset(patch.offsetSec);
  persistSubtitles();
}

/**
 * ASS 渲染层每帧现读播放时刻（MD-04 / 决策 Y4）。
 *
 * 不用 `player.currentTime`：那是 timeupdate 的 4~10Hz 快照，淡入和卡拉 OK
 * 按它走会变成逐格跳字。
 */
function readSubtitleTime(): number {
  return playerCtl.controller.value?.getState().currentTime ?? 0;
}

/**
 * 激活轨的生效偏移（独立档优先、回落全局）——与 `SubtitleManager.textAt` 用的是同一个值。
 * 纯文本层按 `effectiveOffset` 对齐，ASS 层若改用全局档，两条通道就会各显示各的时刻。
 */
const subtitleActiveOffsetSec = computed(() => {
  const active = player.subtitles.find((t) => t.id === player.activeSubtitleId);
  return active?.offsetSec ?? localSubtitles.value.offsetSec ?? 0;
});

function onDisplayModeSelect(mode: ResizeMode): void {
  setResizeMode(mode);
  settings.updateNonBlocking({
    player: { ...playerSettings.value, resizeMode: mode },
  });
}

/**
 * G-A09：双指捏合切画幅。捏的过程中实时换档（只换档才发一次到引擎），
 * 抬手后弹簧吸附到最近一档并落盘；中途被打断则还原档位且不落盘。
 */
const pinchResizeEnabled = computed(
  () => playerSettings.value.pinchResizeEnabled !== false,
);
const {
  visible: pinchHudVisible,
  pos: pinchPos,
  mode: pinchMode,
  onSample: onPinchSample,
  onEnd: onPinchEnd,
} = usePinchResize({
  currentMode: () => currentResizeMode.value,
  apply: (mode) => setResizeMode(mode),
  commit: (mode) =>
    settings.updateNonBlocking({
      player: { ...playerSettings.value, resizeMode: mode },
    }),
  onShift: () => haptic("light"),
});

function setAmbilight(on: boolean): void {
  // 用户手动重新打开 = 要重试一轮，不能被上一轮的降级原因挡住
  if (on) ambilightBlocked.value = null;
  settings.updateNonBlocking({
    player: { ...playerSettings.value, ambilight: on },
  });
}

function setAmbilightIntensity(value: number): void {
  settings.updateNonBlocking({
    player: { ...playerSettings.value, ambilightIntensity: value },
  });
}

// 跨域污染按源站而定：换源/换集就把降级原因清掉，让新一轮播放重新试
watch(
  () => currentPlayback.value?.url ?? null,
  () => {
    ambilightBlocked.value = null;
  },
);

/**
 * 本次播放取不到画面帧：只降级这一轮，不改用户设置。
 * 画布被跨域污染只说明这个源站读不到像素，写死成关会让换源后的好源也永远没机会。
 */
function onAmbilightBlocked(reason: AmbilightBlockReason): void {
  if (reason === "reduced-motion") return;
  ambilightBlocked.value = reason;
  toast.info(
    reason === "no-video"
      ? "当前引擎取不到画面帧，本次播放暂停氛围光"
      : "画面像素不可读取（源站未开放跨域），本次播放暂停氛围光",
    2600,
  );
}

/**
 * 选集：只改路由，加载由 `episodeId` watcher 唯一入口负责（REV-28）。
 * 之前这里与 watcher 各调一次 `resolveAndLoad()`，一次切集会发两遍清单请求，
 * 且旧请求被取消后还会把 E_ABORTED 写进错误面板。
 */
function chooseEpisode(ep: Episode): void {
  drawerOpen.value = false;
  if (ep.id === playingIdentity.value?.episodeId) return;
  /*
   * G-A06：过片幕布在路由替换**前**触发。切集只更新路由参数，幕布状态交给模块级并渲染在 App 壳里。
   * 只演一次视觉：不换集音轨——连播时这声「啪」会盖住正在播的台词，代价大于惊喜。
   */
  if (settings.easterEggsEnabled) {
    playEpisodeLeader(ep.number);
    haptic("light");
  }
  /*
   * 线路只在路由里已显式带过时才沿用：App 按 query 重建播放页，主动补写 lineId
   * 会让每次切集都整页重建（全屏/控制器状态被拆掉）。真正换线走 switchLine，它会写线路。
   */
  const routeLineId = typeof route.query.lineId === "string" ? route.query.lineId : null;
  void router.replace({
    name: "player",
    params: { mediaId: mediaId.value, episodeId: ep.id },
    query: {
      ...(route.query.local === "1" || localIdentity.value ? { local: "1" } : {}),
      ...(routeLineId ? { lineId: routeLineId } : {}),
    },
  });
}

function retryPanel(): void {
  // P0-3：重试时先失效缓存，避免复用导致失败的旧 URL
  library.invalidatePlayCache(mediaId.value);
  // P0-2：用户明确重试 = 新意图（上一轮作废，预算重新开始）
  nextLoadIsUserIntent = true;
  void resolveAndLoad();
}

/**
 * OPT-26（P2-⑫）：每集已用掉的自动恢复次数（换集归零）。
 *
 * 播放器层每次加载只报一次停滞，这里再叠一层上限：地址怎么换都救不了源侧真断流，
 * 不能把「重新取址」变成无限重连。
 */
const stallRecoverRounds = ref(0);

/**
 * 在线流停滞 → 自动重新取址续播。
 *
 * 症状是「画面停住但没有任何报错」：签名直链过期后 ExoPlayer 只会一直说 buffering，
 * WebView 连 waiting 都不发。用户此时唯一的办法是退出重进，而退出重进做的事正是
 * 重新取址——这里把它提前自动做掉。动作必须放在播放页：解析服务、线路、进度写回
 * 都在这一层，播放器层拿不到解析服务。
 *
 * 不抢兜底链：`failoverRunning` 或已有待跳转的换线/换源时让路，那时该由兜底决定。
 */
async function autoRecoverFromStall(positionSec: number): Promise<void> {
  const playback = currentPlayback.value;
  if (!playback || playback.isLocal || !pageAlive) return;
  if (failoverRunning.value || hasPendingFailoverNavigation()) return;
  if (stallRecoverRounds.value >= 2) {
    logger.warn("在线流停滞，自动恢复额度已用尽", {
      positionSec,
      url: playback.url,
    });
    return;
  }
  stallRecoverRounds.value += 1;
  playTraceService.note("stall", "在线流停滞，自动重新取址续播", {
    positionSec: Math.round(positionSec),
    round: stallRecoverRounds.value,
    engine: player.engineKind,
    addressAgeSec: Math.round(
      (playUrlLifetimeService.addressAgeMs(playback.url) ?? 0) / 1000,
    ),
    learnedTtlSec: secondsOf(playUrlLifetimeService.ttlOf(playback.url)),
  });
  // 顺手把这次断供记成该 host 的地址寿命样本：下次起播前就该重新取址，而不是等画面停住
  const addressAgeSec = playUrlLifetimeService.recordStale(playback.url);
  logger.warn("在线流停滞，自动重新取址续播", {
    positionSec,
    engine: player.engineKind,
    addressAgeSec,
    url: playback.url,
  });
  ui.toast("播放中断，正在重新获取地址", "info", 2200);
  // 先把位置写回历史：`resolveAndLoad` 的续播位取自历史记录，不 flush 就退回上一个写入点
  await playerCtl.controller.value?.flushProgress();
  library.invalidatePlayCache(mediaId.value);
  // 自动恢复不是用户新意图：兜底预算要继续，不能借停滞把上一轮额度重置
  const ok = await resolveAndLoad();
  if (!ok || !pageAlive) return;
  const ctl = playerCtl.controller.value;
  // 历史续播位可能比停滞位置旧几秒，差得多就直接定位回停滞点
  if (ctl && Math.abs(ctl.getState().currentTime - positionSec) > 2) ctl.seek(positionSec);
}

watch(stallSignal, (signal) => {
  if (signal) void autoRecoverFromStall(signal.positionSec);
});

function onBackgroundContinue(): void {
  resumeFromBackground();
  void togglePlay();
}

function onBackgroundExit(): void {
  resumeFromBackground();
  goBack();
}

/**
 * 引擎是否为原生。必须声明在 `useDanmakuPanel` 之前：那条链里的 `useDanmakuContrast`
 * 带 `immediate: true` 的 watch 会在 setup 期就把它求值一次，晚一行声明就是 TDZ 崩整页。
 */
const engineIsNative = computed(() => player.engineKind === "native");

/* ---------- v1.7/CHG-22：弹幕（只读展示）（B3 第二批① 拆到 composable） ---------- */

const {
  danmakuOpen,
  danmakuStylePanelOpen,
  danmakuSettings,
  danmakuChipReading,
  canIgnoreDanmakuYear,
  danmakuCandidateYears,
  danmakuContrastBlocked,
  rhythmBandData,
  densityBandData,
  danmakuPick,
  danmakuPicked,
  danmakuLiked,
  danmakuLikeCount,
  danmakuSidecarOpen,
  danmakuComments,
  danmakuLikes,
  toggleDanmakuSidecar,
  likeDanmakuComment,
  copyDanmakuText,
  toggleDanmaku,
  rematchDanmaku,
  rematchDanmakuIgnoringYear,
  rematchDanmakuWithYear,
  importLocalDanmaku,
  onDanmakuLike,
  blockPickedDanmaku,
} = useDanmakuPanel({
  identity: () => danmakuIdentity.value,
  pageLoading: () => pageLoading.value,
  stageOf: () => stageRef.value,
  currentTime: () => player.currentTime,
  duration: () => player.duration,
  playing: () => player.playing,
  waiting: () => player.waiting,
  rate: () => player.rate,
  engineIsNative: () => engineIsNative.value,
  resizeMode: () => currentResizeMode.value,
  mediaId: () => mediaId.value,
  titleOf: () => item.value?.title ?? null,
  seek: (sec) => void seek(sec),
  pauseAutoHide,
});

/** v1.8 修复：原生引擎 surface 移到 WebView 之下，DOM 层（弹幕/字幕）可见，无需互斥 */

/* ---------- EXT-07：内嵌字幕 / 音轨（B3 第三批① 拆到 composable） ---------- */

const {
  embeddedTracks,
  tracksLoading,
  tracksError,
  subtitleOn,
  audioChipLabel,
  subtitleTrackText,
  audioTrackText,
  bindEmbeddedTracks,
  refreshEmbeddedTracks,
  openEmbeddedAudioMenu,
  onSelectEmbeddedSubtitle,
  onSelectAudioTrack,
  openExternalSubtitleSheet,
  openSubtitlePanel,
  toggleSubtitle,
} = usePlayerTracks({
  controller: () => playerCtl.controller.value,
  engineIsNative: () => engineIsNative.value,
  mediaId: () => mediaId.value,
  episodeId: () => playingIdentity.value?.episodeId ?? null,
  subtitlePreferredLang: () => subtitleSettings.value.preferredLang,
  setSubtitlePreferredLang: (lang) => {
    void settings
      .update({
        player: { subtitle: { ...subtitleSettings.value, preferredLang: lang } },
      })
      .catch(() => undefined);
  },
  selectExternalSubtitle: (id) => selectSubtitle(id),
  subtitleOpen,
  subtitleTrackOpen,
  audioTrackOpen,
});

/**
 * P-C｜竖屏参数带的读数：只在此处排版，值一律取自各参数的现有主人
 * （倍速 = `player.rate`，字幕 = `subtitleTrackText`，弹幕 = `danmakuChipReading`，
 * 音轨 = `audioTrackText`），本视图不再另算一份。
 */
const foldRateText = computed(() => `${player.rate}x`);
const foldDanmakuText = computed(() =>
  danmakuSettings.value.enabled ? danmakuChipReading.value || "开" : "关",
);
/** 内嵌音轨只在原生引擎存在，且一条都没有时不给入口（红线：无数据 = 无入口） */
const foldAudioEntry = computed(
  () => engineIsNative.value && embeddedTracks.value.audio.length > 0,
);

/**
 * 单击先问弹幕：点中了就吞掉这次单击（不再开关控制条，否则 HUD 会盖在操作条上），
 * 没点中则一切照旧——互动开关关掉时 `tapAt` 直接返回 false，链路与升级前完全一致。
 */
function onStageIntent(intent: GestureIntent): void {
  // 长按帮助不进 onGesture：它不是播放控制，且要过弹出策略
  if (intent.type === "long-press-help") {
    maybeShowGestureHelp();
    return;
  }
  if (intent.type === "single-tap" && danmakuPick.tapAt(intent.x, intent.y))
    return;
  onGesture(intent);
}

/* ---------- 监听 route 集号变化（选集/切集后重新加载） ---------- */
watch(episodeIdParam, async (next, prev) => {
  if (!detailReady.value || next === prev) return;
  // 线路切换内部改路由时由 `switchLine` 自己加载，这里跳过以免同一集加载两次
  if (
    pendingLineSwitchEpisode.value !== null &&
    next === pendingLineSwitchEpisode.value
  )
    return;
  // OPT-26（P2-⑫）：停滞恢复额度按集发放，换集重新开始
  stallRecoverRounds.value = 0;
  // X9：复读区间按集作废。控制器那边也会撤，这里清的是面板上的两个点，
  // 否则下一集会顶着上一集的 A/B 显示「正在循环」。
  abLoop.clear();
  if (localWorkIdentity.value) {
    if (next) await loadLocatorPlay(localWorkIdentity.value.workId, next, null);
    return;
  }
  if (route.query.local === "1" || localIdentity.value) {
    if (next && (await tryPlayLocalFirst(next))) {
      announceOfflineEpisode();
      return;
    }
    // 本地没有这一集：本地导航已按全集走，未下载的集回落在线播放而不是报错
    if (next && library.detail?.episodes.some((episode) => episode.id === next)) {
      await resolveAndLoad();
      announceOfflineEpisode();
      return;
    }
    loadError.value = "要播放的本地文件已不存在，请重新下载这一集";
    loadErrorShape.value = null;
    pageLoading.value = false;
    return;
  }
  await resolveAndLoad();
  // 直接带旧集号进入（历史/继续观看）时同样提示已下线（AC-68）
  announceOfflineEpisode();
});

/* ---------- 监听 route 媒体变化（换源/外部导航时复位状态） ---------- */
watch(mediaId, async (next, prev) => {
  if (next === prev || !detailReady.value) return;
  // PL-01：本地作品入口没有在线条目，换作品由 `loadLocatorPlay` 自己接，不能落到详情解析
  if (typeof route.query.work === "string") return;
  // applyAlternateSource 自己发起的导航，跳过以避免重复加载
  if (pendingMediaSwitch.value !== null && next === pendingMediaSwitch.value) return;
  // 复位每媒体状态（旧线路 id 对新片无效、旧下线提示不跨片）
  lineId.value = null;
  announcedOffline.value = null;
  announcedHistoryLineFallback.value = null;
  localMissingTaskId.value = null;
  // P0-2：换片属于新的用户意图——在飞的换源搜索作废，预算由随后的
  // `beginLoadAttempt` 判定为不同目标而自然取代上一轮
  cancelAlternateSourceSearch();
  // X9：换片同样作废复读——两部的时长与台词都不相干，留着点会把新片按旧位置来回拽
  abLoop.clear();
  // 外部导航改路由（如用户从相关列表点另一部片）：重新加载详情与播放
  await library.loadDetail(next);
  if (!pageAlive) return;
  await resolveAndLoad();
});

/* ---------- 键盘与滚轮（B3 第三批② 拆到 composable：设计规范 ⑨ 14 档按键 + Shift + 数字键，X4 起键位可改） ---------- */

const pictureRef = ref<HTMLElement | null>(null);

const { keyNav } = usePlayerKeyWheel({
  stageEl: () => pictureRef.value,
  seekStepSec: () => playerSettings.value.seekStepSec ?? 10,
  screenLocked,
  drawerOpen,
  openDrawer,
  toggleScreenLock,
  gestureHelpVisible,
  showGestureHelp,
  closeGestureHelp,
  nudgeControls,
  togglePlay,
  seek,
  setVolume: onSetVolume,
  setBrightness: onSetBrightness,
  toggleFullscreen,
  exitFullscreen,
  toggleSubtitle,
  toggleDanmaku,
  pipActive: () => pipActive.value,
  shortcuts: () => playerSettings.value.shortcuts,
});

// 原生引擎的「画面挖洞」class 由控制器的 nativeattempt 事件加上（见 usePlayerController），
// 离开页面时那次撤销回调可能还没跑；留着 html.native-underlay 会让整站背景透明。
onBeforeUnmount(() => {
  document.documentElement.classList.remove("native-underlay");
  // 终态销毁（不是 releaseAll）：之后任何迟到的装配句柄一登记就被撤销，G1 从根上封住
  localResources.dispose();
});

/* ---------- OPT-06 / EXT-07：画中画（B3 第三批③ 拆到 composable） ---------- */

const { pipSupported, pipActive, togglePip } = usePlayerPip({
  controller: () => playerCtl.controller.value,
  controlsVisible,
  setControlsVisible,
  backgroundPaused,
  resumeFromBackground,
  pipAutoEnter: () => settings.settings?.pipAutoEnter ?? false,
});

/* ---------- P-F 弹幕旁听席：入口条件与让位互斥 ---------- */

/** 「无数据＝无入口」：只有画面撑得下窄列（横屏）且真有弹幕可搬时，顶栏才长出第二段 */
const danmakuSidecarAvailable = computed(
  () => immersive.value && !pipActive.value && danmakuComments.value.length > 0,
);

/**
 * 让位条件一消失就收回旁听席，而不是把 `data-sidecar="1"` 留在那儿。
 *
 * 三种情形都属于「看不出来坏」：窄列压根没渲染（竖屏容器查询不命中、PiP 里被隐藏、
 * 抽屉占了同一侧），但画面内互动仍被 `danmakuSidecarOpen` 压着——弹幕既搬不出画，
 * 也点不回操作条。抽屉那一路还会让 `.pl-stage` 吃两次 `padding-right`，画面挤到三成宽。
 */
watch([immersive, pipActive, drawerOpen], ([land, inPip, drawer]) => {
  if (!land || inPip || drawer) danmakuSidecarOpen.value = false;
});

/** 反向同理：从顶栏点开画时把抽屉收起，同一侧只留一列，画面只让一次位 */
watch(danmakuSidecarOpen, (open) => {
  if (open) drawerOpen.value = false;
});

</script>

<template>
  <main
    ref="rootRef"
    class="player-root pl-frame"
    :class="{
      'player-root--landscape': immersive,
      'player-root--native': player.engineKind === 'native',
      'player-root--pip': pipActive,
    }"
    data-route="player"
  >
    <!-- 播放器外壳：竖屏＝画面带 + 下方信息区，横屏/全屏＝画面铺满、信息区收起 -->
    <div
      class="player-page pl-shell"
      :data-chrome="chromeVisible ? 'visible' : 'hidden'"
      :data-fit="currentResizeMode"
      :data-state="chromeState"
      :data-help="gestureHelpVisible ? '1' : '0'"
      :data-locked="screenLocked ? '1' : '0'"
      :data-danmaku="danmakuSettings.enabled ? '1' : '0'"
      :data-drawer="drawerOpen ? '1' : '0'"
      :data-sidecar="danmakuSidecarOpen ? '1' : '0'"
      :data-keynav="keyNav ? '1' : '0'"
      @pointerdown="keyNav = false"
    >
      <div ref="stageRef" class="player-stage pl-stage">
        <!-- 视频矩形：所有 chrome 严格限制在这一层内，竖屏不再压住整块屏 -->
        <div ref="pictureRef" class="pl-picture">
          <PlayerSurface
            :subtitle-text="player.subtitleText"
            :subtitle-text-secondary="player.subtitleTextSecondary"
            :subtitle="localSubtitles"
            :ass-doc="player.subtitleAss"
            :subtitle-offset-sec="subtitleActiveOffsetSec"
            :read-subtitle-time="readSubtitleTime"
            :brightness="player.brightness"
            :mask="player.levelSource === 'app'"
            :immersive="immersive"
            :ambilight-enabled="ambilightEnabled && !pipActive"
            :ambilight-intensity="ambilightIntensity"
            :native-engine="engineIsNative"
            @ambilight-blocked="onAmbilightBlocked"
          >
            <!-- B2：纯音频模式原生画面层已隐藏，用海报 + 声波把「还在播」表达出来 -->
            <div v-if="audioOnly && !pipActive" class="audio-stage">
              <img
                v-if="audioBlurSrc"
                class="audio-stage__blur"
                :src="audioBlurSrc"
                alt=""
                aria-hidden="true"
                loading="lazy"
                decoding="async"
                draggable="false"
              />
              <div class="audio-stage__scrim" aria-hidden="true" />
              <div class="audio-stage__body">
                <div class="audio-stage__cover">
                  <PosterImage
                    :src="item?.posterUrl ?? null"
                    :alt="titleText"
                    :fallback-title="titleText"
                    :source-id="item?.sourceId ?? null"
                    eager
                  />
                </div>
                <div class="audio-stage__meta">
                  <span class="audio-stage__badge">纯音频</span>
                  <p class="audio-stage__title">{{ titleText }}</p>
                  <p v-if="episodeLabel" class="audio-stage__sub">
                    {{ episodeLabel }}
                  </p>
                  <div
                    class="audio-stage__bars"
                    :class="{ 'audio-stage__bars--still': !player.playing }"
                    aria-hidden="true"
                  >
                    <i v-for="n in 5" :key="n" />
                  </div>
                </div>
              </div>
            </div>

            <!-- A-03：拖动进度时把目标帧垫在主画面位置，引擎到位后撤掉 -->
            <div
              v-if="seekPreviewUrl && !pipActive"
              class="seek-preview"
              aria-hidden="true"
            >
              <img :src="seekPreviewUrl" alt="" draggable="false" />
            </div>

            <!-- B-04：点中弹幕后浮在它头顶的操作条（canvas 不吃指针，靠手势层递坐标） -->
            <DanmakuActions
              v-if="danmakuPicked"
              :pick="danmakuPicked"
              :liked="danmakuLiked"
              :like-count="danmakuLikeCount"
              @like="onDanmakuLike"
              @copy="danmakuPick.copyText"
              @block="blockPickedDanmaku"
              @locate="danmakuPick.locate"
              @close="danmakuPick.close"
            />

            <GestureLayer
              v-if="
                !pageLoading && !loadError && !player.error && !screenLocked
              "
              :seek-max-sec="gestureSettings.seekMaxSec"
              :seek-enabled="player.seekReliable"
              :sensitivity="gestureSettings.sensitivity"
              :long-press-help-enabled="gestureHelpEnabled"
              :pinch="pinchResizeEnabled"
              :pinch-start-mode="currentResizeMode"
              @intent="onStageIntent"
              @pointer-down="onGesturePointerDown"
              @pinch-sample="onPinchSample"
              @pinch-end="onPinchEnd"
            />

            <!-- G-A09：捏合时的画幅尺（纯呈现，不吃指针） -->
            <PinchResizeHud
              v-if="pinchHudVisible"
              :pos="pinchPos"
              :mode="pinchMode"
            />

            <!-- P1-1：手势引导（首次进入自动显示） -->
            <GestureGuide
              v-if="
                !pageLoading && !loadError && !player.error && !screenLocked
              "
              :pinch-enabled="pinchResizeEnabled"
            />

            <PlayerHud
              :kind="hud.kind"
              :value="hud.value"
              :delta-sec="hud.deltaSec"
            />

            <PlayerControls
              v-if="!loadError"
              :visible="chromeVisible"
              :title="titleText"
              :ep-index="epIndex"
              :ep-total="epTotal"
              :playing="player.playing"
              :waiting="player.loading || player.waiting"
              :current-time="player.currentTime"
              :duration="player.duration"
              :seek-reliable="player.seekReliable"
              :buffered="player.buffered"
              :rate="player.rate"
              :can-prev="canPrev"
              :can-next="canNext"
              :show-episode-nav="hasEpisodeNav"
              :fullscreen="player.fullscreen"
              :subtitle-active="subtitleOn"
              :subtitle-label="subtitleTrackText"
              :quality-label="qualityLabel"
              :line-name="currentLine?.name ?? ''"
              :source-tier="sourceTier"
              :local-source="localSource"
              :danmaku-enabled="danmakuSettings.enabled"
              :danmaku-reading="danmakuChipReading"
              :sidecar-available="danmakuSidecarAvailable"
              :sidecar-out="danmakuSidecarOpen"
              :seek-step="playerSettings.seekStepSec"
              :volume="player.volume"
              :brightness="player.brightness"
              :locked="screenLocked"
              :skip-zone="pipActive || countdown !== null ? null : skipZone"
              :skip-target-sec="skipTargetSec"
              :skip-tier="skipTier"
              :film="seekFilm"
              :marks="skipMarks"
              :seek-detent="seekDetent"
              :seek-cells="seekCells"
              :rhythm="rhythmBandData"
              :density="densityBandData"
              @back="goBack"
              @toggle-play="togglePlay"
              @prev="goToPrevEpisode"
              @next="goToNextEpisode"
              @seek="onSeekCommit"
              @seeking="onSeekPreview"
              @scrub="setScrubbing"
              @set-rate="onSetRate"
              @set-volume="onSetVolume"
              @set-brightness="onSetBrightness"
              @open-quality="openDrawer('av')"
              @open-line="openDrawer('line')"
              @open-subtitle="openSubtitlePanel"
              @open-episodes="openDrawer('ep')"
              @open-more="openDrawer('more')"
              @toggle-danmaku="toggleDanmaku"
              @toggle-sidecar="toggleDanmakuSidecar"
              @toggle-fullscreen="toggleFullscreen"
              @toggle-lock="toggleScreenLock"
              @skip="skipIntro.skip"
              @skip-dismiss="skipIntro.dismiss"
              @pause-auto-hide="pauseAutoHide"
              @nudge="nudgeControls"
            />

            <!-- EXT-07：沉浸态音轨入口（横屏控制条没有音轨位，用浮动胶囊补齐） -->
            <button
              v-if="
                engineIsNative &&
                immersive &&
                !pipActive &&
                !screenLocked &&
                embeddedTracks.audio.length > 0
              "
              class="player-audio-chip"
              :class="{ 'player-audio-chip--hidden': !controlsVisible }"
              type="button"
              :aria-label="`音轨：${audioChipLabel}`"
              data-test="player-audio-chip"
              @click="openEmbeddedAudioMenu"
            >
              {{ audioChipLabel }}
            </button>

            <!-- ⑦ 加载中 / 缓冲：同一层。加载交代「走到哪一步、等了多久」，
                 缓冲只交代在等——分阶段信息只在首次起播那条链上才有。 -->
            <div
              v-if="chromeState === 'loading' || chromeState === 'buffering'"
              class="pl-buf"
              role="status"
              aria-live="polite"
            >
              <PlayLoadingBar
                v-if="chromeState === 'loading'"
                :progress="loadingProgress"
                :stage-text="loadingStageText"
                :elapsed="loadingElapsed"
                :lanes="bootLanes"
                :note="bootNote"
              />
              <template v-else>
                <span class="pl-buf__ring" aria-hidden="true" />
                <p class="pl-buf__text">正在缓冲…</p>
              </template>
              <div v-if="chromeState === 'loading'" class="pl-buf__acts">
                <button
                  class="pl-cta pl-cta--ghost"
                  type="button"
                  @click="goBack"
                >
                  取消
                </button>
              </div>
            </div>

            <!-- 自动连播 -->
            <NextEpisodePrompt
              v-if="countdown !== null"
              mode="auto-next"
              :countdown="countdown"
              :next-label="canNext ? '下一集' : ''"
              @confirm="goToNextEpisode"
              @cancel="cancelAutoNext"
            />

            <!-- 回前台续播 -->
            <NextEpisodePrompt
              v-if="backgroundPaused"
              mode="resume"
              @confirm="onBackgroundContinue"
              @cancel="onBackgroundExit"
            />

            <!-- B4：屏幕锁（⑦）：拦截片常驻在 pl-lock 层，靠 --z-lock 压住上面各层，
                 不再依赖 DOM 顺序；抽屉/折叠区已在 toggleScreenLock() 里真关掉。
                 压暗与解锁键不常驻——轻点画面才唤回，3s 后自动收起。
                 竖屏也生效（稿 `K`）：锁屏层只铺画面矩形，信息区靠 inert 让位，
                 出口是唤回的解锁键（键盘还有 `K` / `Escape`）——退出全屏会自动解锁，但竖屏本来就没有全屏可退。 -->
            <PlayerScreenLock
              v-if="!pipActive && !loadError && !player.error"
              :locked="screenLocked"
              @toggle="toggleScreenLock"
            />
          </PlayerSurface>

          <!-- 弹幕样式实时调节面板（非模态，叠在视频矩形内） -->
          <DanmakuStylePanel
            :open="danmakuStylePanelOpen && !screenLocked"
            :contrast-blocked="danmakuContrastBlocked"
            @close="danmakuStylePanelOpen = false"
          />
        </div>
        <!-- /.pl-picture -->
      </div>

      <!-- ⑥ 竖屏下方信息区（横屏/全屏隐藏，入口由 chrome 与更多面板承载） -->
      <section
        v-if="!immersive"
        class="pl-fold"
        :inert="screenLocked || undefined"
        aria-label="播放信息与快捷控制"
      >
        <!-- 黑屏检测：零帧或已解码但画面持续近黑 -->
        <div
          v-if="noVideo && !noVideoDismissed && !pageLoading && !player.error"
          class="player-novideo"
          role="alert"
          data-test="player-novideo"
        >
          <p class="player-novideo__title">当前线路没有可见画面</p>
          <p v-if="noVideo.reason === 'zero-frame'" class="player-novideo__hint">
            该视频编码（常见 HEVC）WebView
            解不出来，换线路或改用原生引擎通常可解。
          </p>
          <p v-else class="player-novideo__hint">
            已连续检测到黑帧，可换线路或改用原生引擎重试。
          </p>
          <div class="player-novideo__actions">
            <button
              class="btn btn--primary btn--sm"
              type="button"
              @click="retryWithNativeEngine"
            >
              用原生引擎重试
            </button>
            <button
              v-if="lines.length > 1"
              class="btn btn--secondary btn--sm"
              type="button"
              @click="onSwitchLine"
            >
              换线路
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              @click="dismissNoVideo"
            >
              继续听声音
            </button>
          </div>
        </div>

        <p
          v-if="offlineEpisodeNumber !== null"
          class="pl-fold__offline"
          role="status"
          data-test="episode-offline"
        >
          {{ offlineEpisodeMessage(offlineEpisodeNumber) }}
        </p>

        <!-- 本地文件不可用（AC-78）：常驻提示条 + 「重新下载」入口 -->
        <div
          v-if="localMissingTaskId"
          class="player-local-missing"
          role="status"
          data-test="local-missing"
        >
          <span class="player-local-missing__text"
            >本地文件不可用，已切换网络源</span
          >
          <button
            class="btn btn--secondary btn--sm player-local-missing__btn"
            type="button"
            data-test="redownload"
            :disabled="redownloading"
            @click="onRedownload"
          >
            {{ redownloading ? "重新下载中…" : "重新下载" }}
          </button>
        </div>

        <!-- P0-2：离线文件时间轴异常（能打开但永不推进）：只给「重新下载」出口 -->
        <div
          v-if="localStallTaskId && !localMissingTaskId"
          class="player-local-missing"
          role="status"
          data-test="local-stall"
        >
          <span class="player-local-missing__text"
            >离线文件异常（时间轴停滞或解码损坏），本机播放器无法续读</span
          >
          <button
            class="btn btn--secondary btn--sm player-local-missing__btn"
            type="button"
            data-test="redownload"
            :disabled="redownloading"
            @click="onRedownload"
          >
            {{ redownloading ? "重新下载中…" : "重新下载" }}
          </button>
        </div>

        <p class="pl-fold__stat">
          <span>
            已观看 <b>{{ formatPlayerClock(player.currentTime) }}</b> /
            <span class="pl-num">{{ player.duration > 0 ? formatPlayerClock(player.duration) : "--:--" }}</span>
          </span>
          <span class="sep">·</span>
          <span
            >缓冲 <b>{{ foldBufferPercent }}%</b></span
          >
          <!-- PL-03 遗留：时长为 0 说明这条链路根本没起来（失败屏），此时没有任何进度可写，
               别把「每 5 秒自动保存」许诺给一条落不了盘的链 -->
          <template v-if="player.duration > 0">
            <span class="sep">·</span>
            <span>进度每 5 秒自动保存</span>
          </template>
        </p>

        <!-- P-C｜下带参数带（设计稿 note 04）：竖屏不掀控制条也能读到当前生效值并就地改。
             四枚 pill 只读各参数现有的主人、动作也与顶栏 chip 逐字同源（倍速→播放速度面板、
             字幕→字幕入口的引擎分流、弹幕→只切开关、音轨→内嵌音轨菜单），本带不另存状态。
             随 `pl-fold` 一起受 `!immersive` 与锁屏 `inert` 约束；排在 `pl-fold__offline`
             下方，不会遮断那条 `role="status"`。缓冲不在此列——上面的统计行已经写了「缓冲 N%」。 -->
        <div class="pl-fold__pills" data-test="fold-param-band">
          <button
            class="pl-fold__pill"
            type="button"
            aria-haspopup="dialog"
            :aria-label="`倍速 ${foldRateText}，调整播放速度`"
            data-test="fold-pill-rate"
            @click="speedOpen = true"
          >
            <span class="pl-chip__k">倍速</span
            ><span class="pl-chip__v">{{ foldRateText }}</span>
          </button>
          <button
            class="pl-fold__pill"
            type="button"
            aria-haspopup="dialog"
            :aria-pressed="subtitleOn"
            :aria-label="`字幕 ${subtitleTrackText}，选择字幕`"
            data-test="fold-pill-subtitle"
            @click="openSubtitlePanel()"
          >
            <span class="pl-chip__k">字幕</span
            ><span class="pl-chip__v">{{ subtitleTrackText }}</span>
          </button>
          <button
            class="pl-fold__pill"
            type="button"
            :aria-pressed="danmakuSettings.enabled"
            :aria-label="`弹幕 ${foldDanmakuText}，开关弹幕`"
            data-test="fold-pill-danmaku"
            @click="toggleDanmaku()"
          >
            <span class="pl-chip__k">弹幕</span
            ><span class="pl-chip__v">{{ foldDanmakuText }}</span>
          </button>
          <!-- 无内嵌音轨 = 不放这颗 pill（红线 10：无数据就没有入口） -->
          <button
            v-if="foldAudioEntry"
            class="pl-fold__pill"
            type="button"
            aria-haspopup="dialog"
            :aria-label="`音轨 ${audioTrackText}，切换音轨`"
            data-test="fold-pill-audio"
            @click="openEmbeddedAudioMenu()"
          >
            <span class="pl-chip__k">音轨</span
            ><span class="pl-chip__v">{{ audioTrackText }}</span>
          </button>
        </div>

        <!-- 常驻滑杆：手势之外的可见入口（画面上左半屏亮度 / 右半屏音量依旧可拖） -->
        <div class="pl-fold__sliders">
          <div class="pl-slider-cell">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4Z" />
              <path d="M15.4 9a4.2 4.2 0 0 1 0 6" />
            </svg>
            <UiSlider
              class="pl-rng"
              tone="player"
              :max="100"
              :model-value="player.volume"
              label="音量"
              @update:model-value="onFoldVolume($event as number)"
            />
            <span class="pl-num">{{ Math.round(player.volume) }}</span>
          </div>
          <div class="pl-slider-cell">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="3.6" />
              <path
                d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.5 1.5M16.9 16.9l1.5 1.5M18.4 5.6l-1.5 1.5M7.1 16.9l-1.5 1.5"
              />
            </svg>
            <UiSlider
              class="pl-rng"
              tone="player"
              :max="100"
              :model-value="player.brightness"
              label="屏幕亮度"
              @update:model-value="onFoldBrightness($event as number)"
            />
            <span class="pl-num">{{ Math.round(player.brightness) }}</span>
          </div>
        </div>

        <div class="pl-fold__acts">
          <button
            class="pl-act"
            type="button"
            :disabled="episodes.length < 2"
            @click="openDrawer('ep')"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M4 7h11M4 12h11M4 17h7" />
              <path d="M18.5 9.5 21 12l-2.5 2.5" />
            </svg>
            选集
            <span v-if="epTotal > 1" class="pl-num"
              >{{ epIndex }}/{{ epTotal }}</span
            >
          </button>
          <button
            class="pl-act"
            type="button"
            :disabled="lines.length < 2"
            @click="openDrawer('line')"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M12 20v-8" />
              <path d="M7.8 8.2a6 6 0 1 1 8.4 0" />
              <path d="M9.6 11.6a3.4 3.4 0 1 1 4.8 0" />
            </svg>
            线路
          </button>
          <button class="pl-act" type="button" @click="openDrawer('av')">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M4 17V7M10 17v-6M16 17v-9M22 17v-4" />
            </svg>
            音画
          </button>
          <button
            class="pl-act"
            type="button"
            :aria-pressed="isFavorite"
            :disabled="favoritePending"
            @click="onToggleFavorite"
          >
            <svg
              viewBox="0 0 24 24"
              :fill="isFavorite ? 'currentColor' : 'none'"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path
                d="M12 4.6 14.1 9l4.9.7-3.6 3.4.9 4.8-4.3-2.3-4.3 2.3.9-4.8L5 9.7 9.9 9Z"
              />
            </svg>
            {{ isFavorite ? "已收藏" : "收藏" }}
          </button>
          <button
            class="pl-act"
            type="button"
            :disabled="downloading || !currentEpisode"
            @click="pickerOpen = true"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M12 4v10M8 11l4 4 4-4M5 19h14" />
            </svg>
            {{ downloading ? "加入中…" : "下载本集" }}
          </button>
          <button
            class="pl-act"
            type="button"
            data-test="open-more-sheet"
            @click="openDrawer('more')"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
            更多
          </button>
        </div>
      </section>
      <!-- ⑤' 播放面板抽屉：选集/线路/音画/更多四页签共用一个容器，
         横屏＝画面让位的右侧栏，竖屏＝底部弹层（形态由容器查询选）。
         内容仍是原来的面板组件与行项，只是关闭路径与遮罩只剩一份。 -->
      <PlayerDrawer v-model:open="drawerOpen" v-model:tab="drawerTab">
        <template #ep>
          <p v-if="epTotal > 1" class="pl-pane__note">
            全 {{ epTotal }} 集 · 当前第 {{ epIndex }} 集 · 绿点＝已下载
          </p>
          <EpisodeList
            :episodes="navigationEpisodes"
            :current-id="playingIdentity?.episodeId ?? null"
            :downloaded-ids="downloadedIds"
            @select="chooseEpisode"
          />
        </template>

        <template #line>
          <p v-if="lines.length > 1" class="pl-pane__note">
            换线路只在这一页签，清晰度面板里没有这个入口；状态点是线路健康探测的结论，
            不代表源站整体可用性。
          </p>
          <LineSelector
            :lines="lines"
            :model-value="currentLineId"
            :line-statuses="lineStatuses"
            :line-latencies="lineLatencies"
            :recommended-line-id="recommendedLineId"
            @update:model-value="onSwitchLineById"
          />
        </template>

        <template #more>
          <div class="sheet-group">
            <h3 class="sheet-group__title">播放</h3>
            <ul class="sheet-list">
              <li class="sheet-list__row">
                <span class="sheet-list__label">
                  后台播放
                  <small class="sheet-list__note">
                    锁屏或切到后台后继续播放
                  </small>
                </span>
                <span class="sheet-list__reason">{{
                  engineIsNative ? "" : "需原生引擎"
                }}</span>
                <ToggleSwitch
                  :model-value="backgroundPlayback"
                  :disabled="!engineIsNative"
                  label="后台播放"
                  @change="toggleBackgroundPlayback"
                />
              </li>
              <li class="sheet-list__row">
                <span class="sheet-list__label">
                  纯音频
                  <small class="sheet-list__note">
                    只听声音，省电省流量
                  </small>
                </span>
                <span class="sheet-list__reason">{{
                  engineIsNative ? "" : "需原生引擎"
                }}</span>
                <ToggleSwitch
                  :model-value="audioOnly"
                  :disabled="!engineIsNative"
                  label="纯音频模式"
                  @change="setAudioOnly"
                />
              </li>
              <li v-if="pipSupported">
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    togglePip();
                  "
                >
                  <span class="sheet-list__label">
                    {{ pipActive ? "退出画中画" : "画中画" }}
                  </span>
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  :disabled="castSupported === false"
                  @click="
                    drawerOpen = false;
                    onCast();
                  "
                >
                  <span class="sheet-list__label">投屏</span>
                  <!-- 探测中（null）不给原因：还不知道结论就不许冒充知道（红线 10） -->
                  <span
                    v-if="castSupported === false"
                    class="sheet-list__reason"
                  >
                    当前平台不支持
                  </span>
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    sleepOpen = true;
                  "
                >
                  <span class="sheet-list__label">睡眠定时</span>
                  <span
                    class="sheet-list__value"
                    :class="{ 'sheet-list__value--on': sleepActive }"
                  >
                    {{ sleepLabel }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
            </ul>
          </div>

          <div class="sheet-group">
            <h3 class="sheet-group__title">内容</h3>
            <ul class="sheet-list">
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  :aria-pressed="isFavorite"
                  :disabled="favoritePending"
                  @click="onToggleFavorite"
                >
                  <span class="sheet-list__label">收藏</span>
                  <span
                    class="sheet-list__value"
                    :class="{ 'sheet-list__value--on': isFavorite }"
                  >
                    {{ isFavorite ? "已收藏" : "未收藏" }}
                  </span>
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="pickerOpen = true"
                >
                  <span class="sheet-list__label">下载本集</span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="openDetail"
                >
                  <span class="sheet-list__label">查看详情</span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="openShareCode"
                >
                  <span class="sheet-list__label">
                    生成观影口令
                    <small class="sheet-list__note">
                      复制或分享给好友续播
                    </small>
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    postcardOpen = true;
                  "
                >
                  <span class="sheet-list__label">
                    一帧明信片
                    <small class="sheet-list__note">
                      海报或本机画面 + 台词
                    </small>
                  </span>
                  <span class="sheet-list__value">
                    {{ postcardLocalPath ? "本机画面可用" : "只有海报可用" }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
            </ul>
          </div>

          <div class="sheet-group">
            <h3 class="sheet-group__title">工具</h3>
            <ul class="sheet-list">
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="skipMarkOpen = true"
                >
                  <span class="sheet-list__label">片头 / 片尾标记</span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <!-- X9：复读是无限次 seek，完播线那道闸门在 abLoop 里判，行上只念当前区间 -->
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="abLoopOpen = true"
                >
                  <span class="sheet-list__label">
                    A-B 复读
                    <small class="sheet-list__note">
                      {{ abActive ? "正在循环这一段" : "定两点，中间这段反复播" }}
                    </small>
                  </span>
                  <span v-if="abRange" class="sheet-list__value">
                    {{ formatPlayerClock(abRange.startSec) }} –
                    {{ formatPlayerClock(abRange.endSec) }}
                  </span>
                </button>
              </li>
              <!-- X6：只有文本到得了页面这边的字幕轨才搜得到（原生内嵌轨没有 cue），
                   搜不到就别给入口——禁用态只会让人以为是 bug -->
              <li v-if="canSearchLines">
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="lineSearchOpen = true"
                >
                  <span class="sheet-list__label">
                    台词搜索
                    <small class="sheet-list__note">
                      按字幕原文找那一秒
                    </small>
                  </span>
                </button>
              </li>
              <!-- FIX-PLAY-C3 / P2-2：自检只对本机文件产物有意义（blob 兜底没有文件可扫）；工具按容器分：TS 查包对齐，MP4 查轨道/时长/定位 -->
              <li v-if="canScanLocalFile">
                <button
                  class="sheet-list__item"
                  type="button"
                  :disabled="localScan?.running"
                  @click="runLocalFileScan"
                >
                  <span class="sheet-list__label">
                    {{ localScan?.running ? "正在自检文件…" : "文件自检" }}
                  </span>
                  <span class="sheet-list__value">{{
                    localScanIsTs ? "TS 分片对齐" : "MP4 轨道/时长"
                  }}</span>
                </button>
                <p
                  v-if="localScan && !localScan.running"
                  class="sheet-list__note local-scan__result"
                >
                  {{ localScan.text }}
                </p>
              </li>
              <!-- OPT-26（P2-⑬）：决策链诊断包——排查"这一集为什么播不了"时不必连电脑捞日志 -->
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  :disabled="playTraceExporting"
                  @click="exportPlayTrace"
                >
                  <span class="sheet-list__label">
                    {{
                      playTraceExporting ? "正在整理决策链…" : "播放诊断包"
                    }}
                    <small class="sheet-list__note">
                      导出本轮起播链路与日志
                    </small>
                  </span>
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    showGestureHelp();
                  "
                >
                  <span class="sheet-list__label">
                    手势说明
                    <small class="sheet-list__note">
                      手势与键盘快捷键
                    </small>
                  </span>
                </button>
              </li>
            </ul>
          </div>
        </template>

        <!-- ⑥「音画」页签：画质/画面比例/字幕/音轨/弹幕设置/弹幕样式收在一处。
             倍速不在这一页——它在底栏与竖屏参数带就地弹层（P-C 已恢复入口）。 -->
        <template #av>
          <div class="sheet-group">
            <h3 class="sheet-group__title">画面</h3>
            <ul class="sheet-list">
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    qualityOpen = true;
                  "
                >
                  <span class="sheet-list__label">画质</span>
                  <span class="sheet-list__value">{{ qualityLabel }}</span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    displayModeOpen = true;
                  "
                >
                  <span class="sheet-list__label">画面比例</span>
                  <span class="sheet-list__value">
                    {{ displayModeLabel(currentResizeMode) }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
            </ul>
          </div>

          <div class="sheet-group">
            <h3 class="sheet-group__title">字幕与音轨</h3>
            <ul class="sheet-list">
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  :data-test="engineIsNative ? 'open-subtitle-tracks' : undefined"
                  @click="
                    drawerOpen = false;
                    openSubtitlePanel();
                  "
                >
                  <span class="sheet-list__label">字幕</span>
                  <span
                    class="sheet-list__value"
                    :class="{ 'sheet-list__value--on': subtitleOn }"
                  >
                    {{ subtitleOn ? "已开启" : "未开启" }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <!-- EXT-07：内嵌音轨仅原生引擎可切，WebView 引擎没有内嵌轨 -->
              <li v-if="engineIsNative">
                <button
                  class="sheet-list__item"
                  type="button"
                  data-test="open-audio-tracks"
                  @click="
                    drawerOpen = false;
                    openEmbeddedAudioMenu();
                  "
                >
                  <span class="sheet-list__label">音轨</span>
                  <span class="sheet-list__value">
                    {{
                      embeddedTracks.audio.length > 1
                        ? `${audioTrackText} · ${embeddedTracks.audio.length} 条`
                        : audioTrackText
                    }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
            </ul>
          </div>

          <div class="sheet-group">
            <h3 class="sheet-group__title">弹幕</h3>
            <ul class="sheet-list">
              <li>
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    danmakuOpen = true;
                  "
                >
                  <span class="sheet-list__label">弹幕设置</span>
                  <span
                    class="sheet-list__value"
                    :class="{ 'sheet-list__value--on': danmakuSettings.enabled }"
                  >
                    {{ danmakuSettings.enabled ? "已开启" : "已关闭" }}
                  </span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
              <li v-if="danmakuSettings.enabled">
                <button
                  class="sheet-list__item"
                  type="button"
                  @click="
                    drawerOpen = false;
                    danmakuStylePanelOpen = true;
                  "
                >
                  <span class="sheet-list__label">弹幕样式</span>
                  <IconChevron :size="16" class="sheet-list__chev" />
                </button>
              </li>
            </ul>
          </div>
        </template>
      </PlayerDrawer>

      <!-- ⑤″ P-F 弹幕旁听席：横屏下把整批弹幕搬到右列，画面随之让位。
           数据直接吃渲染层那一份 `danmakuComments`，与画面里飘的严格同源；
           列本身只在有内容时挂载（无数据＝无入口，也不留一列空白）。 -->
      <DanmakuSidecar
        v-if="danmakuComments.length > 0"
        :comments="danmakuComments"
        :current-sec="player.currentTime"
        :likes="danmakuLikes"
        :inert="screenLocked || undefined"
        @seek="(sec) => void seek(sec)"
        @copy="(text) => void copyDanmakuText(text)"
        @like="(comment) => void likeDanmakuComment(comment)"
        @back="toggleDanmakuSidecar"
        @open-style="danmakuStylePanelOpen = true"
        @open-settings="danmakuOpen = true"
      />

      <!-- OPT-10：手势帮助浮层（暂停态长按帮助阈值 / 「更多 → 手势说明」）
           挂在壳层而不是画面矩形内（稿里 help 在 picture 下）：稿的竖屏没有信息区，
           picture 就是整屏；真实页 390 宽的 16:9 画面带只有 ~219px，21 行快捷键
           被压成 187px 的滚动卡。这里跟抽屉一样是「要给足高度的面板」，
           横屏/全屏时 picture 与壳等尺寸，位置变化不影响观感。 -->
      <GestureHelpOverlay
        :visible="gestureHelpVisible"
        :long-press-rate="longPressRate"
        :seek-max-sec="gestureSettings.seekMaxSec"
        :pinch-enabled="pinchResizeEnabled"
        :shortcuts="playerSettings.shortcuts"
        @close="closeGestureHelp"
      />
      <!-- ⑦ 错误层（播放错误 + 页面级错误）：挂在壳层而不是画面矩形内，同帮助浮层的理由——
           稿的竖屏没有信息区，picture 就是整屏；真实页 390 宽的 16:9 画面带只有 ~219px，
           而卡片含标题/原因/失败步骤/三出口约 257px，留在岛内会被 .pl-picture 的
           overflow:hidden 上下各裁掉 19px（圆角丢失、标题贴上沿）。横屏/全屏/PiP 下
           picture 与壳等尺寸，观感不变。 -->
      <!-- 错误面板 -->
      <PlayerErrorPanel
        v-if="player.error && !pageLoading"
        :error="player.error"
        :can-switch-line="lines.length > 1 && currentPlayback?.isLocal !== true"
        :can-switch-source="canSwitchSourceManual"
        :can-health-check="canHealthCheck"
        :can-redownload="localStallTaskId !== null"
        :can-retry-native="canRetryNative"
        :local="currentPlayback?.isLocal === true"
        :started="playbackStarted"
        @retry="retryPanel"
        @retry-native="retryWithNativeEngine"
        @switch-line="onSwitchLine"
        @switch-source="onSwitchSource"
        @health-check="goHealthCheck"
        @redownload="onRedownload"
        @back="openDetail"
        @copy="copyError"
        @open-external="openExternalUrl"
      />

      <!-- ⑦ 页面级错误（详情/解析失败）：与 PlayerErrorPanel 同一个 pl-err 壳，只换内容 -->
      <div v-if="loadError && !player.error" class="pl-err" role="alert">
        <div class="pl-err__card">
          <!-- P-E（稿 err__k）｜与播放错误卡同一套版式，只换文案：这一块答的是「还没开始就断了」 -->
          <p class="pl-err__k" data-test="err-kicker">
            <i aria-hidden="true" />未能开始播放
          </p>
          <!-- REV-24：详情失败时用上下文文案，否则用原始 loadError -->
          <h2 class="pl-err__title">
            {{ detailErrorMessage ?? loadError }}
          </h2>
          <!-- P0-1：给出可行动原因（源站死 / 超时 / 磁力 / 规则脚本异常） -->
          <p v-if="loadErrorGuidance" class="pl-err__desc">
            {{ loadErrorGuidance.hint }}
          </p>
          <!-- P1-1：目标集定位失败时说明原因，不假装"重试"能解决 -->
          <p
            v-if="targetEpisodeMissing"
            class="pl-err__desc"
            data-test="episode-missing-hint"
          >
            源可能更新过选集，这一集已经不在当前线路里了；可在下方选集或换线路
          </p>
          <!-- P-E（稿 err__code）｜技术码一行：拼法与播放错误卡共用 `technicalLineOf` -->
          <p v-if="loadErrorTechLine" class="pl-err__code" data-test="err-code">
            {{ loadErrorTechLine }}
          </p>
          <div class="pl-err__acts">
            <!-- REV-24：源已移除时提供删除记录入口 -->
            <button
              v-if="detailErrorKind === 'source-removed'"
              class="pl-cta"
              type="button"
              @click="removeHistoryAndGoBack"
            >
              删除记录并返回
            </button>
            <!-- P1-4：磁力链接只能外部打开，重试无意义 -->
            <button
              v-else-if="loadErrorMagnet"
              class="pl-cta"
              type="button"
              @click="openExternalUrl(loadErrorMagnet)"
            >
              用外部应用打开
            </button>
            <!-- P1-1：定位不到目标集时，"从头开始"必须是用户明确选的，不是静默兜底 -->
            <button
              v-else-if="targetEpisodeMissing"
              class="pl-cta"
              type="button"
              data-test="play-first-episode"
              @click="playFromFirstEpisode"
            >
              从第 1 集播放
            </button>
            <button
              v-else-if="!loadErrorMagnet"
              class="pl-cta"
              type="button"
              :disabled="loadErrorGateMs > 0"
              data-test="page-retry"
              @click="resolveAndLoad"
            >
              {{ loadErrorRetryLabel }}
            </button>
            <!-- v1.8/CHG-26：解析失败常是源坏了，直接给换源路径。措辞与错误面板同一档（P-E）：
                 这一颗换的是站点来源，不是同一源里的另一条线路。 -->
            <button
              v-if="canSwitchSourceManual"
              class="pl-cta pl-cta--ghost"
              type="button"
              data-test="switch-source-cta"
              @click="onSwitchSource"
            >
              换一个源
            </button>
            <button
              class="pl-cta pl-cta--ghost"
              type="button"
              @click="openDetail"
            >
              返回详情
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 面板 -->
    <SpeedSheet v-model="speedOpen" :rate="player.rate" @select="setRate" />
    <DanmakuSettingsSheet
      v-model:open="danmakuOpen"
      :import-xml="importLocalDanmaku"
      :rematch="rematchDanmaku"
      :rematch-ignore-year="canIgnoreDanmakuYear ? rematchDanmakuIgnoringYear : null"
      :candidate-years="danmakuCandidateYears"
      :rematch-with-year="rematchDanmakuWithYear"
      appearance-read-only
      @open-style="
        danmakuOpen = false;
        danmakuStylePanelOpen = true;
      "
    />
    <SkipMarkSheet
      v-model="skipMarkOpen"
      :marks="skipMarks"
      :current-time="player.currentTime"
      :duration="player.duration"
      :auto-skip="skipAuto"
      @mark="onSkipMark"
      @clear="onSkipClear"
      @nudge="onSkipNudge"
      @apply-season="onSkipApplySeason"
      @lock="onSkipLock"
      @update:auto-skip="onAutoSkipChange"
    />
    <AbLoopSheet
      v-model="abLoopOpen"
      :a="abA"
      :b="abB"
      :active="abActive"
      :ready="abReady"
      :hint="abHint"
      :span-text="abSpan"
      :current-time="player.currentTime"
      :duration="player.duration"
      @mark-a="abLoop.markA()"
      @mark-b="abLoop.markB()"
      @clear="abLoop.clear()"
      @toggle="abLoop.toggle()"
      @jump="onLineJump"
    />
    <LineSearchSheet
      v-model="lineSearchOpen"
      :cues="subtitleCues"
      :track-label="activeSubtitleLabel"
      :title="titleText"
      :meta="postcardMeta"
      :episode-label="postcardEpisodeLabel"
      :duration="player.duration"
      :current-time="player.currentTime"
      @jump="onLineJump"
      @set-point="onLineSetPoint"
      @export="onLineExport"
    />
    <PostcardSheet
      v-model="postcardOpen"
      :title="titleText"
      :meta="postcardMeta"
      :episode-label="postcardEpisodeLabel"
      :poster-url="item?.posterUrl ?? null"
      :position-sec="player.currentTime"
      :duration-sec="player.duration"
      :line="player.subtitleText"
      :local-path="postcardLocalPath"
    />
    <ShareCodeSheet
      v-model="shareCodeOpen"
      :payload="shareCodePayload"
      :meta="postcardMeta"
      :episode-label="postcardEpisodeLabel"
      :poster-url="item?.posterUrl ?? null"
      :duration-sec="player.duration"
      @copy="copyShareCode"
    />
    <SubtitleSheet
      v-model="subtitleOpen"
      :tracks="player.subtitles"
      :active-id="player.activeSubtitleId"
      :secondary-id="player.activeSubtitleSecondaryId"
      :failed-ids="player.failedSubtitleIds"
      :ass-doc="player.subtitleAss"
      :settings="localSubtitles"
      @select="selectSubtitle"
      @select-secondary="selectSecondarySubtitle"
      @retry="retrySubtitle"
      @local-file="addLocalSubtitle"
      @charset="setSubtitleCharset"
      @charset-others="applySubtitleCharsetToOthers"
      @track-offset="setTrackSubtitleOffset"
      @update-settings="onSubtitleSettings"
    />
    <QualitySheet
      v-model="qualityOpen"
      :quality="resolvedQuality"
      :levels="player.qualities"
      @select="switchQuality"
    />
    <DisplayModeSheet
      v-model="displayModeOpen"
      :mode="currentResizeMode"
      :ambilight="playerSettings.ambilight !== false"
      :ambilight-intensity="ambilightIntensity"
      @select="onDisplayModeSelect"
      @set-ambilight="setAmbilight"
      @set-ambilight-intensity="setAmbilightIntensity"
    />

    <SleepTimerSheet
      v-model="sleepOpen"
      :choice="sleepChoice"
      :remaining-sec="sleepRemainingSec"
      @minutes="armSleepMinutes"
      @finish-episode="armSleepEpisode"
      @cancel="cancelSleep"
    />

    <BottomSheet v-model="pickerOpen" :title="`下载 · ${titleText}`">
      <p class="picker-desc">将当前集加入下载队列。</p>
      <template #footer>
        <button
          class="btn btn--primary btn--md picker-btn"
          type="button"
          :disabled="downloading"
          @click="onDownloadCurrent"
        >
          {{ downloading ? "加入中…" : "开始下载" }}
        </button>
      </template>
    </BottomSheet>

    <!-- EXT-07：码流内嵌字幕轨 / 音轨（与外挂字幕面板相互独立） -->
    <SubtitleTrackMenu
      v-model="subtitleTrackOpen"
      :tracks="embeddedTracks.text"
      :active-id="embeddedTracks.activeTextId"
      :loading="tracksLoading"
      :error="tracksError"
      @select="onSelectEmbeddedSubtitle"
      @retry="refreshEmbeddedTracks"
      @open-external="openExternalSubtitleSheet"
    />
    <AudioTrackMenu
      v-model="audioTrackOpen"
      :tracks="embeddedTracks.audio"
      :active-id="embeddedTracks.activeAudioId"
      :loading="tracksLoading"
      :error="tracksError"
      @select="onSelectAudioTrack"
      @retry="refreshEmbeddedTracks"
    />

    <!-- F2：连看里程碑爆米花桶仪式（暂停 / 片尾触发，不干扰播放） -->
    <BingeCelebration
      :show="bingeShow"
      :title="item ? item.title : null"
      @dismiss="dismissBinge"
    />
  </main>
</template>

<style scoped>
/* 骨架（frame/shell/stage/picture）的尺寸与背景由 player-chrome.css 的容器分档决定，
   这里不再重复声明：scoped 选择器特异性更高，重复写会压掉横屏档。 */

/*
 * A-03 拖动预览帧：铺在视频容器的位置上，用同样的 contain 留黑边，
 * 这样松手撤层时画面尺寸和位置都不变，只有一次内容替换。
 */
.seek-preview {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: #000;
  pointer-events: none;
}

.seek-preview img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

/* B2：纯音频舞台——海报虚化铺底 + 前景封面 + 声波，指针穿透交给手势层 */
.audio-stage {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background-color: var(--color-bg-base);
  pointer-events: none;
}

.audio-stage__blur {
  position: absolute;
  inset: -12%;
  width: 124%;
  height: 124%;
  object-fit: cover;
  filter: blur(28px) saturate(1.4);
  opacity: 0.5;
  transform: scale(1.05);
}

.audio-stage__scrim {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    115deg,
    color-mix(in srgb, var(--color-bg-base) 88%, transparent) 0%,
    color-mix(in srgb, var(--color-brand) 22%, transparent) 55%,
    color-mix(in srgb, var(--color-bg-base) 78%, transparent) 100%
  );
}

.audio-stage__body {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: 0 var(--space-5);
}

.audio-stage__cover {
  flex: 0 0 auto;
  height: 62%;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-card);
  overflow: hidden;
  box-shadow: var(--shadow-3);
}

.audio-stage__meta {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.audio-stage__badge {
  align-self: flex-start;
  padding: 2px var(--space-2);
  border-radius: var(--radius-full);
  background-color: color-mix(in srgb, var(--color-brand) 26%, transparent);
  color: var(--color-brand);
  font: var(--text-caption);
}

.audio-stage__title {
  overflow: hidden;
  color: var(--color-text-primary);
  font: var(--text-title-3);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.audio-stage__sub {
  color: var(--color-text-secondary);
  font: var(--text-label);
}

.audio-stage__bars {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 20px;
  margin-top: var(--space-2);
}

.audio-stage__bars i {
  width: 3px;
  height: 100%;
  border-radius: var(--radius-full);
  background-color: var(--color-brand);
  transform-origin: bottom;
  animation: audio-bar 900ms var(--ease-standard) infinite alternate;
}

.audio-stage__bars i:nth-child(2) {
  animation-duration: 620ms;
}
.audio-stage__bars i:nth-child(3) {
  animation-duration: 1080ms;
}
.audio-stage__bars i:nth-child(4) {
  animation-duration: 760ms;
}
.audio-stage__bars i:nth-child(5) {
  animation-duration: 940ms;
}

.audio-stage__bars--still i {
  animation-play-state: paused;
  transform: scaleY(0.22);
  opacity: 0.5;
}

@keyframes audio-bar {
  from {
    transform: scaleY(0.2);
  }
  to {
    transform: scaleY(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .audio-stage__bars i {
    animation: none;
    transform: scaleY(0.6);
  }

  .audio-stage__bars i:nth-child(2) {
    transform: scaleY(0.9);
  }
  .audio-stage__bars i:nth-child(4) {
    transform: scaleY(0.4);
  }
}

/* v1.8 修复：原生引擎 surface 在 WebView 之下，播放器背景需透明让视频透出。
   frame/shell/stage/picture 四层的透明由 player-chrome.css 统一声明，这里只补子组件。 */
.player-root--native :deep(.player-surface) {
  background-color: transparent;
}

/* EXT-07：原生 PiP 小窗只留画面——信息区收起、画面铺满、浮动入口隐藏 */
.player-root--pip .pl-stage {
  flex: 1 1 auto;
}

.player-root--pip .pl-picture {
  height: 100%;
  aspect-ratio: auto;
}

.player-root--pip .pl-fold {
  display: none;
}

.player-root--pip .player-audio-chip {
  display: none;
}

/* EXT-07：沉浸态音轨胶囊（右侧垂直居中，避开底部控制条与进度条） */
.player-audio-chip {
  position: absolute;
  top: 50%;
  right: var(--space-3);
  z-index: var(--z-content);
  max-width: 40vw;
  min-height: var(--touch-min);
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  border: 1px solid var(--color-border-glass);
  background-color: var(--color-bg-glass);
  backdrop-filter: var(--blur-player-hud);
  -webkit-backdrop-filter: var(--blur-player-hud);
  color: var(--color-text-primary);
  font: var(--text-button-sm);
  line-height: var(--touch-min);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transform: translateY(-50%);
  transition:
    opacity var(--duration-slow) var(--ease-standard),
    var(--transition-color);
}

.player-audio-chip:active {
  background-color: var(--color-bg-glass-strong);
}

/* 随控制栏同显同隐：隐藏态淡出并放行手势，避免右侧胶囊常显 */
.player-audio-chip--hidden {
  opacity: 0;
  pointer-events: none;
}

/* 沉浸态（全屏）画面铺满：竖屏下全屏也不留 16:9 黑带，特异性压过容器分档 */
.player-root--landscape .pl-stage {
  flex: 1 1 auto;
}

.player-root--landscape .pl-picture {
  height: 100%;
  aspect-ratio: auto;
}

/* 黑屏检测提示条：放在竖屏信息区顶部（不覆盖画面，排版不受画面尺寸影响） */
.player-novideo {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-elevated);
  border: 1px solid var(--color-warning);
  text-align: left;
}

.player-novideo__title {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  line-height: 1.5;
}

.player-novideo__hint {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.player-novideo__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

/* 本地文件不可用提示条（AC-78②） */
.player-local-missing {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  border: 1px solid rgba(255, 176, 32, 0.36);
}

.player-local-missing__text {
  font: var(--text-caption);
  color: var(--color-warning);
}

.player-local-missing__btn {
  flex: 0 0 auto;
}

.sheet-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sheet-group__title {
  margin: 0;
  padding: 0 var(--space-1);
  font: var(--text-caption);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--color-text-tertiary);
}

/* 组内行共享一张圆角卡片，细分隔线代替逐行独立灰块；底色与分隔只吃岛上的叠色档，
   浅色皮肤下也不会被洗成浅底深字。 */
.sheet-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  background: var(--player-ov-hair);
  overflow: hidden;
}

.sheet-list > li + li {
  border-top: 1px solid var(--player-ov-line);
}

.sheet-list__item,
.sheet-list__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 48px;
  padding: var(--space-2) var(--space-3);
  background: transparent;
  color: var(--color-text-primary);
  font: var(--text-label-strong);
  text-align: left;
  transition: background var(--duration-fast) var(--ease-standard);
}

.sheet-list__item:hover:not(:disabled) {
  background: var(--player-ov-line);
}

.sheet-list__item:disabled {
  color: var(--color-text-disabled);
}

.sheet-list__item:disabled .sheet-list__note {
  color: var(--color-text-disabled);
}

.sheet-list__label {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  color: inherit;
  font: inherit;
}

.sheet-list__note {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.35;
}

.sheet-list__value {
  flex: none;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sheet-list__value--on {
  color: var(--color-brand-text);
}

/* 能力闸门只说「为什么这行现在不能用」，可用时不占位；亮色只用于加强，判据仍在字里 */
.sheet-list__reason {
  flex: none;
  color: var(--player-warn);
  font: var(--text-caption);
  white-space: nowrap;
}

.sheet-list__reason:empty {
  display: none;
}

.sheet-list__chev {
  flex: none;
  color: var(--color-text-tertiary);
  opacity: 0.7;
}

/* FIX-PLAY-C3：自检结果跟在行下方，卡片内缩进与行内容对齐 */
.local-scan__result {
  display: block;
  padding: 0 var(--space-3) var(--space-2);
  line-height: 1.5;
  text-align: left;
}

.picker-desc {
  padding: var(--space-3) 0 var(--space-5);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.picker-btn {
  width: 100%;
}
</style>
