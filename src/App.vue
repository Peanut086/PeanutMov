<script setup lang="ts">
import { computed, defineAsyncComponent, onErrorCaptured, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import AppTabBar from '@/components/layout/AppTabBar.vue';
import ToastHost from '@/components/common/ToastHost.vue';
import ConfirmDialog from '@/components/common/ConfirmDialog.vue';
import SafeModeBanner from '@/components/common/SafeModeBanner.vue';
import EpisodeLeader from '@/components/player/EpisodeLeader.vue';
import { useTheme } from '@/composables/useTheme';
import { useGlobalAccent } from '@/composables/useGlobalAccent';
import { useOnlineStatus } from '@/composables/useOnlineStatus';
import { useToast } from '@/composables/useToast';
import { useEdgeBackSwipe } from '@/composables/useEdgeBackSwipe';
import { canGoBack } from '@/composables/useBackButton';
import { finishSharedCoverRewind, sharedCoverActive } from '@/composables/useSharedElement';
import { canHover } from '@/composables/useHoverUi';
import { useSettingsStore } from '@/stores/settingsStore';
import { useAchievementStore } from '@/stores/achievementStore';
import type { StoreDisposalReport } from '@/stores/storeDisposal';
import { onAppExit, setBackFallback } from '@/native/appLifecycle';
import { hasAllFilesAccess, readCookieFile } from '@/native/netdiskPlugin';
import { getAllPlatforms } from '@/services/netdiskPlatforms';
import { hasEnabledNetdiskSource } from '@/services/netdiskConfig';
import { isNative } from '@/shared/platform';
import { reminderService } from '@/services/reminderService';
import { takePlaybackCrashNotice } from '@/services/sessionRestoreService';
import { logger } from '@/shared/logger';
import type { Reminder } from '@/types';

/**
 * 根组件：
 * - `RouterView` 页面渲染（方向感知过渡动画，见 §过渡）
 * - `ToastHost`（全局轻提示宿主，uiStore 驱动）
 * - `ConfirmDialog`（全局确认框宿主，uiStore.confirm 驱动）
 * - `CommandPalette`（全局命令面板宿主，uiStore.paletteOpen 驱动；异步加载 + 仅桌面 Web 挂载，触屏不下载）
 * - 主题挂载（data-theme）与设置同步
 * - 网络状态同步（OfflineBanner 由各页读取 uiStore.isOffline）
 * - 错误边界：捕获子树未处理异常 → 可恢复错误页（NFR-R04）
 * - 底部 TabBar 仅在 `meta.requiresLayout === true` 的路由渲染
 *
 * 过渡说明：使用 `<Transition>` 包裹 RouterView，根据 route.meta.depth
 * 判断导航方向：depth 增大为前进（slide-left），depth 减小为后退（slide-right），
 * 同 depth 为 Tab 切换（fade）。不使用 mode="out-in" 以避免连续导航时
 * leave 阶段卡住导致页面停在半透明状态。
 */
const route = useRoute();
const router = useRouter();
const showTabBar = computed(() => route.meta.requiresLayout === true);

/*
 * 命令面板只在桌面 Web 用得上，且它经 UiCommand 静态引入 reka 的 Dialog + Combobox
 * （实测入口 chunk +114 KB）。静态挂在 App.vue 会把这份重依赖拖进首屏关键路径——
 * 与 `004bda2`（拆 storeDisposal 保入口体积）的方向正相反。改成异步 + 触屏门控：
 * Android 首屏既不下载也不实例化它，桌面 Web 挂载后备加载（Ctrl+K 早于加载完成时只是空操作）。
 */
const CommandPalette = defineAsyncComponent(
  () => import('@/components/common/CommandPalette.vue'),
);
const webPalette = canHover();

/*
 * 退出收口不常驻入口 chunk：静态引入 `storeDisposal` 会把 libraryStore →
 * libraryService → db 整条拉进首屏同步下载量（实测入口 chunk 128 KB，
 * `d980292` 那笔撞红包体积预算门的就是它）。挂载后备暖一次，之后
 * `onAppExit` / `onUnmounted` 走的是同步引用；没备到才退化成动态导入，
 * 那一档窗口只覆盖「冷启动后立刻离场」，此时在飞的请求与定时器随进程一起没。
 */
let disposeStores: (() => StoreDisposalReport | null) | null = null;
let disposalWarmup: Promise<void> | null = null;

function warmUpStoreDisposal(): Promise<void> {
  return (disposalWarmup ??= import('@/stores/storeDisposal')
    .then((m) => {
      disposeStores = m.runExitDisposal;
    })
    .catch((e: unknown) => {
      // 清掉已失败的 promise，否则后续每次离场都复用它、收口永远接不上
      disposalWarmup = null;
      logger.warn('退出收口模块预载失败', String((e as Error)?.message ?? e));
    }));
}

/** 与 `storeDisposal.runExitDisposal` 同名：幂等出口只有一份，这里只是「备到就同步跑，没备到就去备」 */
function runExitDisposal(): void {
  if (disposeStores) {
    disposeStores();
    return;
  }
  void warmUpStoreDisposal();
}

/** 播放页换集只更新路由参数，不重建承载全屏状态的控制器。 */
const routeViewKey = computed(() =>
  route.name === 'player'
    ? JSON.stringify([route.params.mediaId, route.query])
    : route.fullPath,
);

/**
 * 记录上一次路由的 depth，用于判断过渡方向。
 * 通过 beforeEach 在路由更新前快照来源 depth，
 * 避免 currentRoute 与 useRoute() 指向同一响应式引用导致方向判断失效（REV-01）。
 *
 * 注意守卫签名是 `(to, from)`：这里只取第二个参数，写成第一个就把目标深度
 * 当成了来源深度，toDepth 与 prevDepth 恒等 → 所有导航都退化成 fade（OPT-02 失效）。
 */
const prevDepth = ref(0);

router.beforeEach((_to, from) => {
  prevDepth.value = (from.meta.depth ?? 0) as number;
});

/** 根据 depth 变化判断过渡方向 */
const transitionName = computed(() => {
  const from = prevDepth.value;
  const toDepth = (route.meta.depth ?? 0) as number;
  // 封面共享元素转场进行中：页面位移会带着浮层封面一起跑，改用淡入
  if (sharedCoverActive.value) return 'fade';
  if (toDepth > from) return 'slide-left';
  if (toDepth < from) return 'slide-right';
  return 'fade';
});

/** 目标页进场完成：返程封面此刻才真正有地方可落（未进场时是空操作） */
function onRouteEnter(): void {
  void finishSharedCoverRewind();
}

/*
 * B-07：左边缘右滑返回。可拖的条件是「有上一页可回」——和返回键兜底共用 `canGoBack()`，
 * 两者不会出现一个能回一个不能回的分歧；Tab 之间是平级切换，所以在 Tab 上侧滑不跟手（回弹）。
 * 播放器等沉浸式页面（meta.immersive）关掉：那里的手势属于播放控制，且全屏态
 * 下横向拖动另有含义。
 */
const contentRef = ref<HTMLElement | null>(null);

const edgeBackEnabled = computed(() => {
  // `history.state.back` 不是响应式的，先读 route 建依赖，路由变化时才会重算
  if (route.meta.immersive === true) return false;
  return canGoBack(router);
});

useEdgeBackSwipe({ surface: contentRef, enabled: edgeBackEnabled });

const fatal = ref<Error | null>(null);

const theme = useTheme();
const settings = useSettingsStore();
const achievements = useAchievementStore();
const toast = useToast();
useOnlineStatus();
/**
 * X8：海报主色 → 全局强调色（设置默认关，关着时这条接线不落任何变量）。
 * 必须在 `useTheme()` 之后调用：换主题时它要按新的页面底色重算角色色，
 * 靠的是两个 watcher 的注册顺序——先有人把 `data-theme` 写下去，再有人据它派生。
 */
useGlobalAccent();

/**
 * F2：离开播放页（player → 非 player）时复位连看会话。
 * 逐集切换是 player → player，不触发复位，连看计数得以跨集累积。
 */
router.afterEach((to, from) => {
  if (from.name === 'player' && to.name !== 'player') {
    achievements.resetBingeSession();
  }
});

/** REV-10：提醒自动对账的清理函数（卸载时调用，避免监听泄漏） */
let stopReminderAutoReconcile: (() => void) | null = null;
/** 「应用正在退场」的订阅摘除函数（HM-03B 复验：收口在原生退出路径上也要真跑到） */
let stopExitDisposalListener: (() => void) | null = null;

/**
 * P2-11：同一条提醒可能被回调两次——`reconcile` 到点判定与原生 `localNotificationReceived`
 * 互不知晓（系统通知已由 P1-04 撤销，剩下的只是页内提示视觉重复）。按提醒身份去重，
 * 60s 窗口后释放，避免长跑进程里 Map 无限增长。
 */
const firedToastKeys = new Map<string, number>();
const FIRED_TOAST_DEDUPE_MS = 60_000;

/** 到点提醒的页内提示（Web/前台降级路径） */
function showReminderToasts(reminders: Reminder[]): void {
  if (reminders.length === 0) return;
  const now = Date.now();
  for (const [key, at] of firedToastKeys) {
    if (now - at > FIRED_TOAST_DEDUPE_MS) firedToastKeys.delete(key);
  }
  const fresh = reminders.filter((item) => {
    // 历史记录可能没有 nativeId，退回提醒 id 作去重键
    const key = String(item.nativeId || item.id);
    if (firedToastKeys.has(key)) return false;
    firedToastKeys.set(key, now);
    return true;
  });
  if (fresh.length === 0) return;
  if (fresh.length === 1) {
    const item = fresh[0]!;
    toast.info(`${item.channelName} · ${item.programmeTitle} 即将开始`);
    return;
  }
  const head = fresh
    .slice(0, 2)
    .map((item) => `${item.channelName} · ${item.programmeTitle}`)
    .join('；');
  toast.info(`${fresh.length} 个节目即将开始：${head}${fresh.length > 2 ? ' 等' : ''}`);
}

onMounted(async () => {
  /*
   * 返回键全局兜底（v1.9/RET-01 修正 + Q1 方案 A 的栈底口径）：
   * 页面监听器（播放器全屏、弹层）都没消费时，按 `canGoBack()` 决定去留——
   * 有来时页就回退到来时页；无历史却停在二级页（冷启动恢复）回首页；
   * 一级 Tab 页之间不回退，返回 false 让原生层退出 App。
   */
  setBackFallback(() => {
    if (canGoBack(router)) {
      router.back();
      return true;
    }
    if (router.currentRoute.value.meta.requiresLayout !== true) {
      void router.replace('/');
      return true;
    }
    return false;
  });

  /*
   * HM-03B 复验：收口不能只挂在 `onUnmounted` 上。Android 退出走 activity finish，根组件
   * 从不卸载（2026-12-10 真机实测三种离场 `已收口` 命中 0 条），所以另订一次「应用正在退场」，
   * 与下面的卸载钩子共用幂等出口。
   */
  stopExitDisposalListener = onAppExit(() => {
    runExitDisposal();
  });
  // 备暖：离场那一刻不给任何 await 的机会，先取到手上面的调用才是同步的
  void warmUpStoreDisposal();

  try {
    if (!settings.ready) await settings.load();
    theme.setMode(settings.settings?.theme ?? 'dark');
  } catch {
    /* 设置读取失败不阻塞启动；各页会单独展示错误态 */
  }

  /*
   * P0-1④：同一集连着崩过两次时，冷启动被改停在详情页。这一下是"App 自己改了落点"，
   * 不说原因用户只会以为它坏了——提示一次性消费，判定点在 `planRestore`，这里只负责说。
   */
  const crashNotice = takePlaybackCrashNotice();
  if (crashNotice) {
    toast.info(`上次播放异常退出（这一集已连续 ${crashNotice.count} 次），先停在详情页，可换条线路再播`, 6000);
  }

  /*
   * FIX-C / F8：缺少「所有文件访问」权限时的一次性提醒。
   *
   * 两条判据分开措辞，各说各能证实的事：
   * - cookie 真读到了内容：只在权限曾被授予、后来被回收时成立；
   * - 权限缺失时 cookie 必然读不到（`readCookieFile` 静默返回 exists:false），
   *   所以「从没授权」这一档只能靠已入库的源配置兜底——否则最需要提醒的那次启动恰好什么都看不到。
   */
  try {
    if (!(await hasAllFilesAccess())) {
      let guidance: string | null = null;
      for (const p of getAllPlatforms()) {
        const cookie = await readCookieFile(p.key);
        if (cookie.exists && cookie.content) {
          guidance = '检测到网盘 Cookie 文件，但缺少「所有文件访问」权限，播放将失败。请前往 网盘账号 页授权。';
          break;
        }
      }
      if (!guidance && isNative() && (await hasEnabledNetdiskSource())) {
        guidance = '已启用网盘类视频源，但缺少「所有文件访问」权限，网盘 Cookie 无法读取、播放会失败。请前往 网盘账号 页授权。';
      }
      if (guidance) toast.error(guidance);
    }
  } catch {
    // 自检失败不阻塞启动
  }

  /*
   * REV-10：提醒自动对账（启动即对账 + 回前台再对账 + 订阅原生通知）。
   * 返回值必须保存并在卸载时调用，否则监听器会随 HMR/重建累积泄漏。
   */
  try {
    stopReminderAutoReconcile = reminderService.startAutoReconcile(showReminderToasts);
  } catch (error) {
    stopReminderAutoReconcile = null;
    logger.warn('提醒自动对账启动失败', error);
  }
});

onUnmounted(() => {
  stopExitDisposalListener?.();
  stopExitDisposalListener = null;
  stopReminderAutoReconcile?.();
  stopReminderAutoReconcile = null;
  firedToastKeys.clear();
  /*
   * HM-03A / PL-04 批次 E：库/搜索/下载/历史/收藏/设置/源/缓存的在飞请求、订阅与定时器
   * 在应用根部一起收口。以前这里只调 `library.$dispose()`，其余 6 份契约写完就没履行过；
   * 登记表与逐个隔离都在 `storeDisposal`，新增带 `$dispose` 的 store 只需加一行。
   * 走 `runExitDisposal()` 而不是 `disposeAllStores()`：退场通知那条路可能已经收过口了。
   */
  runExitDisposal();
});

watch(
  () => settings.settings?.theme,
  (mode) => {
    if (mode) theme.setMode(mode);
  },
);

onErrorCaptured((err) => {
  fatal.value = err instanceof Error ? err : new Error(String(err));
  // 返回 false：阻止继续冒泡到 window.onerror，由本组件展示兜底页
  return false;
});

function recover(): void {
  fatal.value = null;
}
</script>

<template>
  <div class="app-root">
    <div v-if="fatal" class="app-fatal" role="alert">
      <h1 class="page-title">页面出错了</h1>
      <p class="text-secondary">
        可能是数据读取或渲染异常。你可以重试；若反复出现，请返回首页或重启 App。
      </p>
      <pre class="app-fatal__detail">{{ fatal.message }}</pre>
      <div class="app-fatal__actions">
        <button class="app-fatal__btn app-fatal__btn--primary" type="button" @click="recover">
          重试
        </button>
        <RouterLink class="app-fatal__btn" to="/" @click="recover">返回首页</RouterLink>
      </div>
    </div>

    <template v-else>
      <SafeModeBanner />
      <!-- 底部 TabBar 为 fixed，由外壳统一预留空间，页面无需各自处理 -->
      <div ref="contentRef" class="app-content" :class="{ 'app-content--tabbar': showTabBar }">
        <RouterView v-slot="{ Component }">
          <Transition :name="transitionName" @after-enter="onRouteEnter">
            <!-- 首页 KeepAlive（P0-4）：回 tab 不重闪骨架、不重新全量拉取；
                 搜索页 KeepAlive（CHG-28）：从详情/播放返回时保留关键词与结果，
                 不再因组件重建退回历史页（store 数据本身一直在，缺的是视图状态）；
                 媒体库 KeepAlive：返回时列表与滚动位置原样保留，转场期间不重排、不重解码封面；
                 其余页面进出 Player/Detail 等重资源页，保持即用即毁 -->
            <KeepAlive :include="['HomeView', 'SearchView', 'LibraryView']">
              <component :is="Component" :key="routeViewKey" class="route-view" />
            </KeepAlive>
          </Transition>
        </RouterView>
      </div>

      <AppTabBar v-if="showTabBar" />

      <!-- G-A06：换集过片幕布（装饰层，状态在模块级，触发端是 PlayerView 的选集入口） -->
      <EpisodeLeader />

      <ToastHost />
      <ConfirmDialog />
      <CommandPalette v-if="webPalette" />
    </template>
  </div>
</template>

<style scoped>
.app-root {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background-color: var(--color-bg-base);
}

/* 内容容器：为 fixed 的 TabBar 预留高度，避免内容被遮挡 */
.app-content {
  /* 转场时旧页要绝对定位叠在新页之上（见 transitions.css），需要这个定位上下文；
     它同时也是 B-07 边缘拖动的位移载体 */
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

/* 边缘返回拖动中：左缘一道投影，让浮起的那层和底下的背景分得开 */
.app-content.edge-drag {
  box-shadow: -14px 0 26px rgba(0, 0, 0, 0.45);
}

.app-content--tabbar {
  /* 底部避让由各 Tab 页滚动容器负责（--layout-tabbar-safe），此处不再叠加 */
  padding-bottom: 0;
}

/* 进入动画定义在 global.css 的 .route-view（两处同步，二选一改） */

.app-fatal {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: auto;
  max-width: var(--layout-content-max-width);
  padding: var(--space-6);
  text-align: center;
}

.app-fatal__detail {
  max-height: 160px;
  overflow: auto;
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  text-align: left;
  white-space: pre-wrap;
  word-break: break-word;
}

.app-fatal__actions {
  display: flex;
  justify-content: center;
  gap: var(--space-3);
}

.app-fatal__btn {
  min-height: 44px;
  padding: 0 var(--space-5);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  border: var(--border-strong);
  color: var(--color-text-primary);
  font: var(--text-button-sm);
  background-color: var(--color-bg-surface);
  transition: var(--transition-color);
}

.app-fatal__btn--primary {
  background-color: var(--color-brand);
  border-color: transparent;
  color: var(--color-text-on-brand);
  font: var(--text-button);
}
</style>
