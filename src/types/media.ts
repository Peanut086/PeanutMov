import type { Timestamp } from './primitives';

/** 字幕字符集枚举定义在解码层（同为 type-only），避免「有哪些编码」这件事在本仓有两份清单 */
import type { SubtitleCharset, SubtitleDecodeEvidence } from '@/player/subtitleCodec';

/* ---------- 媒体 ---------- */
export type MediaType = 'movie' | 'series' | 'anime' | 'variety' | 'other';

export type MediaFormat = 'mp4' | 'hls' | 'webm' | 'ts' | 'other';

/* ---------- 播放能力矩阵（PL-03） ---------- */

/**
 * 封装/容器种类。比 {@link MediaFormat} 细：那个只有「播放器要选哪条分支」需要的粗粒度，
 * 这一个要能分别回答 `.mkv` 与 `.avi` 在网页端是不是同一件事。
 *
 * `html` 不是容器，是「头部字节证明这不是视频」的哨兵值（本地库里的假片族，
 * 与在线侧 `E_FAKE_SOURCE_CONTENT` 同源，见 `sourceGuard.detectUnsupportedSource`）。
 */
export type PlaybackContainer =
  | 'mp4'
  | 'mkv'
  | 'webm'
  | 'ts'
  | 'flv'
  | 'avi'
  | 'wmv'
  | 'hls'
  | 'html'
  | 'other';

/** 容器结论的证据强度：字节 > MIME > 扩展名；`none` = 这一维压根没证据 */
export type ContainerEvidence = 'head' | 'mime' | 'extension' | 'none';

/** 运行位置：原生 ExoPlayer、原生壳里的 WebView `<video>`、纯浏览器 */
export type PlaybackPlatform = 'android_native' | 'android_webview' | 'web';

/**
 * 三态判定（PL-03 的核心纪律）。
 *
 * `unknown` 不是「懒得判」，是**没有资格判**：证据不足或能力随设备浮动时只能交回引擎链，
 * 界面对它的表现与 `playable` 相同（照常起播），差别只在失败后的归因更准。
 */
export type PlaybackCapabilityVerdict = 'playable' | 'unplayable' | 'unknown';

/** 判定成因（机器码，不进文案；文案由 `shared/sourceFailure` 与错误面板按码渲染） */
export type PlaybackCapabilityReason =
  /** 该容器在这个位置本来就能播 */
  | 'container_supported'
  /** 清单本身不含容器信息，由 HLS 引擎与分片决定 */
  | 'playlist_engine_decides'
  /** 只认出是「某种受支持的容器」，编码维没有证据 */
  | 'codec_unknown'
  /** 容器种类认不出来（没有头部字节，扩展名/MIME 也不认识） */
  | 'container_unrecognized'
  /** 头部字节显示内容不是视频容器 */
  | 'not_video_content'
  /** 地址/清单带 DRM 证据 */
  | 'drm_protected'
  /** 该容器在此位置没有解封装器（如浏览器 `<video>` 面对裸 TS） */
  | 'container_unsupported'
  /** 视频编码在此位置没有解码器（仅探针证据可判） */
  | 'video_codec_unsupported'
  /** 音频编码在此位置没有解码器（仅探针证据可判） */
  | 'audio_codec_unsupported'
  /** HEVC / HDR / DTS / AC3 这类「装在这台机器上到底行不行」要试了才知道 */
  | 'device_capability_unknown'
  /** 编码线索只来自文件名标记，按纪律不作判废依据 */
  | 'name_hint_only';

/** 主建议动作（面板据此排按钮；同一集还有别的版本时 UI 会自己补「换版本」） */
export type PlaybackCapabilityAction = 'play' | 'try' | 'switch_engine' | 'remux' | 'switch_version' | 'external_player';

export type PlaybackVideoCodec =
  | 'h264' | 'hevc' | 'av1' | 'vp8' | 'vp9' | 'mpeg2' | 'mpeg4asp' | 'vc1' | 'other';

export type PlaybackAudioCodec =
  | 'aac' | 'mp3' | 'flac' | 'opus' | 'vorbis' | 'pcm' | 'ac3' | 'eac3' | 'dts' | 'truehd' | 'atmos' | 'other';

/** 只来自文件名的编码线索（PL-03 决策 U4 的载体，不参与判废） */
export interface PlaybackCodecHints {
  videoCodec: PlaybackVideoCodec | null;
  audioCodec: PlaybackAudioCodec | null;
  hdr: boolean;
}

export interface PlaybackContainerGuess {
  container: PlaybackContainer;
  evidence: ContainerEvidence;
  /** 头部字节与名字/MIME 结论不一致（改名、假扩展名）时记名字侧的结论；一致或没有头部证据为 null */
  mismatch: PlaybackContainer | null;
}

