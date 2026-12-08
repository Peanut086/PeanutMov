/**
 * 统一播放定位（PL-01 / 方案 §5.5）。
 *
 * 一条纪律：**版本选择是播放前的业务决策**，不进播放器、不进下载服务。
 * 本服务把「作品 + 集号」解析成一个具体文件，再降维成现有 `PlaybackSource` 交给引擎；
 * 因此下载任务与在线源两条既有链路过服务后行为不变，侧车字幕也在这里一并返回。
 *
 * 默认版本规则（决策 D1–D6 已确认）：用户指定 > 画质标记 > 最近可用 > 文件最完整。
 * 画质只认文件名里明写的标记，读不到就按「未知」参与排序，不拿体积猜分辨率。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { localProgressKeyOf, localVersionPreferenceKeyOf } from '@/db/kvKeys';
import { getLocalFsProvider } from '@/native/localFs';
import { downloadService } from '@/services/downloadService';
import { availabilityOf } from '@/services/localFingerprint';
import { listSidecarsForVideo } from '@/services/localSubtitleService';
import { mediaFormatOfName, mimeOfName } from '@/shared/mediaMime';
import { dirOfPath, nameOfPath, stemOfPath, subtitleStemMatchesVideo } from '@/shared/localPaths';
import { AppError } from '@/shared/errors';
import { parseLocalFileName, readReleaseMarks } from '@/sources/mapping/localFileNameParser';
import type {
  LocalFileEntry,
  LocalParseOverride,
  LocalPlayableUri,
  PlaybackSource,
} from '@/types';
import type {
  LocatorTarget,
  PlaybackLocator,
  PlaybackVersion,
  ResolvedPlayback,
  WorkEpisodeVersions,
  LocalProgressRecord,
} from '@/types/playbackLocator';

function asserted(patch: LocalParseOverride['patch'] | undefined, key: keyof LocalParseOverride['patch']): boolean {
  return patch !== undefined && Object.prototype.hasOwnProperty.call(patch, key);
}

function episodeInfoOf(entry: LocalFileEntry, override: LocalParseOverride | null): {
  episodeKey: string;
  episodeNumber: number | null;
} {
  const parsed = parseLocalFileName({
    fileName: nameOfPath(entry.relativePath),
    dirPath: dirOfPath(entry.relativePath),
  });
  const patch = override?.patch;
  const episode = patch && asserted(patch, 'episode')
    ? (patch.episode ?? null)
    : parsed.episode;
  const season = patch && asserted(patch, 'season')
    ? (patch.season ?? null)
    : parsed.season;
  // 没有集号的文件全部并到 `movie`：目录级作品本来就是一部片，逐个列出来让用户认
  return {
    episodeKey: episode === null ? 'movie' : `${season ?? '-'}|${episode}`,
    episodeNumber: episode,
  };
}

const RESOLUTION_RANK: Record<string, number> = { '4K': 4, '2160P': 4, '1080P': 3, '720P': 2, '480P': 1 };

/** 默认版本：用户指定 > 文件名画质 > 最近可用 > 文件最完整 */
export function pickDefaultVersion(versions: readonly PlaybackVersion[], preferredId: string | null): PlaybackVersion | null {
  const pool = versions.filter((v) => v.availability === 'available');
  const candidates = pool.length > 0 ? pool : versions;
  if (preferredId) {
    const picked = candidates.find((v) => v.versionId === preferredId);
    if (picked) return picked;
  }
  return [...candidates].sort((a, b) => {
    const byResolution = (RESOLUTION_RANK[b.resolution ?? ''] ?? 0) - (RESOLUTION_RANK[a.resolution ?? ''] ?? 0);
    if (byResolution !== 0) return byResolution;
    const byTime = (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0);
    if (byTime !== 0) return byTime;
    const bySize = (b.size ?? 0) - (a.size ?? 0);
    if (bySize !== 0) return bySize;
    return a.label.localeCompare(b.label);
  })[0] ?? null;
}

function availabilityOfEntry(entry: LocalFileEntry): PlaybackVersion['availability'] {
  const state = availabilityOf(entry);
  return state === 'available' ? 'available' : state === 'missing' ? 'missing' : 'permission_required';
}

function toVersion(
  entry: LocalFileEntry,
  subtitleStems: readonly string[],
  preferredId: string | null,
): PlaybackVersion {
  const marks = readReleaseMarks(entry.name);
  return {
    versionId: entry.id,
    fileId: entry.id,
    label: entry.name,
    size: entry.size ?? null,
    mtimeMs: entry.mtimeMs ?? null,
    resolution: marks.resolution,
    codec: marks.codec,
    availability: availabilityOfEntry(entry),
    hasSidecar: subtitleStems.some((stem) => subtitleStemMatchesVideo(stem, stemOfPath(entry.relativePath))),
    preferred: entry.id === preferredId,
  };
}

interface WorkGroups {
  work: NonNullable<Awaited<ReturnType<typeof localWorksRepo.get>>>;
  root: NonNullable<Awaited<ReturnType<typeof localRootRepo.get>>>;
  groups: Map<string, LocalFileEntry[]>;
  overrides: Map<string, LocalParseOverride>;
  subtitleStems: string[];
}

