<script setup lang="ts">
/**
 * 设置（我的）页（页面蓝图 §10）
 *
 * 数据概览 → 内容入口 → 播放偏好 → 外观 → 数据 → 关于。
 * 所有改动立即写设置并持久化；失败回滚 UI + Toast。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import type { GestureSettings, PlayerSettings, PlaybackRate, ResizeMode, Sensitivity, SessionCacheCaps, ThemeMode } from '@/types';
import type { ShortcutMap } from '@/player/keyboardActions';
import { isWeb } from '@/shared/platform';
import {
  APP_VERSION,
  DEFAULT_GESTURE_SETTINGS,
  LIBRARY_AGGREGATE_BYTES_PRESETS,
  LIBRARY_AGGREGATE_KEYS_PRESETS,
  LIBRARY_CANDIDATE_ENTRIES_PRESETS,
  LIBRARY_RESOLVED_PLAY_ENTRIES_PRESETS,
  PLAYBACK_RATES,
  TIMEOUT_SEARCH_SITE_MS,
  TIMEOUT_SEARCH_SPIDER_MS,
} from '@/shared/constants';
import {
  SEARCH_BUDGET_DEFAULT,
  SEARCH_BUDGET_LABELS,
  SEARCH_BUDGET_PRESETS,
  resolveGlobalDeadlineMs,
  resolveSearchTimeoutMs,
} from '@/shared/searchBudget';
import type { SearchBudgetPreset } from '@/shared/searchBudget';

import AppHeader from '@/components/layout/AppHeader.vue';
import SafeArea from '@/components/layout/SafeArea.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import UiSlider from '@/components/ui/UiSlider.vue';
import DanmakuSettingsSheet from '@/components/player/DanmakuSettingsSheet.vue';
import SettingsGroup from '@/components/settings/SettingsGroup.vue';
import SettingsRow from '@/components/settings/SettingsRow.vue';
import SourceManageSection from '@/components/source/SourceManageSection.vue';
import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import ShortcutSheet from '@/components/settings/ShortcutSheet.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import { formatBytes } from '@/components/common/format';
import { useDownloadStore } from '@/stores/downloadStore';
import { useFavoriteStore } from '@/stores/favoriteStore';
import { useCollectionStore } from '@/stores/collectionStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useCacheStore } from '@/stores/cacheStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useTheme } from '@/composables/useTheme';
import { useToast } from '@/composables/useToast';
import { useUiStore } from '@/stores/uiStore';
import {
  peekStoragePersistence,
  readStoragePersistence,
  requestStoragePersistence,
  type PersistenceStatus,
} from '@/services/storagePersistence';
import { localRootService } from '@/services/localRootService';
import { sessionCacheStats } from '@/services/libraryService';
import { defaultSessionCacheCaps } from '@/services/settingsService';
import { toErrorShape } from '@/shared/errors';
import { logApi, type DebugLogStatus } from '@/native/logs';
import { Share } from '@capacitor/share';

const router = useRouter();
const route = useRoute();
const settings = useSettingsStore();
const sources = useSourceStore();
const favorites = useFavoriteStore();
const collections = useCollectionStore();
const history = useHistoryStore();
const downloads = useDownloadStore();
const cache = useCacheStore();
const toast = useToast();
const ui = useUiStore();
const theme = useTheme();

const speedOpen = ref(false);
const themeOpen = ref(false);
const sensitivityOpen = ref(false);
const displayModeOpen = ref(false);
const seekStepOpen = ref(false);
const seekDetentOpen = ref(false);
const longPressRateOpen = ref(false);
/** X4：快捷键编辑面板的开关（入口本身按平台收起，见 `showShortcutRow`） */
const shortcutOpen = ref(false);
const clearDataOpen = ref(false);
/** IM-01：本地目录授权管理面板（首页就绪卡用的是同一个面板组件） */
const localRootsOpen = ref(false);
/**
 * 行内摘要只念缓存里的事实：核验由 `initLocalRoots`（冷启动 + 回前台）和面板自己触发，
 * 这里不额外打探针——设置页每次进入都拉一轮 ContentResolver 查询不值得。
 * 一条都没添加时写「未添加」而不是「0 个可访问」，别让数量看起来像核验过。
 */
const localRootsLabel = computed(() => {
  const list = localRootService.roots.value;
  if (list.length === 0) return '未添加';
  const pending = list.filter((r) => r.state === 'checking').length;
  if (pending > 0) return `${list.length} 个 · 核验中`;
  const bad = list.filter((r) => r.state !== 'granted').length;
  return bad === 0 ? `${list.length} 个可访问` : `${list.length} 个 · ${bad} 个需处理`;
});
const keepDemo = ref(true);
const clearing = ref(false);
const cacheCleared = ref(false);
/** B2①：存储持久化状态（进页面只读实况，点行才真正发申请） */
const persistence = ref<PersistenceStatus | null>(peekStoragePersistence());
const sourceSectionOpen = ref(false);

// EXT-04：下载设置
const speedLimitOpen = ref(false);
const attachSubtitlesOpen = ref(false);
const hlsQualityOpen = ref(false);
const maxQueueOpen = ref(false);
const concurrencyOpen = ref(false);
const segmentConcurrencyOpen = ref(false);
// B6：看完自动清理的天数档位
const autoCleanupOpen = ref(false);

// v1.8: 调试日志管理
const debugLogEnabled = ref(false);
const debugLogStatus = ref<DebugLogStatus>({
  enabled: false,
  fileCount: 0,
  totalBytes: 0,
  retentionDays: 3,
});
const cleanLogsLoading = ref(false);
const exportLogsLoading = ref(false);

const loading = computed(() => !settings.ready && settings.settings === null);
const loadError = ref<string | null>(null);

/**
 * 真实 `settingsStore` 的 `player` / `gesture` getter 在设置未就绪时为 null
 * （mock 返回默认值）。契约不变，调用方加本地兜底，避免读属性抛错。
 */
const PLAYER_FALLBACK: PlayerSettings = {
  defaultRate: 1,
  autoPlayNext: true,
  seekStepSec: 10,
  longPressRate: 2,
  subtitle: {
    size: 'medium',
    color: 'white',
    background: 'black',
    offsetSec: 0,
    preferredLang: null,
  },
  lastVolume: 100,
  resizeMode: 'contain',
  autoSkipIntro: true,
};
const GESTURE_FALLBACK: GestureSettings = { ...DEFAULT_GESTURE_SETTINGS };

const playerSettings = computed<PlayerSettings>(() => settings.player ?? PLAYER_FALLBACK);
const gestureSettings = computed<GestureSettings>(() => settings.gesture ?? GESTURE_FALLBACK);

const themeLabel = computed(() => {
  switch (settings.settings?.theme ?? 'system') {
    case 'light':
      return '浅色';
    case 'dark':
      return '深色';
    default:
      return '跟随系统';
  }
});

const sensitivityLabel = computed(() => {
  switch (settings.settings?.gesture.sensitivity ?? 'medium') {
    case 'low':
      return '低';
    case 'high':
      return '高';
    default:
      return '中';
  }
});

const rateLabel = computed(() => `${(settings.settings?.player.defaultRate ?? 1).toFixed(2).replace(/0$/, '')}x`);
const autoPlayNext = computed(() => settings.settings?.player.autoPlayNext ?? true);
const backgroundPlayback = computed(() => playerSettings.value.backgroundPlayback === true);
const autoSkipIntro = computed(() => playerSettings.value.autoSkipIntro);
/** G-A03：进度条磁吸强度 0~100（0 = 关闭，拖动行为与该功能上线前一致） */
const seekDetent = computed(() => playerSettings.value.seekDetent ?? 60);
const seekDetentLabel = computed(() =>
  seekDetent.value === 0 ? '关闭' : `${seekDetent.value}%`,
);
/* 拖动只动本地草稿，松手 commit 才写库——与迁移前 @change 的写次口径一致 */
const seekDetentDraft = ref(seekDetent.value);
const seekDetentDraftLabel = computed(() =>
  seekDetentDraft.value === 0 ? '关闭' : `${seekDetentDraft.value}%`,
);
watch(seekDetent, (v) => {
  seekDetentDraft.value = v;
});
/** G-A09：双指捏合切画幅开关（默认开） */
const pinchResizeEnabled = computed(() => playerSettings.value.pinchResizeEnabled !== false);
/**
 * X4：快捷键入口只给 Web/桌面。手机与平板没有物理键盘，摆一行进去等于给一扇按了没用的门；
 * 判定与播放页同源（`shared/platform`），不在本页另立一套 UA 嗅探。
 */
