/**
 * MD-04 批次 C：已下载字幕的轨身份与 Blob URL 生命周期
 *
 * 两个真机可复现的缺陷：
 * 1. 轨 id 只按语言编号（`downloaded:zh`）→ 切到第 4 集时 `SubtitleManager` 的已加载缓存
 *    照原样命中，新一集顶着上一集的字幕。修好后 id 带 taskId，跨集必然不同。
 * 2. Web 端字幕 `URL.createObjectURL` 造的地址记在 `downloadService` 的模块级缓存里，
 *    不随播放页销毁 → 换集与退出观看都会攒泄漏。现在换集就地回收上一批，
 *    `releaseLocalSubtitles()` 兜住"看完直接退出"。
 *
 * 断言用 `tests/setup.ts` 里的 Blob URL 台账（`liveBlobUrls()`）：造一个记一个、销一个减一个，
 * 不再是空转的 spy。只有 `idb-blob` 落盘的 Web 任务才会造 ObjectURL，所以用例固定 sink；
 * 视频自身的地址由播放器侧回收（不归本批次管），装配后手动放掉以免干扰字幕计数。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { blobRepo } from '@/db/repositories/blobRepo';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { downloadService } from '@/services/downloadService';
import type { DownloadTask, SubtitleTrack } from '@/types';

import { liveBlobUrls, resetAll } from './helpers';

const NOW = 1_700_000_000_000;
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n第一句\n';

function makeTask(id: string, subtitleLangs: string[]): DownloadTask {
  return {
    id,
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: `demo:m1:${id}`,
    episodeNumber: 1,
    title: '影片',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 1000,
    downloadedBytes: 1000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'idb-blob',
    filePath: null,
    blobKey: `${id}.blob`,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    subtitlePaths: subtitleLangs.map((lang) => ({
      path: `${id}.subtitle.${lang}`,
      lang,
      format: 'vtt' as const,
    })),
  };
}

/** 落一份可用的 Web 任务：视频 Blob 与每条字幕 Blob 都得非空，否则挂载会被跳过 */
async function seedWebTask(task: DownloadTask): Promise<void> {
  await downloadRepo.save(task);
  await blobRepo.put({
    key: task.blobKey ?? task.id,
    blob: new Blob(['video-bytes'], { type: 'video/mp4' }),
    size: 11,
    mime: 'video/mp4',
    createdAt: NOW,
  });
  for (const sub of task.subtitlePaths ?? []) {
    await blobRepo.put({
      key: sub.path,
      blob: new Blob([VTT], { type: 'text/vtt' }),
      size: VTT.length,
      mime: 'text/vtt',
      createdAt: NOW,
    });
  }
}

/** 装配这一集的播放源，并回收视频自身那份地址（本批次只统计字幕） */
async function mountSubtitles(taskId: string): Promise<SubtitleTrack[]> {
  const task = await downloadRepo.get(taskId);
  if (!task) throw new Error(`任务 ${taskId} 未入库`);
  const source = await downloadService.taskToPlayback(task);
  URL.revokeObjectURL(source.url);
  return source.subtitles ?? [];
}

function urlsOf(tracks: SubtitleTrack[]): string[] {
  return tracks.map((t) => t.url);
}

beforeEach(async () => {
  await resetAll();
  // 上一例可能留下未回收的地址，台账先归零，免得泄漏断言被历史污染
  downloadService.releaseLocalSubtitles();
  expect(liveBlobUrls()).toEqual([]);
});

describe('已下载字幕轨身份（MD-04 批次 C）', () => {
  it('轨 id 带 taskId：同语言跨集不撞车，SubtitleManager 无从命中上一集', async () => {
    await seedWebTask(makeTask('ep3', ['zh']));
    await seedWebTask(makeTask('ep4', ['zh']));

    const third = await mountSubtitles('ep3');
    const fourth = await mountSubtitles('ep4');

    expect(third[0]?.id).toBe('downloaded:ep3:zh');
    expect(fourth[0]?.id).toBe('downloaded:ep4:zh');
    expect(third[0]?.id).not.toBe(fourth[0]?.id);
  });

  it('bindingKey 与轨 id 同值，且标成 downloaded 来源', async () => {
    await seedWebTask(makeTask('ep1', ['zh', 'en']));
    const tracks = await mountSubtitles('ep1');

    expect(tracks.map((t) => t.id)).toEqual(['downloaded:ep1:zh', 'downloaded:ep1:en']);
    for (const track of tracks) {
      expect(track.bindingKey).toBe(track.id);
      expect(track.source).toBe('downloaded');
      expect(track.label).toContain('（已下载）');
    }
  });

  it('字幕 Blob 丢失的那条被跳过，同集其余字幕照常挂载', async () => {
    const task = makeTask('ep1', ['zh', 'en']);
    await seedWebTask(task);
    await blobRepo.delete('ep1.subtitle.en');

    const tracks = await mountSubtitles('ep1');
    expect(tracks.map((t) => t.lang)).toEqual(['zh']);
  });
});

