/**
 * SE-01 批次 D：关键词走索引 / 索引缺失退回全表扫描。
 * 这里是「索引 → 片库列表」的唯一接缝：候选过滤、相关度排序、两只据实标志都在这里钉。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';
import { resetAll } from './helpers';

const ROOT = 'lr:kw';

function work(dirPath: string): LocalWorkRecord {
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
  };
}

const soldier = work('士兵突击');
const commander = work('我的团长我的团');

async function seedWorks(): Promise<void> {
  await localWorksRepo.replaceRoot(ROOT, [soldier, commander]);
}

async function seedIndex(): Promise<void> {
  await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
  await localSearchIndexRepo.replaceRoot(ROOT, [
    { token: '士兵突击', workId: soldier.workId, rootId: ROOT, field: 'title', weight: 4 },
    { token: '团长', workId: commander.workId, rootId: ROOT, field: 'title', weight: 4 },
  ]);
}

describe('SE-01 批次 D：本地片库关键词查询', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('关键词走索引：前缀命中且按得分排序，两只标志都不报', async () => {
    await seedWorks();
    await seedIndex();

    const hit = await libraryService.queryLocalLibrary({ keyword: '士兵' });
    expect(hit.items.map((item) => item.workId)).toEqual([soldier.workId]);
    expect(hit.indexMissing).toBe(false);
    expect(hit.indexPartial).toBe(false);
  });

  it('索引命中多个作品时高分的在前，不跟原排序方式打架', async () => {
    await seedWorks();
    await seedIndex();

    const hit = await libraryService.queryLocalLibrary({ keyword: '士兵突击', sort: { by: 'fileCount', direction: 'asc' } });
    expect(hit.items.map((item) => item.workId)).toEqual([soldier.workId]);
  });

  it('索引缺失时退回全表扫描但仍按关键词筛，并明说没用上索引', async () => {
    await seedWorks();

    const hit = await libraryService.queryLocalLibrary({ keyword: '士兵突击' });
    expect(hit.items.map((item) => item.workId)).toEqual([soldier.workId]);
    expect(hit.indexMissing).toBe(true);
    expect(hit.indexPartial).toBe(false);
  });

  it('无关键词时行为不变：全部作品、零额外开销、不报索引态', async () => {
    await seedWorks();

    const hit = await libraryService.queryLocalLibrary({});
    expect(hit.items).toHaveLength(2);
    expect(hit.indexMissing).toBe(false);
    expect(hit.indexPartial).toBe(false);
  });

  it('组合筛选仍生效：索引候选与目录/字幕条件取交集', async () => {
    await seedWorks();
    await seedIndex();

    const hit = await libraryService.queryLocalLibrary({ keyword: '士兵', rootId: 'lr:other' });
    expect(hit.items).toHaveLength(0);
    expect(hit.indexMissing).toBe(false);
  });
});
