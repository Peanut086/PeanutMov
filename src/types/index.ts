/* =========================================================
 * 全局类型契约 —— 冻结版本 v1.0
 * 约定：所有时间戳为毫秒 Date.now()；可空字段显式 null
 * =======================================================*/

/** EPG 节目条目定义在 `epgService`（既有契约）；此处仅做类型引用（type-only，无运行时循环依赖） */
import type { EpgProgramme } from '@/services/epgService';
/** 字幕字符集枚举定义在解码层（同为 type-only），避免「有哪些编码」这件事在本仓有两份清单 */
import type { SubtitleCharset, SubtitleDecodeEvidence } from '@/player/subtitleCodec';
/** 键位槽位名单定义在识别层（同为 type-only），避免「有哪些可改的档」在本仓有两份清单 */
import type { ShortcutMap } from '@/player/keyboardActions';

export type Timestamp = number;

/* ---------- 错误 ---------- */
export type ErrorCode =
  | 'E_UNKNOWN'
  | 'E_NETWORK'
  | 'E_TIMEOUT'
  | 'E_ABORTED'
  | 'E_HTTP_400'
  | 'E_HTTP_401'
  | 'E_HTTP_403'
  | 'E_HTTP_404'
  | 'E_HTTP_429'
  | 'E_HTTP_5XX'
  | 'E_AUTH'
  | 'E_PARSE'
  | 'E_INVALID_INPUT'
  | 'E_NOT_FOUND'
  | 'E_NOT_IMPLEMENTED'
  | 'E_SOURCE_DISABLED'
  | 'E_SOURCE_UNAVAILABLE'
  /**
   * P1-3：「源正忙」独立成一档。
   *
   * 之前它和真正的死源共用 `E_SOURCE_UNAVAILABLE`，于是被下游当成同一件事处理：
   * 即时重试第二次（同一个 jar 仍然忙，只是把原生池越占越满）、换线路（换的是同源的另一条线，
   * 还是同一个爬虫实例）、以及线路健康计一次失败（连败 2 次就把好线路判死）。
   */
  | 'E_SOURCE_BUSY'
  | 'E_NO_PLAY_URL'
  | 'E_NETDISK_LOGIN_REQUIRED'
  | 'E_UNSUPPORTED_FORMAT'
  | 'E_DRM_PROTECTED'
  | 'E_DECODE'
  | 'E_LOCAL_STALL'
  /** FIX-PLAY-C1：本地文件解码失败（复位跳过后仍失败归此码），指引重新下载而非换线路 */
  | 'E_LOCAL_CORRUPT'
  | 'E_INVALID_STATE'
  | 'E_STORAGE_QUOTA'
  | 'E_FILE_MISSING'
  /** DL-P0-1：本地文件路径超出文件系统上限（ENAMETOOLONG），同一条 ID 重试必然再失败 */
  | 'E_NAME_TOO_LONG'
  /**
   * IM-01：本地目录根的授权不成立（用户没给 / 系统已撤销 / Web 端句柄权限掉了）。
   *
   * 不进 `RETRYABLE_CODES`：这类失败只有用户动手重新授权才能恢复，给「重试」按钮
   * 只是让他再撞一次同一堵墙。界面该给的是「去授权」。
   * 与 `E_NETDISK_LOGIN_REQUIRED` 的区别是主体：那句话说的是「账号没登录」，这里说的是
   * 「这台设备没有读这个目录的资格」，账号体系帮不上忙。
   */
  | 'E_PERMISSION_REQUIRED'
  /**
   * IM-01：授权还在，但根目录本身取不到（卷被卸载、SD 卡被拔、外部存储变成
   * `unmounted` / MIME 类型异常）。与 `E_PERMISSION_REQUIRED` 分开是因为下一步动作不同：
   * 前者是「重新授权」，这里是「把盘插回来 / 换位置」。同样不可自动重试。
   */
  | 'E_ROOT_UNAVAILABLE'
  /**
   * IM-01：文件相对根目录的路径已经不存在（改名、移走、跨设备搬过）。
   *
   * 不是 `E_FILE_MISSING` 的子情形：`E_FILE_MISSING` 的文案指向「重新下载这一集」，
   * 而本地导入的片子没有「重新下载」这条路，只有「重新扫描这个目录」。
   * 三个码各自对应一个用户动作，所以这里补码而不是补 `reason`（对比
   * `UnsupportedFormatReason` 那一族——四成因共用一个码是因为它们的动作本来就一样）。
   */
  | 'E_FILE_MOVED'
  /** DL-P0-2：线路分片内容高度重复（占位/循环片段），落盘也无可看内容 */
  | 'E_FAKE_SOURCE_CONTENT'
  | 'E_DB'
  | 'E_VERSION_UNSUPPORTED'
  | 'E_CANCELED'
  | 'E_KEYWORD_IGNORED';

/**
 * OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 的真实成因。
 *
 * 这个码在代码里有 4 个完全不同的来源：爬虫返回磁力链接、源给的是 DASH(`.mpd`) 清单、
 * 地址协议根本不是 http、`<video>` 报 `MEDIA_ERR_SRC_NOT_SUPPORTED`（格式/编码/域名不支持）。
 * 只有第一种该给「用外部应用打开」，但下游此前一律按码分类，于是后三种都套上了种子的文案——
 * 真机那条「格式不支持 + 本 App 不做种子下载」（明细里根本没有 magnet:）就是这么来的。
 * 码不够用时必须补子原因，而不是再造一个码：文案、动作、外部出口三样都按成因分档。
 */
export type UnsupportedFormatReason =
  | 'magnet_link'
  | 'dash_manifest'
  | 'protocol_unsupported'
  | 'player_capability'
  /**
   * PL-03 批次 C：容器解开了，里面那路编码本机没有解码器（原生 `ERROR_CODE_DECODER_INIT_FAILED`
   * / `ERROR_CODE_AUDIO_TRACK_INIT_FAILED`）。
   *
   * 与 `player_capability` 的分工：那一档是内置内核泛泛一句 `MEDIA_ERR_SRC_NOT_SUPPORTED`，
   * 成因可能是封装、编码，也可能地址回来的压根不是媒体流；这一档是原生点名的解码器创建失败，
   * 结论更硬，处置也从「换个内核试试」变成「换一个编码版本」。
   */
  | 'codec_unsupported'
  /**
   * PL-03 批次 B：容器这一层就没有解封装器（本地库里的 AVI/WMV，或网页端拿到的裸 TS）。
   *
   * 与 `player_capability` 的区别是**换个内核也不一定有**：后者是「这台机器的播放器不行」，
   * 前者是「这个封装格式此处根本解不开」，处置动作因此不同（换版本/转封装，而不是重试原生）。
   */
  | 'container_unsupported'
  /**
   * MuMu 验收 D3：起播前能力探测发现目标根本不是视频（HTML 错误页、纯文本等）。
   *
   * 与 `container_unsupported` 必须分开：后者的处置里含「转封装成 MP4」，对一个网页文件
   * 说转封装是答非所问——这一档的正确处置只有换回真实视频的版本/来源。
   */
  | 'not_video_content';

export interface AppErrorShape {
  code: ErrorCode;
  message: string;
  detail: string | null;
  retryable: boolean;
  httpStatus: number | null;
  /** OPT-26（P0-②-1）：同码不同成因时带上；只有 `E_UNSUPPORTED_FORMAT` 这一族在用 */
  reason?: UnsupportedFormatReason | null;
  /**
   * OPT-26（P0-③-2）：闸门多久后放行（毫秒），来自 `SpiderAdapter` 的真实占用读数。
   *
   * 只在 `E_SOURCE_BUSY` 上有值。界面对它做两件事：倒计时期间禁用重试按钮、归零时自动重试一次。
   * 「源正忙」此前是一句没有出口的话——用户只能反复点，而每次点只会挤同一个爬虫实例。
   */
  retryAfterMs?: number | null;
}

/* ---------- 源 ---------- */
export type SourceType = 'demo' | 'alist' | 'webdav' | 'jellyfin' | 'site' | 'spider' | 'douban';

export type SourceHealth =
  | 'ok'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'bad_config'
  | 'empty'
  | 'unknown';

export type AuthMode = 'none' | 'basic' | 'token';

export interface SourceAuth {
  mode: AuthMode;
  username: string | null;
  password: string | null;
  token: string | null;
}

export interface Source {
  /** 内部唯一 ID：demo 固定为 'demo'，其余为 uuid */
  id: string;
  /** 订阅/配置中的稳定 key，用于去重与覆盖导入 */
  key: string;
  name: string;
  type: SourceType;
  enabled: boolean;
  /** 内置源（演示源）不可删除，只能禁用 */
  builtin: boolean;
  /** 升序排序；演示源恒为 9999 */
  sort: number;
  /** 归一化后的根地址，无尾斜杠；演示源为空串 */
  baseUrl: string;
  /** 站点/媒体库的子路径，如 '/movies' */
  pathPrefix: string | null;
  auth: SourceAuth;
  /** 附加请求头，键名大小写不敏感 */
  headers: Record<string, string>;
  /** 订阅中的原始 ext 字段（已 JSON.parse）；无则 null */
  ext: Record<string, unknown> | null;
  /** 来源订阅标识（导入时生成），手工新增为 null */
  subscriptionId: string | null;
  /** 合规警示文案（命中敏感关键词时），无则 null */
  warning: string | null;
  /** v1.7/FR-51：因连续体检失败被自动禁用的时间；null/undefined = 非自动禁用 */
  autoDisabledAt?: Timestamp | null;
  health: SourceHealth;
  healthCheckedAt: Timestamp | null;
  lastErrorCode: ErrorCode | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface SourceInput {
  name: string;
  type: SourceType;
  baseUrl: string;
  pathPrefix?: string | null;
  auth?: Partial<SourceAuth> | null;
  headers?: Record<string, string> | null;
  ext?: Record<string, unknown> | null;
  enabled?: boolean;
  sort?: number;
  key?: string;
}

export interface ConnectionResult {
  ok: boolean;
  latencyMs: number;
  health: SourceHealth;
  error: AppErrorShape | null;
  /** 探测到的条目数（能便宜获得时） */
  itemCount: number | null;
}

export interface HealthCheckResult {
  sourceId: string;
  health: SourceHealth;
  checkedAt: Timestamp;
  latencyMs: number;
  error: AppErrorShape | null;
}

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
  /** `sidecar` = 视频同目录的字幕文件，由 `localSubtitleService` 配对而来 */
  source: 'remote' | 'local' | 'downloaded' | 'sidecar';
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

/* ---------- 列表查询 ---------- */
export type LibraryFilterType = 'type' | 'year' | 'area';

export interface LibraryFilters {
  type: MediaType | null;
  yearFrom: number | null;
  yearTo: number | null;
  area: string | null;
  /**
   * 服务端筛选选中值（维度 key → 选项 value），仅在当前分类带 `Category.filters`
   * 配置时由 UI 生成，site/spider 适配器透传给源；其余维度为本地筛选。
   */
  ext?: Record<string, string> | null;
}

export interface PageQuery {
  page: number;
  pageSize: number;
  signal?: AbortSignal;
}

export interface PageResult<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number | null;
  hasMore: boolean;
}

export interface BrowseParams extends PageQuery {
  source: Source;
  categoryId: string | null;
  filters: LibraryFilters;
}

export interface SearchParams extends PageQuery {
  source: Source;
  keyword: string;
  /** SO-05：计算后的单源预算（ms），透传给 crawl/invoke 内部超时 */
  budgetMs?: number;
}

export interface GetDetailParams {
  source: Source;
  sourceItemId: string;
  signal?: AbortSignal;
  /**
   * P2-⑪：发起场景。后台探活（可播性、体检第二轮）传 `probe`，爬虫闸门就会让它给
   * 在飞的点播让路；缺省 `foreground` 与点播/详情页同一条路。
   */
  origin?: ResolvePlayOrigin;
}

/**
 * OPT-26（P0-③-1）：一次取址是谁发起的。
 *
 * `probe` 是详情页后台线路探测——它 8 秒拿不到结果就丢，用户点播放还会立刻把它打断。
 * 这条信息决定爬虫闸门怎么记那笔未完成调用（详见 `SpiderAdapter.busyKindOf`）：
 * 探测被打断留下的调用一定会自己落定，等它就有空位；按 30 秒保守锁住源，
 * 等于用户每次「探测没等到 → 点播放」都自锁半分钟。
 */
export type ResolvePlayOrigin = 'probe' | 'foreground';

/**
 * OPT-26（P0-③-2）：适配器报告的原生占用状态。
 *
 * `kind` 与 `SpiderAdapter.NativeBusyKind` 同一口径（那边是私有实现，这里只暴露界面需要的档位）：
 * - `busy`：另一个调用还在跑，排队等得到空位；
 * - `zombie`：超时/被放弃的调用仍在原生线程里，等不到确定时刻；
 * - `probe_abort`：探测被点播放打断，一定会自己落定（不会登记闸门，故界面侧 `retryAfterMs` 为 0）；
 * - `null`：此刻没有登记到的占用。
 *
 * `retryAfterMs` 只在闸门真实存在时非 0；界面用它做倒计时与到点自动重试，不许自己猜秒数。
 */
export type SourceBusyKind = 'busy' | 'zombie' | 'probe_abort';

export interface SourceBusyState {
  inFlightMs: number;
  queueDepth: number;
  kind: SourceBusyKind | null;
  retryAfterMs: number;
  /**
   * P2-⑪：这一源上此刻是否压着前台调用（含 JS 侧已放弃、原生仍在跑的那条）。
   * 后台让路的全部依据就是这个读数：为真时探测不开口，日志里也能看出"排不上是因为有人在播"。
   */
  foregroundInFlight?: boolean;
}

export interface ResolvePlayParams {
  source: Source;
  mediaId: string;
  sourceItemId: string;
  episodeId: string;
  lineId: string;
  /** P0-4: 剧集序号（用于 id 匹配失败时的兜底定位） */
  episodeNumber?: number;
  signal?: AbortSignal;
  /** OPT-26（P0-③-1）：缺省按 `foreground`（用户请求）处理 */
  origin?: ResolvePlayOrigin;
}

export interface SearchResult {
  items: MediaItem[];
  /** 返回结果的源 ID 列表 */
  sourceIds: string[];
  failed: Array<{ sourceId: string; error: AppErrorShape }>;
  /** CHG-15：实际参与远程搜索的源数量；0 时结果不可信，UI 需给出诊断 */
  candidates: number;
  /** 因体检失效/类型不支持/关闭搜索被过滤掉的启用源数量 */
  filteredOut: number;
  /** v1.7/CHG-20：按「归一化片名+年份」聚合的分组视图（items 为组内按源质量排序的条目） */
  groups?: SearchResultGroup[];
  /** SO-02：全局截止（28s）后因超时未启动搜索的源 ID */
  skippedSourceIds: string[];
  /**
   * OPT-21：本地库的子串扫描被时间预算截断。
   *
   * 与 `skippedSourceIds` 是两件事：那是"远程还有源没试"，这是"本地只翻了前面一段记录"。
   * 截断按主键序（= 源分组顺序），丢的是靠后的整片源而不是均匀尾批，UI 必须说出去，
   * 否则「库里明明有」会被读成「没搜到」。
   */
  localTruncated: boolean;
}

/** 一次本地搜索扫描的结果（OPT-21：`visited` / `truncated` 用来说明"没扫完"这件事） */
export interface LocalSearchScan {
  items: MediaItem[];
  /** 子串兜底这一趟走过的记录数（前缀阶段就凑满 limit 时为 0） */
  visited: number;
  /** 时间预算耗尽、表没扫完：`items` 只覆盖主键序靠前的一段 */
  truncated: boolean;
}

/** v1.7/CHG-20 聚合检索：检索范围 */
export type SearchScope = 'all' | 'site' | 'spider' | 'douban' | 'selected';

/** 跨源聚合分组（同一部片在不同源的结果归并） */
export interface SearchResultGroup {
  /** 归一化片名 + `:`` + 年份（缺失为 unknown） */
  key: string;
  /** 归组用的根标题（手动合并折叠后的有效根）；`title` 是给人看的代表名，两者口径不同 */
  root: string;
  title: string;
  year: number | null;
  /** 组内条目，按源健康 tier → 延迟 → sort 排序 */
  items: MediaItem[];
}

/* ---------- 历史 / 收藏 ---------- */
/** REV-24：历史快照，用于缓存清理后自愈（可选字段，兼容旧记录） */
export interface MediaSnapshot {
  /** 源内条目 ID（自愈必需，adapter 用它重新拉详情） */
  sourceItemId: string;
  type: MediaType;
  year: number | null;
  episodeCount: number | null;
  originalTitle: string | null;
}

export interface HistoryRecord {
  /** `${sourceId}:${mediaId}`，同一影片同源只保留一条 */
  id: string;
  sourceId: string;
  mediaId: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle?: string | null;
  /** 实际播放线路；旧记录可能没有，读取时按 null 处理 */
  lineId?: string | null;
  title: string;
  posterUrl: string | null;
  positionSec: number;
  durationSec: number;
  /** 0~1 */
  progress: number;
  finished: boolean;
  totalEpisodes: number | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** REV-24：媒体快照，缓存清理后用于自愈（旧记录无此字段） */
  mediaSnapshot?: MediaSnapshot;
  /**
   * B6：逐集完播时刻（集号 → 毫秒），`historyService.saveProgress` 判 `finished` 时写入。
   *
   * 为什么必须另存一份：本表每剧只有一条记录（`id = sourceId:mediaId`），`progress` /
   * `finished` 描述的是**最后看的那集**，看第 8 集会盖掉第 7 集的进度——所以「这一集看
   * 完了」在旧数据里根本推不出来，而「看完自动清理」要的正是逐集判定。用集号而非
   * `episodeId` 作键：`episodeId` 含线路（`episodeIdOf(mediaId, lineId, number)`），换线路
   * 即变，跟下载记录对不上；集号是两边唯一稳定可对齐的标识。
   *
   * 老记录没有该字段：`autoCleanupService` 对这类行按「`finished` 为真 ⇒ 当前那一集看完过，
   * 时刻取 `updatedAt`」兜底，所以每条旧记录只补得出最后看完结的那一集，更早的无从得知。
   */
  finishedEpisodes?: Record<number, number>;
}

export interface SaveProgressInput {
  sourceId: string;
  mediaId: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle?: string | null;
  /** 实际播放线路；缺省时保留旧记录里的值 */
  lineId?: string | null;
  title: string;
  posterUrl: string | null;
  positionSec: number;
  durationSec: number;
  /**
   * 播放器已判定的完播标记。
   *
   * `ProgressReporter` 在 ≥95% 时把 `positionSec` 归零（AC-51「下次从头播」），归零后的进度
   * 反推不出完播，所以必须由播放器把结论带下来；缺省（未传）时才回退到按进度判定。
   */
  finished?: boolean;
  totalEpisodes: number | null;
  /** REV-24：媒体快照 */
  mediaSnapshot?: MediaSnapshot;
  /**
   * 采样时刻（HI-03 决策 U1）。传了它，本次写才参与「陈旧拒写」判定：库内行的
   * `updatedAt` 比它新 → 整笔拒掉，旧采样覆盖不掉新进度。
   *
   * **缺省即不判**（落库时刻 = 采样时刻）：`PlayerView` 那批「完播/退页/拖动」直写点手里
   * 没有采样令牌，强行给个 `Date.now()` 等于没闸门，保持原行为不动它们。
   */
  takenAt?: number;
}

/** 进度落在哪条链路上（PL-02 决策 U1）：决定版本键怎么算，也决定能不能跨机重放 */
export type PlaybackProgressOrigin = 'local' | 'download' | 'web';

/**
 * 这一版进度对应的本机文件还在不在（HI-03 批次 C，决策 V1）。
 *
 * 只有两档，且**缺档即「可用」**：整根移除时只把「确认找不到」的行标成 `missing`，
 * 从未有过可用性结论的行一律读作可用。反向用 `unavailable` 标记就得给每个存量行回填，
 * 而那需要一次迁移——本格不进索引、不占 DB 版位，正为了不必升版本。
 */
export type PlaybackProgressAvailability = 'available' | 'missing';

