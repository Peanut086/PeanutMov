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
    // `budgetMs: Infinity`：这一条要钉的是**行上限**那一道闸，不是时间闸。
    // 全量串行跑时 2000 行游标偶发越过默认 250ms，会把它顶成 `budget`，
    // 收手原因就变成机器负载的函数（时间闸单独由下面那条钉）。
    const hit = await localSearchIndexRepo.queryTokens(['a'], { budgetMs: Number.POSITIVE_INFINITY });
    expect(hit.partial).toBe(true);
    expect(hit.scores.size).toBe(200);
    // SE-03：收手原因与触顶个数都要说得出名字，降级阶梯按它决定要不要重跑
    expect(hit.stopReason).toBe('token_cap');
    expect(hit.cappedTokens).toBe(1);
    expect(hit.visited).toBe(2_000);
    expect(hit.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('SE-03：单 token 的扫行上限跟着候选数收，降档才真降工作量', async () => {
    const noisy = Array.from({ length: 2_100 }, (_, i) => row('a', `w${i}`));
    await localSearchIndexRepo.replaceRoot('r1', noisy);
    // 只要 5 个候选 → 走 50 行收手。上限固定 2000 行时（19k 档实测），四档各扫满 2000 行，
    // 候选缩到 30 而扫行量一分没少，「降级」就成了把同一条慢查询重跑四遍。
    const narrow = await localSearchIndexRepo.queryTokens(['a'], { limit: 5, budgetMs: Number.POSITIVE_INFINITY });
    expect(narrow.visited).toBe(50);
    expect(narrow.scores.size).toBe(5);
    expect(narrow.stopReason).toBe('token_cap');
    // 不传 limit（= 第 0 档）时仍是 SE-01 的 2000 行口径，历史召回结论不受影响
    const base = await localSearchIndexRepo.queryTokens(['a'], { budgetMs: Number.POSITIVE_INFINITY });
    expect(base.visited).toBe(2_000);
  });

  it('SE-03：一个高频 token 触顶只截它自己，其余 token 照查', async () => {
    const noisy = Array.from({ length: 2_100 }, (_, i) => row('a', `w${i}`));
    await localSearchIndexRepo.replaceRoot('r1', [...noisy, row('b', 'rare', 'r1', 4)]);
    const hit = await localSearchIndexRepo.queryTokens(['a', 'b'], { budgetMs: Number.POSITIVE_INFINITY });
    expect(hit.stopReason).toBe('token_cap');
    // 旧口径在这里会 `break outer`，`rare` 那行根本读不到——高频词把整次搜索打空
    expect(hit.scores.get('rare')).toBe(4);
  });

  it('SE-03：时间预算到了是整档收手，和行上限的「只截一个 token」不是一回事', async () => {
    const rows = Array.from({ length: 300 }, (_, i) => row('a', `w${i}`));
    await localSearchIndexRepo.replaceRoot('r1', [...rows, row('b', 'rare', 'r1', 4)]);
    // `budgetMs: 0` = 第一次配额检查（每 256 行）就让闸；不用等真时钟走
    const hit = await localSearchIndexRepo.queryTokens(['a', 'b'], { budgetMs: 0 });
    expect(hit.stopReason).toBe('budget');
    expect(hit.partial).toBe(true);
    expect(hit.cappedTokens).toBe(0);
    expect(hit.visited).toBe(256);
    // 整档收手：后面的 token 一个都不读，这正是「已经慢了别再往下跑」的口径
    expect(hit.scores.get('rare')).toBeUndefined();
  });

  it('SE-03：`fields` 白名单只放行内字段的打分，扫行数照实计', async () => {
    await localSearchIndexRepo.replaceRoot('r1', [
      { ...row('a', 'byTitle'), field: 'title' },
      { ...row('a', 'byFileName'), field: 'fileName', weight: 1 },
    ]);
    const hit = await localSearchIndexRepo.queryTokens(['a'], { fields: ['title'] });
    expect([...hit.scores.keys()]).toEqual(['byTitle']);
    expect(hit.visited).toBe(2);
    expect(hit.partial).toBe(false);
    // 不传白名单 = 两个字段都算（SE-01 的既有口径没变）
    const all = await localSearchIndexRepo.queryTokens(['a']);
    expect(all.scores.size).toBe(2);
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
