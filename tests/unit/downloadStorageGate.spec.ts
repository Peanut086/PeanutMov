import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEMO_SOURCE_ID, seedDemoData } from '@/data/demo/demoSeed';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { downloadService } from '@/services/downloadService';
import { __resetHeadroom } from '@/services/storageHeadroom';
import { DOWNLOAD_MIN_FREE_BYTES } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import type { CreateDownloadInput } from '@/types';

import { resetAll } from './helpers';

/**
 * B2③ 接线证明：闸门必须挂在真实入口上
 *
 * 这一条是 B2 最容易做错的地方——`downloadPreflight` 里早就有空间判定，但那张判据
 * 谁都没调用（预检面板 `DownloadPreflightSheet` 已随 U7 删除，`downloadService`/`downloadStore`
 * 上的预检包装入口也在本轮清理里去掉），
 * 于是"代码写了"和"用户被拦"是两回事。所以这里不看单元，看 `downloadService.create`
 * 这条真路径（详情页 :1138 与播放页 :3048 的「下载全部」都汇到它）。
 *
 * 探测走生产实现：测试环境 `isNative()` 为 false，`getStorageInfo` 回退
 * `navigator.storage.estimate()` 的 `quota - usage`（`src/native/mediaToolPlugin.ts:124-131`），
 * 所以改 estimate 就能改可用空间，不需要 mock 掉整条链路。
 */

const GB = 1024 * 1024 * 1024;

// 环境级替换 `navigator.storage`，用例跑完还原（同进程其它用例不该看到桩）
const originalStorage = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');

function stubFreeBytes(freeBytes: number | null): void {
  const value = freeBytes === null ? {} : { estimate: async () => ({ quota: GB, usage: GB - freeBytes }) };
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    writable: true,
    value,
  });
}

function makeInput(overrides: Partial<CreateDownloadInput> = {}): CreateDownloadInput {
  return {
    sourceId: DEMO_SOURCE_ID,
    mediaId: 'demo:gate-m1',
    episodeId: 'demo:gate-m1:e1',
    episodeNumber: 1,
    title: '影片',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    format: 'mp4',
    ...overrides,
  };
}

describe('B2③ 低空间入队闸门接在真实入口上', () => {
  beforeEach(async () => {
    __resetHeadroom();
    await resetAll();
    await seedDemoData();
    vi.restoreAllMocks();
  });

  it('剩余低于 500MB：create 抛 E_STORAGE_QUOTA，一条任务都不落库', async () => {
    stubFreeBytes(120 * 1024 * 1024);
    const save = vi.spyOn(downloadRepo, 'save');

    const error = await downloadService.create(makeInput()).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('E_STORAGE_QUOTA');
    expect((error as AppError).message).toContain('存储空间不足');
    expect(save).not.toHaveBeenCalled();
    expect(await downloadRepo.listAll()).toHaveLength(0);
  });

  it('空间充足：照常入队（闸门不改变原行为）', async () => {
    stubFreeBytes(2 * GB);
    const { task, existed } = await downloadService.create(makeInput());
    expect(existed).toBe(false);
    expect(task.status).toBe('queued');
    expect(await downloadRepo.listAll()).toHaveLength(1);
  });

  it('查不到可用空间：放行，与预检"探测失败不误伤"同口径', async () => {
    stubFreeBytes(null);
    const { task } = await downloadService.create(makeInput());
    expect(task.id).toBeTruthy();
  });

  it('已存在的重复任务不受低空间影响（闸门在存在性检查之后）', async () => {
    stubFreeBytes(2 * GB);
    const input = makeInput();
    const first = await downloadService.create(input);

    __resetHeadroom();
    stubFreeBytes(10 * 1024 * 1024);
    const again = await downloadService.create(input);
    expect(again.existed).toBe(true);
    expect(again.task.id).toBe(first.task.id);
    expect(await downloadRepo.listAll()).toHaveLength(1);
  });

  it('批量入口同样被拦：整批不落库', async () => {
    stubFreeBytes(100 * 1024 * 1024);
    const inputs = [1, 2, 3].map((n) =>
      makeInput({
        mediaId: `demo:gate-m${n}`,
        episodeId: `demo:gate-m${n}:e1`,
        title: `影片 ${n}`,
      }),
    );

    const error = await downloadService.createMany(inputs).then(() => null, (e: unknown) => e);
    expect((error as AppError).code).toBe('E_STORAGE_QUOTA');
    expect(await downloadRepo.listAll()).toHaveLength(0);
  });

  it('闸门阈值就是常量表里那条（防止两处各写一个数）', async () => {
    stubFreeBytes(DOWNLOAD_MIN_FREE_BYTES);
    await expect(downloadService.create(makeInput())).resolves.toBeTruthy();

    // 换一集再试：同一集会被「已存在」早返回挡在前面，测不到阈值
    __resetHeadroom();
    stubFreeBytes(DOWNLOAD_MIN_FREE_BYTES - 1);
    await expect(
      downloadService.create(makeInput({ mediaId: 'demo:gate-m9', episodeId: 'demo:gate-m9:e1' })),
    ).rejects.toMatchObject({ code: 'E_STORAGE_QUOTA' });
  });
});

afterAll(() => {
  __resetHeadroom();
  if (originalStorage) Object.defineProperty(globalThis.navigator, 'storage', originalStorage);
});
