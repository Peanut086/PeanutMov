import { beforeEach, describe, expect, it } from 'vitest';

import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import type { LocalSearchIndexRow } from '@/types';
import { resetSearchIndex } from '../unit/helpers';

const row = (token: string, workId: string, rootId = 'r1', weight = 4): LocalSearchIndexRow => ({
  token,
  workId,
  rootId,
  field: 'title',
  weight,
});

describe('SE-01 批次 B：本地搜索倒排仓储', () => {
  beforeEach(async () => {
    await resetSearchIndex();
  });

  it('整根替换先删旧行，跨根不动', async () => {
    await localSearchIndexRepo.replaceRoot('r1', [row('士兵', 'w1')]);
    await localSearchIndexRepo.replaceRoot('r2', [row('士兵', 'w2', 'r2')]);
    await localSearchIndexRepo.replaceRoot('r1', [row('突击', 'w3')]);

    const hit = await localSearchIndexRepo.queryTokens(['士兵', '突击']);
    expect([...hit.scores.keys()].sort()).toEqual(['w2', 'w3']);
    expect(await localSearchIndexRepo.count()).toBe(2);
  });

  it('复合主键下 token 前缀区间命中，并把多个 token 的权重累加', async () => {
    await localSearchIndexRepo.replaceRoot('r1', [
      row('士兵突击', 'w1'),
      row('士兵', 'w1', 'r1', 2),
      row('士兵突击', 'w2', 'r1', 1),
    ]);
    const hit = await localSearchIndexRepo.queryTokens(['士兵']);
    expect(hit.scores.get('w1')).toBe(6);
    expect(hit.scores.get('w2')).toBe(1);
    expect(hit.partial).toBe(false);
  });

  it('命中按得分降序、同分按 workId 稳定排序并受 topK 约束', async () => {
    await localSearchIndexRepo.replaceRoot('r1', [row('a', 'w1'), row('a', 'w2', 'r1', 3), row('a', 'w3', 'r1', 2)]);
    const hit = await localSearchIndexRepo.queryTokens(['a'], { limit: 2 });
    expect([...hit.scores.entries()]).toEqual([
      ['w1', 4],
      ['w2', 3],
    ]);
  });

  it('触行上限时 partial 为真，不静默少给', async () => {
    const rows = Array.from({ length: 2100 }, (_, i) => row('a', `w${i}`));
    await localSearchIndexRepo.replaceRoot('r1', rows);
    const hit = await localSearchIndexRepo.queryTokens(['a']);
    expect(hit.partial).toBe(true);
    expect(hit.scores.size).toBe(200);
  });

  it('移除根只清该根，clearAll 清空整库', async () => {
    await localSearchIndexRepo.replaceRoot('r1', [row('a', 'w1')]);
    await localSearchIndexRepo.replaceRoot('r2', [row('a', 'w2', 'r2')]);
    expect(await localSearchIndexRepo.deleteByRoot('r1')).toBe(1);
    expect(await localSearchIndexRepo.count()).toBe(1);
    await localSearchIndexRepo.clearAll();
    expect(await localSearchIndexRepo.count()).toBe(0);
  });
});
