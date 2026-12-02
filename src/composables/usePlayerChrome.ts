/**
 * 播放器 HUD 外壳：面板开关登记、长按手势帮助、非常态层判定、横屏屏幕锁、进度条胶片预览。
 *
 * B3（第二批②）从 `PlayerView.vue` 整段搬出，行为与拆前逐行一致：
 * - **面板登记**：`speedOpen` 一类浮层散在视图里时，「任一浮层打开就不收控制条」这条
 *   契约只能靠那个 `watch` 的依赖数组手工维护——加一个面板忘了登记，控制条就会在
 *   面板还开着时消失。开关集中在这里，视图只解构使用，数组不再是外部知识；
 * - **非常态层的单一开关**（设计规范 ⑦）：`chromeState` 同时被加载/缓冲/错误三层与
 *   抽屉守卫（`openDrawer`）消费，判定顺序必须只有一份；
 * - **屏幕锁**（B4）：锁屏要吃掉浮层与焦点，它和 `drawerOpen` / `closeGestureHelp` /
 *   `setControlsVisible` 是一套动作，拆开就会各锁各的。
 *
 * 边界与第一批一致：视图自持的响应式状态（`loadError` / `pageLoading` / `currentPlayback`）
 * 按 getter 注入，本模块不认识 `PlayerView`；store（播放器 / UI）按既有写法直接取。
 * 键盘与滚轮分发、PiP、内嵌轨道留给视图——它们是「把动作落到本页控制上」的装配层。
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

import type { PlaybackSource } from '@/types';
import type { DrawerTab } from '@/player/types';
import {
  canShowGestureHelp,
  markGestureHelpShown,
} from '@/player/gestureHelpPolicy';
import { usePlayerStore } from '@/stores/playerStore';
import { useUiStore } from '@/stores/uiStore';
import {
  useSeekThumbnails,
  type SeekThumbnails,
} from '@/composables/useSeekThumbnails';

export interface PlayerChromeDeps {
  /** 详情/解析链路的失败文案（与播放器自身错误分开的第二条路） */
  loadError: () => string | null;
  /** 详情页还在加载：这段时间不认定「错误层该出现了」 */
  pageLoading: () => boolean;
  /** 最近一次解析出的播放源，胶片预览只认它的本地路径 */
  playback: () => PlaybackSource | null;
  /** 松手提交定位（视图侧的 seek，带本页的进度写回） */
  seek: (sec: number) => void;
  /** 浮层打开期间让控制条停止自动隐藏（与倍速/音量弹层同一套契约） */
  pauseAutoHide: () => void;
  /** 控制条显隐的唯一真相（控制器那份本地 ref，不是 store 里的镜像） */
  controlsVisible: () => boolean;
  /** 锁屏/解锁直接接管控制条显隐 */
  setControlsVisible: (visible: boolean) => void;
}

export interface PlayerChrome {
  speedOpen: Ref<boolean>;
  subtitleOpen: Ref<boolean>;
  /** EXT-07：内嵌字幕轨 / 音轨菜单（与原「字幕」面板相互独立） */
  subtitleTrackOpen: Ref<boolean>;
  audioTrackOpen: Ref<boolean>;
  qualityOpen: Ref<boolean>;
  displayModeOpen: Ref<boolean>;
  /** ⑤' 播放面板抽屉：选集 / 线路 / 音画 / 更多四页签共用一个容器 */
  drawerOpen: Ref<boolean>;
  drawerTab: Ref<DrawerTab>;
  openDrawer(tab: DrawerTab): void;
  sleepOpen: Ref<boolean>;
  pickerOpen: Ref<boolean>;
  /** OPT-10：手势帮助浮层 */
  gestureHelpVisible: Ref<boolean>;
  gestureHelpEnabled: ComputedRef<boolean>;
  maybeShowGestureHelp(): void;
  showGestureHelp(): void;
  closeGestureHelp(): void;
  immersive: ComputedRef<boolean>;
  chromeState: ComputedRef<
    'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'error'
  >;
  screenLocked: Ref<boolean>;
  toggleScreenLock(): void;
  chromeVisible: ComputedRef<boolean>;
  /** A-03：叠在主画面上的目标画面 */
  seekPreviewUrl: Ref<string | null>;
  /** 进度条上的胶片 */
  seekFilm: SeekThumbnails['slots'];
  seekCells: ComputedRef<number>;
  clearSeekPreview(): void;
  onSeekPreview(sec: number): void;
  onSeekCommit(sec: number): void;
}

