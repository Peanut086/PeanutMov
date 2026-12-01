import type { EpisodeRef } from '@/player/types';
import type { DownloadTask } from '@/types';

export interface LocalEpisodeCatalogEntry {
  episode: EpisodeRef;
  task: DownloadTask;
}

/** 全集条目的最小形态（可含同集号多条线路记录） */
export interface EpisodeNavSource {
  episodeId: string;
  number: number;
  title: string;
  lineId?: string | null;
}

export interface EpisodeNavigationEntry {
  episode: EpisodeRef;
  /** 该集对应的已完成下载任务；null = 未下载（本地优先起播时需回落在线） */
  localTask: DownloadTask | null;
}

export interface EpisodeNavigationInput {
  /** 全集；空数组时退化为「仅已下载」目录（离线/详情未到） */
  episodes: readonly EpisodeNavSource[];
  /** 该媒体的全部下载任务（含未完成，内部只认 completed） */
  tasks: readonly DownloadTask[];
  preferredEpisodeId?: string | null;
  preferredLineId?: string | null;
}

function compareTasks(a: DownloadTask, b: DownloadTask): number {
  const aCompleted = a.completedAt ?? a.updatedAt ?? a.createdAt;
  const bCompleted = b.completedAt ?? b.updatedAt ?? b.createdAt;
  if (aCompleted !== bCompleted) return bCompleted - aCompleted;
  return a.id.localeCompare(b.id, 'zh-CN', { numeric: true });
}

export function buildLocalEpisodeCatalog(
  tasks: DownloadTask[],
  preferredEpisodeId?: string | null,
): LocalEpisodeCatalogEntry[] {
  const byNumber = new Map<number, DownloadTask>();

  for (const task of tasks) {
    if (task.status !== 'completed' || task.episodeNumber === null) continue;
    const current = byNumber.get(task.episodeNumber);
    if (!current) {
      byNumber.set(task.episodeNumber, task);
      continue;
    }

    const taskPreferred = task.episodeId === preferredEpisodeId;
    const currentPreferred = current.episodeId === preferredEpisodeId;
    if (taskPreferred !== currentPreferred) {
      if (taskPreferred) byNumber.set(task.episodeNumber, task);
      continue;
    }
    if (compareTasks(task, current) < 0) byNumber.set(task.episodeNumber, task);
  }

  return Array.from(byNumber, ([number, task]) => ({
    episode: {
      episodeId: task.episodeId,
      number,
      title: task.episodeTitle?.trim() || `第 ${number} 集`,
    },
    task,
  })).sort((a, b) => a.episode.number - b.episode.number);
}

/**
 * 全集按集号去重排序：同集号多线路时优先「当前播放的 id」→「当前线路」→ 先出现的一条。
 * 不去重会把同一集在选集抽屉里列两遍，并让上下集按条目索引一步跨过好几集。
 */
export function dedupeEpisodesByNumber(
  episodes: readonly EpisodeNavSource[],
  opts: { preferredEpisodeId?: string | null; preferredLineId?: string | null } = {},
): EpisodeNavSource[] {
  const byNumber = new Map<number, EpisodeNavSource>();
  for (const episode of episodes) {
    const current = byNumber.get(episode.number);
    if (!current) {
      byNumber.set(episode.number, episode);
      continue;
    }
    const episodePreferred = opts.preferredEpisodeId != null
      && episode.episodeId === opts.preferredEpisodeId;
    const currentPreferred = opts.preferredEpisodeId != null
      && current.episodeId === opts.preferredEpisodeId;
    if (episodePreferred !== currentPreferred) {
      if (episodePreferred) byNumber.set(episode.number, episode);
      continue;
    }
    if (opts.preferredLineId != null) {
      const episodeOnLine = episode.lineId === opts.preferredLineId;
      const currentOnLine = current.lineId === opts.preferredLineId;
      if (episodeOnLine && !currentOnLine) byNumber.set(episode.number, episode);
    }
  }
  return Array.from(byNumber.values()).sort((a, b) => a.number - b.number);
}

/**
 * 本地优先起播的导航目录（P0：下一集必须按「集号 + 1」，而不是「下一个已下载」）。
 *
 * 全集可得时用全集并标注每集是否已下载；全集不可得（离线/详情未到）时退回仅已下载目录。
 * 当前播放的集若来自其它源/线路、不在全集里，也要补进来，否则集号索引丢失 → 上下集全禁。
 */
export function buildEpisodeNavigation(
  input: EpisodeNavigationInput,
): EpisodeNavigationEntry[] {
  const catalog = buildLocalEpisodeCatalog([...input.tasks], input.preferredEpisodeId);
  const deduped = dedupeEpisodesByNumber(input.episodes, {
    preferredEpisodeId: input.preferredEpisodeId,
    preferredLineId: input.preferredLineId,
  });

  if (deduped.length === 0) {
    return catalog.map((entry) => ({ episode: entry.episode, localTask: entry.task }));
  }

  const localByNumber = new Map(catalog.map((entry) => [entry.episode.number, entry.task]));
  const nav: EpisodeNavigationEntry[] = deduped.map((episode) => ({
    episode: { episodeId: episode.episodeId, number: episode.number, title: episode.title },
    localTask: localByNumber.get(episode.number) ?? null,
  }));

  const preferred = input.preferredEpisodeId;
  if (preferred && !nav.some((entry) => entry.episode.episodeId === preferred)) {
    const current = catalog.find((entry) => entry.episode.episodeId === preferred);
    if (current) {
      nav.push({ episode: current.episode, localTask: current.task });
      nav.sort((a, b) => a.episode.number - b.episode.number);
    }
  }

  return nav;
}