async function loadWorkGroups(workId: string): Promise<WorkGroups> {
  const work = await localWorksRepo.get(workId);
  if (!work) throw new AppError('E_LOCAL_CORRUPT', '这个本地作品已经不在索引里，请重新扫描目录');
  const root = await localRootRepo.get(work.rootId);
  if (!root) throw new AppError('E_ROOT_UNAVAILABLE', '本地目录已经移除，请重新授权');

  const [{ entries }, overrides] = await Promise.all([
    localFileRepo.listDirEntries(work.rootId, work.dirPath),
    localParseOverrideRepo.mapByRoot(work.rootId),
  ]);
  const subtitleStems = entries
    .filter((entry) => entry.kind === 'subtitle')
    .map((entry) => stemOfPath(entry.relativePath));
  const groups = new Map<string, LocalFileEntry[]>();
  for (const entry of entries.filter((row) => row.kind === 'video')) {
    const key = episodeInfoOf(entry, overrides.get(entry.id) ?? null).episodeKey;
    const bucket = groups.get(key);
    if (bucket) bucket.push(entry);
    else groups.set(key, [entry]);
  }
  return { work, root, groups, overrides, subtitleStems };
}

async function resolveLocalWork(
  workId: string,
  episodeKey: string,
  preferredVersionId?: string | null,
): Promise<ResolvedPlayback> {
  const { work, root, groups, overrides, subtitleStems } = await loadWorkGroups(workId);
  const group = groups.get(episodeKey);
  if (!group || group.length === 0) {
    throw new AppError('E_LOCAL_CORRUPT', '这一集的文件已经不在索引里，请重新扫描目录');
  }

  const preferred = preferredVersionId ?? await kvRepo.get<string>(
    localVersionPreferenceKeyOf(workId, episodeKey),
  );
  const versions = group.map((entry) => toVersion(entry, subtitleStems, preferred));
  const explicit = preferredVersionId
    ? versions.find((version) => version.versionId === preferredVersionId)
    : undefined;
  if (explicit && explicit.availability !== 'available') {
    throw new AppError(
      explicit.availability === 'permission_required' ? 'E_PERMISSION_REQUIRED' : 'E_LOCAL_CORRUPT',
      explicit.availability === 'permission_required'
        ? '这个文件的目录授权已失效，请重新授权后再播'
        : '你选的这个文件已不可用，请换一个版本',
    );
  }
  const selectedVersion = pickDefaultVersion(versions, preferred);
  if (!selectedVersion) throw new AppError('E_LOCAL_CORRUPT', '这一集没有可播的文件');
  if (selectedVersion.availability !== 'available') {
    throw new AppError(
      selectedVersion.availability === 'permission_required' ? 'E_PERMISSION_REQUIRED' : 'E_LOCAL_CORRUPT',
      selectedVersion.availability === 'permission_required'
        ? '这个文件的目录授权已失效，请到设置页重新授权'
        : '这个文件已不可用，请在版本列表里换一个',
    );
  }
  const selected = group.find((entry) => entry.id === selectedVersion.fileId)!;
  const episodeNumber = episodeInfoOf(selected, overrides.get(selected.id) ?? null).episodeNumber;

  const playable: LocalPlayableUri = await getLocalFsProvider().then((provider) =>
    provider.resolvePlayableUri(
      { uri: root.uri, handle: root.handle ?? null },
      { documentId: selected.documentId, relativePath: selected.relativePath, size: selected.size },
    ),
  );
  const mimeType = playable.mimeType ?? mimeOfName(selected.name);
  const locator: PlaybackLocator = playable.scheme === 'blob'
    ? {
        kind: 'web_handle',
        rootId: root.id,
        relativePath: selected.relativePath,
        displayName: selected.name,
        mimeType,
        uri: playable.uri,
        revoke: playable.revoke,
      }
    : playable.scheme === 'file'
      ? { kind: 'app_file', relativePath: playable.uri, displayName: selected.name, mimeType }
      : {
          kind: 'android_saf',
          uri: playable.uri,
          documentId: selected.documentId,
          displayName: selected.name,
          mimeType,
        };

  const episodes = [...groups.keys()]
    .filter((key) => key !== 'movie')
    .map((key) => {
      const number = Number.parseInt(key.split('|')[1] ?? '', 10);
      return {
        episodeId: key,
        number: Number.isFinite(number) ? number : 0,
        title: `第 ${Number.isFinite(number) ? number : '?'} 集`,
      };
    })
    .sort((a, b) => a.number - b.number);

  return {
    locator,
    playback: await toPlaybackSource(locator, { mimeType }),
    versions,
    sidecars: await listSidecarsForVideo(root.id, selected.id),
    workId,
    episodeKey,
    fileId: selected.id,
    title: work.title,
    // LocalWorkRecord.poster 是身份不是地址；播放页的封面由渲染侧按 ref 取字节
    posterUrl: null,
    episodeNumber,
    episodes,
  };
}

