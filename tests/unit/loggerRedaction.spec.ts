/**
 * `logger` 出口的对象键脱敏（脱敏第五套收口，2026-12-21）
 *
 * 这一层此前没有用例：`sanitize` 里那条行内名单（`token|password|pwd|authorization|cookie|api_?key`）
 * 只在 `tests/unit/logBus.spec.ts` 间接出现过一次 `password`。名单并到 `@/shared/credentialKeys`
 * 之后，`sign` 与 `secret` 这两类爬虫调试里真会带的键必须也被盖住，
 * 而 `design` / `keyword` 这类近名键的值还得留着——两头都钉，才算真的换了口径而不是换了个写法。
 */
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { logger } from '@/shared/logger';

type ConsoleSpy = MockInstance<typeof console.info>;

const spies: ConsoleSpy[] = [];

function spyConsole(level: 'debug' | 'info' | 'warn' | 'error'): ConsoleSpy {
  const spy = vi.spyOn(console, level) as ConsoleSpy;
  spy.mockImplementation(() => {});
  spies.push(spy);
  return spy;
}

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

/** 把 console 收到的所有参数拼成一段可 grep 的文本（logger 会先 JSON 化结构化字段） */
function emitted(spy: ConsoleSpy): string {
  return spy.mock.calls.map((call) => call.map((a) => String(a)).join(' ')).join('\n');
}

describe('logger 出口的对象键与字符串', () => {
  it('凭据名命中即整值打码，键名保留', () => {
    const spy = spyConsole('info');
    logger.info('请求头', {
      token: 'abc123def456',
      sign: 'DEADBEEF1234',
      secret: 'shhh0123456789',
      pwd: 'x1',
      authorization: 'Bearer aaaa.bbbb.cccc',
    });
    const text = emitted(spy);
    for (const secret of [
      'abc123def456',
      'DEADBEEF1234',
      'shhh0123456789',
      'Bearer aaaa.bbbb.cccc',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain('"pwd":"***"');
    // 键名必须留着：全抹掉就看不出被挡的是哪一格，排障等于重来
    for (const key of ['token', 'sign', 'secret', 'pwd', 'authorization']) {
      expect(text).toContain(`"${key}"`);
    }
  });

  it('近名键不误伤（`design` / `keyword` 的值还有定位价值）', () => {
    const spy = spyConsole('info');
    logger.info('查询', { design: 'flat', keyword: '士兵突击', assigned: 7, signal: 'high' });
    const text = emitted(spy);
    expect(text).toContain('flat');
    expect(text).toContain('士兵突击');
    expect(text).toContain('high');
    // 正控制：同一份 payload 把键换成真凭据名，值就必须消失
    const spy2 = spyConsole('info');
    logger.info('查询', { signature: 'DEADBEEF1234' });
    expect(emitted(spy2)).not.toContain('DEADBEEF1234');
  });

  it('字符串参数仍按 URL 名单打值（并表后 `?cookie=` 也算）', () => {
    const spy = spyConsole('warn');
    logger.warn(
      '直链',
      'https://a.com/p/d.m3u8?cookie=__pus=abcdef&auth_key=1794912583-a-b-c&x=1',
    );
    const text = emitted(spy);
    expect(text).not.toContain('__pus=abcdef');
    expect(text).toContain('?cookie=***');
    expect(text).toContain('auth_key=***');
    expect(text).toContain('&x=1');
  });

  it('嵌套对象与数组逐层同口径，超过深度上限才截断', () => {
    const spy = spyConsole('error');
    logger.error('链路', { headers: [{ Cookie: '__pus=abcdef' }], deep: { a: { b: { c: { d: { e: 'x' } } } } } });
    const text = emitted(spy);
    expect(text).not.toContain('__pus=abcdef');
    expect(text).toContain('[depth-limit]');
  });
});
