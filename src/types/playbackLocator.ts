/**
 * 统一播放定位（PL-01，方案 §3.3）。
 *
 * 播放器契约保持 `PlayerLoadOptions.playback: PlaybackSource` 不变：Locator 是**播放前的业务决策**，
 * 由 `playbackLocatorService` 降维成 PlaybackSource 后交给现有引擎。这样下载任务与在线源两条
 * 既有链路不必改写控制器，也不影响字幕/进度/回退链。
 */
import type { LocalSubtitleCandidate } from '@/services/localSubtitleService';
import type { EpisodeRef } from '@/player/types';
import type { DownloadTask, PlaybackCapabilityAssessment, PlaybackSource } from '@/types';

export type PlaybackLocator =
  | { kind: 'android_saf'; uri: string; documentId: string | null; displayName: string; mimeType: string | null }
  | { kind: 'web_handle'; rootId: string; relativePath: string; displayName: string; mimeType: string | null; uri: string; revoke?: () => void }
  | { kind: 'app_file'; relativePath: string; displayName: string; mimeType: string | null }
  | { kind: 'http'; url: string; headers?: Record<string, string> }
  | { kind: 'download_task'; taskId: string };

/** 一份可选版本：拿不到的信息一律 null，不拿「未知」冒充「没有」 */
export interface PlaybackVersion {
  /** = `fileId`，同一集多文件时唯一稳定 */
  versionId: string;
  fileId: string;
  label: string;
  size: number | null;
  mtimeMs: number | null;
  resolution: string | null;
  codec: string | null;
  availability: 'available' | 'missing' | 'permission_required';
  hasSidecar: boolean;
  preferred: boolean;
  /**
   * PL-03 决策 V1：版本行的「本机播不了」角标依据（读了头部字节才有值）。
   *
   * `undefined` / `null` 都表示**未判定**——界面必须按「没有角标」渲染，不许把它画成不可用：
   * 嗅探是有预算的 IO，落在预算外的文件和「这个文件真播不了」在数据上必须是两回事。
   */
  capability?: PlaybackCapabilityAssessment | null;
  /**
   * BK-02 批次 E：「进度还在、文件不在」的那半句事实（HI-03 批次 C 的 `availability` 消费口）。
   *
   * 只在版本不可用（缺失 / 需授权）且版本表里确实留着续播位置时才有值。缺省不等于「没看过」——
   * 整根移除只标 `missing` 不删进度行（HI-03 决策 U4），位置一直留着，重挂目录就接得回去；
   * 界面没有这一格就会让用户以为删文件等于丢进度，从而不敢重扫。
   */
  progressKept?: { positionSec: number } | null;
}

export type LocatorTarget =
  | { kind: 'local_work'; workId: string; episodeKey: string }
  | { kind: 'download_task'; task: DownloadTask }
  | { kind: 'http'; playback: PlaybackSource };

/** 一个作品里某一集的可选版本（版本面板的一行） */
export interface WorkEpisodeVersions {
  episodeKey: string;
  label: string;
  versions: PlaybackVersion[];
}

/** 本地作品的轻量续播（PL-01 决策 D4）：只写 kv，不进 history、不进备份 */
export interface LocalProgressRecord {
  positionSec: number;
  durationSec: number;
  fileId: string;
  updatedAt: number;
}

export interface ResolvedPlayback {
  locator: PlaybackLocator;
  playback: PlaybackSource;
  versions: PlaybackVersion[];
  sidecars: LocalSubtitleCandidate[];
  workId: string;
  episodeKey: string;
  fileId: string | null;
  title: string;
  posterUrl: string | null;
  episodeNumber: number | null;
  episodes: EpisodeRef[];
  /**
   * HI-01 决策 W3：本地文件所属的扫描根（非本地分支为空串）。
   *
   * 版本进度行要带它，`purgeRoot` 才知道哪些行随这个根一起消失。只有解析侧同时知道根与文件，
   * 所以随解析结果一起交出去，而不是让 View 再查一次。
   */
  rootId: string;
  /** 本地文件的内容代次（`localFingerprint.revisionOf`）；非本地分支为 null */
  fileRevision: number | null;
}