const showShortcutRow = computed(() => isWeb());
/** 稀疏表里只有「改过的格子」，条数即自定义项数，比逐格对照出厂值便宜 */
const shortcutLabel = computed(() => {
  const count = Object.keys(playerSettings.value.shortcuts ?? {}).length;
  return count === 0 ? '出厂键位' : `已自定义 ${count} 项`;
});
const displayModeLabel = computed(() => {
  const mode = settings.settings?.player.resizeMode ?? 'contain';
  switch (mode) {
    case 'cover':
      return '铺满';
    case 'fill':
      return '拉伸';
    case 'contain':
    default:
      return '适应';
  }
});

const seekStepSecLabel = computed(() => String(settings.settings?.player.seekStepSec ?? 10));
const longPressRateLabel = computed(() => String(settings.settings?.player.longPressRate ?? 2));
const hapticEnabled = computed(() => settings.settings?.hapticEnabled ?? true);
const easterEggsEnabled = computed(() => settings.settings?.easterEggsEnabled ?? true);
const pipAutoEnter = computed(() => settings.settings?.pipAutoEnter ?? false);

// EXT-04：下载设置标签
const speedLimitLabel = computed(() => {
  const limit = settings.settings?.download.speedLimit ?? 'unlimited';
  switch (limit) {
    case 'low':
      return '慢速（512 KB/s）';
    case 'medium':
      return '中速（2 MB/s）';
    case 'high':
      return '快速（5 MB/s）';
    default:
      return '不限速';
  }
});

const attachSubtitlesLabel = computed(() => {
  const policy = settings.settings?.download.attachSubtitles ?? 'preferred';
  switch (policy) {
    case 'all':
      return '全部字幕';
    case 'none':
      return '不下载';
    default:
      return '仅首选语言';
  }
});

const hlsQualityLabel = computed(() => {
  const quality = settings.settings?.download.hlsQuality ?? 'max';
  switch (quality) {
    case '1080p':
      return '1080p';
    case '720p':
      return '720p';
    default:
      return '最高可用';
  }
});

const autoCleanupLabel = computed(() => {
  const days = settings.settings?.download.autoCleanupAfterDays ?? 0;
  return days === 0 ? '关闭' : `${days} 天后`;
});

onMounted(async () => {
  try {
    await Promise.all([settings.load(), sources.load(), favorites.load(), collections.load(), history.load(), downloads.load()]);
    if (settings.error) loadError.value = settings.error.message;
    theme.setMode(settings.settings?.theme ?? 'system');
  } catch (e) {
    loadError.value = toErrorShape(e, 'E_DB').message;
  }
  
  // v1.8: 获取日志状态
  await refreshLogStatus();
  // B2①：读取存储持久化实况（只查不申请，申请留给用户点这一行）
  persistence.value = await readStoragePersistence().catch(() => null);
});

/** 外部入口（详情/搜索的「去源管理」）带 ?sources=1 进来时直接展开并滚动到源管理区 */
watch(
  () => route.query.sources,
  async (value) => {
    if (value !== '1') return;
    sourceSectionOpen.value = true;
    await nextTick();
    document.getElementById('settings-sources-section')?.scrollIntoView({ block: 'start' });
  },
  { immediate: true },
);

async function update(patch: Parameters<typeof settings.update>[0], successText?: string): Promise<void> {
  try {
    await settings.update(patch);
    if (successText) toast.success(successText);
  } catch (e) {
    toast.error(toErrorShape(e, 'E_DB').message);
  }
}

async function setRate(rate: PlaybackRate): Promise<void> {
  speedOpen.value = false;
  await update({ player: { ...playerSettings.value, defaultRate: rate } }, `默认倍速已设为 ${rate}x`);
}

async function setTheme(mode: ThemeMode): Promise<void> {
  themeOpen.value = false;
  theme.setMode(mode);
  await update({ theme: mode }, '主题已更新');
}

/** X8：开关一拨就见效——`useGlobalAccent` watch 的是同一份设置，写库成功即重染 `<html>` */
async function setAccentFromPoster(value: boolean): Promise<void> {
  await update(
    { accentFromPoster: value },
    value ? '强调色已跟随海报' : '已恢复默认强调色',
  );
}

async function setSensitivity(value: Sensitivity): Promise<void> {
  sensitivityOpen.value = false;
  await update({ gesture: { ...gestureSettings.value, sensitivity: value } }, '手势灵敏度已更新');
}

function showGestureGuide(): void {
  try {
    localStorage.removeItem('player-gesture-guide-shown');
  } catch {
    // localStorage 不可用不影响功能
  }
  toast.info('进入播放页即可看到手势说明', 2800);
}

async function setDisplayMode(mode: ResizeMode): Promise<void> {
  displayModeOpen.value = false;
  const labels: Record<ResizeMode, string> = { contain: '适应', cover: '铺满', fill: '拉伸' };
  await update({ player: { ...playerSettings.value, resizeMode: mode } }, `画面比例已设为${labels[mode]}`);
}

async function setAutoPlayNext(value: boolean): Promise<void> {
  await update({ player: { ...playerSettings.value, autoPlayNext: value } });
}

async function setBackgroundPlayback(value: boolean): Promise<void> {
  await update({ player: { ...playerSettings.value, backgroundPlayback: value } });
}

async function setAutoSkipIntro(value: boolean): Promise<void> {
  await update({ player: { ...playerSettings.value, autoSkipIntro: value } });
}

/** G-A09：捏合切画幅的开关（关掉后播放画面上的第二指回到什么都不做） */
async function setPinchResize(value: boolean): Promise<void> {
  await update({ player: { ...playerSettings.value, pinchResizeEnabled: value } });
}

async function setSeekStepSec(value: number): Promise<void> {
  seekStepOpen.value = false;
  await update({ player: { ...playerSettings.value, seekStepSec: value } }, `快进退步长已设为 ${value} 秒`);
}

/**
 * G-A03：磁吸强度是滑杆，落点即松手（`@change`），一次拖动只写一条。
 * 不关面板也不弹 toast——用户要连着试几档手感，每次都打断反而测不出来。
 */
async function setSeekDetent(value: number): Promise<void> {
  await update({ player: { ...playerSettings.value, seekDetent: value } });
}

async function setLongPressRate(value: number): Promise<void> {
  longPressRateOpen.value = false;
  await update({ player: { ...playerSettings.value, longPressRate: value } }, `长按倍速已设为 ${value}x`);
}

/**
 * X4：键位面板每次提交都递整张表（含没动的格子），落库时由 `sanitizeShortcuts` 收成稀疏表——
 * 恢复出厂时那张满表每格都等于默认，于是整键被删，库里回到「没有这一格」。
 */
async function setShortcuts(map: ShortcutMap): Promise<void> {
  await update({ player: { ...playerSettings.value, shortcuts: map } }, '快捷键已更新');
}

async function setHapticEnabled(value: boolean): Promise<void> {
  await update({ hapticEnabled: value }, value ? '触觉反馈已开启' : '触觉反馈已关闭');
}

// 彩蛋池：趣味彩蛋总开关
async function setEasterEggsEnabled(value: boolean): Promise<void> {
  await update({ easterEggsEnabled: value }, value ? '趣味彩蛋已开启' : '趣味彩蛋已关闭');
}

