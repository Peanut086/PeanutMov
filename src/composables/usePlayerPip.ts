/**
 * 画中画（OPT-06 / EXT-07）：原生 Activity PiP 与浏览器 Web PiP 的双路状态机。
 *
 * B3（第三批③）从 `PlayerView.vue` 整段搬出，行为与拆前逐行一致。这块最值得单独成模块的是
 * **生命周期只该有一份**：拆前 `initPip` 的监听/轮询清理散在视图末尾那个 `onBeforeUnmount`
 * 里（与轨道订阅挤在同一个钩子），引擎切换又会重入 `initPip`——两处配对一旦漏一处，
 * 就留下一个 1.5s 的 `setInterval` 或一个还在改控制条显隐的 `visibilitychange` 监听。
 * 搬进 composable 后，注册与撤销都在同一对钩子里，视图只解构三个状态与一个动作。
 *
 * 两条通道互不相同，判定必须留在一处：
 * - 原生（ExoPlayer）：`MainActivity` 进出 PiP 没有事件桥可监听（Activity 不在本次可改
 *   范围），只能轮询插件 `isNativePipActive()`，且 Android 没有主动退出 PiP 的 API；
 * - WebView：`pipService` 有 enter/exit/listen，离开页面要主动退出，否则浮窗残留。
 *
 * 边界与前几批一致：控制器与设置项按 getter 注入，控制条显隐传 ref（PiP 进出要直接写它），
 * 本模块不认识 `PlayerView`。
 */
import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import type { PlayerController } from '@/player/PlayerController';
import { toErrorShape } from '@/shared/errors';
import { onAppStateChange } from '@/native/appLifecycle';
import { pipService } from '@/native/pipService';
import { usePlayerStore } from '@/stores/playerStore';
import { useToast } from '@/composables/useToast';

export interface PlayerPipDeps {
  /** 播放控制器（原生 PiP 的三个插件调用都走它） */
  controller: () => PlayerController | null;
  /** 控制条显隐的唯一真相：进出小窗要直接改它 */
  controlsVisible: Ref<boolean>;
  setControlsVisible: (visible: boolean) => void;
  /** 后台暂停标记（原生 PiP 下 WebView 会收到 hidden，小窗里必须继续播） */
  backgroundPaused: Ref<boolean>;
  /** 撤掉「回前台续播」提示 */
  resumeFromBackground: () => void;
  /** `settings.player.pipAutoEnter`：切到后台时是否自动进小窗 */
  pipAutoEnter: () => boolean;
}

export interface PlayerPip {
  pipSupported: Ref<boolean>;
  pipActive: Ref<boolean>;
  /** true = 原生 Activity PiP（ExoPlayer 引擎）；false = 浏览器 Web PiP（<video>） */
  pipNative: Ref<boolean>;
  togglePip(): Promise<void>;
}

/**
 * 原生 PiP 状态轮询间隔。
 *
 * Activity 进出 PiP 没有事件桥可监听（MainActivity 不在本次可改范围），
 * 只能轮询插件 `isPipActive()`；1.5s 足够跟上用户操作且开销可忽略。
 */
const PIP_POLL_MS = 1500;

