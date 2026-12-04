/**
 * A4 已知边界的可见化：备份里内嵌凭据的计数与文案
 *
 * `redactSource` 只按**键名**剔除，够不到 `ext.initExt` 这类 JSON 字符串**内部**的
 * `"cookie":"…"`（真机 12-02 一份「不含凭据」的备份命中 8 处）。这段串必须原样下发给爬虫
 * （`SpiderAdapter` 侧 `JSON.parse(ext)`），清洗它风险大于收益，所以本轮只做一件事：
 * **把处数算准并摆到界面上**，让「不含凭据」这句话不再被理解成「干净」。
 *
 * 判定复用 `@/shared/redact` 的文本级口径（`countRedactedSpans`）：日志里会被打码的这里才算数。
 * 界面本身只有源码级接线断言（本文件末），渲染效果与文案真机未验。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { subscriptionRepo } from '@/db/repositories/subscriptionRepo';
import { scanBackupCredentials, scanExportCredentials, describeEmbeddedCredentials } from '@/services/backupService';
import { sourceService } from '@/services/sourceService';
import { countRedactedSpans } from '@/shared/redact';
import type { Source } from '@/types';

import { resetAll } from './helpers';

describe('countRedactedSpans 的计数口径', () => {
  it('空串与没有键值形态的文本都是 0', () => {
    expect(countRedactedSpans('')).toBe(0);
    expect(countRedactedSpans('{"quality":"auto","threadCount":4}')).toBe(0);
  });

  it('一处具名凭据算一处', () => {
    expect(countRedactedSpans('Cookie: __pus=aaa111bbb222')).toBe(1);
    expect(countRedactedSpans('https://x.example.com/api?token=ABCDEFGHIJKLMNOP')).toBe(1);
  });

  it('cookie 值区里的两对算两处（值逐个打码，不是整段一次）', () => {
    expect(countRedactedSpans('Cookie: __pus=aaa111bbb222; __puus=ccc333ddd444')).toBe(2);
  });

  it('已经打码过的文本不再计数（幂等，避免重复导出把数字越算越大）', () => {
    expect(countRedactedSpans('token=***')).toBe(0);
    expect(countRedactedSpans('Cookie: __pus=***')).toBe(0);
  });
});

/** 造一条只关心 ext/baseUrl 的源（其余字段对本用例无意义） */
function sourceLike(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-1',
    key: 'k1',
    name: '夸克网盘',
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: 'https://pan.quark.cn',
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
    ...overrides,
  } as Source;
}

describe('scanBackupCredentials', () => {
  it('initExt 字符串内部的 cookie 会被计入（键名脱敏够不到的那一类）', () => {
    const scan = scanBackupCredentials({
      sources: [sourceLike({ ext: { initExt: '{"cookie":"__pus=aaa111bbb222ccc"}' } })],
      subscriptions: [],
    });
    expect(scan.spans).toBeGreaterThanOrEqual(1);
    expect(scan.names).toEqual(['夸克网盘']);
  });

  it('嵌套对象与数组里的字符串同样被扫到', () => {
    const scan = scanBackupCredentials({
      sources: [sourceLike({ name: '源A', ext: { nested: { deep: ['ok', 'token=ABCDEFGHIJKLMNOP'] } } })],
      subscriptions: [],
    });
    expect(scan.spans).toBe(1);
  });

  it('源地址上带的 token 也算（baseUrl 没走 query 脱敏）', () => {
    const scan = scanBackupCredentials({
      sources: [sourceLike({ name: '源B', baseUrl: 'https://x.example.com/?access_key=abcdef123456' })],
      subscriptions: [],
    });
    expect(scan.spans).toBe(1);
  });

  it('干净的源一处都不计，且 names 为空', () => {
    const scan = scanBackupCredentials({
      sources: [sourceLike({ ext: { initExt: '{"quality":"auto","threadCount":4}', parse: 'json' } })],
      subscriptions: [],
    });
    expect(scan).toEqual({ spans: 0, names: [] });
  });

  it('订阅地址里的凭据计入订阅条目名', () => {
    const scan = scanBackupCredentials({
      sources: [],
      subscriptions: [{ name: '我的订阅', key: 'sub-1', url: 'https://u.example.com/v.php?token=ABCDEFGH1234567' }],
    });
    expect(scan.spans).toBe(1);
    expect(scan.names).toEqual(['我的订阅']);
  });

  it('跨条目累加处数，但举例最多列 3 条', () => {
    const sources = ['a', 'b', 'c', 'd', 'e'].map((tag) =>
      sourceLike({ id: `s-${tag}`, name: `源-${tag}`, ext: { initExt: 'token=ABCDEFGHIJKLMNOP' } }),
    );
    const scan = scanBackupCredentials({ sources, subscriptions: [] });
    expect(scan.spans).toBe(5);
    expect(scan.names).toEqual(['源-a', '源-b', '源-c']);
  });
});

