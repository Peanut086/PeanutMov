/**
 * 播放器组合式函数（PlayerView 的唯一状态入口）
 *
 * 把 `PlayerController` 的命令式 API 适配成 Vue 响应式状态：
 * - 控制器生命周期（创建/挂载/销毁）
 * - 事件 → playerStore 同步
 * - 手势 intent → 控制器动作 + HUD 状态
 * - 控制条自动隐藏、切集、后台暂停、进度写回
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

import type { PlaybackRate, ResizeMode, SaveProgressInput, SubtitleSettings } from '@/types';
import type { PlayerEventMap, EpisodeRef, PlayerLoadOptions, PlayerProgressIdentity } from '@/player/types';
import { PlayerController } from '@/player/PlayerController';
import type { GestureIntent } from '@/player/GestureRecognizer';
import { ProgressReporter } from '@/player/ProgressReporter';
import { AUTO_NEXT_COUNTDOWN_SEC, CONTROLS_HIDE_DELAY_MS } from '@/player/constants';
import { clampBrightness } from '@/player/brightness';
import { isCanceled, toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { usePlayerStore } from '@/stores/playerStore';
import { useUiStore } from '@/stores/uiStore';
import { useSleepTimer } from '@/composables/useSleepTimer';
import type { SubtitleCharset, SubtitleDecodeEvidence } from '@/player/subtitleCodec';
import type { SubtitleFormat, SubtitleTrack } from '@/types';
import {
  ensureSubtitlePrefsLoaded,
  isPersistable,
  prefsOf,
  setSubtitleCharsetPref,
  setSubtitleOffsetPref,
} from '@/services/subtitlePrefsService';
import { savePlaybackProgress } from '@/services/playbackProgressService';

/**
 * 亮度/音量的系统落点（由 View 注入 `deviceService` 能力——播放器层不直接 import Service，
 * 见 `PlayerController` 头部约定）。
 *
 * 整组可选：Web、测试、原生插件缺失时不注入，播放器退回「黑色遮罩 + 播放器倍率」。
 */
export interface PlayerLevelsPort {
  /** 写本窗口背光 0~100；false = 原生没接住 */
  setBrightness: (percent: number) => Promise<boolean>;
  /** 离开播放页交还背光 */
  releaseBrightness: () => Promise<void>;
  /** 写系统媒体音量 0~100，返回离散档位量化后的实际百分比；null = 没接住 */
  setVolume: (percent: number) => Promise<number | null>;
  /** 读系统媒体音量，用于手势按下时校准基准 */
  readVolume: () => Promise<number | null>;
}

export interface UsePlayerControllerOptions {
  /** 进度写回（由 View 注入历史 Store） */
  saveProgress: (input: SaveProgressInput) => Promise<unknown>;
  /** PL-01：侧车字幕内容来源；不传则字幕仍按 url fetch */
  fetchSubtitleText?: (track: SubtitleTrack, charset: SubtitleCharset | null) => Promise<{
    text: string;
    format: SubtitleFormat;
    charset?: SubtitleCharset;
    confident?: boolean;
    evidence?: SubtitleDecodeEvidence;
  }>;
  /**
   * 全屏时状态栏显隐（AC-52）：由 View 注入 `deviceService.setStatusBarVisible`。
   * 不传时播放器不做任何状态栏操作（Web/测试环境天然 no-op）。
   */
  setStatusBarVisible?: (visible: boolean) => void | Promise<void>;
  /**
   * 全屏沉浸模式（edge-to-edge）：由 View 注入原生插件代理。
   * 不传时 no-op（Web/测试环境）。
   */
  setImmersive?: (on: boolean) => void | Promise<void>;
  /**
   * 播放时保持屏幕常亮（AC-53）：由 View 注入 `deviceService.keepAwake`。
   * 不传时 no-op（Web/测试环境）。
   */
  setKeepAwake?: (on: boolean) => void | Promise<void>;
  /** 亮度/音量落到系统能力；不传（Web/测试/插件缺失）时用遮罩与播放器倍率 */
  levels?: PlayerLevelsPort;
  /** 初始字幕设置 */
  subtitle: SubtitleSettings;
  /** 默认倍速 */
  defaultRate: PlaybackRate;
  /** 自动连播 */
  autoPlayNext: boolean;
  /** P0-2：连播闸门——返回 false 时不排倒计时（换线兜底链在飞时由 View 拦下） */
  canAutoNext?: () => boolean;
  /** B2：切后台继续播放（仅原生引擎生效，由 View 从设置注入） */
  backgroundPlayback: boolean;
  /** 初始画面比例 */
  resizeMode: ResizeMode;
  /** P1-4：长按倍速 */
  longPressRate: PlaybackRate;
  /** 获取当前加载参数的上下文（用于写回 title/poster 等） */
  describe: () => {
    sourceId: string;
    mediaId: string;
    episodeId: string | null;
    episodeNumber: number | null;
    episodeTitle?: string | null;
    lineId?: string | null;
    title: string;
    posterUrl: string | null;
    totalEpisodes: number | null;
    /** REV-24：媒体快照 */
    mediaSnapshot?: SaveProgressInput['mediaSnapshot'];
  } | null;
}

export interface HudState {
  kind: 'seek' | 'volume' | 'brightness' | 'rate' | 'play' | 'pause' | null;
  value: number;
  deltaSec: number;
}

/**
 * 上一代播放页实例的销毁链（PL-04 批次 B）。
 *
 * 必须在模块级：换源/换线会让 App 按 query 重建播放页，旧页 `onBeforeUnmount` 只能把
 * 异步 `destroy()` 发出去（Vue 不等钩子里的 Promise），新页 `setup` 紧接着就跑——
 * 两代引擎因此重叠。新实例起引擎前取这条链等它落地（上限见 `PlayerController`）。
 * 换集走路由参数、不重建组件，所以重叠只发生在整页重建那几处。
 */
