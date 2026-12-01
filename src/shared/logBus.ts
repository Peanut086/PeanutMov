/**
 * JS 日志总线（P1）
 *
 * 职责：
 * 1. 包装 console.*，捕获所有 JS 日志（含 logger.* 和裸 console.*）
 * 2. 捕获 window.onerror / unhandledrejection / securitypolicyviolation（B7①）
 * 3. 环形缓冲（2000 条），供 Web 环境直接查看
 * 4. 批量转发到原生 SpiderLogStore（500ms / 32 条一批）
 * 5. 脱敏（口径在 `@/shared/redact`：文本走 `redactLogText`，对象 key 走 `SENSITIVE_META_KEY`）
 * 6. 防递归（内部错误不走 logger）
 */
import { logApi, type LogEntry } from '@/native/logs';
import { redactUrl } from '@/shared/url';
import { redactLogText, SENSITIVE_META_KEY } from '@/shared/redact';
import { isNative } from '@/shared/platform';

export type LogLevel = 'D' | 'I' | 'W' | 'E';

export interface LogBusEntry extends LogEntry {
  id: string;
}

const MAX_BUFFER = 2000;
const BATCH_INTERVAL = 500;
const BATCH_SIZE = 32;
const MAX_MESSAGE_LEN = 4096;

let buffer: LogBusEntry[] = [];
let nextId = 1;
let inCapture = false;
let batchTimer: number | null = null;
let batchQueue: LogEntry[] = [];

// 原始 console 引用（防递归）
const originalConsole = {
  debug: console.debug.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

/**
 * 安装 console 捕获（在 main.ts 启动时调用）
 */
export function installConsoleCapture(): void {
  if (typeof console === 'undefined') return;

  console.debug = (...args: unknown[]) => {
    capture('D', args);
    originalConsole.debug(...args);
  };
  console.info = (...args: unknown[]) => {
    capture('I', args);
    originalConsole.info(...args);
  };
  console.warn = (...args: unknown[]) => {
    capture('W', args);
    originalConsole.warn(...args);
  };
  console.error = (...args: unknown[]) => {
    // 第三方桥（Capacitor native-bridge 的 logFromNative）把失败回执原样 console.error 出来，
    // 形状是「唯一参数 = 裸普通对象」。那是原生拒绝的镜像、不是应用异常，落 E 会把日志页
    // 和健康中心的错误计数灌满（同一件事我们已经在 SpiderAdapter 按 W 记过一遍）。
    const mirror = isBridgeMirror(args);
    capture(mirror ? 'W' : 'E', args, false, mirror ? 'bridge' : undefined);
    originalConsole.error(...args);
  };

  // 全局错误捕获
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (event) => {
      const msg = event.error?.stack || event.message || 'Unknown error';
      capture('E', ['JS:error', msg], true);
    });
    window.addEventListener('unhandledrejection', (event) => {
      const msg = event.reason?.stack || String(event.reason) || 'Unhandled rejection';
      capture('E', ['JS:rejection', msg], true);
    });
    installCspCapture();
  }
}

/**
 * 「唯一参数是裸普通对象」——只有桥的失败回执镜像这么打（JSON.parse 出来的字面对象）。
 * Error、类实例、数组、多参数都不算，所以真异常仍按 E 记。
 */
