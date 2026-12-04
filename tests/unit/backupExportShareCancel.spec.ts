/**
 * A6②：写盘成功 + 分享被取消 ≠ 导出失败
 *
 * 真机 12-03 现场：用户在系统分享面板按 BACK，`Share.share` 抛错，落进与 `writeTextFile`
 * 共用的同一个 `try`，于是 `logger.warn('备份导出到文件失败')` 命中 3 次，界面弹红条失败 toast，
 * 而 `backup/peanutmov-backup-*.json` 其实已经写成功——用户以为没导出，实际文件就在设备上。
 * 反向也要守住：写盘本身失败必须照旧抛，不能被这次拆分咽成"成功"。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/platform', () => ({ isNative: () => true }));

const fs = vi.hoisted(() => ({
  writeTextFile: vi.fn<(path: string, data: string) => Promise<void>>(),
  toShareUrl: vi.fn<(path: string) => Promise<string>>(async (path) => `file:///data/user/0/com.qoder.cinema/files/${path}`),
}));
vi.mock('@/native/fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/native/fs')>()),
  writeTextFile: fs.writeTextFile,
  toShareUrl: fs.toShareUrl,
}));

const share = vi.hoisted(() => ({ share: vi.fn<(opts: unknown) => Promise<unknown>>() }));
vi.mock('@capacitor/share', () => ({ Share: { share: share.share } }));

const log = vi.hoisted(() => ({ warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock('@/shared/logger', () => ({ logger: log }));

import { sourceRepo } from '@/db/repositories/sourceRepo';
import { backupService } from '@/services/backupService';
import { AppError } from '@/shared/errors';

import { resetAll } from './helpers';

const CANCEL = Object.assign(new Error('Share cancelled'), { code: 'user_cancelled' });

beforeEach(async () => {
  vi.resetAllMocks();
  fs.toShareUrl.mockImplementation(async (path: string) => `file:///data/user/0/com.qoder.cinema/files/${path}`);
  fs.writeTextFile.mockResolvedValue(undefined);
  share.share.mockResolvedValue({});
  log.warn.mockImplementation(() => undefined);
  log.debug.mockImplementation(() => undefined);
  await resetAll();
  await sourceRepo.save({
    id: 's-share',
    key: 's-share',
    name: '分享用源',
    type: 'x',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://example.com/api',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  } as never);
});

describe('备份导出的两条出口', () => {
  it('分享被取消时照样算导出成功：文件路径回给调用方，且不记「导出到文件失败」', async () => {
    share.share.mockRejectedValueOnce(CANCEL);

    const result = await backupService.exportToFile({ includeCredentials: false });

    expect(result.path).toMatch(/^backup\/peanutmov-backup-.*\.json$/);
    expect(fs.writeTextFile).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalledWith('备份导出到文件失败', expect.anything());
  });

  it('写盘失败仍是真实故障：抛 AppError 并留一条 W 级', async () => {
    fs.writeTextFile.mockRejectedValueOnce(new AppError('E_STORAGE_QUOTA', '空间不足'));

    await expect(backupService.exportToFile({ includeCredentials: false })).rejects.toBeInstanceOf(AppError);
    expect(share.share).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith('备份导出到文件失败', expect.anything());
  });
});