export interface PlaybackCapabilityAssessment {
  verdict: PlaybackCapabilityVerdict;
  reason: PlaybackCapabilityReason;
  action: PlaybackCapabilityAction;
  container: PlaybackContainer;
  /** 容器结论的证据强度，随判定一起留痕，事后能分辨「判死」与「没判」 */
  evidence: ContainerEvidence;
  /**
   * 批次 D：结论是**哪个位置**的结论。同一个容器在原生侧能播、在网页端判死，
   * 角标与诊断措辞都得按这一列分档，不能让调用方再自己去猜宿主。
   */
  platform: PlaybackPlatform;
}

export interface MediaItem {
  /** 全局唯一：`${sourceId}:${sourceItemId}` 的 stableId */
  id: string;
  sourceId: string;
  /** 源内条目 ID */
  sourceItemId: string;
  title: string;
  originalTitle: string | null;
  type: MediaType;
  year: number | null;
  area: string | null;
  genres: string[];
  tags: string[];
  rating: number | null;
  posterUrl: string | null;
  backdropUrl: string | null;
  description: string | null;
  durationSec: number | null;
  episodeCount: number | null;
  /** 搜索/筛选用小写标题 */
  titleLower: string;
  /**
   * 主演名（TVBox `vod_actor` 逗号串拆出），搜索可按演员命中。
   * 可选是为了兼容存量缓存：老数据没这个字段，读取方必须按「可能没有」处理。
   */
  actors?: string[];
  /**
   * B9②：用户自定义元数据的投影位。真身在 kv `media.overlay.<mediaId>`，
   * 由 `mediaOverlayService` 在读取边界盖到 `title` / `posterUrl` / `Episode.title` 上，
   * 这里只留「哪几项是被用户改过的」给详情面板显示「已自定义」与「还原」。
   * 刻意**不落进 `media` 行**：搜索缓存与订阅刷新都是整行 `put`，落在行里必然被冲掉。
   */
  overlay?: MediaOverlay;
  isDemo: boolean;
  cachedAt: Timestamp;
  updatedAt: Timestamp;
}

/** B9②：单条目级的手动元数据覆盖（片名 / 海报 / 按集号的分集名） */
export interface MediaOverlay {
  title?: string;
  poster?: string;
  /** 集号 → 分集名；同一 mediaId 下跨线路共用（同集号即同名） */
  episodeNames?: Record<string, string>;
}

export interface Category {
  /** `${sourceId}:${value}` */
  id: string;
  sourceId: string;
  name: string;
  /** 适配器内部值，如 'movie'、'/movies/动作' */
  value: string;
  order: number;
  /**
   * 该分类支持的服务端筛选维度（TVBox `filters` 字段解析结果）。
   * 无配置的源为 null/undefined，UI 回退到通用本地筛选（类型/年代/地区）。
   */
  filters?: FilterDimension[] | null;
}

/** 服务端筛选维度（TVBox `filters` 中一个分类的一组选项） */
export interface FilterDimension {
  /** 请求参数名，如 class / area / year / by */
  key: string;
  /** 显示名，如 类型 / 地区 / 年份 / 排序 */
  name: string;
  options: Array<{ value: string; label: string }>;
}

export interface PlayLine {
  /** `${mediaId}:${index}` */
  id: string;
  mediaId: string;
  sourceId: string;
  name: string;
  quality: string | null;
  format: MediaFormat;
  index: number;
}

/**
 * 字幕轨的格式档位。`ass` 涵盖 `.ass` 与 `.ssa`（同一族，转换口径见 `subtitleCodec`）；
 * 它是 MD-04 起的**降级挂载**：只还原对白与粗斜下划线，样式丢失如实上报。
 */
export type SubtitleFormat = 'vtt' | 'srt' | 'ass';

/**
 * 一条字幕当前的编码结论（`SubtitleManager.getCharsetState` 的投影，MD-04 批次 D）。
 * 面板靠它答得出「现在是 GB18030，依据是你指定的」，也说得出「编码未能确认，可手动指定」。
 */
export interface SubtitleCharsetState {
  /** 实际采用的字符集；`confident` 为假时它只是兜底用的那一个，不是结论 */
  charset: SubtitleCharset;
  confident: boolean;
  /** 这个结论是不是用户手选出来的（手选档不再显示「未确认」） */
  manual: boolean;
  evidence: SubtitleDecodeEvidence;
}

