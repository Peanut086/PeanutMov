/**
 * SE-03 批次 A：观测层本体。
 *
 * 方案验收写着「所有降级都有可观测计数」与「基准报告包含均值、中位数、p95 和波动」——
 * 这两句都落在这个文件里，所以它必须被单独钉住，而不是靠基准跑分顺带发现。
 * 纯内存：用例之间靠 `__reset()` 隔离，不碰任何仓储（决策 D3 规定它也不许碰）。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { LOCAL_SEARCH_DEGRADE_LADDER, LOCAL_SEARCH_DIAG_RING_SIZE } from '@/shared/constants';
import { searchDiagnostics, statsOf } from '@/services/searchDiagnostics';
import type { SearchQuerySample } from '@/services/searchDiagnostics';

function sample(over: Partial<Omit<SearchQuerySample, 'id'>> & { id: number } = { id: 1 }): Omit<SearchQuerySample, 'at' | 'renderMs'> & { id: number } {
  return {
    path: 'index',
    keywordLen: 4,
    tokens: 4,
    level: 0,
    attempts: 1,
    stopReason: 'none',
    indexMissing: false,
    indexPartial: false,
    tooMany: false,
    visited: 10,
    candidates: 3,
    scanned: 3,
    matched: 3,
    indexMs: 2,
    totalMs: 8,
    ...over,
  };
}

beforeEach(() => {
  searchDiagnostics.__reset();
});

describe('statsOf', () => {
  it('空样本集全 0，不是 NaN（报告里「没测到」要能读成「没测到」）', () => {
    expect(statsOf([])).toEqual({ count: 0, mean: 0, median: 0, p95: 0, min: 0, max: 0, stdev: 0 });
  });

  it('均值 / 中位 / p95（最近秩）/ 波动', () => {
    const stats = statsOf([10, 20, 30, 40, 50]);
    expect(stats).toMatchObject({ count: 5, mean: 30, median: 30, p95: 50, min: 10, max: 50 });
    expect(stats.stdev).toBeCloseTo(Math.sqrt(200), 3);
  });

  it('偶数样本取中间两数平均，乱序输入不影响结果', () => {
    expect(statsOf([4, 1, 3, 2]).median).toBe(2.5);
    expect(statsOf([50, 10, 30, 20, 40])).toEqual(statsOf([10, 20, 30, 40, 50]));
  });

  it('单样本时五个数重合', () => {
    expect(statsOf([7])).toMatchObject({ count: 1, mean: 7, median: 7, p95: 7, min: 7, max: 7, stdev: 0 });
  });
});

describe('searchDiagnostics 的读数', () => {
  it('每条样本都进环形缓冲，计数按路径与档位分别累计', () => {
    const first = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id: first }));
    const second = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id: second, path: 'scan', indexMissing: true }));
    const third = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id: third, path: 'plain', level: 0 }));

    const counters = searchDiagnostics.counters();
    expect(counters.queries).toBe(3);
    expect(counters.byPath).toEqual({ index: 1, scan: 1, plain: 1 });
    expect(counters.indexMissing).toBe(1);
    expect(counters.levelHits).toHaveLength(LOCAL_SEARCH_DEGRADE_LADDER.length);
    // 第 0 档也要计数：报告需要「未降级采纳数」来证明阶梯没被误用
    expect(counters.levelHits[0]).toBe(3);
  });

  it('降档重跑的代价记在 reject，与采纳的档位分开', () => {
    searchDiagnostics.noteLevelReject(0);
    searchDiagnostics.noteLevelReject(1);
    const id = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id, level: 2, attempts: 3, stopReason: 'token_cap', indexPartial: true, tooMany: false }));

    const counters = searchDiagnostics.counters();
    expect(counters.levelRejects.slice(0, 3)).toEqual([1, 1, 0]);
    expect(counters.levelHits[2]).toBe(1);
    expect(counters.indexPartial).toBe(1);
    expect(counters.tooMany).toBe(0);
  });

  it('超出环形上限只丢最旧的，样本数封顶', () => {
    for (let i = 0; i < LOCAL_SEARCH_DIAG_RING_SIZE + 5; i += 1) {
      searchDiagnostics.recordQuery(sample({ id: searchDiagnostics.begin(), totalMs: i }));
    }
    const samples = searchDiagnostics.samples();
    expect(samples).toHaveLength(LOCAL_SEARCH_DIAG_RING_SIZE);
    expect(samples[0]?.totalMs).toBe(5);
    // 计数不受环影响：它是「一共发生过几次」，不是「还记得几次」
    expect(searchDiagnostics.counters().queries).toBe(LOCAL_SEARCH_DIAG_RING_SIZE + 5);
  });

  it('取消的那一轮不留样本、只留计数（否则 p95 被用户行为污染）', () => {
    searchDiagnostics.noteAbort();
    searchDiagnostics.noteAbort();
    expect(searchDiagnostics.samples()).toHaveLength(0);
    expect(searchDiagnostics.counters().aborted).toBe(2);
  });

  it('渲染耗时只回填最近一条，且一条只回填一次', () => {
    const id = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id }));
    searchDiagnostics.attachRenderMs();
    const afterFirst = searchDiagnostics.samples()[0]?.renderMs;
    expect(typeof afterFirst).toBe('number');
    searchDiagnostics.attachRenderMs();
    expect(searchDiagnostics.samples()[0]?.renderMs).toBe(afterFirst);
  });

  it('没有样本时回填不报错，也不会凭空造一条', () => {
    searchDiagnostics.attachRenderMs();
    expect(searchDiagnostics.samples()).toHaveLength(0);
  });

  it('建索引读数按结局分类，Worker 降级批次累加', () => {
    searchDiagnostics.recordBuild({ id: searchDiagnostics.begin(), rootId: 'r1', outcome: 'rebuilt', works: 10, rows: 400, durationMs: 50, tokenizeMs: 30, workerFallbackBatches: 2 });
    searchDiagnostics.recordBuild({ id: searchDiagnostics.begin(), rootId: 'r1', outcome: 'partial', works: 0, rows: 0, durationMs: 5, tokenizeMs: 0, workerFallbackBatches: 0 });
    searchDiagnostics.recordBuild({ id: searchDiagnostics.begin(), rootId: 'r2', outcome: 'failed', works: 0, rows: 0, durationMs: 5, tokenizeMs: 1, workerFallbackBatches: 0 });

    const counters = searchDiagnostics.counters();
    expect(counters).toMatchObject({ builds: 3, buildPartial: 1, buildFailed: 1, workerFallbackBatches: 2 });
    expect(searchDiagnostics.builds()).toHaveLength(3);
  });

  it('snapshot 给出五组统计，且交出去的是副本', () => {
    const id = searchDiagnostics.begin();
    searchDiagnostics.recordQuery(sample({ id, totalMs: 12, indexMs: 4, visited: 40, scanned: 6 }));
    searchDiagnostics.attachRenderMs();
    const snap = searchDiagnostics.snapshot();
    expect(snap.stats.totalMs.count).toBe(1);
    expect(snap.stats.totalMs.mean).toBe(12);
    expect(snap.stats.renderMs.count).toBe(1);
    expect(Object.keys(snap.counters).length).toBeGreaterThan(0);

    snap.samples[0]!.candidates = 999;
    expect(searchDiagnostics.samples()[0]?.candidates).toBe(3);
  });
});
