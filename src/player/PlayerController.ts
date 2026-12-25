/**
 * 播放器控制器（API-15）
 *
 * 职责：
 * - 状态机 idle → loading → ready → playing/paused → ended / error
 * - 引擎选择：hls + 原生支持 → VideoEngine；hls 且 hls.js 可用 → HlsEngine；其它 → VideoEngine
 * - 事件订阅与一次性解绑
 * - 进度上报（ProgressReporter）、字幕（SubtitleManager）、全屏（FullscreenController）
 *
 * 明确边界：**不调用任何 Service**。播放源由 Store 解析后传入；
 * 切集由 View 走路由重建参数，控制器自己只保留 `resolveEpisode` 给「下一集预载」取址。
 */
import type {
  AppErrorShape,
  ErrorCode,
  PlaybackCapabilityAssessment,
  PlaybackRate,
  PlaybackSource,
  ResizeMode,
  SubtitleFormat,
  SubtitleTrack,
} from '@/types';
import { AppError, isStaleAddressStatus, toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { guessFormatFromUrl } from '@/shared/url';

import type {
  EpisodeRef,
  PlayableEngine,
  PlaybackCapabilities,
  PlayerEventMap,
  PlayerEventName,
  PlayerListener,
  PlayerLoadOptions,
  PlayerState,
  NoVideoReason,
} from '@/player/types';
import {
  BLACK_FRAME_CHECK_INTERVAL_MS,
  BLACK_FRAME_CONFIRMATIONS,
  CONTROLS_HIDE_DELAY_MS,
  FIRST_FRAME_POLL_MS,
  FIRST_FRAME_TIMEOUT_MS,
  FRESH_PROGRESS_READ_TIMEOUT_MS,
  HLS_METADATA_TIMEOUT_MS,
  LOCAL_DECODE_SKIP_SEC,
  LOAD_METADATA_TIMEOUT_MS,
  NATIVE_METADATA_TIMEOUT_MS,
  NETWORK_RETRY_DELAY_MS,
  NETWORK_RETRY_TIMES,
  NET_STALL_STUCK_MS,
  NO_VIDEO_CHECK_DELAY_MS,
  QUALITY_AUTO,
  RESUME_MAX_RATIO,
  RESUME_MIN_RATIO,
  RAW_TS_SEEK_VERIFY_MS,
  SEEK_SETTLE_TIMEOUT_MS,
  SEEK_SETTLE_TOLERANCE_SEC,
  STALL_CHECK_INTERVAL_MS,
  STALL_MIN_ADVANCE_SEC,
  STALL_STUCK_MS,
} from '@/player/constants';
import { clampBrightness } from '@/player/brightness';
import { canPlayNativeHls, VideoEngine } from '@/player/VideoEngine';
import { HlsEngine, isHlsSupported } from '@/player/HlsEngine';
import {
  NativeEngine,
  emptyEmbeddedTracks,
  type EmbeddedAudioTrack,
  type EmbeddedTextTrack,
  type EmbeddedTrackState,
  type NativeMediaInfo,
  type NativeSurfaceDiagnostic,
} from '@/player/NativeEngine';
import { getExoPlayerStatus, type ExoPlayerStatus } from '@/native/exoPlayerPlugin';
import { SubtitleManager } from '@/player/SubtitleManager';
import type { SubtitleCharset, SubtitleDecodeEvidence } from '@/player/subtitleCodec';
import type { ParsedCue } from '@/player/SrtConverter';
import { abBreaksFinishLine, type AbRange } from '@/player/abLoop';
import { GestureRecognizer, type GestureIntent } from '@/player/GestureRecognizer';
import { ProgressReporter, type ProgressSampleMeta, type ProgressSnapshot } from '@/player/ProgressReporter';
import { FullscreenController } from '@/player/FullscreenController';
import { OrientationController } from '@/player/OrientationController';
import { assertSourceSupported, isWebPlayPageUrl, scanManifestForDrm } from '@/player/sourceGuard';
import { assessLocalPlayback, playbackPlatformOf } from '@/player/playbackCapability';
import { containerUnsupportedMessage, localFileLossCodeOf } from '@/shared/sourceFailure';
import { isAndroid } from '@/shared/platform';
import { isBlackFrame } from '@/player/blackFrame';
import { FrameLumaUnavailableError } from '@/player/frameLuma';

/**
 * EXT-07：内嵌字幕/音轨面板类型与空状态。
 *
 * 转导出而非让 View 直接依赖 NativeEngine——面板展示的是控制器状态，
 * 引擎替换（后续可能加入别的原生实现）时 View 无需改动。
 */
export { emptyEmbeddedTracks };
export type { EmbeddedAudioTrack, EmbeddedTextTrack, EmbeddedTrackState };

/** 帧统计（`getFrameStats` 的返回；纯音频或旧原生桥无法提供时为 null） */
export interface FrameStats {
  videoWidth: number;
  videoHeight: number;
  totalFrames: number;
}

/**
 * 黑屏判定（纯函数，便于单测）：
 * 有视频元数据、时间在走（>1s）、却一帧都没解出来 → 只有声音没有画面。
 * `totalFrames < 0` 表示环境不支持统计（原生引擎），一律不判黑屏。
 */
export function isNoVideo(stats: FrameStats | null, elapsedSec: number): boolean {
  if (!stats) return false;
  if (stats.totalFrames < 0) return false;
  if (stats.totalFrames > 0) return false;
  if (stats.videoWidth === 0) return false;
  return elapsedSec >= 1;
}

function nativeStatusNotice(status: ExoPlayerStatus): string {
  switch (status.reason) {
    case 'safe_mode':
      return '安全模式已关闭原生播放器，已切回内置引擎';
    case 'plugin_missing':
      return '原生播放器插件不可用，已切回内置引擎';
    case 'unsupported':
      return '当前环境不支持原生播放器，已切回内置引擎';
    default:
      return '原生播放器当前不可用，已切回内置引擎';
  }
}

function isSafeModeError(error: AppErrorShape): boolean {
  return error.code === 'E_INVALID_STATE'
    && /safe mode|安全模式/i.test(`${error.message} ${error.detail ?? ''}`);
}

function nativeLoadNotice(error: AppErrorShape): string {
  if (isSafeModeError(error)) return '安全模式已关闭原生播放器，已切回内置引擎';
  if (error.code === 'E_TIMEOUT') return '原生加载超时，已切回内置引擎';
  if (error.code === 'E_NETWORK') return '原生加载网络失败，已切回内置引擎';
  if (error.code === 'E_DECODE') return '原生加载解码失败，已切回内置引擎';
  // PL-03 批次 C：原生点名的能力档（本机没有这路解码器 / 没有这个容器的解封装器）。
  // 回退照旧跑，但这一行不许念成一次普通的解码失败——它是「这台机器不行」的意思。
  if (error.code === 'E_UNSUPPORTED_FORMAT') return '原生引擎判定本机不支持该编码或封装，已切回内置引擎';
  // A8②：这一族说的是线路给的东西，不是本机能力，文案不许串成「解不动」
  if (error.code === 'E_FAKE_SOURCE_CONTENT') return '原生加载内容异常（不是有效播放清单），已切回内置引擎';
  if (error.httpStatus !== null) return '原生加载地址失败，已切回内置引擎';
  return '原生引擎本次加载失败，已切回内置引擎';
}

/**
 * P1-②-3：原生侧这些错误码是**确定性结论**——说的是"这条地址给不出来 / 拿不到 / 加密"，
 * 不是"我这个内核解不动"。两个引擎都没播起来时，归属跟着它们走。
 *
 * 反过来说内置引擎那句 `MEDIA_ERR_SRC_NOT_SUPPORTED`（code 4）：同一个坏地址、同一轮
 * CDN 断流都会让它响，单看它就把结论定成「格式不支持」是误判——真机那一轮就是这样。
 */
const DETERMINISTIC_NATIVE_CODES = new Set<ErrorCode>([
  'E_NETWORK',
  'E_TIMEOUT',
  'E_SOURCE_UNAVAILABLE',
  'E_NO_PLAY_URL',
  'E_HTTP_400',
  'E_HTTP_401',
  'E_HTTP_403',
  'E_HTTP_404',
  'E_HTTP_429',
  'E_HTTP_5XX',
  'E_DRM_PROTECTED',
  'E_SOURCE_BUSY',
  // A8②：原生确认「清单正文解不开」= 这条线路给的内容本身不对，内置那句 code 4 是下游症状
  'E_FAKE_SOURCE_CONTENT',
  // PL-03 批次 C：原生点名的能力档结论（解码器创建失败 / 没有该容器的解封装器）。
  // 内置那句 `MEDIA_ERR_SRC_NOT_SUPPORTED` 只能说明「它接不住」，原生那句能说明为什么——
  // 不列为确定性结论，两个引擎都失败时就会把「本机没有 HEVC 解码器」说成一次泛泛的格式不支持。
  'E_UNSUPPORTED_FORMAT',
]);

/**
 * P0-1③：引擎回退时「拆旧」与「起新」之间留出的余量（两帧）。
 *
 * 回退链是同步串下来的：`disposeLoadingEngine()` 刚把上一个引擎拆掉，下一行就把新引擎挂到
 * 同一个 host 上 prepare——同一帧里 surface 一边拆一边建，正是崩溃栈落在 RenderThread 缓冲队列
 * （`BLASTBufferQueue::acquireNextBufferLocked`）上的那种现场。原生侧的释放已经改成
 * 「摘 surface + stop，下一帧再 release」（ExoPlayerPlugin），这里补上 JS 侧的一帧，
 * 让拆除真正走完再起新的。
 *
 * 只用在**回退**那两处：正常切集的新旧引擎不重叠在同一帧（中间还有取址与能力查询的往返），
 * 没必要为它多等两帧起播。
 */
const ENGINE_HANDOFF_GRACE_MS = 32;

/** PL-04 批次 B：等上一代控制器释放的上限，超了就先起新的，不让旧引擎拖住新片 */
const PRIOR_RELEASE_WAIT_MS = 1000;

async function waitForEngineHandoff(): Promise<void> {
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(backstop);
      resolve();
    };
    // 页面不可见时 rAF 不排（被系统清理的那一刻往往正在回退），定时器兜底，不能只等一帧
    const backstop = setTimeout(finish, ENGINE_HANDOFF_GRACE_MS * 3);
    if (typeof requestAnimationFrame !== 'function') return;
    requestAnimationFrame(() => setTimeout(finish, ENGINE_HANDOFF_GRACE_MS));
  });
}

export interface PlayerControllerDeps {
  /**
   * 进度写回调（由 View 注入 historyStore.save）。
   *
   * `identity` 是本次加载绑定的写回令牌（PL-02 批次 C），`null` 表示这条链路没绑
   * （直播、测试页等历史入口）——调用方据此决定写不写版本表。
   */
  onProgress: (
    snapshot: ProgressSnapshot,
    opts: PlayerLoadOptions,
    meta: ProgressSampleMeta,
  ) => void | Promise<void>;
  /**
   * PL-01：侧车字幕的内容来源。控制器只把轨 id 交给注入方，不认识本地文件；
   * 不传时 `SubtitleManager` 仍按 `track.url` 走 fetch，既有链路零变化。
   */
  fetchSubtitleText?: (track: SubtitleTrack, charset: SubtitleCharset | null) => Promise<{
    text: string;
    format: SubtitleFormat;
    charset?: SubtitleCharset;
    confident?: boolean;
    evidence?: SubtitleDecodeEvidence;
  }>;
  /**
   * 全屏时状态栏显隐（AC-52）。
   *
   * 由 View 注入 `deviceService.setStatusBarVisible`——播放器层**不直接调用 Service**
   * （本文件分层约束），Web 下 Service 自身为 no-op，异常也被 FullscreenController 吞掉。
   */
  setStatusBarVisible?: (visible: boolean) => void | Promise<void>;
  /**
   * 全屏沉浸模式（edge-to-edge）：横屏时让内容铺满整块屏幕，
   * 避免刘海安全边内缩后在左侧露出窗口背景。
   *
   * 由 View 注入原生插件代理；Web/测试环境不传即为 no-op。
   */
  setImmersive?: (on: boolean) => void | Promise<void>;
  /**
   * PL-04 批次 B：上一代控制器的在飞销毁链。
   *
   * 换源/换线会让 App 按 query 重建播放页：旧页 `onBeforeUnmount` 只把 `destroy()` 发出去
   * （Vue 不等异步钩子），新页的 `setup` 紧接着跑，两代引擎会重叠到旧引擎真正释放为止。
   * 本机解码器实例有限，重叠不是「多占点内存」而是可能起不来，所以起新引擎前先等这条链——
   * 上限 {@link PRIOR_RELEASE_WAIT_MS}，一台卡死的旧引擎不该把新片也拖成黑屏。
   */
  priorRelease?: () => Promise<void> | null;
}

/**
 * P0-2 停滞判定（纯函数，便于单测）：
 * 相对锚点没有实质推进（< {@link STALL_MIN_ADVANCE_SEC}）且已经持续
 * `stuckMs` 以上 → 判定卡住。预算分两档：本地用 {@link STALL_STUCK_MS}，
 * 在线用 {@link NET_STALL_STUCK_MS}（弱网缓冲得有额外容忍）。
 */
export function isPlaybackStalled(
  anchorSec: number,
  positionSec: number,
  elapsedMs: number,
  stuckMs = STALL_STUCK_MS,
): boolean {
  if (positionSec - anchorSec >= STALL_MIN_ADVANCE_SEC) return false;
  return elapsedMs >= stuckMs;
}

export class PlayerController {
  private container: HTMLElement | null = null;
  private engine: PlayableEngine | null = null;
  private loadingEngine: PlayableEngine | null = null;
  private engineDestroyPromise: Promise<void> | null = null;
  /** PL-04 G4：销毁只做一次，重复调用复用同一条 Promise（View 与路由守卫会各等一次） */
  private destroyPromise: Promise<void> | null = null;
  private nativeAttemptActive = false;
  /** v1.8/CHG-25：当前引擎类型（native/hls/video），供 View 做能力互斥（弹幕/字幕） */
  private engineKind: 'native' | 'hls' | 'video' | null = null;
  private videoHost: HTMLDivElement | null = null;

