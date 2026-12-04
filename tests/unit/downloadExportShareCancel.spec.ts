/**
 * 下载产物分享的三条边界（A6③：`exportFile` 从"零调用点"变成看得见的入口之后，这些行为就得站得住）
 *
 * 1. 用户在系统分享面板按返回是常态（备份那侧同形态缺陷 12-03 现场命中 3 次），
 *    插件回 `reject("Share canceled")`（SharePlugin.java:58-61）。取消不是失败：
 *    函数得正常返回，否则入口第一次被点就弹一句「操作失败」。
 * 2. 真失败（并发分享被拒、插件不可用）必须原样抛出——吞掉就等于把坏文件说成已导出。
 * 3. 文件不在/为空时先拦下，不能把一条指向空文件的 intent 递给系统。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadRepo } from '@/db/repositories/downloadRepo';
import { downloadService } from '@/services/downloadService';
import type { DownloadTask } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({
  native: true,
  stat: vi.fn(),
  toShareUrl: vi.fn(),
  share: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/shared/platform', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/shared/platform')>();
  return { ...mod, isNative: () => h.native };
});
vi.mock('@/native/fs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/native/fs')>();
  return { ...mod, stat: h.stat, toShareUrl: h.toShareUrl };
});
vi.mock('@capacitor/share', () => ({ Share: { share: h.share } }));
vi.mock('@/shared/logger', () => ({
  logger: { debug: h.debug, info: vi.fn(), warn: h.warn, error: vi.fn() },
}));

const NOW = 1_700_000_000_000;

function makeTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 1_000,
    downloadedBytes: 1_000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/task-1.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
  h.native = true;
  h.stat.mockResolvedValue({ exists: true, size: 1_000 });
  h.toShareUrl.mockResolvedValue('file:///data/user/0/com.qoder.cinema/files/downloads/task-1.mp4');
  h.share.mockResolvedValue({ activityType: 'com.estrongs.android.pop' });
});

describe('exportFile 的原生分享通道', () => {
  it('给系统面板的是 file:// 绝对地址，不是 WebView 虚拟主机', async () => {
    await downloadRepo.save(makeTask());

    await expect(downloadService.exportFile('task-1')).resolves.toBeUndefined();

    expect(h.share).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'file:///data/user/0/com.qoder.cinema/files/downloads/task-1.mp4' }),
    );
    expect(JSON.stringify(h.share.mock.calls)).not.toContain('_capacitor_file_');
  });

  it('按返回取消分享算正常返回，不记 W 级日志', async () => {
    await downloadRepo.save(makeTask());
    h.share.mockRejectedValueOnce(Object.assign(new Error('Share canceled'), { code: 0 }));

    await expect(downloadService.exportFile('task-1')).resolves.toBeUndefined();

    expect(h.warn).not.toHaveBeenCalled();
    expect(h.debug).toHaveBeenCalledWith('用户取消分享', expect.anything());
  });

  it('真失败原样抛出：并发分享被拒不能被说成已导出', async () => {
    await downloadRepo.save(makeTask());
    h.share.mockRejectedValueOnce(new Error("Can't share while sharing is in progress"));

    await expect(downloadService.exportFile('task-1')).rejects.toThrow('in progress');
  });

  it('文件缺失或为空时不发起分享', async () => {
    await downloadRepo.save(makeTask({ id: 'ghost' }));
    h.stat.mockResolvedValueOnce({ exists: false, size: 0 });

    await expect(downloadService.exportFile('ghost')).rejects.toMatchObject({ code: 'E_FILE_MISSING' });
    expect(h.share).not.toHaveBeenCalled();

    await downloadRepo.save(makeTask({ id: 'zero', filePath: 'downloads/zero.mp4' }));
    h.stat.mockResolvedValueOnce({ exists: true, size: 0 });
    await expect(downloadService.exportFile('zero')).rejects.toMatchObject({ code: 'E_FILE_MISSING' });
    expect(h.share).not.toHaveBeenCalled();
  });

  it('未完成的任务直接拒绝，不去碰磁盘', async () => {
    await downloadRepo.save(makeTask({ id: 'half', status: 'paused' }));

    await expect(downloadService.exportFile('half')).rejects.toMatchObject({ code: 'E_FILE_MISSING' });
    expect(h.stat).not.toHaveBeenCalled();
  });
});
