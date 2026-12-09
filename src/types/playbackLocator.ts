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
}