/**
 * 松手后主画面预览的最长保持时间。
 *
 * 引擎定位通常远快于这个值，到位即撤（见 `install` 里的 watch）；上限只是兜底——
 * 万一 seek 失败或被更长的加载挡住，不能让一张静态帧永远盖在画面上。
 */
const SEEK_PREVIEW_MAX_HOLD_MS = 1200;

export function usePlayerChrome(deps: PlayerChromeDeps): PlayerChrome {
  const player = usePlayerStore();
  const ui = useUiStore();

  /* ---------- 面板 ---------- */
  const speedOpen = ref(false);
  const subtitleOpen = ref(false);
  // EXT-07：内嵌字幕轨 / 音轨菜单（与原「字幕」面板相互独立）
  const subtitleTrackOpen = ref(false);
  const audioTrackOpen = ref(false);
  const qualityOpen = ref(false);
  const displayModeOpen = ref(false);
  /**
   * ⑤' 播放面板抽屉：选集 / 线路 / 音画 / 更多四页签共用一个容器，
   * 取代原来四个各开各的 BottomSheet（关闭路径与遮罩只剩一份）。
   */
  const drawerOpen = ref(false);
  const drawerTab = ref<DrawerTab>('ep');
  /** 同一页签再点一次即收起（顶栏 chip、底栏按钮与 fold 磁贴都走这里） */
  function openDrawer(tab: DrawerTab): void {
    // 错误层(37)压在抽屉(30)上面，此时打开等于摆一个点不动的面板（连它的关闭键都在遮罩下）
    if (chromeState.value === 'error') return;
    if (drawerOpen.value && drawerTab.value === tab) {
      drawerOpen.value = false;
      return;
    }
    drawerTab.value = tab;
    drawerOpen.value = true;
  }
  const sleepOpen = ref(false);
  const pickerOpen = ref(false);
  // OPT-10：手势帮助浮层
  const gestureHelpVisible = ref(false);

  /**
   * 长按升级成帮助的资格：播放中的长按归倍速手势，只有非播放态才允许按住不动呼出帮助。
   * 是否真的弹出还要过 `gestureHelpPolicy` 的会话/冷却判定（见 `maybeShowGestureHelp`）。
   */
  const gestureHelpEnabled = computed(() => !player.playing);

  /** 长按自动触发：受策略约束，同一个会话内不重复弹。 */
  function maybeShowGestureHelp(): void {
    if (!canShowGestureHelp()) return;
    markGestureHelpShown();
    gestureHelpVisible.value = true;
  }

  /** 主动触发（「更多 → 手势说明」）：用户要找它，就不设门槛。 */
  function showGestureHelp(): void {
    gestureHelpVisible.value = true;
  }

  function closeGestureHelp(): void {
    gestureHelpVisible.value = false;
  }

  /** P1-3：任一面板打开时暂停控制条自动隐藏 */
  watch(
    () => [
      speedOpen.value,
      subtitleOpen.value,
      subtitleTrackOpen.value,
      audioTrackOpen.value,
      qualityOpen.value,
      displayModeOpen.value,
      drawerOpen.value,
      pickerOpen.value,
      gestureHelpVisible.value,
    ],
    (states) => {
      if (states.some(Boolean)) {
        deps.pauseAutoHide();
      }
    },
  );

  // 退出全屏时收起沉浸态轨道菜单，避免面板残留到竖屏
  watch(
    () => player.fullscreen,
    (fullscreen) => {
      if (!fullscreen) {
        audioTrackOpen.value = false;
        subtitleTrackOpen.value = false;
      }
    },
  );

  /* ---------- A-03 进度条胶片预览 ---------- */

  const seekThumbs = useSeekThumbnails(
    () => deps.playback(),
    () => player.duration,
  );

  /** 叠在主画面上的目标画面：拖动中跟随手指，松手后留到引擎真的到位再撤 */
  const seekPreviewUrl = ref<string | null>(null);
  /** 进度条上的胶片（模板里直接用，顶层 ref 会自动解包） */
  const seekFilm = seekThumbs.slots;
  /**
   * G-A03：刻度格数就用胶片格数——同一套分段，画出来的齿和胶片对得上。
   * 在线源一帧都取不到，格数给 0 就是不画假刻度，只保留片头/片尾吸附。
   */
  const seekCells = computed(() =>
    seekThumbs.enabled.value ? seekThumbs.count : 0,
  );
  /** 松手后的收口锚点：null 表示当前还在拖，不做到位判断 */
  let previewHoldSec: number | null = null;
  let previewHoldTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSeekPreview(): void {
    if (previewHoldTimer !== null) {
      clearTimeout(previewHoldTimer);
      previewHoldTimer = null;
    }
    previewHoldSec = null;
    seekPreviewUrl.value = null;
  }

  /** 拖动过程中：整条胶片后台补齐，主画面切到手指所在格 */
  function onSeekPreview(sec: number): void {
    seekThumbs.prepare();
    player.patch({ currentTime: sec });
    const url = seekThumbs.frameAt(sec);
    // 取不到就不动：留旧帧只是稍晚一点，撤掉图层会直接露出正在定位的黑画面
    if (url !== null) {
      if (previewHoldTimer !== null) {
        clearTimeout(previewHoldTimer);
        previewHoldTimer = null;
      }
      previewHoldSec = null;
      seekPreviewUrl.value = url;
    }
  }

  /** 松手提交：真正 seek，并把预览层多留一会儿，避免"闪一下黑" */
  function onSeekCommit(sec: number): void {
    deps.seek(sec);
    if (seekPreviewUrl.value === null) return;
    previewHoldSec = sec;
    if (previewHoldTimer !== null) clearTimeout(previewHoldTimer);
    previewHoldTimer = setTimeout(clearSeekPreview, SEEK_PREVIEW_MAX_HOLD_MS);
  }

  watch(
    () => player.currentTime,
    (sec) => {
      if (previewHoldSec === null) return;
      // 引擎报回的位置进入目标 ±2s，说明画面已经对了
      if (Math.abs(sec - previewHoldSec) <= 2) clearSeekPreview();
    },
  );

  /* ---------- 沉浸态 ---------- */
  const immersive = computed(() => player.fullscreen);

  /* ---------- 非常态层的单一开关（设计规范 ⑦） ----------
   * 加载 / 缓冲 / 错误三层的显隐只看这一枚属性，各层不再自带背景与 z-index。
   * 判定顺序与原挂载条件保持一致，避免出现「面板挂着但压暗没铺上」的双口径。 */
  const chromeState = computed<
    'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'error'
  >(() => {
    if (player.error && !deps.pageLoading()) return 'error';
    if (deps.loadError()) return 'error';
    if (deps.pageLoading()) return 'loading';
    if (player.loading || player.waiting) return 'buffering';
    if (player.playing) return 'playing';
    return 'paused';
  });

  /* 进错误态先收掉抽屉：错误层挂在壳层且压在抽屉上面（37 > 30），留着抽屉就等于留一块
     看得见、点不动的死面板。与 toggleScreenLock 里那句「锁屏必须关抽屉」同理。 */
  watch(
    () => chromeState.value === 'error',
    (showing) => {
      if (showing) drawerOpen.value = false;
    },
  );

  /* ---------- B4：横屏屏幕锁（防误触） ---------- */
  const screenLocked = ref(false);

  function toggleScreenLock(): void {
    screenLocked.value = !screenLocked.value;
    if (screenLocked.value) {
      // 锁屏会吃掉画面上的所有交互层，浮层必须真关掉而不是被隐藏，否则解锁后它又冒出来
      closeGestureHelp();
      // 抽屉在层级上高于锁屏层（30 > 20），不关掉就等于「锁了但还能换集换线路」
      drawerOpen.value = false;
      deps.setControlsVisible(false);
      // inert 只挡后续聚焦，已经落在信息区里的焦点要主动撤掉
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('.pl-fold'))
        active.blur();
      ui.toast('已锁定屏幕，轻点画面显示解锁键', 'info', 2600);
    } else {
      deps.setControlsVisible(true);
    }
  }

  // 退出全屏必须自动解锁，否则竖屏下控件全被吃掉，页面等于废了
  watch(immersive, (on) => {
    if (!on && screenLocked.value) {
      screenLocked.value = false;
      deps.setControlsVisible(true);
    }
  });

  /**
   * 控制条的唯一可见口径：`data-chrome` 与 `PlayerControls :visible` 都只认它。
   * 只看 `controlsVisible` 会漏——播完/被远端暂停时自动隐藏不生效，锁屏下控制条又冒出来。
   */
  const chromeVisible = computed(
    () => deps.controlsVisible() && !screenLocked.value,
  );

  return {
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
  };
}
