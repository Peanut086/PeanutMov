/**
 * 播放页的键盘与滚轮分发（设计规范 ⑨：14 档按键 + Shift 组合 + 数字键）。
 *
 * B3（第三批②）从 `PlayerView.vue` 整段搬出，行为与拆前逐行一致。这一段的形状是
 * 「纯函数解析 + 装配层执行」：按键 → 动作的对照表在 `player/keyboardActions`（可单测逐档
 * 覆盖），X4 之后这张表用户可改，本模块只负责把设置里那份递进去，自己不认任何具体键名；
 * 这里只做两件事——把监听挂对地方、把动作交给本页已有的控制入口。搬进 composable
 * 是为了让**监听的生命周期只有一处**：
 * - `keydown` 挂在 `window`、`wheel` 挂在画面节点，两者必须配对加/撤，否则离开播放页后
 *   全局按键还会驱动已经销毁的播放器；
 * - 画面节点是模板 ref，**留在视图里按 getter 注入**（`stageEl`）。把 ref 本身搬进
 *   composable 会让监听挂到一个永远没渲染过的节点上，滚轮调音量当场失效且不报错。
 *
 * 音量/亮度/全屏等落点全部由视图注入：本模块不认识 `PlayerView`，也不自己碰控制器。
 */
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

import { BRIGHTNESS_MAX } from '@/player/brightness';
import { WHEEL_VOLUME_STEP, resolveKeyAction, type ShortcutMap } from '@/player/keyboardActions';
import { shouldIgnoreShortcut } from '@/player/shortcutGuard';
import type { DrawerTab } from '@/player/types';
import { usePlayerStore } from '@/stores/playerStore';

export interface PlayerKeyWheelDeps {
  /** 画面节点（模板 ref 留在视图，见文件头的理由） */
  stageEl: () => HTMLElement | null;
  /** `settings.player.seekStepSec`（稿上缺省 10s） */
  seekStepSec: () => number;
  /** 锁屏时除 Escape 外一律不吃键（`resolveKeyAction` 里判定，这里只给状态） */
  screenLocked: Ref<boolean>;
  drawerOpen: Ref<boolean>;
  openDrawer: (tab: DrawerTab) => void;
  toggleScreenLock: () => void;
  gestureHelpVisible: Ref<boolean>;
  showGestureHelp: () => void;
  closeGestureHelp: () => void;
  /** 任何一次键盘操作都要让控制条回来并重新计时 */
  nudgeControls: () => void;
  togglePlay: () => Promise<void>;
  seek: (sec: number) => void;
  setVolume: (value: number) => void;
  setBrightness: (value: number) => void;
  toggleFullscreen: () => Promise<void>;
  exitFullscreen: () => Promise<void>;
  /** 字幕切轨（来自 `usePlayerTracks`，与面板同一条落点） */
  toggleSubtitle: () => Promise<void>;
  toggleDanmaku: () => Promise<void>;
  /** PiP 中不吃滚轮：小窗里没有页面可滚，且音量该归系统 */
  pipActive: () => boolean;
  /**
   * X4 自定义键位（稀疏表，缺的格用出厂值）。可选是有意的：识别层拿到 `undefined`
   * 就是出厂映射，本仓库里那些没接设置页的调用方与用例因此不必跟着补一个空参数。
   */
  shortcuts?: () => Partial<ShortcutMap> | undefined;
}

export interface PlayerKeyWheel {
  /**
   * 键盘驱动标记：置真时给进度条轨道补一层内描边焦点环（稿 `[data-keynav]`），
   * 鼠标点过画面后立刻收回去——键盘焦点环不该在触屏操作中常驻。
   */
  keyNav: Ref<boolean>;
}

/**
 * 按键 → 动作的对照表在 `player/keyboardActions`（纯函数，可单测逐档覆盖），
 * 这里只负责把动作落到真实控制上；未命中的键不 preventDefault，还给浏览器与无障碍。
 */
