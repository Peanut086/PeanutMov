/**
 * 字幕侧车索引上限（决策 U2 的配套闸门）单独成文件。
 *
 * `LOCAL_OVERVIEW_SUBTITLE_CAP` 真值是 4000，主用例文件不可能真铺 4000 条字幕来验证触顶；
 * 而整体替换常量又会污染同文件里那些正常配对用例。这里只放一个替身常量的隔离环境。
 *
 * 要锁的行为是「**超限就整批不给标记**」，不是「超限就不给超出的那几条标记」：
 * 游标是按主键序走的，先读到的目录进了索引、后读到的没进——若只丢超出部分，
 * 界面上的「含字幕」就变成「取决于遍历顺序」的假事实，比整批不显示更糟。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { localLibraryOverviewService, __resetLocalLibraryOverview } from '@/services/localLibraryOverviewService';
import { __resetLocalScanService } from '@/services/localScanService';
import type { LocalFileEntry, LocalScanRun } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({ recentLimit: 5, subtitleCap: 3 }));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return {
    ...actual,
    LOCAL_OVERVIEW_RECENT_LIMIT: h.recentLimit,
    LOCAL_OVERVIEW_SUBTITLE_CAP: h.subtitleCap,
  };
});

const ROOT = 'lr:local-fs:Movies';

function makeRun(): LocalScanRun {
  return {
    id: 'run-1',
    rootId: ROOT,
    generation: 1,
    state: 'completed',
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: {
      seen: 0,
      written: 0,
      skippedByExt: 0,
      dirs: 1,
      failedDirs: 0,
      skippedByDepth: 0,
    },
    currentDir: null,
    startedAt: 100,
    updatedAt: 200,
    finishedAt: 200,
    errorCode: null,
    errorMessage: null,
  };
}

function makeFile(relativePath: string, kind: LocalFileEntry['kind'], firstSeenAt = 1): LocalFileEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return {
    id: `${ROOT}/${relativePath}`,
    rootId: ROOT,
    relativePath,
    name,
    ext: dot > 0 ? name.slice(dot + 1).toLowerCase() : '',
    kind,
    documentId: null,
    mimeType: null,
    size: 1024,
    mtimeMs: 1,
    firstSeenAt,
    lastSeenAt: firstSeenAt,
    lastScanId: 'run-1',
  };
}

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  __resetLocalLibraryOverview();
  await scanRunRepo.save(makeRun());
});

it('替身生效：上限内照常配对', async () => {
  await localFileRepo.putBatch([
    makeFile('a.mp4', 'video', 10),
    makeFile('a.srt', 'subtitle'),
    makeFile('b.mp4', 'video', 9),
  ]);

  const { recent } = await localLibraryOverviewService.overviewOf(ROOT);

  expect(recent.map((f) => [f.name, f.hasSubtitle])).toEqual([
    ['a.mp4', true],
    ['b.mp4', false],
  ]);
});

it('字幕条数触顶：整批都不给标记，而不是只丢遍历到上限之后的那几条', async () => {
  // 上限 3：a.srt 明明存在且排在前两位，也必须跟着一起变成"不知道"
  await localFileRepo.putBatch([
    makeFile('a.mp4', 'video', 10),
    makeFile('a.srt', 'subtitle', 1),
    makeFile('b.srt', 'subtitle', 1),
    makeFile('c.srt', 'subtitle', 1),
    makeFile('d.srt', 'subtitle', 1),
  ]);

  const overview = await localLibraryOverviewService.overviewOf(ROOT);

  expect(overview.kindCounts.subtitle).toBe(4);
  expect(overview.recent).toHaveLength(1);
  expect(overview.recent[0]?.name).toBe('a.mp4');
  expect(overview.recent[0]?.hasSubtitle).toBeNull();
});

it('最近入库同样受替身后的 TopK 约束', async () => {
  await localFileRepo.putBatch(
    Array.from({ length: h.recentLimit + 4 }, (_, i) =>
      makeFile(`v${String(i).padStart(2, '0')}.mp4`, 'video', i),
    ),
  );

  const { total, recent } = await localLibraryOverviewService.overviewOf(ROOT);

  expect(total).toBe(h.recentLimit + 4);
  expect(recent).toHaveLength(h.recentLimit);
  expect(recent[0]?.name).toBe(`v${String(h.recentLimit + 3).padStart(2, '0')}.mp4`);
});
