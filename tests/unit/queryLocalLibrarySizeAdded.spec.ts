/**
 * 「文件大小 / 最近添加」两个排序键（SE-02 批次 B）单独成文件。
 *
 * 这两列与 `year` / `versionCount` 同属**可空数值**：任一视频读不到体积就整行未知（决策 U7①），
 * 新口径之前建的投影行压根没有这两格。要钉的是两件事——
 * 1. 未知恒排末尾且**不随升降翻面**：把「还不知道」塞进 3GB 与 5GB 之间，用户会当成真值读；
 * 2. 排序与翻页跳过用的是同一个比较器：两处一旦分叉，未知行会既不在上一页也不在下一页。
 *    所以每个键都跑一遍「翻到底不重不漏」，而不是只断言第一页顺序。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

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

/** `LIBRARY_MIN_PAGE_SIZE` 是 20，所以分页用例必须铺够 45 行才真的出现页边界 */
const PAGE = 20;
const TOTAL = 45;

/** 每 6 行留一行没体积：未知行散在已知值中间，翻页时最容易被比较器分叉坑到 */
function sizeRows(): LocalWorkRecord[] {
  return Array.from({ length: TOTAL }, (_, i) =>
    work(`片${String(i).padStart(2, '0')}`, {
      totalSize: i % 6 === 0 ? null : i * 1_000,
      addedAt: i * 10,
    }),
  );
}

function titlesOf(rows: LocalWorkRecord[]): string[] {
  return rows.map((r) => r.title);
}

async function collectAll(by: 'totalSize' | 'addedAt', direction: 'asc' | 'desc'): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 10; pages += 1) {
    const page = await libraryService.queryLocalLibrary({ sort: { by, direction }, pageSize: PAGE, cursor });
    seen.push(...page.items.map((i) => i.title));
    if (!page.hasMore) return seen;
    cursor = page.nextCursor;
  }
  throw new Error('翻页没收敛');
}

beforeEach(async () => {
  await resetAll();
});

describe('按文件大小排', () => {
  it('已知值按数值排，未知行留在末尾且不随升降翻面', async () => {
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { totalSize: 100 }),
      work('乙', { totalSize: null }),
      work('丙', { totalSize: 300 }),
      work('丁'), // 存量行没有这一格
    ]);

    const desc = await libraryService.queryLocalLibrary({ sort: { by: 'totalSize', direction: 'desc' } });
    const asc = await libraryService.queryLocalLibrary({ sort: { by: 'totalSize', direction: 'asc' } });

    expect(desc.items.map((i) => i.title).slice(0, 2)).toEqual(['丙', '甲']);
    expect(asc.items.map((i) => i.title).slice(0, 2)).toEqual(['甲', '丙']);
    for (const page of [desc, asc]) {
      expect(new Set(page.items.map((i) => i.title).slice(2))).toEqual(new Set(['乙', '丁']));
    }
  });

  it('翻页不重不漏，未知行每一轮都收在同一端', async () => {
    const rows = sizeRows();
    await localWorksRepo.replaceRoot(ROOT, rows);
    const unknown = titlesOf(rows.filter((r) => r.totalSize === null));

    for (const direction of ['asc', 'desc'] as const) {
      const seen = await collectAll('totalSize', direction);
      expect(seen).toHaveLength(TOTAL);
      expect(new Set(seen).size).toBe(TOTAL);
      expect(new Set(seen.slice(TOTAL - unknown.length))).toEqual(new Set(unknown));
      const known = rows
        .filter((r) => r.totalSize !== null)
        .sort((a, b) => (a.totalSize ?? 0) - (b.totalSize ?? 0))
        .map((r) => r.title);
      expect(seen.slice(0, known.length)).toEqual(direction === 'asc' ? known : known.slice().reverse());
    }
  });

  it('列表项带出两格，界面才知道该念「3.4 GB」还是「大小未知」', async () => {
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { totalSize: 1_500, addedAt: 77 }),
      work('乙', { totalSize: null }),
      work('丙'),
    ]);

    const result = await libraryService.queryLocalLibrary({});
    const byTitle = new Map(result.items.map((i) => [i.title, i]));

    expect(byTitle.get('甲')).toMatchObject({ totalSize: 1_500, addedAt: 77 });
    // 显式未知与「这一行还是旧投影」都给 `null`：界面上是同一句话，不分成两种值
    expect(byTitle.get('乙')?.totalSize).toBeNull();
    expect(byTitle.get('丙')?.totalSize).toBeNull();
    expect(byTitle.get('丙')?.addedAt).toBeNull();
  });
});

describe('按入库时间排', () => {
  it('最早的 firstSeenAt 说了算，缺格的行恒在末尾', async () => {
    await localWorksRepo.replaceRoot(ROOT, [
      work('甲', { addedAt: 500 }),
      work('乙', { addedAt: null }),
      work('丙', { addedAt: 900 }),
      work('丁'),
    ]);

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'addedAt', direction: 'desc' } });

    expect(result.items.map((i) => i.title).slice(0, 2)).toEqual(['丙', '甲']);
    expect(new Set(result.items.map((i) => i.title).slice(2))).toEqual(new Set(['乙', '丁']));
  });

  it('翻页不重不漏（升降各一遍）', async () => {
    const rows = sizeRows();
    await localWorksRepo.replaceRoot(ROOT, rows);
    const known = titlesOf(rows).sort(
      (a, b) =>
        (rows.find((r) => r.title === a)?.addedAt ?? 0) - (rows.find((r) => r.title === b)?.addedAt ?? 0),
    );

    for (const direction of ['asc', 'desc'] as const) {
      const seen = await collectAll('addedAt', direction);
      expect(seen).toHaveLength(TOTAL);
      expect(new Set(seen).size).toBe(TOTAL);
      expect(seen).toEqual(direction === 'asc' ? known : known.slice().reverse());
    }
  });
});

describe('两列与关键词共存（批次 A 的次级键）', () => {
  it('相关度并列时按文件大小继续排：顺序由用户选的排序说了算', async () => {
    await localWorksRepo.replaceRoot(ROOT, [
      work('士兵突击', { totalSize: 100 }),
      work('火线突击', { totalSize: 300 }),
      work('爱在突击前', { totalSize: 200 }),
    ]);

    // 索引没建 ⇒ 走回退打分。三个片名里「突击」都只作为词内双字片段命中（没有整名相等，
    // 也没有以它开头），所以相关度同分，顺序必须由用户选的「按文件大小」决定
    const result = await libraryService.queryLocalLibrary({
      keyword: '突击',
      sort: { by: 'totalSize', direction: 'desc' },
    });

    expect(result.indexMissing).toBe(true);
    expect(result.items.map((i) => i.title)).toEqual(['火线突击', '爱在突击前', '士兵突击']);
  });
});
