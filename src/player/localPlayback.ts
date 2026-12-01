import {
  buildEpisodeNavigation,
  type EpisodeNavSource,
} from '@/player/localEpisodeCatalog';
import type { PlayerLoadOptions } from '@/player/types';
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
