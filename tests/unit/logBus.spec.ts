import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearBuffer, getBuffer, installConsoleCapture } from '@/shared/logBus';

describe('logBus', () => {
  beforeEach(() => {
    clearBuffer();
    installConsoleCapture();
  });

  afterEach(() => {
    clearBuffer();
  });

  it('捕获 console.debug', () => {
    console.debug('test debug');
    const buffer = getBuffer();
    expect(buffer.length).toBeGreaterThan(0);
    const last = buffer[buffer.length - 1];
    expect(last.level).toBe('D');
    expect(last.message).toContain('test debug');
  });

  it('捕获 console.info', () => {
    console.info('test info');
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.level).toBe('I');
    expect(last.message).toContain('test info');
  });

  it('捕获 console.warn', () => {
    console.warn('test warn');
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.level).toBe('W');
    expect(last.message).toContain('test warn');
  });

  it('捕获 console.error', () => {
    console.error('test error');
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.level).toBe('E');
    expect(last.message).toContain('test error');
  });

  it('解析 [scope] 前缀为 tag', () => {
    console.info('[player]', 'hello');
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.tag).toBe('player');
    expect(last.message).toContain('hello');
  });

  it('脱敏 URL 中的 token', () => {
    console.info('http://example.com?token=secret123');
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.message).toContain('token=***');
    expect(last.message).not.toContain('secret123');
  });

  it('脱敏对象中的 password 字段', () => {
    console.info('config', { password: 'mypwd', user: 'admin' });
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.message).toContain('password');
    expect(last.message).toContain('***');
    expect(last.message).not.toContain('mypwd');
  });

  it('环形缓冲限制 2000 条', () => {
    for (let i = 0; i < 2500; i++) {
      console.info('msg ' + i);
    }
    const buffer = getBuffer();
    expect(buffer.length).toBeLessThanOrEqual(2000);
  });

  it('clearBuffer 清空缓冲', () => {
    console.info('test');
    expect(getBuffer().length).toBeGreaterThan(0);
    clearBuffer();
    expect(getBuffer().length).toBe(0);
  });

  it('Error 对象序列化为堆栈', () => {
    const err = new Error('test error');
    console.error(err);
    const buffer = getBuffer();
    const last = buffer[buffer.length - 1];
    expect(last.message).toContain('Error');
    expect(last.message).toContain('test error');
  });

  it('桥回执镜像（单个裸普通对象）降为 W 并归到 bridge tag', () => {
    console.error({ message: '爬虫调用失败: IllegalStateException: 源正忙（上一次调用仍在原生线程执行），请稍后重试' });
    const last = getBuffer()[getBuffer().length - 1];
    expect(last.level).toBe('W');
    expect(last.tag).toBe('bridge');
    expect(last.message).toContain('源正忙');
  });

  it('真异常不受降级影响：Error、类实例、多参数仍按 E', () => {
    console.error(new Error('真异常'));
    expect(getBuffer().at(-1)!.level).toBe('E');

    class Boom {
      message = '类实例不是字面对象';
    }
    console.error(new Boom());
    expect(getBuffer().at(-1)!.level).toBe('E');
    expect(getBuffer().at(-1)!.tag).not.toBe('bridge');

    console.error('[player]', { detail: '带 tag 前缀的调用来自我们自己的 logger' });
    expect(getBuffer().at(-1)!.level).toBe('E');
    expect(getBuffer().at(-1)!.tag).toBe('player');
  });

  describe('全局 error 的无害告警分流（P3-9）', () => {
    /** happy-dom 不自动产生 window error 事件，用普通 Event 补齐 message / error 两个字段 */
    function fireError(message: string): void {
      const event = new Event('error');
      Object.assign(event, { message, error: null });
      window.dispatchEvent(event);
    }

    it('ResizeObserver 那句按 D 记，不占 E 级', () => {
      fireError('ResizeObserver loop completed with undelivered notifications.');
      expect(getBuffer()).toHaveLength(1);
      expect(getBuffer().at(0)!.level).toBe('D');
      expect(getBuffer().at(0)!.message).toContain('ResizeObserver loop completed');
    });

    it('老 WebKit 的另一文案（loop limit exceeded）同样按 D 记', () => {
      fireError('ResizeObserver loop limit exceeded');
      expect(getBuffer().at(-1)!.level).toBe('D');
    });

    it('真异常仍按 E 记：分流只认这一句', () => {
      fireError("TypeError: cannot read properties of undefined (reading 'x')");
      expect(getBuffer().at(-1)!.level).toBe('E');
      expect(getBuffer().at(-1)!.message).toContain('TypeError');
    });

    it('installConsoleCapture 重复调用不会挂出多个 error 监听器', () => {
      installConsoleCapture();
      installConsoleCapture();
      fireError('ResizeObserver loop limit exceeded');
      expect(getBuffer()).toHaveLength(1);
    });
  });

  describe('CSP 违规（B7①）', () => {
    /** happy-dom 没有 SecurityPolicyViolationEvent，用普通 Event 手动补齐字段 */
    function fireViolation(
      fields: { directive?: string; blocked?: string; document?: string } = {},
    ): void {
      const event = new Event('securitypolicyviolation');
      Object.assign(event, {
        effectiveDirective: fields.directive ?? 'script-src',
        violatedDirective: fields.directive ?? 'script-src',
        blockedURI: fields.blocked ?? 'https://cdn.example.com/app.js',
        documentURI: fields.document ?? 'capacitor://localhost/index.html',
        sourceFile: '',
        sample: '',
        disposition: 'blocked',
      });
      window.dispatchEvent(event);
    }

    it('违规写成一条 W 并归到 csp tag（不进 console，只能靠这个监听器）', () => {
      fireViolation();
      const last = getBuffer().at(-1);
      expect(last?.level).toBe('W');
      expect(last?.tag).toBe('csp');
      expect(last?.message).toContain('script-src');
      expect(last?.message).toContain('https://cdn.example.com/app.js');
      expect(last?.message).toContain('capacitor://localhost/index.html');
    });

    it('被拦地址里的 token 走同一套脱敏', () => {
      fireViolation({ blocked: 'https://api.example.com/pull?token=abc123' });
      const last = getBuffer().at(-1);
      expect(last?.message).toContain('token=***');
      expect(last?.message).not.toContain('abc123');
    });

    it('同一指纹指数去重：1、2、4 次各记一条，第 3 次静默', () => {
      fireViolation();
      expect(getBuffer()).toHaveLength(1);
      fireViolation();
      expect(getBuffer()).toHaveLength(2);
      fireViolation();
      expect(getBuffer()).toHaveLength(2);
      expect(getBuffer().at(-1)?.message).toContain('第 2 次命中');
      fireViolation();
      expect(getBuffer()).toHaveLength(3);
      expect(getBuffer().at(-1)?.message).toContain('第 4 次命中');
    });

    it('指令 / 地址 / 页面任一不同就各算一路，互不吞并', () => {
      fireViolation();
      fireViolation({ directive: 'connect-src' });
      fireViolation({ blocked: 'https://other.example.com/x.js' });
      fireViolation({ document: 'https://a.example.com/' });
      expect(getBuffer()).toHaveLength(4);
      expect(new Set(getBuffer().map((e) => e.message)).size).toBe(4);
    });

    it('clearBuffer 后计数归零：下一次命中重新按第 1 次记', () => {
      for (let i = 0; i < 4; i++) fireViolation();
      expect(getBuffer()).toHaveLength(3);
      clearBuffer();
      fireViolation();
      expect(getBuffer()).toHaveLength(1);
      expect(getBuffer().at(0)?.message).toContain('第 1 次命中');
    });

    it('installConsoleCapture 重复调用不会挂出多个监听器', () => {
      installConsoleCapture();
      installConsoleCapture();
      fireViolation();
      expect(getBuffer()).toHaveLength(1);
    });
  });
});
