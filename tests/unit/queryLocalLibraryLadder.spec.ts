/**
 * SE-03 批次 B/C：降级阶梯与候选点查（**替身常量**）。
 *
 * 真值下要触发一次触顶得铺两千行倒排（`MAX_ROWS_PER_TOKEN = LOCAL_SEARCH_QUERY_TOP_K * 10`），
 * 这里把 `LOCAL_SEARCH_QUERY_TOP_K` 换成 4 → 每 token 上限 40 行，六十行就能把四档全压触顶。
 * 阶梯本身的 topK 仍是真值（200/80/30，常量在 `constants.ts` 求值时就固化了），
 * 所以「越降越窄」这条形状是被真的走了一遍，不是靠替身凑出来的绿。
 * （每档实际上限是 `min(MAX_ROWS_PER_TOKEN, topK × 10)`：本文件被替身压到 40 行，
 *  真值下 L2/L3 会各自收窄到 800 / 300 行——那条规则单独由 `localSearchIndexRepo.spec.ts` 钉。）
 *
 * 只钉五件事：
 * 1. 没触顶 → 一档收手（`attempts` 1、`level` 0、两只旗标都假）——快路径与 SE-01 同形；
 * 2. 全档触顶 → `tooMany` + 降到最后一档，但**结果不空白**（不白屏这条验收的单元形态）；
 * 3. 每一档的弃用都留了计数（观测层不是装饰）；
 * 4. 候选点查与全表扫描给出**同一批作品**（批次 C 只换读法，不换答案）；
 * 5. 点查把 `scanned` 从整根降到候选数，且**仍受 `rootId` 约束**。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { searchDiagnostics } from '@/services/searchDiagnostics';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalSearchIndexRow, LocalWorkRecord } from '@/types';
import { resetAll } from './helpers';

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, LOCAL_SEARCH_QUERY_TOP_K: 4 };
});

const ROOT = 'lr:ladder';
const OTHER = 'lr:other';

function work(rootId: string, dirPath: string, scanned: number): LocalWorkRecord {
  return {
    workId: stableId('lw', rootId, dirPath),
    rootId,
    dirPath,
    title: dirPath,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: scanned,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
  };
}

function hitRow(workId: string, rootId: string, token = '士兵', field: LocalSearchIndexRow['field'] = 'title'): LocalSearchIndexRow {
  return { token, workId, rootId, field, weight: 4 };
}

/** 铺 `count` 部作品，并把它们都挂到同一个 token 上（倒排每 token 上限 40 行 → 50 部就触顶） */
async function seed(count: number, indexed = count): Promise<LocalWorkRecord[]> {
  const works = Array.from({ length: count }, (_, i) => work(ROOT, `片${i}`, i + 1));
  await localWorksRepo.replaceRoot(ROOT, works);
  await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
  await localSearchIndexRepo.replaceRoot(
    ROOT,
    works.slice(0, indexed).map((item) => hitRow(item.workId, ROOT)),
  );
  return works;
}

beforeEach(async () => {
  await resetAll();
  searchDiagnostics.__reset();
  libraryService.setLocalCandidateLookup(true);
});

describe('SE-03 降级阶梯', () => {
  it('没触顶就一档收手：不降档、不报错、两只旗标都假', async () => {
    await seed(3);

    const hit = await localSearchIndexService.queryWithLadder('士兵');
    expect(hit).toMatchObject({ level: 0, attempts: 1, partial: false, tooMany: false, stopReason: 'none' });
    expect(hit.scores.size).toBe(3);
    expect(hit.tokens).toBe(1);

    const result = await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });
    expect(result.items).toHaveLength(3);
    expect(result.degradeLevel).toBe(0);
    expect(result.tooMany).toBe(false);
    expect(result.indexPartial).toBe(false);
    expect(result.indexMissing).toBe(false);
  });

  it('每档都触顶时降到最后一档，并明确说「结果过多」', async () => {
    await seed(50);

    const result = await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });

    expect(result.indexMissing).toBe(false);
    expect(result.indexPartial).toBe(true);
    expect(result.tooMany).toBe(true);
    expect(result.degradeLevel).toBe(3);
    // 超预算不白屏：候选仍然给了用户，只是如实说这不完整
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.length).toBeLessThanOrEqual(30);
  });

  it('降档的代价进了计数：四档各弃用一次、最后一档被采纳', async () => {
    await seed(50);

    await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });

    const counters = searchDiagnostics.counters();
    expect(counters.levelRejects.slice(0, 4)).toEqual([1, 1, 1, 1]);
    expect(counters.levelHits[3]).toBe(1);
    expect(counters.tooMany).toBe(1);
    expect(counters.byPath.index).toBe(1);
    const last = searchDiagnostics.samples().at(-1);
    expect(last).toMatchObject({ path: 'index', level: 3, attempts: 4, stopReason: 'token_cap' });
    // 阶梯的成本是累加的：四档各扫 40 行
    expect(last?.visited).toBe(160);
    expect(last?.candidates).toBeLessThanOrEqual(30);
  });

  it('索引里没有这个词时不降档：空候选是「没有」，不是「太多」', async () => {
    await seed(50);

    const result = await libraryService.queryLocalLibrary({ keyword: '不存在的片名', pageSize: 100 });

    expect(result.items).toHaveLength(0);
    expect(result.tooMany).toBe(false);
    expect(result.degradeLevel).toBe(0);
  });
});

describe('SE-03 候选点查（批次 C）', () => {
  it('点查与全表扫描给出同一批作品，只有扫行数不同', async () => {
    await seed(300, 6);

    const viaLookup = await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });
    const scannedByLookup = searchDiagnostics.samples().at(-1)?.scanned;

    libraryService.setLocalCandidateLookup(false);
    const viaScan = await libraryService.queryLocalLibrary({ keyword: '士兵', pageSize: 100 });
    const scannedByScan = searchDiagnostics.samples().at(-1)?.scanned;

    expect(viaLookup.items.map((item) => item.workId)).toEqual(viaScan.items.map((item) => item.workId));
    expect(viaLookup.items).toHaveLength(6);
    expect(scannedByLookup).toBe(6);
    expect(scannedByScan).toBe(300);
    // 点查路径不再受 20k 游标影响，因此不该谎报「可能没列全」
    expect(viaLookup.scanTruncated).toBe(false);
    expect(viaScan.scanTruncated).toBe(false);
  });

  it('点查仍受 rootId 约束：别的根的同名候选不会串进来', async () => {
    await seed(3);
    const other = work(OTHER, '片0', 5);
    await localWorksRepo.replaceRoot(OTHER, [other]);
    await localSearchIndexRepo.replaceRoot(OTHER, [hitRow(other.workId, OTHER)]);

    const onlyRoot = await libraryService.queryLocalLibrary({ keyword: '士兵', rootId: ROOT, pageSize: 100 });

    expect([...onlyRoot.items.map((item) => item.workId)].sort()).toEqual(
      Array.from({ length: 3 }, (_, i) => stableId('lw', ROOT, `片${i}`)).sort(),
    );
  });

  it('无关键词的浏览不受点查影响：照旧整根游标', async () => {
    await seed(12);

    const result = await libraryService.queryLocalLibrary({ pageSize: 100 });

    expect(result.items).toHaveLength(12);
    const last = searchDiagnostics.samples().at(-1);
    expect(last).toMatchObject({ path: 'plain', scanned: 12 });
  });
});