describe('已下载字幕 Blob URL 生命周期（MD-04 批次 C）', () => {
  it('挂载即产生地址，未回收前都处于活跃', async () => {
    await seedWebTask(makeTask('ep1', ['zh', 'en']));
    const urls = urlsOf(await mountSubtitles('ep1'));

    expect(urls).toHaveLength(2);
    for (const url of urls) expect(liveBlobUrls()).toContain(url);
  });

  it('换集：装配下一集时就地回收上一集的地址', async () => {
    await seedWebTask(makeTask('ep3', ['zh']));
    await seedWebTask(makeTask('ep4', ['zh']));

    const oldUrls = urlsOf(await mountSubtitles('ep3'));
    expect(oldUrls).toHaveLength(1);
    const newUrls = urlsOf(await mountSubtitles('ep4'));

    for (const url of oldUrls) expect(liveBlobUrls()).not.toContain(url);
    expect(liveBlobUrls()).toContain(newUrls[0] ?? '');
  });

  it('换到「没有字幕」的一集也要回收上一集（空列表不能让旧账挂起）', async () => {
    await seedWebTask(makeTask('ep3', ['zh']));
    await seedWebTask(makeTask('empty', []));

    const oldUrls = urlsOf(await mountSubtitles('ep3'));
    expect(oldUrls).toHaveLength(1);

    expect(await mountSubtitles('empty')).toEqual([]);
    expect(liveBlobUrls()).not.toContain(oldUrls[0] ?? '');
  });

  it('releaseLocalSubtitles() 清全部（PlayerView 卸载走的就是这条路）', async () => {
    await seedWebTask(makeTask('ep3', ['zh']));
    await seedWebTask(makeTask('ep4', ['zh', 'en']));
    await mountSubtitles('ep4');
    expect(liveBlobUrls().length).toBe(2);

    downloadService.releaseLocalSubtitles();
    expect(liveBlobUrls()).toEqual([]);
  });

  it('按任务回收只动指定那批：无关 id 清不掉账，回收后仍可正常装配', async () => {
    await seedWebTask(makeTask('epA', ['zh']));
    await seedWebTask(makeTask('epB', ['en']));

    const urlsA = urlsOf(await mountSubtitles('epA'));
    // 传了个没挂过的任务 id：账必须原样留着，否则"按任务回收"会变成又一次全清
    downloadService.releaseLocalSubtitles('epX');
    expect(liveBlobUrls()).toEqual(urlsA);

    downloadService.releaseLocalSubtitles('epA');
    expect(liveBlobUrls()).toEqual([]);

    const urlsB = urlsOf(await mountSubtitles('epB'));
    expect(liveBlobUrls()).toEqual(urlsB);
  });

  it('同一集重复装配（重进播放页）：先清自己旧的一批，不累积', async () => {
    await seedWebTask(makeTask('ep1', ['zh']));
    const first = urlsOf(await mountSubtitles('ep1'))[0];
    const second = urlsOf(await mountSubtitles('ep1'))[0];

    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(liveBlobUrls()).not.toContain(first ?? '');
    expect(liveBlobUrls()).toEqual([second]);
  });
});

/**
 * PL-04 批次 D：把「回收」拆成两个可断言的口径。
 *
 * 进程台账（`liveBlobUrls()`）只能证明地址被撤销了，证不了 service 不再认账；缓存键没删的失效
 * 形态正好相反——地址还活着但没人引用（泄漏），或地址被撤销而缓存仍把它当有效（下次装配把死
 * 地址交给字幕轨，表现是字幕再也不出现）。两个口径一起断言才分得开「泄漏」与「交付死地址」。
 */
describe('已下载字幕 URL 的账目口径（PL-04 批次 D）', () => {
  it('装配后计数与台账同步：几条字幕就是几个活跃地址', async () => {
    await seedWebTask(makeTask('ep1', ['zh', 'en']));
    await mountSubtitles('ep1');

    expect(downloadService.cachedSubtitleUrlCount()).toBe(2);
    expect(liveBlobUrls()).toHaveLength(2);
  });

  it('换集不留旧账：service 与台账都只剩当前这一集', async () => {
    await seedWebTask(makeTask('ep3', ['zh', 'en']));
    await seedWebTask(makeTask('ep4', ['zh']));
    await mountSubtitles('ep3');
    await mountSubtitles('ep4');

    expect(downloadService.cachedSubtitleUrlCount()).toBe(1);
    expect(liveBlobUrls()).toHaveLength(1);
  });

  it('换到「没有字幕」的一集：两边账目一起归零', async () => {
    await seedWebTask(makeTask('ep3', ['zh']));
    await seedWebTask(makeTask('empty', []));
    await mountSubtitles('ep3');
    expect(downloadService.cachedSubtitleUrlCount()).toBe(1);

    await mountSubtitles('empty');

    expect(downloadService.cachedSubtitleUrlCount()).toBe(0);
    expect(liveBlobUrls()).toEqual([]);
  });

  it('回收既撤销又删键：重新装配给的是新的活跃地址，不是上一个死地址', async () => {
    await seedWebTask(makeTask('ep1', ['zh']));
    const stale = urlsOf(await mountSubtitles('ep1'))[0];
    downloadService.releaseLocalSubtitles();
    expect(downloadService.cachedSubtitleUrlCount()).toBe(0);
    expect(liveBlobUrls()).toEqual([]);

    const fresh = urlsOf(await mountSubtitles('ep1'))[0];

    // 缓存键没删的话，这里会把已撤销的 stale 原样交出去，字幕轨加载必然静默失败
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(stale);
    expect(liveBlobUrls()).toEqual([fresh]);
    expect(downloadService.cachedSubtitleUrlCount()).toBe(1);
  });

  it('按任务回收与全清都让计数落到 0（PlayerView 离开链路走的就是这条路）', async () => {
    await seedWebTask(makeTask('epA', ['zh']));
    await mountSubtitles('epA');
    expect(downloadService.cachedSubtitleUrlCount()).toBe(1);

    downloadService.releaseLocalSubtitles('epA');
    expect(downloadService.cachedSubtitleUrlCount()).toBe(0);
    expect(liveBlobUrls()).toEqual([]);
  });
});
