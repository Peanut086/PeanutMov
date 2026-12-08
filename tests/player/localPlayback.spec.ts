import { describe, expect, it, vi } from 'vitest';

import { buildLocalPlaybackOptions, downloadProgressIdentity } from '@/player/localPlayback';
import { downloadProgressKeyOf, versionKeyOf } from '@/services/playbackProgressService';
import type { DownloadTask, PlaybackSource } from '@/types';

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  const now = 1_700_000_000_000;
  return {
    id: 'task-2',
    sourceId: 'source-1',
    mediaId: 'media-1',
    episodeId: 'L1:ep2',
    episodeNumber: 2,
    lineId: 'L1',
    title: '测试剧集',
    episodeTitle: '第 2 集',
    posterUrl: null,
    url: 'https://cdn.example.com/2.ts',
    headers: {},
    format: 'ts',
    quality: null,
    status: 'completed',
    priority: 1,
    totalBytes: 100,
    downloadedBytes: 100,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'media-1/2.ts',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

function playback(episodeId: string): PlaybackSource {
  return {
    url: `file:///downloads/${episodeId}.ts`,
    format: 'ts',
    headers: {},
    subtitles: [],
    lineId: `local:${episodeId}`,
    quality: null,
    expiresAt: null,
    isLocal: true,
  };
}

describe('buildLocalPlaybackOptions', () => {
  const current = task();
  const tasks = [
    task({ id: 'task-10', episodeId: 'L1:ep10', episodeNumber: 10, episodeTitle: '第 10 集' }),
    current,
    task({ id: 'task-1', episodeId: 'L1:ep1', episodeNumber: 1, status: 'queued' }),
  ];

  it('把已完成任务目录交给控制器，首集续播位置写入本地源', () => {
    const source = playback('L1:ep2');
    const options = buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: current,
      tasks,
      playback: source,
      startPositionSec: 12,
      loadTask: async (selected) => playback(selected.episodeId),
    });

    expect(options).toMatchObject({
      mediaId: 'media-1',
      episodeId: 'L1:ep2',
      lineId: 'local',
      title: '测试剧集',
      startPositionSec: 12,
      totalEpisodes: 2,
      preferLocal: true,
      episodes: [
        { episodeId: 'L1:ep2', number: 2, title: '第 2 集' },
        { episodeId: 'L1:ep10', number: 10, title: '第 10 集' },
      ],
    });
    expect(options.playback).toMatchObject({ isLocal: true, startPositionMs: 12_000 });
    expect(source.startPositionMs).toBeUndefined();
  });

  it('解析下一集时仍读取本地已完成文件，并保留完整目录', async () => {
    const loadTask = vi.fn(async (selected: DownloadTask) => playback(selected.episodeId));
    const options = buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: current,
      tasks,
      playback: playback('L1:ep2'),
      startPositionSec: 0,
      loadTask,
    });

    const next = await options.resolveEpisode?.('L1:ep10');

    expect(loadTask).toHaveBeenCalledWith(tasks[0]);
    expect(next).toMatchObject({
      episodeId: 'L1:ep10',
      lineId: 'local',
      startPositionSec: 0,
      totalEpisodes: 2,
      preferLocal: true,
      playback: { isLocal: true, url: 'file:///downloads/L1:ep10.ts' },
    });
    expect(next?.episodes.map((episode) => episode.episodeId)).toEqual(['L1:ep2', 'L1:ep10']);
  });

  it('目标集没有本地完成文件时明确失败，不回落网络', async () => {
    const loadTask = vi.fn(async (selected: DownloadTask) => playback(selected.episodeId));
    const options = buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: current,
      tasks,
      playback: playback('L1:ep2'),
      startPositionSec: 0,
      loadTask,
    });

    await expect(options.resolveEpisode?.('L1:ep1')).rejects.toThrow('本地文件不可用，请重新下载这一集');
    expect(loadTask).not.toHaveBeenCalled();
  });

  it('同集多线路保留当前点开的任务，避免控制器目录找不到当前 id', () => {
    const opened = task({ id: 'opened', episodeId: 'L2:ep2', completedAt: 100 });
    const newer = task({ id: 'newer', episodeId: 'L1:ep2', completedAt: 200 });
    const options = buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: opened,
      tasks: [newer, opened],
      playback: playback('L2:ep2'),
      startPositionSec: 0,
      loadTask: async (selected) => playback(selected.episodeId),
    });

    expect(options.episodeId).toBe('L2:ep2');
    expect(options.episodes).toEqual([
      { episodeId: 'L2:ep2', number: 2, title: '第 2 集' },
    ]);
  });

  it('提供全集时导航按集号排列，未下载集跳过解析时明确失败', async () => {
    const ep1 = task({ id: 'ep1', episodeId: 'L1:ep1', episodeNumber: 1, episodeTitle: '第 1 集' });
    const ep3 = task({ id: 'ep3', episodeId: 'L1:ep3', episodeNumber: 3, episodeTitle: '第 3 集' });
    const allEpisodes = [1, 2, 3, 4].map((number) => ({
      episodeId: `L1:ep${number}`,
      number,
      title: `第 ${number} 集`,
      lineId: 'L1',
    }));
    const loadTask = vi.fn(async (selected: DownloadTask) => playback(selected.episodeId));
    const options = buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: current,
      tasks: [ep1, current, ep3],
      playback: playback('L1:ep2'),
      startPositionSec: 0,
      allEpisodes,
      loadTask,
    });

    expect(options.totalEpisodes).toBe(4);
    expect(options.episodes?.map((episode) => episode.number)).toEqual([1, 2, 3, 4]);

    const next = await options.resolveEpisode?.('L1:ep3');
    expect(loadTask).toHaveBeenCalledWith(ep3);
    expect(next).toMatchObject({ episodeId: 'L1:ep3', totalEpisodes: 4, preferLocal: true });
    expect(next?.episodes?.map((episode) => episode.number)).toEqual([1, 2, 3, 4]);

    await expect(options.resolveEpisode?.('L1:ep4')).rejects.toThrow('本地文件不可用，请重新下载这一集');
  });
});

