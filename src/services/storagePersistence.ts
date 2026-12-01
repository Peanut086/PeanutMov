/**
 * Web 存储持久化申请（B2① / O3）
 *
 * 默认「临时」存储下，浏览器可以按站点压力整块丢弃本站 IndexedDB（历史、收藏、下载任务
 * 记录一起没），Android WebView 也受 OS 的应用数据存储管控；`navigator.storage.persist()`
 * 把这条驱逐路径关掉。申请本身是尽力而为：可能被拒（配额/未交互），所以
 * - 只在首次写入前发一次，结果按进程缓存；
 * - 任何异常都不外抛，取不到状态就当「未持久化」，不影响写入。
 */
import { logger } from '@/shared/logger';

export interface PersistenceStatus {
  /** 当前环境是否提供 `storage.persist`（非安全上下文/老内核为 false） */
  supported: boolean;
  /** 申请后的实况（以 `persisted()` 复查为准） */
  persisted: boolean;
  /** 本次是否真正发出过 `persist()`（此前已持久化时为 false） */
  requested: boolean;
  quotaBytes: number | null;
  usageBytes: number | null;
  checkedAt: number;
}

let cached: PersistenceStatus | null = null;
let inFlight: Promise<PersistenceStatus> | null = null;

async function readUsage(): Promise<{ quotaBytes: number | null; usageBytes: number | null }> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return { quotaBytes: estimate?.quota ?? null, usageBytes: estimate?.usage ?? null };
  } catch {
    return { quotaBytes: null, usageBytes: null };
  }
}

async function requestOnce(): Promise<PersistenceStatus> {
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!storage?.persist) {
    const usage = await readUsage();
    return { supported: false, persisted: false, requested: false, ...usage, checkedAt: Date.now() };
  }
  const previouslyPersisted = (await storage.persisted?.()) ?? false;
  const requested = !previouslyPersisted;
  let granted = false;
  if (requested) {
    // Firefox 等实现要求用户手势上下文；从设置页点「申请」才是可靠路径，自动申请失败不算异常
    granted = await storage.persist();
  }
  const persisted = granted || ((await storage.persisted?.()) ?? false);
  const usage = await readUsage();
  logger.info('存储持久化申请', {
    previouslyPersisted,
    requested,
    persisted,
    quotaBytes: usage.quotaBytes,
    usageBytes: usage.usageBytes,
  });
  return { supported: true, persisted, requested, ...usage, checkedAt: Date.now() };
}

/**
 * 首次写入下载/缓存前调用：同一进程只真正申请一次，并发调用共用同一次请求。
 * 失败状态同样缓存，避免每次 upsert 都打一次 persist()。
 */
export function ensureStoragePersisted(): Promise<PersistenceStatus> {
  if (cached) return Promise.resolve(cached);
  if (!inFlight) {
    inFlight = requestOnce()
      .then((status) => {
        cached = status;
        return status;
      })
      .catch((e: unknown) => {
        const status: PersistenceStatus = {
          supported: true,
          persisted: false,
          requested: true,
          quotaBytes: null,
          usageBytes: null,
          checkedAt: Date.now(),
        };
        cached = status;
        logger.warn('存储持久化申请失败（不影响写入）', { error: e instanceof Error ? e.message : String(e) });
        return status;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** 设置页/日志页读态：只读缓存，不触发申请（没申请过时由调用方决定是否 `ensureStoragePersisted()`） */
export function peekStoragePersistence(): PersistenceStatus | null {
  return cached;
}

/**
 * 只读实况（不发 `persist()` 申请，避免把"进设置页"当成一次手势上下文消耗掉）：
 * 读到已持久化时顺手填充缓存，后续写入点不再重复申请。
 */
export async function readStoragePersistence(): Promise<PersistenceStatus> {
  if (cached) return cached;
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  const usage = await readUsage();
  if (!storage?.persist) {
    return { supported: false, persisted: false, requested: false, ...usage, checkedAt: Date.now() };
  }
  const persisted = (await storage.persisted?.()) ?? false;
  const status: PersistenceStatus = {
    supported: true,
    persisted,
    requested: false,
    ...usage,
    checkedAt: Date.now(),
  };
  if (persisted) cached = status;
  return status;
}

/** 用户在设置页主动点「申请持久化」：绕过缓存重发一次（手势上下文） */
export async function requestStoragePersistence(): Promise<PersistenceStatus> {
  cached = null;
  return ensureStoragePersisted();
}

/** 单测复位（模块级缓存在用例之间会串味） */
export function __resetStoragePersistence(): void {
  cached = null;
  inFlight = null;
}
