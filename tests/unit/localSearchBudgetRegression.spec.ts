/**
 * SE-03 批次 D：基准数据集上的**回归哨兵**（不是性能结论）
 *
 * 这份用例跑在 happy-dom + fake-indexeddb 上，索引实现、CPU、磁盘都和真机两回事，
 * 所以它**不能**用来回答「搜索卡不卡」——那句由 `scripts/bench-local-search.cjs` 出的
 * 基准报告回答（1k/10k/50k 三档，均值/中位/p95/波动）。
 *
 * 它只管一件事：**别悄悄退化一个数量级**。四条都是相对量：
 * 1. 一轮查询的倒排扫行数不超过「阶梯各档 maxTokens × 单 token 行上限」之和——这是
 *    「不许 `getAll`」的量化形态（不读全库不等于读得少，两个都得有人钉）；
 * 2. 候选点查的成本方向恒成立：开点查时投影读行数 ≤ 候选数，关点查时 = 整根行数；
 * 3. 行/部不超过 `LOCAL_SEARCH_TOKENS_PER_WORK`，分词失控膨胀时这里先响；
 * 4. 整批基准词的中位耗时在硬截止的常数倍以内——**这条只抓数量级**，
 *    真慢到用户可感知的是真机，那由报告说。
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { MAX_ROWS_PER_TOKEN, localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { libraryService } from '@/services/libraryService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { searchDiagnostics } from '@/services/searchDiagnostics';
import {
  LOCAL_SEARCH_DEGRADE_LADDER,
  LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS,
  LOCAL_SEARCH_TOKENS_PER_WORK,
} from '@/shared/constants';
import { BENCH_KEYWORDS, seedDataset, type DatasetSpec } from '../../bench/localSearchDataset';

import { resetAll } from './helpers';

/** 规模取 800：够让热面孔落在同一个 token 上，又不至于把单测跑成分钟级 */
const SPEC: DatasetSpec = { works: 800, rootId: 'lr:bench-regression', seed: 20_261_210, filesPerWork: 0 };

/** 阶梯每档最多扫多少行（`maxTokens` × 单 token 行上限），四轮加总就是一轮的天花板 */
const LADDER_ROW_BOUND = LOCAL_SEARCH_DEGRADE_LADDER.reduce((sum, rung) => sum + rung.maxTokens * MAX_ROWS_PER_TOKEN, 0);

async function waitIndexReady(timeoutMs = 120_000): Promise<void> {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    const self = localSearchIndexService.statuses.value[SPEC.rootId];
    if (self && (self.state === 'ready' || self.state === 'failed')) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  await resetAll();
  searchDiagnostics.__reset();
  await seedDataset(SPEC);
  localSearchIndexService.start();
  localSearchIndexService.requestRebuild(SPEC.rootId);
  await waitIndexReady();
});

describe('SE-03 基准数据集回归哨兵', () => {
  it('索引建起来了，且行/部没超过分词上限', async () => {
    const rows = await localSearchIndexRepo.count();
    expect(rows).toBeGreaterThan(0);
    expect(rows / SPEC.works).toBeLessThanOrEqual(LOCAL_SEARCH_TOKENS_PER_WORK);
    expect(await localSearchIndexService.available()).toBe(true);
  });

  it('每个基准词的扫行数都在阶梯工作上界以内（没有偷偷读全库）', async () => {
    for (const keyword of BENCH_KEYWORDS) {
      searchDiagnostics.__reset();
      const result = await libraryService.queryLocalLibrary({ keyword, pageSize: 60 });
      const sample = searchDiagnostics.samples().at(-1);
      expect(sample, keyword).toBeDefined();
      expect(sample!.visited).toBeLessThanOrEqual(LADDER_ROW_BOUND);
      // 投影侧要么按候选点查、要么整根游标，都不许超过库本身行数
      expect(sample!.scanned).toBeLessThanOrEqual(SPEC.works);
      expect(result.items.length).toBeLessThanOrEqual(60);
    }
  });

  it('候选点查的成本方向恒成立：开 = 候选数级，关 = 整根', async () => {
    libraryService.setLocalCandidateLookup(true);
    searchDiagnostics.__reset();
    await libraryService.queryLocalLibrary({ keyword: '警察', pageSize: 60 });
    const on = searchDiagnostics.samples().at(-1)!;

    libraryService.setLocalCandidateLookup(false);
    searchDiagnostics.__reset();
    await libraryService.queryLocalLibrary({ keyword: '警察', pageSize: 60 });
    const off = searchDiagnostics.samples().at(-1)!;

    expect(on.scanned).toBeLessThanOrEqual(on.candidates);
    expect(off.scanned).toBe(SPEC.works);
    // 批次 C 只换读法：同一批候选必须还是那批候选
    expect(on.candidates).toBe(off.candidates);

    libraryService.setLocalCandidateLookup(true);
  });

  it('整批基准词的中位耗时仍在硬截止的常数倍内（只抓数量级，不代表体感）', async () => {
    searchDiagnostics.__reset();
    for (const keyword of BENCH_KEYWORDS) {
      await libraryService.queryLocalLibrary({ keyword, pageSize: 60 });
    }
    const values = searchDiagnostics.samples().map((sample) => sample.totalMs).sort((a, b) => a - b);
    const median = values[Math.floor(values.length / 2)]!;
    expect(median).toBeLessThan(LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS * 4);
  });
});
