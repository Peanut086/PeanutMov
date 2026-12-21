/**
 * JS 日志总线（P1）
 *
 * 职责：
 * 1. 包装 console.*，捕获所有 JS 日志（含 logger.* 和裸 console.*）
 * 2. 捕获 window.onerror / unhandledrejection / securitypolicyviolation（B7①）
 * 3. 环形缓冲（2000 条），供 Web 环境直接查看
 * 4. 批量转发到原生 SpiderLogStore（500ms / 32 条一批）
 * 5. 脱敏（口径在 `@/shared/redact` 与 `@/shared/credentialKeys`：文本走 `redactLogText`，
 *    对象 key 走 `isSensitiveObjectKey`——与 `logger.sanitize` 同一个判定）
 * 6. 防递归（内部错误不走 logger）
 */
import { logApi, type LogEntry } from '@/native/logs';
import { redactUrl } from '@/shared/url';
import { redactLogText } from '@/shared/redact';
import { isSensitiveObjectKey } from '@/shared/credentialKeys';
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

/** 全局 error / unhandledrejection 监听只装一次（口径同下方 B7① 的 CSP 监听） */
let globalErrorListenerInstalled = false;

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
  if (typeof window !== 'undefined' && !globalErrorListenerInstalled) {
    // P3-9：与 CSP 那条同因——`installConsoleCapture` 在测试里会被反复调用，装两次就是一条
    // 真异常落两条 E。（生产侧只有 main.ts 调一次，这里是防御性收口。）
    globalErrorListenerInstalled = true;
    window.addEventListener('error', (event) => {
      const msg = event.error?.stack || event.message || 'Unknown error';
      if (isBenignWindowError(event.message)) {
        // 按 D 记原文：既留得住「有布局抖动」这条线索，也不再冒充应用异常。
        // 与 `paletteService` 那条不同，这里直接 `capture`，绕过 `logger` 的 JS 侧级别闸门，
        // 所以 Web 端查看页（`getBuffer`）在详细日志开关关着时仍能看到；原生侧
        // `SpiderLogStore.logWithTs` 对 D 还有第二道开关闸门，落盘文件里就没有这条了。
        capture('D', ['JS:benign', msg]);
        return;
      }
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
 * 浏览器已知无害的全局告警——值得留痕，但不该记 E。
 *
 * ResizeObserver 在「回调里改了被观察元素的尺寸」时必发一句，两种文案分别是
 * `ResizeObserver loop completed with undelivered notifications.`（现代 Chromium）与
 * `ResizeObserver loop limit exceeded`（老 WebKit / 部分 WebView，真机 12-03、12-04 的抓取里
 * 都是后一种）。它不是异常：布局只是这一帧没量完，下一帧自动补上，页面没有可见故障。
 *
 * 但它走的是上面那个 `window` error 监听，于是日志页「只看告警 / 只看错误」两档
 * （`LogsView.vue` 按 `W|E|F` / `E|F` 过滤）里全是它，看日志的人当天真正要看的 E 被盖掉。
 * 真机抓取里能直接看到本监听器产出的原样记录（`appendLogs` 批里的
 * `{"level":"E","tag":"error","message":"JS:error ResizeObserver loop limit exceeded"}`）：
 * 12-03 几轮抓取至少 33 条、最密的一秒 6 条（15:49:23），12-04 那轮 3 条全落在同一秒，
 * 12-07 华为日读里当天 5 条 E 有 4 条是这句话（最后这条读数出自当次分析，原始文件未留存）。
 * 与 `isBridgeMirror` 同一思路：形状可枚举的镜像/告警降级，真异常照旧按 E 记。
 *
 * 只做降级不做去重：突发最密也就一秒几条，离 CSP 那种「一次页面加载刷满 2000 条环形缓冲」
 * 还远，先保住「哪一页在抖布局」这条线索；真刷出问题再按 CSP 的指纹计数补上。
 *
 * 只压我们这一份：Capacitor 自己的 `E/Capacitor: JavaScript Error` 那条 logcat 由框架直发，
 * 不经 JS，动不了，也不进 App 的运行日志文件。
 */
const BENIGN_WINDOW_ERRORS = /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/i;

function isBenignWindowError(message: string | null | undefined): boolean {
  return typeof message === 'string' && BENIGN_WINDOW_ERRORS.test(message);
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
      if (isSensitiveObjectKey(k)) {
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