export function usePlayerKeyWheel(deps: PlayerKeyWheelDeps): PlayerKeyWheel {
  const player = usePlayerStore();

  const keyNav = ref(false);
  /** `M` 静音前的音量档，再按一次用它还原（稿默认 60） */
  let volumeBeforeMute = 0;

  function onKeydown(ev: KeyboardEvent): void {
    // 带上 key：抽屉打开时焦点在面板内，一般按键要让位，但 Escape 必须能关抽屉/退全屏
    if (shouldIgnoreShortcut(ev.target, ev.key)) return;
    const action = resolveKeyAction(ev, {
      seekStep: deps.seekStepSec(),
      locked: deps.screenLocked.value,
      shortcuts: deps.shortcuts?.(),
    });
    if (!action) return;
    keyNav.value = true;
    ev.preventDefault();
    // Escape 是锁屏时的唯一逃生口，且不接管自动隐藏计时，故先于其它动作返回
    if (action.kind === 'escape') {
      if (deps.gestureHelpVisible.value) deps.closeGestureHelp();
      else if (deps.drawerOpen.value) deps.drawerOpen.value = false;
      else if (player.fullscreen) void deps.exitFullscreen();
      return;
    }
    deps.nudgeControls();
    switch (action.kind) {
      case 'play':
        void deps.togglePlay();
        return;
      case 'seek':
      case 'frame':
        // 方向键步长跟用户设置，j/l 是稿上固定的 10s，,/. 是一帧
        deps.seek(player.currentTime + action.delta);
        return;
      case 'volume': {
        // 与手势同一条落点（onGesture 统一处理 HUD、系统/应用音量、记忆）
        const next = Math.min(100, Math.max(0, player.volume + action.delta));
        deps.setVolume(next);
        return;
      }
      case 'brightness':
        deps.setBrightness(
          Math.min(BRIGHTNESS_MAX, Math.max(0, player.brightness + action.delta)),
        );
        return;
      case 'mute':
        toggleMute();
        return;
      case 'percent':
        // 数字键 = 百分比定位（0→开头、9→九成处），比逐帧拖进度条快
        if (player.seekable) deps.seek(player.duration * (action.tenths / 10));
        return;
      case 'fullscreen':
        void deps.toggleFullscreen();
        return;
      case 'subtitle':
        void deps.toggleSubtitle();
        return;
      case 'danmaku':
        void deps.toggleDanmaku();
        return;
      case 'drawer':
        if (deps.drawerOpen.value) deps.drawerOpen.value = false;
        else deps.openDrawer('ep');
        return;
      case 'lock':
        deps.toggleScreenLock();
        return;
      case 'help':
        if (deps.gestureHelpVisible.value) deps.closeGestureHelp();
        else deps.showGestureHelp();
        return;
    }
  }

  /** `M`：音量归零但记住原档，再按一次还原；没有原档（本来就是 0）时给稿上的 60 */
  function toggleMute(): void {
    if (player.volume > 0) {
      volumeBeforeMute = player.volume;
      deps.setVolume(0);
      return;
    }
    deps.setVolume(volumeBeforeMute > 0 ? volumeBeforeMute : 60);
  }

  /** 滚轮调音量（稿：画面上一格 ±4）；锁屏与 PiP 下不接，且必须非被动才能吃掉页面滚动 */
  function onWheel(ev: WheelEvent): void {
    if (deps.screenLocked.value || deps.pipActive()) return;
    if (shouldIgnoreShortcut(ev.target)) return;
    ev.preventDefault();
    const delta = ev.deltaY < 0 ? WHEEL_VOLUME_STEP : -WHEEL_VOLUME_STEP;
    deps.setVolume(Math.min(100, Math.max(0, player.volume + delta)));
    deps.nudgeControls();
  }

  onMounted(() => {
    window.addEventListener('keydown', onKeydown);
    deps.stageEl()?.addEventListener('wheel', onWheel, { passive: false });
  });

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown);
    deps.stageEl()?.removeEventListener('wheel', onWheel);
  });

  return { keyNav };
}
