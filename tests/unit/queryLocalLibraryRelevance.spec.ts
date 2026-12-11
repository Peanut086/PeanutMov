/**
 * SE-02 批次 A：本地片库搜索口径统一。
 *
 * 钉三件此前没有闸门的事：
 * 1. **索引路径与回退路径同序**（决策 U1①）。此前回退用 `scoreRelevance` 的四档、索引用
 *    权重求和，同一片库「建了索引」与「没建索引」会给出两种顺序，用户读成索引坏了；
 * 2. **精确整名命中仍然在最前**，且两路一致（那份加分在查询期加，不进存储，所以不必升索引版本）；
 * 3. **相关度同分时按用户选的排序排**，并且两键游标翻页不重不漏——批次 A 把带关键词的游标从
 *    `值|workId` 升级成 `v2|相关度|次级值|workId`。游标只活在会话里（不写进地址），所以形态
 *    可以换，但「翻一遍 = 全量一次」这条必须测。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { libraryService } from '@/services/libraryService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { tokenizeWork } from '@/services/localSearchTokenizer';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';
import { resetAll } from './helpers';

const ROOT = 'lr:se02a';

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

/** 与真实索引同构：走 `tokenizeWork` 生成倒排行，不手写权重，免得测的是桩而不是代码 */
async function seedIndex(rows: LocalWorkRecord[]): Promise<void> {
  await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
  const out = rows.flatMap((item) =>
    tokenizeWork({
      workId: item.workId,
      rootId: ROOT,
      title: item.title,
      dirPath: item.dirPath,
      parsedTitle: item.parsedTitle ?? null,
      fileNames: [],
    }).rows,
  );
  await localSearchIndexRepo.replaceRoot(ROOT, out);
  // SE-03 把 `available()` 的结果按状态写入口缓存，测试直写 repo 不经过 `setStatus`，
  // 不显式作废就会一直拿着上一轮（建索引之前那次查询）的「不可用」。同 `resetAll()` 的处理。
  localSearchIndexService.__reset();
}

/** 片名相同、目录不同的三行：token 完全一致 ⇒ 相关度必然并列，次级键说了算 */
const tiedWorks = [
  work('d/a', { title: '士兵突击', lastScannedAt: 100 }),
  work('d/b', { title: '士兵突击', lastScannedAt: 300 }),
  work('d/c', { title: '士兵突击', lastScannedAt: 200 }),
];

/** 精确命中 + 包含命中 + 无关行，用来验两路同序与精确优先 */
const mixedWorks = [
  work('士兵突击'),
  work('士兵突击前传'),
  work('我的团长我的团'),
  ...tiedWorks,
];

describe('SE-02 批次 A：索引与回退同尺、同分按用户所选排序', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('同一片库带同一关键词：有索引与没索引给出完全相同的顺序', async () => {
    await localWorksRepo.replaceRoot(ROOT, mixedWorks);

    const fallback = await libraryService.queryLocalLibrary({ keyword: '士兵突击', pageSize: 50 });
    expect(fallback.indexMissing).toBe(true);

    await seedIndex(mixedWorks);
    const indexed = await libraryService.queryLocalLibrary({ keyword: '士兵突击', pageSize: 50 });
    expect(indexed.indexMissing).toBe(false);

    expect(indexed.items.map((i) => i.workId)).toEqual(fallback.items.map((i) => i.workId));
    // 无关的那部剧两条路都不该出现（命中判据是求和分 > 0，不是「库里都有」）
    expect(indexed.items.some((i) => i.title === '我的团长我的团')).toBe(false);
  });

  it('精确整名命中排在包含命中之前，两条路径都一样', async () => {
    await localWorksRepo.replaceRoot(ROOT, mixedWorks);

    const fallback = await libraryService.queryLocalLibrary({ keyword: '士兵突击', pageSize: 50 });
    expect(fallback.items[0]?.title).toBe('士兵突击');

    await seedIndex(mixedWorks);
    const indexed = await libraryService.queryLocalLibrary({ keyword: '士兵突击', pageSize: 50 });
    expect(indexed.items[0]?.title).toBe('士兵突击');
    expect(indexed.items.findIndex((i) => i.title === '士兵突击前传')).toBeGreaterThan(0);
  });

  it('相关度同分时按用户选的排序排，不再只看 workId', async () => {
    await localWorksRepo.replaceRoot(ROOT, tiedWorks);

    const desc = await libraryService.queryLocalLibrary({
      keyword: '士兵突击',
      pageSize: 50,
      sort: { by: 'lastScannedAt', direction: 'desc' },
    });
    const asc = await libraryService.queryLocalLibrary({
      keyword: '士兵突击',
      pageSize: 50,
      sort: { by: 'lastScannedAt', direction: 'asc' },
    });

    expect(desc.items.map((i) => i.dirPath)).toEqual(['d/b', 'd/c', 'd/a']);
    expect(asc.items.map((i) => i.dirPath)).toEqual(['d/a', 'd/c', 'd/b']);
  });

  it('两键游标翻到底：不重不漏，顺序与一次读全量一致', async () => {
    // `LIBRARY_MIN_PAGE_SIZE` 是 20，所以真要走出翻页得铺够二十几行同分作品
    const many = Array.from({ length: 24 }, (_, i) =>
      work(`d/${String(i + 1).padStart(2, '0')}`, { title: '士兵突击', lastScannedAt: (i + 1) * 10 }),
    );
    await localWorksRepo.replaceRoot(ROOT, many);

    const full = await libraryService.queryLocalLibrary({
      keyword: '士兵突击',
      sort: { by: 'lastScannedAt', direction: 'desc' },
    });
    expect(full.items).toHaveLength(24);

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 8; page += 1) {
      const hit = await libraryService.queryLocalLibrary({
        keyword: '士兵突击',
        cursor,
        sort: { by: 'lastScannedAt', direction: 'desc' },
      });
      expect(hit.items.length, `第 ${page + 1} 页该有条目`).toBeGreaterThan(0);
      seen.push(...hit.items.map((i) => i.dirPath));
      if (!hit.hasMore) break;
      expect(hit.nextCursor, `第 ${page + 1} 页该带游标`).toBeTruthy();
      cursor = hit.nextCursor;
    }
    expect(seen).toEqual(full.items.map((i) => i.dirPath));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('形态坏了的游标从头开始，不会拿半截键比大小漏掉整页', async () => {
    await localWorksRepo.replaceRoot(ROOT, tiedWorks);

    const first = await libraryService.queryLocalLibrary({ keyword: '士兵突击', pageSize: 2 });
    // 旧形态（单值）游标带到两键排序里：次级值无从得知，只能当没给游标
    const legacy = `${first.items[0]?.dirPath}${'|'}${stableId('lw', ROOT, 'd/a')}`;
    const second = await libraryService.queryLocalLibrary({
      keyword: '士兵突击',
      pageSize: 2,
      cursor: legacy,
    });
    expect(second.items.map((i) => i.dirPath)).toEqual(first.items.map((i) => i.dirPath));
  });
});