/**
 * 逐集、逐文件版本的播放进度（PL-02，`playbackProgress` store，DB v15）。
 *
 * 与 `HistoryRecord` 的分工：本表是「这一份文件看到哪」的事实源，一行 = 一个版本；
 * `history` 仍是「这个作品同源最后看到哪」的那一行，语义一律不动（历史页、继续观看、
 * 观看报告照旧读它）。两张表并行写，读取时本表优先、`history` 兜底。
 *
 * 主键是**版本键**而不是文档里的 `workId + seasonNumber + episodeKey + fileId` 四元组
 * （决策 U1）：`workId` 是本地片库的目录投影键，schema 明令它「只能派生、不许被引用」
 * （见 `LocalWorkRecord` 的警告），而下载与在线链路根本没有 fileId。三源各自的稳定身份：
 *
 * - `local:<fileId>`——本地片库文件（PL-01 落地前没有写入源）
 * - `dl:<taskId>`——一个下载任务就是一份固定内容的文件（与 MD-04 下载轨绑定同口径）
 * - `web:<sourceId>:<mediaId>:<episodeId>`——`episodeId` 已含线路（`episodeIdOf`），
 *   所以「同一集换一条线路」天然是两个版本，各记各的
 *
 * **两格不许写 null**（决策 U4）：IndexedDB 里 null 不是合法索引键，缺键的行会整批静默
 * 漏出索引——那比不建索引更难发现。于是 `episodeNumber` 未知或电影写 `-1`
 * （沿用 `skipProjection` 的 `EPISODE_ANY`），`rootId` 在非本地行写 `''`。
 */
