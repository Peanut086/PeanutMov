/**
 * SE-03 批次 B：硬截止（`LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS`）单独成文件。
 *
 * 真值 800ms 在 happy-dom + fake-indexeddb 里根本撞不到——要它触发得把每档预算（250+250+120+60）
 * 真跑一遍，那既慢又不稳定。这里把截止换成 `-1`，让**第一档触顶被弃用后必然出闸**，
 * 只钉一件事：阶梯是被时间打断的，不是被行上限打断的，两者都得说得出名字。
 *
 * 这条路径也是 `tooMany` 与 `degradeLevel === 0` 能同时出现的唯一入口——
 * 界面文案要按「没降档但结果过多」念，不能假设降了档才叫多。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { searchDiagnostics } from '@/services/searchDiagnostics';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, LOCAL_SEARCH_QUERY_TOP_K: 4, LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS: -1 };
});

const ROOT = 'lr:deadline';

async function seed(count: number): Promise<void> {
  const works: LocalWorkRecord[] = Array.from({ length: count }, (_, i) => ({
    workId: stableId('lw', ROOT, `片${i}`),
    rootId: ROOT,
    dirPath: `片${i}`,
    title: `片${i}`,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: i + 1,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
  }));
  await localWorksRepo.replaceRoot(ROOT, works);
  await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
  await localSearchIndexRepo.replaceRoot(
    ROOT,
    works.map((item) => ({ token: '士兵', workId: item.workId, rootId: ROOT, field: 'title' as const, weight: 4 })),
  );
}

beforeEach(async () => {
  await resetAll();
  searchDiagnostics.__reset();
});

it('撞硬截止时只试过一档就收手，并把原因写成 deadline', async () => {
  await seed(50);

  const hit = await localSearchIndexService.queryWithLadder('士兵');

  expect(hit).toMatchObject({ level: 0, attempts: 1, partial: true, tooMany: true, stopReason: 'deadline' });
  // 阶梯没跑完，但手里这一档的候选照给——不是白屏也不是空结果
  expect(hit.scores.size).toBeGreaterThan(0);
  expect(searchDiagnostics.counters().levelRejects[0]).toBe(1);
});

it('硬截止下的查询照样落到样本里，且旗标成对出现（partial 与 tooMany 同真、档位为 0）', async () => {
  await seed(50);

  const result = await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });

  expect(result.indexMissing).toBe(false);
  expect(result.indexPartial).toBe(true);
  expect(result.tooMany).toBe(true);
  expect(result.degradeLevel).toBe(0);
  expect(result.items.length).toBeGreaterThan(0);

  const last = searchDiagnostics.samples().at(-1);
  expect(last).toMatchObject({ path: 'index', level: 0, attempts: 1, stopReason: 'deadline', tooMany: true });
});
