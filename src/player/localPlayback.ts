import {
  buildEpisodeNavigation,
  type EpisodeNavSource,
} from '@/player/localEpisodeCatalog';
import type { PlayerLoadOptions, PlayerProgressIdentity } from '@/player/types';
import { AppError } from '@/shared/errors';
import type { DownloadTask, PlaybackSource } from '@/types';

interface LocalPlaybackOptionsInput {
  mediaId: string;
  task: DownloadTask;
  tasks: DownloadTask[];
  playback: PlaybackSource;
  startPositionSec: number;
  preferNativeEngine?: boolean;
  /**
   * 全集（可含同集号多线路记录）。详情未到/离线时传空数组，
   * 导航退回「仅已下载」，保证离线仍可上下集。
   */
  allEpisodes?: readonly EpisodeNavSource[];
  loadTask: (task: DownloadTask) => Promise<PlaybackSource>;
  preparePlayback?: (playback: PlaybackSource) => Promise<PlaybackSource>;
}

/**
 * 下载链路的版本进度令牌（PL-02 决策 U1 的 `dl:<taskId>` 族）。
 *
 * 一个下载任务 = 一份固定内容的文件，于是任务 id 就是版本身份。读路径（起播位置）与写路径
 * （`progressIdentity`）必须用同一个算子，否则「记在 A 键、查 B 键」会静默续播失败——
 * 因此这里只定义一次，两侧共用。
 */
export function downloadProgressIdentity(
  task: DownloadTask,
  mediaId: string,
): PlayerProgressIdentity {
  return {
    origin: 'download',
    sourceId: task.sourceId,
    mediaId,
    episodeId: task.episodeId,
    episodeNumber: task.episodeNumber,
    lineId: task.lineId ?? null,
    title: task.title,
    taskId: task.id,
  };
}

export function buildLocalPlaybackOptions(
  input: LocalPlaybackOptionsInput,
): PlayerLoadOptions {
  const prepare = input.preparePlayback ?? ((playback) => Promise.resolve(playback));

  const build = (
    task: DownloadTask,
    playback: PlaybackSource,
    startPositionSec: number,
  ): PlayerLoadOptions => {
    // 导航用全集（缺集标注为未下载），「下一集」按集号 +1 而不是下一个已下载
    const episodes = buildEpisodeNavigation({
      episodes: input.allEpisodes ?? [],
      tasks: input.tasks,
      preferredEpisodeId: task.episodeId,
      preferredLineId: task.lineId ?? null,
    }).map((entry) => entry.episode);

    return {
      mediaId: input.mediaId,
      episodeId: task.episodeId,
      lineId: 'local',
      title: task.title,
      posterUrl: task.posterUrl,
      playback: startPositionSec > 0
        ? { ...playback, startPositionMs: Math.round(startPositionSec * 1000) }
        : playback,
      startPositionSec,
      totalEpisodes: episodes.length > 0 ? episodes.length : null,
      episodes,
      preferLocal: true,
      preferNativeEngine: input.preferNativeEngine === true,
      // PL-02 批次 C：位置写回按这次加载绑定的任务算版本键，`resolveEpisode` 换集时令牌随之换新
      progressIdentity: downloadProgressIdentity(task, input.mediaId),
      resolveEpisode: async (targetEpisodeId) => {
        const target = input.tasks.find(
          (candidate) => candidate.status === 'completed'
            && candidate.episodeId === targetEpisodeId,
        );
        if (!target) {
          throw new AppError('E_LOCAL_CORRUPT', '本地文件不可用，请重新下载这一集');
        }
        const targetPlayback = await prepare(await input.loadTask(target));
        return build(target, targetPlayback, 0);
      },
    };
  };

  return build(input.task, input.playback, input.startPositionSec);
}