// OPT-06：自动进入画中画
async function setPipAutoEnter(value: boolean): Promise<void> {
  await update({ pipAutoEnter: value }, value ? '已开启自动画中画' : '已关闭自动画中画');
}

/* ---------- EXT-04：下载设置 ---------- */
async function setSpeedLimit(limit: 'low' | 'medium' | 'high' | 'unlimited'): Promise<void> {
  speedLimitOpen.value = false;
  await update({ download: { speedLimit: limit } }, `已设置限速：${speedLimitLabel.value}`);
  // 通知 downloadService 更新限速
  const { downloadService } = await import('@/services/downloadService');
  downloadService.setSpeedLimit(limit);
}

async function setAttachSubtitles(policy: 'preferred' | 'all' | 'none'): Promise<void> {
  attachSubtitlesOpen.value = false;
  await update({ download: { attachSubtitles: policy } }, `字幕下载策略：${attachSubtitlesLabel.value}`);
}

async function setHlsQuality(quality: 'max' | '1080p' | '720p'): Promise<void> {
  hlsQualityOpen.value = false;
  await update({ download: { hlsQuality: quality } }, `默认清晰度：${hlsQualityLabel.value}`);
}

async function setMaxQueueTasks(max: 50 | 100 | 200 | 500): Promise<void> {
  maxQueueOpen.value = false;
  await update({ download: { maxQueueTasks: max } }, `队列上限：${max} 个任务`);
}

async function setRemuxToMp4(value: boolean): Promise<void> {
  await update({ download: { remuxToMp4: value } }, value ? '已开启转封装为 MP4' : '已关闭转封装');
}

/**
 * B6：这一项会真的删本机文件，所以只接受离散档位（0/3/7/30），不做自由输入，
 * 且开的时候把「保留进度 + 7 天可撤销」讲在 toast 里，让用户知道删错了还能找回。
 */
async function setAutoCleanup(days: 0 | 3 | 7 | 30): Promise<void> {
  autoCleanupOpen.value = false;
  await update(
    { download: { autoCleanupAfterDays: days } },
    days === 0 ? '已关闭看完自动清理' : `已开启：看完 ${days} 天后删除离线文件（进度保留，7 天内可撤销）`,
  );
}

/** 同时下载的任务数（后端 downloadQueue 已实现，此前无入口） */
async function setConcurrency(value: 1 | 2 | 3): Promise<void> {
  concurrencyOpen.value = false;
  await update({ download: { concurrency: value } }, `同时下载：${value} 个任务`);
}

/** HLS 分片并发数（downloadEngine 已实现，此前无入口） */
async function setSegmentConcurrency(value: 3 | 6 | 8): Promise<void> {
  segmentConcurrencyOpen.value = false;
  await update({ download: { segmentConcurrency: value } }, `分片并发：${value}`);
}

async function setWifiOnly(value: boolean): Promise<void> {
  await update(
    { download: { wifiOnly: value } },
    value ? '仅 Wi-Fi 下载：新建需确认，切到移动网络会暂停在飞任务' : '已允许移动网络直接下载',
  );
}

async function setAutoResume(value: boolean): Promise<void> {
  await update({ download: { autoResume: value } }, value ? '已开启启动时自动续传' : '已关闭自动续传');
}

/* ---------- OPT-04：搜索超时预算（档位缩放单源超时） ---------- */
const searchBudgetOpen = ref(false);

const searchBudget = computed<SearchBudgetPreset>(() => settings.settings?.searchBudget ?? SEARCH_BUDGET_DEFAULT);

/** 档位 → 实际单源上限与全局扇出窗口（秒），让用户所见即所得，不用猜「耐心」到底等多久 */
function budgetHint(preset: SearchBudgetPreset): string {
  const site = resolveSearchTimeoutMs(TIMEOUT_SEARCH_SITE_MS, preset) / 1000;
  const spider = resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, preset) / 1000;
  // OPT-03：窗口决定一轮最多领多少个源，只写单源秒数会让人以为放宽后覆盖也变大了
  const total = resolveGlobalDeadlineMs(preset) / 1000;
  return `站点 ${site}s · 爬虫 ${spider}s · 总窗口 ${total}s`;
}

const searchBudgetLabel = computed(() => SEARCH_BUDGET_LABELS[searchBudget.value]);

const searchBudgetDesc = computed(
  () => `预算 ${budgetHint(searchBudget.value)}，超时与未领到的源可在搜索结果页单独重试`,
);

const searchBudgetOptions = computed(() =>
  SEARCH_BUDGET_PRESETS.map((preset) => ({
    v: preset,
    label: SEARCH_BUDGET_LABELS[preset],
    hint: budgetHint(preset),
  })),
);

async function setSearchBudget(preset: SearchBudgetPreset): Promise<void> {
  searchBudgetOpen.value = false;
  await update({ searchBudget: preset }, `搜索超时预算已设为${SEARCH_BUDGET_LABELS[preset]}`);
}

// OPT-15：智能预加载
const preloadLimitOpen = ref(false);

async function setSmartPreloadEnabled(value: boolean): Promise<void> {
  await update({ smartPreloadEnabled: value }, value ? '已开启智能预加载' : '已关闭智能预加载');
}

// 批次2-6：后台探测线路
async function setBackgroundLineProbeEnabled(value: boolean): Promise<void> {
  await update({ backgroundLineProbeEnabled: value }, value ? '已开启后台线路探测' : '已关闭后台线路探测');
}

async function setPreloadStorageLimitMb(value: number): Promise<void> {
  preloadLimitOpen.value = false;
  const label = value === 0 ? '无限制' : value >= 1024 ? `${value / 1024} GB` : `${value} MB`;
  await update({ preloadStorageLimitMb: value }, `预加载上限已设为 ${label}`);
}

