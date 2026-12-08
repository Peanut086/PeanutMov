/**
 * 本地片库查询的元数据触顶（MD-02）单独成文件。
 *
 * `LOCAL_METADATA_SCAN_CAP` 真值是 20000，主用例文件不会为它铺两万行元数据。这里用替身
 * 常量只钉一件事：**半截元数据不参与年代/类型维度，并且如实回报 `metadataPartial`**——
 * 拿不完整的全表排出来的「年代序」会随翻页变，比不排更糟（口径同 `queryLocalLibraryCap.spec.ts`）。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { libraryService } from '@/services/libraryService';
import { stableId } from '@/shared/id';
import type { LocalWorkMetadata, LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({ metaCap: 2 }));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, LOCAL_METADATA_SCAN_CAP: h.metaCap };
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

function meta(dirPath: string, year: number): LocalWorkMetadata {
  const workId = stableId('lw', ROOT, dirPath);
  return {
    workId,
    rootId: ROOT,
    dirPath,
    year,
    mediaKind: 'movie',
    provenance: {},
    nfoPath: `${dirPath}/movie.nfo`,
    nfoFileId: `lf:${dirPath}`,
    nfoRevision: 1,
    builtAt: 2_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
  };
}

beforeEach(async () => {
  await resetAll();
  await localWorksRepo.replaceRoot(ROOT, [
    work('甲', { lastScannedAt: 100 }),
    work('乙', { lastScannedAt: 300 }),
    work('丙', { lastScannedAt: 200 }),
  ]);
  await workMetadataRepo.replaceRoot(ROOT, [meta('甲', 1997), meta('乙', 2015), meta('丙', 2020)]);
});

it('元数据行数触顶：退回扫描时间排序并标 metadataPartial', async () => {
  const result = await libraryService.queryLocalLibrary({ sort: { by: 'year', direction: 'desc' } });

  expect(result.metadataPartial).toBe(true);
  expect(result.items.map((i) => i.title)).toEqual(['乙', '丙', '甲']);
});

it('带关键词时触顶只吃掉年代那一格：相关度排序不许跟着退回扫描时间', async () => {
  await localWorksRepo.replaceRoot(ROOT, [
    work('士兵突击', { lastScannedAt: 300 }),
    work('士兵', { lastScannedAt: 100 }),
  ]);

  // 年代筛选让整表元数据必须读，于是触顶；此时排序走的是相关度，与年代那格无关
  const result = await libraryService.queryLocalLibrary({
    keyword: '士兵',
    yearRange: { from: 2010, to: null },
  });

  expect(result.metadataPartial).toBe(true);
  // 退回扫描时间会把「士兵突击」排前面（它扫得更晚），相关度序里精确命中必须在最前
  expect(result.items.map((i) => i.title)).toEqual(['士兵', '士兵突击']);
  expect(result.indexMissing).toBe(true);
});

it('触顶那年带筛选也不参与：结果等于没筛，而不是拿半截数据筛出「只剩两部」', async () => {
  const result = await libraryService.queryLocalLibrary({ yearRange: { from: 2010, to: null } });

  expect(result.metadataPartial).toBe(true);
  expect(result.items.map((i) => i.title)).toEqual(['乙', '丙', '甲']);
});

it('类型同理：触顶时按类型筛不会把人挡在门外', async () => {
  const result = await libraryService.queryLocalLibrary({ mediaKind: 'movie' });

  expect(result.metadataPartial).toBe(true);
  expect(result.items).toHaveLength(3);
});

it('触顶只影响年代/类型那一轮：不碰这两个维度的查询照旧报 false', async () => {
  const yearQuery = await libraryService.queryLocalLibrary({ yearRange: { from: 2010, to: null } });
  expect(yearQuery.metadataPartial).toBe(true); // 3 行元数据 > 上限 2

  const plain = await libraryService.queryLocalLibrary({});
  expect(plain.metadataPartial).toBe(false);
});
