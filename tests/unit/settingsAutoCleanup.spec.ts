import { beforeEach, describe, expect, it } from 'vitest';

import { BACKUP_KV_EXACT_KEYS, KV_EXACT_KEYS, KV_KEY_AUTO_CLEANUP_UNDO, KV_KEY_SETTINGS } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { defaultSettings, settingsService } from '@/services/settingsService';
import type { AppSettings } from '@/types';

import { resetAll } from './helpers';

/**
 * B6「看完自动清理」的设置面。
 *
 * 这一项会真的删本机文件，所以档位是离散的 0/3/7/30，越界值一律退回「关」而不是某个天数：
 * 手写备份 / 旧版本残留塞进来一个 `1`，不能让它开始按天删东西。同时钉住撤销台账的 kv 键
 * 已注册但不进备份白名单——那台机器上没有对应文件，搬过去只是把删除记录伪装成待办。
 */

async function persistAndRead(patch: Partial<AppSettings['download']>): Promise<number | undefined> {
  await settingsService.update({ download: patch });
  settingsService.__resetCache();
  return (await settingsService.get()).download.autoCleanupAfterDays;
}

describe('B6 看完自动清理设置', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('默认关闭，且不新增 kv 键（整份设置仍落在 app-settings 一行里）', async () => {
    expect(defaultSettings().download.autoCleanupAfterDays).toBe(0);

    const settings = await settingsService.get();
    expect(settings.download.autoCleanupAfterDays).toBe(0);
    const stored = await kvRepo.get<Record<string, unknown>>(KV_KEY_SETTINGS);
    expect((stored?.download as AppSettings['download'])?.autoCleanupAfterDays).toBe(0);
  });

  it.each([3, 7, 30] as const)('合法档位 %i 天写库后读回不变', async (days) => {
    expect(await persistAndRead({ autoCleanupAfterDays: days })).toBe(days);
  });

  it('越界与畸形值退回关闭：包括 1 天这种"看着合理但没开放"的档位', async () => {
    for (const value of [1, 2, 90, -3, 0.5, Number.NaN, Infinity, '7', null, undefined, {}]) {
      await settingsService.update({ download: { autoCleanupAfterDays: value as 0 } });
      settingsService.__resetCache();
      expect(await settingsService.get()).toHaveProperty(['download', 'autoCleanupAfterDays'], 0);
    }
  });

  it('关掉开关只影响后续扫描，不会连带删掉 7 天内的撤销记录（记录走自己的 kv 键）', async () => {
    await kvRepo.set(KV_KEY_AUTO_CLEANUP_UNDO, []);
    await settingsService.update({ download: { autoCleanupAfterDays: 0 } });

    expect(await kvRepo.get(KV_KEY_AUTO_CLEANUP_UNDO)).toEqual([]);
  });

  it('撤销台账键已登记，且刻意排除在备份白名单之外', () => {
    expect(KV_EXACT_KEYS).toContain(KV_KEY_AUTO_CLEANUP_UNDO);
    expect(BACKUP_KV_EXACT_KEYS).not.toContain(KV_KEY_AUTO_CLEANUP_UNDO);
  });
});
