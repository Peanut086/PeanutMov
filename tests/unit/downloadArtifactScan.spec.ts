import { beforeEach, describe, expect, it, vi } from 'vitest';

import { blobRepo } from '@/db/repositories/blobRepo';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { downloadService, type DownloadEvent } from '@/services/downloadService';
import { stat } from '@/native/fs';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { DownloadTask } from '@/types';

import { resetAll } from './helpers';

const native = vi.hoisted(() => ({ isNative: true }));

vi.mock('@/native/fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/native/fs')>();
  return { ...actual, stat: vi.fn() };
});

vi.mock('@/shared/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/platform')>();
  return { ...actual, isNative: () => native.isNative };
});

/**
 * B5 启动字节自检：把「产物字节对不对得上」覆盖到全部已完成任务。
 *
 * 与 FIX-D8 的 `checkCorruptedHlsTasks()` 分工不同——那条只处理有
 * `hlsTotalSegments` 的 HLS 索引，且会改 `status`。本自检按计划的口径是
 * **只标记不动手**：不改状态、不删产物、不自动重下，所以旧任务（非 HLS、
 * 缺 `hlsTotalSegments`）也能被检出，用户自己在下载页决定要不要重下。
 *
 * 假报比漏报更贵，所以三条防线各有用例：非原生测不了 filesystem 产物一律
 * 跳过、在飞安全重下候选占用的旧产物跳过、扫描期间路径被改写（转封装交付）
 * 让给下一轮。
 */

const NOW = 1_700_000_000_000;
const MB = 1024 * 1024;

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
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
    totalBytes: 10 * MB,
    downloadedBytes: 10 * MB,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: false,
    sink: 'filesystem',
    filePath: 'downloads/m1/m1-e1.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

function mockStatSize(size: number | null): void {
  vi.mocked(stat).mockResolvedValue(
    size === null ? { exists: false, size: 0, mtime: null } : { exists: true, size, mtime: NOW },
  );
}

