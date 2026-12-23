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
import { getLocalFsProvider, type LocalFsProvider, type LocalRootTarget } from '@/native/localFs';
import { downloadService } from '@/services/downloadService';
import { localEpisodeInfoOf } from '@/services/localEpisodeKey';
import { availabilityOf, revisionOf } from '@/services/localFingerprint';
import { listSidecarsForVideo } from '@/services/localSubtitleService';
import { localFileVersionKeyOf } from '@/services/playbackProgressService';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { mediaFormatOfName, mimeOfName } from '@/shared/mediaMime';
import { stemOfPath, subtitleStemMatchesVideo } from '@/shared/localPaths';
import { AppError } from '@/shared/errors';
import { isNative } from '@/shared/platform';
import { logger } from '@/shared/logger';
import {
  CAPABILITY_SNIFF_BYTES,
  assessLocalPlayback,
  assessPlayback,
  containerOf,
  shouldSniffContainer,
} from '@/player/playbackCapability';
import { readReleaseMarks } from '@/sources/mapping/localFileNameParser';
import type {
  LocalFileEntry,
  LocalParseOverride,
  LocalPlayableUri,
  LocalSampleFile,
  PlaybackCapabilityAssessment,
  PlaybackContainerGuess,
  PlaybackPlatform,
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

/** 档位序（F10 版本侦探的画质评分同源，避免两张表各自漂移） */
export const RESOLUTION_RANK: Record<string, number> = { '4K': 4, '2160P': 4, '1080P': 3, '720P': 2, '480P': 1 };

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
  capability?: PlaybackCapabilityAssessment | null,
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
    ...(capability ? { capability } : {}),
  };
}

/* ---------- PL-03：容器嗅探 ---------- */

/**
 * 给不可用的版本补一格「进度还在」（BK-02 批次 E）。
 *
 * 只查 `availability !== 'available'` 的那些：可用版本的位置由起播链路自己读，在这里多问一次
 * 纯属浪费；不可用版本才需要这句——没有它，用户看到的是「文件已缺失」，据此认定「这一集的
 * 观看位置也没了」，于是重扫/重挂的动力就没了。HI-03 决策 U4 之后位置一直留着。
 *
 * 判定条件用「有位置且未完播」，不用 `availability === 'missing'`：那格标记只有整根移除才写，
 * 单文件被删时进度行还是缺省态（HI-03 决策 V1 说得很清楚，缺省是「没标过」不是「可用」），
 * 拿它当唯一入口就会漏掉最常见的那种「文件不在」。
 */
async function withKeptProgress(versions: PlaybackVersion[]): Promise<PlaybackVersion[]> {
  for (const version of versions) {
    if (version.availability === 'available') continue;
    const row = await playbackProgressRepo.get(localFileVersionKeyOf(version.fileId));
    if (row && !row.finished && row.positionSec > 0) version.progressKept = { positionSec: row.positionSec };
  }
  return versions;
}

/**
 * 版本面板一次最多读多少个文件的头。
 *
 * 预算放在服务层、不放桥层（口径同 IM-03 的指纹采样）：`readSample` 一次就是一条
 * `openInputStream`，比枚举贵一到两个数量级，而面板是「打开即算」的同步路径，
 * 不能让一集 20 个版本的目录把开面板变成等 IO。超预算的版本只是「没判定」，
 * 界面按无角标渲染（决策 V1 的「未判定不上角标」）。
 */
const CONTAINER_SNIFF_BUDGET = 8;

/** 判定用的位置轴：原生壳里的本地文件按 P0-4 一律优先原生引擎，所以宿主即档位 */
function hostPlatform(): PlaybackPlatform {
  return isNative() ? 'android_native' : 'web';
}

function sampleOf(entry: LocalFileEntry): LocalSampleFile {
  return { documentId: entry.documentId, relativePath: entry.relativePath, size: entry.size };
}

/**
 * 读头部字节认容器。任何失败都回 `null`（= 未判定），**绝不影响起播**：
 * 嗅探是为了把「确定播不了」提前说清楚，不是为了新增一道闸门。
 * 授权失效也不在这里报——`resolvePlayableUri` 已经报过了，重复归因会把结论搞乱。
 */
async function guessLocalContainer(
  provider: LocalFsProvider,
  target: LocalRootTarget,
  file: LocalSampleFile,
  name: string,
  mimeType: string | null,
): Promise<PlaybackContainerGuess | null> {
  try {
    const sample = await provider.readSample(target, file, { headBytes: CAPABILITY_SNIFF_BYTES, tailBytes: 0 });
    const head = sample.head && sample.head.length > 0 ? sample.head : null;
    if (!head) return null;
    return containerOf({ name, mimeType, head });
  } catch (e) {
    logger.debug('播放能力嗅探读头失败，按未判定处理', {
      relativePath: file.relativePath,
      message: String((e as Error)?.message ?? e ?? '').slice(0, 200),
    });
    return null;
  }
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
    const key = localEpisodeInfoOf(entry, overrides.get(entry.id) ?? null).episodeKey;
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
  const episodeNumber = localEpisodeInfoOf(selected, overrides.get(selected.id) ?? null).episodeNumber;

  const target: LocalRootTarget = { uri: root.uri, handle: root.handle ?? null };
  const file = sampleOf(selected);
  const provider = await getLocalFsProvider();
  const playable: LocalPlayableUri = await provider.resolvePlayableUri(target, file);
  const mimeType = playable.mimeType ?? mimeOfName(selected.name);
  // PL-03：只有本地库链路读头认容器。下载产物已有 verifyMedia/scanTs/指纹三道自检，
  // 在线源的清单与 DRM 归 sourceGuard，这里再插一道只会让同一件事有两套结论。
  const containerGuess = await guessLocalContainer(provider, target, file, selected.name, mimeType);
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

  const playback = await toPlaybackSource(locator, { mimeType, containerGuess });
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
    playback: withCapability(playback),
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
    // HI-01 决策 W3：版本进度令牌要的根与代次只有这里同时知道
    rootId: root.id,
    fileRevision: revisionOf(selected),
  };
}

