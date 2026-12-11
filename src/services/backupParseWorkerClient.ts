/**
 * BK-03 批次 E：备份解析 Worker 客户端 + 主线程降级注入点（形状同 SE-01 的索引 Worker）。
 *
 * `typeof Worker === 'undefined'`（happy-dom、旧 WebView、构造被 CSP 挡下）时返回 null，
 * 调用方回主线程跑同一份 `parseBackupText`。两种失败要分开：
 *
 * - `unavailable`：Worker 本身起不来/断了，主线程重跑一遍才是对的；
 * - `rejected`：备份文档不合格（摘要不符、版本过新、格式不支持），重跑只会把同一个
 *   错误再算一遍，所以原样抛出去。
 */
import { AppError } from '@/shared/errors';
import type { AppErrorShape, BackupFile } from '@/types';

export type BackupParseOutcome =
  | { status: 'parsed'; file: BackupFile }
  | { status: 'rejected'; error: AppError }
  | { status: 'unavailable'; reason: unknown };

export interface BackupParseWorkerClient {
  parse(file: File): Promise<BackupParseOutcome>;
  dispose(): void;
}

type WorkerFactory = () => BackupParseWorkerClient | null;

function errorFromShape(shape: AppErrorShape): AppError {
  return new AppError(shape.code, shape.message, {
    detail: shape.detail ?? undefined,
    httpStatus: shape.httpStatus ?? undefined,
  });
}

function defaultFactory(): BackupParseWorkerClient | null {
  if (typeof Worker === 'undefined') return null;
  try {
    const worker = new Worker(new URL('../workers/backupParse.worker.ts', import.meta.url), {
      type: 'module',
    });
    let seq = 0;
    const pending = new Map<number, (value: BackupParseOutcome) => void>();
    const unavailableReason = () => new Error('备份解析 Worker 不可用');

    // Worker 脚本载入失败（模块被裁剪、CSP 拦截、旧 WebView 不支持 module worker）也走这里：
    // 全部按「不可用」结算，调用方回主线程，导入不会因为这个优化而中断。
    const settleUnavailable = () => {
      for (const resolve of pending.values()) resolve({ status: 'unavailable', reason: unavailableReason() });
      pending.clear();
    };
    worker.onmessage = (
      event: MessageEvent<{ id: number; ok: boolean; file?: BackupFile; error?: AppErrorShape }>,
    ) => {
      const resolve = pending.get(event.data.id);
      if (!resolve) return;
      pending.delete(event.data.id);
      if (event.data.ok && event.data.file) {
        resolve({ status: 'parsed', file: event.data.file });
      } else {
        resolve({
          status: 'rejected',
          error: event.data.error ? errorFromShape(event.data.error) : new AppError('E_PARSE', '备份解析失败'),
        });
      }
    };
    worker.onerror = () => settleUnavailable();

    return {
      parse(file) {
        const id = ++seq;
        return new Promise<BackupParseOutcome>((resolve) => {
          pending.set(id, resolve);
          worker.postMessage({ id, file });
        });
      },
      dispose() {
        settleUnavailable();
        worker.terminate();
      },
    };
  } catch {
    return null;
  }
}

let factory: WorkerFactory = defaultFactory;

export function setBackupParseWorkerFactory(next: WorkerFactory): void {
  factory = next;
}

export function resetBackupParseWorkerFactory(): void {
  factory = defaultFactory;
}

export function acquireBackupParseWorker(): BackupParseWorkerClient | null {
  return factory();
}
