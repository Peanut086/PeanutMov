/**
 * 校准取材层（P2）：什么时候才值得为"刚下完的这一版"跑一次画面比对
 *
 * 队列本身只管算，这里管"要不要算"，钉的是四条放弃条件——
 * 没指纹（结果无处落脚）、没锚点、参照产物已不在本机、时长本来就一样。
 * 每条都对应一次真机上会遇到的白跑：宁可少校准，也不能让用户等一轮没有产出的解码。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadRepo } from '@/db/repositories/downloadRepo';
import { enqueueCalibration, runCalibrationQueue } from '@/services/skipCalibrate';
import { recalibrateShow, scheduleSkipCalibration } from '@/services/skipRecalibrate';
import { skipMarkService } from '@/services/skipMarkService';
import { showRefOf } from '@/services/skipProjection';
import type { DownloadTask } from '@/types';

import { resetAll } from './helpers';

vi.mock('@/services/skipCalibrate', () => ({
  enqueueCalibration: vi.fn(() => true),
  runCalibrationQueue: vi.fn(),
  resetCalibrationQueue: vi.fn(),
  pendingCalibrations: vi.fn(() => 0),
}));

const T0 = 1_700_000_000_000;
const SHOW_TITLE = '破刃之剑 第二季 第1集';
const ANCHOR_MEDIA = 'src-a:item-a';
const NEW_MEDIA = 'src-b:item-b';
const ANCHOR_DIGEST = 'sha256:anchor';
const NEW_DIGEST = 'sha256:brand-new';

/** 分片时长求和 = 700s，锚点是 600s，差 100s 够得上"确实有偏移要学" */
function hlsIndexOf(totalSec: number) {
  const count = totalSec / 10;
  return {
    version: 1 as const,
    playlistFingerprint: 'fp',
    targetDuration: 10,
    mediaSequence: 0,
    segments: Array.from({ length: count }, (_, i) => ({
      index: i,
      offset: i * 1024,
      length: 1024,
      duration: 10,
      discontinuity: false,
    })),
  };
}

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-new',
    sourceId: 'src-b',
    mediaId: NEW_MEDIA,
    episodeId: `${NEW_MEDIA}~e1`,
    episodeNumber: 1,
    title: SHOW_TITLE,
    episodeTitle: null,
    posterUrl: null,
    url: 'https://example.test/b.m3u8',
    headers: {},
    format: 'hls',
    quality: '1080p',
    status: 'completed',
    priority: 1,
    totalBytes: 1_000_000,
    downloadedBytes: 1_000_000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/src-b/item-b/ep1.ts',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    contentDigest: NEW_DIGEST,
    hlsIndex: hlsIndexOf(700),
    createdAt: T0,
    updatedAt: T0,
    completedAt: T0,
    ...overrides,
  };
}

/** 锚点那一版在本机的成品 */
async function seedAnchorArtifact(overrides: Partial<DownloadTask> = {}): Promise<void> {
  await downloadRepo.save(
    task({
      id: 'task-anchor',
      sourceId: 'src-a',
      mediaId: ANCHOR_MEDIA,
      episodeId: `${ANCHOR_MEDIA}~e1`,
      filePath: 'downloads/src-a/item-a/ep1.ts',
      contentDigest: ANCHOR_DIGEST,
      hlsIndex: hlsIndexOf(600),
      ...overrides,
    }),
  );
}

/** 在锚点那一版上标一次片头（记录于是带上 originDigest=ANCHOR_DIGEST / refDurationSec=600） */
const anchorTarget = {
  mediaId: ANCHOR_MEDIA,
  episodeNumber: 1,
  title: SHOW_TITLE,
  contentDigest: ANCHOR_DIGEST,
};

async function markOnAnchor(): Promise<void> {
  await skipMarkService.resolve(anchorTarget, 600);
  expect(await skipMarkService.markIntroEnd(anchorTarget, 90, 600)).toBe(true);
  skipMarkService.resetCache();
}

beforeEach(async () => {
  vi.mocked(enqueueCalibration).mockClear();
  vi.mocked(runCalibrationQueue).mockClear();
  await resetAll();
  skipMarkService.resetCache();
});

