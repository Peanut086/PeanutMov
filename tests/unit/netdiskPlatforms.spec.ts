import { describe, expect, it } from 'vitest';
import type { Source } from '@/types';

import {
  COOKIE_ONLY_CAPABILITY_NOTE,
  NETDISK_PLATFORMS,
  getAllPlatforms,
  getPlatform,
  isNetdiskSource,
  requiresNetdiskCookie,
  supportsAccountApi,
  type NetdiskPlatform,
} from '@/services/netdiskPlatforms';

/**
 * OPT-05 / EXT-02：网盘能力声明收敛（决策 Q-03=A）
 *
 * 结论口径：
 * - 夸克保留账号 + 会员 API（`full-api`）
 * - UC / 123 / 天翼 / 阿里 只做 Cookie 直填（`cookie-only`），账号能力未验证
 * - 声明必须与真实 API 字段一致，禁止再出现「列了平台但没有能力说明」的漂移
 */

const COOKIE_ONLY_KEYS = ['uc', '123', 'tianyi', 'ali', 'baidu', 'xunlei', 'guangya'] as const;

function platformOf(key: string): NetdiskPlatform {
  const platform = getPlatform(key);
  expect(platform, `平台 ${key} 必须存在`).toBeDefined();
  return platform as NetdiskPlatform;
}

describe('netdiskPlatforms 能力分级（OPT-05）', () => {
  it('平台清单保持 8 个，key 与配置自洽', () => {
    const platforms = getAllPlatforms();
    expect(platforms).toHaveLength(8);
    expect(platforms.map(p => p.key).sort()).toEqual(
      ['123', 'ali', 'baidu', 'guangya', 'quark', 'tianyi', 'uc', 'xunlei'],
    );
    expect(platforms.map(p => p.key)).toEqual(
      ['quark', 'uc', '123', 'tianyi', 'ali', 'baidu', 'xunlei', 'guangya'],
    );
    for (const platform of platforms) {
      expect(NETDISK_PLATFORMS[platform.key]).toBe(platform);
      expect(platform.name.length).toBeGreaterThan(0);
      expect(platform.loginUrl.startsWith('https://')).toBe(true);
      expect(platform.cookieFile.endsWith('.txt')).toBe(true);
      expect(platform.cookieDomains.length).toBeGreaterThan(0);
    }
  });

  it('Cookie 文件名与 TVBox Spider 契约一致', () => {
    expect(platformOf('quark').cookieFile).toBe('quark_cookie.txt');
    expect(platformOf('uc').cookieFile).toBe('uc_cookie.txt');
    expect(platformOf('123').cookieFile).toBe('cloud123.txt');
    expect(platformOf('tianyi').cookieFile).toBe('cloud189.txt');
    expect(platformOf('ali').cookieFile).toBe('aliyun.txt');
    expect(platformOf('baidu').cookieFile).toBe('baidu.txt');
    expect(platformOf('xunlei').cookieFile).toBe('xunlei.txt');
    expect(platformOf('guangya').cookieFile).toBe('guangya.txt');
  });

  it('仅夸克声明 full-api 且具备账号/会员 API', () => {
    const quark = platformOf('quark');
    expect(quark.capabilityLevel).toBe('full-api');
    expect(quark.memberApi).toBeTruthy();
    expect(quark.accountApi).toBeTruthy();
    expect(supportsAccountApi(quark)).toBe(true);

    const fullApiPlatforms = getAllPlatforms().filter(p => p.capabilityLevel === 'full-api');
    expect(fullApiPlatforms.map(p => p.key)).toEqual(['quark']);
  });

  it('7 个非夸克平台声明 cookie-only，并携带统一能力说明', () => {
    for (const key of COOKIE_ONLY_KEYS) {
      const platform = platformOf(key);
      expect(platform.capabilityLevel).toBe('cookie-only');
      expect(platform.capabilityNote).toBe(COOKIE_ONLY_CAPABILITY_NOTE);
      expect(supportsAccountApi(platform)).toBe(false);
    }
    expect(COOKIE_ONLY_CAPABILITY_NOTE).toBe('Cookie 直填、账号能力未验证');
  });

  it('cookie-only 平台不携带任何账号 API 字段（不承诺未实现能力）', () => {
    for (const key of COOKIE_ONLY_KEYS) {
      const platform = platformOf(key);
      expect(platform.memberApi).toBeUndefined();
      expect(platform.accountApi).toBeUndefined();
    }
  });

  it('能力等级与 API 声明一致：声明漂移即失败', () => {
    for (const platform of getAllPlatforms()) {
      const hasAccountApi = Boolean(platform.accountApi);
      const hasMemberApi = Boolean(platform.memberApi);
      if (platform.capabilityLevel === 'full-api') {
        expect(hasAccountApi, `${platform.key} 声明 full-api 但缺 accountApi`).toBe(true);
        expect(hasMemberApi, `${platform.key} 声明 full-api 但缺 memberApi`).toBe(true);
        expect(platform.capabilityNote, `${platform.key} 为 full-api，不应带限能说明`).toBeUndefined();
      } else {
        expect(hasAccountApi, `${platform.key} 声明 cookie-only 却带 accountApi`).toBe(false);
        expect(hasMemberApi, `${platform.key} 声明 cookie-only 却带 memberApi`).toBe(false);
        expect(platform.capabilityNote, `${platform.key} 缺失能力说明`).toBeTruthy();
      }
    }
  });
});

describe('netdiskPlatforms 源识别', () => {
  const source = (name: string, baseUrl: string): Source => ({ name, baseUrl } as Source);

  it.each([
    ['百度', 'csp_PanBaidu'],
    ['迅雷', 'csp_PanXunlei'],
    ['光鸭', 'csp_PanGuangya'],
  ])('识别新增网盘源 %s', (name, api) => {
    const value = source(name, `https://example.com/${api}`);
    expect(requiresNetdiskCookie(value)).toBe(true);
    expect(isNetdiskSource(value)).toBe(true);
  });

  it('不会把普通百度搜索源识别成网盘源', () => {
    const value = source('百度搜索', 'https://www.baidu.com');
    expect(requiresNetdiskCookie(value)).toBe(false);
  });
});
