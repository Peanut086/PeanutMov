/**
 * 本地片库查询的扫描上限（HM-02B 批次 C）单独成文件。
 *
 * `LOCAL_WORKS_QUERY_SCAN_CAP` 真值是 20000，主用例文件不可能真铺两万行投影来验证触顶；
 * 这里用替身常量（并把批次切成 2 行，让「收工」发生在批边界上）钉两件事：
 * **扫到上限就整批收工，并把「结果可能不全」如实回报给界面**——不是安静地少给；
 * 以及索引不可用时按更小的兜底上限收（SE-03 决策②）。
 * 口径同 `localLibraryOverviewCap.spec.ts`。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({ scanCap: 25, fallbackCap: 6, rebuildBatch: 2 }));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return {
    ...actual,
    LOCAL_WORKS_QUERY_SCAN_CAP: h.scanCap,
    LOCAL_SEARCH_FALLBACK_SCAN_CAP: h.fallbackCap,
    LOCAL_WORKS_REBUILD_BATCH: h.rebuildBatch,
  };
});

const ROOT = 'lr:a';

function work(dirPath: string, over: Partial<LocalWorkRecord> = {}): LocalWorkRecord {
  return {
    workId: stableId('lw', ROOT, dirPath),
    rootId: ROOT,
    dirPath,
    title: dirPath,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: 100,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
    ...over,
  };
}

async function seed(n: number): Promise<void> {
  await localWorksRepo.replaceRoot(
    ROOT,
    Array.from({ length: n }, (_, i) => work(`片${i}`, { lastScannedAt: i + 1 })),
  );
}

beforeEach(async () => {
  await resetAll();
});

it('扫到上限就收工：已扫到的照常给，scanTruncated 说真话', async () => {
  await seed(30);

  const result = await libraryService.queryLocalLibrary({ pageSize: 100 });

  // 批边界 2、上限 25 → 第 13 批（累计 26 行）走完就收工，剩下 4 行不去读
  expect(result.items).toHaveLength(26);
  expect(result.scanTruncated).toBe(true);
});

it('没到上限时不谎报「可能不全」', async () => {
  await seed(24);

  const result = await libraryService.queryLocalLibrary({ pageSize: 100 });

  expect(result.items).toHaveLength(24);
  expect(result.scanTruncated).toBe(false);
  expect(result.hasMore).toBe(false);
});

it('触顶收工后游标仍然成立：续页不会把已列出的行再念一遍', async () => {
  await seed(30);

  const first = await libraryService.queryLocalLibrary({ pageSize: 20 });
  const second = await libraryService.queryLocalLibrary({ pageSize: 20, cursor: first.nextCursor });

  const ids = [...first.items, ...second.items].map((i) => i.workId);
  expect(first.items).toHaveLength(20);
  expect(second.items).toHaveLength(6);
  expect(new Set(ids).size).toBe(26);
  expect(first.scanTruncated).toBe(true);
  expect(second.scanTruncated).toBe(true);
});

/**
 * SE-03 决策②：索引不可用时走的是**另一条**更小的预算（`LOCAL_SEARCH_FALLBACK_SCAN_CAP`）。
 *
 * 阶梯管不到这条路径（没有倒排就没有档位），沿用两万行等于让大库每次敲字都付满 ~800ms。
 * 替身里 fallback 6 < scan 25，所以「用错了上限」和「上限没生效」都会立刻显形：
 * 前者让下面这条变 26 行，后者让无关键词那几条变 6 行。
 */
it('索引没建好时按兜底上限收工：更少行数 + scanTruncated 说真话', async () => {
  await seed(12);

  const result = await libraryService.queryLocalLibrary({ keyword: '片', pageSize: 100 });

  expect(result.indexMissing).toBe(true);
  expect(result.items).toHaveLength(6);
  expect(result.scanTruncated).toBe(true);
});
