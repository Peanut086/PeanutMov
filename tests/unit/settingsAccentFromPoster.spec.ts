/**
 * X8 开关的落库面：`settingsService` 的 sanitize 是唯一清洗口
 *
 * 这一格决定的是「整站配色跟不跟海报走」，所以宁可漏开不可误开：
 * 老库里没有这一格、手改备份塞进一个 `'true'` 或 `1`，读出来都必须是关。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { settingsService } from '@/services/settingsService';
import { KV_KEY_SETTINGS } from '@/shared/constants';
import type { AppSettings } from '@/types';

import { resetAll } from './helpers';

beforeEach(async () => {
  await resetAll();
});

describe('全局强调色开关（settingsService）', () => {
  it('默认关：新装与升到本版的老用户都不该被换掉身份色', async () => {
    expect((await settingsService.get()).accentFromPoster).toBe(false);
  });

  it('开与关都写得进读得出，不会被别的字段带歪', async () => {
    await settingsService.update({ accentFromPoster: true });
    expect((await settingsService.get()).accentFromPoster).toBe(true);

    await settingsService.update({ accentFromPoster: false });
    expect((await settingsService.get()).accentFromPoster).toBe(false);
  });

  it('库里没有这一格的旧配置读出来是关，不是 undefined', async () => {
    const base = await settingsService.get();
    const legacy = { ...base } as AppSettings;
    delete legacy.accentFromPoster;
    await kvRepo.set(KV_KEY_SETTINGS, legacy);
    settingsService.__resetCache();

    expect((await settingsService.get()).accentFromPoster).toBe(false);
  });

  it('非布尔的残值一律按关处理：只有显式 true 才允许改全站配色', async () => {
    const base = await settingsService.get();
    for (const junk of ['true', 1, {}, 'yes']) {
      await kvRepo.set(KV_KEY_SETTINGS, { ...base, accentFromPoster: junk });
      settingsService.__resetCache();
      expect((await settingsService.get()).accentFromPoster, String(junk)).toBe(false);
    }
  });
});
