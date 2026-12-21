/**
 * 脱敏名单单一出处守卫（「第五套」收口，2026-12-21）
 *
 * A7③（12-01）把四套名单收进 `@/shared/redact`，第五套留在 `url.ts` 的行内正则与 `logger.ts`
 * 的对象键判断里，理由是那两个文件「SCF 冻结、PKG-B 只读」——那是《开发任务拆分》为两包并行
 * 定的分工，不是技术限制。代价同前四套一样：同一条 `?cookie=` 在日志文本里算凭据、在 URL
 * 参数表里不算，`{ sign: '…' }` 从 `logger` 原样出门。12-21 把它们并到
 * `@/shared/credentialKeys`，本文件钉的就是**以后不许再散回去**：
 *
 * 1. **每个动作只认一份名单**：`redactUrl` 的无条件段、`logger.sanitize` 与 `logBus.serialize`
 *    的对象键判断，都必须来自 `credentialKeys`，函数体里不许再写名字表；`redact.ts` 只消费
 *    不转口，同一个名单不许留着两个可 import 的名字。
 * 2. **同一条正则只有一处定义**：名单字面量在 `src/**` 里出现且仅出现一次。
 * 3. **三份名单的差异是契约不是漂移**：备份删项 / 日志打码 / URL 打值各自认哪些键名，逐条对账。
 *    这条最容易被「顺手统一」破坏——把 `key` 并进备份名单会删掉正常配置键，把 `signature`
 *    并进 URL 表会把采集站的普通序号盖掉，两边都有用例说明为什么不能并。
 *
 * 每条扫描都配正控制（人造违规必须被抓到），防止正则退化成永真断言。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isSensitiveObjectKey, SENSITIVE_META_KEY, URL_SECRET_PARAM } from '@/shared/credentialKeys';
import { redactUrl } from '@/shared/url';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

const KEYS = read('src', 'shared', 'credentialKeys.ts');
const URL = read('src', 'shared', 'url.ts');
const LOGGER = read('src', 'shared', 'logger.ts');
const LOG_BUS = read('src', 'shared', 'logBus.ts');
const REDACT = read('src', 'shared', 'redact.ts');

/** 摘掉块注释：文档里引用的反例（「不能再写 `(?:token|password|…)`」）不该被当违规 */
function stripBlocks(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** `redactUrl` 的函数体（从签名到下一个顶层 `export`） */
function redactUrlBody(): string {
  const start = URL.indexOf('export function redactUrl');
  expect(start).toBeGreaterThan(-1);
  const rest = URL.slice(start);
  const end = rest.indexOf('\nexport ', 1);
  return end < 0 ? rest : rest.slice(0, end);
}

function srcFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry)) out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out;
}

describe('名单只有一个出处', () => {
  it('`redactUrl` 的无条件段用共享名单，函数体里没有第二份名字表', () => {
    const body = stripBlocks(redactUrlBody());
    expect(body).toContain('URL_SECRET_PARAM');
    expect(URL).toContain("from '@/shared/credentialKeys'");
    // 正控制：把行内名单塞回函数体必须被抓到（这就是 12-21 之前的样子）
    const mutated = body.replace(
      'URL_SECRET_PARAM',
      '/([?&](?:token|api_key|apikey|password|pwd|pw|auth|sign|key)=)[^&#]*/gi',
    );
    expect(/token\|/.test(stripBlocks(mutated))).toBe(true);
    expect(/token\|/.test(stripBlocks(body))).toBe(false);
  });

  it('`logger` 与 `logBus` 的对象键判断都走同一个谓词', () => {
    expect(LOGGER).toContain("import { isSensitiveObjectKey } from '@/shared/credentialKeys'");
    expect(LOGGER).toContain('isSensitiveObjectKey(k)');
    expect(LOG_BUS).toContain('isSensitiveObjectKey(k)');
    // 正控制：行内那份旧名单（少了 sign/secret 一族）必须能被判为违规
    for (const [name, text] of [
      ['logger', LOGGER],
      ['logBus', LOG_BUS],
    ] as const) {
      expect(/\/token\|password\|pwd\|authorization\|cookie/.test(stripBlocks(text)), name).toBe(
        false,
      );
    }
    // 名单只有 `credentialKeys` 一个可 import 的出处：`redact.ts` 只消费，不再转口导出
    expect(REDACT).toContain("import { SENSITIVE_META_KEY } from '@/shared/credentialKeys';");
    const reExport = /^export\s*\{[^}]*SENSITIVE_META_KEY[^}]*\}/m;
    const redefine = /^export const SENSITIVE_META_KEY/m;
    expect(reExport.test(REDACT)).toBe(false);
    expect(redefine.test(REDACT)).toBe(false);
    expect(REDACT).not.toContain('/authorization|cookie|token');
    // 正控制：转口（本次删掉的样子）与就地重定义都必须被抓到
    expect(reExport.test('export { SENSITIVE_META_KEY };')).toBe(true);
    expect(reExport.test('export {\n  redactHeaders,\n  SENSITIVE_META_KEY,\n};')).toBe(true);
    expect(redefine.test('export const SENSITIVE_META_KEY = /a|b/;')).toBe(true);
  });

  it('名单字面量在全仓只出现一次', () => {
    // 递归扫描自己也得能被证伪：曾经这里传了相对目录，扫描静默空跑，断言却「通过」了
    const files = srcFiles(join(ROOT, 'src'));
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/shared/credentialKeys.ts');
    const holders = files.filter((rel) =>
      readFileSync(join(ROOT, rel), 'utf8').includes('/authorization|cookie|token'),
    );
    expect(holders).toEqual(['src/shared/credentialKeys.ts']);
    // 正控制：扫描真的能抓到定义（把断言换成两条就红）
    expect(KEYS.match(/\/authorization\|cookie\|token/g)).toHaveLength(1);
    expect(URL_SECRET_PARAM.source.includes('cookie')).toBe(true);
  });
});