let priorDestroy: Promise<void> | null = null;

export function usePlayerController(options: UsePlayerControllerOptions) {
  const player = usePlayerStore();
  const ui = useUiStore();

  const controller = shallowRef<PlayerController | null>(null);
  const hud = ref<HudState>({ kind: null, value: 0, deltaSec: 0 });
  const controlsVisible = ref(true);
  const countdown = ref<number | null>(null);
  const backgroundPaused = ref(false);
  /** B2：纯音频模式（本次会话有效，不写设置） */
  const audioOnly = ref(false);
  /** B2：后台播放（初值来自设置，播放页内可临时改，由 View 决定是否写回设置） */
  const backgroundPlayback = ref(options.backgroundPlayback);
  /** B1：通知栏/锁屏请求切换到的剧集 id（与 autoNextTarget 同一消费方式） */
  const remoteEpisodeTarget = ref<string | null>(null);
  /**
   * OPT-26（P2-⑫）：播放器层报上来的在线流停滞。
   *
   * 这里只转达事实、不缓存：重新取址要动解析缓存与路由起播，那些能力都在播放页，
   * 播放器层拿不到解析服务（分层约束）。每次都是新对象，同样数值也能再触发一次。
   */
  const stallSignal = ref<{ positionSec: number; stuckMs: number; bufferedStalled: boolean | null } | null>(null);
  /** B3：睡眠定时——到点暂停，或播完本集就停住不连播 */
  const sleepTimer = useSleepTimer({
    onExpire: (choice) => {
      controller.value?.pause();
      cancelAutoNext();
      ui.toast(choice === 'episode' ? '本集播完，睡眠定时已停止播放' : '睡眠定时已到，已暂停播放', 'info', 2600);
    },
  });
  const localSubtitles = ref(options.subtitle);
  const resolvedQuality = ref<'auto' | string>('auto');
  /** 黑屏检测结果（零帧或持续近黑）；null = 正常 */
  const noVideo = ref<PlayerEventMap['novideo'] | null>(null);

  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let hudTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 进度条正在被拖动。放在这里而不是让视图层在按下时清一次计时器：拖动过程中
   * seek 会让引擎报 waiting/playing，`statechange` 跟着重新调度隐藏，视图层清掉的
   * 那一发会被补回来，控制条照样在手指还按着的时候收走。
   */
  let scrubbing = false;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  let restoreRate: PlaybackRate | null = null;
  /** P1-5：记录暂停时刻，用于长时间暂停后回退 3 秒 */
  let pausedAt: number | null = null;

  /** 记录最近一次 HUD 内容，便于合并高频事件 */
  function showHud(next: Omit<HudState, 'kind'> & { kind: HudState['kind'] }, autoHideMs = 800): void {
    hud.value = next;
    if (hudTimer !== null) clearTimeout(hudTimer);
    hudTimer = setTimeout(() => {
      hud.value = { kind: null, value: 0, deltaSec: 0 };
      hudTimer = null;
    }, autoHideMs);
  }

  function clearHud(): void {
    if (hudTimer !== null) clearTimeout(hudTimer);
    hudTimer = null;
    hud.value = { kind: null, value: 0, deltaSec: 0 };
  }

  /* ---------- 控制条显隐 ---------- */

  function scheduleHide(): void {
    if (hideTimer !== null) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      // 暂停/结束/错误时不自动隐藏，保证用户能找到按钮
      // 缓冲等待态不隐藏：控制条得一直够得着（暂停/下一集），恢复后再走隐藏计时
      // 拖动中不隐藏：进度条自己就在控制条里，收走等于把手指底下的东西撤掉
      if (player.playing && !player.waiting && !scrubbing) setControlsVisible(false);
    }, CONTROLS_HIDE_DELAY_MS);
  }

  function setControlsVisible(visible: boolean): void {
    controlsVisible.value = visible;
    player.patch({ controlsVisible: visible });
    if (visible) scheduleHide();
    else if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function toggleControls(): void {
    setControlsVisible(!controlsVisible.value);
  }

  function nudgeControls(): void {
    if (!controlsVisible.value) setControlsVisible(true);
    else scheduleHide();
  }

  /** P1-3：暂停自动隐藏（面板打开时调用） */
  function pauseAutoHide(): void {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  /**
   * 拖动进度条期间让控制条常驻，松手后重新计时。
   * 判定与 `statechange` 一致：只有仍在播且不在缓冲时才登记隐藏。
   */
  function setScrubbing(active: boolean): void {
    if (scrubbing === active) return;
    scrubbing = active;
    if (active) pauseAutoHide();
    else if (player.playing && !player.waiting) scheduleHide();
  }

  /* ---------- 事件绑定 ---------- */

  /** timeupdate 节流：原生 ~4Hz(250ms)，但 patch 触发响应式更新过多会掉帧 */
  let lastTimePatchAt = 0;
  const TIME_PATCH_MIN_GAP_MS = 200;

  function bindController(c: PlayerController): void {
    c.on('ready', ({ duration }) => {
      player.patch({ duration, loading: false });
    });

    c.on('capabilitychange', (capabilities) => {
      player.patch(capabilities);
    });

    // 每次加载成功（含切集/自动连播）同步当前集 id，
    // 让 canPrev/canNext 这类依赖 player.episodeId 的派生状态实时重算
    c.on('loaded', ({ episodeId }) => {
      player.patch({ episodeId });
    });

    c.on('timeupdate', ({ currentTime, duration, buffered }) => {
      // 节流：seek 时立即更新（拖动进度条需要即时响应），播放中 200ms 一次足够
      const now = performance.now();
      if (now - lastTimePatchAt < TIME_PATCH_MIN_GAP_MS) return;
      lastTimePatchAt = now;
      player.patch({ currentTime, duration, buffered });
    });

    c.on('statechange', ({ playing, waiting }) => {
      player.patch({ playing, waiting });
      if (playing) {
        // waiting 中保控制条常驻（隐藏计时在 scheduleHide 里被 waiting 闸住），
        // 收口后再登记自动隐藏
        if (waiting) setControlsVisible(true);
        else scheduleHide();
        pausedAt = null;
      } else {
        setControlsVisible(true);
        pausedAt = Date.now();
      }
    });

    c.on('ratechange', ({ rate }) => {
      // 长按倍速期间引擎报上来的是临时倍速，不是用户选的：这时候回写基准会让一次误触
      // 被当成"用户要 2x"——下一次抬手恢复的基准跟着错，黑匣子也会把 2x 当记忆存进去，
      // 于是下一次进这一集变成没人碰的自动 2x。基准只认非长按期间的变更。
      if (restoreRate !== null) return;
      player.patch({ rate });
    });

    c.on('ended', () => {
      player.patch({ playing: false });
      setControlsVisible(true);
      if (sleepTimer.consumeEpisodeEnd()) return;
      scheduleAutoNext();
    });

    c.on('error', (error) => {
      player.patch({ error, loading: false, playing: false });
      setControlsVisible(true);
    });

    c.on('novideo', (info) => {
      // 不当作 error：声音还在播，用户可能想继续听，或换线路/换引擎
      noVideo.value = info;
      setControlsVisible(true);
    });

    c.on('novideoclear', () => {
      noVideo.value = null;
    });

    // OPT-26（P2-⑫）：在线流停滞——处置在播放页（重新取址要解析服务与路由）
    c.on('stall', (info) => {
      stallSignal.value = { ...info };
      setControlsVisible(true);
    });

    c.on('subtitlechange', ({ activeId, tracks, text, failedIds, ass, secondaryId, secondaryText }) => {
      player.patch({
        activeSubtitleId: activeId,
        subtitles: tracks,
        subtitleText: text,
        failedSubtitleIds: failedIds,
        subtitleAss: ass,
        activeSubtitleSecondaryId: secondaryId,
        subtitleTextSecondary: secondaryText,
      });
    });

    c.on('qualitychange', ({ quality, levels }) => {
      resolvedQuality.value = quality;
      player.patch({ quality, qualities: levels });
    });

    c.on('fullscreenchange', ({ fullscreen }) => {
      player.patch({ fullscreen });
      if (fullscreen) {
        setControlsVisible(true);
        scheduleHide();
      }
    });

    // v1.8/CHG-25：引擎变化（含原生→WebView 回退）与非致命提示
    c.on('enginechange', ({ kind }) => {
      player.patch({ engineKind: kind });
    });

    c.on('nativeattempt', ({ active }) => {
      document.documentElement.classList.toggle('native-underlay', active);
    });

    c.on('notice', ({ message }) => {
      ui.toast(message, 'info');
    });

    // B1：通知栏/锁屏/线控指令。切集仍走 View 的路由入口（与自动连播同一条路径），
    // 这里只把目标集 id 抛出去，避免绕过 describe()/进度写回
    c.on('remotecommand', ({ command }) => {
      if (command === 'stop') {
        controller.value?.pause();
        return;
      }
      const target = command === 'next' ? nextEpisodeId.value : prevEpisodeId.value;
      if (target) remoteEpisodeTarget.value = target;
    });
  }

  /* ---------- 屏幕常亮（AC-53） ---------- */

  /**
   * 期望态直接下发，本页不再缓存「我开过了」：`deviceService` 是唯一缓存，
   * 它按最新意图串行落到原生 flag。
   *
   * 这里曾经也存一份布尔——起播瞬间 `waiting/playing` 抖动会发出
   * true→false→true 三连请求，两层缓存与窗口 flag 拧成反的之后再也不补，
   * 表现就是「首集播到点熄屏，切一次前后台才恢复」。
   */
  let awakeIntent = false;
  /** 每次下发递增：重试回稿时用它认掉过期意图 */
  let awakeGeneration = 0;
  /** View 侧走动态 import，冷启动期分片/桥抖动可能整条 reject，补三次再认输 */
  const AWAKE_RETRY_MS = [1000, 3000, 9000];
  /** 在飞的重试定时器（PL-04 批次 B）：卸载即清，别让退出后 9 秒内还有回调摸本页状态 */
  const awakeTimers = new Set<ReturnType<typeof setTimeout>>();

  function requestKeepAwake(on: boolean, attempt = 0): void {
    awakeIntent = on;
    const generation = ++awakeGeneration;
    void Promise.resolve(options.setKeepAwake?.(on)).catch(() => {
      if (generation !== awakeGeneration) return; // 期间已有新意图，别拿旧值覆盖
      const delayMs = AWAKE_RETRY_MS[attempt];
      if (delayMs === undefined) {
        logger.warn('常亮请求连续失败，交由复核周期兜底', { on });
        return;
      }
      const timer = setTimeout(() => {
        awakeTimers.delete(timer);
        if (generation === awakeGeneration) requestKeepAwake(awakeIntent, attempt + 1);
      }, delayMs);
      awakeTimers.add(timer);
    });
  }

  // 播放/缓冲状态变化时同步 keep-awake
  watch(
    () => player.playing || player.waiting,
    (shouldAwake) => requestKeepAwake(shouldAwake),
  );

  /** 创建并挂载控制器 */
  function createController(container: HTMLElement): PlayerController {
    if (controller.value) return controller.value;
    const c = new PlayerController({
      onProgress: async (snapshot, _opts, meta) => {
        // HI-03 批次 A：两笔写的编排收进 `playbackProgressService.savePlaybackProgress`，
        // 「各走各的事务、互不阻断」（决策 U7）与「两跳身份来源不同」（批次 C 令牌）都在那里锁住。
        // 失败的通知面仍留在本侧：版本表炸了只记日志，历史炸了 Toast——后者是用户会察觉的「进度没记上」。
        const identity = meta.identity as PlayerProgressIdentity | null;
        const desc = options.describe();
        const result = await savePlaybackProgress({
          version: identity
            ? {
                ...identity,
                positionSec: snapshot.positionSec,
                durationSec: snapshot.durationSec,
                finished: snapshot.finished,
                // 陈旧判定拿采样时刻比现存行，不能用落库时刻：并发写谁先落盘不确定
                takenAt: meta.takenAt,
              }
            : null,
          history: desc
            ? {
                sourceId: desc.sourceId,
                mediaId: desc.mediaId,
                episodeId: desc.episodeId,
                episodeNumber: desc.episodeNumber,
                episodeTitle: desc.episodeTitle ?? null,
                lineId: desc.lineId ?? null,
                title: desc.title,
                posterUrl: desc.posterUrl,
                positionSec: snapshot.positionSec,
                durationSec: snapshot.durationSec,
                // AC-51 的完播结论必须显式带下去：`ProgressReporter` 判完播时已把 positionSec 归零，
                // 历史层再按进度反推只会得到 0%，逐集台账（B6）于是永远记不上。
                finished: snapshot.finished,
                totalEpisodes: desc.totalEpisodes,
                // REV-24：媒体快照，用于缓存清理后自愈
                mediaSnapshot: desc.mediaSnapshot,
                // HI-03 决策 U1：历史那一跳同样按采样时刻判陈旧，迟到的旧采样盖不掉新进度
                takenAt: meta.takenAt,
              }
            : null,
        }, { historyHop: options.saveProgress });
        if (result.version === 'error') {
          logger.warn('版本进度写回失败', result.versionError?.message);
        }
        if (result.history === 'error') {
          ui.toast(result.historyError?.message ?? '进度写回失败', 'error');
        }
      },
      fetchSubtitleText: options.fetchSubtitleText,
      // AC-52：全屏隐藏状态栏 / 退出恢复（Web 下 Service 自身 no-op）
      setStatusBarVisible: (visible) => options.setStatusBarVisible?.(visible),
      setImmersive: (on) => options.setImmersive?.(on),
      // PL-04 批次 B：整页重建时先等上一代释放完再起引擎（见 `priorDestroy`）
      priorRelease: () => priorDestroy,
    });
    bindController(c);
    c.mount(container);
    controller.value = c;
    c.setRate(options.defaultRate);
    // app 模式：引擎倍率跟随记忆值；system 模式音量归系统，倍率必须留在满量，
    // 否则两层衰减叠加（HUD 显示 60%，实际听到的是「系统 60% × 0.6」）。
    c.setVolume(player.levelSource === 'system' ? 100 : player.volume);
    c.setResizeMode(options.resizeMode);
    c.setSubtitleOffset(options.subtitle.offsetSec);
    syncBackgroundPlayback();
    return c;
  }

  /* ---------- B2：后台播放 / 纯音频 ---------- */

  /**
   * 纯音频模式隐含后台播放：只藏画面却仍在切后台时暂停，这个开关就等于没用。
   * 不回写用户的 backgroundPlayback 设置，只在本次会话内叠加。
   */
  function syncBackgroundPlayback(): void {
    controller.value?.setBackgroundPlayback(backgroundPlayback.value || audioOnly.value);
  }

  function setBackgroundPlayback(enabled: boolean): void {
    backgroundPlayback.value = enabled;
    syncBackgroundPlayback();
  }

  function setAudioOnly(enabled: boolean): void {
    audioOnly.value = enabled;
    controller.value?.setAudioOnly(enabled);
    syncBackgroundPlayback();
    ui.toast(enabled ? '已切到纯音频，画面已收起' : '已恢复画面', 'info', 1500);
  }

  /* ---------- 加载 ---------- */

  const currentOptions = shallowRef<PlayerLoadOptions | null>(null);
  /** 页面存活标记：卸载后异步续体不再写 player store，避免死实例污染新页面 */
  let alive = true;

  async function load(opts: PlayerLoadOptions): Promise<void> {
    const c = controller.value;
    if (!c) return;
    noVideo.value = null;
    currentOptions.value = opts;
    player.patch({
      mediaId: opts.mediaId,
      episodeId: opts.episodeId,
      lineId: opts.lineId,
      loading: true,
      error: null,
      playing: false,
      currentTime: opts.startPositionSec,
      resumeStartSec: opts.startPositionSec,
      duration: 0,
      durationKnown: false,
      seekable: false,
      seekReliable: true,
      subtitleText: '',
      subtitleTextSecondary: '',
    });
    if (opts.startPositionSec > 0) {
      ui.toast(`已从 ${formatToastPosition(opts.startPositionSec)} 继续播放`, 'info');
    }
    try {
      await c.load(opts);
      // 加载期间页面卸载：不再继续 play，避免僵尸播放
      if (!alive || controller.value !== c) return;
      await c.play();
      if (!alive || controller.value !== c) return;
    } catch (e) {
      // REV-28：切集/切线路会作废旧加载，旧加载抛 E_ABORTED 属正常竞态，
      // 不能把取消当失败写到 player.error 上（会盖住正在播放的新画面）。
      if (isCanceled(e)) return;
      // 页面已卸载：不再写错误状态
      if (!alive || controller.value !== c) return;
      player.patch({ error: toErrorShape(e), loading: false, playing: false });
    }
  }

  function reload(): void {
    const opts = currentOptions.value;
    if (!opts) return;
    void load(opts);
  }

  /* ---------- 播放控制封装 ---------- */

  async function togglePlay(): Promise<void> {
    const c = controller.value;
    if (!c) return;
    if (player.playing) {
      c.pause();
      setControlsVisible(true);
    } else {
      await c.play();
      scheduleHide();
    }
    nudgeControls();
  }

  /**
   * 双击触发的播放/暂停：与按钮 `togglePlay` 的差异在于——
   * - ended 态下双击 = 从头重播（HTMLMediaElement.play 在 ended 会自动回 0，但原生引擎不一定）
   * - 加载/错误态下双击静默忽略（避免误触）
   * - waiting 态下双击 = 直接暂停（P1-5 边界）
   * - 暂停超过 10 分钟：恢复时回退 3 秒（P1-5 边界）
   * - 暂停时显示控制条；复播时 HUD 闪 450ms 后自动隐藏
   */
  async function togglePlayByTap(): Promise<void> {
    const c = controller.value;
    if (!c || player.error || player.loading) return;

    // P1-5：waiting 中双击直接暂停
    if (player.waiting) {
      c.pause();
      setControlsVisible(true);
      showHud({ kind: 'pause', value: 0, deltaSec: 0 }, 450);
      return;
    }

    if (player.playing) {
      c.pause();
      setControlsVisible(true);
      showHud({ kind: 'pause', value: 0, deltaSec: 0 }, 450);
    } else {
      if (c.getPlayerState() === 'ended') {
        cancelAutoNext();
        c.seek(0);
      }
      // P1-5：暂停超过 10 分钟，恢复时回退 3 秒
      if (pausedAt !== null) {
        const pausedDuration = Date.now() - pausedAt;
        if (pausedDuration > 10 * 60 * 1000) {
          const seekTarget = Math.max(0, player.currentTime - 3);
          c.seek(seekTarget);
        }
        pausedAt = null;
      }
      await c.play();
      showHud({ kind: 'play', value: 0, deltaSec: 0 }, 450);
      scheduleHide();
    }
  }

  async function seek(sec: number): Promise<void> {
    if (!player.seekReliable) {
      ui.toast('当前文件定位不可靠，已停止快进快退', 'info');
      return;
    }
    // 先重置节流，确保 seek 触发的 timeupdate 不被跳过
    lastTimePatchAt = 0;
    controller.value?.seek(sec);
    nudgeControls();
  }

  function setRate(rate: PlaybackRate): void {
    // 用户显式选的倍速就是新的基准。长按临时倍速若还挂着（那份抬手在路上丢了），
    // 不收尾就成了"我明明选了倍速，画面上却一直显示快进中"，引擎也停在长按档不动。
    if (restoreRate !== null) {
      restoreRate = null;
      clearHud();
    }
    controller.value?.setRate(rate);
    player.patch({ rate });
    ui.toast(`已切换到 ${rate}x`, 'info', 1500);
  }

  /**
   * P0-1：下一集/上一集的目标 ID（响应式）。
   *
   * 由 PlayerView 读取后走路由更新（`chooseEpisode`），保证 `describe()` / 进度写回 /
   * 弹幕匹配与路由上的 `episodeId` 一致——之前直接调 `controller.switchTo` 会绕过路由，
   * 导致自动连播/上下集按钮切完后历史记录与弹幕仍锚在旧集。
   */
  const nextEpisodeId = computed(() => {
    const opts = currentOptions.value;
    const idx = episodeIndex.value;
    if (!opts || idx < 0 || idx >= opts.episodes.length - 1) return null;
    return opts.episodes[idx + 1]?.episodeId ?? null;
  });
  const prevEpisodeId = computed(() => {
    const opts = currentOptions.value;
    const idx = episodeIndex.value;
    if (!opts || idx <= 0) return null;
    return opts.episodes[idx - 1]?.episodeId ?? null;
  });

  /** P0-1：仅取消倒计时，实际切集由 PlayerView 走路由完成 */
  function nextEpisode(): void {
    cancelAutoNext();
  }

  function prevEpisode(): void {
    cancelAutoNext();
  }

  async function switchQuality(quality: string): Promise<void> {
    controller.value?.setQuality(quality);
    resolvedQuality.value = quality;
    ui.toast(quality === 'auto' ? '已切换到自动清晰度' : `已切换到 ${quality}`, 'info', 1500);
  }

  function setResizeMode(mode: ResizeMode): void {
    controller.value?.setResizeMode(mode);
  }

  async function selectSubtitle(id: string | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    try {
      await c.setSubtitle(id);
    } catch (e) {
      // 播放不中断：失败轨已在面板标记「不可用」，这里只补一条 Toast（AC-46）
      ui.toast(toErrorShape(e).message, 'error');
    }
    applyPersistedSubtitlePrefs(id);
  }

  /**
   * 双语副轨（X11）：与主轨共用同一份失败提示口径，但不写 `preferredLang`——
   * 「第二条语言」是这次看片临时配的对，不是一个能全局生效的偏好。
   *
   * 记忆里的修正要在**激活之前**下发，与主轨那次调用顺序相反：`SubtitleManager.setCharset`
   * 只对已激活的那条触发重解，主轨要「先激活再下发」才看得见效果；而副轨此刻还没进任何槽，
   * 下发只是把档位记在 id 上，随后 `setSecondary` 的懒加载才认这份手选档。
   */
  async function selectSecondarySubtitle(id: string | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    if (id) applyPersistedSubtitlePrefs(id);
    try {
      await c.setSecondarySubtitle(id);
    } catch (e) {
      ui.toast(toErrorShape(e).message, 'error');
    }
  }

  /**
   * 把记忆里这条字幕的修正（编码档位 + 独立偏移）真正下发到播放器（MD-04 批次 D）。
   *
   * 主轨必须在 `setSubtitle` **之后**调用：编码档只有落在「当前激活的那条」上才会触发重解重载
   * （见 `SubtitleManager.setCharset`），先下发再激活等于拿旧的 cues 顶上画面。副轨相反，
   * 要在激活前下发（见 `selectSecondarySubtitle`）。
   * 面板滑杆读的是轨道投影上的生效偏移（独立档优先、回落全局），所以这里下发完，界面自己会跟上。
   *
   * 记忆里已有同一档位时跳过：换档等于重解重载，同一份修正下发两遍没有意义。
   * 失败只记 debug——面板按实况显示「未应用」，不该在每次点字幕时刷告警（P3-9 口径）。
   */
  function applyPersistedSubtitlePrefs(id: string | null): void {
    const c = controller.value;
    if (!c || !id) return;
    const track = c.getSubtitleTracks().find((t) => t.id === id);
    if (!track) return;
    const prefs = prefsOf(track.bindingKey);
    if (prefs.charset && prefs.charset !== c.getSubtitleCharsetOverride(id)) {
      void c.setSubtitleCharset(id, prefs.charset).catch((e: unknown) => {
        logger.debug(
          '字幕编码修正未生效',
          `${id} → ${prefs.charset ?? '-'}：${toErrorShape(e).message}`,
        );
      });
    }
    if (prefs.offsetSec !== null) c.setSubtitleTrackOffset(id, prefs.offsetSec);
  }

  /** 重试失败字幕轨（AC-46）：成功则激活，失败再提示一次 */
  async function retrySubtitle(id: string): Promise<void> {
    const c = controller.value;
    if (!c) return;
    try {
      await c.retrySubtitle(id);
      ui.toast('字幕已重新加载', 'success');
    } catch (e) {
      ui.toast(toErrorShape(e).message, 'error');
    }
  }

  async function addLocalSubtitle(file: File, charset?: SubtitleCharset | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    try {
      const track = await c.addLocalSubtitle(file, charset ?? null);
      player.patch({ activeSubtitleId: track.id });
      const extra = charset ? `（按 ${charset.toUpperCase()} 读取）` : '';
      ui.toast(`已加载字幕：${track.label}${extra}`, 'success');
    } catch (e) {
      ui.toast(toErrorShape(e).message, 'error');
    }
  }

  function setSubtitleOffset(offsetSec: number): void {
    localSubtitles.value = { ...localSubtitles.value, offsetSec };
    controller.value?.setSubtitleOffset(offsetSec);
  }

  /**
   * 某条字幕的独立偏移（MD-04 批次 D）：`null` = 跟随全局。
   * 记忆按 `bindingKey` 落盘，所以刚外挂进来还没有持久身份的轨也能当场调，只是下次不认。
   */
  async function setTrackSubtitleOffset(id: string, offsetSec: number | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    c.setSubtitleTrackOffset(id, offsetSec);
    const bindingKey = c.getSubtitleTracks().find((t) => t.id === id)?.bindingKey;
    if (!isPersistable(bindingKey)) return;
    try {
      await setSubtitleOffsetPref(bindingKey, offsetSec);
    } catch (e) {
      ui.toast(toErrorShape(e).message, 'error');
    }
  }

  /**
   * 编码修正（MD-04 批次 D）：`null` = 回到自动探测。
   * 先落记忆再下发——落库失败要让用户看见（面板会退回原档位），但本次会话的修正仍然生效，
   * 因为「这次看清楚字」比「记住与否」重要。
   */
  async function setSubtitleCharset(id: string, charset: SubtitleCharset | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    const track = c.getSubtitleTracks().find((t) => t.id === id);
    if (isPersistable(track?.bindingKey)) {
      try {
        await setSubtitleCharsetPref(track.bindingKey, charset);
      } catch (e) {
        ui.toast(toErrorShape(e).message, 'error');
      }
    }
    try {
      await c.setSubtitleCharset(id, charset);
    } catch (e) {
      ui.toast(toErrorShape(e).message, 'error');
      // 解不动的那一档播放器已经撤了（留着它，下次点这条只会再撞一次同一失败），记忆必须跟着撤：
      // 库里还写着 big5、面板却显示「自动」，就是界面在说自己没做过的事。
      if (charset !== null && isPersistable(track?.bindingKey)) {
        await setSubtitleCharsetPref(track.bindingKey, null).catch(() => undefined);
      }
    }
  }

  /**
   * 「其余轨道按此编码」（决策 U3 的批量档）：一次观看里挂多条同源字幕时，编码是同一件事。
   * 逐条走 `setSubtitleCharset`，让每条的落盘与生效判定各走自己的路——某条解不动照样会 Toast，
   * 不把批量失败折叠成一句「部分成功」。
   */
  async function applySubtitleCharsetToOthers(charset: SubtitleCharset | null): Promise<void> {
    const c = controller.value;
    if (!c) return;
    const activeId = player.activeSubtitleId;
    const others = c.getSubtitleTracks().filter((t) => t.id !== activeId);
    for (const track of others) await setSubtitleCharset(track.id, charset);
  }

  /* ---------- 全屏 ---------- */

  async function toggleFullscreen(): Promise<void> {
    const c = controller.value;
    if (!c) return;
    await c.toggleFullscreen();
    player.patch({ fullscreen: c.fullscreen.isActive });
  }

  async function exitFullscreen(): Promise<void> {
    const c = controller.value;
    if (!c) return;
    await c.exitFullscreen();
    player.patch({ fullscreen: false });
  }

  /* ---------- 手势 ---------- */

  /** 原生落点写不进去（旧包/ROM 拒绝）：整体退回遮罩 + 倍率，手势不能变成「拖了没反应」 */
  function degradeToAppLevels(): void {
    if (player.levelSource !== 'system') return;
    logger.warn('系统亮度/音量写入失败，退回画面遮罩与播放器倍率');
    player.patch({ levelSource: 'app' });
    // 系统模式下引擎倍率钉在 100；不补这一刀，本次手势会出现 HUD 显示小、实际听着响
    controller.value?.setVolume(player.volume);
  }

  /**
   * 长按倍速的收尾（临时倍速唯一的恢复出口）。
   *
   * 除了 `long-press-end`，退后台也必须走一次：Activity 被切到后台时 `pointerup` 永远不会
   * 送达，临时倍速就一直挂着。更糟的是 HUD 只有一个槽、一个计时器——任何一次短提示
   * （点一下、拖进度、音量）到期都会把 "2x 快进中" 顶掉，用户只剩"没人碰却在快进"这一种观感。
   */
  function restoreBoostRate(): void {
    if (restoreRate === null) return;
    controller.value?.setRate(restoreRate);
    restoreRate = null;
  }

  /**
   * 手指按下：校准音量基准。
   *
   * 实体音量键改的是系统档位，本页无从感知；识别器要到第一次能判定方向的
   * move 才取基准，所以这里异步刷一次，通常赶在那之前落地。刷晚了只是这一次
   * 滑动沿用旧基准，下一次按下即自愈——不值得为它挂一个 ContentObserver。
   */
  function onGesturePointerDown(): void {
    const levels = options.levels;
    if (player.levelSource !== 'system' || !levels) return;
    void levels.readVolume().then((percent) => {
      if (percent !== null && player.levelSource === 'system') player.patch({ volume: percent });
    });
  }

  function onGesture(intent: GestureIntent): void {
    const c = controller.value;
    if (!c) return;
    switch (intent.type) {
      case 'single-tap':
        toggleControls();
        break;
      case 'double-tap':
        void togglePlayByTap();
        break;
      case 'seek-preview':
        showHud({ kind: 'seek', value: intent.targetSec, deltaSec: intent.deltaSec }, 1200);
        break;
      case 'seek-commit':
        c.seek(intent.targetSec);
        clearHud();
        break;
      case 'seek-cancel':
        clearHud();
        break;
      case 'volume': {
        const value = Math.min(100, Math.max(0, Math.round(intent.value)));
        player.patch({ volume: value });
        showHud({ kind: 'volume', value, deltaSec: 0 });
        const levels = options.levels;
        if (player.levelSource === 'system' && levels) {
          void levels.setVolume(value).then((applied) => {
            if (applied === null) {
              degradeToAppLevels();
              return;
            }
            // 档位是离散的（常见 25 档，一档 4%）：以真实生效值当下一次滑动的基准
            if (player.levelSource === 'system') player.patch({ volume: applied });
          });
        } else {
          c.setVolume(value);
        }
        break;
      }
      case 'brightness': {
        const value = clampBrightness(intent.value);
        c.setBrightness(value);
        player.patch({ brightness: value });
        showHud({ kind: 'brightness', value, deltaSec: 0 });
        const levels = options.levels;
        if (player.levelSource === 'system' && levels) {
          void levels.setBrightness(value).then((ok) => {
            if (!ok) degradeToAppLevels();
          });
        }
        break;
      }
      case 'long-press-start':
        if (restoreRate !== null) {
          // 上一根的收尾没来（抬手半路被吞）：先把它结掉，基准才不会是好几个手势前的倍速
          restoreBoostRate();
          clearHud();
        }
        restoreRate = player.rate;
        c.setRate(options.longPressRate);
        showHud({ kind: 'rate', value: options.longPressRate, deltaSec: 0 }, 3_600_000);
        break;
      case 'long-press-end':
        restoreBoostRate();
        clearHud();
        break;
      default:
        break;
    }
  }

  /* ---------- 自动连播 ---------- */

  /**
   * P0-1：自动连播目标集 ID。倒计时归零时写入，由 PlayerView watch 后走路由更新。
   * null = 无待处理的自动连播。
   */
  const autoNextTarget = ref<string | null>(null);

  function scheduleAutoNext(): void {
    cancelAutoNext();
    if (!options.autoPlayNext) return;
    if (options.canAutoNext && !options.canAutoNext()) return;
    if (!nextEpisodeId.value) return;
    countdown.value = AUTO_NEXT_COUNTDOWN_SEC;
    countdownTimer = setInterval(() => {
      if (countdown.value === null) return;
      countdown.value -= 1;
      if (countdown.value <= 0) {
        cancelAutoNext();
        // P0-2：倒计时期间状态可能已经变了（换线兜底链起来了）——归零时再判一次闸门
        if (options.canAutoNext && !options.canAutoNext()) return;
        autoNextTarget.value = nextEpisodeId.value;
      }
    }, 1000);
  }

  function cancelAutoNext(): void {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
    countdown.value = null;
  }

  /** PlayerView 处理完自动连播后调用，清除目标 */
  function acknowledgeAutoNext(): void {
    autoNextTarget.value = null;
  }

  /** PlayerView 处理完远端切集后调用，清除目标（否则同一集连按两次不触发） */
  function acknowledgeRemoteEpisode(): void {
    remoteEpisodeTarget.value = null;
  }

  /* ---------- 后台/可见性 ---------- */

  function handleVisibility(): void {
    const c = controller.value;
    if (!c) return;
    if (document.visibilityState === 'hidden') {
      // 长按倍速先收尾：切后台那一刻 `pointerup` 不会再送达，不收尾就是"没人碰却一直 2x"。
      // 提示也必须一起清——HUD 只有一个槽，留着那条 "2x 快进中" 会变成下次误判的线索。
      restoreBoostRate();
      clearHud();
      // B2：只有原生引擎能真的在后台播——WebView 的 video 会被系统挂起，
      // 开了开关也播不动，所以这里必须同时判引擎
      const keepPlaying =
        (backgroundPlayback.value || audioOnly.value) && player.engineKind === 'native';
      if (player.playing && !keepPlaying) {
        c.pause();
        backgroundPaused.value = true;
      }
      // 后台播放时用户没在看画面，继续持常亮锁只会耗电
      requestKeepAwake(false);
      void c.flushProgress();
    } else {
      requestKeepAwake(player.playing || player.waiting);
    }
  }

  function resumeFromBackground(): void {
    backgroundPaused.value = false;
    setControlsVisible(true);
  }

  /* ---------- 生命周期 ---------- */

  onMounted(() => {
    document.addEventListener('visibilitychange', handleVisibility);
    // 字幕修正记忆（MD-04 批次 D）：进页面就预读。不预读的话，用户点字幕时播放器按「没有
    // 修正」解析、面板按记忆显示「已记住 GB18030」——界面说自己没做过的事，比完全没记更糟。
    void ensureSubtitlePrefsLoaded().then(() => {
      // 续播场景下读库完成时可能已经挂上字幕了，补下发一次；空档时这就是个 no-op
      applyPersistedSubtitlePrefs(player.activeSubtitleId);
    });
  });

  /**
   * 卸载收口（PL-04 批次 B）：页面级痕迹同步清完，再把引擎释放作为可等待的链交出去。
   *
   * Vue 不等异步钩子，所以「发起」与「等待」必须分开：本页只负责发出销毁并接住异常
   * （改造前是裸 `void`，抛错即静默），下一代实例在 `attachEngine` 里等这条链落地。
   * 背光/常亮/store 复位不排在引擎后面——原生 `destroy` 一旦卡住，这些就会永远留在播放页手里，
   * 表现为「退出播放页屏幕仍常亮、亮度还是我压的那档」。
   */
  let teardown: Promise<void> | null = null;

  function teardownController(): Promise<void> {
    if (teardown) return teardown;
    alive = false;
    logger.info('播放器卸载：销毁 controller', { hasController: controller.value != null });
    const target = controller.value;
    controller.value = null;
    document.removeEventListener('visibilitychange', handleVisibility);
    if (hideTimer !== null) clearTimeout(hideTimer);
    if (hudTimer !== null) clearTimeout(hudTimer);
    for (const timer of awakeTimers) clearTimeout(timer);
    awakeTimers.clear();
    cancelAutoNext();
    // 窗口背光覆盖只该在播放页生效：离开即交还系统（须在 reset 把 levelSource 改回 'app' 前判）
    // 音量不恢复——它是全局状态，按产品决策保留。
    if (player.levelSource === 'system') void options.levels?.releaseBrightness();
    player.reset();
    // AC-53：离开播放页释放屏幕常亮（卸载时状态往往还停在 playing，watcher 不会再触发）
    requestKeepAwake(false);
    teardown = (target?.destroy() ?? Promise.resolve()).catch((error) => {
      logger.warn('播放器卸载：controller.destroy 抛错', error);
    });
    priorDestroy = teardown;
    return teardown;
  }

  onBeforeUnmount(() => {
    void teardownController();
  });

  /* ---------- 派生状态 ---------- */

  // 依赖响应式的 currentOptions.episodes + player.episodeId：
  // 控制器内部 this.options 非响应式，切集后若调命令式 canNext() 不会触发重算（按钮态冻结）
  const episodeIndex = computed(() => {
    const opts = currentOptions.value;
    if (!opts) return -1;
    return opts.episodes.findIndex((e) => e.episodeId === player.episodeId);
  });
  const canNext = computed(() => {
    const opts = currentOptions.value;
    const idx = episodeIndex.value;
    return !!opts && idx >= 0 && idx < opts.episodes.length - 1;
  });
  const canPrev = computed(() => episodeIndex.value > 0);
  const hasEpisodeNav = computed(() => {
    const opts = currentOptions.value;
    return (opts?.episodes.length ?? 0) > 1;
  });
  const isEnded = computed(() => controller.value?.getPlayerState() === 'ended');

  /**
   * 导航列表热更新：本地优先起播早于详情到达，起播时只能拿「仅已下载」目录；
   * 详情到齐后升级为「全集 + 下载标记」，让上下集/自动连播按集号走而不是跳过未下载集。
   * 只替换 episodes/totalEpisodes，不动正在播放的参数。
   */
  function updateEpisodeNav(episodes: EpisodeRef[], totalEpisodes: number | null): void {
    const opts = currentOptions.value;
    if (!opts || episodes.length === 0) return;
    currentOptions.value = { ...opts, episodes, totalEpisodes };
  }

  return {
    controller,
    player,
    hud,
    controlsVisible,
    countdown,
    backgroundPaused,
    audioOnly,
    backgroundPlayback,
    remoteEpisodeTarget,
    stallSignal,
    sleepTimer,
    localSubtitles,
    resolvedQuality,
    noVideo,
    currentOptions,
    canNext,
    canPrev,
    hasEpisodeNav,
    isEnded,
    nextEpisodeId,
    prevEpisodeId,
    updateEpisodeNav,
    createController,
    load,
    reload,
    togglePlay,
    togglePlayByTap,
    seek,
    setRate,
    nextEpisode,
    prevEpisode,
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
    toggleControls,
    setControlsVisible,
    nudgeControls,
    pauseAutoHide,
    setScrubbing,
    onGesture,
    onGesturePointerDown,
    cancelAutoNext,
    resumeFromBackground,
    showHud,
    clearHud,
    scheduleAutoNext,
    autoNextTarget,
    acknowledgeAutoNext,
    acknowledgeRemoteEpisode,
    setAudioOnly,
    setBackgroundPlayback,
  };
}

function formatToastPosition(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 供测试/调试：计算起播位置的公共实现 */
export function startPositionFor(positionSec: number, durationSec: number): number {
  return ProgressReporter.resumePosition(positionSec, durationSec);
}