describe('scanExportCredentials 数的是「真正会离开的那份」', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('ext 顶层 cookie 已被 redactSource 剔除，不计入；initExt 内部的计入', async () => {
    await sourceService.create({
      key: 'k',
      name: '夸克',
      type: 'alist',
      baseUrl: 'https://pan.quark.cn',
      ext: { cookie: '__pus=aaa111bbb222ccc', initExt: '{"cookie":"__puus=ddd333eee444fff"}' },
    });
    const scan = await scanExportCredentials();
    // 顶层那份不算（导出时它已被按键名剔除），字符串内部那处算
    expect(scan.spans).toBe(countRedactedSpans('{"cookie":"__puus=ddd333eee444fff"}'));
    expect(scan.spans).toBeGreaterThanOrEqual(1);
    expect(scan.names).toEqual(['夸克']);
  });

  it('库里没有内嵌凭据时返回 0 处（界面据此不出提示）', async () => {
    await sourceService.create({
      key: 'k',
      name: '干净源',
      type: 'alist',
      baseUrl: 'https://alist.example.com',
      ext: { initExt: '{"token":"***"}' },
    });
    await subscriptionRepo.save({
      id: 'sub-1',
      key: 'https://sub.example.com/1.json',
      url: 'https://sub.example.com/1.json',
      fileName: null,
      name: '订阅',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    expect(await scanExportCredentials()).toEqual({ spans: 0, names: [] });
  });
});

describe('describeEmbeddedCredentials', () => {
  it('没有命中（含 null）回 null，让界面直接不渲染', () => {
    expect(describeEmbeddedCredentials(null)).toBeNull();
    expect(describeEmbeddedCredentials({ spans: 0, names: [] })).toBeNull();
  });

  it('有命中时把处数与举例条目名写进同一句话', () => {
    const text = describeEmbeddedCredentials({ spans: 8, names: ['夸克', 'UC'] });
    expect(text).toContain('8 处');
    expect(text).toContain('夸克、UC');
    expect(text).toContain('未勾选也会明文写入备份');
  });
});

/**
 * 界面接线守卫
 *
 * 只锁「这句话接到了页面上、条件写对」，不锁渲染结果：备份页挂载要拉起 WebDAV 配置、
 * 定时调度与加密密钥一整套副作用，为一条提示文案搭那套桩不值。真机上的观感与文案换行
 * 记在本轮「未验」里。
 */
describe('界面接线（源码级守卫）', () => {
  const backupView = readFileSync(join(process.cwd(), 'src/views/BackupView.vue'), 'utf8');
  const netdiskView = readFileSync(join(process.cwd(), 'src/views/NetdiskSettingsView.vue'), 'utf8');

  it('导出区块渲染提示，并且勾选「包含凭据」时不叠这句', () => {
    expect(backupView).toContain('<p v-if="exportNotice" class="backup-notice" role="note">{{ exportNotice }}</p>');
    expect(backupView).toMatch(/const exportNotice = computed\([\s\S]{0,220}if \(includeCredentials\.value\) return null;/);
  });

  it('导入预览按已解析备份现算，并写出处数', () => {
    expect(backupView).toContain('scanBackupCredentials({ sources: backup.sources, subscriptions: backup.subscriptions ?? [] })');
    expect(backupView).toContain('v-if="importCredScan && importCredScan.spans > 0"');
    expect(backupView).toContain('内嵌凭据 {{ importCredScan.spans }} 处');
  });

  it('进页面算一次，源变更后重算，卸载时退订', () => {
    expect(backupView).toMatch(/onMounted\([\s\S]*?void refreshCredentialScan\(\);/);
    expect(backupView).toContain("appEvents.on('sources:changed', () => {");
    expect(backupView).toMatch(/onUnmounted\([\s\S]*?unsubscribeSources\?\.\(\);/);
  });

  it('网盘账号页说明里点明 initExt 内嵌 cookie 会随备份带出', () => {
    expect(netdiskView).toContain('initExt');
    expect(netdiskView).toContain('备份页会标出处数');
  });
});
