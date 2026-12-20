/**
 * 播放器类型（API-15）
 *
 * 与 `src/types/index.ts` 的 `PlayerController` 契约保持一致；
 * 这里补充 UI 内部使用的引擎接口与事件类型。
 */
import type {
  AppErrorShape,
  PlaybackProgressOrigin,
  PlaybackRate,
  PlaybackSource,
  ResizeMode,
  SubtitleTrack,
} from '@/types';
import type { LumaField } from '@/player/danmakuContrast';
import type { AssDocument } from '@/player/assTypes';

/* ---------- 事件 ---------- */
export type NoVideoReason = 'zero-frame' | 'black-frame';

export type PlayerEventMap = {
  ready: { duration: number };
  timeupdate: { currentTime: number; duration: number; buffered: number };
  /** 时长或定位能力变化；UI 据此禁用绝对拖动与不可靠的 seek。 */
  capabilitychange: PlaybackCapabilities;
  statechange: { playing: boolean; waiting: boolean };
  ratechange: { rate: PlaybackRate };
  ended: void;
  error: AppErrorShape;
  subtitlechange: {
    activeId: string | null;
    tracks: SubtitleTrack[];
    text: string;
    /** 加载失败的轨道 id（AC-46：面板标记「不可用」） */
    failedIds: string[];
    /**
     * 激活轨道是 ASS / SSA 时的解析结果，其余为 `null`（MD-04 / 决策 Y4）。
     *
     * 给的是**整份文档**而不是"当前 cue"：淡变/移动/卡拉 OK 要按帧求值，而本事件只在
     * 文本变化时发——推快照会让动画停在文字不变的那一段。
     */
    ass: AssDocument | null;
    /**
     * 双语副轨的轨 id（X11）：主轨为「关闭」时恒为 `null`，与 `SubtitleManager.getSecondaryId`
     * 同一个口径——渲染层与面板都只认事件里这一份，不再各自判「有没有主轨」。
     */
    secondaryId: string | null;
    /** 副轨当前时刻的文本；副轨按纯文本通道渲染（spike E3 的岔路），因此没有对应的 ASS 文档字段 */
    secondaryText: string;
  };
  qualitychange: { quality: string; levels: string[] };
  /** 一次加载成功完成（含切集/自动连播），携带当前集 id 供 UI 同步上下集按钮态 */
  loaded: { episodeId: string };
  /** 全屏状态变化 */
  fullscreenchange: { fullscreen: boolean };
  /** v1.8/CHG-25：当前引擎变化（首次接入与原生→WebView 回退都会触发） */
  enginechange: { kind: 'native' | 'hls' | 'video' };
  /** P2：原生 attempt 开始前建立透明链，回退/销毁时撤销 */
  nativeattempt: { active: boolean };
  /** v1.8/CHG-25：非致命提示（如原生引擎回退），由 View 转 Toast */
  notice: { message: string };
  /** 黑屏形态：零帧 = 未解码出画面；黑帧 = 已出帧但像素持续近黑 */
  novideo: {
    videoWidth: number;
    videoHeight: number;
    elapsedSec: number;
    reason: NoVideoReason;
    maxLuma?: number;
  };
  /** 画面恢复：清除上一轮黑屏提示，不必等下次加载 */
  novideoclear: { reason: NoVideoReason };
  /**
   * OPT-26（P2-⑫）：在线流停滞——位置与缓冲一起停住超过判定窗口。
   *
   * 引擎自己不会为这种形态报错（ExoPlayer 一直说 buffering，WebView 连 waiting 都没有），
   * 所以这里只上报事实，处置（重新取址续播 / 走兜底）归播放页：播放器层拿不到解析服务。
   * 每次加载最多一次，恢复后的新一轮加载会重新起表。
   */
  stall: {
    /** 停住的位置（秒）：恢复时要回到这里 */
    positionSec: number;
    /** 已经停住的时长（毫秒） */
    stuckMs: number;
    /**
     * 缓冲是否也停住：`null` = 这一路引擎给不出缓冲进度（原生桥只有位置），
     * 此时判定只看位置。`true` 才是「地址不再供数据」的形态。
     */
    bufferedStalled: boolean | null;
  };
  /**
   * B1：媒体会话远端指令（通知栏/锁屏/蓝牙线控的上一集、下一集、关闭）。
   * 原生侧只转发意图，真正的切集由 View 层执行。
   */
  remotecommand: { command: 'previous' | 'next' | 'stop' };
};