export interface PlaybackProgressRecord {
  /** 版本键，见 `PlaybackProgressOrigin` */
  id: string;
  origin: PlaybackProgressOrigin;
  /** 作品身份（`showRefOf` 产出的 showKey），跨版本与跨源回退查询用它（决策 U2） */
  showKey: string;
  /** 随 `showKey` 一起算出的季号；无季/解析不出时为 null（不参与索引） */
  season: number | null;
  /** 集号；未知与电影写 `-1`，绝不写 null */
  episodeNumber: number;
  episodeId: string | null;
  sourceId: string | null;
  mediaId: string | null;
  lineId: string | null;
  /** `origin = 'download'` 时的那条下载任务 */
  taskId: string | null;
  /** `origin = 'local'` 时的那个本地文件 */
  fileId: string | null;
  /**
   * 写入时该本地文件的内容代次（`revision`）。
   *
   * 只作线索、不进主键也不作闸门（决策 U5，与 MD-04 的 `sidecarBindingKey` 同一口径）：
   * 「看到哪」是对这个文件的判断，内容变了不该把人看到的 position 清空重来。
   */
  fileRevision: number | null;
  /** 本地行所属的根，供 `markAvailabilityByRoot` 定位；非本地行写 `''` */
  rootId: string;
  positionSec: number;
  durationSec: number;
  /** 完播：与 `history` 同口径，为真时 `positionSec` 归零（下次从头播） */
  finished: boolean;
  /**
   * 本机文件可用性（HI-03 批次 C，决策 V1）：缺省即「可用」，整根移除时只标 `missing` 不删行。
   *
   * 不进索引——低基数标记建索引的收益配不上「建了删不掉」的永久债（同 `deleteByOrigin` 的口径）。
   * 读取侧一律用 `row.availability === 'missing'` 判定，绝不写 `!row.availability` 当「不可用」。
   */
  availability?: PlaybackProgressAvailability;
  /** 写入代次，每次 +1；`putGuarded` 与陈旧判定一起构成「旧值覆盖新值」的闸门 */
  rev: number;
  /** 播放会话 id：区分「同一版本被两个播放器实例交替写」与「同一会话的正常续写」 */
  sessionId: string;
  title: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * 作品级观看记录投影的「起播线索」一行（HI-01）。
 *
 * 它不是身份，只是「这张卡点下去该往哪儿跳」的那组路由参数——字段与
 * `router.push({ name: 'player' })` 的 params/query 一一对应：本地链路是
 * `{ mediaId: workId, query: { local:'1', ep: episodeKey, file: fileId } }`（`LibraryView` 的
 * 版本选择就是这么推的），下载链路是 `{ mediaId, episodeId, query: { local:'1', lineId } }`，
 * 在线链路是 `{ mediaId, episodeId, query: { lineId } }`。
 *
 * 因此 `mediaId` 与 `episodeId` 两格在本地链路里装的是 `workId` / `episodeKey`：名字跟着路由参数走，
 * 不另起一套「这个不是真 mediaId」的说法——那等于把一次映射摊成八个调用方各自的注释。
 */
export interface WorkHistoryNav {
  /** 起播走哪条链路，取值同 `PlaybackProgressOrigin` */
  origin: PlaybackProgressOrigin;
  sourceId: string | null;
  /** 本地链路这一格是 `workId`，其余是源侧 `mediaId` */
  mediaId: string | null;
  /** 本地链路这一格是 `episodeKey`，其余是 `episodeId` */
  episodeId: string | null;
  lineId: string | null;
  /** `origin = 'download'` 时的那条下载任务 */
  taskId: string | null;
  /** `origin = 'local'` 时选中的那个版本（路由 query.file） */
  fileId: string | null;
}

/**
 * 作品级观看记录投影（HI-01，`workHistory` store，DB v16）。
 *
 * 一行 = 一部作品的一张卡，回答的是用户心里的「这部我看到哪了」，而不是「这一份文件看到哪了」。
 * 事实源仍是 `history`（同源同作品最后看到哪）与 `playbackProgress`（逐版本）两张表，本表是它们的
 * **派生投影**——可整表重建，不作为任何链路的唯一事实源，也不进备份。
 *
 * 主键是**作品键**（`workKeyOf` 的产物：归一化根标题 + 折叠手动合并边），不是 `workId` 也不是 mediaId：
 * `localWorks.workId` 是目录投影键（schema 明令「只能派生、不许被引用」），而在线与下载链路没有它；
 * 根标题口径与 `downloadRecordGroupKey` / `skipRefOf` / `media.merge.` 共用同一把身份，
 * 所以「并一次」在这几处同时生效。
 *
 * `historyIds` / `showKeys` 两个账本是给「整组删除」与「展开各源进度」用的：有它们，删一组
 * 是点查点删；没有它们，就得扫全表反查谁属于这部作品。它们是**线索不是外键**——
 * 重建时整组重算，指向不存在的行按缺失处理。
 */
export interface WorkHistoryRecord {
  /** 作品键（折叠手动合并后的根标题） */
  id: string;
  title: string | null;
  posterUrl: string | null;
  /** 最近看的那一季；无季/解析不出为 null（不进索引） */
  season: number | null;
  /** 最近看的那一集；未知与电影写 `-1`（`EPISODE_ANY`），绝不写 null */
  episodeNumber: number;
  /** 起播线索；两条事实表都指不出可播目标时为 null（卡片照旧显示，点击退到详情页） */
  nav: WorkHistoryNav | null;
  positionSec: number;
  durationSec: number;
  /** 0~1，与 `HistoryRecord.progress` 同一算法（完播为 1） */
  progress: number;
  finished: boolean;
  /** 属于这一组的 `history` 行主键（整组删除与展开各源进度用） */
  historyIds: string[];
  /** 属于这一组的 `showKey`（`showRefOf` 口径，展开各源进度用） */
  showKeys: string[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface FavoriteRecord {
  /** `${sourceId}:${mediaId}` */
  id: string;
  sourceId: string;
  mediaId: string;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  /** 源已被删除时为 true */
  sourceRemoved: boolean;
  createdAt: Timestamp;
}

export interface FavoriteInput {
  sourceId: string;
  mediaId: string;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
}

/* ---------- 片单（HI-02） ---------- */

/**
 * 片单（`collections` store，DB v19）：用户手工维护的一组作品，回答「我想看/值得推荐的这批片子」。
 *
 * 与收藏的区别是**有无意图**：收藏是「这一条我 mark 过」（按源条目 `sourceId:mediaId` 一行，
 * 跨源同一部作品会散成好几条），片单是「这一批是一件事」（按作品根标题一行，跨源天然聚成一条）。
 * 因此片单不与收藏双向同步（决策 D4）——两个方向都建就会有两处真值，谁后写谁赢。
 */
export interface CollectionRecord {
  /** `stableId('col', name, createdAt)` */
  id: string;
  name: string;
  note: string | null;
  createdAt: Timestamp;
  /** 条目增删改与重排都要刷新：片单列表按它倒序（唯一的索引键） */
  updatedAt: Timestamp;
}

/** 建片单/改片单的入参 */
export interface CollectionInput {
  name: string;
  note?: string | null;
}

/**
 * 片单条目（`collectionItems` store，DB v19）：一行 = 一个作品在这一张片单里。
 *
 * **绑的是根标题，不是任何 id**（决策 D3）：`localWorks.workId` 是派生投影键，schema 明令
 * 「不许被用户数据引用」；`mediaId` 跨源不相等，用它做键等于把「跨源同作品只出现一个主条目」
 * 这条验收标准实现不了。根标题（`normalizeMediaRoot` 的产物）与 HI-01 的作品卡、片头片尾标记、
 * 下载归组共用同一把身份，所以并一次合并边在这几处同时生效。
 *
 * `root` 存的是**未折叠合并边**的根：有效作品键在读取时用当前边表折叠出来（`collectionFold`）。
 * 存折叠后的键会让「取消合并」退不回独立成组——边是后来才建的，写侧算的那一次折不回去。
 * 标题快照解析不出根（`m:` 那条兜底路径）时 `root` 为空串，此时以 `fallbackKey` 为准。
 */
export interface CollectionItemRecord {
  /** `stableId('colitem', collectionId, 有效作品键)`：同单同作品天然唯一 */
  id: string;
  collectionId: string;
  /** 归一化根标题（未折叠手动合并边）；解析不出根时为空串 */
  root: string;
  /** `root` 为空时的替代键（`m:<mediaId>` 那类兜底身份，同 `workKeyOf` 的孤儿口径） */
  fallbackKey: string | null;
  /** 加入时的条目快照标题（源侧原名，用于展示「原始名」与回溯年份/季号写法） */
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  /** 用户给这一条写的备注（决策 D2：一句话短评，上限 `COLLECTION_ITEM_NOTE_MAX_LENGTH`） */
  note: string | null;
  /** 起播线索（与 HI-01 的 `WorkHistoryNav` 同一形状）；指不出可播目标时为 null */
  nav: WorkHistoryNav | null;
  /**
   * 加入时见过的源 id 快照。**线索不是外键**：源删了这些 id 就成了历史，
   * 「现在有几个源」由读取侧的 fold 现算，不靠这里计数。
   */
  sourceIds: string[];
  /**
   * 备份恢复后的「还没接上本机内容」标记（决策 D5，语义同 BK-02 的 pending）。
   *
   * 片单条目本体是根标题，跨设备照旧成立；不照旧的是 `nav` 里那些本机 id。
   * 所以整条不丢，只把这条标成未关联，重关联上（或用户自己点开一次）即清。
   */
  pendingRelink: boolean;
  /** 手动序（密集整数，同单内唯一）；重排走整单重写，规模受 `COLLECTION_ITEMS_PER_COLLECTION_MAX` */
  sortOrder: number;
  addedAt: Timestamp;
  updatedAt: Timestamp;
}

/** 往片单里加条目的入参（快照字段可缺，缺则不落该行） */
export interface CollectionItemInput {
  title: string;
  posterUrl?: string | null;
  type?: MediaType;
  year?: number | null;
  note?: string | null;
  nav?: WorkHistoryNav | null;
  sourceIds?: string[];
}

/* ---------- 下载 ---------- */
export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'canceled';

export type DownloadSinkKind = 'filesystem' | 'idb-blob';

/** 暂停来源（OPT-01）：用户手动 / 仅WiFi策略强制 / 切后台冻结 */
export type DownloadPausedBy = 'user' | 'network' | 'background';

/* ---------- 功能扩展-4：下载增强（EXT-04） ---------- */

/** 下载清晰度档位（FR-62；`max` 取最高变体，其余按 RESOLUTION 高度封顶） */
export type HlsQuality = 'max' | '1080p' | '720p';

/** 产物容器（FR-60） */
export type DownloadContainer = 'ts' | 'mp4' | 'fmp4' | 'other';

/** 字幕随片下载策略（FR-64） */
export type DownloadSubtitlePolicy = 'preferred' | 'all' | 'none';

/**
 * P0-3 交付阶段：文件与库之间的可恢复记账。
 * - `published` `.mp4` 已 rename 到位，但记录仍指 `.ts`；
 * - `committed` 记录已原子改指 `.mp4`；
 * - `input-cleaned` `.ts` 已清理（终态，对账时直接跳过）；
 * - 缺省 = 这条记录早于 P0-3，凭盘上实况推断。
 */
export type DownloadDeliveryPhase = 'published' | 'committed' | 'input-cleaned';

/**
 * P0-3 处置分档：同一句「转封装失败」背后是六种不同处置，必须分开。
 * `verify-failed` = 原生已丢弃坏 `.mp4`、原件保留；`db-commit-failed` = 两份产物都在、记录仍指 TS。
 */
export type DownloadRemuxOutcome =
  | 'done'
  | 'skipped'
  | 'failed'
  | 'canceled'
  | 'timeout'
  | 'verify-failed'
  | 'unverified'
  | 'db-commit-failed';

/** 转封装结果（FR-60，后端原生执行，前端只读） */
export interface DownloadRemuxInfo {
  status: 'none' | 'done' | 'skipped' | 'failed';
  reason?: string;
  durationMs?: number;
  /** P0-3：处置分档（`reason` 保留原生原文供人读） */
  outcome?: DownloadRemuxOutcome;
  /** P0-3：交付阶段；只有 `pass` 复检过的产物才允许删掉 `.ts` */
  probeVerdict?: string;
  /** P0-3：交付阶段记账，供开机对账判断该从哪一步接着做 */
  delivery?: DownloadDeliveryPhase;
  /**
   * P0-3：`.mp4` 产物路径。`delivery` 停在 `published` 时记录仍指 `.ts`，
   * 对账靠这个字段（或同目录同名约定）找到那份没被引用的成品。
   */
  mp4Path?: string;
}

/** 本地 HLS 的一片：偏移与长度都指合并后的 TS 成品。 */
export interface DownloadHlsSegment {
  index: number;
  offset: number;
  length: number;
  duration: number;
  discontinuity: boolean;
}

/** 新下载的本地 HLS 索引；旧记录没有这份元数据，不能反推字节边界。 */
export interface DownloadHlsIndex {
  version: 1;
  playlistFingerprint: string;
  targetDuration: number;
  mediaSequence: number;
  segments: DownloadHlsSegment[];
}

/** 预检摘要（FR-65） */
export interface DownloadPreflightDigest {
  at: number;
  drmProtected: boolean;
  latencyMs: number | null;
  notes: string[];
}

export interface DownloadTask {
  /** uuid */
  id: string;
  sourceId: string;
  mediaId: string;
  episodeId: string;
  episodeNumber: number | null;
  /**
   * 资源实际来源线路（取自解析结果的 `PlaybackSource.lineId`）。
   * 下载列表入口据此回选线路，避免"下载的是第 2 集、在线解析落到第 1 集"。
   * 可选：老任务没有该字段，读取时按 null 处理，不做回填。
   */
  lineId?: string | null;
  title: string;
  episodeTitle: string | null;
  posterUrl: string | null;
  url: string;
  headers: Record<string, string>;
  /** 最近一次成功解析直链的时间；用于识别跨进程后续传 */
  linkResolvedAt?: number;
  format: MediaFormat;
  quality: string | null;
  status: DownloadStatus;
  /**
   * 暂停来源（OPT-01）：仅在 status 为 'paused' 时有意义。
   * 回前台/启动的自动恢复只复活 `'background'` 与旧记录（无此字段），
   * 不复活 `'user'`/`'network'`，避免唤醒用户主动暂停或在移动网络偷跑流量。
   * 可选：老任务没有该字段，读取时按 undefined 处理（视为可自动恢复）。
   */
  pausedBy?: DownloadPausedBy;
  /** 队列优先级，值小优先；默认 createdAt */
  priority: number;
  totalBytes: number | null;
  downloadedBytes: number;
  /** 字节/秒，非下载中为 0 */
  speedBps: number;
  retries: number;
  maxRetries: number;
  /** 支持 Range 续传 */
  resumable: boolean;
  sink: DownloadSinkKind;
  /** Android 相对 Data 目录的路径；Web 为 null */
  filePath: string | null;
  /** 安全重下候选的独立落盘路径；普通任务为空，绝不能覆盖旧成品 */
  artifactPath?: string | null;
  /** 安全重下候选指向的旧 completed 任务；成功后候选记录被消除 */
  replacesTaskId?: string | null;
  /** IndexedDB blobs 的 key；Android 为 null */
  blobKey: string | null;
  /** 字幕文件本地路径列表（Android 相对 Data 目录；Web 为 blob key） */
  subtitlePaths?: Array<{ path: string; lang: string; format: 'vtt' | 'srt' }> | null;
  /** 封面图本地路径（Android 相对 Data 目录；Web 为 blob key） */
  coverPath?: string | null;
  /** 待下载的字幕 URL 列表（创建时传入，下载完成后清空） */
  pendingSubtitleUrls?: Array<{ url: string; lang: string; format: 'vtt' | 'srt' }>;
  /** 待下载的封面 URL（创建时传入，下载完成后清空） */
  pendingCoverUrl?: string;
  /* ---------- 功能扩展-4：下载增强（EXT-04，全部可选，老数据兼容） ---------- */
  /** 批量分组标识；单集创建为 null（FR-61） */
  batchId?: string | null;
  /** 本次任务选定的清晰度档位；直链为 null（FR-62） */
  hlsQuality?: HlsQuality | null;
  /** 实际选中变体高度（变体无 RESOLUTION 时为 null）（FR-62） */
  selectedHeight?: number | null;
  /** 产物容器；null 表示尚未判定（FR-60） */
  container?: DownloadContainer | null;
  /** 转封装结果（FR-60；前端只读展示） */
  remux?: DownloadRemuxInfo | null;
  /**
   * DL-P0-2：整集产物的内容指纹（分片指纹按写入顺序滚动折叠）。
   * 同一 `mediaId` 下一集相同即判占位；被拒交付时置 null；断点续传的那一轮只折到本次新取的片。
   */
  contentDigest?: string | null;
  /** 预检估算体积（FR-65，仅展示与空间预留） */
  estimatedBytes?: number | null;
  /** 预检摘要（FR-65，任务详情与问题定位用） */
  preflight?: DownloadPreflightDigest | null;
  /** 创建时的字幕随片策略快照（FR-64） */
  subtitleSelection?: DownloadSubtitlePolicy | null;
  errorCode: ErrorCode | null;
  /** P0-3: HLS 下载已完成的分片序号列表（用于暂停续传） */
  completedSegments?: number[];
  /** FIX-D8: HLS 总分片数（用于启动自检，检测假完成记录） */
  hlsTotalSegments?: number;
  /** FIX-PLAY-D1: 清单里 #EXT-X-DISCONTINUITY 边界数（归因元数据：边界多的流时间轴/转封装更易出问题） */
  hlsDiscontinuities?: number;
  /** 排除签名与密钥 URI 后的 HLS 清单指纹，用于判断旧分片能否续传 */
  hlsPlaylistFingerprint?: string | null;
  /** P1：合并 TS 的本地 HLS 字节索引；仅 Android TS 下载生成。 */
  hlsIndex?: DownloadHlsIndex | null;
  /** P1：本地 m3u8 sidecar 路径；与 hlsIndex 同时落库。 */
  hlsIndexPath?: string | null;
  errorMessage: string | null;
  /**
   * B5：启动字节自检的结论。缺字段（`undefined`）= 这条记录还没被扫过，
   * 与 `state: 'ok'` 是两种状态——后者是「扫过且产物字节对得上」。
   * 只做标记：自检不改 `status`、不删文件，用户自己决定要不要重下。
   */
  integrity?: DownloadIntegrityMark | null;
  /**
   * D-H（U4）：离线弹幕预取的落账结果。缺字段（`undefined`）= 这条记录从没预取过
   * （历史数据，或它没有分集身份），界面只认「有键且存下过」，缺字段一律不渲染角标——
   * 不许把它显示成「预取失败」（红线 8：旧数据缺新字段必须有默认值）。
   */
  danmakuPrefetch?: DownloadDanmakuPrefetch | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  completedAt: Timestamp | null;
}

/** D-H：预取只在「缓存里确实存下弹幕」时写这条，所以没有失败态取值 */
export interface DownloadDanmakuPrefetch {
  /** 存下的条数（写入时必 > 0，空结果不落键） */
  count: number;
  /** 这批弹幕的来路，供日志与诊断回溯 */
  provider: DanmakuProviderId;
  /** 落账时刻 */
  at: Timestamp;
}

export type DownloadIntegrityReason = 'artifact-missing' | 'artifact-short' | 'peer-outlier';

export interface DownloadIntegrityMark {
  state: 'ok' | 'suspect';
  /** 仅 `state: 'suspect'` 有值 */
  reason?: DownloadIntegrityReason;
  /** 检出时量到的产物字节；`artifact-missing` 为 0 */
  artifactBytes?: number;
  /** 比对基准：记录自称的字节，或同作品兄弟任务的中位字节 */
  expectedBytes?: number;
  /** `artifactBytes / expectedBytes`，保留两位 */
  ratio?: number;
  checkedAt: Timestamp;
}

export interface CreateDownloadInput {
  sourceId: string;
  mediaId: string;
  episodeId: string;
  episodeNumber: number | null;
  /** 资源来源线路；由 `toDownloadInputs` 从解析结果透传，缺省 null */
  lineId?: string | null;
  title: string;
  episodeTitle: string | null;
  posterUrl: string | null;
  url: string;
  headers?: Record<string, string>;
  format: MediaFormat;
  quality?: string | null;
  /** 字幕文件 URL 列表（随视频一起下载） */
  subtitleUrls?: Array<{ url: string; lang: string; format: 'vtt' | 'srt' }>;
  /** 封面图 URL（随视频一起下载） */
  coverUrl?: string;
  /** 单次覆盖设置的清晰度档位（FR-62；直链忽略） */
  hlsQuality?: HlsQuality;
  /** 由 `createBatch` 注入的批次标识（FR-61；单集创建不传） */
  batchId?: string;
}

/**
 * B6：一条「看完自动清理」的撤销记录（整体存在 kv 单键下的数组里，保留 7 天）。
 *
 * 撤销语义是**重新下载**，不是把文件找回来——`downloadService.remove()` 会连任务记录一起
 * 删掉，`redownload()` 就再也拿不到原行，所以这里存的是「能否重建」而非「原行快照」：
 * `input` 就是当初 `create()` 的那份入参，撤销时原样再调一次 `create()`。
 */
export interface CleanupUndoEntry {
  /** 被清理任务的原 id，同时是本条记录的主键（一条任务对应一条撤销记录） */
  taskId: string;
  /** 重建任务所需的全部入参，原样快照 */
  input: CreateDownloadInput;
  title: string;
  episodeTitle: string | null;
  posterUrl: string | null;
  /** 该集完播时刻（毫秒），用于向用户说明「为什么删了它」 */
  finishedAt: number;
  /** 产物被删的时刻（毫秒），7 天保留期从这一刻起算 */
  removedAt: number;
  /** 释放的字节数（仅展示；删前量不到则为 0） */
  freedBytes: number;
  /**
   * 产物文件是否真的删掉了。`false` = 记录已消失但盘上留了个够不着的孤儿文件
   * （只读目录、权限被撤），清理日志要把它说出来。
   */
  fileDeleted: boolean;
}

export interface DownloadSummary {
  total: number;
  queued: number;
  downloading: number;
  paused: number;
  completed: number;
  failed: number;
  totalBytes: number;
  downloadedBytes: number;
  /**
   * 批次总进度（0~1），按任务加权：`completed` 记 1，其余按该任务自己的字节比。
   *
   * P2-1：不能用 `downloadedBytes / totalBytes` 当总进度——未开始任务的 `totalBytes`
   * 是 null，不进分母，于是「13 个任务里 2 个完成」会显示成 100%。
   */
  progress: number;
  /** 体积还未知（`totalBytes === null`）的任务数：非 0 时字节分母不可信 */
  unknownSizeTasks: number;
}

/* ---------- 设置 ---------- */
export type PlaybackRate = 0.5 | 0.75 | 1 | 1.25 | 1.5 | 2 | 2.5 | 3;
export type ThemeMode = 'dark' | 'light' | 'system';
export type Sensitivity = 'low' | 'medium' | 'high';

export interface SubtitleSettings {
  size: 'small' | 'medium' | 'large';
  color: 'white' | 'yellow';
  background: 'black' | 'none';
  /** 秒，-5 ~ +5 */
  offsetSec: number;
  preferredLang: string | null;
}

/**
 * 画面比例模式（P1 画面比例配置）
 * - contain：适应画面，完整显示，留黑边（默认）
 * - cover：裁剪铺满，不变形，裁掉部分边缘
 * - fill：拉伸铺满，填满屏幕但会变形
 */
export type ResizeMode = 'contain' | 'cover' | 'fill';

/**
 * 一条边界的来历（P1）。
 *
 * 「这条片头是用户在这的版本上标的」和「是从隔壁集按尾部锚点投过来的」在跳错时的代价完全不同，
 * 所以消费方（胶囊文案、进度条线型、自动跳闸门）必须能看到来源与置信，而不是只看到两个秒数。
 */
export interface SkipBoundary {
  sec: number;
  /** 锚点所属集号（-1 = 整季通用） */
  episodeNumber: number;
  source: SkipMarkSource;
  /** 0~1，见 `confidenceOf`：跨时长投影按差值扣分，继承与未确认再扣一档 */
  confidence: number;
  /** 锚点是否人工确认过（抬到人工档置信；自动值只在"量的是这一份素材"且更可信时才修正它） */
  verified: boolean;
  /** true = 本集没有自己的记录，这条是从别的集/整季投来的 */
  inherited: boolean;
  /** P2：这一侧被线路偏置平移过的秒数（省略或 0 = 没动） */
  biasSec?: number;
}

/**
 * 播放页运行时用的「已解析」区间：把某条 `SkipMarkRecord` 投影到当前这一集之后得到的秒数。
 * 边界是秒而不是比例——同一部剧各集时长可能不同，比例会把片尾算歪。
 */
export interface SkipMarks {
  /** 片头结束时刻（秒）；null 表示未标 */
  introEndSec: number | null;
  /** 片尾开始时刻（秒）；null 表示未标 */
  creditsStartSec: number | null;
  updatedAt: number;
  /** 两侧各自的来历；缺省或 null = 该侧没有可用数据（老 kv 数据读出来就是这个形状） */
  intro?: SkipBoundary | null;
  credits?: SkipBoundary | null;
}

/**
 * 标记来源。P1 先有手动与老 kv 两种；P2 的自动通道（跨版本画面模板匹配）追加在这里，
 * 好让「机器算出来的」永远不与「用户标的」混成一类——覆写纪律与置信度都按来源分级。
 *
 * P3 的 `imported` = 从 Jellyfin / Plex / 别的 PeanutMov 设备读进来的边界。它和 `frame_match`
 * 同属「不是本机这一版上亲手量的」：默认 `verified: false`（不自动跳、可被人工覆盖），
 * 但用户在播放页微调它时，那一次差值照样值得学进线路偏置。
 *
 * 同指纹直传（L1）不是一种来源而是读时判据（`SkipMarkRecord.originDigest`）：
 * 指纹相同说明标记本来就标在这一份素材上，不需要再造一条重复记录。
 */
export type SkipMarkSource = 'manual' | 'kv_legacy' | 'frame_match' | 'imported';

/**
 * 按产物指纹校准出来的边界（P2，存 kv `skipcal:<digest>`，不进 `skipMarks` 表）。
 *
 * `skipMarks` 一条记录 = 一个季集（跨版本共享的人工事实），而校准量说的是
 * "这一份素材上片头在第几秒"——按版本走，天然不同键。分开存才有这三条好处：
 * 永远盖不掉用户标的记录、随时可整批删除重算、换一版文件不必动人工数据。
 */
export interface SkipCalibration {
  /** 主键：整集产物的内容指纹（`DownloadTask.contentDigest`） */
  digest: string;
  showKey: string;
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  /** 校准这一版时的时长（秒），与 `refDurationSec` 同一口径 */
  refDurationSec: number;
  /** 帧匹配平均相似度（0~1）：管理与取证时看得见的原始证据 */
  score: number;
  /** 支撑结论的帧对数 */
  pairs: number;
  /** 折算置信度（0~1）：读时与投影结果比高者胜出 */
  confidence: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 可信度分档（P1）：决定界面怎么说、宿主会不会自动跳。
 * 阈值见 `CONFIDENCE_CONFIRMED` / `CONFIDENCE_AUTO`。
 */
export type SkipTier = 'confirmed' | 'inherited' | 'suspect';
/**
 * 片头/片尾标记记录（B-06 / v8）
 *
 * 主键是「作品身份 + 季集号」而不是 mediaId：`mediaIdOf(sourceId, sourceItemId)` 把源编进了
 * 哈希，换源/换线路必定得到新 mediaId，旧口径下标记会跟着一起丢。
 *
 * `refDurationSec` 是这套数据的关键约束——它是**采集这条标记时那一版的时长**。没有分母，
 * 片尾就没法按尾部锚点投影到时长不同的版本上（v7 迁移来的老数据正是这种情况，记 0 表示
 * 「无分母，只能按绝对秒直取」）。
 */
export interface SkipMarkRecord {
  /** `stableId('skip', showKey, episodeNumber)` */
  id: string;
  /** 作品身份键（根标题 + 季号），见 `showIdentityOf` */
  showKey: string;
  /** 季号；标题里没有季号写法时为 null */
  season: number | null;
  /** 集号；-1 = 整季通用（旧数据或解析不出集号时） */
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  /** 采集这条标记时的时长（秒）；0 = 无分母，投影退化为绝对秒 */
  refDurationSec: number;
  /** 锚点来自哪个 mediaId（排查「这条标记是哪一版标的」用） */
  originMediaId: string;
  /**
   * P2 / L1：锚点采集自哪一份产物（`DownloadTask.contentDigest`）。
   * 指纹相同 = 逐字节同一份素材，秒数可以原样直传，不必投影也不必看帧校准；
   * 老记录与在线播放（没有本地产物）为 null，天然不参与这条短路。
   */
  originDigest?: string | null;
  /**
   * P2：这条秒数是在哪条线路上量出来的（与 `biasKey` 同一口径，`sourceId|sourceItemId|线路名`）。
   * 用途只有一条：投影时若锚点本来就出自当前线路，**不再叠加线路偏置**——否则用户在 A 线
   * 逐集改准的值会被当成"跨线锚点"再平移一次，越学越偏。老记录为 null，按跨线处理。
   */
  originLine?: string | null;
  source: SkipMarkSource;
  /** 人工确认过：置信按人工档给（同素材的自动值压不过它，跨时长投影由画面校准修正，见 `confidenceOf`） */
  verified: boolean;
  createdAt: number;
  updatedAt: number;
}

/* ---------- 本地目录根（IM-01） ---------- */

/** 根来自哪个端的哪种选择机制（决定"重新授权"这一步怎么走） */
export type LocalRootPlatform = 'android' | 'web';

/**
 * 权限状态（IM-01 / D5）。
 *
 * 口径：**这是最近一次探针的结果，不是系统的实时事实**。Android 没有「持久授权被撤销」的
 * 广播，Web 的句柄权限也只能问出来，所以状态只在探针命中的那一刻更新（决策 U3：
 * 接受"下一次探针时可见"，不加轮询）。界面必须把「核验于 X 前」一起显示出来，
 * 免得用户把缓存值当成系统现状。
 *
 * 刻意不叫 `PermissionState`：DOM 已经有同名全局类型（Permissions API 的
 * `granted | denied | prompt`），语义完全不同，重名会在读代码时互相污染。
 */
export type LocalRootState =
  /** 正在向系统核实（瞬态，不入库） */
  | 'checking'
  /** 系统侧有持久授权，且列举探针成功 */
  | 'granted'
  /** 授权已经不成立（用户撤销 / 从未持久化成功）→ 下一步：重新授权 */
  | 'revoked'
  /** 授权还在，但目录本身取不到（卷卸载、卡被拔、目录被删）→ 下一步：换位置或移除该根 */
  | 'missing'
  /** 能恢复但必须用户动手（Web 首次进入需要点击；原生重选目录）→ 下一步：授权 */
  | 'needs_action'
  /** 当前端没有这个能力（iOS / 桌面浏览器无 File System Access）→ 界面只说明，不给按钮 */
  | 'unsupported';

/** `queryPermission` / `requestPermission` 的返回值（Web 侧原样，不与 `LocalRootState` 混用） */
export type LocalPermissionDecision = 'granted' | 'denied' | 'prompt';

/**
 * Web 端 `FileSystemFileHandle.getFile()` 结果里本应用只用的几件事。
 *
 * `size` / `lastModified` / `type` 是元数据（IM-02 枚举用）；`slice` / `arrayBuffer`
 * 是 IM-03 批次 B 采样才引入的读内容面。刻意只给这两个方法——任何想「把整个文件读进
 * 内存」的改动都必须回到这里显式扩接口，GB 级误用能被类型检查挡住。
 */
export interface LocalFileMeta {
  readonly size?: number;
  readonly lastModified?: number;
  readonly type?: string;
  /** `File extends Blob`，切片仍是同一种形状，所以返回值继续用本接口 */
  slice?(start?: number, end?: number): LocalFileMeta;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

/** Web 端 `FileSystemFileHandle` 的最小结构声明（IM-02 批次 B 起枚举要用） */
export interface LocalFileHandle {
  readonly name: string;
  getFile?(): Promise<LocalFileMeta>;
}

/**
 * Web 端 `FileSystemDirectoryHandle` 的最小结构声明。
 *
 * 不直接用 DOM 的 `FileSystemDirectoryHandle` 有两个原因：一是该类型在各 TS lib 版本里
 * 出现时间不一致，用它会让类型检查随 lib 版本抖；二是本应用**只用这几件事**（名字、
 * 权限问答、条目迭代、按名下钻），显式收窄后新增用法必须回到这里改，接口边界看得见。
 */
export interface LocalDirectoryHandle {
  readonly name: string;
  queryPermission?(details?: { mode?: 'read' | 'readwrite' }): Promise<LocalPermissionDecision>;
  requestPermission?(details?: { mode?: 'read' | 'readwrite' }): Promise<LocalPermissionDecision>;
  values?(): AsyncIterable<{ readonly kind: 'file' | 'directory'; readonly name: string }>;
  /**
   * IM-02 批次 B：按名字下钻。全部可选——真实浏览器一定有，但桩对象与旧记录里的
   * 句柄可能没有，桥层据此把「这句柄不会下钻」如实报成能力缺失，而不是抛给扫描循环。
   */
  getDirectoryHandle?(
    name: string,
    options?: { create?: false; mode?: 'read' | 'readwrite' },
  ): Promise<LocalDirectoryHandle>;
  getFileHandle?(
    name: string,
    options?: { create?: false; mode?: 'read' | 'readwrite' },
  ): Promise<LocalFileHandle>;
}

/** 一个本地目录根（DB v9 / `localRoots` store，IM-01） */
export interface LocalRootRecord {
  /**
   * 稳定的根身份：`localRootIdOf(uri)` = 根 uri 的哈希。
   * HM-02A 的 `LibraryQuery.rootId` 与路由参数 `root` 用的就是这个值，
   * 所以它必须**只由 uri 决定**：改名、重新授权、探针失败都不能换 id，
   * 否则用户手里的深链和后续扫描记录会跟着漂。
   */
  id: string;
  platform: LocalRootPlatform;
  /** Android：`content://…/tree/…`；Web：`local-fs:<目录名>#<随机串>`（句柄没有跨会话稳定 id，靠 nonce 区分同名不同目录） */
  uri: string;
  /** 用户可见目录名，取自系统返回值，不许从路径推导（中文与 SAF 文档名常带奇怪转义） */
  displayName: string;
  state: LocalRootState;
  /** 探针失败原文，只进日志与详情，不当用户文案用 */
  stateReason: string | null;
  /** 最近一次核验时刻；界面据此显示「核验于 X 分钟前」 */
  stateCheckedAt: number;
  /** IM-02 写入；未扫描过时为 null，界面显示「未扫描」而不是伪造时间 */
  lastScanAt: number | null;
  /**
   * IM-02：当前有权写这张表的扫描任务 id（决策 V1/V2 配套的写闸门）。
   *
   * 可选而非必填：v9 及更早的存量记录没有这一格，按 `?? null` 读（同 `migrations.ts`
   * 头部的字段变更规则），不为两个字段再动一次 store。
   */
  activeScanId?: string | null;
  /** IM-02：同一根的扫描代次，每次开始扫描 +1；批写时与 run 的 `generation` 比对 */
  scanGeneration?: number;
  addedAt: number;
  updatedAt: number;
  /**
   * 仅 Web：可结构化克隆但**不可 JSON 序列化**的目录句柄。
   * 落库靠 IndexedDB 的克隆算法原样保住它（见 `localRootRepo.toStorable` 为何不走 JSON 往返），
   * 也正因为这个字段，本表刻意不进备份白名单——换机后句柄必然无效。
   */
  handle?: LocalDirectoryHandle | null;
}

/** 当前端是否具备"选目录并持久授权"的能力（IM-01 / D5 的 `unsupported` 判定源） */
export interface LocalFsCapability {
  supported: boolean;
  /** 能力形态：SAF 目录树 / File System Access API / 完全没有 */
  mode: 'saf-tree' | 'fs-access' | 'none';
  /** `supported=false` 时的机器可读原因，界面按它挑降级文案 */
  reason: string | null;
}

/**
 * MX-01：注册表登记的能力名。
 *
 * 每一项都必须回答「这件事在当前端能不能做」，且**判定来自某一条具体通道**（原生桥在不在、
 * 浏览器 API 有没有），不来自「是不是原生」。加一项就要同时加一个探针，否则宁可不加。
 */
export type CapabilityName =
  /** 能否拉起系统目录选择器（Android SAF / 浏览器 File System Access） */
  | 'selectDirectory'
  /** 授权能否跨会话保留：SAF `takePersistableUriPermission` / Web 句柄进 IndexedDB */
  | 'persistPermission'
  /** 浏览器 File System Access 这一条具体通道（原生端走 SAF，故为 false 且 mode 说明原因） */
  | 'fileSystemAccess'
  /** 扫描能否在应用退后台后继续跑（当前两端都是 false，见 `capabilityService` 注释） */
  | 'scanInBackground'
  /** 原生播放引擎（ExoPlayer）能否接管本次播放 */
  | 'nativePlayback'
  /** 能否把文件/链接交给系统分享面板（原生分享桥 / `navigator.share`） */
  | 'shareFile'
  /** 有没有系统通知通道。只说通道，**不代表已授权**（授权态在 `notificationScheduler`） */
  | 'notifications'
  /** 能否取到磁盘/配额余量（MediaTool 桥 / `navigator.storage.estimate()`） */
  | 'quota'
  /** 爬虫运行时（jar / drpy）是否在包里——`SourceCard` 的 appOnly 真语义 */
  | 'spiderRuntime';

/**
 * 能力形态：同一件事在不同端走的不同通道。
 *
 * `mode` 在 `supported=true` 时指明用了哪条通道，在 `supported=false` 时也可能有值
 * （如原生端 `fileSystemAccess` 的 mode 是 `saf-tree`：不是缺能力，是换了条路）。
 */
export type CapabilityMode =
  | 'none'
  | 'saf-tree'
  | 'fs-access'
  | 'native-bridge'
  | 'local-notifications'
  | 'web-notification'
  | 'system-share'
  | 'web-share'
  | 'exo-player'
  | 'storage-estimate';

/**
 * 一次能力探测的结论。形状与 {@link LocalFsCapability} 一致，便于两个界面共用转述逻辑。
 *
 * 约定：`supported=true` 时 `reason` 必为 `null`（能做的事不需要借口）；探测本身失败
 * 一律落成 `supported=false` + `reason='probe_failed'`，调用方不得把它读成「该端不支持」。
 */
export interface CapabilityStatus {
  supported: boolean;
  mode: CapabilityMode;
  reason: string | null;
}

/** 选择目录的结果（`null` = 用户取消，不是失败） */
export interface LocalRootPickResult {
  uri: string;
  displayName: string;
  handle?: LocalDirectoryHandle | null;
}

/** 系统侧当前已持久化的授权条目（原生 `persistedUriPermissions` / Web 句柄库） */
export interface LocalRootPersistedEntry {
  uri: string;
  displayName: string;
  persisted: boolean;
}

/**
 * 权限探针结果：列举根目录下的前 `LOCAL_ROOT_PROBE_LIMIT` 个条目，证明授权真能用。
 *
 * 只回条数不回条目内容——扫描是 IM-02 的职责，探针提前把文件列表带回来就等于
 * 悄悄建了一个没有游标、没有取消、没有落库的假扫描。
 */
export type LocalRootProbeResult =
  | { ok: true; sampleCount: number }
  | {
      ok: false;
      code: 'E_PERMISSION_REQUIRED' | 'E_ROOT_UNAVAILABLE';
      reason: string | null;
      /**
       * Web 端 `queryPermission` 的原始回答，用来分「重新授权一下就好」和「授权已经没了」：
       * `prompt` = 还能用一次点击换回来（`needs_action`），`denied` = 需要重新选目录（`revoked`）。
       * 原生端没有这个概念，留 null。
       */
      decision?: LocalPermissionDecision | null;
    };

/* ---------- 本地扫描（IM-02） ---------- */

/**
 * 一次扫描的生命周期状态。
 *
 * `interrupted` 只由冷启动补标：进程被系统杀掉时没人有机会写这个值，
 * 所以它的判据是「上一轮进程留下的非终态 run」，不是进程内的某个标志。
 */
export type LocalScanState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'interrupted';

/** 扫描的来路：只影响日志与界面措辞，不影响扫描行为 */
export type LocalScanTrigger = 'manual' | 'resume';

/** 条目分类，由扩展名判定（决策 V3 的白名单）。不认识的扩展名根本不入库 */
export type LocalEntryKind = 'video' | 'subtitle' | 'nfo' | 'image';

/** 本地文件指纹的档位（IM-03 / 决策 W2） */
export type LocalFileHashTier = 'none' | 'sample' | 'full';

/** 本地文件可用性（IM-03 / 决策 W3、W4）：缺省按 `available` 读，见 `LocalFileEntry.availability` */
export type LocalFileAvailability = 'available' | 'missing' | 'permission_required';

/**
 * Provider 枚举回来的单个目录条目（尚未落库的原始形态）。
 *
 * `size` / `mtimeMs` 允许为 null：SAF provider 不保证给（部分云盘实现返回 null），
 * Web 端要 `getFile()` 才有。缺就如实缺——IM-03 的指纹分级会把「拿不到」当成
 * 一个独立档位，而不是把 null 折算成 0 冒充「一个 0 字节的文件」。
 */
export interface LocalEntry {
  /**
   * 原生 = SAF documentId；Web = 相对根目录的路径（没有独立的文档 id 概念）。
   * 可为 null：个别 provider 不返回 DOCUMENT_ID 列，这种目录只能靠路径续扫，不能编一个假 id。
   */
  documentId: string | null;
  name: string;
  isDirectory: boolean;
  mimeType: string | null;
  size: number | null;
  mtimeMs: number | null;
}

/**
 * 一批枚举的结果（决策 V1：游标以目录为粒度）。
 *
 * `nextOffset` 非 null = 这个目录太大没取完，下次从该偏移续取；
 * 目录取完即为 null，调用方据此把游标推进到下一个目录。
 */
export interface LocalListResult {
  entries: LocalEntry[];
  nextOffset: number | null;
}

/** 播放定位：由 provider 交出，不含任何可播字节（Web 的 blob URL 除外） */
export interface LocalPlayableUri {
  scheme: 'content' | 'file' | 'blob';
  uri: string;
  mimeType: string | null;
  /** Web blob URL 的撤销句柄；原生侧为 undefined */
  revoke?: () => void;
}

/**
 * 采样取字节的入参（IM-03 / 批次 B）。
 *
 * 两个定位字段都要给得起：`documentId` 是原生主路径（SAF 的 id 是 `image:12345` 这种不透明
 * 值，从路径拼不出来），`relativePath` 是没有 id 时的兜底（Web 端本来就只有路径，个别
 * provider 也不返回 DOCUMENT_ID）。`size` 只是让原生少查一次 provider，**不能当断言**——
 * 枚举到取样的这段时间文件可能已经变了，桥以自己读到的实际大小为准回写。
 */
export interface LocalSampleFile {
  documentId: string | null;
  relativePath: string;
  size?: number | null;
}

/**
 * 读封面图的目标（MD-03 批次 B）。
 *
 * 与 {@link LocalSampleFile} 同构，所以直接是别名而不是第二个接口：两端定位一个文件的
 * 方式本来就该只有一套（`documentId` 主路径 + `relativePath` 兜底），复制一份字段表
 * 迟早会漂移成「采样能读的路径封面读不到」。
 */
export type LocalImageFile = LocalSampleFile;

/**
 * 一个文件的首尾采样（IM-03 / 决策 W2 的取数形态）。
 *
 * 为什么是「头 + 尾」而不是只读前 256KB：换内容最常见的是整段重编码，只按头算会把
 * 「头部一致、正片不同」的两部片子看成一份；全量读又是小时级代价（见 W2 的不预哈希）。
 * 桥把 base64 解成字节再交出来，上层永远只见 `Uint8Array`；某一段拿不到就是 null，
 * 不许拿空数组冒充「这段是空的」（空文件与读失败是两回事）。
 */
export interface LocalFileSample {
  head: Uint8Array | null;
  tail: Uint8Array | null;
  /** 读取时的真实大小；provider 不告诉就回 null，调用方只能按 stat 判 */
  size: number | null;
}

/** 扫描进度统计（随每批一起落库，重启后界面念的还是同一份） */
export interface LocalScanStats {
  /** 向系统看到过的**文件类**条目总数（含白名单外；目录另记在 `dirs`） */
  seen: number;
  /** 实际入库的条目数——决策 V6 的条目上限以此判定，否则十万个 `.txt` 会把扫描自己闸死 */
  written: number;
  /** 因不在扩展名白名单而跳过的条目数 */
  skippedByExt: number;
  /** 已走完（或被判定失败）的目录数，恒 ≥ `failedDirs` */
  dirs: number;
  /** 枚举失败的目录数（不中断整轮，逐目录记账） */
  failedDirs: number;
  /** 因超过深度上限（决策 V6）而没有进去的目录数——既不算走完也不算失败 */
  skippedByDepth: number;
  /**
   * IM-03 的四类账（决策 W3/W6）：本轮**新增**、**变化**（同路径 stat 变）、
   * **标为缺失**、**改名/移动配对成功**。全部可选：v10 存量台账没有这四格，
   * 读到缺省按 0（口径同 `activeScanId` 的 `?? null`），不做迁移回填。
   */
  added?: number;
  changed?: number;
  missing?: number;
  rematched?: number;
  /** 该算指纹却没算成的条目数：超出 `LOCAL_SCAN_HASH_BUDGET_PER_RUN`，或文件读不到 / 没有 Web Crypto（决策 W2 的闸门留痕） */
  hashSkipped?: number;
  /** 本轮因**目录级**授权失效被标成 `permission_required` 的条目数（决策 W4，界面「需权限 M」） */
  permissionMarked?: number;
  /** 配对工作量触顶（`LOCAL_SCAN_REMATCH_LIMIT`）而没处理的候选对数（决策 W6 的「未配对」） */
  unmatched?: number;
  /**
   * IM-04 批次 B：本轮已写进 `localScanIssues` 的逐条证据行数，按族分两格。
   *
   * 这两格只是**写入闸门**（触顶 `LOCAL_SCAN_ISSUE_CAP` 后不再落证据），不是展示口径：
   * 界面上的「N 条」永远取自 `skippedByExt` / `failedDirs`，那才是全量账。
   * 之所以放在台账里而不是 `count()` 现算：本 store 只有 `by-root` 一个索引，
   * 按族计数得再加一个复合键，而那个索引除了数数没有消费面（升级规则 1：建了删不掉）。
   * 续扫换 runId 后同一路径可能被再枚举一次，覆盖写会把计数多加 1——上限是保护值，
   * 差一条不影响判定，故不做去重（去重要多开索引，代价更大）。
   */
  issueExtKept?: number;
  issueDirKept?: number;
  /**
   * BUG-04 批次 C：本轮写进 `localScanIssues` 的「改名/移动没接上」证据行数。
   * 同上面两格一样只是写入闸门读数（触顶后不再落证据），展示总数取 `unmatched`。
   */
  issueRematchKept?: number;
  /**
   * BUG-03 批次 B：本轮归并掉的同路径重复**行数**（不是组数）与被搬到保留行上的用户数据项数。
   *
   * `duplicateDataMoved` 只数「搬过去的」，不数「丢掉本就过期/较旧的那一份」——后者没有
   * 任何用户事实换了主人，报进同一个数里等于虚报工作量。老台账读到缺省按「没做过归并」处理。
   */
  duplicatesMerged?: number;
  duplicateDataMoved?: number;
}

/**
 * IM-04 批次 B：逐条证据的族。批次 B 那两族是「一条一条能列出来」的既有事实——
 * 权限受限与文件不存在本来就是条目级状态（在 `localFiles.availability` 里，属整根现算），
 * 识别待确认在投影里，字幕编码则压根没探测。
 *
 * BUG-04 批次 C 加第三族 `rematch_unmatched`：配对失败以前只有一个数字，界面对
 * 「哪个新文件没接到旧条目上」一无所知。这一族是**本轮结论**而非历史账，
 * 每轮扫描先按族清账再写（见 `localScanIssueRepo.deleteByKind`），
 * 否则改名完成后旧答案还会挂在修复队列里。
 */
export type LocalScanIssueKind = 'ext_skipped' | 'dir_failed' | 'rematch_unmatched';

/**
 * 一条扫描逐条证据（DB v17 / `localScanIssues` store，IM-04 批次 B）
 *
 * 主键是 `stableId('lsi', rootId, kind, relativePath)`：同一路径在同一根里被反复枚举
 * 就是覆盖写，天然幂等；把 `runId` 放字段而不是键里，是为了让**续扫换轮**不至于把上一轮
 * 已经攒下的证据变成孤儿（决策见 migrations.ts 的 v17 登记）。
 */
export interface LocalScanIssue {
  id: string;
  rootId: string;
  /** 最后一次见到这条证据的扫描轮次（只做溯源与日志，不作为查询键） */
  runId: string;
  kind: LocalScanIssueKind;
  /**
   * `ext_skipped` / `rematch_unmatched` = 文件相对路径；`dir_failed` = 目录相对路径。
   * 分隔符统一 `/`，根目录为空串
   */
  relativePath: string;
  /**
   * `dir_failed` 存分类后的错误码（`E_PERMISSION_REQUIRED` 等）；
   * `rematch_unmatched` 存成因短码（`cap` / `ambiguous` / `sample_failed` / `hash_mismatch`，
   * 出处是 `localScanService.REMATCH_UNMATCHED_CAUSES`）；`ext_skipped` 留 null
   */
  code: string | null;
  /** 一句话说清是什么：`ext_skipped` 放扩展名，`dir_failed` 放报错摘要，`rematch_unmatched` 放成因文案 */
  detail: string;
  /** 最后一次写入时间 */
  at: number;
}

/**
 * IM-04 批次 C：一条「不再提醒」的忽略记录（kv 前缀族 `local-scan-ignored:`）。
 *
 * 键位是 `rootId|relativePath` 而不是 fileId：可忽略的两类里，`ext_skipped` 压根没有
 * fileId（没进 `localFiles`），`dir_failed` 是目录也没有——只有相对路径是两类共享的稳定
 * 身份。代价如实写进界面文案：文件改名或挪位置后忽略自然失效，下一轮会重新提示。
 */
export interface LocalScanIgnoreRecord {
  /** 忽略时给的一句话（界面原样念回）；允许空串 */
  reason: string;
  /** 忽略动作发生的时刻 */
  ignoredAt: number;
}

/** 恢复扫描需要的游标：待处理目录栈 + 当前目录内续取偏移（决策 V1） */
/**
 * 游标里的一个待扫目录（决策 V1 的「目录粒度」落点）。
 *
 * 定位信息两端都要存全，不能只存路径：原生 SAF 的 `buildChildDocumentsUriUsingTree`
 * 只认 provider 返回的 `document_id`，而它在 MediaProvider / MTP / 网盘类 provider 下是
 * `image:12345` 这种不透明值，**拼不出**「根 id + 相对路径」。只存路径的话，恢复扫描时
 * 就得从根逐级重枚举才能换回 documentId，深目录的代价直接压在续扫那一次上。
 */
export interface LocalScanCursorDir {
  /** provider 给的目录文档标识；`null` = 根目录，由 provider 自己从 tree uri 解析 */
  documentId: string | null;
  /** 相对根目录的路径，`/` 分隔，根目录为空串；Web 端下钻与索引导出都靠它 */
  path: string;
}

export interface LocalScanCursor {
  /** 栈顶优先（深度优先）；容量受 `LOCAL_SCAN_MAX_ENTRIES` 间接约束 */
  pendingDirs: LocalScanCursorDir[];
  /** 当前目录已取到哪个偏移；null = 从头开始 */
  offset: number | null;
}

/** 一条本地文件索引（DB v10 / `localFiles` store，IM-02） */
export interface LocalFileEntry {
  /**
   * 稳定的文件身份（决策 V2）：首次扫到时用 `newId()` 生成，之后**只随内容走不随路径走**。
   *
   * 刻意不由 `rootId + 路径` 派生：SAF 的 documentId 本身就是路径（`primary:Movies/a.mp4`），
   * 改个名就会换值，而 IM-03 要求「改名尽量保留 fileId」——派生键会把那条路堵死。
   */
  id: string;
  /** 归属的目录根（`LocalRootRecord.id`），与 `relativePath` 一起定位唯一一条 */
  rootId: string;
  /** 相对根目录的路径，分隔符统一 `/`；不含根目录名，改名/移动只改这一格 */
  relativePath: string;
  name: string;
  /** 小写扩展名，不含点；无扩展名为空串 */
  ext: string;
  kind: LocalEntryKind;
  /** 原生 = SAF documentId；Web 端没有这个概念，留 null */
  documentId: string | null;
  mimeType: string | null;
  size: number | null;
  mtimeMs: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** 最近一次见到它的扫描 id；IM-03 据此算「本次未出现 = 可能已删除」 */
  lastScanId: string;
  /**
   * 内容指纹（IM-03 / 决策 W2）：**默认不计算**，只在两处需要判「是不是同一份内容」时算——
   * 同路径但 stat 变了、以及消失集合 × 新增集合的改名配对。
   *
   * 语义是「最后一次可信的采样摘要」，不是「与当前内容一致」：stat 变了时这一格**先留着**，
   * 由 `hashTier='none'` 标成待重算——留着它才有东西可比（touch 还是真换内容、改名配对
   * 都靠这个对比），置 null 就等于把判断依据扔了。缺省 = v10 存量行从没算过（等同 `null`），
   * 不迁移、不回填（决策 W1）。
   * 采样口径见 `LOCAL_SCAN_SAMPLE_HEAD_BYTES` / `LOCAL_SCAN_SAMPLE_TAIL_BYTES`。
   */
  contentHash?: string | null;
  /**
   * 指纹的可信档：`none` = 没有可信指纹（没算过，或 `contentHash` 已是过期基线）；
   * `sample` = 头尾采样且与当前 stat 同步；`full` = 全量（接口留着，默认链路不接）。
   */
  hashTier?: LocalFileHashTier;
  /**
   * 内容代次（决策 W5）：只有「同路径且 stat 变（或哈希确认变）」才 +1；
   * 改名 / 移动配对成功只换 `relativePath`，这一格不动。缓存键 `fileId/revision` 靠它表达
   * 「这份内容变过」，缺省按 1 读（老行没这格）。
   */
  revision?: number;
  /**
   * 可用性（决策 W3/W4）：只有**干净走完的整轮**才有权把没见到的条目写成 `missing`；
   * 目录级 `E_PERMISSION_REQUIRED` 才写 `permission_required`。缺省按 `available` 读。
   */
  availability?: LocalFileAvailability;
}

/** 一次扫描任务（DB v10 / `scanRuns` store，IM-02） */
export interface LocalScanRun {
  id: string;
  rootId: string;
  /**
   * 同一根内递增的代次。写库时与 `LocalRootRecord.scanGeneration` 比对，
   * 不匹配的批写整批丢弃——这是「旧扫描覆盖新结果」的唯一防线，且必须在校验同事务内完成。
   */
  generation: number;
  state: LocalScanState;
  trigger: LocalScanTrigger;
  cursor: LocalScanCursor;
  stats: LocalScanStats;
  /** 当前正在枚举的目录（相对路径），只给界面念，不参与判定 */
  currentDir: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** 终态为 `failed` 时的机器码（复用既有 ErrorCode，不新增） */
  errorCode: string | null;
  errorMessage: string | null;
  /**
   * 本轮**目录级** `E_PERMISSION_REQUIRED` 的目录相对路径（IM-03 / 决策 W4 的证据链）。
   *
   * 为什么记在台账而不是当场改条目：读不到的目录里那些行「现在到不了」，但同一条目可能同时
   * 被别的证据覆盖，且一次目录失败就整批写库会把事务边界搞乱——留给收尾对账一次处理，
   * 那里已经有代次闸门和上限。根级失败不记这里（W4：根都读不动时整轮已判失败，不动条目）。
   * 可选 + 不迁移：v10 存量行没这格，按空数组读。
   */
  permissionDirs?: string[];
}

/* ---------- 扫描报告与修复队列（IM-04） ---------- */

/**
 * 修复队列的七类问题，逐类对应方案 IM-04 的失败聚合口径。
 *
 * 刻意与批次 B 的新表 `localScanIssues` 不同名：那一行是**扫描时留下的证据**，
 * 这一组是**界面要说出口的类别**。证据可以缺（今天没记），类别不能说没有——
 * 缺证据由 `LocalReportCategory.evidence` 说话，而不是把一类从枚举里删掉。
 */
export type LocalReportIssueKind =
  /** 条目可用性为 `permission_required`：授权掉了或 provider 不给读 */
  | 'permission'
  /** 条目可用性为 `missing`：上一轮见过、这一轮整根读完没见到 */
  | 'missing'
  /** 文件名认不出季集 / 把握度低 / 年份各执一词（`needsReviewCount` 那一格） */
  | 'unparsed'
  /** 白名单外被跳过的条目（`stats.skippedByExt`）：不是故障，是「不收」 */
  | 'ext_skipped'
  /** 枚举失败的目录（`stats.failedDirs`），其中权限类的路径在 `permissionDirs` 里 */
  | 'dir_failed'
  /** 侧车字幕编码读不通（MD-04 的失败码）：只有真去读一次才知道，见批次 E */
  | 'subtitle_codec'
  /** 改名/移动后没接上旧条目的新文件（`stats.unmatched`）：BUG-04 批次 C */
  | 'rematch_unmatched';

/**
 * 一类问题今天能说到什么程度。三档互斥，界面每档都有一句可说的话：
 *
 * - `items`：有数、且有可逐条操作的明细（批次 A 的明细是**目录粒度**，非条目粒度）；
 * - `count_only`：只有台账给得出的总数，明细没被记下来——说得出「有几条」，说不出「是哪条」；
 * - `unavailable`：这一类今天没有证据来源。`count` 必为 `null`，界面写「未知」，
 *   **绝不折算成 0**（把不知道说成没有，正是这条队列最不该犯的错）。
 */
export type LocalReportEvidence = 'items' | 'count_only' | 'unavailable';

/** 报告里一行明细（批次 A 全部来自 `localWorks` / 台账，因此是目录粒度） */
export interface LocalReportItem {
  kind: LocalReportIssueKind;
  /** `dir` = 这一行代表一个目录（`path` 是目录相对路径）；`file` 留给批次 B 的条目级证据 */
  level: 'dir' | 'file';
  /** 相对根的目录路径，`/` 分隔；根目录本身为 `''`（与 `LocalWorkRecord.dirPath` 同口径） */
  path: string;
  /** 展示名：目录最后一段；根目录念根名由界面负责，这里不猜 */
  name: string;
  /**
   * 这一行的量级，语义随 `kind` 变，由 `LOCAL_REPORT_ISSUE_META.countLabel` 说明：
   * 不可用两类 = 该目录内**非 available 的视频数**（`fileCount - availableCount`，
   * missing 与 permission_required 在这两格里分不开，所以两类的这个数字可以相等）；
   * 待确认 = 该目录的 `needsReviewCount`；台账类为 `null`。
   */
  count: number | null;
  /** 该目录内视频总条数（无投影行为 `null`，不是 0） */
  total: number | null;
  /** 该目录内条目最近一次被见到的时刻（`LocalWorkRecord.lastScannedAt`）；无证据为 `null` */
  at: number | null;
  /** 这一行的补充说明（例如「其中若干条是权限问题」），只给界面念，不参与判定 */
  note: string | null;
}

/** 一类问题的汇总视图 */
export interface LocalReportCategory {
  kind: LocalReportIssueKind;
  evidence: LocalReportEvidence;
  /** 总数；`unavailable` 时为 `null`。`count_only` 与 `items` 时来自各自的唯一来源 */
  count: number | null;
  /**
   * 其中已被用户标「不再提醒」的数量（IM-04 批次 C）。只有台账两类（`ext_skipped` /
   * `dir_failed`）可能有非零值——忽略按路径记，只有这两类有逐路径证据可对；
   * 投影类的计数是条目级投影，没有可指认的路径身份。`count` 不减它：总数仍是台账真值，
   * 「还剩几条要动手」由 `pendingKinds` 按 `count - ignored` 另算。
   */
  ignored: number;
  /** 有界明细（`LOCAL_REPORT_ITEM_LIMIT` 条），`count_only` / `unavailable` 时为空数组 */
  items: LocalReportItem[];
  /** 明细或整根读数被上限截断：界面必须写「可能还有未列出的」，不能把列出的当全部 */
  truncated: boolean;
  /** 为什么只有计数 / 为什么读不到，一句人话；`items` 且无保留意见时为 `null` */
  note: string | null;
}

/** 报告能不能说数字。四态与 `LocalOverviewStatus`（HM-01 批次 B 的概览读模型）逐字一致，
 *  刻意在类型层重述而不是让 `types` 反向 import 服务层；服务里两处共用同一份判定逻辑。 */
export type LocalReportStatus = 'ready' | 'no_run' | 'running' | 'failed';

/** 单个根的扫描报告（IM-04 批次 A 的读模型，`localScanReportService` 的唯一产出） */
export interface LocalRootReport {
  rootId: string;
  /** 与概览读模型同一套四态：`ready` 才可以说数字，`running` 刻意不读 */
  status: LocalReportStatus;
  /** 读数来自哪一轮；`no_run` 时为 `null` */
  runId: string | null;
  runState: LocalScanState | null;
  /** 那一轮的落定时刻；未落定为 `null` */
  finishedAt: number | null;
  /** 各类齐全：缺证据的类也在，只是 `evidence: 'unavailable'` */
  categories: Record<LocalReportIssueKind, LocalReportCategory>;
  /**
   * 已知且非零的类别，按 `LOCAL_REPORT_ISSUE_META` 的固定顺序。
   *
   * 刻意不做「待处理总数」：`permission` / `missing` / `unparsed` 的单位是**条目**，
   * `dir_failed` 的单位是**目录**，`ext_skipped` 干脆不是故障（白名单外，本来就不收）。
   * 把三种单位加成一个数是假精确，界面按类别念各自的那句才说得通。
   */
  pendingKinds: LocalReportIssueKind[];
  /** 至少一类没有证据：界面因此不能说「没有问题」，只能说「已核对的部分没有问题」 */
  anyUnknown: boolean;
  /** 本轮台账记得的枚举失败目录数（`stats.failedDirs`），`ready` 之外为 `null` */
  failedDirs: number | null;
  /**
   * 同路径重复行的归并读数（BUG-03 批次 B），一句话或 `null`。
   *
   * 只有本轮真合并过才有话可说；`null` 涵盖两种情形——老台账没这两格、以及这一轮一条重复都没有。
   * 界面按 `null` 整句不出现，不写「合并 0 条」（那是把没发生的事念出来）。
   */
  mergeNote: string | null;
  /** 本次核对耗时（毫秒），供真机读数写进文档 */
  durationMs: number;
}

/**
 * 多根合并后的首页视图（`localScanReportService.summarize` 的产出）。
 *
 * 某一类跨根合并后仍可能没有证据（那个根读不到），所以 `counts` 的值域含 `null`：
 * 「有根没核对成功」不能把整类折成 0，也不能折成「其它根加起来那么多就是全部」。
 */
export interface LocalReportSummary {
  /** 至少一根 `ready`：各类的数字才可以说出口 */
  ready: boolean;
  anyFailed: boolean;
  anyRunning: boolean;
  anyNoRun: boolean;
  counts: Record<LocalReportIssueKind, number | null>;
  /**
   * 各类已被忽略的数量（IM-04 批次 C），只累计 `ready` 的根。非 ready 根连报告都没读出来，
   * 它的忽略数不知道——把别的根的数字填进来冒充整类，与 `counts` 遇 null 时的口径同罪。
   */
  ignored: Record<LocalReportIssueKind, number>;
  pendingKinds: LocalReportIssueKind[];
  anyUnknown: boolean;
}

/**
 * 本地条目识别结果的把握度（MD-01 / 决策 X1）。
 *
 * 前三档是解析器给的：`high` = 文件名里写了明确季集标记，`medium` = 只命中模板层线索
 * （纯数字集号、年份、画质标记），`low` = 只剩目录名或什么都没命中。`'user'` 由用户确认那一层写：
 * 那是用户确认而不是推断结果，混进同一枚举，界面就没法回答「这条是我看的还是它猜的」。
 */
export type LocalParseConfidence = 'high' | 'medium' | 'low' | 'user';

/**
 * 一行的封面是怎么来的（MD-03 批次 A）。
 *
 * 只有两档是有证据的：`'dir-image'` = 这个目录里确实有一张图，按 `fileId` 指得到它；
 * `'user'` = 用户在这个目录的候选里挑过一张（批次 C）。**没有**「在线元数据海报」这一档：
 * 本地作品没有 `mediaId`、也没有跨源匹配链路（属 MD-02），把它写进枚举就是给一个
 * 今天填不出来的值留位置。NFO `<thumb>` 同样属 MD-02（本地链路今天不解析 NFO 文本）。
 */
export type LocalPosterSource = 'dir-image' | 'user';

/**
 * 封面的身份（不是地址）。
 *
 * 刻意不带 URL：`blob:` 地址是会话级的、且要等原生读图回来才有，落库等于把一次
 * 异步产物当成事实存下来（下次启动它必然是废的）。渲染侧按 `fileId + revision`
 * 现算缓存键（`localFileCacheKey`），文件换内容 → 代次 +1 → 键变 → 旧封面自动失效。
 */
export interface LocalPosterRef {
  fileId: string;
  /** 取封面那一刻的 `LocalFileEntry.revision`（缺省按 1 读，口径同 `revisionOf`） */
  revision: number;
  source: LocalPosterSource;
}

/**
 * 本地作品投影的一行（DB v11 / `localWorks` store，HM-02B / 决策 U1）。
 *
 * **本批的「作品」= 一个目录**：`workId = rootId + 目录相对路径`，`title` 取目录名。
 * 这不是产品意义上的最终作品身份——跨源合并与多来源标题归属仍属 MD-02。正因为它是
 * 派生数据、随时可以整根重建，才允许落库；**任何用户数据都不许按 `workId` 存**
 * （进度、收藏、标记一旦绑上去，将来换键就等于凭空丢数据；用户确认按 `fileId` 存，见 MD-01 批次 C）。
 *
 * MD-01 之后本行多了六个识别字段（`year / mediaKind / episodeCount / parsedTitle /
 * parseConfidence / needsReviewCount`）：它们全部**可选**，因为 v11 的存量行没有这几格，
 * 读出来按「未知」处理即可，不必为此升版本。**空 = 还不知道**这条口径不变——
 * 认不出年份就留 `null`，不许回落 `0`；认不出类型也不许填 `'other'`。
 * PL-01 起补上版本数三格（`multiVersionEpisodes / maxVersionsPerEpisode / versionCount`，同样可选）：
 * 判不出集号时仍留 `null`，不拿「单文件」冒充「单版本」。
 *
 * 本行那三格 `year / mediaKind / episodeCount` 是**文件名推断**的结果；同名的三格另有两处来源——
 * 用户的显式确认（`localParseOverrides`，DB v12，按 `fileId` 钉）和目录级 NFO 的声明
 * （`workMetadata`，DB v14，按 `workId` 关联）。三者同时存在时按方案 §5.3 的优先级取：
 * **用户确认 > NFO（文件里写着的）> 文件名推断**，上一级没写的格子才由下一级补上——
 * 推断值冒充声明值是把猜的当真的，反过来丢弃声明则是把已知的当没有。
 */
export interface LocalWorkRecord {
  /** `rootId` + 目录相对路径（根目录本身为空串），见文件头注释的语义边界 */
  workId: string;
  rootId: string;
  /** 相对根的目录路径，`/` 分隔、无前导斜杠；根目录本身为 `''` */
  dirPath: string;
  /** 目录最后一段；根目录取 `LocalRootRecord.displayName` */
  title: string;
  /** 该目录内 `kind === 'video'` 的条数 */
  fileCount: number;
  /** 该目录内 `kind === 'subtitle'` 的条数 */
  subtitleCount: number;
  /** 目录内存在与某视频同主干（或主干 + `.` 前缀）的字幕，口径同 HM-01 */
  hasSubtitle: boolean;
  /** 目录内任一**视频**被判为 `missing`（只由干净轮的收尾对账写入）；海报/nfo 缺失不算 */
  hasMissing: boolean;
  /** 目录内任一**视频**被判为 `permission_required` */
  hasPermissionIssue: boolean;
  /** 目录内可用性为 `available` 的**视频**条数（「仅看可用」筛选的依据） */
  availableCount: number;
  /** 该目录文件 `lastSeenAt` 的最大值，界面按它排「最近扫描」 */
  lastScannedAt: number;
  /**
   * SE-02 批次 B：该目录内**视频**字节数之和。任一行读不到体积（服务端没给 / stat 失败）
   * 整格就是 `null`（决策 U7①）——一个偏小的和会被当成「这部片就这么大」，比空着更难发现。
   * 缺格 = 投影还没按新口径重建过，与 `null` 在界面上同义（都念「大小未知」）。
   */
  totalSize?: number | null;
  /**
   * SE-02 批次 B：该目录内最早的 `LocalFileEntry.firstSeenAt`（决策 U8①）——
   * 与首页「最近入库」用的是同一个字段，两处不会给出矛盾的「哪部更新」。
   * 它是「本库第一次见到这个文件」，不是文件系统的创建时间，界面上叫「入库时间」。
   */
  addedAt?: number | null;
  /** 产出这一行的扫描轮次 */
  sourceRunId: string;
  /** 产出这一行时该根的扫描代次，写事务里与根记录比对 */
  scanGeneration: number;
  /** 投影构建时刻；重建按根整体替换，所以同根内此值一致 */
  builtAt: number;
  /* ---- MD-01 起的识别结果（可选，v11 存量行读出来就是「还没算过」） ---- */
  /** 目录内**一致**的年份证据；没有证据或互相矛盾时为 `null`，不回落 0 */
  year?: number | null;
  /** 类型：≥2 个不同集号或任一文件写了明确季集标记算剧集；单文件且它自己读得出片名/年份算电影；其余 `null`（不冒充 `'other'`） */
  mediaKind?: MediaType | null;
  /** 已识别集数：只在目录内**每个**视频都拿到集号时给数，否则 `null` */
  episodeCount?: number | null;
  /** PL-01：有 ≥2 个文件的集数；集号判不齐时为 `null`（不写 0） */
  multiVersionEpisodes?: number | null;
  /** PL-01：单集最多版本数；集号判不齐时为 `null` */
  maxVersionsPerEpisode?: number | null;
  /** PL-01：作品级版本数（单版本 = 1），供片库筛选；判不出为 `null` */
  versionCount?: number | null;
  /** 文件名里一致的那段片名（≥2 个文件同写法才成立）；`title` 仍是目录名，界面上谁用哪一格见 MD-01 批次 D */
  parsedTitle?: string | null;
  /** 上面几格合起来的把握度；`'user'` 留给用户确认覆盖（批次 C） */
  parseConfidence?: LocalParseConfidence | null;
  /** 该目录内需要用户过目的文件条数（把握度 low 的 + 年份矛盾里各执一词的 + 确认过但内容已换的），片库卡片念成「N 个待确认」 */
  needsReviewCount?: number;
  /**
   * MD-03 批次 A 起有封面就是「目录里那张图」，`null` / 缺格 = 这个目录没有可用图片。
   * 缺格与 `null` 在这里同义（v11/v12 存量行没这一格，重建即补），不另设「还没算过」态：
   * 投影整根本就来者不拒，界面上「没图」与「没算」都只能显示占位，分开说反而是假精确。
   */
  poster?: LocalPosterRef | null;
}

/** SE-01：倒排行的字段来源。权重只用于同一 token 多字段撞车时取最大，不参与界面展示 */
export type LocalSearchField = 'title' | 'parsedTitle' | 'dir' | 'fileName';

/**
 * SE-01：本地搜索索引的一行。主键 `[token, workId]`，所以一个作品的一个 token 只占一行，
 * 同一 token 出现在多个字段时由 tokenizer 取最高权重。`rootId` 只用于整根替换与移除根清账。
 */
export interface LocalSearchIndexRow {
  token: string;
  workId: string;
  rootId: string;
  field: LocalSearchField;
  weight: number;
}

/**
 * 用户对**一个视频文件**识别结果的确认（DB v12 / `localParseOverrides`，MD-01 决策 X4）。
 *
 * 三条口径决定了这张表长成什么样：
 *
 * 1. **主键是 `fileId` 不是 `workId`**。作品行是目录投影、随时整根重建，把确认绑在它上面，
 *    将来改「作品」的定义就等于凭空丢掉用户的确认（`LocalWorkRecord` 文件头那条纪律）。
 *    `fileId` 反过来不稳定——它由 `newId()` 随机生成，所以这张表**不进备份**：换机重扫必然
 *    换值，搬过去的确认指不到任何文件（本域不升 `BACKUP_SCHEMA_VERSION`）。
 * 2. **只存 `patch`，不存整份解析结果**。没写的格子由解析器说话——一次确认不必把六格全钉死，
 *    也让「改了集号」与「连片名一起改了」在数据上区别得开。
 * 3. **`revision` 是这条确认还成不成立的唯一依据**。改名 / 移动不换 `fileId`、也不加代次，
 *    确认照旧生效；同路径换内容会让 IM-03 把 `revision` +1，那条确认描述的就不是现在这个文件了，
 *    于是判过期、重新进待确认队列，但**行留着**——用户的话不该被一次内容变化悄悄抹掉。
 */
export interface LocalParseOverride {
  /** `LocalFileEntry.id`：一条确认钉在一个文件身份上，不钉在路径上 */
  fileId: string;
  rootId: string;
  /** 确认那一刻的相对路径，仅供面板念「你确认过的是这条」，不参与任何判定 */
  relativePath: string;
  /** 确认那一刻的文件名叶子，同上（改名后仍能看出改了什么） */
  name: string;
  /** 确认那一刻的 `LocalFileEntry.revision`（缺省按 1 读）；与当前不等即判过期 */
  revision: number;
  patch: LocalParseOverridePatch;
  confirmedAt: number;
}

/** 用户确认的字段子集：只覆盖写了的那几格 */
export interface LocalParseOverridePatch {
  title?: string | null;
  year?: number | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
}

/** 用户为某部作品指定的封面（DB v13 `localPosterOverrides`，MD-03 批次 C） */
export interface LocalPosterOverride {
  /**
   * 用户挑中的那张图的 `LocalFileEntry.id`。**主键是它，不是 `workId`**：
   * `localWorks` 是整根可删表重写的派生投影（决策 X4 的同一条理由），而「用这张图」这句话
   * 说的是一个真实文件，钉在文件身份上才不会随下一轮扫描蒸发。
   */
  fileId: string;
  rootId: string;
  /**
   * 认领那一刻的目录相对路径（`''` = 根目录下的散图）。
   *
   * 它只用来做两件事：面板念「你在哪个目录里挑的」，以及「换一张就把上一张的账撤掉」
   * （一个目录只留一条）。**不参与生效判定**——图被移走目录时，这条跟着文件走，
   * 老目录自动退回推断口径，比留一条指不到东西的挂账诚实。
   */
  dirPath: string;
  /** 那一刻的图片文件名，只给面板念 */
  name: string;
  /** 那一刻的 `revision`（缺省按 1 读）；只作线索，不做闸门——用户认的是「这张图」，内容换了还是这张图 */
  revision: number;
  pickedAt: number;
}

/** 本地作品投影在单根上的重建结果（服务层与界面之间的一句话契约） */
export type LocalWorkProjectionOutcome =
  | 'rebuilt'
  | 'skipped_dirty_run'
  | 'skipped_not_clean_terminal'
  | 'fenced'
  | 'failed';

export interface LocalWorkProjectionReport {
  rootId: string;
  outcome: LocalWorkProjectionOutcome;
  works: number;
  files: number;
  durationMs: number;
  /** `failed` 时的原文原因，只进日志与详情，不当用户文案 */
  reason: string | null;
}

/**
 * 一格里数据的出处（MD-02 / 决策 U4）。
 *
 * 沿用 `SkipBoundary` 那条纪律：机器读出来的与用户手填的永远不混成一类，消费方必须能
 * 看到「这一格是谁说的、什么时候说的」。本批只会写入 `'nfo'`；`'user'` 与 `'accepted'`
 * 是决策 U1 推迟到作品身份键稳定之后的档位——留联合位而不留实现，是为了让读侧的优先级
 * 今天就能按最终形状写，不必等覆盖机制上线时再重写一遍判定。
 */
export type MetadataFieldSource = 'user' | 'accepted' | 'nfo';

export interface MetadataFieldProvenance {
  source: MetadataFieldSource;
  /** 0~1。NFO 是文件的显式声明，本批恒为 1；不引入打分模型（打分属 MD-01 的文件名层） */
  confidence: number;
  /** 采集时刻（本服务写入的时间），不是 NFO 的 mtime——mtime 可被 touch 改，说不得「我们何时知道」 */
  updatedAt: number;
}

/** `LocalWorkMetadata` 里可被独立标注出处的字段（四维自 SE-02 批次 G 起） */
export type MetadataField =
  | 'year'
  | 'mediaKind'
  | 'episodeCount'
  | 'actors'
  | 'directors'
  | 'genres'
  | 'countries';

/**
 * 一条作品元数据（DB v12 / `workMetadata` store，MD-02）。
 *
 * 与 `localWorks` 分表放（决策 U4）的原因有两条，都是那两条纪律的延续：
 *
 * 1. `localWorkProjectionService` 的目录结算被定义为「全部是事实，不含推断」，且写入口只有
 *    「整根替换」。NFO 读出来的值是**外部声明**（可能写错、可能是分集级），混进投影行会
 *    让那句「只含事实」不再成立，还会让一次无关的投影重建顺手清掉元数据。
 * 2. 采集节奏不同：投影只在干净整轮后重建，元数据只在「NFO 内容变了」时重读。合成一张表
 *    就要在每轮重建里带上一次桥调用，而投影服务今天恰恰是靠「不碰桥」才敢整根重跑。
 *
 * **刻意没有 `title`**：NFO 的 `<title>` 与用户认得的那个目录名不是一回事，在覆盖编辑与
 * 「为什么这样显示」一起上线（决策 U1 推迟的批次）之前替换列表标题，只会让用户找不到
 * 自己那个目录，而且无从得知名字换了。年份/类型/集数没有这个问题——它们本来就没人知道。
 *
 * 不进备份：内容全部可由 `<root>/…/tvshow.nfo` 重算，搬过去只会搬出一份过期声明
 * （口径同 v9 `localRoots` / v10 `localFiles` / v11 `localWorks`，见 migrations 头）。
 *
 * 键的语义跟着 `workId` 走，因此**同样不许被用户数据引用**（见 `LocalWorkRecord` 的警告）：
 * 这张表是「采集结果」而不是「用户资产」，`workId` 换键的后果是重采一次，而不是丢东西。
 */
export interface LocalWorkMetadata {
  /** 与 `localWorks.workId` 同源（`localWorkIdOf(rootId, dirPath)`） */
  workId: string;
  rootId: string;
  /** 冗余存一份目录路径：`workId` 换语义时这是唯一能重绑定上的信息 */
  dirPath: string;
  /** 以下三格只在 NFO 真的声明了值时出现——缺格就是「没读到」，不是 0 也不是 'other' */
  year?: number;
  mediaKind?: MediaType;
  episodeCount?: number;
  /**
   * 四维（SE-02 批次 G）：同样是「NFO 真写了才有」——缺格 = 这份 nfo 没写 / 这个目录没采到，
   * 空数组不会出现（写的时候按长度 > 0 才落格，读侧因此不必区分「没写」与「写了个空列表」）。
   * 上限 `LOCAL_META_LIST_CAP` 截断后的演员表就是手里这一份，第 41 个筛不到，界面对应那句话。
   */
  actors?: string[];
  directors?: string[];
  genres?: string[];
  countries?: string[];
  /**
   * 写出这行时用的解析口径代次（`LOCAL_NFO_PARSE_VER`）。缺省按 0 读 = 批次 G 之前采的行。
   *
   * 它是幂等快路的第三个判据：只比对 `nfoFileId + nfoRevision` 的话，「文件没变」会永远等于
   * 「这行不用重采」，于是解析层新读的四维对存量库永远补不上——旧行会自己声称它是完整的。
   */
  parseVer?: number;
  /** 逐格出处；某格有值但这里没有对应项 = 老数据，界面按「来源未知」处理 */
  provenance: Partial<Record<MetadataField, MetadataFieldProvenance>>;
  /** 采自哪个文件的相对路径（同目录内按 `tvshow > movie > series` 择一） */
  nfoPath: string;
  /** 该 nfo 的 `localFiles.id`，桥读取与排错都靠它 */
  nfoFileId: string;
  /** 采集时该 nfo 行的内容代次（缺省按 1 读）——重采与幂等的唯一判据 */
  nfoRevision: number;
  builtAt: number;
  sourceRunId: string;
  /** 采集时所持的扫描代次，写事务里与根记录比对 */
  scanGeneration: number;
}

/** 单根一轮 NFO 采集的结果（服务层与界面/日志之间的一句话契约） */
export type LocalMetadataOutcome =
  | 'collected'
  | 'skipped_dirty_run'
  | 'skipped_not_clean_terminal'
  | 'fenced'
  | 'failed';

export interface LocalMetadataReport {
  rootId: string;
  outcome: LocalMetadataOutcome;
  /** 这一轮写入的元数据行数 */
  rows: number;
  /** 因预算没读的 nfo 数（不写任何行，下轮补） */
  skippedBudget: number;
  /** 读了但拿不准（截断 / 解码失败 / 桥报错）而保留旧行的 nfo 数 */
  unreadable: number;
  /** 成功读到但内容不含任何一格，据此删掉了旧行 */
  cleared: number;
  dirs: number;
  durationMs: number;
  reason: string | null;
}

export interface PlayerSettings {
  defaultRate: PlaybackRate;
  autoPlayNext: boolean;
  seekStepSec: number;
  longPressRate: number;
  subtitle: SubtitleSettings;
  /**
   * 记忆音量（P1-4）：仅退出播放页时写回，且只在退回「播放器倍率」的路径
   * （Web / 原生能力缺失）使用。原生下音量落在系统媒体音量档位上，系统自己就
   * 记住了，回填反而会覆盖用户在其它 App 或实体按键上的调整。
   *
   * 亮度不做记忆：每次进入播放页都以系统当前背光为起点。
   */
  lastVolume: number;
  /** 画面比例模式（P1 新增） */
  resizeMode: ResizeMode;
  /** 片头/片尾胶囊是否倒计时结束自动跳；关掉则只提示，点了才跳 */
  autoSkipIntro: boolean;
  /**
   * G-A03：进度条拖动磁吸强度 0~100（默认 60）。
   * 0 = 关闭：不画刻度、不吸附、无触觉，行为与该功能上线前一致。
   */
  seekDetent?: number;
  /**
   * G-A09：双指捏合切画幅开关（默认开）。
   * 关掉后播放画面上的第二指回到「什么都不做」——与功能上线前一致。
   */
  pinchResizeEnabled?: boolean;
  /**
   * C-09 画面氛围光开关（默认开）。
   * 原生 ExoPlayer 引擎拿不到画面像素时会被播放器自动关掉并写回，不是用户手动关的。
   */
  ambilight?: boolean;
  /** C-09 氛围光强度 0~100（默认 85）；只影响渐变峰值不透明度，不影响取样成本 */
  ambilightIntensity?: number;
  /**
   * B2：切后台继续播放（默认关，保持既有「切后台即暂停」行为）。
   * 仅原生引擎生效——WebView 的 video 在后台会被系统挂起，开了也播不动。
   */
  backgroundPlayback?: boolean;
  /**
   * X4 自定义快捷键：只存「与出厂值不同」的那几格，缺的格按 `DEFAULT_SHORTCUTS` 走。
   * 存稀疏副本而不是整表，是为了让出厂键位以后还能改——抄一份满表等于把出厂值冻在抄写那一刻。
   * 真值与清洗都在识别层（`sanitizeShortcuts`），界面上只有一处入口，且仅 Web/桌面渲染。
   */
  shortcuts?: Partial<ShortcutMap>;
}

export interface GestureSettings {
  sensitivity: Sensitivity;
  /** 水平满屏拖动映射的最长秒数 */
  seekMaxSec: number;
}

export type DownloadSpeedLimit = 'low' | 'medium' | 'high' | 'unlimited';

export interface DownloadSettings {
  concurrency: 1 | 2 | 3;
  wifiOnly: boolean;
  autoResume: boolean;
  /** 下载限速档位（low=512KB/s, medium=2MB/s, high=5MB/s, unlimited=不限速） */
  speedLimit: DownloadSpeedLimit;
  /** P0-6: HLS 分片并发下载数（3/6/8） */
  segmentConcurrency?: 3 | 6 | 8;
  /** EXT-04/FR-60：完成后是否转封装为 MP4（仅 Android 生效，默认开） */
  remuxToMp4?: boolean;
  /** EXT-04/FR-64：字幕随片下载策略（默认 preferred） */
  attachSubtitles?: DownloadSubtitlePolicy;
  /** EXT-04/FR-62：默认下载清晰度（默认 max；直链不受影响） */
  hlsQuality?: HlsQuality;
  /** EXT-04/FR-61：队列非终态任务上限（默认 200） */
  maxQueueTasks?: 50 | 100 | 200 | 500;
  /**
   * B6：看完 N 天后自动删除离线产物。`0`（默认）= 关闭。
   *
   * 只删产物与任务记录，不删观看进度；每次清理写一条可撤销记录（保留 7 天）。
   * 判定是逐集的，依据 `HistoryRecord.finishedEpisodes`，因此本版本之前看完结的集不会被回收。
   */
  autoCleanupAfterDays?: 0 | 3 | 7 | 30;
}

export interface AppSettings {
  schemaVersion: number;
  theme: ThemeMode;
  complianceVersion: number;
  complianceAcceptedAt: Timestamp | null;
  defaultSourceId: string | null;
  hideDemoContent: boolean;
  player: PlayerSettings;
  gesture: GestureSettings;
  download: DownloadSettings;
  searchHistory: string[];
  /** v1.7/CHG-24：内置推荐订阅清单可见性（默认开，见 settingsService 默认值） */
  showRecommendedSubscriptions?: boolean;
  /** v1.7/CHG-21 PoC：实验性原生播放引擎（ExoPlayer），默认关 */
  experimentalNativePlayer?: boolean;
  /** v1.7/CHG-22：弹幕设置（只读展示） */
  danmaku?: DanmakuSettings;
  /** v1.8/P4：网盘画质与线程配置 */
  netdisk?: NetdiskSettings;
  /** 功能扩展-4：WebDAV 云备份配置 */
  webdav?: WebDAVSettings;
  /** EXT-05 phase1：定时备份 / 版本保留 / 加密配置 */
  backup?: BackupSettings;
  /** 功能扩展-9：暂停历史记录（隐私开关，默认关） */
  pauseHistoryRecording?: boolean;
  /** OPT-03：触觉反馈开关（默认开） */
  hapticEnabled?: boolean;
  /** 彩蛋池：趣味彩蛋总开关（NG 场记板 / 爆米花桶里程碑，默认开） */
  easterEggsEnabled?: boolean;
  /**
   * X8：海报主色驱动**整站**强调色（默认关 = 出厂琥珀金，与开启前逐字节一致）。
   * 打开后详情页 / 播放页那套「只染页面子树」的品牌色会一并挂到 `<html>`，
   * 首页、底栏、设置页跟着走；判定与落点见 `@/composables/useGlobalAccent`。
   */
  accentFromPoster?: boolean;
  /** OPT-06：自动进入画中画（页面不可见且正在播放时，默认关） */
  pipAutoEnter?: boolean;
  /**
   * OPT-04：搜索超时预算档位（缩放单源超时；缺省 = 'standard'，即既有
   * 站点 8s / 爬虫 20s / 其它 5s 的行为不变）。文案与倍率见 `@/shared/searchBudget`。
   */
  searchBudget?: 'fast' | 'standard' | 'patient';
  /** OPT-15：智能预加载开关（WiFi 环境下提示预加载内容，默认关） */
  smartPreloadEnabled?: boolean;
  /** OPT-15：预加载存储上限（MB），0 表示无限制 */
  preloadStorageLimitMb?: number;
  /** 批次2-6：后台探测线路开关（默认开，关闭后只依赖播放反馈记忆） */
  backgroundLineProbeEnabled?: boolean;
  /** EXT-06/FR-66：EPG 源上限（缺省取 constants 默认值） */
  epg?: EpgSourceLimits;
  /**
   * HM-03 批次 3：媒体库会话缓存上限档位（缺省取 constants 默认值，即 Y1 确认的那组数）。
   * 三份缓存的账活在模块作用域，不落库也不进备份之外的地方——这只是 `AppSettings` 的一格。
   */
  sessionCacheCaps?: SessionCacheCaps;
  updatedAt: Timestamp;
}

/** 媒体库会话缓存的四条上限（口径见 `libraryService.sessionCacheStats()`） */
export interface SessionCacheCaps {
  /** 聚合分页保留的「源 | 分类 | 筛选」组合键数 */
  aggregateKeys: number;
  /** 聚合溢出缓冲的合计字节估值上限 */
  aggregateBytes: number;
  /** 换源候选缓存的键数 */
  candidateEntries: number;
  /** 播放地址缓存的条数 */
  resolvedPlayEntries: number;
}

/** P4: 网盘画质与线程配置 */
export interface NetdiskSettings {
  /** 画质：auto/4K/1080P/720P/480P */
  quality: 'auto' | '4K' | '1080P' | '720P' | '480P';
  /** 下载线程数：1-8 */
  threadCount: number;
}

/** 功能扩展-4: WebDAV 云备份配置 */
export interface WebDAVSettings {
  /** WebDAV 服务器地址 */
  serverUrl: string;
  /** 用户名 */
  username: string;
  /** 密码/应用密钥 */
  password: string;
  /** 远程备份目录路径 */
  backupPath: string;
}

/* ---------- EXT-05 phase1：定时备份 / 版本保留 / 加密 ---------- */

/** 定时模式：关闭 / 每天 / 每周 */
export type BackupScheduleMode = 'off' | 'daily' | 'weekly';

/** 备份来源：手动 / 定时 */
export type BackupSource = 'manual' | 'scheduled';

/** 备份存放位置：本机 / WebDAV */
export type BackupLocation = 'local' | 'webdav';

/**
 * 备份增强设置（落在 `AppSettings.backup`）。
 *
 * 安全约束：**不存密码明文**。只落 PBKDF2 的 salt 与"校验块"（verifier），
 * 派生密钥单独缓存在 kv（见 kv 键 `backup-encryption-key`（`src/db/kvKeys.ts`））。
 */
export interface BackupSettings {
  /** 定时模式 */
  scheduleMode: BackupScheduleMode;
  /** 触发小时（0-23，本地时区） */
  scheduleHour: number;
  /** 触发星期（1=周一 … 7=周日，仅 weekly 生效） */
  scheduleWeekday: number;
  /** 版本保留数量（1-20） */
  retentionCount: number;
  /** 是否加密备份 */
  encryptionEnabled: boolean;
  /** PBKDF2 salt（base64），未加密时为 null */
  encryptionSalt: string | null;
  /** 密码校验块（base64，固定明文 "peanutmov-backup-key-check" 的 AES-GCM 密文），用于校验用户输入 */
  encryptionVerifier: string | null;
  /** 上次定时备份成功时间（用于「补执行」判定与 UI 展示） */
  lastScheduledAt: Timestamp | null;
  /** 上次任意备份成功时间 */
  lastBackupAt: Timestamp | null;
  /** 最近一次定时备份失败原因（成功即清空） */
  lastError: string | null;
  /**
   * BK-02 决策 U2：备份是否带**全量**本地文件索引。
   *
   * 关掉（默认）时只带「被用户数据引用到的文件」+ 根清单——`localFiles` 可达 20 万条，
   * 而备份是一次性 `JSON.stringify`，全量默认开就是把内存事故设成出厂值。
   * 开启后受 `BACKUP_LOCAL_INDEX_MAX_FILES` 截断，截断会如实写进文档的 `truncated`。
   */
  localFullIndexEnabled: boolean;
  /**
   * BK-03 批次 B（决策 D3）：导出时整根排除的本地目录，口径「先只做整根」。
   *
   * 这是**本机偏好，不随备份走**：格子里装的是 `localRootIdOf(uri)`——根 uri 的哈希，
   * 正是 BK-02 决策 U1 定死「一律不出门」的本机身份那一类。所以导出侧把它清成空数组、
   * 导入侧连键一起跳过（`redactSettings` / `BACKUP_DEVICE_LOCAL_KEYS`），换机后重新勾选。
   * 备份文件里的留痕用 `localLibrary.excludedRoots` 的名称 + 条数，不带 id。
   */
  excludedRootIds: string[];
}

/**
 * 备份索引条目（kv `backup-index`）。
 *
 * 只存元数据，正文在原生文件系统（`backups/`）或 kv（Web 无文件系统时）。
 */
export interface BackupRecord {
  /** 稳定 id（`{timestamp}-{source}` 派生，便于同日多次区分） */
  id: string;
  /** 备份生成时间 */
  timestamp: Timestamp;
  /** 字节数 */
  size: number;
  /** 手动 / 定时 */
  source: BackupSource;
  /** 是否加密（.enc） */
  encrypted: boolean;
  /** 本机相对路径或 WebDAV 远程路径 */
  path: string;
  /** 存放位置 */
  location: BackupLocation;
  /** 文件名（列表展示用） */
  fileName: string;
}

/* ---------- v1.7 增量（CHG-19 / CHG-22） ---------- */

/**
 * 订阅实体（P1-2 / D10、D22）。
 *
 * 一份「导入的订阅」本身：过去它只以 `Source.subscriptionId`（URL 原文或文件名）的形式散落在每个源上，
 * 于是订阅既没有名称存放处（解析器其实给了 `preview.name`，只能丢弃并用 `subscriptionLabel()` 抠主机名顶上），
 * 也没有一个地方能整体地看/删/改名。
 *
 * `id` 由 `key` 派生（`stableId('sub', key)`，见 subscriptionRepo），所以重复导入同一地址落在同一条上。
 * `key` 与 `Source.subscriptionId` 同值（URL 或文件名）；非 URL 形态时 `url` 为 null。
 */
export interface Subscription {
  id: string;
  /** 订阅来源标识 = `Source.subscriptionId` 口径（URL 或文件名） */
  key: string;
  /** 拉取地址；文件导入的订阅没有地址，为 null */
  url: string | null;
  /** 导入时用的文件名（URL 形态下为 null） */
  fileName: string | null;
  /** 订阅自带名称（解析器给出）；null = 该订阅没有名称，界面回退 `subscriptionLabel` */
  name: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** 订阅健康摘要（CHG-19，按 subscriptionId 聚合） */
export interface SubscriptionSummary {
  subscriptionId: string;
  /** 订阅实体给的名称；null = 无名称（界面用主机名兜底） */
  name: string | null;
  sourceCount: number;
  alive: number;
  dead: number;
  jarDead: number;
  lastRefreshAt: number | null;
}

/* ---------- 弹幕（CHG-22，只读不发） ---------- */

/** 网络源按「版权覆盖 + 接口稳定性」排序：B 站/腾讯之后是芒果、爱奇艺、优酷、咪咕、搜狐、乐视，再走两个需配置的聚合源 */
export type DanmakuProviderId =
  | 'bilibili'
  | 'tencent'
  | 'mgtv'
  | 'iqiyi'
  | 'youku'
  | 'migu'
  | 'sohu'
  | 'leshi'
  | 'danmu-api'
  | 'dandanplay'
  | 'local-xml';

export interface DanmakuComment {
  /** 相对视频起点的秒数 */
  time: number;
  mode: 'scroll' | 'top' | 'bottom';
  /** RGB 整数值（B 站 xml 惯例） */
  color: number;
  text: string;
}

export interface DanmakuMatch {
  provider: DanmakuProviderId;
  matchedTitle: string | null;
  /** 时间轴偏移（秒），播放时加到弹幕 time 上 */
  offsetSec: number;
  comments: DanmakuComment[];
}

/**
 * 弹幕屏蔽词条目（X1/X2 同一张表）：exact = 整条相同才拦（点按「屏蔽」写入完整原文），
 * contains = 子串包含即拦（关键词表）。
 */
export interface DanmakuBlockRule {
  text: string;
  mode: 'exact' | 'contains';
}

export interface DanmakuSettings {
  enabled: boolean;
  fontSize: number;
  /** 0.1 ~ 1 */
  opacity: number;
  /** 滚动时长倍率：越大越慢，1 为基准 */
  speed: number;
  /** 弹幕占屏幕高度百分比（10~100） */
  areaPercent: number;
  merge: boolean;
  /** 底部安全区百分比（默认 15，字幕区禁显） */
  safeBottomPercent: number;
  /** 弹幕加粗 */
  bold: boolean;
  /** 描边风格：none=无 / shadow=阴影 / outline=描边 */
  strokeStyle: 'none' | 'shadow' | 'outline';
  /** 密度：sparse/normal/dense，影响同屏上限系数 */
  density: 'sparse' | 'normal' | 'dense';
  /** 过滤顶部固定弹幕 */
  filterTop: boolean;
  /** 过滤底部固定弹幕 */
  filterBottom: boolean;
  /** 单击可命中弹幕（停住该条并出点赞/定位/复制），关闭时点击行为与现状一致 */
  interactive: boolean;
  /**
   * 智能配色（11-17，默认开）：按弹幕身后的画面亮度改颜色，只在原色看不清时接管。
   * 取不到帧（源站未开放跨域 / 老安装包原生无取样）时逐条退回原色 + 深色描边。
   */
  autoContrast?: boolean;
  /**
   * 进度条「镜头节奏」带（G-C05，默认开）：把取样到的相邻帧差铺成 60 格换镜密度，
   * 换镜点可当作跳转落点。它没有第二条取样路——关掉智能配色就没有数据，带子跟着空。
   */
  rhythmBand?: boolean;
  /** 屏蔽词表（X1/X2）：命中即不上屏；缺省/空表 = 不拦，与旧行为逐条一致 */
  blocklist?: DanmakuBlockRule[];
}

/**
 * 逐层可选的补丁形状。
 *
 * `NonNullable` 不能省：可选属性在 TS 里是 `T | undefined`，
 * `DanmakuSettings | undefined extends object` 判定为 false，
 * 于是 `danmaku` / `netdisk` / `webdav` / `backup` 这些可选嵌套对象
 * 会被当成整体类型，调用方只能先读全量再整对象写回 —— 既啰嗦又是
 * 并发覆盖的源头（见 settingsService 的写队列）。
 */
export type DeepPartial<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends object ? DeepPartial<NonNullable<T[K]>> : T[K];
};

/* ---------- 订阅导入 ---------- */
export type ImportOrigin = 'url' | 'file';

export interface ImportIssue {
  level: 'error' | 'warning' | 'info';
  code: string;
  field: string | null;
  message: string;
}

export interface ImportPreviewEntry {
  key: string;
  name: string;
  type: SourceType | 'unknown';
  baseUrl: string;
  enabled: boolean;
  selected: boolean;
  valid: boolean;
  duplicateOf: string | null;
  warning: string | null;
  issues: ImportIssue[];
  normalized: SourceInput | null;
}

export interface ImportPreview {
  origin: ImportOrigin;
  sourceUrl: string | null;
  fileName: string | null;
  fetchedAt: Timestamp;
  name: string | null;
  total: number;
  entries: ImportPreviewEntry[];
  globalIssues: ImportIssue[];
  /** 多仓索引（顶层 `urls[]` 或逐行 URL 文本）：待用户选择后展开，非空时 `entries` 为空 */
  repos: string[];
  /** TVBox `lives[]` 直播源（CHG-13）：导入成功后由 UI 征询/自动添加到直播页 */
  lives: Array<{ name: string; url: string }>;
  /** v1.7/CHG-18：内容不是普通订阅时的可操作建议（加入直播源 / 自定义频道 / 采集源） */
  suggestions?: ImportSuggestion[];
}

/** v1.7/CHG-18：非订阅内容的引导动作 */
export type ImportSuggestion =
  | { kind: 'live-list'; action: 'add-live'; payload: string; channelCount: number }
  | { kind: 'single-stream'; action: 'add-channel'; payload: string }
  | { kind: 'cms-api'; action: 'add-site'; payload: string };

export interface ImportCommitOptions {
  selectedKeys: string[];
  onDuplicate: 'skip' | 'overwrite' | 'keep-both';
  /**
   * P1-3：「覆盖」时是否清空该源已缓存的 media/lines/episodes/categories（FR-04 既有行为）。
   *
   * 缺省 `true` = 现行为，旧调用方零改动。设为 `false` 时覆盖只更新源配置：
   * 首页「最近添加」不缩水、详情打开不重新回源，代价是新条目要等下次浏览/搜索才入库。
   * 只对 `onDuplicate: 'overwrite'` 有意义；无论取值如何，清理范围都严格限于被覆盖的那个源。
   */
  clearCache?: boolean;
}

export interface ImportResult {
  success: number;
  skipped: number;
  failed: number;
  sourceIds: string[];
  issues: ImportIssue[];
}

/* ---------- 直播（CHG-13） ---------- */
export type LiveListFormat = 'm3u' | 'txt' | 'auto';

/** 直播播放列表记录（频道本身不落库：直播源更新频繁，按需拉取解析） */
export interface LiveRecord {
  id: string;
  name: string;
  /** 播放列表地址（m3u / txt / 单频道 m3u8） */
  url: string;
  format: LiveListFormat;
  /** 最近一次成功拉取的频道数；从未成功为 null */
  channelCount: number | null;
  subscriptionId: string | null;
  /** EXT-06/FR-68：回看配置（纯可选，老记录缺省视为不支持回看） */
  catchup?: LiveCatchupSettings;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** 频道分组（解析层聚合结果，不落库） */
export interface LiveGroup {
  name: string;
  channels: Array<{ name: string; url: string; logo: string | null }>;
}


/* ---------- 本地片库的可移植快照与重关联（BK-02） ---------- */

/**
 * 备份文档里的一个目录根。
 *
 * **不带 `uri` / `documentId` / `handle` / 本机 `rootId`**（决策 U1）：Web 端重挑同一个目录
 * 会生成新的 nonce（`local-fs:<名>#<随机串>`），根 id 跟着变；Android 的 tree uri 换机后
 * 也指不到同一个卷。所以根在文档里只靠**序号** `rootIndex` 被引用，恢复时由用户显式选目录，
 * 再看文件重合度判断「这真是那个根吗」。
 */
export interface BackupLocalRootNode {
  /** 文档内唯一的便携序号，用户数据行靠它关联到根；不是本机 `LocalRootRecord.id` */
  rootIndex: number;
  displayName: string;
  platform: LocalRootPlatform;
  /**
   * 原 uri 的单向摘要（`djb2`），只给界面念「这台机器上它曾经在这儿」的线索。
   * 不参与匹配判定——摘要不可逆，两端算法/nonce 一有差别就对不上，拿它当依据等于猜。
   */
  pathDigest: string | null;
  /** 该根在导出时的条目数，用于「重合度明显不对」的合理性提示 */
  fileCount: number;
  state: LocalRootState;
}

/**
 * 备份里的一条本地文件索引。
 *
 * 便携身份是 `fileKey = stableId('bk-file', rootIndex, relativePath)`（决策 U2 的可重算键）：
 * 同一份文档、同一个根序号、同一条相对路径，在任何设备上都算得出同一个值。用户数据
 * （确认 / 封面 / 进度 / kv）在文档里一律指向 `fileKey`，不指向本机随机 `fileId`。
 */
export interface BackupLocalFileNode {
  fileKey: string;
  rootIndex: number;
  relativePath: string;
  name: string;
  kind: LocalEntryKind;
  size: number | null;
  mtimeMs: number | null;
  /** 导出时若有可信采样指纹就带上（IM-03 的 `contentHash`），没有则 null —— 不为此预哈希 */
  contentHash: string | null;
  hashTier: LocalFileHashTier;
  availability: LocalFileAvailability;
}

/** 备份里的一个作品目录（只有折叠需要的路径与名字，投影本身不在目标机重建） */
export interface BackupLocalWorkNode {
  /** `stableId('bk-work', rootIndex, dirPath)` */
  workKey: string;
  rootIndex: number;
  dirPath: string;
  title: string;
}

/** 备份里的一条用户识别确认（键从 `fileId` 换成 `fileKey`，其余同 `LocalParseOverride`） */
export interface BackupLocalParseOverrideNode {
  fileKey: string;
  rootIndex: number;
  relativePath: string;
  name: string;
  revision: number;
  patch: LocalParseOverridePatch;
  confirmedAt: number;
}

/** 备份里的一条人工封面指定（同样按 `fileKey` 钉） */
export interface BackupLocalPosterOverrideNode {
  fileKey: string;
  rootIndex: number;
  dirPath: string;
  name: string;
  revision: number;
  pickedAt: number;
}

/** 备份里的一条 NFO 元数据（按 `workKey` 关联，`nfoFileId` 换成 `fileKey`） */
export interface BackupLocalWorkMetadataNode {
  workKey: string;
  rootIndex: number;
  dirPath: string;
  year?: number;
  mediaKind?: MediaType;
  episodeCount?: number;
  provenance: Partial<Record<MetadataField, MetadataFieldProvenance>>;
  nfoPath: string;
  nfoFileKey: string | null;
  nfoRevision: number;
  builtAt: number;
}

/**
 * 备份里的一行本地链路播放进度。
 *
 * 与 `BackupFile.playbackProgress` 的分工：那张表在 v6 起就只带 `origin === 'web'` 的行
 * （PL-02 决策 V4——本地/下载的版本键是本机随机 id）。本节点专门带 `origin === 'local'`
 * 那些行，并把 `fileId` 换成便携 `fileKey`：恢复时先匹配文件，匹配上了才落成正式进度行，
 * 匹配不上就留在暂存表里等重关联——绝不让一批指不到文件的行直接进 `playbackProgress`。
 */
export interface BackupLocalProgressNode {
  fileKey: string | null;
  rootIndex: number;
  showKey: string;
  season: number | null;
  episodeNumber: number;
  episodeId: string | null;
  positionSec: number;
  durationSec: number;
  finished: boolean;
  availability: PlaybackProgressAvailability;
  title: string | null;
  rev: number;
  updatedAt: number;
}

/** 备份里一条本地域 kv 用户数据的族名（键位见 `kvKeys.ts`，值原样存取） */
export type BackupLocalKvFamily =
  | 'local-progress'
  | 'local-version-pref'
  | 'subtitle-charset'
  | 'subtitle-offset';

/**
 * 备份里的一条本地域 kv 用户数据（决策 U5）。
 *
 * 这四族原本都被「fileId 跨机不稳定」这条理由挡在备份之外。BK-02 给它们一条通路：
 * 键里的 `workId` / `fileId` 换成便携 `workKey` / `fileKey`，恢复匹配成功后按目标机的
 * 真实 id 重新拼键写入，因此**不进 kv 备份白名单**（白名单那套是按 key 字面原样搬的，
 * 搬不动需要换键的数据）。
 */
export interface BackupLocalKvNode {
  family: BackupLocalKvFamily;
  /** 便携作品键：`local-progress` / `local-version-pref` 有值，其余 null */
  workKey: string | null;
  /** 集号键：同上 */
  episodeKey: string | null;
  /** 便携文件键：字幕两族的侧车 `bindingKey` 指向它；`local-version-pref` 时它装的是「首选版本」那个文件 */
  fileKey: string | null;
  /** 归属根序号，匹配与清理都按根收口 */
  rootIndex: number;
  value: unknown;
}

/**
 * 备份带出来的本地片库快照（`BackupFile.localLibrary`，BK-02 决策 U2）。
 *
 * 默认只带「被用户数据引用到的文件」+ 根清单——十万条全量索引进 JSON 会把导出变成
 * 内存事故。全量索引在显式开关后才带，且受 `BACKUP_LOCAL_INDEX_MAX_FILES` 截断，
 * 截断必须写在文档里（`truncated`），否则恢复端会把「没导全」报成「文件都丢了」。
 */
export interface BackupLocalLibrary {
  scope: 'referenced' | 'full';
  truncated: boolean;
  exportedAt: number;
  roots: BackupLocalRootNode[];
  files: BackupLocalFileNode[];
  works: BackupLocalWorkNode[];
  parseOverrides: BackupLocalParseOverrideNode[];
  posterOverrides: BackupLocalPosterOverrideNode[];
  workMetadata: BackupLocalWorkMetadataNode[];
  progress: BackupLocalProgressNode[];
  kv: BackupLocalKvNode[];
  /** BK-03 批次 B（决策 D5）：被整根排除的目录留痕，只有名称与条数，不带任何本机身份 */
  excludedRoots: BackupLocalExcludedRoot[];
}

/**
 * 排除留痕（BK-03 批次 B，决策 D5）。
 *
 * 备份里没有这个根的数据，用户必须能分清「我主动排的」和「导出漏了」——只有后者才是缺陷。
 * 刻意不含 `rootId`：那是 uri 的哈希，属于 BK-02 决策 U1 禁止出门的本机身份面。
 */
export interface BackupLocalExcludedRoot {
  displayName: string;
  fileCount: number;
}

/** 暂存行的种类：一行 = 一个待重关联的对象（`relinkItems` store，DB v17） */
export type RelinkKind =
  | 'root'
  | 'file'
  | 'work'
  | 'parseOverride'
  | 'posterOverride'
  | 'workMetadata'
  | 'progress'
  | 'localProgress'
  | 'versionPref'
  | 'subtitleBinding'
  /**
   * HI-02 批次 C：片单条目在本机还没接上起播线索。
   *
   * 片单条目绑的是作品根标题，跨机天然成立；会失效的只有 `nav` 里那格本机身份
   * （本地族的 `workId` / `fileId`）。所以这一类暂存行**不是**「条目没恢复」，
   * 是「条目在、线索对不上，等目录授权后把线索拼回来」。载荷带 `fileKey`，
   * 于是匹配结论由文件行镜像过来（`propagateDependents`），不另立一套判定。
   */
  | 'collectionItem';

/**
 * 一行的匹配结论（BK-02 验收清单里的五类 + 两档补充）。
 *
 * `pending` 是「还没跑匹配」而不是「匹配失败」：导入只写暂存，真做匹配在用户授权目录并
 * 扫完之后。把两者混成一档，报告就答不出「为什么现在还是零个命中」。
 */
export type RelinkMatch =
  | 'pending'
  | 'matched'
  | 'relocated'
  | 'changed'
  | 'missing'
  | 'conflict'
  | 'manual';

/** 命中是靠哪一级判出来的（四级匹配的可追溯性，验收要求「错配需用户确认」靠它举证） */
export type RelinkMatchLevel = 'path' | 'fingerprint' | 'stat' | 'manual';

/**
 * 一条重关联暂存行（DB v17 / `relinkItems` store，BK-02）。
 *
 * 为什么另立一张表而不是直接把备份行插进 `localFiles` / `playbackProgress`：那些表的
 * 主键与索引全是**本机身份**（rootId / fileId / workId），恢复当场这些身份还不存在
 * （用户没授权目录，也没扫过）。插进去就是一批永远 join 不上的死行，还会污染投影、
 * 备份统计和「仅看可用」筛选。暂存表存便携键，匹配成功后才落成正式行——写正式表那一刻
 * 手里的 id 一定是目标机真实存在的。
 */
export interface RelinkItem {
  /** `stableId('ri', sessionId, kind, portableKey)` */
  id: string;
  /** 一次导入 = 一个会话；重关联报告按会话聚合，旧会话的行在下一次导入时清掉 */
  sessionId: string;
  kind: RelinkKind;
  /** 备份文档里的便携根序号（不是本机 rootId） */
  rootIndex: number;
  /** 便携键（`fileKey` / `workKey` / kv 定位串），文档内唯一 */
  portableKey: string;
  /** 归属根的可读名，只给报告念 */
  rootName: string;
  /**
   * 匹配到的本机根（未匹配为 `''`）。
   *
   * 单列出来建 `by-root` 索引：`purgeRoot` 要按本机根清掉属于它的暂存行，
   * 漏删等于留下「根都没了还在等重关联」的死行。
   */
  rootId: string;
  /** 匹配到的本机 fileId（`kind` 是文件类的才有） */
  fileId: string | null;
  /** 匹配到的本机 workId */
  workId: string | null;
  match: RelinkMatch;
  matchLevel: RelinkMatchLevel | null;
  /** 便携载荷（对应上面各 `Backup*Node` 的形态，不含任何本机身份与绝对路径） */
  payload: unknown;
  /** 匹配过程中的可读佐证，如「同路径但大小变了」「两条同尺寸候选」；只进报告 */
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 重关联报告：五类计数 + 未核算，口径与扫描台账的「未核算 vs 0」（IM-03 决策 W8）一致 */
export interface RelinkReport {
  sessionId: string;
  /** 参与匹配的暂存行总数 */
  total: number;
  matched: number;
  relocated: number;
  changed: number;
  missing: number;
  conflict: number;
  /** 用户手工指认上的行数（`match: 'manual'`）——算「配上了」但必须单列，它不是自动匹配的成果 */
  manual: number;
  pending: number;
  /** 该算指纹却没算成的行数（预算触顶 / 读不到 / 没有 Web Crypto），界面念「未核算」不念 0 */
  unhashed: number;
  /** 本次匹配用到的采样次数（对齐 `LOCAL_SCAN_HASH_BUDGET_PER_RUN` 的账） */
  hashUsed: number;
  /** 因配对工作量触顶而没处理的候选对数（对齐 `LOCAL_SCAN_REMATCH_LIMIT`） */
  unmatched: number;
  /** 逐类明细（给报告页展开），按 kind 分组 */
  byKind: Array<{ kind: RelinkKind; matched: number; missing: number; conflict: number; pending: number }>;
}

/**
 * 应用重关联计划的落盘留痕（决策 U8：一次 apply 必须可撤销，光靠导入前快照退不掉本地域写入）
 *
 * 每面存的都是 **apply 之前本机那一份**，不是「本次写了哪些主键」。区别在覆盖那支：
 * 本机已经看过这一集时，apply 是把旧行换掉而不是新增，撤销若按主键删就等于把用户自己的
 * 进度一起删了（12-10 模拟器实测踩过：进度行从 86 变 85，本机那条没了）。`prev === null`
 * 才代表这批真的新建，撤销才允许删。
 */
export interface RelinkApplyJournal {
  sessionId: string;
  appliedAt: number;
  /** 逐版本进度：`prev` 是 apply 前本机那一行，没有则 null */
  progress: Array<{ id: string; prev: PlaybackProgressRecord | null }>;
  /** 识别确认：按 fileId 留 apply 前那一行 */
  parseOverrides: Array<{ fileId: string; prev: LocalParseOverride | null }>;
  /**
   * 人工封面按**目录**留整份 before-image，而不是逐条留 fileId。
   * 同目录两条指定连着写回时，逐条撤销会把「上一张」和「这一张」都恢复回去，
   * 破坏「一个目录只留一条」的不变量（MD-03 口径）；整目录恢复则永远是 apply 前那个状态。
   */
  posterDirs: Array<{ rootId: string; dirPath: string; before: LocalPosterOverride[] }>;
  /** NFO 元数据：按 workId 留 apply 前那一行（撤销走整根替换，所以带上 rootId） */
  workMetadata: Array<{ rootId: string; workId: string; prev: LocalWorkMetadata | null }>;
  /**
   * 片单条目（HI-02 批次 C）：按条目主键留 apply 前那一行。
   *
   * 写回只改 `nav` 与 `pendingRelink` 两格，但留整行而不是留那两格：撤销那一刻
   * 用户可能已经改过备注或顺序，整行放回才是「apply 之前的样子」的原口径。
   */
  collectionItems: Array<{ itemId: string; prev: CollectionItemRecord | null }>;
  /** kv 三族：按本机键留整行（含 `updatedAt`，恢复后与 apply 前逐字节一致） */
  kv: Array<{ key: string; prev: { key: string; value: unknown; updatedAt: number } | null }>;
  /**
   * apply 消费掉的暂存行原样留着：撤销要能把它们放回去，否则这批在报告页凭空消失，
   * 用户既看不到「还没写回的数据」，也无法重新匹配再写。
   */
  staged: RelinkItem[];
  /** 各界面的「会撤掉 N 条」计数（撤销范围 = 本会话累计写回的每一个根） */
  counts: {
    progress: number;
    parseOverride: number;
    posterOverride: number;
    workMetadata: number;
    kv: number;
    collectionItem: number;
  };
}

/** 用户手工指认的一条绑定（决策 V3：只允许在 `missing` / `conflict` 上做，且要二次确认） */
export interface RelinkManualAssignment {
  portableKey: string;
  kind: RelinkKind;
  fileId: string;
}

/** 重关联计划：匹配算完、应用之前的可审阅形态 */
export interface RelinkPlan {
  sessionId: string;
  report: RelinkReport;
  /** 逐条落库动作的便携快照，apply 只做重放（决策 V2：匹配与写库分离，审阅的数即写入的数） */
  items: Array<{
    portableKey: string;
    kind: RelinkKind;
    match: RelinkMatch;
    matchLevel: RelinkMatchLevel | null;
    rootId: string;
    fileId: string | null;
    workId: string | null;
  }>;
}

/* ---------- 备份 ---------- */
export type BackupMode = 'merge' | 'overwrite';

export interface BackupFile {
  schemaVersion: number;
  appVersion: string;
  exportedAt: Timestamp;
  sources: Source[];
  favorites: FavoriteRecord[];
  history: HistoryRecord[];
  settings: AppSettings | null;
  downloads: Array<Omit<DownloadTask, 'sink' | 'filePath' | 'blobKey'>>;
  /** v2：直播域四表。schemaVersion 1 的备份不含这些字段，归一化后为空数组 */
  lives: LiveRecord[];
  epgSources: EpgSource[];
  channelPrefs: ChannelPrefs[];
  reminders: Reminder[];
  /**
   * v3：设置之外的散装用户数据 kv 条目（订阅导入记录、弹幕点赞分桶）。
   * 只收白名单键，见 `backupService` 的 `BACKUP_KV_ALLOWLIST`；v2 及更早的备份缺省为空数组。
   */
  kvEntries: KvBackupEntry[];
  /**
   * v4：片头/片尾标记（`skipMarks` store）。v3 及更早的备份没有这个字段，归一化后为空数组。
   * 旧设备的 `skipmark:*` kv 行同样随白名单走，两份都带是为了降级/换到未升 v8 的设备仍可用。
   */
  skipMarks: SkipMarkRecord[];
  /**
   * v5：订阅实体（`subscriptions` store）。此前只搬源，`Source.subscriptionId` 有了但订阅名
   * 与拉取地址没了——恢复后订阅页整片变「未命名」，CHG-19 存的名称白丢。v4 及更早缺省为空数组。
   */
  subscriptions: Subscription[];
  /**
   * v6：逐集逐文件版本的播放进度（`playbackProgress` store，PL-02 决策 V4）。
   * **只带 `origin === 'web'` 的行**：本地与下载那两族的版本键是本机随机 id（fileId / taskId），
   * 搬到另一台设备指不到任何文件，带过去只会让别的机器把陌生位置续到陌生片子上。
   * v5 及更早的备份没有这个字段，归一化后为空数组。
   */
  playbackProgress: PlaybackProgressRecord[];
  /**
   * v7：本地片库的可移植快照（BK-02）。**可选**——v6 及更早的备份没有这一节，读出 null 即
   * 「这份备份没带本地数据」，走老链路，不当错误。
   *
   * 里面只有便携键（根序号 / `fileKey` / `workKey`）与相对路径，没有任何本机 id、绝对 uri、
   * SAF documentId 或目录句柄：那些东西换机后必然失效，带过去只会造成假命中（决策 U1）。
   */
  localLibrary?: BackupLocalLibrary | null;
  /**
   * v5：正文内容摘要（SHA-256，算在剔除本字段后的规范化 JSON 上）。
   * 导入时不符即拒绝——截断/手改/传输损坏在落库前就被挡下。缺字段（旧备份或摘要生成时
   * Web Crypto 不可用）只告警不拒。
   */
  /**
   * v8：片单域（HI-02 批次 C）。**可选**——v7 及更早的备份没有这一节，读出 `undefined`
   * 即「这份备份没带片单」，走老链路，不当错误，也不清空本机片单。
   */
  collections?: BackupCollections | null;
  digest?: string;
}

/**
 * 备份里的片单域（HI-02 批次 C，备份 v8）。
 *
 * 与片库快照同一套纪律：文档里不许出现任何本机身份。片单本体与条目的**作品键**（根标题）
 * 本来就跨机成立，唯一会失效的是条目 `nav` 里指向本机文件/下载任务那几格。
 */
export interface BackupCollections {
  exportedAt: number;
  collections: BackupCollectionNode[];
  items: BackupCollectionItemNode[];
}

/** 片单本体一行（`collections` store） */
export interface BackupCollectionNode {
  /** `stableId('col', 片单名, 建立时刻)`：用户数据主键，只被同文档的条目引用，不是本机身份 */
  id: string;
  name: string;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * 片单条目一行（`collectionItems` store）。
 *
 * 与库内记录的差集只有一格：`nav` 里**只保留在线族**的线索。本地族那几格是
 * `localWorks.workId` / `localFiles.id`，下载族那格是 `taskId`，三者都由本机生成，
 * 搬到另一台设备必然指到别的内容上——宁可剥掉，等重关联再拼回来。
 */
export interface BackupCollectionItemNode {
  /** 归属片单（对应 `BackupCollectionNode.id`） */
  collectionId: string;
  /** 未折叠的作品根标题；洗不出根时为 `~...` 孤儿键 */
  root: string;
  fallbackKey: string | null;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  note: string | null;
  sourceIds: string[];
  sortOrder: number;
  addedAt: number;
  updatedAt: number;
  /** 剥掉本机身份之后的起播线索：在线族原样，本地/下载族为 null */
  nav: WorkHistoryNav | null;
  /** 本地族线索的便携形态；没有本地线索时为 null */
  localRef: BackupCollectionLocalRef | null;
}

/**
 * 本地线索的便携形态（决策 U1 同一把键）：备份根序号 + 条目相对路径。
 *
 * `fileKey` 是 `backupFileKeyOf(rootIndex, relativePath)` 的重算值——暂存行靠它镜像文件行的
 * 匹配结论（`propagateDependents` 认的就是 `fileKey` 这一格），于是四级匹配不必重写一遍。
 */
export interface BackupCollectionLocalRef {
  rootIndex: number;
  fileKey: string;
  relativePath: string;
}

/** 备份里的一条 kv 用户数据（值原样存取，由归属模块自己解释） */
export interface KvBackupEntry {
  key: string;
  value: unknown;
}

/**
 * 恢复报告的一步（BK-03 批次 C，需求 ③）。
 *
 * 导入不只是一句「已导入 源12/收藏30」：设置回落、快照、投影重建、旧格式标记搬表、提醒排期、
 * 重关联暂存这六件都在导入之后发生，而且**失败是静默的**（今天全走 `.catch(logger.warn)`），
 * 用户看到「恢复成功」时可能设置压根没回来。这一格把每步的结果如实念出来。
 *
 * `detail` 只在有话说时非空：不说「全部成功」这种无法验证的话，也不编造条数。
 */
export interface BackupReportStep {
  key: 'snapshot' | 'settings' | 'workHistory' | 'skipMarks' | 'reminders' | 'relink';
  label: string;
  /** 本段落到本机的条数；快照与设置这两段没有「条」可数（1=做了 / 0=没做），无数可说时为 null */
  count: number | null;
  ok: boolean;
  detail: string | null;
}

export interface BackupImportReport {
  sources: number;
  favorites: number;
  history: number;
  downloads: number;
  lives: number;
  epgSources: number;
  channelPrefs: number;
  reminders: number;
  /** v3：随备份恢复的散装用户数据 kv 条数（订阅导入记录、弹幕点赞分桶） */
  kvEntries: number;
  /** v4：随备份恢复的片头/片尾标记条数 */
  skipMarks: number;
  /** v5：随备份恢复的订阅实体条数 */
  subscriptions: number;
  /** v6：随备份恢复的逐版本播放进度条数（只含在线那族，PL-02 决策 V4） */
  playbackProgress: number;
  /**
   * v7：本次导入写进重关联暂存表的条数（BK-02 决策 U6）。
   *
   * 它**不是**「恢复了多少条本地进度」——那些行还在暂存表里等用户授权目录并重关联。
   * 界面必须这么念，否则用户以为本地续播已经好了，实际一条都没生效。
   */
  relinkItems: number;
  /** v8：随备份恢复的片单张数（HI-02 批次 C） */
  collections: number;
  /** v8：随备份恢复的片单条目行数 */
  collectionItems: number;
  /**
   * v8：本次导入挂着「待重关联」的条目行数——条目的起播线索指向导出那台机器的本地文件，
   * 本机还没接上。它们同时进了重关联暂存表，接上之前**卡片照旧在片单里**，只是标「未关联」。
   */
  collectionItemsPendingRelink: number;
  /**
   * 合并模式里「本机比备份新，因而没被覆盖」的进度行数（HI-03 批次 B，决策 V2）。
   *
   * 合计观看历史与逐版本续播两张表；覆盖模式恒 0——那条链路的语义就是「备份即事实」，
   * 不做新旧判定。界面上必须显示它，否则「合并导入只写进来 3 条」与「本机 200 条进度被盖掉」
   * 看起来一模一样。
   */
  keptNewerRows: number;
  /**
   * v5：本次导入前是否已自动留快照（`backup-pre-import` kv）。
   * 快照不含明文凭据，只是"误覆盖能回退到导入前的数据"，不是完整备份。
   */
  snapshotTaken: boolean;
  settingsRestored: boolean;
  /**
   * BK-03 批次 C（需求 ③）：归一化时被丢弃的行数——结构不合校验、kv 键不在白名单、
   * 本地片库节点缺便携键都算。此前这些行**静默消失**，「已导入」与实际写进去的条数对不上。
   */
  droppedRows: number;
  /** 导入之后的六步结果（快照 / 设置 / 观看历史与进度 / 标记 / 提醒排期 / 重关联暂存） */
  steps: BackupReportStep[];
  /**
   * 本机专属引用未随备份恢复的条数（BK-03 需求 ③）：下载记录、待重关联的本地进度、
   * 提醒的原生排期、本地片库的文件与作品行。它和上面四格是同一份文档的两种问法——
   * 「恢复了什么」与「恢复了但在这台机器上还不生效」。
   */
  signpost: BackupSignpost;
}

/** 「量级 + 一句话说明」的最小格：备份报告里不便拆成多格的读数用这个形态 */
export interface BackupSignpost {
  count: number;
  detail: string | null;
}

/** 导入差异预览的单行（A6③：按集合给「新增 / 覆盖 / 删除」，删除仅在覆盖模式下有值） */
export interface BackupDiffRow {
  /** 集合中文名（源 / 收藏 / 历史 / 订阅 …） */
  label: string;
  added: number;
  overwritten: number;
  removed: number;
  /**
   * 仅合并模式的进度两族有值（HI-03 批次 B，决策 V2）：备份里的行比本机更旧，
   * 因而**不会**被写进来——这些行从 `overwritten` 里挪到这里，预览才不会虚报「会覆盖」。
   */
  kept?: number;
}

/**
 * 本地片库快照的计数概况（BK-02）。
 *
 * 备份摘要与导入预览都用它：界面要念的是「带了 2 个目录、1.2 万条索引、300 条待重关联」，
 * 拆成八个平铺数字混在源/收藏里，谁都看不出那是本地域的事。只有计数，不含任何本机身份与路径。
 */
export interface BackupLocalLibrarySummary {
  roots: number;
  files: number;
  works: number;
  parseOverrides: number;
  posterOverrides: number;
  workMetadata: number;
  progress: number;
  kv: number;
  scope: 'referenced' | 'full';
  truncated: boolean;
  /** BK-03 批次 B（决策 D5）：这份备份主动排掉了几个目录（0 = 没排过，不是「没带」） */
  excluded: number;
}

/** 导入差异预览结果 */
export interface BackupDiff {
  rows: BackupDiffRow[];
  added: number;
  overwritten: number;
  removed: number;
  /** 备份里有没有可对比的数据（全空的备份要说明"不会写入任何内容"） */
  empty: boolean;
  /**
   * BK-02：这份备份带的本地片库概况（没带 = `null`）。
   *
   * 单独一格而不是并入 `added`：这些条数**不是**写进正式表的行数，而是进暂存表的重关联行。
   * 混在一起会让用户以为「导入完本地片库就恢复了」，而真相是要再授权目录并扫一次。
   */
  localLibrary: BackupLocalLibrarySummary | null;
  /**
   * BK-03 需求 ③：这份文档里「导入了也不在这台机器上生效」的量级。
   *
   * 放在预览而不是只放在报告里：用户是在确认导入**之前**才有机会改主意的。
   */
  signpost: BackupSignpost;
}

/** 导入前自动快照的元信息（正文存在同一条 kv 里） */
export interface BackupSnapshotInfo {
  /** BK-03 批次 D（决策 D7）：双槽滚动的下标，0 = 最新一份；回退时按这个号选 */
  slot: number;
  createdAt: Timestamp;
  /** 正文字节数（加密那一份念的是密文容量） */
  size: number;
  /** 来源：手动导入 / 恢复某条备份 */
  reason: string;
  /** 正文是否随备份加密开关一起加密过 */
  encrypted: boolean;
}

/* ---------- 界面状态 ---------- */
export type LoadState =
  | 'idle'
  | 'loading'
  | 'refreshing'
  | 'success'
  | 'empty'
  | 'error'
  | 'offline';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  id: string;
  type: 'info' | 'success' | 'error';
  text: string;
  durationMs: number;
  action?: ToastAction;
}

export interface ConfirmState {
  title: string;
  message: string;
  confirmText: string;
  cancelText: string;
  danger: boolean;
}

/* ---------- 适配器 ---------- */
export interface SourceAdapter {
  readonly type: SourceType;
  /** 单源搜索超时（CHG-15）。缺省 5s；需预热或链路更长的源（jar/drpy）应更长 */
  readonly searchTimeoutMs?: number;
  /**
   * F10：该源此刻是否仍在「加载阶段」（jar/规则句柄尚未就绪）。
   *
   * 只有存在加载阶段的适配器需要实现；调用方据此给冷源追加一段加载预算，
   * 并把超时文案区分成「源加载超时」与「搜索超时」。未实现视为不冷（行为与既有一致）。
   */
  isSourceCold?(source: Source): boolean;
  /**
   * P1-3：该源此刻的真实"忙度"，用于把重试预算对准在飞时长而不是写死秒数。
   *
   * `inFlightMs` = 已投进原生、尚未落定的调用还剩多久（含冷却窗口剩余）；
   * `queueDepth` = JS 侧对该源已发出的在飞调用数。原生线程池的队列长度在 JS 侧不可观测，
   * 所以这里给的是"能实测的那一半"，命名上刻意不叫 poolQueue。未实现按 0 处理。
   *
   * OPT-26（P0-③-2）新增两档：`kind` 说清占用是哪一种成因（排队等得到 / 僵尸等不到 /
   * 探测被打断 / 没有占用），`retryAfterMs` 是界面上倒计时的唯一来源——
   * 「该源正忙」不能是一句没有出口的话。
   */
  busyStateOf?(sourceId: string): SourceBusyState;
  /**
   * D2：取该源的受保护静态资源（海报 / 缩略图）需要附带的请求头。
   *
   * `<img src>` 没有注头通道，WebDAV 的 Basic 与 AList 的 token 都进不去 ⇒ 封面恒 401。
   * 只有「图片也要鉴权」的源需要实现；未实现或返回空对象 = 该源封面可直连，调用方不动原地址。
   * 异步是因为 AList 的 token 要先换（WebDAV 侧是静态凭据，同步就能拼出来）。
   */
  resourceHeaders?(source: Source, signal?: AbortSignal): Promise<Record<string, string>>;
  testConnection(source: Source, signal?: AbortSignal): Promise<ConnectionResult>;
  /** CHG-15：后台预热（加载 jar/规则拿句柄），实现方自行吞错、失败静默 */
  warmup?(source: Source): Promise<void>;
  listCategories(source: Source, signal?: AbortSignal): Promise<Category[]>;
  browse(params: BrowseParams): Promise<PageResult<MediaItem>>;
  search(params: SearchParams): Promise<MediaItem[]>;
  getDetail(params: GetDetailParams): Promise<MediaDetail>;
  resolvePlayUrl(params: ResolvePlayParams): Promise<PlaybackSource>;
}

/* =========================================================
 * EXT-06（2026-11-06）：IPTV/EPG 增强（FR-66 ~ FR-71）
 * 全部为追加类型，既有数据类型不改字段语义。
 * =======================================================*/

/* ---------- FR-66/FR-67：EPG 多源 ---------- */
export type EpgProtocol = 'auto' | 'diyp' | 'xmltv';

/**
 * 匹配模式：`auto` = L1(tvg-id) → L2(tvg-name) → L3(归一化名称) 依次尝试；
 * 其余取值只跑指定级别（四级确定性匹配，不做模糊匹配，见 Q-16）。
 */
export type EpgMatchMode = 'auto' | 'channel-name' | 'xmltv-id';

export interface EpgSource {
  id: string;
  name: string;
  endpoint: string;
  protocol: EpgProtocol;
  matchMode: EpgMatchMode;
  /** 合并优先级：1..N 唯一，数值小者优先 */
  priority: number;
  enabled: boolean;
  /** 内置默认源不可删除（EPG_DEFAULT_ENDPOINT） */
  builtin: boolean;
  lastProbeAt: Timestamp | null;
  lastError: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface EpgSourceInput {
  name: string;
  endpoint: string;
  protocol?: EpgProtocol;
  matchMode?: EpgMatchMode;
  sampleChannel?: { name: string; tvgId?: string | null };
}

/** 频道侧引用（由 LiveChannel + liveExtras 合成，不落库） */
export interface EpgChannelRef {
  name: string;
  tvgId: string | null;
  tvgName: string | null;
  url?: string;
}

/** 命中级别：1 = tvg-id，2 = tvg-name，3 = 归一化名称 */
export type EpgMatchLevel = 1 | 2 | 3;

export interface ChannelEpgResult {
  channel: { name: string; tvgId: string | null; tvgName: string | null };
  channelKey: string;
  /** yyyy-MM-dd（设备本地时区） */
  date: string;
  programmes: EpgProgramme[];
  matchedSource: { id: string; name: string; matchLevel: EpgMatchLevel } | null;
  /** 源不可达时返回过期缓存 */
  stale: boolean;
  errors: Array<{ sourceId: string; code: ErrorCode; message: string }>;
}

/** AppSettings.epg：EPG 源上限（缺省取 constants 的 EPG_SOURCE_MAX / EPG_SOURCE_ENABLED_MAX） */
export interface EpgSourceLimits {
  maxSources: number;
  maxEnabled: number;
}

/* ---------- FR-69/FR-70：频道分组与排序 ---------- */
export interface ChannelGroupDef {
  id: string;
  name: string;
  order: number;
  createdAt: Timestamp;
}

export interface ChannelPrefs {
  /** keyPath = 直播源 id（作用域隔离：不同直播源的分组互不影响） */
  liveSourceId: string;
  groups: ChannelGroupDef[];
  /** channelKey → groupId（一频道最多一组） */
  assignments: Record<string, string>;
  /** scopeKey('all' | 'g:<id>' | 's:<源分组名>') → channelKey[] */
  orders: Record<string, string[]>;
  updatedAt: Timestamp;
}

/* ---------- FR-68：回看 ---------- */
export interface LiveCatchupSettings {
  enabled: boolean;
  /** 模板，占位符白名单见 shared/catchupTemplate.ts */
  template: string;
  /** 回看天数 1..CATCHUP_MAX_DAYS */
  days: number;
}

export type CatchupProbeState = 'unknown' | 'available' | 'auth_required' | 'not_found' | 'unreachable';

export interface CatchupCapability {
  key: string;
  state: CatchupProbeState;
  checkedAt: Timestamp | null;
  days: number;
  status: number | null;
  reason: string | null;
}

/** m3u 旁路属性（不写入 LiveChannel，避免破坏既有解析契约） */
export interface LiveChannelExtras {
  tvgId: string | null;
  tvgName: string | null;
  /** m3u `catchup-source` */
  catchupTemplate: string | null;
  /** m3u `catchup-days` */
  catchupDays: number | null;
  /** m3u `catchup-correction` */
  catchupCorrectionSec: number | null;
}

export type LiveChannelExtrasMap = Record<string /* channel url */, LiveChannelExtras>;

/* ---------- FR-71：节目提醒 ---------- */
export type ReminderState = 'scheduled' | 'firing' | 'fired' | 'missed' | 'cancelled';

/**
 * 提醒投递档位（P2-2 / AC-169）：排期时按当时的系统状态判定并随记录持久化。
 *
 * - `exact`：系统通知会按时弹出；
 * - `delayed`：通知能出但可能被 Doze / 省电策略推迟，或渠道已被降级（不再横幅）；
 * - `in-app`：只剩 App 内页内提示（通知权限被拒、渠道不可用、Web 环境）。
 */
export type ReminderDeliveryTier = 'exact' | 'delayed' | 'in-app';

/** 提醒提前量（分钟）；0 = 节目开播时刻提醒（REV-20） */
export type ReminderLead = 0 | 5 | 10 | 15 | 30;

export interface Reminder {
  id: string;
  liveSourceId: string;
  epgSourceId: string | null;
  channelKey: string;
  channelName: string;
  programmeKey: string;
  programmeTitle: string;
  startAt: Timestamp;
  endAt: Timestamp;
  leadMinutes: 0 | 5 | 10 | 15 | 30;
  notifyAt: Timestamp;
  state: ReminderState;
  /** 原生通知 id（32 位正整数，稳定哈希） */
  nativeId: number;
  lastError: string | null;
  /**
   * P2-2：排期当时的投递档位（`exact` / `delayed` / `in-app`）。
   * 可选——本字段上线前的历史记录没有它，界面显示「投递状态未记录」，不猜成能准时。
   */
  delivery?: ReminderDeliveryTier;
  /** 档位对应的一句话原因（为什么可能延迟 / 为什么只剩 App 内），随档位一起持久化 */
  deliveryNote?: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
