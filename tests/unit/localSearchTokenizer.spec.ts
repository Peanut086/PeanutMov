import { describe, expect, it } from 'vitest';

import { LOCAL_SEARCH_TOKENS_PER_WORK } from '@/shared/constants';
import {
  facetLabelEquals,
  hasFacetValue,
  tokenizeQuery,
  tokenizeWork,
} from '@/services/localSearchTokenizer';

describe('SE-01 批次 A：本地搜索分词', () => {
  const base = {
    workId: 'w1',
    rootId: 'r1',
    title: '士兵突击',
    dirPath: '',
    parsedTitle: null,
    fileNames: [],
  };

  it('中文标题给整串 + 双字片段，权重取标题档', () => {
    const { rows, truncated } = tokenizeWork(base);
    const byToken = new Map(rows.map((row) => [row.token, row]));
    expect(byToken.get('士兵突击')?.weight).toBe(4);
    expect(byToken.get('士兵')?.weight).toBe(4);
    expect(byToken.get('突击')?.weight).toBe(4);
    expect(byToken.get('兵突')?.weight).toBe(4);
    expect(truncated).toBe(false);
  });

  it('全角、大小写、标点归一后与查询侧同形', () => {
    const { rows } = tokenizeWork({ ...base, title: 'ＡＢＣ 士兵,突击' });
    const tokens = new Set(rows.map((row) => row.token));
    expect(tokens.has('abc')).toBe(true);
    expect(tokens.has('士兵突击')).toBe(true);
    expect(tokenizeQuery('abc 士兵突击')).toContain('abc');
    expect(tokenizeQuery('abc 士兵突击')).toContain('士兵突击');
  });

  it('季集号保留但降权，不压过片名', () => {
    const { rows } = tokenizeWork({ ...base, title: '士兵突击', fileNames: ['士兵突击 S01E03 1080p.mp4'] });
    const byToken = new Map(rows.map((row) => [row.token, row]));
    const marked = rows.find((row) => row.token.startsWith('s01e03'));
    expect(marked?.weight).toBe(1);
    expect(byToken.get('士兵突击')?.weight).toBe(4);
  });

  it('同一 token 出现在标题与文件名时取标题权重', () => {
    const { rows } = tokenizeWork({ ...base, fileNames: ['士兵突击.mp4'] });
    const row = rows.find((item) => item.token === '士兵突击');
    expect(row?.field).toBe('title');
    expect(row?.weight).toBe(4);
  });

  it('目录路径逐段切，不造跨段双字片段', () => {
    const { rows } = tokenizeWork({ ...base, dirPath: '电影/士兵突击' });
    const tokens = new Set(rows.map((row) => row.token));
    expect(tokens.has('电影')).toBe(true);
    expect(tokens.has('影士')).toBe(false);
  });

  it('超长目录按权重截断并报 truncated', () => {
    const { rows, truncated } = tokenizeWork({ ...base, dirPath: Array.from({ length: 200 }, (_, i) => `段${i}`).join('/') });
    expect(rows).toHaveLength(LOCAL_SEARCH_TOKENS_PER_WORK);
    expect(truncated).toBe(true);
  });

  it('文件名只取前 16 个，避免长目录稀释片名', () => {
    const names = Array.from({ length: 30 }, (_, i) => `未认出的花絮${i}.mp4`);
    const { rows } = tokenizeWork({ ...base, fileNames: names });
    expect(rows.some((row) => row.token === '未认出的花絮29')).toBe(false);
  });

  it('空关键词不给 token', () => {
    expect(tokenizeQuery('   ')).toEqual([]);
  });
});

describe('SE-02 批次 G：四维标签的比对口径', () => {
  it('写法差异算同一个标签', () => {
    expect(facetLabelEquals(' 剧情 ', '剧情')).toBe(true);
    expect(facetLabelEquals('ＡＢＣ', 'abc')).toBe(true);
  });

  it('包含关系不算同一个：筛「剧情」不会顺带命中「剧情片」', () => {
    expect(facetLabelEquals('剧情片', '剧情')).toBe(false);
    expect(facetLabelEquals('动作', '动')).toBe(false);
  });

  it('纯符号标签退回字面比较，不会被归一成「全都一样」', () => {
    expect(facetLabelEquals('-', '-')).toBe(true);
    expect(facetLabelEquals('-', '—')).toBe(false);
  });

  it('缺格与空数组都算「没采到」，不参与筛选', () => {
    expect(hasFacetValue(undefined, '剧情')).toBe(false);
    expect(hasFacetValue([], '剧情')).toBe(false);
    expect(hasFacetValue(['喜剧', '剧情'], '剧情')).toBe(true);
  });
});