describe('三份名单的差异是契约（逐条对账）', () => {
  /** URL 侧只问「无条件打值」：值给 `1` 就不可能命中形状门控 */
  const urlMasks = (name: string): boolean =>
    redactUrl(`https://a.com/p/d?${name}=1`) !== `https://a.com/p/d?${name}=1`;

  it('备份删项 / 日志打码：只有 `pwd` 一条不同', () => {
    const keys = [
      'token',
      'accessToken',
      'cookie',
      'apiKey',
      'api-key',
      'secret',
      'password',
      'passwd',
      'authorization',
      'sign',
      'signature',
      'X-Signature-Algorithm',
      'msign',
      'qsign',
      'auth_key',
      'access_key',
      'accesskey',
      'pwd',
    ];
    const metaOnly = keys.filter((k) => SENSITIVE_META_KEY.test(k));
    const objectOnly = keys.filter((k) => isSensitiveObjectKey(k));
    expect([...objectOnly].sort()).toEqual([...metaOnly, 'pwd'].sort());
    expect([...metaOnly].sort()).toEqual(keys.filter((k) => k !== 'pwd').sort());
    // 正控制：备份侧确实不认 `pwd`（网盘源常拿它当内容标识，删项会让恢复出来的源少必要参数）
    expect(SENSITIVE_META_KEY.test('pwd')).toBe(false);
    expect(isSensitiveObjectKey('pwd')).toBe(true);
  });

  it('不该被牵连的键名，一条都不许并进来', () => {
    for (const key of ['User-Agent', 'Accept', 'design', 'assigned', 'signal', 'id', 'keyword']) {
      expect(SENSITIVE_META_KEY.test(key), key).toBe(false);
      expect(isSensitiveObjectKey(key), key).toBe(false);
      expect(urlMasks(key), key).toBe(false);
    }
  });

  it('URL 无条件段：精确名命中，近名与序号不命中', () => {
    for (const name of [
      'token',
      'api_key',
      'apikey',
      'API_KEY',
      'password',
      'passwd',
      'pwd',
      'pw',
      'auth',
      'authorization',
      'cookie',
      'secret',
      'sign',
      'key',
    ]) {
      expect(urlMasks(name), name).toBe(true);
    }
    // 走形状门控的（值不是签名样子就留着）：本表不收，否则采集站的普通序号会被盖掉
    for (const name of ['signature', 'sig', 'wsSecret', 'auth_key', 'access_key', 'cookies']) {
      expect(urlMasks(name), name).toBe(false);
    }
  });

  it('并表补上的四条确实生效（改前 `?cookie=` 连门控都够不到）', () => {
    expect(redactUrl('https://a.com/p/d?cookie=__pus=abcdef')).toBe('https://a.com/p/d?cookie=***');
    expect(redactUrl('https://a.com/p/d?secret=abcd')).toBe('https://a.com/p/d?secret=***');
    expect(redactUrl('https://a.com/p/d?authorization=abcd')).toBe(
      'https://a.com/p/d?authorization=***',
    );
    expect(redactUrl('https://a.com/p/d?passwd=abcd')).toBe('https://a.com/p/d?passwd=***');
  });
});