/** 把宿主档位的容器判定挂在源上；没有头部证据就原样返回（未判定 ≠ 不能播） */
function withCapability(playback: PlaybackSource): PlaybackSource {
  const capability = assessLocalPlayback(playback, {
    platform: hostPlatform(),
    nativeAvailable: isNative(),
  });
  return capability ? { ...playback, capability } : playback;
}

/** Locator → 现有播放源。纯降维，不碰播放器状态机 */
export async function toPlaybackSource(
  locator: PlaybackLocator,
  meta: { mimeType?: string | null; startPositionMs?: number; containerGuess?: PlaybackContainerGuess | null } = {},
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
  const guess = meta.containerGuess ?? null;
  return {
    url: locator.kind === 'android_saf' ? locator.uri : locator.kind === 'web_handle' ? locator.uri : locator.relativePath,
    // PL-03：头部字节证明是裸 TS 时按 `ts` 走——这个档位决定「只有原生解得开、禁止静默回退内置」
    // 两条闸门（PlayerController 的 P1-5 / localOnly），名字骗人时以字节为准。其余容器保持 PL-01 口径。
    format: guess?.container === 'ts' ? 'ts' : mediaFormatOfName(name),
    headers: {},
    subtitles: [],
    lineId: 'local',
    quality: meta.mimeType ?? null,
    expiresAt: null,
    isLocal: true,
    localScheme: scheme,
    containerGuess: guess,
    ...(meta.startPositionMs !== undefined ? { startPositionMs: meta.startPositionMs } : {}),
  };
}

export const playbackLocatorService = {
  /** 版本面板的取数面：按集号分组，每集列出全部文件版本（含不可用项） */
  async listWorkVersions(workId: string): Promise<WorkEpisodeVersions[]> {
    const { work, root, groups, overrides, subtitleStems } = await loadWorkGroups(workId);
    // PL-03 决策 V1：角标只在「读了头并且判死」时出现，所以先按文件名筛掉不可能判死的候选，
    // 再按预算嗅探。位置轴用宿主档位：本地文件优先原生，面板说的就是「这台设备」的结论。
    const platform = hostPlatform();
    let sniffBudget = CONTAINER_SNIFF_BUDGET;
    const provider = sniffBudget > 0 ? await getLocalFsProvider() : null;
    const capabilityByFile = new Map<string, PlaybackCapabilityAssessment>();
    const rows: WorkEpisodeVersions[] = [];
    for (const [episodeKey, entries] of groups) {
      const preferred = await kvRepo.get<string>(localVersionPreferenceKeyOf(workId, episodeKey));
      const number = localEpisodeInfoOf(entries[0]!, overrides.get(entries[0]!.id) ?? null).episodeNumber;
      for (const entry of entries) {
        if (!provider || sniffBudget <= 0 || entry.kind !== 'video' || !shouldSniffContainer(entry.name)) continue;
        sniffBudget -= 1;
        const guess = await guessLocalContainer(
          provider,
          { uri: root.uri, handle: root.handle ?? null },
          sampleOf(entry),
          entry.name,
          entry.mimeType ?? mimeOfName(entry.name),
        );
        const capability = guess
          ? assessPlayback({ container: guess.container, evidence: guess.evidence, platform })
          : null;
        if (capability) capabilityByFile.set(entry.id, capability);
      }
      rows.push({
        episodeKey,
        label: episodeKey === 'movie' ? (work.title || '正片') : `第 ${number ?? '?'} 集`,
        versions: await withKeptProgress(entries
          .map((entry) => toVersion(entry, subtitleStems, preferred, capabilityByFile.get(entry.id) ?? null))
          .sort((a, b) => Number(b.preferred) - Number(a.preferred)
            || (RESOLUTION_RANK[b.resolution ?? ''] ?? 0) - (RESOLUTION_RANK[a.resolution ?? ''] ?? 0)
            || a.label.localeCompare(b.label))),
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
        // 下载链路自己有一族键（`dl:<taskId>`），不参与本地根的清账
        rootId: '',
        fileRevision: null,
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
      // 在线链路的版本键是 `w:<sourceId>:<mediaId>:<episodeId>` 那一族，与本地根/文件无关
      rootId: '',
      fileRevision: null,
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
