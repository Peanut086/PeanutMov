/**
 * SE-03 批次 B：查询 token 的**重要性排序**（降级阶梯按它截断）。
 *
 * 这里只钉三件事，都是「阶梯能不能按预期收手」的前提：
 * 1. token **集合**与 `tokenizeQuery` 完全一致——第 0 档的召回必须与 SE-01 逐字节相同；
 * 2. 顺序是 整串 → 连续段 → 双字片段，于是「只留第 1 个 token」等于「按片名整串找」，
 *    而不是留下某个字典序靠前的两字片段（那才是 L3 档真正想要的行为）；
 * 3. 上限照旧生效，超长查询不会展开出无界个 token。
 */
import { describe, expect, it } from 'vitest';

import { tokenizeQuery, tokenizeQueryRanked } from '@/services/localSearchTokenizer';
import { LOCAL_SEARCH_QUERY_MAX_TOKENS } from '@/shared/constants';

const KIND_RANK: Record<string, number> = { whole: 0, run: 1, bigram: 2 };

describe('tokenizeQueryRanked', () => {
  it('纯中文片名：整串排第一，其余都是双字片段', () => {
    const ranked = tokenizeQueryRanked('士兵突击');
    expect(ranked[0]).toMatchObject({ token: '士兵突击', kind: 'whole' });
    expect(ranked.map((item) => item.kind)).toEqual(['whole', 'bigram', 'bigram', 'bigram']);
  });

  it('中英混排：英文连续段排在双字片段之前', () => {
    const ranked = tokenizeQueryRanked('Dune 沙丘');
    expect(ranked[0]?.kind).toBe('whole');
    const kinds = ranked.map((item) => KIND_RANK[item.kind] as number);
    expect([...kinds].sort((a, b) => a - b)).toEqual(kinds);
    expect(ranked.some((item) => item.token === 'dune' && item.kind === 'run')).toBe(true);
  });

  it('同一 token 以多种身份出现时取最像片名的那一档', () => {
    // 「沙丘」既是整串（查询只有它）也是 CJK 连续段：不能因为后写入就退化成 run
    const ranked = tokenizeQueryRanked('沙丘');
    expect(ranked.find((item) => item.token === '沙丘')?.kind).toBe('whole');
  });

  it('token 集合与 tokenizeQuery 一致（第 0 档召回不变）', () => {
    for (const keyword of ['士兵突击', 'Dune 沙丘', '阿凡达：水之道', '2012']) {
      expect(new Set(tokenizeQueryRanked(keyword).map((item) => item.token))).toEqual(
        new Set(tokenizeQuery(keyword)),
      );
    }
  });

  it('受查询 token 上限约束', () => {
    const ranked = tokenizeQueryRanked('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十');
    expect(ranked.length).toBeLessThanOrEqual(LOCAL_SEARCH_QUERY_MAX_TOKENS);
  });
});
