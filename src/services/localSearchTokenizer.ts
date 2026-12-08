/**
 * SE-01 批次 A：本地搜索索引的分词与打分（纯函数、零 IO）
 *
 * 三层职责切开：这里只把文本变成「token + 字段权重」的纯数据，既不读 IndexedDB，
 * 也不碰 Worker；存储交给 `localSearchIndexRepo`，调度交给 `localSearchIndexService`。
 * 这样 Worker 与主线程分片降级可以跑同一份代码，测试也不必依赖 Worker 环境。
 *
 * 归一复用 `normalizeTitleForMatch`：搜索页的相关度档位已经用它抹平全角/标点/大小写，
 * 本地索引再写一套就会让同一片名在两个界面被当成两个词。
 */
import { normalizeTitleForMatch } from '@/sources/douban/playMatch';
import {
  LOCAL_SEARCH_FILE_NAMES_PER_WORK,
  LOCAL_SEARCH_QUERY_MAX_TOKENS,
  LOCAL_SEARCH_TOKENS_PER_WORK,
} from '@/shared/constants';
import type { LocalSearchField, LocalSearchIndexRow } from '@/types';

export const LOCAL_SEARCH_FIELD_WEIGHT: Record<LocalSearchField, number> = {
  title: 4,
  parsedTitle: 4,
  dir: 2,
  fileName: 1,
};

const CJK = /[\u4e00-\u9fa5]/;
const ALNUM = /[a-z0-9]/;
/** 季集号/年份标注保留为 token，但降权：用户搜「第2季」仍该找得到，不该压过片名 */
const SEASON_MARKER = /(?:第[0-9一二三四五六七八九十]+[季部集]|season|part|全[0-9]+集|[0-9]{1,2}[ex][0-9]{1,3})/i;

interface Collected {
  token: string;
  weight: number;
  field: LocalSearchField;
}

function addToken(bucket: Map<string, Collected>, token: string, field: LocalSearchField): void {
  if (token.length === 0) return;
  const base = LOCAL_SEARCH_FIELD_WEIGHT[field];
  const weight = SEASON_MARKER.test(token) ? Math.max(1, Math.floor(base / 4)) : base;
  const prev = bucket.get(token);
  if (!prev || prev.weight < weight) bucket.set(token, { token, weight, field });
}

/** 一段归一文本 → 整串 + 中文双字片段 + 连续的英文/数字串 */
function collectText(bucket: Map<string, Collected>, text: string, field: LocalSearchField): void {
  const normalized = normalizeTitleForMatch(text);
  if (normalized.length === 0) return;
  addToken(bucket, normalized, field);

  let i = 0;
  while (i < normalized.length) {
    if (CJK.test(normalized[i]!)) {
      let end = i + 1;
      while (end < normalized.length && CJK.test(normalized[end]!)) end += 1;
      const run = normalized.slice(i, end);
      if (run.length >= 2) {
        addToken(bucket, run, field);
        for (let at = 0; at + 2 <= run.length; at += 1) addToken(bucket, run.slice(at, at + 2), field);
      } else {
        addToken(bucket, run, field);
      }
      i = end;
      continue;
    }
    if (ALNUM.test(normalized[i]!)) {
      let end = i + 1;
      while (end < normalized.length && ALNUM.test(normalized[end]!)) end += 1;
      addToken(bucket, normalized.slice(i, end), field);
      i = end;
      continue;
    }
    i += 1;
  }
}

function sortedTokens(bucket: Map<string, Collected>): Collected[] {
  return [...bucket.values()].sort((a, b) =>
    b.weight !== a.weight ? b.weight - a.weight : a.token.localeCompare(b.token),
  );
}

export interface TokenizeWorkInput {
  workId: string;
  rootId: string;
  title: string;
  dirPath: string;
  parsedTitle: string | null;
  fileNames: readonly string[];
}

export interface TokenizeWorkResult {
  rows: LocalSearchIndexRow[];
  /** 被每作品 token 上限截掉了一部分（计数用，不阻断写库） */
  truncated: boolean;
}

/** 一个作品的文本 → 去重后的倒排行；同 token 多字段时取最高权重 */
export function tokenizeWork(input: TokenizeWorkInput): TokenizeWorkResult {
  const bucket = new Map<string, Collected>();
  collectText(bucket, input.title, 'title');
  if (input.parsedTitle) collectText(bucket, input.parsedTitle, 'parsedTitle');
  // dirPath 自己带 `/` 分隔符，逐段喂而不是整串喂：跨段的双字片段（如「影士」）没有检索意义
  for (const segment of input.dirPath.split('/')) collectText(bucket, segment, 'dir');
  for (const name of input.fileNames.slice(0, LOCAL_SEARCH_FILE_NAMES_PER_WORK)) {
    collectText(bucket, name.replace(/\.[a-z0-9]+$/i, ''), 'fileName');
  }

  const all = sortedTokens(bucket);
  const kept = all.slice(0, LOCAL_SEARCH_TOKENS_PER_WORK);
  return {
    rows: kept.map((item) => ({
      token: item.token,
      workId: input.workId,
      rootId: input.rootId,
      field: item.field,
      weight: item.weight,
    })),
    truncated: all.length > kept.length,
  };
}

/** 查询词 → 待查 token 集合；与索引侧同一套归一，不做「用户可能想搜别的词」的猜测 */
export function tokenizeQuery(keyword: string): string[] {
  const bucket = new Map<string, Collected>();
  collectText(bucket, keyword, 'title');
  return sortedTokens(bucket)
    .slice(0, LOCAL_SEARCH_QUERY_MAX_TOKENS)
    .map((item) => item.token);
}
