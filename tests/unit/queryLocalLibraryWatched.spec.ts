/**
 * 「最近观看」排序键与它的触顶披露（SE-02 批次 C）。
 *
 * 这一列的数据不在投影表里，而是现扫 kv 的 `local-progress:*` 前缀取 `max(updatedAt)`（决策 U2①），
 * 所以它比别的排序键多两条要钉的规矩：
 * 1. **只在真要它的时候读**——整段前缀扫描的代价随续播键数走，按「最近扫描」排的那一轮不该付；
 * 2. **读不全就整轮退场**——键数触顶时半截观看时间排出来的「最近看过」会随翻页变，比不排更糟，
 *    所以退回 `lastScannedAt` 并单独报 `watchPartial`，与 `metadataPartial` 同形态、各说各话。
 *    带关键词时只降次级键，相关度主键谁都不许碰（决策 U5①）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KV_PREFIX_LOCAL_PROGRESS, localProgressKeyOf } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';
import type { LocalProgressRecord } from '@/types/playbackLocator';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({ watchCap: 20_000 }));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  // 取数值而不是快照：同一模块里要跑「默认上限」和「触顶」两组，后者把上限压到个位数
  return {
    ...actual,
    get LOCAL_LAST_WATCHED_SCAN_CAP() {
      return h.watchCap;
    },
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

function progress(
  dirPath: string,
  episodeKey: string,
  updatedAt: number,
  over: Partial<LocalProgressRecord> = {},
): Promise<void> {
  const record: LocalProgressRecord = {
    positionSec: 120,
    durationSec: 600,
    fileId: `lf:${dirPath}:${episodeKey}`,
    updatedAt,
    ...over,
  };
  return kvRepo.set(localProgressKeyOf(stableId('lw', ROOT, dirPath), episodeKey), record);
}

/** `LIBRARY_MIN_PAGE_SIZE` 是 20，铺够 45 行才会真的出现页边界 */
const PAGE = 20;

async function collectAll(direction: 'asc' | 'desc'): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 10; pages += 1) {
    const page = await libraryService.queryLocalLibrary({
      sort: { by: 'lastWatchedAt', direction },
      pageSize: PAGE,
      cursor,
    });
    seen.push(...page.items.map((i) => i.title));
    if (!page.hasMore) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('翻页没收敛');
}

beforeEach(async () => {
  h.watchCap = 20_000;
  await resetAll();
});

describe('按最近观看排', () => {
  it('看过的按最后一次落盘时刻排，没看过的留末尾且不随升降翻面', async () => {
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { lastScannedAt: 110 }),
      work('乙', { lastScannedAt: 120 }),
      work('丙', { lastScannedAt: 130 }),
      work('丁', { lastScannedAt: 140 }),
    ]);
    await progress('甲', 'S01E01', 500);
    await progress('丙', 'S01E01', 900);

    const desc = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'desc' } });
    const asc = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'asc' } });

    expect(desc.items.map((i) => i.title).slice(0, 2)).toEqual(['丙', '甲']);
    expect(asc.items.map((i) => i.title).slice(0, 2)).toEqual(['甲', '丙']);
    for (const page of [desc, asc]) {
      // 未知那两行（没看过 / 本轮无记录）恒在末尾，彼此顺序不作断言：它们之间没有可比的真相
      expect(new Set(page.items.map((i) => i.title).slice(2))).toEqual(new Set(['乙', '丁']));
      expect(page.watchPartial).toBe(false);
    }
  });

  it('同一部多条续播键取最后一次，列表项原样带出时刻', async () => {
    await localWorksRepo.replaceRoot(ROOT, [work('士兵突击')]);
    await progress('士兵突击', 'S01E01', 700);
    await progress('士兵突击', 'S01E07', 1_500);
    await progress('士兵突击', 'S02E01', 900);

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'desc' } });

    expect(result.items[0]).toMatchObject({ title: '士兵突击', lastWatchedAt: 1_500 });
  });

  it('不按键里没有「|」的畸形键不会被认成某部作品的记录', async () => {
    await localWorksRepo.replaceRoot(ROOT, [work('甲'), work('乙', { lastScannedAt: 300 })]);
    // 没有分隔符的键（历史遗留或别的写入方）整条跳过：宁可漏认，也不错认成另一部作品
    await kvRepo.set(`${KV_PREFIX_LOCAL_PROGRESS}lw:no-pipe`, {
      positionSec: 1,
      durationSec: 2,
      fileId: 'lf:x',
      updatedAt: 9_999,
    });

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'desc' } });

    expect(result.watchPartial).toBe(false);
    expect(result.items.map((i) => i.title)).toEqual(['乙', '甲']);
    expect(result.items.every((i) => i.lastWatchedAt === null)).toBe(true);
  });

  it('翻页不重不漏，未知行每一轮都收在同一端', async () => {
    const rows = Array.from({ length: 45 }, (_, i) =>
      work(`片${String(i).padStart(2, '0')}`, { lastScannedAt: i }),
    );
    await localWorksRepo.replaceRoot(ROOT, rows);
    // 每 5 行留一行没看过：未知行散在已知值里，翻页比较器一旦分叉最容易在这里露馅
    const unseen = new Set(rows.filter((_, i) => i % 5 === 0).map((r) => r.title));
    for (const [i, row] of rows.entries()) {
      if (unseen.has(row.title)) continue;
      await progress(row.title, 'S01E01', i * 10);
    }

    for (const direction of ['asc', 'desc'] as const) {
      const seen = await collectAll(direction);
      expect(seen).toHaveLength(45);
      expect(new Set(seen).size).toBe(45);
      const unknownTail = seen.slice(45 - unseen.size);
      expect(new Set(unknownTail)).toEqual(unseen);
    }
  });

  it('本轮没按这一列排时整段扫描都不发生', async () => {
    const spy = vi.spyOn(kvRepo, 'scanPrefix');
    await localWorksRepo.replaceRoot(ROOT, [work('甲'), work('乙', { lastScannedAt: 300 })]);

    const result = await libraryService.queryLocalLibrary({});

    expect(spy).not.toHaveBeenCalled();
    expect(result.watchPartial).toBe(false);
    // 没读 ≠ 没看过：这一格在界面上不能念成「没看过」，只能在真要它的那一轮说话
    expect(result.items.every((i) => i.lastWatchedAt === null)).toBe(true);
  });
});

