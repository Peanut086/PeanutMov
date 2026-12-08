/**
 * SE-01 批次 C：分词 Worker。
 *
 * 只做一件事：把一批作品文本过 `tokenizeWork`，不做 IO、不碰 IndexedDB。
 * 主线程拿回的仍是纯行数据，写库永远发生在主线程的事务里（§3.4）。
 */
import { tokenizeWork, type TokenizeWorkInput } from '@/services/localSearchTokenizer';
import type { LocalSearchIndexRow } from '@/types';

interface TokenizeRequest {
  id: number;
  items: TokenizeWorkInput[];
}

interface TokenizeResponse {
  id: number;
  results: Array<{ rows: LocalSearchIndexRow[]; truncated: boolean }>;
}

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<TokenizeRequest>) => void) | null;
  postMessage: (message: TokenizeResponse) => void;
};

ctx.onmessage = (event) => {
  const { id, items } = event.data;
  ctx.postMessage({ id, results: items.map((item) => tokenizeWork(item)) });
};