export type PlayerEventName = keyof PlayerEventMap;

export type PlayerListener<K extends PlayerEventName> = (payload: PlayerEventMap[K]) => void;

/* ---------- 播放能力 ---------- */

export interface PlaybackCapabilities {
  /** 引擎是否给出了有限且大于 0 的总时长。 */
  durationKnown: boolean;
  /** 是否可做进度条绝对拖动；未知时长或定位不可靠时为 false。 */
  seekable: boolean;
  /** 相对 seek 是否仍可信；裸 TS 被实测定位失败证伪后为 false。 */
  seekReliable: boolean;
}

/* ---------- 状态机 ---------- */
export type PlayerState =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error';

/* ---------- 剧集引用 ---------- */
export interface EpisodeRef {
  episodeId: string;
  number: number;
  title: string;
}

/* ---------- 加载参数 ---------- */
/**
 * 随本次加载绑定的「版本进度写回身份」（PL-02 批次 C）。
 *
 * 为什么要绑：进度落盘发生在采样时刻，而 View 的当前身份在切集那一刻就已经翻到新集——
 * 写回时现取 `describe()`，就会出现「第 8 集看到 20 分钟，切到第 9 集后那一笔被记成第 9 集」
 * （真机实测过的老问题，`PlayerView` 里 `if (player.loading) return null` 只是把它堵住一半）。
 * 绑在加载参数上，采样到的位置就只会写回它自己那一集。
 *
 * 字段与 `playbackProgressService.PlaybackIdentity` 同形但**不 import 它**：播放器层不依赖
 * 服务层（分层守卫），跨层只靠结构一致。播放器也不解释这些字段，只在采样时原样交出。
 */
export interface PlayerProgressIdentity {
  /** 版本键所属链路（PL-02 决策 U1）。缺该链路所需字段时版本表这一路不写 */
  origin: PlaybackProgressOrigin;
  sourceId?: string | null;
  mediaId?: string | null;
  episodeId?: string | null;
  episodeNumber?: number | null;
  lineId?: string | null;
  title?: string | null;
  /** `origin === 'download'` 时的任务 id（一个任务 = 一份固定内容的文件） */
  taskId?: string | null;
  /** `origin === 'local'` 时的本地文件 id 与代次（PL-01 落地后由片库入口给） */
  fileId?: string | null;
  fileRevision?: number | null;
  /** 本地文件所属的扫描根，供 `purgeRoot` 清账；非本地留空 */
  rootId?: string | null;
}