const preloadLimitLabel = computed(() => {
  const mb = settings.settings?.preloadStorageLimitMb ?? 1024;
  if (mb === 0) return '无限制';
  return mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`;
});

/* ---------- HM-03 批次 2/3：媒体库会话缓存（水位读数 + 上限档位） ---------- */

const sessionCacheOpen = ref(false);
const sessionCacheReading = ref<ReturnType<typeof sessionCacheStats> | null>(null);

/**
 * 档位集中在这里定义，界面只做一层渲染：默认档必须是 Y1 确认过的那组常量，
 * 而每档都提供「比默认更小」的选择、不提供 0——上限一旦可关，HM-03 第 1 条就白做了。
 */
const sessionCacheCapGroups: {
  field: keyof SessionCacheCaps;
  title: string;
  presets: readonly number[];
  label: (value: number) => string;
}[] = [
  {
    field: 'aggregateKeys',
    title: '聚合翻页保留的筛选组合数',
    presets: LIBRARY_AGGREGATE_KEYS_PRESETS,
    label: (v) => `${v} 组`,
  },
  {
    field: 'aggregateBytes',
    title: '聚合缓冲的内存上限',
    presets: LIBRARY_AGGREGATE_BYTES_PRESETS,
    label: (v) => `${Math.round(v / 1024 / 1024)} MB`,
  },
  {
    field: 'candidateEntries',
    title: '换源候选保留的组合数',
    presets: LIBRARY_CANDIDATE_ENTRIES_PRESETS,
    label: (v) => `${v} 组`,
  },
  {
    field: 'resolvedPlayEntries',
    title: '播放地址保留的条数',
    presets: LIBRARY_RESOLVED_PLAY_ENTRIES_PRESETS,
    label: (v) => `${v} 条`,
  },
];

/** 打开时才取数：这是「此刻」的一次读数，不值得让设置页为它挂一条常驻订阅 */
function openSessionCache(): void {
  sessionCacheReading.value = sessionCacheStats();
  sessionCacheOpen.value = true;
}

const sessionCacheCaps = computed<SessionCacheCaps>(
  () => settings.settings?.sessionCacheCaps ?? defaultSessionCacheCaps(),
);

const sessionCacheCapsLabel = computed(() => {
  const caps = sessionCacheCaps.value;
  return `${caps.aggregateKeys} 组 · ${caps.candidateEntries} 候选 · ${caps.resolvedPlayEntries} 地址`;
});

/** 淘汰总数是给「上限有没有咬住」一个可念的结论：只有条数时看不出「没到上限」与「没读数」 */
const sessionCacheEvictions = computed(() => {
  const r = sessionCacheReading.value;
  return r ? r.aggregate.evictions + r.candidate.evictions + r.resolvedPlay.evictions : 0;
});

function capLabelOf(field: keyof SessionCacheCaps, value: number): string {
  const group = sessionCacheCapGroups.find((g) => g.field === field);
  return group ? group.label(value) : String(value);
}

async function setSessionCacheCap(field: keyof SessionCacheCaps, value: number): Promise<void> {
  await update(
    { sessionCacheCaps: { ...sessionCacheCaps.value, [field]: value } },
    `${capLabelOf(field, value)}（${sessionCacheCapGroups.find((g) => g.field === field)?.title ?? ''}）已生效`,
  );
  // 下发走 `settings:changed` → `applySessionCacheCaps`，是异步的一跳；读数延到下一拍再拍
  await nextTick();
  sessionCacheReading.value = sessionCacheStats();
}

async function setHideDemo(value: boolean): Promise<void> {
  await update({ hideDemoContent: value });
}

// 功能扩展-9：暂停历史记录
async function setPauseHistory(value: boolean): Promise<void> {
  await update({ pauseHistoryRecording: value });
  toast.info(value ? '已暂停历史记录' : '已恢复历史记录');
}

/* ---------- v1.7（CHG-22/24/21 PoC） ---------- */

const danmakuOpen = ref(false);

async function setShowRecommended(value: boolean): Promise<void> {
  await update({ showRecommendedSubscriptions: value });
}

async function setExperimentalNativePlayer(value: boolean): Promise<void> {
  if (!value) {
    toast.info('已切回内置引擎（WebView 软解），部分源可能因 CORS 限制无法播放', 2800);
  }
  await update({ experimentalNativePlayer: value });
}

const persistenceLabel = computed(() => {
  const state = persistence.value;
  if (!state) return '未检测';
  if (!state.supported) return '内核不支持';
  return state.persisted ? '已持久化' : '未持久化';
});

const persistenceDescription = computed(() => {
  const state = persistence.value;
  if (state?.persisted) return '系统不会因空间压力清理本站数据（历史/收藏/下载记录）';
  return '未持久化时系统可按空间压力清理本站数据，点击申请';
});

/** B2①：在用户手势上下文里申请持久化（部分内核只在有手势时才批） */
async function togglePersistence(): Promise<void> {
  const status = await requestStoragePersistence().catch(() => null);
  persistence.value = status;
  if (!status) {
    toast.error('存储状态读取失败');
    return;
  }
  if (!status.supported) {
    toast.info('当前内核不支持存储持久化申请');
    return;
  }
  if (status.persisted) {
    toast.success('存储已持久化');
  } else {
    toast.error('持久化申请被拒绝，数据仍可能被系统清理');
  }
}

async function clearCache(): Promise<void> {
  const ok = await ui.confirm({
    title: '清理缓存？',
    message: '将清理媒体元数据、分类缓存与本地封面图片，不影响收藏、历史与已下载内容。',
    confirmText: '清理',
  });
  if (!ok) return;
  try {
    // REV-12：真实清空 media/lines/episodes/categories（AC-91），保留历史/收藏/下载
    const result = await cache.clearMetadataCache();
    cacheCleared.value = true;
    // 元数据已删 → 重新进入媒体库时由 LibraryView 回源拉取（AC-91 后半段）
    if (result.total === 0) {
      toast.info('没有可清理的缓存');
      return;
    }
    // 封面是私有目录里的文件，不在 `navigator.storage.estimate()` 的口径内：单列一句，
    // 免得「释放约 X」被理解成连这些图一起算过（MD-03 批次 D）。
    const posters = result.posterFiles > 0 ? `（含 ${result.posterFiles} 张本地封面）` : '';
    const freed = result.freedBytes !== null ? `，释放约 ${formatBytes(result.freedBytes)}` : '';
    toast.success(`已清理 ${result.total} 条缓存${posters}${freed}`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function resetAll(): Promise<void> {
  const ok = await ui.confirm({
    title: '清空全部数据？',
    message: `将停止全部下载并删除已下载的视频文件，同时清空源、收藏、历史、下载记录与弹幕/EPG 缓存、节目提醒${keepDemo.value ? '（保留演示源）' : ''}。此操作不可恢复。`,
    confirmText: '清空',
    danger: true,
  });
  if (!ok) return;
  clearing.value = true;
  try {
    // OPT-02：先停队列 + 删真实文件，再清表——否则在飞下载会把已删任务写回，且磁盘遗留孤儿大文件
    const { filesLeftBehind } = await downloads.stopAndDeleteFiles();
    await settings.resetAllData(keepDemo.value);
    await Promise.all([sources.load(), favorites.load(), collections.load(), history.load(), downloads.load()]);
    clearDataOpen.value = false;
    toast.success(
      filesLeftBehind > 0
        ? `已清空全部数据（${filesLeftBehind} 个文件未能删除，请手动清理下载目录）`
        : '已清空全部数据',
    );
    await router.replace('/');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    clearing.value = false;
  }
}

function go(path: string): void {
  void router.push(path);
}

/* ---------- v1.8：调试日志管理（CHG-29）---------- */

async function refreshLogStatus(): Promise<void> {
  const status = await logApi.getStatus();
  debugLogStatus.value = status;
  debugLogEnabled.value = status.enabled;
}

async function toggleDebugLog(enabled: boolean): Promise<void> {
  try {
    await logApi.setEnabled(enabled);
    await refreshLogStatus();
    if (enabled) {
      toast.success('详细日志已启用（W/E 始终记录）');
    } else {
      toast.info('详细日志已关闭（仅记录警告与错误）');
    }
  } catch (e) {
    toast.error('设置日志失败：' + toErrorShape(e).message);
  }
}

async function manualCleanLogs(): Promise<void> {
  if (cleanLogsLoading.value) return;
  
  const ok = await ui.confirm({
    title: '清理过期日志？',
    message: '将删除超过 24 小时的调试日志文件',
    confirmText: '清理',
  });
  if (!ok) return;
  
  cleanLogsLoading.value = true;
  try {
    const result = await logApi.clean();
    await refreshLogStatus();
    const freed = result.freedBytes > 0 ? `，释放 ${formatBytes(result.freedBytes)}` : '';
    toast.success(`已清理 ${result.cleanedCount} 个日志文件${freed}`);
  } catch (e) {
    toast.error('清理日志失败：' + toErrorShape(e).message);
  } finally {
    cleanLogsLoading.value = false;
  }
}

async function exportLogs(): Promise<void> {
  if (exportLogsLoading.value) return;
  exportLogsLoading.value = true;
  try {
    const result = await logApi.export();
    if (!result.uri) {
      toast.error('导出失败：未生成日志文件');
      return;
    }
    await Share.share({
      title: 'PeanutMov 日志导出',
      // Share 插件只接受 file:// 或 http url，content:// 会被拒（Unsupported url）
      url: 'file://' + result.path,
      dialogTitle: '分享日志文件',
    });
    toast.success('日志已导出');
  } catch (e) {
    const err = toErrorShape(e);
    // 用户在分享面板取消不算错误
    if (err.message?.includes('dismiss') || err.message?.includes('cancel')) return;
    toast.error('导出日志失败：' + err.message);
  } finally {
    exportLogsLoading.value = false;
  }
}
</script>

<template>
  <SafeArea tabbar data-route="settings">
    <AppHeader title="我的" />

    <div class="settings-body" data-scroll="page">
      <div v-if="loading" class="settings-loading" role="status">
        <LoadingSpinner :size="24" />
        <span>正在读取设置…</span>
      </div>

      <ErrorState
        v-else-if="loadError"
        :error="{ code: 'E_DB', message: loadError, detail: null, retryable: true, httpStatus: null }"
        @retry="$router.go(0)"
      />

      <template v-else>
        <!-- 数据概览：品牌渐变卡，一屏看清规模 -->
        <section class="overview">
          <div class="overview__head">
            <div class="overview__logo" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <path d="M8 4v16M16 4v16M3 12h18" />
              </svg>
            </div>
            <div class="overview__id">
              <span class="overview__name">PeanutMov</span>
              <span class="overview__version">v{{ APP_VERSION }} · 本地优先</span>
            </div>
          </div>
          <div class="overview__stats">
            <div class="overview__stat">
              <span class="overview__num">{{ sources.sources.length }}</span>
              <span class="overview__label">片源</span>
            </div>
            <div class="overview__stat">
              <span class="overview__num">{{ favorites.items.length }}</span>
              <span class="overview__label">收藏</span>
            </div>
            <div class="overview__stat">
              <span class="overview__num">{{ history.items.length }}</span>
              <span class="overview__label">历史</span>
            </div>
          </div>
          <p class="overview__sub">
            下载占用 {{ formatBytes(downloads.summary.downloadedBytes) }}
            <!-- D-F：原先这里只报一个字节数，说不出这些占用属于哪条记录；补一条回程 -->
            <button class="overview__link" type="button" @click="go('/downloads?filter=completed')">
              去下载记录
            </button>
          </p>
        </section>

        <SettingsGroup title="内容">
          <SettingsRow
            label="片源管理"
            :value="`${sources.sources.length} 个`"
            :chevron="!sourceSectionOpen"
            @click="sourceSectionOpen = !sourceSectionOpen"
          />
          <!-- OPT-09: 内联源管理区（不再跳转独立路由） -->
          <div v-if="sourceSectionOpen" id="settings-sources-section" class="settings-inline-section">
            <SourceManageSection />
          </div>
          <SettingsRow label="观看历史" :value="`${history.items.length} 条`" chevron @click="go('/history')" />
          <SettingsRow
            label="观影报告"
            description="时长、口味、节奏，全部本地统计"
            :value="`${history.items.length} 部`"
            chevron
            @click="go('/report')"
          />
          <SettingsRow label="我的收藏" :value="`${favorites.items.length} 个`" chevron @click="go('/favorites')" />
          <SettingsRow
            label="片单"
            description="想看的、在看的、看完的各自归一堆；与收藏互不同步"
            :value="`${collections.items.length} 张 · ${collections.totalItems} 个条目`"
            chevron
            @click="go('/collections')"
          />
          <!-- F01：更新雷达入口。不报「在追 N 部」是要多少行就得开多少表，设置页不该为此多读一次库 -->
          <SettingsRow
            label="更新雷达"
            description="追的剧在启动、回前台、进这一页时顺带查一次有没有新集"
            chevron
            @click="go('/radar')"
          />
          <!-- F06：接力包搬的是「坐标」不是库，入口放在内容组，和收藏/片单同一层 -->
          <SettingsRow
            label="观影片段接力包"
            description="把片名、集号与进度发给朋友，他导入后接着看；不含播放地址与凭据"
            chevron
            @click="go('/relay')"
          />
          <!-- F02：助手页自己带端点配置，这里只给入口；Key 不在设置里，随备份出门等于把密钥交给备份文件 -->
          <SettingsRow
            label="AI 观影助手"
            description="一句话找片；没配端点时退成本地规则解析，照样能用"
            chevron
            @click="go('/ai-assistant')"
          />
          <!-- F03：字幕工作台。字幕源地址与翻译都在这页里配，设置里只留入口（同 AI 助手那一条的理由） -->
          <SettingsRow
            label="字幕工作台"
            description="修时间轴、AI 翻译、存下导出手册字幕；不联网也能只用本机文件"
            chevron
            @click="go('/subtitle-workbench')"
          />
          <SettingsRow
            label="元数据刮削"
            description="按目录名去 TMDB 补片名/年份/演职员，生成 NFO 草稿；默认关闭，令牌只存本机"
            chevron
            @click="go('/metadata-scrape')"
          />
          <SettingsRow label="网盘账号" description="支持 8 家网盘登录，夸克可校验账号，其余保存登录态" chevron @click="go('/settings/netdisk')" />
          <SettingsRow
            label="搜索超时预算"
            :value="searchBudgetLabel"
            :description="searchBudgetDesc"
            chevron
            @click="searchBudgetOpen = true"
          />
        </SettingsGroup>

        <SettingsGroup title="播放">
          <SettingsRow label="默认倍速" :value="rateLabel" chevron @click="speedOpen = true" />
          <SettingsRow label="画面比例" :value="displayModeLabel" chevron @click="displayModeOpen = true" />
          <SettingsRow
            label="双指捏合切画幅"
            description="播放画面上两指张合，松手吸附到最近一档"
            :switch-value="pinchResizeEnabled"
            @update:switch-value="setPinchResize"
          />
          <SettingsRow
            label="自动连播下一集"
            :switch-value="autoPlayNext"
            @update:switch-value="setAutoPlayNext"
          />
          <SettingsRow
            label="自动跳过片头/片尾"
            description="关掉后只出提示胶囊，点了才跳"
            :switch-value="autoSkipIntro"
            @update:switch-value="setAutoSkipIntro"
          />
          <SettingsRow
            label="片头 / 片尾标记"
            description="查看多版本复用、线路偏置与导入导出"
            chevron
            @click="go('/settings/skip-marks')"
          />
          <SettingsRow label="手势灵敏度" :value="sensitivityLabel" chevron @click="sensitivityOpen = true" />
          <SettingsRow label="手势说明" description="查看播放页手势操作指引" chevron @click="showGestureGuide" />
          <SettingsRow label="快进退秒数" :value="`${seekStepSecLabel}s`" chevron @click="seekStepOpen = true" />
          <SettingsRow
            v-if="showShortcutRow"
            label="播放页快捷键"
            :value="shortcutLabel"
            description="改播放页那 18 档按键落在哪颗键上（需物理键盘）"
            chevron
            @click="shortcutOpen = true"
          />
          <SettingsRow
            label="进度条磁吸"
            description="拖动时吸向片头/片尾边界，一格一齿给手感"
            :value="seekDetentLabel"
            chevron
            @click="seekDetentOpen = true"
          />
          <SettingsRow label="长按倍速" :value="`${longPressRateLabel}x`" chevron @click="longPressRateOpen = true" />
          <SettingsRow
            label="触觉反馈"
            description="操作时振动确认（播放/长按/Tab 切换/错误提示）"
            :switch-value="hapticEnabled"
            @update:switch-value="setHapticEnabled"
          />
          <SettingsRow
            label="后台播放"
            description="切到后台或锁屏后继续播放（仅原生播放器）"
            :switch-value="backgroundPlayback"
            @update:switch-value="setBackgroundPlayback"
          />
          <SettingsRow
            label="自动进入画中画"
            description="切到后台且正在播放时自动悬浮小窗"
            :switch-value="pipAutoEnter"
            @update:switch-value="setPipAutoEnter"
          />
          <SettingsRow label="字幕设置" description="在播放页内调整字号/颜色/偏移" chevron @click="toast.info('请在播放页的字幕面板中调整')" />
          <SettingsRow label="弹幕设置" description="字号/透明度/速度/显示区域（播放页内开关）" chevron @click="danmakuOpen = true" />
        </SettingsGroup>

        <!-- EXT-04：下载设置 -->
        <SettingsGroup title="下载">
          <SettingsRow label="下载限速" :value="speedLimitLabel" chevron @click="speedLimitOpen = true" />
          <SettingsRow
            label="仅 Wi-Fi 下载"
            description="移动网络下新建下载时二次确认，避免误耗流量"
            :switch-value="settings.settings?.download.wifiOnly ?? false"
            @update:switch-value="setWifiOnly"
          />
          <SettingsRow
            label="启动时自动续传"
            description="打开 App 后自动恢复未完成的下载"
            :switch-value="settings.settings?.download.autoResume ?? true"
            @update:switch-value="setAutoResume"
          />
          <SettingsRow
            label="同时下载数"
            :value="`${settings.settings?.download.concurrency ?? 2} 个任务`"
            chevron
            @click="concurrencyOpen = true"
          />
          <SettingsRow
            label="分片并发数"
            :value="`${settings.settings?.download.segmentConcurrency ?? 6} 线程`"
            description="单个 HLS 任务内部的分片下载并发"
            chevron
            @click="segmentConcurrencyOpen = true"
          />
          <SettingsRow label="字幕随片下载" :value="attachSubtitlesLabel" chevron @click="attachSubtitlesOpen = true" />
          <SettingsRow label="默认清晰度" :value="hlsQualityLabel" chevron @click="hlsQualityOpen = true" />
          <SettingsRow label="队列上限" :value="`${settings.settings?.download.maxQueueTasks ?? 200} 个任务`" chevron @click="maxQueueOpen = true" />
          <SettingsRow
            label="转封装为 MP4"
            description="下载完成后自动转换格式（仅 Android）"
            :switch-value="settings.settings?.download.remuxToMp4 ?? true"
            @update:switch-value="setRemuxToMp4"
          />
          <SettingsRow
            label="看完自动清理"
            description="删除看完且到期的离线文件，进度保留"
            :value="autoCleanupLabel"
            chevron
            @click="autoCleanupOpen = true"
          />
        </SettingsGroup>

        <SettingsGroup title="外观">
          <SettingsRow label="主题" :value="themeLabel" chevron @click="themeOpen = true" />
          <SettingsRow
            label="全局强调色跟随海报"
            description="把当前影片的海报主色用作整站强调色（含首页与底栏）；关闭时保持默认琥珀金"
            :switch-value="settings.settings?.accentFromPoster ?? false"
            @update:switch-value="setAccentFromPoster"
          />
          <SettingsRow
            label="隐藏演示内容"
            description="隐藏内置公开版权样片"
            :switch-value="settings.settings?.hideDemoContent ?? false"
            @update:switch-value="setHideDemo"
          />
          <SettingsRow
            label="趣味彩蛋"
            description="关于页连点版本号、连看里程碑等隐藏小惊喜"
            :switch-value="easterEggsEnabled"
            @update:switch-value="setEasterEggsEnabled"
          />
        </SettingsGroup>

        <SettingsGroup title="数据">
          <SettingsRow label="数据备份与恢复" chevron @click="go('/settings/backup')" />
          <!-- BK-02：导入只写暂存表，这一段必须有人带着走完；入口与备份页各放一处 -->
          <SettingsRow
            label="迁移与重关联"
            description="把备份里的观看进度接回本机目录"
            chevron
            @click="go('/settings/migration')"
          />
          <SettingsRow
            label="智能预加载"
            description="WiFi 环境下提示预加载内容到本地"
            :switch-value="settings.settings?.smartPreloadEnabled ?? false"
            @update:switch-value="setSmartPreloadEnabled"
          />
          <SettingsRow
            label="后台线路探测"
            description="进详情页后自动探测可播线路（提升首次播放成功率）"
            :switch-value="settings.settings?.backgroundLineProbeEnabled ?? true"
            @update:switch-value="setBackgroundLineProbeEnabled"
          />
          <SettingsRow
            label="预加载存储上限"
            :value="preloadLimitLabel"
            chevron
            @click="preloadLimitOpen = true"
          />
          <SettingsRow
            label="存储持久化"
            :description="persistenceDescription"
            :value="persistenceLabel"
            chevron
            @click="togglePersistence"
          />
          <SettingsRow
            label="清理缓存"
            :value="cacheCleared ? '已清理' : '元数据与图片'"
            chevron
            @click="clearCache"
          />
          <!-- HM-03 批次 2/3（BK-01 要求缓存策略可查看、修改立即生效）：贴在「清理缓存」旁边，
               一个管已经落盘的缓存，一个管此刻占着的内存 -->
          <SettingsRow
            label="会话缓存上限"
            description="媒体库翻页、换源候选与播放地址的内存水位"
            :value="sessionCacheCapsLabel"
            chevron
            @click="openSessionCache"
          />
          <!-- IM-01：本地目录授权（面板内做核验 / 重新授权 / 移除） -->
          <SettingsRow
            label="本地目录"
            description="管理已授权的本地目录及其读取状态"
            :value="localRootsLabel"
            chevron
            @click="localRootsOpen = true"
          />
          <SettingsRow
            label="暂停历史记录"
            description="开启后不再 观看内容不会被记录到历史"
            :switch-value="settings.settings?.pauseHistoryRecording ?? false"
            @update:switch-value="setPauseHistory"
          />
          <SettingsRow label="清空全部数据" danger chevron @click="clearDataOpen = true" />
          <!-- v1.8 新增：调试日志管理 -->
          <SettingsRow
            label="详细日志"
            :description="`记录 D/I/W/E 到本地文件，保留 ${debugLogStatus.retentionDays} 天；关闭后仅记录 W/E`"
            :switch-value="debugLogEnabled"
            @update:switch-value="toggleDebugLog"
          />
          <SettingsRow
            label="运行日志"
            :value="`${debugLogStatus.fileCount} 个 · ${formatBytes(debugLogStatus.totalBytes)}`"
            chevron
            @click="go('/settings/logs')"
          />
          <SettingsRow
            label="导出日志"
            description="合并所有日志为单文件并分享"
            :chevron="true"
            @click="exportLogs"
          />
          <SettingsRow
            label="立即清理过期日志"
            description="删除超过 24 小时的调试日志"
            @click="manualCleanLogs"
          />
        </SettingsGroup>

        <!-- v1.7（CHG-24 / CHG-21 PoC） -->
        <SettingsGroup title="推荐与实验性">
          <SettingsRow
            label="显示推荐订阅"
            description="随版本内置的人工筛选清单，导入仍需逐项确认"
            :switch-value="settings.settings?.showRecommendedSubscriptions ?? true"
            @update:switch-value="setShowRecommended"
          />
          <SettingsRow
            label="原生播放引擎"
            description="Media3 ExoPlayer 硬解（默认推荐），低端设备或特殊源可切回内置引擎"
            :switch-value="settings.settings?.experimentalNativePlayer ?? true"
            @update:switch-value="setExperimentalNativePlayer"
          />
        </SettingsGroup>

        <SettingsGroup title="关于">
          <SettingsRow label="关于 PeanutMov" :value="APP_VERSION" chevron @click="go('/settings/about')" />
          <SettingsRow label="合规声明" chevron @click="go('/legal/compliance')" />
          <SettingsRow label="源合规提示" description="请仅添加你有访问权限的源" @click="sourceSectionOpen = true" />
        </SettingsGroup>

        <p class="settings-footer">本 App 不提供任何影视片源 · 数据仅保存在本机</p>
      </template>
    </div>

    <!-- 倍速 -->
    <BottomSheet v-model="speedOpen" title="默认倍速">
      <ul class="sheet-list">
        <li v-for="rate in PLAYBACK_RATES" :key="rate">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': playerSettings.defaultRate === rate }"
            type="button"
            @click="setRate(rate)"
          >
            {{ rate }}x
            <span v-if="rate === playerSettings.defaultRate" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">下次播放生效；播放页内也可临时切换倍速。</p>
    </BottomSheet>

    <!-- 画面比例 -->
    <BottomSheet v-model="displayModeOpen" title="画面比例">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'contain', l: '适应', d: '完整显示，留黑边' },
          { v: 'cover', l: '铺满', d: '裁剪边缘，不变形' },
          { v: 'fill', l: '拉伸', d: '填满屏幕，会变形' },
        ] as const" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': playerSettings.resizeMode === opt.v }"
            type="button"
            @click="setDisplayMode(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__hint">{{ opt.d }}</span>
            <span v-if="playerSettings.resizeMode === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">立即生效；播放页内也可临时切换画面比例。</p>
    </BottomSheet>

    <!-- 主题 -->
    <BottomSheet v-model="themeOpen" title="主题">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'system', l: '跟随系统（默认）' },
          { v: 'dark', l: '深色' },
          { v: 'light', l: '浅色' },
        ] as const" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.theme ?? 'system') === opt.v }"
            type="button"
            @click="setTheme(opt.v)"
          >
            {{ opt.l }}
          </button>
        </li>
      </ul>
    </BottomSheet>

    <!-- OPT-04：搜索超时预算 -->
    <BottomSheet v-model="searchBudgetOpen" title="搜索超时预算">
      <ul class="sheet-list">
        <li v-for="opt in searchBudgetOptions" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': searchBudget === opt.v }"
            type="button"
            @click="setSearchBudget(opt.v)"
          >
            {{ opt.label }}
            <span class="sheet-list__hint">{{ opt.hint }}</span>
            <span v-if="searchBudget === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">单源超过预算即中止并计入失败源，可在搜索结果页「重试失败源」，只重跑失败的源。</p>
    </BottomSheet>

    <!-- 手势灵敏度 -->
    <BottomSheet v-model="sensitivityOpen" title="手势灵敏度">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'low', l: '低（拖动更稳）' },
          { v: 'medium', l: '中（推荐）' },
          { v: 'high', l: '高（拖动更快）' },
        ] as const" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.gesture.sensitivity ?? 'medium') === opt.v }"
            type="button"
            @click="setSensitivity(opt.v)"
          >
            {{ opt.l }}
          </button>
        </li>
      </ul>
    </BottomSheet>

    <!-- P1-4：快进退秒数 -->
    <BottomSheet v-model="seekStepOpen" title="快进退步长">
      <ul class="sheet-list">
        <li v-for="sec in [5, 10, 15, 30]" :key="sec">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.player.seekStepSec ?? 10) === sec }"
            type="button"
            @click="setSeekStepSec(sec)"
          >
            {{ sec }} 秒
          </button>
        </li>
      </ul>
    </BottomSheet>

    <!-- X4：播放页快捷键编辑（仅 Web/桌面，入口与面板一起收起） -->
    <ShortcutSheet
      v-if="showShortcutRow"
      v-model="shortcutOpen"
      :custom="playerSettings.shortcuts"
      @save="setShortcuts"
    />

    <!-- G-A03：进度条磁吸强度 -->
    <BottomSheet v-model="seekDetentOpen" title="进度条磁吸">
      <div class="detent-field">
        <span class="detent-field__value">{{ seekDetentDraftLabel }}</span>
        <UiSlider
          :max="100"
          :step="5"
          :model-value="seekDetentDraft"
          label="磁吸强度"
          @update:model-value="seekDetentDraft = $event as number"
          @change="setSeekDetent($event as number)"
        />
        <div class="detent-field__scale">
          <span>关闭</span>
          <span>强</span>
        </div>
      </div>
      <p class="sheet-hint">
        拖动进度条时，指针靠近片头/片尾边界会被吸到边界上；每跨过一格刻度给一次轻振动，
        格数就是胶片预览的格数。选「关闭」时不画刻度、不吸附、无振动，与从前完全一致。
      </p>
    </BottomSheet>

    <!-- P1-4：长按倍速 -->
    <BottomSheet v-model="longPressRateOpen" title="长按倍速">
      <ul class="sheet-list">
        <li v-for="rate in [1.5, 2, 2.5, 3]" :key="rate">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.player.longPressRate ?? 2) === rate }"
            type="button"
            @click="setLongPressRate(rate)"
          >
            {{ rate }}x
          </button>
        </li>
      </ul>
    </BottomSheet>

    <!-- 清空数据 -->
    <BottomSheet v-model="clearDataOpen" title="清空全部数据">
      <p class="sheet-desc">
        将删除所有源、收藏、历史与下载记录。此操作不可恢复。
      </p>
      <label class="sheet-check">
        <input v-model="keepDemo" type="checkbox" />
        <span>保留演示源（推荐）</span>
      </label>
      <template #footer>
        <button class="btn btn--danger btn--lg" type="button" :disabled="clearing" @click="resetAll">
          <LoadingSpinner v-if="clearing" :size="16" />
          {{ clearing ? '正在清空…' : '确认清空' }}
        </button>
      </template>
    </BottomSheet>

    <!-- v1.7/CHG-22：弹幕设置 -->
    <DanmakuSettingsSheet v-model:open="danmakuOpen" />

    <!-- IM-01：本地目录管理。面板自己读 localRootService 缓存，这里只负责开合 -->
    <LocalRootSheet v-model="localRootsOpen" />

    <!-- HM-03 批次 2/3：会话缓存的水位读数与上限档位（BK-01 验收标准「缓存策略可查看；修改立即生效」） -->
    <BottomSheet v-model="sessionCacheOpen" title="会话缓存上限">
      <p v-if="sessionCacheReading" class="sheet-desc">
        此刻占用：聚合翻页 {{ sessionCacheReading.aggregate.entries }}/{{ sessionCacheReading.aggregate.entryCap }} 组 ·
        {{ formatBytes(sessionCacheReading.aggregate.bytes) }}/{{ formatBytes(sessionCacheReading.aggregate.byteCap) }}；
        换源候选 {{ sessionCacheReading.candidate.entries }}/{{ sessionCacheReading.candidate.entryCap }}；
        播放地址 {{ sessionCacheReading.resolvedPlay.entries }}/{{ sessionCacheReading.resolvedPlay.entryCap }}。
        本次会话已淘汰 {{ sessionCacheEvictions }} 条。
      </p>
      <div v-for="group in sessionCacheCapGroups" :key="group.field" class="sheet-group">
        <p class="sheet-group-title">{{ group.title }}</p>
        <ul class="sheet-list">
          <li v-for="value in group.presets" :key="value">
            <button
              class="sheet-list__item"
              :class="{ 'sheet-list__item--active': sessionCacheCaps[group.field] === value }"
              type="button"
              @click="setSessionCacheCap(group.field, value)"
            >
              {{ group.label(value) }}
              <span v-if="sessionCacheCaps[group.field] === value" class="sheet-list__check">当前</span>
            </button>
          </li>
        </ul>
      </div>
      <p class="sheet-hint">
        这里管的是「浏览片库时暂存在内存里的翻页进度、换源候选与播放地址」，不是已下载的影片与图片缓存。
        调小会更早淘汰：被淘汰的筛选组合翻下一页时要多回几页源，列表按条目去重，不会出现重复行。
        没有「关闭」档——上限一旦被关掉，越翻越卡就回来了。
      </p>
    </BottomSheet>

    <!-- OPT-15：预加载存储上限选择 -->
    <BottomSheet v-model="preloadLimitOpen" title="预加载存储上限">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 500, l: '500 MB' },
          { v: 1024, l: '1 GB' },
          { v: 2048, l: '2 GB' },
          { v: 5120, l: '5 GB' },
          { v: 0, l: '无限制' },
        ] as const" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.preloadStorageLimitMb ?? 1024) === opt.v }"
            type="button"
            @click="setPreloadStorageLimitMb(opt.v)"
          >
            {{ opt.l }}
            <span v-if="(settings.settings?.preloadStorageLimitMb ?? 1024) === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">达到上限后将自动停止新的预加载任务。</p>
    </BottomSheet>

    <!-- EXT-04：下载设置 BottomSheet -->
    <BottomSheet v-model="speedLimitOpen" title="下载限速">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'unlimited' as const, l: '不限速', d: '全速下载' },
          { v: 'high' as const, l: '快速（5 MB/s）', d: '适合 WiFi 环境' },
          { v: 'medium' as const, l: '中速（2 MB/s）', d: '平衡速度与带宽' },
          { v: 'low' as const, l: '慢速（512 KB/s）', d: '节省带宽，适合后台下载' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.speedLimit ?? 'unlimited') === opt.v }"
            type="button"
            @click="setSpeedLimit(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.speedLimit ?? 'unlimited') === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">限速对所有下载任务生效，切换后 3 秒内生效。</p>
    </BottomSheet>

    <BottomSheet v-model="attachSubtitlesOpen" title="字幕随片下载">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'preferred' as const, l: '仅首选语言', d: '只下载设置中首选语言的字幕' },
          { v: 'all' as const, l: '全部字幕', d: '下载所有可用字幕' },
          { v: 'none' as const, l: '不下载', d: '不下载字幕文件' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.attachSubtitles ?? 'preferred') === opt.v }"
            type="button"
            @click="setAttachSubtitles(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.attachSubtitles ?? 'preferred') === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">字幕文件与视频保存在同一目录，离线播放时可切换。</p>
    </BottomSheet>

    <BottomSheet v-model="hlsQualityOpen" title="默认清晰度">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 'max' as const, l: '最高可用', d: '选择最高清晰度的变体' },
          { v: '1080p' as const, l: '1080p', d: '全高清，适合大屏' },
          { v: '720p' as const, l: '720p', d: '高清，节省空间' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.hlsQuality ?? 'max') === opt.v }"
            type="button"
            @click="setHlsQuality(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.hlsQuality ?? 'max') === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">仅对 HLS 源生效，直链源使用线路自带的清晰度。</p>
    </BottomSheet>

    <BottomSheet v-model="maxQueueOpen" title="队列上限">
      <ul class="sheet-list">
        <li v-for="opt in [50, 100, 200, 500] as const" :key="opt">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.maxQueueTasks ?? 200) === opt }"
            type="button"
            @click="setMaxQueueTasks(opt)"
          >
            {{ opt }} 个任务
            <span v-if="(settings.settings?.download.maxQueueTasks ?? 200) === opt" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">超过上限的新任务将被拒绝，不影响已入队任务。</p>
    </BottomSheet>

    <BottomSheet v-model="concurrencyOpen" title="同时下载数">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 1 as const, l: '1 个任务', d: '最省带宽，单任务最快' },
          { v: 2 as const, l: '2 个任务', d: '默认，兼顾速度与稳定' },
          { v: 3 as const, l: '3 个任务', d: '批量下载更快，占用带宽更高' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.concurrency ?? 2) === opt.v }"
            type="button"
            @click="setConcurrency(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.concurrency ?? 2) === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">修改后对随后开始的任务生效，已在下载的任务不中断。</p>
    </BottomSheet>

    <BottomSheet v-model="segmentConcurrencyOpen" title="分片并发数">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 3 as const, l: '3 线程', d: '源站限流严格时更稳' },
          { v: 6 as const, l: '6 线程', d: '默认' },
          { v: 8 as const, l: '8 线程', d: '源站带宽充足时最快' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.segmentConcurrency ?? 6) === opt.v }"
            type="button"
            @click="setSegmentConcurrency(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.segmentConcurrency ?? 6) === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">仅对 HLS 分片下载生效。线程过多可能被源站限流，反而更慢。</p>
    </BottomSheet>

    <BottomSheet v-model="autoCleanupOpen" title="看完自动清理">
      <ul class="sheet-list">
        <li v-for="opt in [
          { v: 0 as const, l: '关闭', d: '默认，离线文件一直保留' },
          { v: 3 as const, l: '看完 3 天后', d: '回收得快，适合只看一遍的剧' },
          { v: 7 as const, l: '看完 7 天后', d: '一周内还能回看' },
          { v: 30 as const, l: '看完 30 天后', d: '更保守，只清很久没碰的' },
        ]" :key="opt.v">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': (settings.settings?.download.autoCleanupAfterDays ?? 0) === opt.v }"
            type="button"
            @click="setAutoCleanup(opt.v)"
          >
            {{ opt.l }}
            <span class="sheet-list__desc">{{ opt.d }}</span>
            <span v-if="(settings.settings?.download.autoCleanupAfterDays ?? 0) === opt.v" class="sheet-list__check">当前</span>
          </button>
        </li>
      </ul>
      <p class="sheet-hint">
        按集判定：只有某一集看到 95% 以上且距看完已满所选天数才会删它，同一部剧没看完的集不受影响。
        只删离线文件，观看进度与收藏保留；删除后 7 天内可在「下载」页撤销（撤销是重新下载，需要流量）。
        正在播放、正在转封装，以及无法重建下载任务的记录都会被跳过。
      </p>
    </BottomSheet>
  </SafeArea>
</template>

<style scoped>
.settings-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--layout-page-padding-x) var(--layout-tabbar-safe);
}

.settings-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-8);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.overview {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-3);
  padding: var(--space-4);
  border-radius: 18px;
  background:
    linear-gradient(145deg, rgba(240, 168, 46, 0.16), rgba(240, 168, 46, 0.03) 58%, transparent),
    var(--color-bg-surface);
  border: 1px solid rgba(240, 168, 46, 0.22);
}

.overview__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.overview__logo {
  width: 44px;
  height: 44px;
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  border-radius: var(--radius-card);
  background: var(--gradient-brand-cta);
  color: var(--color-brand-ink);
  box-shadow: var(--shadow-brand);
}

.overview__logo svg {
  width: 22px;
  height: 22px;
}

.overview__id {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.overview__name {
  font: var(--font-weight-bold) 15px / 1.3 var(--font-family-base);
  letter-spacing: var(--letter-spacing-tight);
  color: var(--color-text-primary);
}

.overview__version {
  font: var(--font-weight-regular) 11px / 1.3 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.overview__stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-2);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border);
}

.overview__stat {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.overview__num {
  font: var(--font-weight-bold) 19px / 1.1 var(--font-family-number);
  color: var(--color-text-primary);
}

.overview__label {
  font: var(--font-weight-regular) 10.5px / 1.3 var(--font-family-base);
  color: var(--color-text-tertiary);
}

.overview__sub {
  font: var(--font-weight-regular) 11px / 1.4 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.overview__link {
  margin-inline-start: var(--space-1);
  padding: 3px var(--space-2);
  border: 1px solid var(--color-brand-soft);
  border-radius: var(--radius-full);
  background: var(--color-brand-soft);
  color: var(--color-brand-text);
  font: var(--font-weight-medium) 11px / 1.4 var(--font-family-base);
  vertical-align: middle;
}

.settings-footer {
  margin-top: var(--space-6);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  text-align: center;
}

.sheet-list {
  display: flex;
  flex-direction: column;
}

/* HM-03 批次 3：会话缓存面板里四组档位共用一份分组间距与分隔线 */
.sheet-group + .sheet-group {
  margin-top: var(--space-3);
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border);
}

.sheet-group-title {
  padding-bottom: var(--space-1);
  font: var(--text-label);
  color: var(--color-text-secondary);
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

.sheet-list__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.sheet-list__check {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.sheet-hint {
  padding-top: var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* G-A03：磁吸强度滑杆 */

.detent-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
}

.detent-field__value {
  font: var(--text-body-strong);
  color: var(--color-brand-text);
}

.detent-field__scale {
  display: flex;
  justify-content: space-between;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.sheet-desc {
  padding: var(--space-3) 0;
  font: var(--text-label);
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.sheet-check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.sheet-check input {
  width: 18px;
  height: 18px;
  accent-color: var(--color-brand);
}

/* OPT-09: 内联源管理区容器 */
.settings-inline-section {
  padding: var(--space-2) 0 var(--space-3);
  border-bottom: 1px solid var(--color-divider);
  scroll-margin-top: var(--space-4);
}
</style>