describe('skipRecalibrate · 入队前提', () => {
  it('凑齐"有指纹 + 有锚点 + 参照在本机 + 时长不同"才入队，job 带的是两边路径', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    const job = await scheduleSkipCalibration(task());
    expect(job).not.toBeNull();
    expect(enqueueCalibration).toHaveBeenCalledTimes(1);
    expect(runCalibrationQueue).toHaveBeenCalledTimes(1);
    expect(job).toMatchObject({
      showKey: showRefOf(SHOW_TITLE, NEW_MEDIA).showKey,
      episodeNumber: 1,
      mediaId: NEW_MEDIA,
      title: SHOW_TITLE,
      targetPath: 'downloads/src-b/item-b/ep1.ts',
      anchorPath: 'downloads/src-a/item-a/ep1.ts',
      durationSec: 700,
      digest: NEW_DIGEST,
    });
    expect(job!.anchor.originDigest).toBe(ANCHOR_DIGEST);
  });

  it('没有内容指纹：结果写不下，根本不排队', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    expect(await scheduleSkipCalibration(task({ contentDigest: null }))).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('这一集还没有任何标记：没参照系', async () => {
    await seedAnchorArtifact();
    expect(await scheduleSkipCalibration(task())).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('锚点就是这一版本身标的（同指纹）：没有偏移可学', async () => {
    const selfTarget = { mediaId: NEW_MEDIA, episodeNumber: 1, title: SHOW_TITLE, contentDigest: NEW_DIGEST };
    await skipMarkService.resolve(selfTarget, 700);
    await skipMarkService.markIntroEnd(selfTarget, 120, 700);
    skipMarkService.resetCache();
    await seedAnchorArtifact({ contentDigest: NEW_DIGEST, filePath: 'downloads/src-b/item-b/ep1.ts' });
    expect(await scheduleSkipCalibration(task())).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('时长几乎一样（差 1s 内）：投影本来就准，不去白解一次码', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    expect(await scheduleSkipCalibration(task({ hlsIndex: hlsIndexOf(600) }))).toBeNull();
    expect(await scheduleSkipCalibration(task({ hlsIndex: hlsIndexOf(601) }))).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('参照产物已被清掉（只剩标记记录）：不排队', async () => {
    await markOnAnchor();
    expect(await scheduleSkipCalibration(task())).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('参照那一版只有 blob 兜底（没有容器文件）：抽帧读不到，不排队', async () => {
    await markOnAnchor();
    await seedAnchorArtifact({ sink: 'idb-blob', filePath: null, blobKey: 'blob/anchor' });
    expect(await scheduleSkipCalibration(task())).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('参照被清的是本集、别的集还在：仍不排队（拿错集比不校准更糟）', async () => {
    await markOnAnchor();
    await seedAnchorArtifact({ episodeNumber: 2, episodeId: `${ANCHOR_MEDIA}~e2` });
    expect(await scheduleSkipCalibration(task())).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('老记录没有指纹：退而取同集最新成品当参照，仍跑一次（匹配不上自然不落笔）', async () => {
    const legacyTarget = { mediaId: ANCHOR_MEDIA, episodeNumber: 1, title: SHOW_TITLE };
    await skipMarkService.resolve(legacyTarget, 600);
    await skipMarkService.markIntroEnd(legacyTarget, 90, 600);
    skipMarkService.resetCache();
    await seedAnchorArtifact();
    const job = await scheduleSkipCalibration(task());
    expect(job).not.toBeNull();
    expect(job!.anchor.originDigest ?? null).toBeNull();
  });

  it('新版时长只能靠容器探测而探测不可用时放弃（不拿 0 当分母）', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    expect(await scheduleSkipCalibration(task({ hlsIndex: null }))).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });

  it('集号缺失或整季通用（-1）不入队', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    expect(await scheduleSkipCalibration(task({ episodeNumber: null }))).toBeNull();
    expect(await scheduleSkipCalibration(task({ episodeNumber: -1 }))).toBeNull();
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });
});

describe('skipRecalibrate · 手动重算整季', () => {
  it('只吃这个作品的已完成任务，返回入队数', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    await downloadRepo.save(task());
    await downloadRepo.save(task({ id: 'task-other', title: '别的剧 第1季 第1集' }));
    expect(await recalibrateShow(showRefOf(SHOW_TITLE, NEW_MEDIA).showKey)).toBe(1);
    expect(enqueueCalibration).toHaveBeenCalledTimes(1);
    expect(runCalibrationQueue).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueCalibration).mock.calls[0]![0].mediaId).toBe(NEW_MEDIA);
  });

  it('未完成 / 没有本地产物的版本不参与', async () => {
    await markOnAnchor();
    await seedAnchorArtifact();
    await downloadRepo.save(task());
    await downloadRepo.save(task({ id: 'task-running', status: 'downloading' }));
    await downloadRepo.save(task({ id: 'task-blob', sink: 'idb-blob', filePath: null, blobKey: 'b' }));
    expect(await recalibrateShow(showRefOf(SHOW_TITLE, NEW_MEDIA).showKey)).toBe(1);
  });

  it('没有可比对的旧版时返回 0（本机只剩一个版本）', async () => {
    await markOnAnchor();
    await downloadRepo.save(task());
    expect(await recalibrateShow(showRefOf(SHOW_TITLE, NEW_MEDIA).showKey)).toBe(0);
    expect(enqueueCalibration).not.toHaveBeenCalled();
  });
});