  private listeners = new Map<PlayerEventName, Set<(payload: never) => void>>();
  private state: PlayerState = 'idle';
  private options: PlayerLoadOptions | null = null;
  /** B2：跨引擎重建保持的后台播放 / 纯音频开关 */
  private backgroundPlayback = false;
  private audioOnly = false;

  private rate: PlaybackRate = 1;
  private volume = 100;
  /** 画面亮度 0~100（100 = 无遮罩，0 = 遮罩最暗）；遮罩渲染由 PlayerSurface 负责 */
  private brightness = 100;
  private quality: string = QUALITY_AUTO;
  private resizeMode: ResizeMode = 'contain';

  /* ---------- EXT-07：内嵌字幕/音轨 ---------- */

  /** 最近一次引擎上报的轨道状态（切集重置为空状态） */
  private embeddedTracks: EmbeddedTrackState = emptyEmbeddedTracks();
  /**
   * 轨道订阅者。
   *
   * 不复用 `PlayerEventMap`：`src/player/types.ts` 的公开事件契约不在本次改动范围内，
   * 这里用独立订阅 API（`onEmbeddedTracksChange`）承载新增能力。
   */
  private trackListeners = new Set<(state: EmbeddedTrackState) => void>();

  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  /** 网络错误自动重试定时器（REV-06）：必须可取消，避免页面销毁/切集后仍触发 */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private networkRetries = 0;

  /**
   * P1-a：待落地的 seek 目标（秒）。
   *
   * `null` = 没有等待落地的定位。落地的判定取三者最早：原生 `seeksettled` 事件、
   * 引擎回报已接近目标的时间、或 `SEEK_SETTLE_TIMEOUT_MS` 超时兜底。
   */
  private seekSettleTarget: number | null = null;
  private seekSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /** A-B 复读区间（X9）：null = 未启用。区间合法性由 `abLoop` 判过才允许写进来 */
  private loopRange: AbRange | null = null;
  private rawTsSeekUnreliable = false;
  private reportedDurationSec = 0;
  private playbackCapabilities: PlaybackCapabilities = {
    durationKnown: false,
    seekable: false,
    seekReliable: false,
  };

  /**
   * P0-2：本地播放停滞自愈状态。
   *
   * 只在 `playback.isLocal` 且状态为 playing 时运行：坏转封装产物的典型形态是
   * READY + 首帧已出、位置却永远不动，引擎自身不会报错，必须靠位置推进来判断。
   */
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private stallAnchorSec = 0;
  private stallAnchorAt = 0;
  /** 本轮加载是否已经用过"复位重备"这一次机会（每次 load 重置） */
  private stallRecovered = false;
  /**
   * OPT-26（P2-⑫）：在线流停滞锚点——缓冲末端的推进与位置分开看。
   *
   * 位置不动 + 缓冲在涨 = 喂不饱（弱网，等就是了）；位置不动 + 缓冲也不涨 = 这条地址
   * 不再供数据（签名过期 / 源侧断流），只有后者值得重新取址。
   */
  private stallBufferedAnchor = 0;
  /** 本轮加载是否已经上报过停滞（每次 load 重置）：恢复动作不能对同一次加载连发 */
  private stallNoticeIssued = false;
  /** FIX-PLAY-C2：本轮加载是否还有"解码错误跳过坏段"这一次机会（每次 load 重置） */
  private localDecodeRecovered = false;

  /** P1-5：READY 与真实首帧分离；每次 load 只允许因无首帧重备一次 */
  private firstFrameSeen = false;
  private videoTrackAbsent = false;
  private metadataReady = false;
  private pendingReadyDuration: number | null = null;
  private firstFrameRecovered = false;
  private firstFrameWaitCanceled = false;
  private firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
  private firstFrameCancel: (() => void) | null = null;
  private configureLoadedEngine: (() => void) | null = null;
  private loadCompleted = false;

  /** m3u8 DRM 预检的取消句柄（AC-40）：切集/重试/销毁时中止上一轮预检 */
  private preflightAbort: AbortController | null = null;
  /** 预检代次：新一次加载/卸载时递增，旧预检返回后据此放弃，避免旧结果污染新播放 */
  private preflightEpoch = 0;

  /**
   * OPT-26（P1-②-3）：本轮引擎链是否真的用原生引擎试过这个地址。
   *
   * 面板要靠它决定给不给「用原生引擎重试」：错误码分不出"只挂了内置内核"和"两个内核都挂"
   * （两者结论都是 player_capability），把已经证伪的动作再摆一次只会让用户原地打转。
   */
  private nativeAttemptedInLastChain = false;

  /**
   * PL-03 批次 B：本轮起播前的容器能力判定（`null` = 未判定，不是「能播」也不是「不能播」）。
   *
   * 留在实例上而不是只用于闸门：播放诊断（批次 E）与失败面板都要读它，而判定本身依赖
   * 当时的引擎选择（原生 / WebView / 浏览器），事后重算会得到不同结论。
   */
  private capabilityAssessment: PlaybackCapabilityAssessment | null = null;

  /**
   * PL-03 批次 E：本轮实际走过的引擎链（`['native','video']` 读作「原生试过又交回内置」）。
   *
   * 闸门拦下时它是空的——「一个引擎都没创建」正是批次 B 要在诊断里看见的那件事，事后从
   * `engineKind` 反推不出来（那个字段只说终点，不说经过了谁）。首帧重备、网络重试、本地停滞
   * 复位都会重开一条链：报错读数要说的是「刚失败的这次尝试」怎么走的，历史在决策链事件里。
   */
  private engineChain: string[] = [];

  /** 加载代次：load() 入口递增，await 后校验，过期则中止（防止卸载后僵尸播放） */
  private loadSeq = 0;
  /** 引擎链代次：每次 attachEngine 递增，旧引擎回调不得写入当前加载/播放状态 */
  private engineAttempt = 0;
  /** 当前正在加载的引擎代次；网络重试/本地复位也走 attachEngine，不能只看顶层 state */
  private engineLoadingAttempt: number | null = null;

  private readonly subtitles: SubtitleManager;
  private readonly progress: ProgressReporter;
  /** 缓存最近一次字幕文本，跳过同一 cue 内的重复 emit */
  private lastSubtitleText = '';
  /** 双语副轨同一条闸门（X11）：两条轨各自判变化，否则副轨更新会被主轨没变的文本吞掉 */
  private lastSecondarySubtitleText = '';
  readonly fullscreen: FullscreenController;
  readonly orientation: OrientationController;
  private recognizer: GestureRecognizer | null = null;

  private destroyed = false;

  constructor(private readonly deps: PlayerControllerDeps) {
    this.subtitles = new SubtitleManager(
      this.deps.fetchSubtitleText ? { fetchText: this.deps.fetchSubtitleText } : {},
    );
    this.progress = new ProgressReporter({
      save: (snapshot, meta) => {
        const opts = this.options;
        if (!opts) return;
        return this.deps.onProgress(snapshot, opts, meta);
      },
    });
    this.fullscreen = new FullscreenController({
      onChange: (fs) => this.emit('fullscreenchange', { fullscreen: fs }),
      // AC-52：全屏隐藏状态栏并切沉浸式，退出恢复。异常不得阻断全屏（FullscreenController 已兜底）
      onEnter: async () => {
        await this.deps.setStatusBarVisible?.(false);
        await this.deps.setImmersive?.(true);
      },
      onExit: async () => {
        await this.deps.setImmersive?.(false);
        await this.deps.setStatusBarVisible?.(true);
      },
    });
    this.fullscreen.bind();
    this.orientation = new OrientationController();
  }

  /* ================= 事件 ================= */

  on<K extends PlayerEventName>(event: K, cb: PlayerListener<K>): () => void {
    const set = this.listeners.get(event) ?? new Set<(payload: never) => void>();
    set.add(cb as (payload: never) => void);
    this.listeners.set(event, set);
    return () => {
      set.delete(cb as (payload: never) => void);
    };
  }

