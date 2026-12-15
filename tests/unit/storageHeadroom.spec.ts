import { beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetHeadroom, assertEnqueueHeadroom, peekHeadroom, readHeadroom } from '@/services/storageHeadroom';
import { AppError } from '@/shared/errors';
import { DOWNLOAD_MIN_FREE_BYTES, STORAGE_HEADROOM_PROBE_TTL_MS } from '@/shared/constants';

/**
 * B2③：入队前可用空间闸门
 *
 * 缺陷：预检链（`downloadPreflight.summarizeStorage`）里的空间判定根本接不到真实入口——
 * 预检面板 `DownloadPreflightSheet` 已随 U7 删除，详情页/播放页的「下载全部」直连
 * `downloadService.createMany`，所以磁盘写到见底也不会有任何提示。
 *
 * 闸门口径：低于水位抛 `E_STORAGE_QUOTA`；探测不到空间时放行（不因读不到就误伤）；
 * TTL 内复用读数（批量 50 集只打一次原生磁盘查询）。
 */

const getStorageInfo = vi.fn();

vi.mock('@/native/mediaToolPlugin', () => ({
  getStorageInfo: () => getStorageInfo(),
}));

const MB = 1024 * 1024;

describe('B2③ 低空间入队闸门', () => {
  beforeEach(() => {
    // 模块级缓存（读数 + 在飞探测）必须逐例复位，否则上一条用例的读数会串进这一条
    __resetHeadroom();
    getStorageInfo.mockReset();
  });

  it('空间充足：放行并带出读数', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: 2048 * MB, totalBytes: 64 * 1024 * MB, appBytes: 0 });
    const view = await assertEnqueueHeadroom();
    expect(view).toMatchObject({ measured: true, enough: true, freeBytes: 2048 * MB });
    expect(peekHeadroom()).toMatchObject({ enough: true });
  });

  it('低于 500MB 水位：抛 E_STORAGE_QUOTA，文案带剩余与阈值', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: 120 * MB, totalBytes: 64 * 1024 * MB, appBytes: 0 });
    const error = await assertEnqueueHeadroom().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('E_STORAGE_QUOTA');
    // toast 只取 message，所以剩余量必须在 message 里，不能只在 detail
    expect(appError.message).toBe('存储空间不足（剩余 120 MB），已暂停加入下载');
    expect(appError.detail).toContain(`${Math.round(DOWNLOAD_MIN_FREE_BYTES / MB)} MB`);
    expect(appError.retryable).toBe(true);
  });

  it('阈值边界：正好等于水位算够', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: DOWNLOAD_MIN_FREE_BYTES, totalBytes: 0, appBytes: 0 });
    await expect(assertEnqueueHeadroom()).resolves.toMatchObject({ enough: true });
  });

  it('查不到可用空间：放行（measured=false），与预检同一口径', async () => {
    getStorageInfo.mockResolvedValue(null);
    const view = await assertEnqueueHeadroom();
    expect(view).toMatchObject({ measured: false, enough: true });
  });

  it('TTL 内复用读数：连续 50 次入队只探测一次', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: 1024 * MB, totalBytes: 0, appBytes: 0 });
    for (let i = 0; i < 50; i += 1) await assertEnqueueHeadroom();
    expect(getStorageInfo).toHaveBeenCalledTimes(1);
  });

  it('并发共用同一次探测', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: 1024 * MB, totalBytes: 0, appBytes: 0 });
    await Promise.all([readHeadroom(), readHeadroom(), readHeadroom()]);
    expect(getStorageInfo).toHaveBeenCalledTimes(1);
  });

  it('force 绕开缓存拿实况；TTL 过期后自动重探', async () => {
    vi.useFakeTimers();
    try {
      getStorageInfo.mockResolvedValue({ freeBytes: 1024 * MB, totalBytes: 0, appBytes: 0 });
      await readHeadroom();
      await readHeadroom({ force: true });
      expect(getStorageInfo).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(STORAGE_HEADROOM_PROBE_TTL_MS + 1);
      await readHeadroom();
      expect(getStorageInfo).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('自定义阈值：调用方可按需提高水位', async () => {
    getStorageInfo.mockResolvedValue({ freeBytes: 600 * MB, totalBytes: 0, appBytes: 0 });
    await expect(assertEnqueueHeadroom(2048 * MB)).rejects.toMatchObject({ code: 'E_STORAGE_QUOTA' });
  });
});
