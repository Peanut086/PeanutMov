import type { Timestamp } from './primitives';
import type { ErrorCode } from './error';
import type { MediaFormat } from './media';
import type { DanmakuProviderId } from './danmaku';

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