  private emit<K extends PlayerEventName>(event: K, payload: PlayerEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      try {
        (cb as (p: PlayerEventMap[K]) => void)(payload);
      } catch {
        /* 单个订阅者异常不影响其它订阅者 */
      }
    }
  }

  /* ================= 挂载与加载 ================= */

  mount(container: HTMLElement): void {
    this.container = container;
    if (!this.videoHost) {
      const host = document.createElement('div');
      host.className = 'player-canvas';
      host.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;';
      this.videoHost = host;
    }
    // 视频挂到设计约定的 `[data-player-host]`（位于 PlayerSurface 内部），
    // 让亮度遮罩/字幕等兄弟元素自然叠加在画面之上；找不到时回退容器（测试/兜底）。
    const target = container.querySelector<HTMLElement>('[data-player-host]') ?? container;
    if (this.videoHost.parentElement !== target) target.appendChild(this.videoHost);
    this.engine?.attach(this.videoHost);
    this.fullscreen.setElement(container);
  }

  async load(opts: PlayerLoadOptions): Promise<void> {
    if (this.destroyed) throw new AppError('E_INVALID_STATE', '播放器已销毁');
    // 递增加载代次：await 后校验，过期则中止（防止卸载后僵尸播放）
    const seq = ++this.loadSeq;
    // PL-02 批次 C：换内容 = 先按旧令牌落盘，再清采样状态、绑新令牌。顺序反了就等于
    // 把旧集最后那个位置写进新一集。`restartLocalPlayback` 不调本方法（同集重备），不受影响。
    if (this.options && this.options !== opts) {
      await this.progress.flush().catch(() => undefined);
      if (this.destroyed || seq !== this.loadSeq) {
        throw new AppError('E_ABORTED', '播放已切换，本次加载作废');
      }
    }
    this.progress.resetForLoad();
    this.progress.bind(opts.progressIdentity ?? null);
    // X9：复读区间属于「这一集」。切集走的是同一个控制器（路由参数变更，页面不重建），
    // 不清等于拿旧集的两个点在新集里来回定位——第一秒就被拽走，越界那轮还写成完播。
    if (this.options && this.options.episodeId !== opts.episodeId) this.loopRange = null;
    // 切集/切线路：取消上一轮尚未触发的网络重试，避免旧重试把新加载顶掉（REV-06）
    this.clearRetryTimer();
    // 上一集的预载对新集已过期（CHG-21）：放开去重，让本轮重新为下一集取一次址
    this.preloadEpisodeId = null;
    // 黑屏检测按「每次加载」重置
    this.clearNoVideoCheck();
    this.clearFirstFrameWait();
    this.firstFrameRecovered = false;
    this.firstFrameWaitCanceled = false;
    this.configureLoadedEngine = null;
    this.loadCompleted = false;
    // P0-2：停滞自愈按「每次加载」重置（复位机会不得跨集复用）
    this.stopStallWatchdog();
    this.stallRecovered = false;
    // OPT-26（P2-⑫）：在线停滞的上报机会同样按「每次加载」发放
    this.stallNoticeIssued = false;
    // FIX-PLAY-C2：解码容错机会同样按「每次加载」重置
    this.localDecodeRecovered = false;
    this.rawTsSeekUnreliable = false;
    this.reportedDurationSec = 0;
    this.syncPlaybackCapabilities();
    this.clearSeekSettle();
    this.setState('loading');
    this.options = opts;
    this.networkRetries = 0;
    this.lastSubtitleText = '';
    this.lastSecondarySubtitleText = '';
    // EXT-07：切集清空内嵌轨道，避免上一集的字幕/音轨留在菜单里
    this.setEmbeddedTracks(emptyEmbeddedTracks());
    this.subtitles.setTracks(opts.playback.subtitles);
    this.emitSubtitleState('');

    try {
      await this.attachEngine(opts.playback);
      // 加载期间被更新的加载/销毁取消：不覆盖新状态、不误报错误
      if (this.destroyed || seq !== this.loadSeq) {
        throw new AppError('E_ABORTED', '播放已切换，本次加载作废');
      }
      let start = this.resolveStartPosition(opts);
      const prepositionedByEngine = (opts.playback.startPositionMs ?? 0) > 0;
      let rawTsRestartNeeded = false;
      const configureEngine = (): void => {
        const rawTsPrepositioned = this.isRawTsPlayback()
          && prepositionedByEngine
          && start > 0
          && Math.abs((this.engine?.getCurrentTime() ?? 0) - start) > SEEK_SETTLE_TOLERANCE_SEC;
        if (rawTsPrepositioned) {
          start = 0;
          rawTsRestartNeeded = true;
          this.markRawTsSeekUnreliable();
        }
        // P0-3：原生引擎把续播位置随 prepare 一起下发了（NativeEngine.load → startPositionMs），
        // 这里再 seek 一次等于二次定位——本地大文件上每次定位都要重扫容器并重启硬解，
        // 起播因此多卡 1~3 秒。位置已由引擎预置时跳过补 seek。
        if (start > 0 && !(this.engineKind === 'native' && prepositionedByEngine)) {
          this.engine?.seek(start);
        }
        this.engine?.setRate(this.rate);
        this.engine?.setVolume(this.volume);
        this.engine?.setResizeMode(this.resizeMode);
      };
      this.configureLoadedEngine = configureEngine;
      configureEngine();
      if (rawTsRestartNeeded) {
        await this.restartLocalPlayback(0, 0, '此旧文件不支持可靠续播，正在从头播放', false);
        return;
      }
      if (this.firstFrameSeen || this.audioOnly || this.videoTrackAbsent) {
        this.finishLoad(seq);
      }
    } catch (e) {
      // 预检被更新的加载/销毁取消：不覆盖新状态、不误报错误
      if (e instanceof AppError && e.code === 'E_ABORTED') throw e;
      const error = toErrorShape(
        e instanceof AppError ? e : new AppError('E_DECODE', '视频加载失败，请尝试切换线路', { cause: e }),
      );
      this.setState('error');
      this.emit('error', error);
      throw e instanceof AppError ? e : new AppError('E_DECODE', error.message, { cause: e });
    }
  }

  private finishLoad(seq: number): void {
    const opts = this.options;
    if (this.destroyed || seq !== this.loadSeq || this.loadCompleted || !opts) return;
    this.loadCompleted = true;
    this.emitPendingReady();
    this.setState('ready');
    this.progress.update(this.engine?.getCurrentTime() ?? 0, this.engine?.getDuration() ?? 0);
    this.progress.start();
    this.emit('loaded', { episodeId: opts.episodeId });
    this.preloadNext();
  }

  /**
   * OPT-26（P0-②-2）：引擎链日志字段。
   *
   * 真机「格式不支持」那一轮，界面报了错、日志里却一行查不到是哪个引擎在什么地址上
   * 拒的——回退是静默的，失败没有落盘。字段口径固定成「错误码 + 子原因 + 原文 + 地址」，
   * 地址由 logger 统一脱敏（`redactUrl`），签名不会进日志。
   */
  private engineErrorFields(playback: PlaybackSource, error: unknown): Record<string, unknown> {
    const shape = toErrorShape(error, 'E_DECODE');
    return {
      code: shape.code,
      message: shape.message,
      reason: shape.reason ?? null,
      detail: shape.detail ?? null,
      httpStatus: shape.httpStatus ?? null,
      format: playback.format,
      isLocal: playback.isLocal === true,
      url: playback.url,
    };
  }

  /**
   * P1-②-3：两个引擎都没播起来时的错误归属。
   *
   * 结论以**原生**原因为准（原生是 ExoPlayer，能力上限比 WebView 的 `<video>` 高；它说
   * 「拿不到地址/网络断了」时，内置那句 code 4 只是同一次失败的下游症状），原生只给出
   * 泛化的 E_DECODE 时沿用内置结论。两边原文一起留在 detail（`原生: X；内置: Y`）：
   * 面板读结论，日志与导出看全貌，事后不再靠猜是哪一个引擎拒的。
   *
   * `E_ABORTED` / `E_CANCELED` 不是失败原因（加载期间被销毁或被新一轮取代），不参与归属。
   */
  private engineChainError(nativeError: unknown, webviewError: unknown): AppError {
    const native = toErrorShape(nativeError, 'E_DECODE');
    const webview = toErrorShape(webviewError, 'E_DECODE');
    const abortive: ErrorCode[] = ['E_ABORTED', 'E_CANCELED'];
    if (abortive.includes(native.code)) return new AppError(webview.code, webview.message, {
      detail: webview.detail,
      reason: webview.reason,
      httpStatus: webview.httpStatus,
      retryable: webview.retryable,
      cause: webviewError,
    });
    const lead = DETERMINISTIC_NATIVE_CODES.has(native.code) ? native : webview;
    return new AppError(lead.code, lead.message, {
      detail: `原生: ${native.message}；内置: ${webview.message}`,
      reason: lead.reason,
      httpStatus: lead.httpStatus,
      retryable: lead.retryable,
      cause: webviewError,
    });
  }

  private assertEngineAttempt(attempt: number): void {
    if (this.destroyed || attempt !== this.engineAttempt) {
      throw new AppError('E_ABORTED', '播放器已切换，本次加载作废');
    }
  }

  /**
   * 起新引擎前等上一代实例释放完（PL-04 批次 B）。
   * 没注入、已落地、或超过上限都直接放行——这是优化不是门禁。
   */
  private async awaitPriorRelease(): Promise<void> {
    const pending = this.deps.priorRelease?.();
    if (!pending) return;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      pending.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PRIOR_RELEASE_WAIT_MS);
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
    logger.info('attachEngine: 上一代释放交接', { waitedMs: Date.now() - startedAt });
  }

  private async disposeLoadingEngine(engine: PlayableEngine): Promise<void> {
    try {
      await engine.destroy();
    } catch (e) {
      logger.warn('destroy: loading engine.destroy 抛错', e);
    } finally {
      if (this.loadingEngine === engine) this.loadingEngine = null;
    }
  }

  /** 根据格式与原生能力选择引擎并 attach/load */
  private async attachEngine(playback: PlaybackSource): Promise<void> {
    const attempt = ++this.engineAttempt;
    this.engineLoadingAttempt = attempt;
    this.reportedDurationSec = 0;
    this.syncPlaybackCapabilities();
    this.clearFirstFrameWait();
    this.firstFrameWaitCanceled = false;
    this.firstFrameSeen = false;
    this.videoTrackAbsent = false;
    this.metadataReady = false;
    this.pendingReadyDuration = null;
    // 解析层应已把网页播放页换回直链；走到这里仍是页面说明解析失败，
    // 快速报错交给容错链换线/换源，不让两个引擎对着 HTML 白等超时。
    // P1-②-3：原生这一跳的失败要留到链尾——两个引擎都没播起来时，结论按原生原因归类
    let nativeAttemptError: unknown = null;
    this.nativeAttemptedInLastChain = false;
    this.engineChain = [];
    if (isWebPlayPageUrl(playback.url)) {
      throw new AppError('E_NO_PLAY_URL', '播放地址仍是网页播放页，未解析到视频直链');
    }
    const format = playback.format === 'other' ? guessFormatFromUrl(playback.url) ?? 'mp4' : playback.format;

    await this.destroyEngine();
    await this.awaitPriorRelease();
    this.assertEngineAttempt(attempt);

    const host = this.videoHost ?? this.container;
    if (!host) throw new AppError('E_INVALID_STATE', '播放器容器未挂载');

    // v1.8 优化：原生引擎支持 DASH/DRM，只在 WebView 引擎路径上做前置检查
    // P0-4：本地文件一律优先原生引擎。WebView 的 <video> 对 `file://` 大文件支持参差
    // （`.ts` 直接解不了封装，`.mp4` 的 seek 与硬件解码也不受控），ExoPlayer 走
    // FileDataSource + 硬解， seek 精确、后台可续播。
    const preferNativeForLocal = playback.isLocal;
    const wantsNativeEngine = this.options?.preferNativeEngine === true || preferNativeForLocal;
    const nativeStatus = wantsNativeEngine ? await getExoPlayerStatus() : null;
    const useNativeEngine = wantsNativeEngine && nativeStatus?.available === true;
    this.assertEngineAttempt(attempt);
    if (nativeStatus) {
      logger.info('原生播放器能力状态', {
        ...nativeStatus,
        preferNativeEngine: this.options?.preferNativeEngine === true,
        local: playback.isLocal,
      });
    }

    // 位置轴先算：P1-5 的措辞与批次 B 的闸门都要按它分档（原生在跑 / 原生壳里的 WebView / 纯网页端）。
    const capabilityPlatform = playbackPlatformOf(useNativeEngine, isAndroid());

    // P1-5：离线裸 .ts 只有原生引擎能解。原生不可用（安全模式 / 插件缺失 / 非 Android）
    // 时直接报错，不要让 WebView 的 <video> 对着必然失败的文件等满元数据超时。
    if (playback.isLocal && format === 'ts' && !useNativeEngine) {
      if (nativeStatus?.reason === 'safe_mode') {
        throw new AppError('E_INVALID_STATE', '安全模式已关闭原生播放器', {
          detail: 'safe mode active: native player disabled',
          retryable: false,
        });
      }
      if (capabilityPlatform === 'web') {
        // PL-03 批次 D：纯网页端没有「换原生播放器」这条路——那句建议在这台设备上根本走不通。
        // 措辞与批次 B 的闸门共用 `containerUnsupportedMessage`，出路是换 Android 端或转封装。
        throw new AppError('E_UNSUPPORTED_FORMAT', containerUnsupportedMessage('ts', 'web'), {
          reason: 'container_unsupported',
          detail: '浏览器 <video> 没有 MPEG-TS 解封装器',
          retryable: false,
        });
      }
      // OPT-26（P0-②-1）：这是本机能力档位问题，带子原因才不会套上种子的文案与出口
      throw new AppError('E_UNSUPPORTED_FORMAT', '该离线文件需要原生播放器，当前不可用', {
        reason: 'player_capability',
      });
    }

    // PL-03 批次 B：容器这一层确定解不开时，不创建任何引擎、不等元数据超时。
    // 闸门只吃 `unplayable`——`unknown` 与「未判定」一律照常走链（三态纪律：判错的代价
    // 由批次 C 的失败归因承担，而不是由预检承担）。放在 P1-5 之后，是因为那一档还有
    // 「安全模式关了原生播放器」这种更准的结论要保住。
    const capability = assessLocalPlayback(playback, {
      platform: capabilityPlatform,
      nativeAvailable: nativeStatus?.available === true,
    });
    this.capabilityAssessment = capability;
    if (capability?.verdict === 'unplayable') {
      logger.warn('播放能力预检：容器层判死，未创建引擎', {
        container: capability.container,
        evidence: capability.evidence,
        reason: capability.reason,
        platform: capabilityPlatform,
        isLocal: playback.isLocal === true,
        url: playback.url,
      });
      throw new AppError('E_UNSUPPORTED_FORMAT', containerUnsupportedMessage(capability.container, capabilityPlatform), {
        // MuMu 验收 D3：容器判死分两档出口。能力探测点名「根本不是视频」（HTML 页等）时
        // 必须带上这个子原因，否则失败面板会把「转封装成 MP4」的容器文案套到一个网页文件上。
        reason: capability.reason === 'not_video_content' ? 'not_video_content' : 'container_unsupported',
        detail: `容器=${capability.container}，证据=${capability.evidence}，成因=${capability.reason}`,
        retryable: false,
      });
    }

    // AC-40：WebView 路径在创建任何引擎前完成两级前置检查，命中即拒绝——
    // 1) URL 级：DASH(.mpd) / 地址内嵌的 SAMPLE-AES 标记，不发请求；
    // 2) 清单级：拉取 m3u8 文本识别 `#EXT-X-KEY:METHOD=SAMPLE-AES`（预检失败一律放行，
    //    绝不把网络抖动误判成 DRM）。
    // 每次进入 attachEngine 先让上一轮预检作废，避免切集/重试时旧结果覆盖新播放。
    const preflightEpoch = this.supersedePreflight();
    if (!useNativeEngine) {
      assertSourceSupported(playback.url);
      await this.runManifestPreflight(playback, preflightEpoch);
    }
    this.assertEngineAttempt(attempt);

    /*
     * v1.8/CHG-25：实验性原生引擎（ExoPlayer surface 模式）。
     * 开关由 View 经 PlayerLoadOptions 注入（本层不读 Service/设置，保持分层约束）；
     * 不可用或加载失败时**静默回退**下方 WebView 分支并发 notice——
     * 不计为播放失败，避免误触发 PlayerView 的换线/换源兜底（FR-53）。
     * v1.8 优化：原生引擎支持 DASH/DRM，跳过前置检查
     */
    if (useNativeEngine) {
      this.nativeAttemptedInLastChain = true;
      const nativeEngine = new NativeEngine({
        onLoadedMetadata: (duration, hasVideoTrack) =>
          this.handleLoadedMetadata(attempt, duration, { hasVideoTrack }),
        onTimeUpdate: (currentTime, duration, buffered) =>
          this.handleTimeUpdate(currentTime, duration, buffered),
        onWaiting: () => this.emit('statechange', { playing: true, waiting: true }),
        onEnded: () => this.handleEnded(),
        onError: (error) => this.handleEngineError(error, attempt),
        onQualitiesChange: (qualities) => this.emit('qualitychange', { quality: this.quality, levels: qualities }),
        // EXT-07：内嵌字幕/音轨状态（两个原生引擎构造点都要接）
        onEmbeddedTracksChange: (state) => this.setEmbeddedTracks(state),
        // P1-a：原生侧回报"seek 后画面落地"，立即收口等待态并写历史
        onSeekSettled: ({ targetMs, positionMs }) =>
          this.verifySeekPosition(targetMs / 1000, positionMs / 1000),
        onFirstFrame: (positionSec) => this.handleFirstFrame(attempt, positionSec),
        // B1：原生侧播放意图变化（通知栏/线控/音频焦点）与上下集指令
        onPlayingChange: (playing) => this.handleRemotePlaying(playing),
        onRemoteCommand: (command) => this.emit('remotecommand', { command }),
      });
      nativeEngine.attach(host);
      nativeEngine.setMediaInfo(this.mediaInfoOf());
      // 切集重建引擎后，后台播放/纯音频开关必须重放，否则用户设置被静默重置
      nativeEngine.setBackgroundPlayback(this.backgroundPlayback);
      nativeEngine.setAudioOnly(this.audioOnly);
      this.assertEngineAttempt(attempt);
      this.loadingEngine = nativeEngine;
      this.setNativeAttempt(true, attempt);
      try {
        await this.withMetadataTimeout(nativeEngine.load(playback), NATIVE_METADATA_TIMEOUT_MS);
        this.assertEngineAttempt(attempt);
        this.engineLoadingAttempt = null;
        this.engine = nativeEngine;
        if (this.loadingEngine === nativeEngine) this.loadingEngine = null;
        this.setEngineKind('native');
        this.replayEmbeddedTracksAfterPromotion();
        this.quality = QUALITY_AUTO;
        this.emit('qualitychange', { quality: QUALITY_AUTO, levels: [] });
        this.progress.update(nativeEngine.getCurrentTime(), nativeEngine.getDuration());
        return;
      } catch (nativeError) {
        const nativeShape = toErrorShape(nativeError, 'E_DECODE');
        if (this.destroyed || attempt !== this.engineAttempt
          || nativeShape.code === 'E_ABORTED' || nativeShape.code === 'E_CANCELED') {
          await this.disposeLoadingEngine(nativeEngine);
          this.setNativeAttempt(false, attempt);
          throw new AppError('E_ABORTED', '播放器已切换，本次加载作废');
        }
        await this.disposeLoadingEngine(nativeEngine);
        this.setNativeAttempt(false, attempt);
        this.assertEngineAttempt(attempt);
        nativeAttemptError = nativeError;
        if (format === 'hls' && isStaleAddressStatus(nativeShape.httpStatus)) {
          // 地址失效不是「原生解不了、换 WebView 试试」：WebView 拿的是同一个坏 URL，
          // 只会把同一次 401 再撞一遍（实测三条重复 NativeEngine.error + hls.js fragLoadError）。
          // 这里抛出交给页面作废缓存重新解析，不做引擎回退。
          logger.warn('原生 HLS 地址失效，交回页面重新获取', {
            ...this.engineErrorFields(playback, nativeError),
            from: 'native',
            to: 'resolve',
          });
          throw nativeError instanceof AppError
            ? nativeError
            : new AppError(nativeShape.code, nativeShape.message, {
                detail: nativeShape.detail,
                retryable: nativeShape.retryable,
                httpStatus: nativeShape.httpStatus,
                cause: nativeError,
              });
        }
        // PL-01：content:// document URI 只有 ExoPlayer 能读（WebView 没有 content access 配置），
        // 与裸 TS 同档处理——直接给结论，不能静默回退让用户白等元数据超时。
        const localOnly = playback.isLocal && (format === 'ts' || playback.localScheme === 'content');
        logger.warn('引擎回退：原生引擎加载失败', {
          ...this.engineErrorFields(playback, nativeError),
          from: 'native',
          to: localOnly ? 'none' : 'webview',
        });
        // P1-5：离线裸 .ts 与 content:// 只有原生引擎解得开（WebView 的 <video> 既不认 MPEG-TS，
        // 也没有 content access 配置）。静默回退等于让 <video> 对着必然失败的文件白等 20s 元数据
        // 超时，用户看到的就是"点了播放一直卡住"——这里直接给明确结论。
        if (localOnly) {
          if (isSafeModeError(nativeShape)) {
            throw nativeError instanceof AppError
              ? nativeError
              : new AppError(nativeShape.code, nativeShape.message, {
                  detail: nativeShape.detail,
                  retryable: nativeShape.retryable,
                  cause: nativeError,
                });
          }
          // PL-03 批次 D：能走到这里说明原生引擎**已经试过并失败了**，再说「需要原生播放器，
          // 当前不可用」就是假结论（那台设备上原生播放器明明是可用的）。措辞改成陈述已发生的事实，
          // detail 取原生那跳的桥接原文（`E_DECODE` 的 message 恒是「原生引擎加载失败」，没有信息量）。
          //
          // PL-03 批次 C 真机补档：先分掉「文件本身读不到」这一族。原生对失效的 SAF 文档抛的是
          // `java.io.FileNotFoundException: Missing file for …`，那是「文件不在了」，不是「本机解不开」——
          // 说成能力问题会把用户支去换版本、重下，而真正要做的是重扫目录或重新授权。
          const lossCode = localFileLossCodeOf(`${nativeShape.detail ?? ''} ${nativeShape.message ?? ''}`);
          if (lossCode) {
            throw new AppError(lossCode, undefined, {
              detail: nativeShape.detail || nativeShape.message,
              cause: nativeError,
            });
          }
          throw new AppError('E_UNSUPPORTED_FORMAT', '原生播放器没能打开这个文件，网页内核也读不到它', {
            detail: nativeShape.detail || nativeShape.message,
            reason: 'player_capability',
          });
        }
        this.emit('notice', { message: nativeLoadNotice(nativeShape) });
        // P0-1③：确要走 WebView 了才等这一帧——上面可能直接抛出（地址失效 / 离线 .ts），
        // 那种情况下不存在"下一次起播"，不该白等。
        await waitForEngineHandoff();
        this.assertEngineAttempt(attempt);
        // 落入下方 WebView 分支继续加载
      }
    } else if (this.options?.preferNativeEngine === true && nativeStatus) {
      this.emit('notice', { message: nativeStatusNotice(nativeStatus) });
    }

    // P0-7: 有头 HLS 强制 hls.js（原生 <video> 无法注入头）
    const hasHeaders = Object.keys(playback.headers ?? {}).length > 0;
    const useHls = format === 'hls' && (!canPlayNativeHls() || hasHeaders);
    // v1.8 优化：WebView 引擎加载失败时自动降级到原生引擎（如果可用且未尝试过）
    let webviewFailed = false;
    let webviewError: unknown = null;
    if (useHls) {
      const supported = await isHlsSupported();
      this.assertEngineAttempt(attempt);
      if (!supported) {
        throw new AppError('E_UNSUPPORTED_FORMAT', '当前环境不支持 HLS 播放', {
          reason: 'player_capability',
        });
      }
      const hlsEngine = new HlsEngine({
        onLoadedMetadata: (duration, videoWidth, videoHeight) =>
          this.handleLoadedMetadata(attempt, duration, { videoWidth, videoHeight }),
        onTimeUpdate: (currentTime, duration, buffered) =>
          this.handleTimeUpdate(currentTime, duration, buffered),
        onPlay: () => this.setState('playing'),
        onPause: () => this.handlePause(),
        onWaiting: () => this.emit('statechange', { playing: true, waiting: true }),
        onPlaying: () => {
          this.emit('statechange', { playing: true, waiting: false });
          this.setState('playing');
        },
        onEnded: () => this.handleEnded(),
        onError: (error) => this.handleEngineError(error, attempt),
        onFirstFrame: () => this.handleFirstFrame(attempt),
        onQualityChange: (quality, levels) => {
          this.quality = quality;
          this.emit('qualitychange', { quality, levels });
        },
      });
      hlsEngine.attach(host);
      this.loadingEngine = hlsEngine;
      // PL-03 批次 E：链上记的是「创建过谁」，不是「谁成功了」——失败的那一跳才是排查要的
      this.noteEngineStep('hls');
      try {
        await this.withMetadataTimeout(hlsEngine.load(playback), HLS_METADATA_TIMEOUT_MS);
        this.assertEngineAttempt(attempt);
        this.engineLoadingAttempt = null;
        this.engine = hlsEngine;
        if (this.loadingEngine === hlsEngine) this.loadingEngine = null;
        this.setEngineKind('hls');
        this.progress.update(0, hlsEngine.getDuration());
        return;
      } catch (e) {
        const shape = toErrorShape(e, 'E_DECODE');
        if (this.destroyed || attempt !== this.engineAttempt
          || shape.code === 'E_ABORTED' || shape.code === 'E_CANCELED') {
          await this.disposeLoadingEngine(hlsEngine);
          throw new AppError('E_ABORTED', '播放器已切换，本次加载作废');
        }
        logger.warn('内置引擎（hls.js）加载失败', this.engineErrorFields(playback, e));
        await this.disposeLoadingEngine(hlsEngine);
        this.assertEngineAttempt(attempt);
        webviewFailed = true;
        webviewError = e;
      }
    } else {
      const videoEngine = new VideoEngine({
        onLoadedMetadata: (duration, videoWidth, videoHeight) =>
          this.handleLoadedMetadata(attempt, duration, { videoWidth, videoHeight }),
        onTimeUpdate: (currentTime, duration, buffered) =>
          this.handleTimeUpdate(currentTime, duration, buffered),
        onPlay: () => this.setState('playing'),
        onPause: () => this.handlePause(),
        onWaiting: () => this.emit('statechange', { playing: true, waiting: true }),
        onPlaying: () => {
          this.emit('statechange', { playing: true, waiting: false });
          this.setState('playing');
        },
        onEnded: () => this.handleEnded(),
        onError: (error) => this.handleEngineError(error, attempt),
        onFirstFrame: () => this.handleFirstFrame(attempt),
      });
      videoEngine.attach(host);
      this.loadingEngine = videoEngine;
      this.noteEngineStep('video');
      try {
        await this.withMetadataTimeout(videoEngine.load(playback));
        this.assertEngineAttempt(attempt);
        this.engineLoadingAttempt = null;
        this.engine = videoEngine;
        if (this.loadingEngine === videoEngine) this.loadingEngine = null;
        this.setEngineKind('video');
        this.quality = QUALITY_AUTO;
        this.emit('qualitychange', { quality: QUALITY_AUTO, levels: [] });
        return;
      } catch (e) {
        const shape = toErrorShape(e, 'E_DECODE');
        if (this.destroyed || attempt !== this.engineAttempt
          || shape.code === 'E_ABORTED' || shape.code === 'E_CANCELED') {
          await this.disposeLoadingEngine(videoEngine);
          throw new AppError('E_ABORTED', '播放器已切换，本次加载作废');
        }
        logger.warn('内置引擎（<video>）加载失败', this.engineErrorFields(playback, e));
        await this.disposeLoadingEngine(videoEngine);
        this.assertEngineAttempt(attempt);
        webviewFailed = true;
        webviewError = e;
      }
    }

    // v1.8 优化：WebView 引擎失败后自动降级到原生引擎
    const fallbackNativeStatus = webviewFailed && this.options?.preferNativeEngine !== true
      ? await getExoPlayerStatus()
      : null;
    this.assertEngineAttempt(attempt);
    if (webviewFailed && fallbackNativeStatus?.available === true) {
      logger.warn('引擎回退：内置引擎失败，降级原生引擎', {
        ...this.engineErrorFields(playback, webviewError),
        from: 'webview',
        to: 'native',
      });
      this.emit('notice', { message: '内置引擎加载失败，自动切换到原生引擎' });
      // P0-1③：`<video>` 刚从这个 host 上摘掉，原生 overlay 的 SurfaceView 不要同一帧盖上去
      await waitForEngineHandoff();
      this.assertEngineAttempt(attempt);
      this.nativeAttemptedInLastChain = true;
      const nativeEngine = new NativeEngine({
        onLoadedMetadata: (duration, hasVideoTrack) =>
          this.handleLoadedMetadata(attempt, duration, { hasVideoTrack }),
        onTimeUpdate: (currentTime, duration, buffered) =>
          this.handleTimeUpdate(currentTime, duration, buffered),
        onWaiting: () => this.emit('statechange', { playing: true, waiting: true }),
        onEnded: () => this.handleEnded(),
        onError: (error) => this.handleEngineError(error, attempt),
        onQualitiesChange: (qualities) => this.emit('qualitychange', { quality: this.quality, levels: qualities }),
        // EXT-07：WebView 失败降级到原生时同样要接轨道状态
        onEmbeddedTracksChange: (state) => this.setEmbeddedTracks(state),
        onSeekSettled: ({ targetMs, positionMs }) =>
          this.verifySeekPosition(targetMs / 1000, positionMs / 1000),
        onFirstFrame: (positionSec) => this.handleFirstFrame(attempt, positionSec),
        // B1：原生侧播放意图变化（通知栏/线控/音频焦点）与上下集指令
        onPlayingChange: (playing) => this.handleRemotePlaying(playing),
        onRemoteCommand: (command) => this.emit('remotecommand', { command }),
      });
      nativeEngine.attach(host);
      nativeEngine.setMediaInfo(this.mediaInfoOf());
      // 切集重建引擎后，后台播放/纯音频开关必须重放，否则用户设置被静默重置
      nativeEngine.setBackgroundPlayback(this.backgroundPlayback);
      nativeEngine.setAudioOnly(this.audioOnly);
      this.assertEngineAttempt(attempt);
      this.loadingEngine = nativeEngine;
      this.setNativeAttempt(true, attempt);
      try {
        await this.withMetadataTimeout(nativeEngine.load(playback), NATIVE_METADATA_TIMEOUT_MS);
        this.assertEngineAttempt(attempt);
        this.engineLoadingAttempt = null;
        this.engine = nativeEngine;
        if (this.loadingEngine === nativeEngine) this.loadingEngine = null;
        this.setEngineKind('native');
        this.replayEmbeddedTracksAfterPromotion();
        this.quality = QUALITY_AUTO;
        this.emit('qualitychange', { quality: QUALITY_AUTO, levels: [] });
        this.progress.update(nativeEngine.getCurrentTime(), nativeEngine.getDuration());
        return;
      } catch (nativeError) {
        const nativeShape = toErrorShape(nativeError, 'E_DECODE');
        if (this.destroyed || attempt !== this.engineAttempt
          || nativeShape.code === 'E_ABORTED' || nativeShape.code === 'E_CANCELED') {
          await this.disposeLoadingEngine(nativeEngine);
          this.setNativeAttempt(false, attempt);
          throw new AppError('E_ABORTED', '播放器已切换，本次加载作废');
        }
        await this.disposeLoadingEngine(nativeEngine);
        this.setNativeAttempt(false, attempt);
        this.assertEngineAttempt(attempt);
        // P1-②-3：归属以两边合判为准，日志同一行既给两边现场也给最终结论
        const chained = this.engineChainError(nativeError, webviewError);
        logger.error('播放引擎加载失败：原生降级也未通过', {
          ...this.engineErrorFields(playback, nativeError),
          webview: toErrorShape(webviewError, 'E_DECODE').code,
          webviewMessage: toErrorShape(webviewError, 'E_DECODE').message,
          attributedCode: chained.code,
          attributedDetail: chained.detail,
        });
        throw chained;
      }
    }

    // 原生引擎不可用时抛内置原始错误；原生也试过则同样按两边合判（P1-②-3）
    const exhausted =
      nativeAttemptError === null ? null : this.engineChainError(nativeAttemptError, webviewError);
    logger.error('播放引擎加载失败：回退链已用尽', {
      ...this.engineErrorFields(playback, webviewError),
      nativeAttempted: nativeAttemptError !== null,
      attributedCode: exhausted?.code ?? null,
      attributedDetail: exhausted?.detail ?? null,
    });
    throw exhausted ?? webviewError;
  }

  /** 作废上一轮清单预检（切集/重试/销毁）：取消在飞请求并递增代次 */
  private supersedePreflight(): number {
    this.preflightEpoch += 1;
    this.preflightAbort?.abort();
    this.preflightAbort = null;
    return this.preflightEpoch;
  }

  /**
   * 清单级 DRM 预检（AC-40 / REV-27）。
   *
   * 只有 m3u8 会真正发请求；`.mp4`/`.webm` 在 `scanManifestForDrm` 内直接返回空结果。
   * master playlist 会继续拉取变体清单做同口径断言（加密标记通常写在变体里），
   * 命中即抛 `E_DRM_PROTECTED`，调用方在创建 hls/video 实例之前中止。
   * 子清单拉取失败不判 DRM；期间被更新的加载取代时抛 `E_ABORTED`（由 `load()` 静默处理）。
   */
  private async runManifestPreflight(playback: PlaybackSource, epoch: number): Promise<void> {
    const controller = new AbortController();
    this.preflightAbort = controller;
    try {
      const scan = await scanManifestForDrm(playback.url, {
        headers: playback.headers,
        signal: controller.signal,
      });
      if (epoch !== this.preflightEpoch) throw new AppError('E_ABORTED', '播放已切换，本次预检作废');
      // DASH / URL 级标记；顶层清单命中也在 detectUnsupportedSource 内覆盖
      assertSourceSupported(playback.url, scan.manifestText);
      if (scan.drm) throw new AppError('E_DRM_PROTECTED', undefined, { retryable: false });
    } finally {
      if (this.preflightAbort === controller) this.preflightAbort = null;
    }
  }

  private withMetadataTimeout(promise: Promise<void>, timeoutMs: number = LOAD_METADATA_TIMEOUT_MS): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new AppError('E_TIMEOUT', '加载超时，请检查网络后重试'));
      }, timeoutMs);
      promise.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  private resolveStartPosition(opts: PlayerLoadOptions): number {
    const duration = this.engine?.getDuration() ?? 0;
    if (duration <= 0) return Math.max(0, opts.startPositionSec);
    const ratio = opts.startPositionSec / duration;
    if (ratio <= RESUME_MIN_RATIO || ratio >= RESUME_MAX_RATIO) return 0;
    return opts.startPositionSec;
  }

  private isRawTsPlayback(): boolean {
    return this.options?.playback.isLocal === true && this.options.playback.format === 'ts';
  }

  getPlaybackCapabilities(): PlaybackCapabilities {
    const seekReliable = !(this.isRawTsPlayback() && this.rawTsSeekUnreliable);
    return {
      durationKnown: Number.isFinite(this.reportedDurationSec) && this.reportedDurationSec > 0,
      seekable: Number.isFinite(this.reportedDurationSec)
        && this.reportedDurationSec > 0
        && seekReliable,
      seekReliable,
    };
  }

  private syncPlaybackCapabilities(): void {
    const next = this.getPlaybackCapabilities();
    const current = this.playbackCapabilities;
    if (current.durationKnown === next.durationKnown
      && current.seekable === next.seekable
      && current.seekReliable === next.seekReliable) return;
    this.playbackCapabilities = next;
    this.emit('capabilitychange', next);
  }

  private markRawTsSeekUnreliable(): void {
    this.rawTsSeekUnreliable = true;
    this.syncPlaybackCapabilities();
  }

  private markFirstFrameSeen(): void {
    this.firstFrameSeen = true;
    if (this.noVideoReason === 'zero-frame') this.clearNoVideoNotice('zero-frame');
  }

  private handleFirstFrame(attempt: number, positionSec?: number): void {
    if (this.destroyed || attempt !== this.engineAttempt) return;
    const first = !this.firstFrameSeen;
    this.markFirstFrameSeen();
    if ((positionSec ?? this.engine?.getCurrentTime() ?? 0) > 0) this.scheduleNoVideoCheck();
    if (!first) return;
    if (this.engineLoadingAttempt === attempt
      || positionSec === undefined
      || !this.options
      || !this.isRawTsPlayback()) return;
    const start = this.resolveStartPosition(this.options);
    if (start > 0 && Math.abs(positionSec - start) > SEEK_SETTLE_TOLERANCE_SEC) {
      this.markRawTsSeekUnreliable();
      void this.restartLocalPlayback(0, 0, '此旧文件不支持可靠续播，正在从头播放');
    }
  }

  private handleLoadedMetadata(
    attempt: number,
    duration: number,
    video: { hasVideoTrack?: boolean; videoWidth?: number; videoHeight?: number } = {},
  ): void {
    if (this.destroyed || attempt !== this.engineAttempt) return;
    this.metadataReady = true;
    this.reportedDurationSec = Number.isFinite(duration) && duration > 0 ? duration : 0;
    this.syncPlaybackCapabilities();
    this.pendingReadyDuration = duration;
    const dimensionsKnown = video.videoWidth !== undefined && video.videoHeight !== undefined;
    if (video.hasVideoTrack === false
      || (video.hasVideoTrack === undefined && dimensionsKnown && video.videoWidth === 0 && video.videoHeight === 0)) {
      this.videoTrackAbsent = true;
    }
    this.progress.update(this.engine?.getCurrentTime() ?? 0, duration);
    // 原生引擎缓冲恢复只上报 ready（playWhenReady 未变，不会有 playing 事件）：
    // 播放态下 waiting 已在别处置真，这里收口，否则"正在缓冲"永挂
    if (this.state === 'playing') this.emit('statechange', { playing: true, waiting: false });
    if (this.loadCompleted) {
      this.pendingReadyDuration = null;
      this.emit('ready', { duration });
    }
  }

  private emitPendingReady(): void {
    const duration = this.pendingReadyDuration;
    if (duration === null) return;
    this.pendingReadyDuration = null;
    this.emit('ready', { duration });
  }

  private async waitForFirstFrame(seq: number): Promise<void> {
    for (let round = 0; round < 2; round += 1) {
      const ready = await this.observeFirstFrame(seq);
      if (this.destroyed || seq !== this.loadSeq) {
        throw new AppError('E_ABORTED', '播放已切换，本次加载作废');
      }
      if (this.firstFrameWaitCanceled) return;
      if (ready) return;
      if (round === 0 && !this.firstFrameRecovered) {
        this.firstFrameRecovered = true;
        this.emit('notice', { message: '未检测到画面，正在重试一次' });
        logger.warn('首帧超时，重备一次', {
          engine: this.engineKind,
          format: this.options?.playback.format,
          isLocal: this.options?.playback.isLocal === true,
          surface: this.nativeSurfaceDiagnostic(),
        });
        await this.attachEngine((this.options as PlayerLoadOptions).playback);
        if (this.destroyed || seq !== this.loadSeq) {
          throw new AppError('E_ABORTED', '播放已切换，本次加载作废');
        }
        if (this.firstFrameWaitCanceled) return;
        this.configureLoadedEngine?.();
        await this.engine?.play();
        continue;
      }
      if (!this.metadataReady) {
        throw new AppError('E_TIMEOUT', '首帧加载超时，请检查网络后重试');
      }
      this.reportNoVideoFromGate();
      return;
    }
  }

  private observeFirstFrame(seq: number): Promise<boolean> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let finished = false;
      const finish = (value: boolean): void => {
        if (finished) return;
        finished = true;
        if (this.firstFrameTimer !== null) clearTimeout(this.firstFrameTimer);
        this.firstFrameTimer = null;
        this.firstFrameCancel = null;
        resolve(value);
      };
      this.firstFrameCancel = () => {
        this.firstFrameWaitCanceled = true;
        finish(false);
      };
      const check = (): void => {
        if (finished) return;
        if (this.destroyed || seq !== this.loadSeq) {
          finish(false);
          return;
        }
        if (this.metadataReady && (this.audioOnly || this.videoTrackAbsent)) {
          finish(true);
          return;
        }
        if (this.metadataReady && this.engine?.canObserveFirstFrame?.() === false) {
          finish(true);
          return;
        }
        const stats = this.engine?.getFrameStats?.() ?? null;
        if (stats && stats.totalFrames > 0) this.markFirstFrameSeen();
        if (this.metadataReady && this.firstFrameSeen) {
          finish(true);
          return;
        }
        if (Date.now() - startedAt >= FIRST_FRAME_TIMEOUT_MS) {
          finish(false);
          return;
        }
        this.firstFrameTimer = setTimeout(check, FIRST_FRAME_POLL_MS);
      };
      check();
    });
  }

  private reportNoVideoFromGate(): void {
    if (this.noVideoReported) return;
    const stats = this.engine?.getFrameStats?.() ?? null;
    if (!stats || stats.totalFrames !== 0) return;
    this.noVideoReported = true;
    this.noVideoReason = 'zero-frame';
    const elapsedSec = this.engine?.getCurrentTime() ?? 0;
    logger.warn('未检测到画面：首帧闸门判定为零帧', {
      videoWidth: stats.videoWidth,
      videoHeight: stats.videoHeight,
      elapsedSec,
      surface: this.nativeSurfaceDiagnostic(),
    });
    this.emit('novideo', {
      videoWidth: stats.videoWidth,
      videoHeight: stats.videoHeight,
      elapsedSec,
      reason: 'zero-frame',
    });
  }

  private handleTimeUpdate(currentTime: number, duration: number, buffered: number): void {
    this.reportedDurationSec = Number.isFinite(duration) && duration > 0 ? duration : 0;
    this.syncPlaybackCapabilities();
    // X9：到 B 回 A。先于进度落库执行，循环那一帧记的是回到 A，不是越过 B
    const loopedTo = this.checkAbLoop(currentTime, duration);
    this.progress.update(loopedTo ?? currentTime, duration);
    // P1-a：引擎回报已经跑到目标附近 = 定位真的落了地
    if (this.seekSettleTarget !== null
      && Math.abs(currentTime - this.seekSettleTarget) <= SEEK_SETTLE_TOLERANCE_SEC) {
      this.settleSeek();
    }
    this.emit('timeupdate', { currentTime, duration, buffered });
    // 黑屏检测：起播后 5s 仍一帧未出 → 上报一次（每次加载最多一次）
    if (currentTime > 0) this.scheduleNoVideoCheck();
    // 字幕：只在当前 cue 可能变化时才查找（跳过同一时间区间内的重复 timeupdate）
    // 双语（X11）：两条轨各自判变化、任一变了就整份重发，否则副轨换句 while 主轨没动会被静默吞掉。
    // 副轨依附主轨（`getSecondaryId` 已保证），所以主轨关闭时这一整段不参与，收口交给切轨那次回报。
    const subtitleId = this.subtitles.getActiveId();
    if (subtitleId) {
      const secondaryId = this.subtitles.getSecondaryId();
      const text = this.subtitles.textAt(currentTime, subtitleId);
      const secondaryText = this.subtitles.textAt(currentTime, secondaryId);
      if (text !== this.lastSubtitleText || secondaryText !== this.lastSecondarySubtitleText) {
        this.lastSubtitleText = text;
        this.lastSecondarySubtitleText = secondaryText;
        this.emitSubtitleState(text, secondaryText);
      }
    }
    // v1.7/CHG-21：临近片尾（剩 90s）预载下一集，连播切换零等待
    if (duration > 0 && duration - currentTime <= 90 && this.canNext()) {
      this.preloadNext();
    }
  }

  private handlePause(): void {
    this.setState('paused');
    void this.progress.flush();
  }

  private handleEnded(): void {
    this.setState('ended');
    void this.progress.finish();
    this.emit('ended', undefined);
  }

  /* ---------- 黑屏检测（码流在播但无画面） ---------- */

  private noVideoTimer: ReturnType<typeof setTimeout> | null = null;
  private noVideoReported = false;
  private noVideoReason: NoVideoReason | null = null;
  private blackFrameStreak = 0;
  private blackFrameCheckInFlight = false;
  private blackFrameSamplingUnavailable = false;

  private clearFirstFrameWait(): void {
    if (this.firstFrameTimer !== null) {
      clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = null;
    }
    this.firstFrameCancel?.();
    this.firstFrameCancel = null;
  }

  private clearNoVideoCheck(): void {
    if (this.noVideoTimer !== null) {
      clearTimeout(this.noVideoTimer);
      this.noVideoTimer = null;
    }
    this.noVideoReported = false;
    this.noVideoReason = null;
    this.blackFrameStreak = 0;
    this.blackFrameSamplingUnavailable = false;
  }

  private clearNoVideoNotice(reason: NoVideoReason): void {
    if (!this.noVideoReported || this.noVideoReason !== reason) return;
    this.noVideoReported = false;
    this.noVideoReason = null;
    this.blackFrameStreak = 0;
    this.emit('novideoclear', { reason });
  }

  private scheduleNoVideoCheck(delay = NO_VIDEO_CHECK_DELAY_MS): void {
    if (this.destroyed || this.noVideoTimer !== null) return;
    if (this.blackFrameSamplingUnavailable && this.noVideoReason !== 'zero-frame') return;
    this.noVideoTimer = setTimeout(() => {
      this.noVideoTimer = null;
      void this.checkNoVideo().finally(() => {
        if (!this.destroyed && this.state === 'playing') {
          this.scheduleNoVideoCheck(BLACK_FRAME_CHECK_INTERVAL_MS);
        }
      });
    }, delay);
  }

  /** 零帧与黑帧分开判定；像素取样失败只降级，不把“拿不到”当成黑。 */
  private async checkNoVideo(): Promise<void> {
    if (this.destroyed || this.blackFrameCheckInFlight) return;
    const engine = this.engine;
    const attempt = this.engineAttempt;
    if (!engine) return;
    const stats = engine.getFrameStats?.() ?? null;
    const elapsedSec = engine.getCurrentTime();
    if (isNoVideo(stats, elapsedSec)) {
      this.blackFrameStreak = 0;
      if (!this.noVideoReported) {
        this.noVideoReported = true;
        this.noVideoReason = 'zero-frame';
        logger.warn('未检测到画面：码流推进但零帧', {
          videoWidth: stats?.videoWidth ?? 0,
          videoHeight: stats?.videoHeight ?? 0,
          elapsedSec,
          surface: this.nativeSurfaceDiagnostic(),
        });
        this.emit('novideo', {
          videoWidth: stats?.videoWidth ?? 0,
          videoHeight: stats?.videoHeight ?? 0,
          elapsedSec,
          reason: 'zero-frame',
        });
      }
      return;
    }
    if (!stats || stats.totalFrames <= 0 || stats.videoWidth <= 0 || this.audioOnly || this.videoTrackAbsent) {
      this.blackFrameStreak = 0;
      return;
    }
    if (this.noVideoReason === 'zero-frame') this.clearNoVideoNotice('zero-frame');
    if (!engine.sampleFrameLuma || this.blackFrameSamplingUnavailable) return;

    this.blackFrameCheckInFlight = true;
    let verdict: ReturnType<typeof isBlackFrame> = null;
    try {
      verdict = isBlackFrame(await engine.sampleFrameLuma());
    } catch (e) {
      if (this.destroyed || attempt !== this.engineAttempt || engine !== this.engine) return;
      if (e instanceof FrameLumaUnavailableError) {
        this.blackFrameSamplingUnavailable = true;
        logger.info('黑帧像素取样不可用，已降级', {
          engine: this.engineKind,
          reason: e.reason,
        });
      } else {
        logger.warn('黑帧像素取样失败', e);
      }
      return;
    } finally {
      this.blackFrameCheckInFlight = false;
    }
    if (this.destroyed || attempt !== this.engineAttempt || engine !== this.engine) return;
    if (!verdict) {
      this.blackFrameStreak = 0;
      return;
    }
    if (!verdict.black) {
      this.blackFrameStreak = 0;
      if (this.noVideoReason === 'black-frame') this.clearNoVideoNotice('black-frame');
      return;
    }

    this.blackFrameStreak += 1;
    if (this.blackFrameStreak < BLACK_FRAME_CONFIRMATIONS || this.noVideoReported) return;
    this.noVideoReported = true;
    this.noVideoReason = 'black-frame';
    logger.warn('未检测到画面：解码帧持续近黑', {
      videoWidth: stats.videoWidth,
      videoHeight: stats.videoHeight,
      elapsedSec,
      maxLuma: verdict.maxLuma,
      meanLuma: verdict.meanLuma,
      confirmations: this.blackFrameStreak,
      surface: this.nativeSurfaceDiagnostic(),
    });
    this.emit('novideo', {
      videoWidth: stats.videoWidth,
      videoHeight: stats.videoHeight,
      elapsedSec,
      reason: 'black-frame',
      maxLuma: verdict.maxLuma,
    });
  }

  private handleEngineError(error: AppErrorShape, attempt: number): void {
    if (this.destroyed || attempt !== this.engineAttempt) return;
    /*
     * OPT-26（P0-②-2）：运行期报错先落一行——此前只有本地解码那一支有日志，
     * 「播到一半黑屏/卡住」在导出日志里是空白，只能靠用户复述。
     *
     * 加载期的原始 error 只由引擎 load Promise 与回退链结算，不能再进入 UI/重试/换线。
     */
    const loading = this.engineLoadingAttempt === attempt;
    if (!loading && this.engineKind !== null) {
      logger.warn('播放中引擎报错', {
        code: error.code,
        message: error.message,
        // 状态码是「地址过期」与「本机断网」的分界，只有 code 时两者在日志里长得一样
        httpStatus: error.httpStatus ?? null,
        reason: error.reason ?? null,
        detail: error.detail ?? null,
        engine: this.engineKind,
        position: this.engine?.getCurrentTime() ?? 0,
        isLocal: this.options?.playback.isLocal === true,
        surface: this.nativeSurfaceDiagnostic(),
      });
    }
    if (loading) return;
    this.clearFirstFrameWait();
    // FIX-PLAY-C2：本地产物的解码类错误不走换线/网络重试——离线播放没有"另一条线"，
    // 报错文案里的"切换线路"对已下载文件是误导。先做一次"跳过坏点复位重播"
    // （坏分片影响通常局部化），仍失败收口成 E_LOCAL_CORRUPT 指引重新下载。
    if (error.code === 'E_DECODE' && this.options?.playback.isLocal) {
      const position = this.engine?.getCurrentTime() ?? 0;
      this.stopStallWatchdog();
      if (!this.localDecodeRecovered) {
        this.localDecodeRecovered = true;
        logger.warn(this.isRawTsPlayback() ? '本地裸 TS 解码错误，从头复位重播' : '本地播放解码错误，跳过坏段复位重播', {
          position,
          detail: error.detail,
        });
        const resumeAtSec = this.isRawTsPlayback() ? 0 : position + LOCAL_DECODE_SKIP_SEC;
        void this.restartLocalPlayback(position, resumeAtSec);
        return;
      }
      this.setState('error');
      this.emit('error', toErrorShape(new AppError('E_LOCAL_CORRUPT', undefined, {
        detail: `position=${position.toFixed(1)}s${error.detail ? ` | ${error.detail}` : ''}`,
      })));
      return;
    }
    if (error.code === 'E_NETWORK' && this.networkRetries < NETWORK_RETRY_TIMES) {
      this.networkRetries += 1;
      this.emit('statechange', { playing: false, waiting: true });
      // 先清旧定时器再登记新定时器：同一时刻最多一个在飞
      this.clearRetryTimer();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        const opts = this.options;
        if (!opts || this.destroyed) return;
        void this.attachEngine(opts.playback)
          .then(() => this.play())
          .catch((e: unknown) => {
            this.setState('error');
            this.emit('error', toErrorShape(e, 'E_NETWORK'));
          });
      }, NETWORK_RETRY_DELAY_MS);
      return;
    }
    this.setState('error');
    this.emit('error', error);
  }

  /** 取消网络重试定时器（load / destroy 共用，REV-06） */
  private clearRetryTimer(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /* ================= 播放控制 ================= */

  async play(): Promise<void> {
    if (!this.engine || this.destroyed) return;
    const seq = this.loadSeq;
    this.firstFrameWaitCanceled = false;
    try {
      await this.engine.play();
      // 播放期间被销毁：立即暂停，不更新状态
      if (this.destroyed) {
        this.engine.pause();
        return;
      }
      await this.waitForFirstFrame(seq);
      if (this.destroyed || seq !== this.loadSeq || this.firstFrameWaitCanceled) return;
      this.finishLoad(seq);
      this.setState('playing');
      this.startStallWatchdog();
    } catch (e) {
      this.emit('error', toErrorShape(e, 'E_DECODE'));
    }
    this.scheduleControlsHide();
  }

  pause(): void {
    this.stopStallWatchdog();
    this.firstFrameWaitCanceled = true;
    this.clearFirstFrameWait();
    this.engine?.pause();
    this.setState('paused');
    void this.progress.flush();
  }

  /* ---------- P0-2：本地播放停滞自愈 ---------- */

  /**
   * 登记停滞窗口：位置连续不推进即视为卡死。
   *
   * P0-2 时这张表只对本地产物开（本地卡顿只可能是文件坏）；OPT-26（P2-⑫）把它也给在线流开——
   * 签名地址过期不留任何错误，ExoPlayer 只说 buffering、WebView 连 waiting 都不报，
   * 用户对着的就是"画面停住但没报错"。差别在预算与处置：在线流用
   * {@link NET_STALL_STUCK_MS}，且不判"文件坏了"，只上报停滞交给播放页重新取址。
   */
  private startStallWatchdog(): void {
    this.stopStallWatchdog();
    const engine = this.engine;
    // 上报机会每次加载只有一次：暂停/继续反复起表不该变成第二次提示
    if (!engine || this.stallNoticeIssued) return;
    this.stallAnchorSec = engine.getCurrentTime();
    this.stallAnchorAt = Date.now();
    this.stallBufferedAnchor = engine.getBuffered();
    this.stallTimer = setInterval(() => this.tickStallWatchdog(), STALL_CHECK_INTERVAL_MS);
  }

  private stopStallWatchdog(): void {
    if (this.stallTimer !== null) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  /** 推进过（或 seek 在飞）就重设锚点，窗口从头算 */
  private resetStallAnchors(engine: PlayableEngine, now: number): void {
    this.stallAnchorSec = engine.getCurrentTime();
    this.stallAnchorAt = now;
    this.stallBufferedAnchor = engine.getBuffered();
  }

  /**
   * 原生桥给不出可信的缓冲末端（`NativeEngine.getBuffered()` 回的就是位置本身，
   * 桥上没有 buffered 进度），那一路的停滞判定只能只看位置；
   * WebView 引擎的 `getBuffered()` 是真实的缓冲末尾，可以拿来区分"弱网"与"断供"。
   */
  private bufferedSignalUsable(): boolean {
    return this.engineKind !== 'native';
  }

  private tickStallWatchdog(): void {
    if (this.destroyed || this.state !== 'playing') return;
    const engine = this.engine;
    if (!engine) return;
    const now = Date.now();
    // 定位在飞：原生 seek 本身要秒级（扫容器 + 重启硬解），此时不能算停滞
    if (this.seekSettleTarget !== null) {
      this.resetStallAnchors(engine, now);
      return;
    }
    const position = engine.getCurrentTime();
    if (position - this.stallAnchorSec >= STALL_MIN_ADVANCE_SEC) {
      this.resetStallAnchors(engine, now);
    }
    const stuckMs = now - this.stallAnchorAt;

    if (this.options?.playback.isLocal) {
      if (!isPlaybackStalled(this.stallAnchorSec, position, stuckMs)) return;
      this.stopStallWatchdog();
      if (!this.stallRecovered) {
        this.stallRecovered = true;
        void this.restartLocalPlayback(position);
        return;
      }
      this.setState('error');
      this.emit('error', toErrorShape(new AppError('E_LOCAL_STALL', undefined, {
        detail: `position=${position.toFixed(1)}s 内无推进`,
      })));
      return;
    }

    // OPT-26（P2-⑫）：在线流。先分清「喂不饱」和「不再供数据」
    const bufferedAdvanced = this.bufferedSignalUsable()
      ? engine.getBuffered() - this.stallBufferedAnchor >= STALL_MIN_ADVANCE_SEC
      : null;
    if (!isPlaybackStalled(this.stallAnchorSec, position, stuckMs, NET_STALL_STUCK_MS)) return;
    if (bufferedAdvanced === true) {
      // 缓冲仍在涨：这是弱网，等就是了。拿重新取址去打弱网只会多烧一次爬虫调用
      this.resetStallAnchors(engine, now);
      return;
    }
    this.stopStallWatchdog();
    this.stallNoticeIssued = true;
    logger.warn('在线流停滞，交由播放页重新取址', {
      position,
      stuckMs,
      bufferedAdvanced,
      engine: this.engineKind,
      url: this.options?.playback.url,
    });
    this.emit('stall', {
      positionSec: position,
      stuckMs,
      // 走到这里只剩两种形态：缓冲也不涨（断供），或这一路给不出缓冲信号（未知）
      bufferedStalled: bufferedAdvanced === null ? null : true,
    });
  }

  /**
   * 停滞/解码错误后的唯一一次复位：重新 prepare（等价于用户退出重进）。
   *
   * 复位能救的是"引擎侧一次性状态错乱"；时间轴本身坏掉的产物复位后仍会停滞，
   * 由第二次 tick 收口成 E_LOCAL_STALL。
   *
   * FIX-PLAY-C2：可定位的本地格式在解码错误后从 `resumeAtSec` 续播；
   * 裸 TS 传 0 从头重备，避免再次落到不可靠的历史位置。
   */
  private async restartLocalPlayback(
    stalledAtSec: number,
    resumeAtSec?: number,
    notice?: string,
    playAfterRestart = true,
  ): Promise<void> {
    const opts = this.options;
    if (!opts || this.destroyed) return;
    const rawTs = this.isRawTsPlayback();
    this.emit('notice', {
      message: notice ?? (rawTs
        ? resumeAtSec === undefined ? '离线播放停滞，正在从头重试' : '离线播放异常，正在从头重试'
        : resumeAtSec === undefined
          ? '离线播放停滞，正在重试'
          : '离线解码异常，正在跳过损坏片段'),
    });
    const restartPositionSec = resumeAtSec ?? (rawTs ? 0 : stalledAtSec);
    const playback = restartPositionSec === (opts.playback.startPositionMs ?? 0) / 1000
      ? opts.playback
      : { ...opts.playback, startPositionMs: Math.max(0, Math.round(restartPositionSec * 1000)) };
    this.options = { ...opts, startPositionSec: restartPositionSec };
    try {
      await this.attachEngine(playback);
    } catch (e) {
      if (!this.destroyed) {
        this.setState('error');
        // 本地产物连重备都失败：文件级异常实锤，直接给"重新下载"归因
        this.emit('error', toErrorShape(new AppError('E_LOCAL_CORRUPT', undefined, {
          detail: `recover-prepare failed: ${String(e)}`,
        })));
      }
      return;
    }
    if (this.destroyed) return;
    this.setState('ready');
    const currentTime = this.engine?.getCurrentTime() ?? 0;
    const duration = this.engine?.getDuration() ?? 0;
    this.reportedDurationSec = Number.isFinite(duration) && duration > 0 ? duration : 0;
    this.syncPlaybackCapabilities();
    this.progress.update(currentTime, duration);
    this.emit('timeupdate', {
      currentTime,
      duration,
      buffered: this.engine?.getBuffered() ?? 0,
    });
    logger.warn('本地播放复位重备', { stalledAtSec, resumeAtSec, url: opts.playback.url });
    if (playAfterRestart) await this.play();
  }

  async toggle(): Promise<void> {
    if (this.state === 'playing') this.pause();
    else await this.play();
  }

  seek(sec: number): void {
    if (!this.getPlaybackCapabilities().seekReliable) {
      this.emit('notice', { message: '当前文件定位不可靠，已停止快进快退' });
      return;
    }
    const duration = this.engine?.getDuration() ?? 0;
    const target = duration > 0 ? Math.min(Math.max(0, sec), duration) : Math.max(0, sec);
    this.engine?.seek(target);
    this.emit('timeupdate', {
      currentTime: this.engine?.getCurrentTime() ?? 0,
      duration,
      buffered: this.engine?.getBuffered() ?? 0,
    });
    // P1-a：不在这里写历史。定位未完成时引擎仍停在旧位置，此刻落库写的既不是目标
    // 也不是真实位置；等引擎回报落地再写（见 settleSeek）。
    this.armSeekSettle(target);
  }

  private verifySeekPosition(targetSec: number, actualSec: number): void {
    if (this.seekSettleTarget === null) return;
    if (Math.abs(actualSec - targetSec) <= SEEK_SETTLE_TOLERANCE_SEC) {
      this.settleSeek();
      return;
    }
    if (this.isRawTsPlayback()) {
      this.markRawTsSeekUnreliable();
      this.clearSeekSettle();
      void this.restartLocalPlayback(0, 0, '此旧文件不支持可靠定位，正在从头播放');
      return;
    }
    this.settleSeek();
  }

  /** 登记一次待落地的 seek；裸 TS 额外给一句"正在定位"提示（转封装失败时的兜底路径） */
  private armSeekSettle(target: number): void {
    const isRawTs = this.isRawTsPlayback();
    const shouldHint = isRawTs && this.seekSettleTarget === null;
    this.seekSettleTarget = target;
    if (this.seekSettleTimer !== null) clearTimeout(this.seekSettleTimer);
    this.seekSettleTimer = setTimeout(
      () => {
        if (this.isRawTsPlayback()) {
          this.settleSeek();
          return;
        }
        this.verifySeekPosition(target, this.engine?.getCurrentTime() ?? 0);
      },
      isRawTs ? RAW_TS_SEEK_VERIFY_MS : SEEK_SETTLE_TIMEOUT_MS,
    );
    if (shouldHint) this.emit('notice', { message: '正在定位画面…' });
  }

  /** seek 落地：收口等待态并把真实位置写进历史 */
  private settleSeek(): void {
    if (this.seekSettleTarget === null) return;
    this.seekSettleTarget = null;
    if (this.seekSettleTimer !== null) {
      clearTimeout(this.seekSettleTimer);
      this.seekSettleTimer = null;
    }
    this.emit('statechange', { playing: this.state === 'playing', waiting: false });
    void this.progress.flush();
  }

  /** 换引擎/切集/销毁：作废待落地的 seek，不让旧定位把新位置写进历史 */
  private clearSeekSettle(): void {
    this.seekSettleTarget = null;
    if (this.seekSettleTimer !== null) {
      clearTimeout(this.seekSettleTimer);
      this.seekSettleTimer = null;
    }
  }

  seekBy(deltaSec: number): void {
    const current = this.engine?.getCurrentTime() ?? 0;
    this.seek(current + deltaSec);
  }

  /* ================= A-B 复读（X9） ================= */

  getAbLoop(): AbRange | null {
    return this.loopRange ? { ...this.loopRange } : null;
  }

  /**
   * 设定 / 清除复读区间。合法性（跨度、完播上界）在 `abLoop` 里判，这里只判「能不能落地」：
   * 定位不可靠的文件循环不了，与其每帧静默失败，不如当场说一次。
   */
  setAbLoop(range: AbRange | null): boolean {
    if (range === null) {
      this.loopRange = null;
      return true;
    }
    if (!this.getPlaybackCapabilities().seekReliable) {
      this.emit('notice', { message: '当前文件定位不可靠，无法循环复读' });
      return false;
    }
    this.loopRange = { ...range };
    // 起点不一定就是此刻的位置，先跳过去，否则用户看到的"没反应"其实是还没进区间
    const current = this.engine?.getCurrentTime() ?? 0;
    if (current < range.startSec || current >= range.endSec) this.seek(range.startSec);
    return true;
  }

  /**
   * 到 B 回 A。返回这一帧该拿哪个时刻去记进度：循环触发时给 A 而不是越界值，
   * 免得把「复读回到起点」写成「看到了 B」。
   *
   * 放在 `progress.update` 之前，且有一次定位在飞时不重复起跳——原生引擎 1s 才回报一次，
   * 不挡这一层就会在同一个 B 点上叠好几个 seek。
   */
  private checkAbLoop(currentTime: number, duration: number): number | null {
    const range = this.loopRange;
    if (!range) return null;
    // 定位可靠性会在中途翻面（裸 TS seek 失败后降级）：翻了就收摊，否则 seek 每帧被拒、每帧报一次
    if (!this.playbackCapabilities.seekReliable) {
      this.loopRange = null;
      return null;
    }
    if (abBreaksFinishLine(range, duration)) {
      // 换线路/换版本把时长改了才会走到这儿：区间压到完播线上，再循环等于替用户记「看完」
      this.loopRange = null;
      this.emit('notice', { message: '复读区间越过完播线，已停止循环' });
      return null;
    }
    if (this.seekSettleTarget !== null) return null;
    if (currentTime < range.endSec) return null;
    this.seek(range.startSec);
    return range.startSec;
  }

  setRate(rate: PlaybackRate): void {
    this.rate = rate;
    this.engine?.setRate(rate);
    this.emit('ratechange', { rate });
  }

  setVolume(volume: number): void {
    this.volume = Math.min(100, Math.max(0, Math.round(volume)));
    this.engine?.setVolume(this.volume);
  }

  getVolume(): number {
    return this.volume;
  }

  setResizeMode(mode: ResizeMode): void {
    this.resizeMode = mode;
    this.engine?.setResizeMode(mode);
  }

  getResizeMode(): ResizeMode {
    return this.resizeMode;
  }

  /** 画面亮度 0~100（100 = 无遮罩，0 = 遮罩最暗，AC-48） */
  setBrightness(brightness: number): void {
    this.brightness = clampBrightness(brightness);
  }

  getBrightness(): number {
    return this.brightness;
  }

  /* ================= 字幕 ================= */

  /**
   * 把字幕侧的状态一次性推给面板（激活轨、轨道含编码结论、失败集、当前文本）。
   *
   * `ass` 带的是**整份文档**而不是当前时刻的 cue 快照（决策 Y4）：ASS 的淡入、`\move`、
   * 卡拉 OK 要按帧求值，而本事件只在文本变化时发——推快照等于让动画停在文字不变的那一段。
   *
   * 两个文本参数是「调用方已经算好」的快道（timeupdate 与切集时用的是同一个 currentTime）；
   * 不传则按引擎当前时刻重算。副轨永远走重算，除非同一次调用显式给出。
   */
  private emitSubtitleState(text?: string, secondaryText?: string): void {
    const now = this.engine?.getCurrentTime() ?? 0;
    const secondaryId = this.subtitles.getSecondaryId();
    this.emit('subtitlechange', {
      activeId: this.subtitles.getActiveId(),
      tracks: this.subtitles.getTracks(),
      text: text ?? this.subtitles.textAt(now),
      failedIds: this.subtitles.getFailedIds(),
      ass: this.subtitles.getActiveAssDoc(),
      secondaryId,
      secondaryText: secondaryText ?? this.subtitles.textAt(now, secondaryId),
    });
  }

  async setSubtitle(id: string | null): Promise<void> {
    try {
      await this.subtitles.setActive(id);
    } finally {
      // 失败也要同步：`failedIds` 变化需让面板立刻显示「不可用」（AC-46），
      // 错误继续向上抛给 View 弹 Toast，播放不中断。
      this.emitSubtitleState();
    }
  }

  /**
   * 双语副轨（X11）：与 `setSubtitle` 同一套「失败也同步状态」的收口。
   * 副轨不参与编码修正入口，所以这里只有激活与失效。
   */
  async setSecondarySubtitle(id: string | null): Promise<void> {
    try {
      await this.subtitles.setSecondary(id);
    } finally {
      this.emitSubtitleState();
    }
  }

  setSubtitleOffset(offsetSec: number): void {
    this.subtitles.setOffset(offsetSec);
  }

  /**
   * 某一条字幕的独立偏移（MD-04 批次 D）：`null` = 跟随全局。
   * 与全局档不同，这条改了不一定换文本（当前正显示的那句可能仍在窗口内），
   * 但面板要立刻读出新的生效值，所以照旧同步一次状态。
   */
  setSubtitleTrackOffset(id: string, offsetSec: number | null): void {
    this.subtitles.setTrackOffset(id, offsetSec);
    this.emitSubtitleState();
  }

  /**
   * 手选字符集（MD-04 批次 D 的「编码修正」）。`null` = 回到自动探测。
   * 管理器会重解这条；解不动就抛错（面板据此显示「仍无法解析」），状态无论如何都要同步。
   */
  async setSubtitleCharset(id: string, charset: SubtitleCharset | null): Promise<void> {
    try {
      await this.subtitles.setCharset(id, charset);
    } finally {
      this.emitSubtitleState();
    }
  }

  /** 该轨用户手选过的字符集（未选 = null = 自动档） */
  getSubtitleCharsetOverride(id: string): SubtitleCharset | null {
    return this.subtitles.getCharsetOverride(id);
  }

  /** 当前轨道列表（含已解析那条的编码结论与样式丢失标记），原生字幕菜单也读这一份 */
  getSubtitleTracks(): SubtitleTrack[] {
    return this.subtitles.getTracks();
  }

  /**
   * 当前激活轨的台词（X6 搜索的数据源）。没有文本可读的轨——原生内嵌轨、还没解析完的轨、
   * 以及「关闭」——都是空数组，调用方按空数组给出原因，不另设标志位。
   */
  getSubtitleCues(): ParsedCue[] {
    return this.subtitles.getCues();
  }

  /** 重试加载失败的字幕轨（AC-46）：成功后标记消失并激活 */
  async retrySubtitle(id: string): Promise<void> {
    await this.subtitles.retry(id);
    this.emitSubtitleState();
  }

  /** 当前失败的字幕轨 id（AC-46） */
  getFailedSubtitleIds(): string[] {
    return this.subtitles.getFailedIds();
  }

  /**
   * 挂载本地字幕文件。`charset` 是用户的编码修正（MD-04 批次 D），透传给管理器；
   * 不传 = 自动探测，与远程轨、侧车轨同一口径。
   */
  async addLocalSubtitle(file: File, charset?: SubtitleCharset | null): Promise<SubtitleTrack> {
    const track = await this.subtitles.addLocal(file, undefined, charset ?? null);
    this.emitSubtitleState('');
    return track;
  }

  getSubtitleTrack(): string {
    return this.subtitles.textAt(this.engine?.getCurrentTime() ?? 0);
  }

  /* ================= 清晰度 ================= */

  setQuality(quality: string): void {
    this.quality = quality;
    this.engine?.setQuality(quality);
    this.emit('qualitychange', { quality, levels: this.engine?.getQualities() ?? [] });
  }

  getQuality(): string {
    return this.quality;
  }

  /* ================= EXT-07：内嵌字幕 / 音轨 ================= */

  /** 订阅轨道状态变化，返回解绑函数（View 卸载时调用） */
  onEmbeddedTracksChange(cb: (state: EmbeddedTrackState) => void): () => void {
    this.trackListeners.add(cb);
    return () => {
      this.trackListeners.delete(cb);
    };
  }

  /** 当前轨道状态（打开菜单前先读一次，避免空等推送） */
  getEmbeddedTracks(): EmbeddedTrackState {
    return this.embeddedTracks;
  }

  /**
   * 内嵌轨切换此刻是否真的可用。
   *
   * 不能用 `engineKind` 判：页内切集的空窗里它仍是 `'native'`（`setEngineKind` 同值早退，
   * 且只有整体 `destroy()` 会置 null），而 `this.engine` 已经是 null，两个切换入口必抛
   * `E_NOT_IMPLEMENTED`（真机实证见计划文档 §B3 第三批 实况的 #59）。
   */
  canSwitchEmbeddedTracks(): boolean {
    return this.nativeEngine() !== null;
  }

  /** 切换内嵌字幕轨；`null` = 关闭字幕。仅原生引擎支持 */
  async setEmbeddedSubtitleTrack(id: number | null): Promise<void> {
    const engine = this.nativeEngine();
    if (!engine) throw new AppError('E_NOT_IMPLEMENTED', '当前播放器不支持内嵌字幕切换');
    await engine.setEmbeddedSubtitle(id);
    this.setEmbeddedTracks({ ...this.embeddedTracks, activeTextId: id });
  }

  /** 切换内嵌音轨。仅原生引擎支持 */
  async setAudioTrack(id: number): Promise<void> {
    const engine = this.nativeEngine();
    if (!engine) throw new AppError('E_NOT_IMPLEMENTED', '当前播放器不支持音轨切换');
    await engine.setAudioTrack(id);
    this.setEmbeddedTracks({ ...this.embeddedTracks, activeAudioId: id });
  }

  /** 重拉轨道列表（菜单「重试」） */
  async refreshEmbeddedTracks(): Promise<void> {
    await this.nativeEngine()?.refreshEmbeddedTracks();
  }

  /** 原生 PiP 是否可用（WebView 引擎一律 false，走旧的 web PiP 服务） */
  async isNativePipSupported(): Promise<boolean> {
    return (await this.nativeEngine()?.isPipSupported()) ?? false;
  }

  /** 进入原生 PiP（Android 8.0+；比例由 Java 侧按视频尺寸限幅） */
  async enterNativePip(): Promise<void> {
    const engine = this.nativeEngine();
    if (!engine) throw new AppError('E_NOT_IMPLEMENTED', '当前播放器不支持画中画');
    await engine.enterPip();
  }

  /** 当前是否在 PiP 中（Android 无主动退出 API，View 轮询该值同步状态） */
  async isNativePipActive(): Promise<boolean> {
    return (await this.nativeEngine()?.isPipActive()) ?? false;
  }

  private nativeEngine(): NativeEngine | null {
    return this.engine instanceof NativeEngine ? this.engine : null;
  }

  /* ---------- B1/B2：媒体会话 / 后台播放 / 纯音频 ---------- */

  /** 锁屏与通知栏元数据：片名 + 当前集名 + 海报 */
  private mediaInfoOf(): NativeMediaInfo {
    const opts = this.options;
    const episode = opts?.episodes.find((e) => e.episodeId === opts.episodeId);
    return {
      title: opts?.title ?? '',
      subtitle: episode?.title ?? '',
      artworkUrl: opts?.posterUrl ?? null,
    };
  }

  /**
   * 原生侧播放意图变化（通知栏/线控/音频焦点被抢）。
   *
   * 只同步状态、不回写引擎：否则「原生暂停 → JS 暂停 → 原生暂停」会形成回环。
   */
  private handleRemotePlaying(playing: boolean): void {
    if (this.destroyed) return;
    if (playing) {
      const wasPlaying = this.state === 'playing';
      this.setState('playing');
      // waiting 置真不改 state，恢复上报同态时 setState 会吞掉事件——这里手动收口
      if (wasPlaying) this.emit('statechange', { playing: true, waiting: false });
    } else {
      this.handlePause();
    }
  }

  /**
   * B2：后台继续播放。切集会重建引擎，故记住开关并在新引擎上重放。
   * WebView 引擎不支持（切后台仍由 View 层暂停）。
   */
  setBackgroundPlayback(enabled: boolean): void {
    this.backgroundPlayback = enabled;
    this.nativeEngine()?.setBackgroundPlayback(enabled);
  }

  /** B2：纯音频模式（禁视频轨 + 收起原生 surface）。仅原生引擎支持 */
  setAudioOnly(enabled: boolean): void {
    this.audioOnly = enabled;
    this.nativeEngine()?.setAudioOnly(enabled);
  }

  private setEmbeddedTracks(next: EmbeddedTrackState): void {
    this.embeddedTracks = next;
    for (const cb of this.trackListeners) {
      try {
        cb(next);
      } catch {
        /* 单个订阅者异常不影响其它订阅者 */
      }
    }
  }

  /**
   * 新引擎晋升后重放一次轨道快照。
   *
   * loading 引擎的推送早于晋升，消费方（`usePlayerTracks` 的偏好闸门）那时只能让路；
   * Java 侧不会为同一次装载再发一推，所以由这里补一次通知，否则偏好整轮丢失（#59）。
   */
  private replayEmbeddedTracksAfterPromotion(): void {
    if (!this.embeddedTracks.loaded) return;
    this.setEmbeddedTracks({ ...this.embeddedTracks });
  }

  /* ================= 全屏 ================= */

  async enterFullscreen(): Promise<void> {
    await this.fullscreen.enter();
    void this.orientation.lock('landscape');
  }

  async exitFullscreen(): Promise<void> {
    await this.fullscreen.exit();
    // CHG-29：退出全屏回到竖屏。用 lock('portrait') 而非 unlock()，避免把方向控制权
    // 交还给传感器导致应用自动翻转。
    void this.orientation.lock('portrait');
  }

  async toggleFullscreen(): Promise<void> {
    if (this.fullscreen.isActive) await this.exitFullscreen();
    else await this.enterFullscreen();
  }

  /* ================= 切集 ================= */

  /**
   * 还有下一集吗。注意这里只有「往后看」的判定有消费者——上一集的可点性由
   * `usePlayerController.canPrev` 按响应式 episodeIndex 派生（控制器内部 `this.options`
   * 非响应式，切集后命令式取值会把按钮态冻在旧集）。
   */
  canNext(): boolean {
    return this.nextEpisodeRef() !== null;
  }

  private nextEpisodeRef(): EpisodeRef | null {
    const opts = this.options;
    if (!opts) return null;
    const idx = opts.episodes.findIndex((e) => e.episodeId === opts.episodeId);
    if (idx < 0) return null;
    return opts.episodes[idx + 1] ?? null;
  }

  /* ---------- v1.7/CHG-21：下一集预载 ---------- */

  /** 已为哪一集发过预载请求（同一集不重复发） */
  private preloadEpisodeId: string | null = null;

  /**
   * 预载下一集：把下一集的播放地址提前解析出来，落点只有 `libraryService` 的播放地址缓存
   * （`resolvedPlayCache`，按 媒体+线路+集 命中）——真切集时那条缓存命中，起播少一次取址。
   *
   * 曾经这里还把解析出来的 `PlayerLoadOptions` 留在字段上，供 `switchTo` 直接复用；
   * 切集改走路由后（`usePlayerController` 的注释记了原因：绕路由会让历史与弹幕锚在旧集），
   * 那份参数再没有读者，留着一个完整 `PlayerLoadOptions`（含 playback/headers/episodes）
   * 只是让每次加载都长按住一集的对象不放。现在只留「为哪集发过」这个字符串做去重。
   *
   * 幂等——同集已预载则跳过；失败静默。
   */
  preloadNext(): void {
    const next = this.nextEpisodeRef();
    const opts = this.options;
    if (!next || !opts?.resolveEpisode || opts.disablePreload) return;
    if (this.preloadEpisodeId === next.episodeId) return;
    const episodeId = next.episodeId;
    this.preloadEpisodeId = episodeId;
    // 失败就放开去重：本轮还剩一次机会（比如 `playing` 事件那趟再试），不留半个状态
    void opts.resolveEpisode(episodeId).catch(() => {
      if (this.preloadEpisodeId === episodeId) this.preloadEpisodeId = null;
    });
  }

  /* ================= 进度 ================= */

  /**
   * 拆引擎前从引擎读一次真实播放位置。原生引擎的进度靠 1s 轮询进 reporter，
   * 卸载 flush 若直接用缓存值，会与最近一次 5s 采样判重（差 <0.5s）被吞——
   * 实测离开瞬间的位置最多丢 ~2s。桥没回应时按缓存值落库，不拖住销毁链。
   */
  private async captureFreshProgress(): Promise<void> {
    const engine = this.engine;
    if (!engine?.readProgress) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const fresh = await Promise.race([
        engine.readProgress(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), FRESH_PROGRESS_READ_TIMEOUT_MS);
        }),
      ]);
      if (fresh) this.progress.update(fresh.currentTime, fresh.duration);
    } catch {
      /* 读不到就按轮询缓存值落库 */
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async flushProgress(): Promise<void> {
    await this.progress.flush();
  }

  getState(): { currentTime: number; duration: number; playing: boolean; rate: number } {
    return {
      currentTime: this.engine?.getCurrentTime() ?? 0,
      duration: this.engine?.getDuration() ?? 0,
      playing: this.state === 'playing',
      rate: this.rate,
    };
  }

  getPlayerState(): PlayerState {
    return this.state;
  }

  /** v1.8/CHG-25：当前引擎类型；null = 尚未加载 */
  getEngineKind(): 'native' | 'hls' | 'video' | null {
    return this.engineKind;
  }

  /**
   * 画质记忆（W1/W2 补档）：当前引擎实际解码的画面高度（px）。
   *
   * 单变体清单（CMS 源的主流形态）没有 ladder，档位列表恒空——画面高度是这类流唯一拿得到的
   * 实测证据。取不到（未就绪 / 纯音频 / 引擎没画面）返回 null，不拿 0 冒充标清。
   */
  getVideoHeight(): number | null {
    const height = this.engine?.getFrameStats?.()?.videoHeight ?? 0;
    return height > 0 ? height : null;
  }

  /** PL-03 批次 B：本轮起播前的容器能力判定；`null` = 未判定（诊断与面板据此说「没判」而不是「不行」） */
  getCapabilityAssessment(): PlaybackCapabilityAssessment | null {
    return this.capabilityAssessment;
  }

  /** PL-03 批次 E：本轮引擎链（空数组 = 一个引擎都没创建，即预检判死） */
  getEngineChain(): string[] {
    return this.engineChain.slice();
  }

  /** OPT-26（P1-②-3）：本轮引擎链是否碰过原生引擎（错误面板据此决定给不给「用原生引擎重试」） */
  getNativeAttemptedInLastChain(): boolean {
    return this.nativeAttemptedInLastChain;
  }

  /**
   * P-E：本轮引擎有没有真出过一帧（错误卡据此分「播放中断 / 播放失败」）。
   *
   * 认的是 P1-5 那个 `firstFrameSeen`——它和「无画面检测」「首帧没来就重备一次」用的是同一位，
   * 每次 `attachEngine` 清零，所以答案天然是"这一次加载"。播放页 P-D 分级卡上的 `firstFrameAt`
   * 是 rAF 抽样戳，会漏采：漏采只让耗时留空，却不能把「看了一半断了」说成「从没起来过」。
   */
  hasSeenFirstFrame(): boolean {
    return this.firstFrameSeen;
  }

  private setNativeAttempt(active: boolean, attempt?: number): void {
    if (attempt !== undefined && attempt !== this.engineAttempt) return;
    if (this.nativeAttemptActive === active) return;
    this.nativeAttemptActive = active;
    // PL-03 批次 E：链上记的是「试过」，不是「现在还在试」——收回时不重复记账
    if (active) this.noteEngineStep('native');
    this.emit('nativeattempt', { active });
  }

  /** PL-03 批次 E：引擎链只记连续重复里的一次（原生成功时先「试」后就绪，是同一步） */
  private noteEngineStep(kind: string): void {
    if (this.engineChain[this.engineChain.length - 1] === kind) return;
    this.engineChain.push(kind);
  }

  private nativeSurfaceDiagnostic(): NativeSurfaceDiagnostic | null {
    const engine = this.engine ?? this.loadingEngine;
    return engine instanceof NativeEngine ? engine.getSurfaceDiagnostic() : null;
  }

  private setEngineKind(kind: 'native' | 'hls' | 'video'): void {
    if (this.engineKind === kind) return;
    const from = this.engineKind;
    this.engineKind = kind;
    this.noteEngineStep(kind);
    // OPT-26（P0-②-2）：每轮播放实际由哪个引擎服务——回退链的终点，日志里必须有
    logger.info('播放引擎就绪', {
      from,
      to: kind,
      format: this.options?.playback.format ?? null,
      isLocal: this.options?.playback.isLocal === true,
      url: this.options?.playback.url ?? '',
    });
    this.emit('enginechange', { kind });
  }

  getCurrentOptions(): PlayerLoadOptions | null {
    return this.options;
  }

  /* ================= 手势 ================= */

  createGestureRecognizer(onIntent: (intent: GestureIntent) => void): GestureRecognizer {
    this.recognizer?.destroy();
    this.recognizer = new GestureRecognizer({ onIntent });
    return this.recognizer;
  }

  destroyRecognizer(): void {
    this.recognizer?.destroy();
    this.recognizer = null;
  }

  /* ================= 生命周期 ================= */

  private setState(next: PlayerState): void {
    if (this.state === next) return;
    this.state = next;
    const playing = next === 'playing';
    this.emit('statechange', { playing, waiting: next === 'loading' });
  }

  private scheduleControlsHide(): void {
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.emit('statechange', { playing: this.state === 'playing', waiting: false });
    }, CONTROLS_HIDE_DELAY_MS);
  }

  private async destroyEngine(): Promise<void> {
    this.clearSeekSettle();
    if (this.engineDestroyPromise) await this.engineDestroyPromise;
    const engines = [...new Set([this.engine, this.loadingEngine].filter((e): e is PlayableEngine => e !== null))];
    this.engine = null;
    this.loadingEngine = null;
    this.setNativeAttempt(false);
    if (engines.length === 0) return;
    const pending = (async () => {
      for (const engine of engines) {
        try {
          await engine.destroy();
        } catch (e) {
          logger.warn('destroy: engine.destroy 抛错', e);
        }
      }
      logger.info('destroy: 引擎已拆');
    })();
    this.engineDestroyPromise = pending;
    try {
      await pending;
    } finally {
      if (this.engineDestroyPromise === pending) this.engineDestroyPromise = null;
    }
  }

  /**
   * 销毁控制器并释放全部资源（PL-04 批次 B）。
   *
   * 三条规矩：
   * - **闸门先立**：`destroyed` 与在飞代次在任何 await 之前同步生效，并发回来的引擎回调
   *   立刻看见「这一轮已作废」，不会在释放途中又写状态；
   * - **只做一次**：重复调用复用同一条 Promise，卸载钩子与下一代实例的交接闸门可以各等一次
   *   而不会双拆；
   * - **逐步隔离**：每一项单独捕获，前面抛错不挡住后面的回收。改造前 `progress.flush` 之后
   *   的 `recognizer/subtitles/fullscreen/orientation/DOM 摘除` 是一条串行尾巴，任一步抛错
   *   就整段跳过（真机实证过一次：flush 抛错 → 离开播放页后声音不停）。
   */
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.loopRange = null;
    this.engineAttempt += 1;
    this.engineLoadingAttempt = null;
    if (this.destroyPromise) return this.destroyPromise;
    logger.info('destroy: 开始', { hasEngine: this.engine != null });
    this.supersedePreflight();
    this.destroyPromise = this.releaseResources();
    return this.destroyPromise;
  }

  /**
   * 销毁链本身（不触发销毁）：未开始时立即 resolve。
   * 供两处在飞等待用——本实例的 `awaitPriorRelease`、以及泄漏用例确认「释放真的落地」。
   */
  whenDestroyed(): Promise<void> {
    return this.destroyPromise ?? Promise.resolve();
  }

  /**
   * 按「先断外呼、再拆引擎、最后清页面痕迹」的顺序逐项释放，单项失败只记日志。
   *
   * 顺序即语义：`destroyEngine` 排在进度落盘与 DOM 摘除之前——真机上「离开播放页后声音不停」
   * 就是串行尾巴被 flush 抛错带停的结果，所以这里既不能调序，也不能让任一步中断循环。
   */
  private async releaseResources(): Promise<void> {
    const steps: [string, () => void | Promise<void>][] = [
      ['seekSettle', () => this.clearSeekSettle()],
      ['hideTimer', () => {
        if (this.hideTimer !== null) clearTimeout(this.hideTimer);
        this.hideTimer = null;
      }],
      ['retryTimer', () => this.clearRetryTimer()],
      ['noVideoTimer', () => this.clearNoVideoCheck()],
      ['firstFrameTimer', () => this.clearFirstFrameWait()],
      ['configureLoadedEngine', () => {
        this.configureLoadedEngine = null;
      }],
      ['stallWatchdog', () => this.stopStallWatchdog()],
      // 引擎还活着时读一次真实位置，进度才不会带着 1s 轮询的滞后落库（见 captureFreshProgress）
      ['freshProgress', () => this.captureFreshProgress()],
      ['progress.stop', () => this.progress.stop()],
      // 引擎先拆：原生引擎出声不归页面 DOM 管，进度落盘卡住/失败不得拖住销毁
      ['engine', () => this.destroyEngine()],
      ['trackState', () => {
        this.engineKind = null;
        // EXT-07：轨道状态与订阅者一并释放（不通知，View 正在卸载）
        this.embeddedTracks = emptyEmbeddedTracks();
        this.trackListeners.clear();
      }],
      ['progress.flush', () => this.progress.flush()],
      ['progress.dispose', () => this.progress.dispose()],
      ['recognizer', () => {
        this.recognizer?.destroy();
        this.recognizer = null;
      }],
      ['subtitles', () => this.subtitles.clear()],
      ['fullscreen', () => this.fullscreen.destroy()],
      ['orientation', () => this.orientation.destroy()],
      ['videoHost', () => {
        if (this.videoHost?.parentElement) this.videoHost.parentElement.removeChild(this.videoHost);
        this.videoHost = null;
      }],
      ['listeners', () => {
        this.container = null;
        this.listeners.clear();
        this.state = 'idle';
      }],
    ];
    for (const [label, run] of steps) {
      try {
        await run();
      } catch (error) {
        logger.warn(`destroy: ${label} 释放失败`, error);
      }
    }
    logger.info('destroy: 资源已释放');
  }
}