export interface SubtitleTrack {
  /** 会话内唯一，如 `remote:0` / `downloaded:<taskId>:<lang>` / `sidecar:<fileId>:r<revision>` */
  id: string;
  label: string;
  lang: string;
  url: string;
  /** `ass` 是降级挂载（只还原对白与粗斜下划线），样式丢失见 `styleLost`（MD-04 / 决策 U5） */
  format: SubtitleFormat;
  /** `sidecar` = 视频同目录的字幕文件，由 `localSubtitleService` 配对而来；`ai` = F03 工作台产物 */
  source: 'remote' | 'local' | 'downloaded' | 'sidecar' | 'ai';
  /**
   * 侧车字幕对应的本地文件身份（`localFiles.id` / `revision`，决策 V2/W5）。
   * 远程与手动选择的文件没有这层身份 → 不填。缓存键与失效判定都靠它，见 `localFileCacheKey`。
   */
  fileId?: string;
  revision?: number;
  /** 实际生效的字符集；结论没把握时不写这格（宁缺毋滥，口径同 MD-01 决策 X5），完整状态见 `charsetState` */
  encoding?: SubtitleCharset;
  /** 编码结论的完整状态（含「没把握」那一档），只有解析过的轨才有 */
  charsetState?: SubtitleCharsetState;
  /** 该轨含本层还原不了的样式（ASS 的定位/颜色/淡入淡出…） */
  styleLost?: boolean;
  /**
   * 跨会话稳定的修正键（编码与偏移的落盘主键，MD-04 批次 D）。
   *
   * 刻意不用 `id`：手动选择那一路的 `id` 是 `local:<Date.now()>`，每次都不一样，
   * 拿它落盘等于写一条再也对不上的记录。没有稳定身份的轨道就是**不提供持久化修正**，
   * 只在本次会话内可调——这是如实缺，不是漏实现。
   */
  bindingKey?: string;
  /**
   * 面板投影字段（非轨道元数据）：当前生效的偏移秒数，独立档优先、回落全局（MD-04 批次 D）。
   * 由 `SubtitleManager.getTracks()` 填，上游构造轨道时不写。
   */
  offsetSec?: number;
  /**
   * 面板投影字段：这条字幕**自己**的偏移档位；缺省 = 跟随全局。
   * 与 `offsetSec` 分开是因为两者回答不同的问题：滑杆要显示生效值，勾选项要显示"这条有没有独立档"。
   */
  trackOffsetSec?: number;
}

export interface Episode {
  /** `${mediaId}:${lineId}:${number}` 的 stableId */
  id: string;
  mediaId: string;
  sourceId: string;
  lineId: string;
  number: number;
  title: string;
  durationSec: number | null;
  subtitles: SubtitleTrack[];
  /** 原始播放地址（未解析），用于缓存避免重复 detailContent */
  rawUrl?: string;
  updatedAt: Timestamp;
}

export interface MediaDetail {
  item: MediaItem;
  lines: PlayLine[];
  /** 按 lineId 分组的全部剧集，按 number 升序 */
  episodes: Episode[];
}

export interface PlaybackSource {
  url: string;
  format: MediaFormat;
  headers: Record<string, string>;
  subtitles: SubtitleTrack[];
  lineId: string;
  quality: string | null;
  /** 直链过期时间；null 表示未知/不过期 */
  expiresAt: Timestamp | null;
  /** url 是否已指向本地文件/Blob URL */
  isLocal: boolean;
  /**
   * A-03：本地文件相对 `Directory.Data` 的路径（`downloads/<media>/<ep>.<ext>`）。
   * 只有 filesystem sink 有值；blob 兜底与在线源为 undefined，进度条预览据此降级。
   */
  localPath?: string;
  /** v1.7/CHG-21：直播流（启用 hls.js 低延迟模式与追帧） */
  isLive?: boolean;
  /**
   * PL-01：本地地址的协议族。ExoPlayer 原生侧已支持 `content://`，但 WebView `<video>` 不可靠，
   * 因此 `content` 与本地 TS 一样**禁止静默回退内置引擎**（回退只会白等元数据超时）。
   * 缺省的下载产物（`file://` 形态）保持原行为。
   */
  localScheme?: 'file' | 'content' | 'blob';
  /**
   * PL-03 批次 B：容器结论（头部字节 > MIME > 扩展名）。只有本地库链路会填——
   * 下载产物已有 `verifyMedia`/`scanTs`/指纹三道自检，在线源的清单检查归 `sourceGuard`。
   */
  containerGuess?: PlaybackContainerGuess | null;
  /**
   * PL-03：按宿主算出的起播前判定。`null` / `undefined` 一律按「未判定」处理，
   * 界面不许把它渲染成「不支持」（三态纪律，见 `player/playbackCapability`）。
   */
  capability?: PlaybackCapabilityAssessment | null;
  /** P0-7: 续播起始位置（毫秒），0 或 undefined 表示从头播放 */
  startPositionMs?: number;
}