describe('续播键触顶（watchPartial）', () => {
  it('主键降回最近扫描，顺序与披露位一起如实', async () => {
    h.watchCap = 2;
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { lastScannedAt: 100 }),
      work('乙', { lastScannedAt: 300 }),
      work('丙', { lastScannedAt: 200 }),
    ]);
    // 观看时间的降序与扫描时间的降序刻意取成不同形状，否则「退回了哪一列」这条断言是空的
    await progress('甲', 'S01E01', 9_000);
    await progress('乙', 'S01E01', 7_000);
    await progress('丙', 'S01E01', 8_000);

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'desc' } });

    expect(result.watchPartial).toBe(true);
    // 真用了观看数据会是 甲 丙 乙；退回 lastScannedAt 才是 乙(300) 丙(200) 甲(100)
    expect(result.items.map((i) => i.title)).toEqual(['乙', '丙', '甲']);
    expect(result.items.every((i) => i.lastWatchedAt === null)).toBe(true);
  });

  it('带关键词时只降次级键，相关度主键不动', async () => {
    h.watchCap = 1;
    await localWorksRepo.replaceRoot(ROOT, [
      work('士兵突击', { lastScannedAt: 100 }),
      work('火线突击', { lastScannedAt: 900 }),
      work('突击日记', { lastScannedAt: 500 }),
    ]);
    await progress('士兵突击', 'S01E01', 9_000);
    await progress('火线突击', 'S01E01', 8_000);
    await progress('突击日记', 'S01E01', 7_000);

    const result = await libraryService.queryLocalLibrary({
      keyword: '突击',
      sort: { by: 'lastWatchedAt', direction: 'desc' },
    });

    expect(result.watchPartial).toBe(true);
    // 主键没动 = 相关度还在最前：`突击日记` 以「突击」开头，整名与双字片段各贡献一份权重（8 分）
    // 压过另两个只命中 `突击` 片段的（各 4 分）——它的扫描时间只有 500，靠观看键排在第二才是真降级。
    // 并列那两行由次级键断开，次级键被降成扫描时间，降序即 900 > 100
    expect(result.items.map((i) => i.title)).toEqual(['突击日记', '火线突击', '士兵突击']);
  });

  it('没触顶时上限之内的键全部生效', async () => {
    h.watchCap = 3;
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { lastScannedAt: 100 }),
      work('乙', { lastScannedAt: 300 }),
    ]);
    await progress('甲', 'S01E01', 1_000);
    await progress('乙', 'S01E01', 2_000);

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'lastWatchedAt', direction: 'desc' } });

    expect(result.watchPartial).toBe(false);
    expect(result.items.map((i) => i.title)).toEqual(['乙', '甲']);
  });
});