function isBridgeMirror(args: unknown[]): boolean {
  if (args.length !== 1) return false;
  const value = args[0];
  if (typeof value !== 'object' || value === null || value instanceof Error || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** B7①：监听器只装一次（`installConsoleCapture` 在测试里会被反复调用） */
let cspListenerInstalled = false;
/** 「指令 + 被拦地址 + 页面地址」→ 累计命中次数，供指数去重用 */
const cspHits = new Map<string, number>();

/**
 * CSP 违规进日志总线。`securitypolicyviolation` 不进 console（浏览器只写自己的 DevTools），
 * 不挂这里就没有任何入口；② 下发真实策略后代码不用再动。
 */
function installCspCapture(): void {
  if (cspListenerInstalled) return;
  cspListenerInstalled = true;
  window.addEventListener('securitypolicyviolation', (event) => {
    const blocked = redactUrl(event.blockedURI || '(unknown)');
    // 页面地址进消息：同一指令 + 同一被拦地址可能来自不同页面，不带页面就会打出两条文案相同的记录
    const page = redactUrl(event.documentURI || '(unknown)');
    const directive = event.effectiveDirective || 'unknown';
    const key = `${directive}|${blocked}|${page}`;
    const hits = (cspHits.get(key) ?? 0) + 1;
    cspHits.set(key, hits);
    // 只在第 1 / 2 / 4 / 8 … 次记一条：逐条记会让一次页面加载刷满缓冲，反而看不出模式
    if ((hits & (hits - 1)) !== 0) return;
    capture('W', [`CSP ${directive} 拦截 ${blocked} @ ${page}（第 ${hits} 次命中）`], false, 'csp');
  });
}

/**
 * 捕获日志条目
 */
function capture(level: LogLevel, args: unknown[], isError = false, tagOverride?: string): void {
  if (inCapture) return; // 防递归
  inCapture = true;
  try {
    const { tag: parsedTag, message } = parseArgs(args, isError);
    const entry: LogBusEntry = {
      id: String(nextId++),
      level,
      tag: tagOverride ?? parsedTag,
      message,
      ts: Date.now(),
    };
    buffer.push(entry);
    if (buffer.length > MAX_BUFFER) {
      buffer = buffer.slice(-MAX_BUFFER);
    }
    batchQueue.push(entry);
    scheduleBatch();
  } catch (e) {
    // 内部错误静默，避免死循环
    originalConsole.error('logBus capture failed', e);
  } finally {
    inCapture = false;
  }
}

/**
 * 解析参数为 tag + message
 */
function parseArgs(args: unknown[], isError: boolean): { tag: string; message: string } {
  if (args.length === 0) return { tag: 'app', message: '' };

  let tag = 'app';
  let messageParts: unknown[] = args;

  // 第一个参数如果是 [scope] 形式，解析为 tag
  if (typeof args[0] === 'string' && /^\[.+\]$/.test(args[0])) {
    tag = (args[0] as string).slice(1, -1);
    messageParts = args.slice(1);
  } else if (isError) {
    tag = 'error';
  }

  const message = messageParts.map((a) => serialize(a)).join(' ');
  return { tag, message: truncate(message, MAX_MESSAGE_LEN) };
}

/**
 * 序列化参数为字符串（脱敏）
 */
function serialize(value: unknown, depth = 0): string {
  if (depth > 4) return '[depth-limit]';
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'string') return redactLogText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Error) {
    // 堆栈不能原样进缓冲：栈里的 `?token=`、`Cookie:` 与出问题的 URL 同源。
    // 原生侧靠 LogRedactor 在写入时兜（LogRedactorTest 的 crashStackUrlParamsAreMaskedFramesStay），Web 分支没这道
    return redactLogText(value.stack || `${value.name}: ${value.message}`);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => serialize(v, depth + 1)).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const entries: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_META_KEY.test(k)) {
        entries.push(`"${k}": "***"`);
      } else {
        entries.push(`"${k}": ${serialize(v, depth + 1)}`);
      }
    }
    return '{' + entries.join(', ') + '}';
  }
  return String(value);
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `…(截断 ${s.length - max} 字节)`;
}

/**
 * 调度批量转发
 */
function scheduleBatch(): void {
  if (batchTimer !== null) return;
  if (batchQueue.length >= BATCH_SIZE) {
    flushBatch();
  } else {
    batchTimer = window.setTimeout(flushBatch, BATCH_INTERVAL);
  }
}

/**
 * 刷新批次
 */
function flushBatch(): void {
  if (batchTimer !== null) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (batchQueue.length === 0) return;
  const batch = batchQueue.splice(0, BATCH_SIZE);
  if (isNative()) {
    logApi.appendLogs(batch, 'JS').catch((e) => {
      originalConsole.warn('appendLogs failed', e);
    });
  }
  // 如果还有剩余，继续调度
  if (batchQueue.length > 0) {
    scheduleBatch();
  }
}

/**
 * 获取当前缓冲（供 Web 环境查看页使用）
 */
export function getBuffer(): LogBusEntry[] {
  return buffer.slice();
}

/**
 * 清空缓冲（CSP 命中计数一并归零，否则导完一次日志后续命中全被指数吃掉）
 */
export function clearBuffer(): void {
  buffer = [];
  batchQueue = [];
  cspHits.clear();
}