export function usePlayerPip(deps: PlayerPipDeps): PlayerPip {
  const player = usePlayerStore();
  const toast = useToast();

  const pipSupported = ref(false);
  const pipActive = ref(false);
  const pipNative = ref(false);
  let pipCleanup: (() => void) | null = null;
  let pipPollTimer: ReturnType<typeof setInterval> | null = null;
  let detachAppState: (() => void) | null = null;

  function stopPipPolling(): void {
    if (pipPollTimer !== null) clearInterval(pipPollTimer);
    pipPollTimer = null;
  }

  /** 同步原生 PiP 激活态：进入隐藏 DOM UI，退出恢复 UI 并停止轮询 */
  function syncNativePipActive(active: boolean): void {
    if (active === pipActive.value) return;
    pipActive.value = active;
    if (active) {
      deps.setControlsVisible(false);
      return;
    }
    deps.setControlsVisible(true);
    stopPipPolling();
  }

  function startPipPolling(): void {
    if (pipPollTimer !== null) return;
    pipPollTimer = setInterval(() => {
      void (async () => {
        const active =
          (await deps.controller()?.isNativePipActive()) ?? false;
        syncNativePipActive(active);
      })();
    }, PIP_POLL_MS);
  }

  /** 探测 PiP 能力并注册事件监听（引擎切换后重新探测） */
  async function initPip(): Promise<void> {
    // 引擎切换会重入：先拆上一轮监听/轮询
    pipCleanup?.();
    pipCleanup = null;
    pipActive.value = false;
    stopPipPolling();

    if (player.engineKind === 'native') {
      pipNative.value = true;
      try {
        pipSupported.value =
          (await deps.controller()?.isNativePipSupported()) ?? false;
      } catch {
        pipSupported.value = false;
      }
      return;
    }

    pipNative.value = false;
    try {
      pipSupported.value = await pipService.isSupported();
    } catch {
      pipSupported.value = false;
    }
    if (!pipSupported.value) return;
    pipCleanup = pipService.listen({
      onEnter: () => {
        pipActive.value = true;
        // 进入 PiP 时隐藏控制条，避免小窗内显示多余 UI
        if (deps.controlsVisible.value) deps.controlsVisible.value = false;
      },
      onLeave: () => {
        pipActive.value = false;
        // 退出 PiP 时恢复控制条可见性（让用户能继续操作）
        deps.controlsVisible.value = true;
      },
      onError: () => {
        pipActive.value = false;
      },
    });
  }

  // 引擎切换（含原生→WebView 回退）时重新判定 PiP 通道
  watch(
    () => player.engineKind,
    () => void initPip(),
  );

  /**
   * 原生 PiP 下 WebView 会收到 hidden → composable 会暂停播放并挂「回前台续播」提示。
   * 小窗里必须继续播：一旦发现「PiP 中 + 被后台暂停」立即恢复。
   */
  watch(deps.backgroundPaused, (paused) => {
    if (!paused || !pipActive.value) return;
    deps.resumeFromBackground();
    void deps.controller()?.play();
    deps.setControlsVisible(false);
  });

  async function togglePip(): Promise<void> {
    if (pipNative.value) {
      if (pipActive.value) {
        // Android 没有主动退出 PiP 的 API：引导用户操作小窗
        toast.info('在画中画窗口里点关闭按钮或返回全屏即可退出', 2200);
        return;
      }
      try {
        await deps.controller()?.enterNativePip();
        syncNativePipActive(true);
        startPipPolling();
      } catch (e) {
        // PiP 失败不阻断播放，仅提示（部分 ROM/设置会拒绝）
        toast.info(toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
        syncNativePipActive(false);
      }
      return;
    }

    try {
      if (pipActive.value) {
        await pipService.exit();
      } else {
        await pipService.enter();
      }
    } catch (e) {
      // PiP 失败不阻断播放，仅提示
      toast.info(toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
      pipActive.value = false;
    }
  }

  /** OPT-06：页面可见性变化时自动进入 PiP（设置开启 + 正在播放 + 非全屏） */
  function onVisibilityChangeForPip(): void {
    if (!pipSupported.value || !deps.pipAutoEnter()) return;
    if (document.visibilityState !== 'hidden') return;
    if (!player.playing) return;
    if (player.fullscreen) return;
    if (pipActive.value) return;
    if (pipNative.value) {
      void deps
        .controller()
        ?.enterNativePip()
        .then(() => {
          syncNativePipActive(true);
          startPipPolling();
        })
        .catch(() => undefined);
      return;
    }
    void pipService.enter().catch(() => {
      // 自动进入失败不打扰用户
    });
  }

  onMounted(() => {
    void initPip();
    document.addEventListener('visibilitychange', onVisibilityChangeForPip);
    // 回前台时补一次原生 PiP 状态（用户在小窗里点回 App 时退出 PiP）
    detachAppState = onAppStateChange((state) => {
      if (state !== 'active' || !pipNative.value) return;
      void (async () => {
        const active =
          (await deps.controller()?.isNativePipActive()) ?? false;
        syncNativePipActive(active);
        if (active) startPipPolling();
      })();
    });
  });

  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibilityChangeForPip);
    detachAppState?.();
    detachAppState = null;
    stopPipPolling();
    pipCleanup?.();
    pipCleanup = null;
    // 离开页面时退出 PiP（避免残留浮窗；原生 PiP 随 Activity 退出自动结束）
    if (pipActive.value && !pipNative.value) {
      void pipService.exit().catch(() => undefined);
    }
  });

  return { pipSupported, pipActive, pipNative, togglePip };
}
