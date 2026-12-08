/**
 * SE-01 批次 C：Worker 客户端 + 主线程降级注入点。
 *
 * `typeof Worker === 'undefined'`（happy-dom、旧 WebView、构造被 CSP 挡下）时返回 null，
 * 调用方直接走主线程分片；测试用 `setSearchIndexWorkerFactory` 注入同一份纯函数的假客户端。
 */
import type { TokenizeWorkInput, TokenizeWorkResult } from '@/services/localSearchTokenizer';

export interface SearchIndexWorkerClient {
  tokenize(items: TokenizeWorkInput[]): Promise<TokenizeWorkResult[]>;
  dispose(): void;
}

type WorkerFactory = () => SearchIndexWorkerClient | null;

function defaultFactory(): SearchIndexWorkerClient | null {
  if (typeof Worker === 'undefined') return null;
  try {
    const worker = new Worker(new URL('../workers/localSearch.worker.ts', import.meta.url), { type: 'module' });
    let seq = 0;
    const pending = new Map<number, { resolve: (value: TokenizeWorkResult[]) => void; reject: (error: unknown) => void }>();

    worker.onmessage = (event: MessageEvent<{ id: number; results: TokenizeWorkResult[] }>) => {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      pending.delete(event.data.id);
      entry.resolve(event.data.results);
    };
    worker.onerror = (event: ErrorEvent) => {
      for (const entry of pending.values()) entry.reject(new Error(event.message || 'worker error'));
      pending.clear();
    };

    return {
      tokenize(items) {
        const id = ++seq;
        return new Promise<TokenizeWorkResult[]>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          worker.postMessage({ id, items });
        });
      },
      dispose() {
        for (const entry of pending.values()) entry.reject(new Error('worker disposed'));
        pending.clear();
        worker.terminate();
      },
    };
  } catch {
    return null;
  }
}

let factory: WorkerFactory = defaultFactory;

export function setSearchIndexWorkerFactory(next: WorkerFactory): void {
  factory = next;
}

export function resetSearchIndexWorkerFactory(): void {
  factory = defaultFactory;
}

export function acquireSearchIndexWorker(): SearchIndexWorkerClient | null {
  return factory();
}