export interface PlayerLoadOptions {
  mediaId: string;
  episodeId: string;
  lineId: string;
  title: string;
  posterUrl: string | null;
  /** 由 libraryStore.resolvePlay() 解析好的播放源 */
  playback: PlaybackSource;
  /** 起播位置（秒） */
  startPositionSec: number;
  totalEpisodes: number | null;
  episodes: EpisodeRef[];
  preferLocal: boolean;
  /**
   * PL-02 批次 C：随本次加载绑定的进度写回身份。
   *
   * 播放器在 `load()` 里把它交给 `ProgressReporter.bind()`，此后每次采样的落盘都带这一份，
   * 不再回看页面当前的「正在播第几集」。缺省（未绑）时版本表不写，`history` 仍按原口径写。
   */
  progressIdentity?: PlayerProgressIdentity | null;
  /** 预载下一集时由 View 提供，返回新一集的完整加载参数（切集本身已改走路由，见 `disablePreload`） */
  resolveEpisode?: (episodeId: string) => Promise<PlayerLoadOptions>;
  /**
   * PL-04 批次 D3：关闭「下一集预载」。
   *
   * 预载的产物只落在 `libraryService` 的播放地址缓存上（真切集时那条命中，起播少一次取址），
   * 而装配本身可能有代价——本地 Web handle 那一支会提前把整片读成 `Blob` 造一个 `blob:` 地址。
   * 这种「没有可复用形态的预载」由 View 明确关掉，控制器不猜业务。
   */
  disablePreload?: boolean;
  /**
   * v1.8/CHG-25：优先使用实验性原生引擎（ExoPlayer surface 模式）。
   * 由 View 读 `experimentalNativePlayer` 设置注入——控制器保持「不调用任何 Service」
   * 的分层约束；不可用/失败时控制器静默回退 WebView 引擎并发 `notice` 事件。
   */
  preferNativeEngine?: boolean;
}

/* ---------- 引擎接口 ---------- */
export interface EngineCapabilities {
  readonly kind: 'video' | 'hls';
  /** 引擎是否支持注入请求头 */
  readonly supportsHeaders: boolean;
}

export interface PlayableEngine {
  readonly capabilities: EngineCapabilities;
  /** 创建/挂载到容器（幂等） */
  attach(container: HTMLElement): void;
  /** 加载播放源 */
  load(source: PlaybackSource, headers?: Record<string, string>): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  seek(sec: number): void;
  setRate(rate: number): void;
  setVolume(volume: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  getBuffered(): number;
  /**
   * 拆引擎前异步读一次真实播放位置。原生引擎的 `getCurrentTime` 是 1s 轮询的缓存值，
   * 卸载 flush 直接用它会把「离开瞬间的位置」丢给判重吞掉；Web 引擎读 video 元素是
   * 实时的，可不实现（调用方必须容忍缺失/失败）。
   */
  readProgress?(): Promise<{ currentTime: number; duration: number } | null>;
  /**
   * 画面帧统计（黑屏检测）：`totalFrames === 0` 且 `videoWidth > 0` 表示
   * 「解码器吃下了码流但一帧都没出」（多为 WebView 不支持该视频编码）。
   * 无视频轨或主动纯音频返回 null。
   */
  getFrameStats?(): { videoWidth: number; videoHeight: number; totalFrames: number } | null;
  /** 32×18 像素亮度取样；null = 本轮暂时取不到，抛错 = 此引擎无法取样 */
  sampleFrameLuma?(): LumaField | null | Promise<LumaField | null>;
  /** 是否具备真实首帧观察能力；没有时不能用超时伪造黑屏结论 */
  canObserveFirstFrame?(): boolean;
  setQuality(quality: string): void;
  getQualities(): string[];
  /** 设置画面缩放模式（contain/cover/fill） */
  setResizeMode(mode: ResizeMode): void;
  /** 销毁并释放资源；原生桥接需要等待解绑与 release 完成 */
  destroy(): void | Promise<void>;
}

/* ---------- 字幕 ---------- */
export interface SubtitleCue {
  startSec: number;
  endSec: number;
  text: string;
}

/* ---------- 播放面板抽屉 ---------- */

/** 抽屉页签：与原型 ⑤' 的四个 pane 一一对应 */
export type DrawerTab = "ep" | "line" | "av" | "more";

/* ---------- 起播分级卡（P-D） ---------- */

/** 一格走到哪一步：走完给耗时，正在走给省略号，没走到给「待出」 */
export type BootLaneState = "done" | "now" | "todo";

/**
 * 起播链路的一格。`value` 由宿主算好：只有两端都有阶段戳时才填耗时，
 * 缺任何一端就填占位符——分级卡不许把没打到的点说成 0.0s。
 */
export interface BootLane {
  key: "resolve" | "handshake" | "firstFrame";
  name: string;
  state: BootLaneState;
  value: string;
}