/** Locator → 现有播放源。纯降维，不碰播放器状态机 */
export async function toPlaybackSource(
  locator: PlaybackLocator,
  meta: { mimeType?: string | null; startPositionMs?: number } = {},
): Promise<PlaybackSource> {
  if (locator.kind === 'download_task') {
    // 下载任务的播放源必须由 resolve() 用完整 task 产出；这里只有 id，拼不出可播地址
    throw new AppError('E_INVALID_INPUT', '下载任务请通过 resolve() 取播放源');
  }
  if (locator.kind === 'http') {
    return {
      url: locator.url,
      format: mediaFormatOfName(locator.url),
      headers: locator.headers ?? {},
      subtitles: [],
      lineId: 'local',
      quality: null,
      expiresAt: null,
      isLocal: false,
      ...(meta.startPositionMs !== undefined ? { startPositionMs: meta.startPositionMs } : {}),
    };
  }
  const name = locator.displayName;
  const scheme = locator.kind === 'android_saf' ? 'content' : locator.kind === 'web_handle' ? 'blob' : 'file';
  return {
    url: locator.kind === 'android_saf' ? locator.uri : locator.kind === 'web_handle' ? locator.uri : locator.relativePath,
    format: mediaFormatOfName(name),
    headers: {},
    subtitles: [],
    lineId: 'local',
    quality: meta.mimeType ?? null,
    expiresAt: null,
    isLocal: true,
    localScheme: scheme,
    ...(meta.startPositionMs !== undefined ? { startPositionMs: meta.startPositionMs } : {}),
  };
}

export const playbackLocatorService = {
  /** 版本面板的取数面：按集号分组，每集列出全部文件版本（含不可用项） */
  async listWorkVersions(workId: string): Promise<WorkEpisodeVersions[]> {
    const { work, groups, overrides, subtitleStems } = await loadWorkGroups(workId);
    const rows: WorkEpisodeVersions[] = [];
    for (const [episodeKey, entries] of groups) {
      const preferred = await kvRepo.get<string>(localVersionPreferenceKeyOf(workId, episodeKey));
      const number = episodeInfoOf(entries[0]!, overrides.get(entries[0]!.id) ?? null).episodeNumber;
      rows.push({
        episodeKey,
        label: episodeKey === 'movie' ? (work.title || '正片') : `第 ${number ?? '?'} 集`,
        versions: entries
          .map((entry) => toVersion(entry, subtitleStems, preferred))
          .sort((a, b) => Number(b.preferred) - Number(a.preferred)
            || (RESOLUTION_RANK[b.resolution ?? ''] ?? 0) - (RESOLUTION_RANK[a.resolution ?? ''] ?? 0)
            || a.label.localeCompare(b.label)),
      });
    }
    return rows.sort((a, b) => {
      if (a.episodeKey === 'movie') return 1;
      if (b.episodeKey === 'movie') return -1;
      return a.label.localeCompare(b.label, undefined, { numeric: true });
    });
  },

  /**
   * 解析目标。下载任务与在线源两条既有入口也走这里，保证新旧链路共用同一条降维路径。
   */
  async resolve(target: LocatorTarget, options: { preferredVersionId?: string | null } = {}): Promise<ResolvedPlayback> {
    if (target.kind === 'local_work') {
      return resolveLocalWork(target.workId, target.episodeKey, options.preferredVersionId);
    }
    if (target.kind === 'download_task') {
      return {
        locator: { kind: 'download_task', taskId: target.task.id },
        playback: await downloadService.taskToPlayback(target.task),
        versions: [],
        sidecars: [],
        workId: target.task.mediaId,
        episodeKey: target.task.episodeId,
        fileId: null,
        title: target.task.title,
        posterUrl: target.task.posterUrl,
        episodeNumber: target.task.episodeNumber,
        episodes: [],
      };
    }
    return {
      locator: { kind: 'http', url: target.playback.url, headers: target.playback.headers },
      playback: target.playback,
      versions: [],
      sidecars: [],
      workId: target.playback.lineId,
      episodeKey: '',
      fileId: null,
      title: '',
      posterUrl: null,
      episodeNumber: null,
      episodes: [],
    };
  },

  /** 记住用户对这个文件版本的选择（绑 fileId，换机不重放） */
  async rememberVersion(workId: string, episodeKey: string, fileId: string): Promise<void> {
    await kvRepo.set(localVersionPreferenceKeyOf(workId, episodeKey), fileId);
  },

  /** 本地作品轻量续播：只写 kv，不进 history、不进备份（决策 D4） */
  async readProgress(workId: string, episodeKey: string): Promise<LocalProgressRecord | null> {
    return kvRepo.get<LocalProgressRecord>(localProgressKeyOf(workId, episodeKey));
  },

  async saveProgress(workId: string, episodeKey: string, fileId: string, positionSec: number, durationSec: number): Promise<void> {
    await kvRepo.set(localProgressKeyOf(workId, episodeKey), {
      positionSec,
      durationSec,
      fileId,
      updatedAt: Date.now(),
    } satisfies LocalProgressRecord);
  },
};
