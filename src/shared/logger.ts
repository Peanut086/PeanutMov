/**
 * 分级日志（原 SCF 冻结层，2026-12-21 脱敏名单解禁）
 *
 * - 生产构建关闭 debug（vite 的 `import.meta.env.DEV` 为 false）
 * - 出口前统一脱敏（技术方案 13 章）：字符串走 `redactUrl`，对象里命中凭据名的键整值打码。
 *   名单住在 `@/shared/credentialKeys`，与备份、日志页、`redactLogText` 同一份口径——此前这里
 *   是行内的第五套名单，`{ sign: '…' }` 与 `{ secret: '…' }` 会原样进 console
 * - 不依赖任何第三方日志库
 */
import { isSensitiveObjectKey } from '@/shared/credentialKeys';
import { redactUrl } from '@/shared/url';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function isDev(): boolean {
  try {
    return Boolean(import.meta.env?.DEV);
  } catch {
    return false;
  }
}

function debugEnabledByEnv(): boolean {
  try {
    return import.meta.env?.VITE_DEBUG_LOG === '1';
  } catch {
    return false;
  }
}

/** 模块级级别：开发环境 debug，生产 info */
let currentLevel: LogLevel = isDev() || debugEnabledByEnv() ? 'debug' : 'info';

/** 模块级前缀，便于过滤（如 'library'、'download'、'player'） */
let currentScope = 'app';

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

export function getLogLevel(): LogLevel {
  return currentLevel;
}

export function setLogScope(scope: string): void {
  currentScope = scope;
}

/** 递归脱敏：字符串里的敏感 query 参数、对象里命中凭据名的键整值打码、Error 转 message、其余原样 */
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (typeof value === 'string') return redactUrl(value);
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: isDev() ? value.stack : undefined };
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveObjectKey(k)) {
        out[k] = v === null || v === undefined ? v : '***';
      } else {
        out[k] = sanitize(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

/**
 * 参数 → 可整行 grep 的文本。
 *
 * P1-5 真机实测：把结构化字段作为独立 console 参数交出去，过 Capacitor 的日志桥落到
 * logcat 时只剩一个 `[object Object]`（一轮 10 分钟抓取里 191 行）。同一事件在落盘文件里
 * 是完整 JSON、在 logcat 里是空壳——而 `dev-install` 与用户能贴到群里的恰恰是 logcat 那一份。
 * 所以先序列化成字符串再交出去，两个面必须是同一句话。
 */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function emit(level: LogLevel, message: string, args: unknown[]): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[currentLevel]) return;
  const prefix = `[${currentScope}]`;
  const payload = args.map((a) => asText(sanitize(a)));
  const consoleObj = typeof console !== 'undefined' ? console : undefined;
  if (!consoleObj) return;
  switch (level) {
    case 'debug':
      consoleObj.debug(prefix, message, ...payload);
      break;
    case 'info':
      consoleObj.info(prefix, message, ...payload);
      break;
    case 'warn':
      consoleObj.warn(prefix, message, ...payload);
      break;
    case 'error':
      consoleObj.error(prefix, message, ...payload);
      break;
  }
}

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  /** 派生带固定前缀的子 logger */
  scope(name: string): Logger;
}

function makeLogger(scopeName: string): Logger {
  return {
    debug: (message, ...args) => {
      const prev = currentScope;
      currentScope = scopeName;
      emit('debug', message, args);
      currentScope = prev;
    },
    info: (message, ...args) => {
      const prev = currentScope;
      currentScope = scopeName;
      emit('info', message, args);
      currentScope = prev;
    },
    warn: (message, ...args) => {
      const prev = currentScope;
      currentScope = scopeName;
      emit('warn', message, args);
      currentScope = prev;
    },
    error: (message, ...args) => {
      const prev = currentScope;
      currentScope = scopeName;
      emit('error', message, args);
      currentScope = prev;
    },
    scope: (name: string) => makeLogger(`${scopeName}:${name}`),
  };
}

export const logger: Logger = makeLogger('app');