/**
 * 下载链路的版本令牌（PL-02 批次 C/D）
 *
 * 起播查位置与落库记位置必须用同一个算子：键不一致时不会报错，只会「记在 A 键、查 B 键」
 * ——用户看到的就是「明明看到一半，重进却从头播」。
 */
describe('downloadProgressIdentity（读写同一把尺）', () => {
  const ep2 = task();
  const ep10 = task({ id: 'task-10', episodeId: 'L1:ep10', episodeNumber: 10 });

  function build(current: DownloadTask, tasks: DownloadTask[]) {
    return buildLocalPlaybackOptions({
      mediaId: 'media-1',
      task: current,
      tasks,
      playback: playback(current.episodeId),
      startPositionSec: 0,
      loadTask: async (selected) => playback(selected.episodeId),
    });
  }

  it('加载这一份任务写入的令牌，键就是 dl:<taskId>', () => {
    const options = build(ep2, [ep2, ep10]);
    expect(options.progressIdentity).toEqual(downloadProgressIdentity(ep2, 'media-1'));
    expect(versionKeyOf(options.progressIdentity!)).toBe(downloadProgressKeyOf('task-2'));
  });

  it('切到另一集的下载任务：令牌随之换新，两集各占一行', async () => {
    const options = build(ep2, [ep2, ep10]);
    const next = await options.resolveEpisode?.('L1:ep10');
    expect(versionKeyOf(next!.progressIdentity!)).toBe(downloadProgressKeyOf('task-10'));
    expect(versionKeyOf(next!.progressIdentity!)).not.toBe(versionKeyOf(options.progressIdentity!));
  });

  it('任务没有 lineId 时令牌落 null，不硬造一个假线路', () => {
    const identity = downloadProgressIdentity({ ...ep2, lineId: undefined as never }, 'media-1');
    expect(identity.lineId).toBeNull();
    expect(identity.origin).toBe('download');
  });
});