describe('B5 下载产物字节自检', () => {
  beforeEach(async () => {
    await resetAll();
    native.isNative = true;
    vi.mocked(stat).mockReset();
  });

  it('产物被截断 → 标 suspect，status 与错误信息都不动，并发 integrity 事件', async () => {
    await downloadRepo.save(task());
    mockStatSize(3 * MB);
    const events: DownloadEvent[] = [];
    const off = downloadService.on('download', (e) => events.push(e));

    const report = await downloadService.checkArtifactBytes();
    off();

    expect({ ...report, elapsedMs: 0 }).toEqual({
      scanned: 1, detected: 1, cleared: 0, skipped: 0, errored: 0, elapsedMs: 0,
    });
    const row = await downloadRepo.get('task-1');
    expect(row?.status).toBe('completed');
    expect(row?.errorMessage).toBeNull();
    expect(row?.integrity?.state).toBe('suspect');
    expect(row?.integrity?.reason).toBe('artifact-short');
    expect(row?.integrity?.expectedBytes).toBe(10 * MB);
    expect(events.filter((e) => e.type === 'integrity')).toHaveLength(1);
  });

  it('产物完整 → 写 ok 标记；同结论第二轮不再写库（不刷 updatedAt）', async () => {
    await downloadRepo.save(task());
    mockStatSize(10 * MB);

    const first = await downloadService.checkArtifactBytes();
    expect({ ...first, elapsedMs: 0 }).toEqual({
      scanned: 1, detected: 0, cleared: 1, skipped: 0, errored: 0, elapsedMs: 0,
    });
    const afterFirst = await downloadRepo.get('task-1');
    expect(afterFirst?.integrity?.state).toBe('ok');

    mockStatSize(10 * MB);
    const second = await downloadService.checkArtifactBytes();
    expect({ ...second, elapsedMs: 0 }).toEqual({
      scanned: 1, detected: 0, cleared: 0, skipped: 0, errored: 0, elapsedMs: 0,
    });
    expect((await downloadRepo.get('task-1'))?.updatedAt).toBe(afterFirst?.updatedAt);
  });

  it('产物文件丢失 → artifact-missing，仍不自动降级状态（交给用户重下）', async () => {
    await downloadRepo.save(task());
    mockStatSize(null);

    await downloadService.checkArtifactBytes();

    const row = await downloadRepo.get('task-1');
    expect(row?.status).toBe('completed');
    expect(row?.integrity?.reason).toBe('artifact-missing');
  });

  it('转封装交付竞态：产物读不到但路径已改写 → 让给下一轮，不写假丢失', async () => {
    const original = task({ remux: null, filePath: 'downloads/m1/m1-e1.ts' });
    await downloadRepo.save(original);
    vi.mocked(stat).mockImplementation(async () => {
      // 自检快照取的是 .ts，随后交付把成品换成 .mp4 并删掉源文件
      await downloadRepo.save({ ...original, filePath: 'downloads/m1/m1-e1.mp4' });
      return { exists: false, size: 0, mtime: null };
    });

    const report = await downloadService.checkArtifactBytes();

    expect({ ...report, elapsedMs: 0 }).toEqual({
      scanned: 1, detected: 0, cleared: 0, skipped: 1, errored: 0, elapsedMs: 0,
    });
    expect((await downloadRepo.get('task-1'))?.integrity).toBeUndefined();
  });

  it('Web 端拿不到原生 FS → filesystem 记录计入跳过，绝不判成丢失', async () => {
    native.isNative = false;
    await downloadRepo.save(task());

    const report = await downloadService.checkArtifactBytes();

    expect(stat).not.toHaveBeenCalled();
    expect(report).toMatchObject({ scanned: 1, detected: 0, skipped: 1, errored: 0 });
    expect((await downloadRepo.get('task-1'))?.integrity).toBeUndefined();
  });

  it('Web 端 blob 产物可测：短了判 suspect，blob 行不见判 artifact-missing', async () => {
    native.isNative = false;
    await downloadRepo.save(task({ sink: 'idb-blob', filePath: null, blobKey: 'blob-short' }));
    await downloadRepo.save(task({ id: 'task-2', episodeId: 'demo:m1:e2', sink: 'idb-blob', blobKey: 'blob-gone' }));
    await blobRepo.put({ key: 'blob-short', blob: new Blob(['x']), size: 2 * MB, mime: 'video/mp4', createdAt: NOW });

    const report = await downloadService.checkArtifactBytes();

    const short = await downloadRepo.get('task-1');
    const gone = await downloadRepo.get('task-2');
    expect(report).toMatchObject({ scanned: 2, detected: 2, cleared: 0, skipped: 0, errored: 0 });
    expect(short?.integrity?.reason).toBe('artifact-short');
    expect(gone?.integrity?.reason).toBe('artifact-missing');
  });

  it('记录自洽但只有兄弟一半大（D8 假完成）→ peer-outlier', async () => {
    // 4 集同作品：e1 只落库并落盘 4 MB，其余各 10 MB，单条永远自洽
    await downloadRepo.save(task({ id: 'e1', episodeNumber: 1, totalBytes: 3.5 * MB, downloadedBytes: 3.5 * MB }));
    for (const n of [2, 3, 4]) {
      const ep = `demo:m1:e${n}`;
      await downloadRepo.save(task({
        id: `e${n}`,
        episodeId: ep,
        episodeNumber: n,
        filePath: `downloads/m1/m1-e${n}.mp4`,
      }));
    }
    vi.mocked(stat).mockImplementation(async (path) => ({
      exists: true,
      size: path.includes('e1') ? 3.5 * MB : 10 * MB,
      mtime: NOW,
    }));

    const report = await downloadService.checkArtifactBytes();

    expect(report).toMatchObject({ scanned: 4, detected: 1, cleared: 3, errored: 0 });
    expect((await downloadRepo.get('e1'))?.integrity?.reason).toBe('peer-outlier');
  });

  it('在飞安全重下候选占用的旧产物 → 本轮跳过（否则半截文件被当成不完整）', async () => {
    await downloadRepo.save(task({ id: 'old' }));
    await downloadRepo.save(task({
      id: 'candidate',
      episodeId: 'demo:m1:e2',
      status: 'downloading',
      replacesTaskId: 'old',
      filePath: 'downloads/m1/candidate.ts.part',
    }));
    mockStatSize(null);

    const report = await downloadService.checkArtifactBytes();

    expect({ ...report, elapsedMs: 0 }).toEqual({
      scanned: 1, detected: 0, cleared: 0, skipped: 1, errored: 0, elapsedMs: 0,
    });
    expect(stat).not.toHaveBeenCalled();
    expect((await downloadRepo.get('old'))?.integrity).toBeUndefined();
  });

  it('量字节抛错（配额/权限）只跳过自己：计入 errored，其余任务照常且整体不抛', async () => {
    await downloadRepo.save(task({ id: 'boom', filePath: 'downloads/m1/boom.mp4' }));
    await downloadRepo.save(task({ id: 'fine', episodeId: 'demo:m1:e2', filePath: 'downloads/m1/fine.mp4' }));
    vi.mocked(stat).mockImplementation(async (path) => {
      if (path.includes('boom')) throw new AppError('E_STORAGE_QUOTA', 'quota');
      return { exists: true, size: 10 * MB, mtime: NOW };
    });
    const warnSpy = vi.spyOn(logger, 'warn');

    const report = await downloadService.checkArtifactBytes();

    expect(report).toMatchObject({ scanned: 2, detected: 0, errored: 1 });
    expect((await downloadRepo.get('boom'))?.integrity).toBeUndefined();
    expect((await downloadRepo.get('fine'))?.integrity?.state).toBe('ok');
    expect(warnSpy.mock.calls.some(([msg]) => msg === '下载字节自检跳过任务')).toBe(true);
    warnSpy.mockRestore();
  });

  it('检出与汇总都落到日志：日志页能回答「自检跑了几条、检出几条、耗时多久」', async () => {
    await downloadRepo.save(task());
    mockStatSize(1 * MB);
    const warnSpy = vi.spyOn(logger, 'warn');
    const infoSpy = vi.spyOn(logger, 'info');

    await downloadService.checkArtifactBytes();

    expect(warnSpy.mock.calls.some(([msg]) => msg === '下载字节自检')).toBe(true);
    const summary = infoSpy.mock.calls.find(([msg]) => msg === '下载字节自检')?.[1];
    expect(summary).toMatchObject({ scanned: 1, detected: 1, skipped: 0, errored: 0 });
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });
});
