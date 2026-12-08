/**
 * 本地片库查询（HM-02C + MD-01 批次 D）：`libraryService.queryLocalLibrary`。
 *
 * 这一层是「投影表 → 界面列表」的唯一通道，用例分三类：
 * 1. **据实**：能筛能排的维度（根/字幕/可用性/workIds + lastScannedAt/title/fileCount/year）逐条钉；
 *    给不出真值的两格（封面 MD-03、版本数 PL-01）一律 `null`，不许拿 `0`/`'other'` 冒充「这片没有封面/没有版本」。
 * 2. **分页不变量**：游标续页不重不漏、同值行有确定先后、游标那行被重建删掉后仍能续；
 *    换排序方式时旧游标不会把人带到莫名其妙的深处。
 * 3. **不越界**：`versionCount` 还等 PL-01，三种来源都判不出的那三类类型也没有可信来源，
 *    两者不参与筛选与排序但必须被 `localIgnoredDimensions()` 报出来（脏地址悄悄吃掉 = 用户以为筛过了）；
 *    「类型 / 年代」生效的口径是**只筛认得出来源的行**，认不出的不 match 也不进结果。
 *
 * 年代与类型有两个来源（`workMetadata` 与投影行自己的推断值），单独一组用例钉优先级：
 * 「用户确认 > nfo > 文件名推断」，以及「三个来源都没说清就是未知」。
 *
 * 触顶（`LOCAL_WORKS_QUERY_SCAN_CAP` 真值 20000）在 `queryLocalLibraryCap.spec.ts` 用替身常量单独跑。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { libraryService } from '@/services/libraryService';
import { AppError } from '@/shared/errors';
import { stableId } from '@/shared/id';
import { localIgnoredDimensions, normalizeLibraryQuery } from '@/types/libraryQuery';
import type { LocalWorkMetadata, LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

const ROOT_A = 'lr:a';
const ROOT_B = 'lr:b';

function work(rootId: string, dirPath: string, over: Partial<LocalWorkRecord> = {}): LocalWorkRecord {
  return {
    workId: stableId('lw', rootId, dirPath),
    rootId,
    dirPath,
    title: dirPath ? dirPath.slice(dirPath.lastIndexOf('/') + 1) : 'Movies',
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

/** 同一根整根替换（仓储只有这一个写入口，测试也不绕过去直接 put） */
async function seed(rows: LocalWorkRecord[]): Promise<void> {
  const byRoot = new Map<string, LocalWorkRecord[]>();
  for (const row of rows) {
    const list = byRoot.get(row.rootId) ?? [];
    list.push(row);
    byRoot.set(row.rootId, list);
  }
  for (const [rootId, list] of byRoot) await localWorksRepo.replaceRoot(rootId, list);
}

/** 元数据行：三格都缺省 = 「读了 nfo 但里面没写」，与「没有 nfo」在筛选上是同一件事 */
function meta(workId: string, rootId: string, dirPath: string, over: Partial<LocalWorkMetadata> = {}): LocalWorkMetadata {
  return {
    workId,
    rootId,
    dirPath,
    provenance: {},
    nfoPath: `${dirPath}/tvshow.nfo`,
    nfoFileId: `lf:${dirPath}`,
    nfoRevision: 1,
    builtAt: 2_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    ...over,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('queryLocalLibrary 的形状与据实', () => {
  it('投影行映射成列表项：识别结果原样带出，没有可信来源的两格仍是 null', async () => {
    await seed([
      work(ROOT_A, '士兵突击', {
        fileCount: 30,
        lastScannedAt: 500,
        year: 2006,
        mediaKind: 'series',
        episodeCount: 30,
        parseConfidence: 'high',
        needsReviewCount: 2,
      }),
      work(ROOT_A, '没认出来的目录', { fileCount: 1, lastScannedAt: 400 }),
    ]);

    const result = await libraryService.queryLocalLibrary({});

    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toEqual({
      workId: stableId('lw', ROOT_A, '士兵突击'),
      title: '士兵突击',
      poster: null,
      mediaKind: 'series',
      year: 2006,
      rootIds: [ROOT_A],
      dirPath: '士兵突击',
      parseConfidence: 'high',
      needsReviewCount: 2,
      episodeCount: 30,
      fileCount: 30,
      versionCount: null,
      hasSubtitle: false,
      hasMissing: false,
      hasPermissionIssue: false,
      lastScannedAt: 500,
    });
    // 没算过识别的存量行（DB v11）：`null` 而不是 `0` / `'other'`，界面上是「未识别」
    expect(result.items[1]).toMatchObject({
      mediaKind: null,
      year: null,
      episodeCount: null,
      parseConfidence: null,
      needsReviewCount: 0,
      dirPath: '没认出来的目录',
    });
    // 这一格本批没有任何可信来源：PL-01 版本数（封面自 MD-03 批次 A 起有身份就给）
    expect(result.items[0]).toMatchObject({ poster: null, versionCount: null });
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeNull();
    expect(result.scanTruncated).toBe(false);
  });

  it('空投影表回空列表：与「投影还没建」是两件事（后者由 localIndexState 说）', async () => {
    const result = await libraryService.queryLocalLibrary({});
    expect(result).toEqual({
      items: [],
      nextCursor: null,
      hasMore: false,
      scanTruncated: false,
      metadataPartial: false,
      indexMissing: false,
      indexPartial: false,
    });
  });

  it('rootId 只圈该根，不串到别的根的同名目录', async () => {
    await seed([
      work(ROOT_A, 'Dune'),
      work(ROOT_B, 'Dune', { lastScannedAt: 900 }),
    ]);

    const onlyB = await libraryService.queryLocalLibrary({ rootId: ROOT_B });

    expect(onlyB.items).toHaveLength(1);
    expect(onlyB.items[0]?.workId).toBe(stableId('lw', ROOT_B, 'Dune'));
    const all = await libraryService.queryLocalLibrary({});
    expect(all.items).toHaveLength(2);
  });

  it('hasSubtitle 三态：null 不设限，true/false 各取一侧', async () => {
    await seed([
      work(ROOT_A, '有字幕', { hasSubtitle: true }),
      work(ROOT_A, '没字幕', { hasSubtitle: false }),
    ]);

    expect((await libraryService.queryLocalLibrary({ hasSubtitle: true })).items.map((i) => i.title)).toEqual([
      '有字幕',
    ]);
    expect((await libraryService.queryLocalLibrary({ hasSubtitle: false })).items.map((i) => i.title)).toEqual([
      '没字幕',
    ]);
    expect((await libraryService.queryLocalLibrary({ hasSubtitle: null })).items).toHaveLength(2);
    // 地址里的字符串形态也认（`?sub=1` 回来的是 '1'）
    expect((await libraryService.queryLocalLibrary({ hasSubtitle: '0' as never })).items.map((i) => i.title)).toEqual([
      '没字幕',
    ]);
  });

  it('类型只筛识别出结果的行：未识别的既不 match「电影」也不 match「剧集」', async () => {
    await seed([
      work(ROOT_A, '电影A', { mediaKind: 'movie', lastScannedAt: 300 }),
      work(ROOT_A, '剧集A', { mediaKind: 'series', lastScannedAt: 200 }),
      work(ROOT_A, '没认出来', { lastScannedAt: 100 }),
    ]);

    // 未识别的目录不会「兜底」进任何一档：选了电影就只剩文件名认得出是电影的那些
    expect((await libraryService.queryLocalLibrary({ mediaKind: 'movie' })).items.map((i) => i.title)).toEqual([
      '电影A',
    ]);
    // MD-02 决策 U2 之后，「判得出来源的类型」只有电影/剧集两类：`other` 这类判不出的
    // 不筛成空列表（那会被读成「片库里没有这类」），而是原样返回并由界面明说「未生效」
    const unready = await libraryService.queryLocalLibrary({ mediaKind: 'other' });
    expect(unready.items.map((i) => i.title)).toEqual(['电影A', '剧集A', '没认出来']);
    expect((await libraryService.queryLocalLibrary({ mediaKind: null })).items).toHaveLength(3);
  });

  it('年代区间同样只筛有年份的行，单侧开放也成立', async () => {
    await seed([
      work(ROOT_A, '1994', { year: 1994, lastScannedAt: 500 }),
      work(ROOT_A, '2006', { year: 2006, lastScannedAt: 400 }),
      work(ROOT_A, '2024', { year: 2024, lastScannedAt: 300 }),
      work(ROOT_A, '没年份', { lastScannedAt: 200 }),
    ]);

    const titles = (from: number | null, to: number | null) =>
      libraryService
        .queryLocalLibrary({ yearRange: { from, to } })
        .then((r) => r.items.map((i) => i.title));

    expect(await titles(2000, 2010)).toEqual(['2006']);
    expect(await titles(2000, null)).toEqual(['2006', '2024']);
    expect(await titles(null, 2010)).toEqual(['1994', '2006']);
    // 边界含端点，且「不限」不动任何一边
    expect(await titles(1994, 1994)).toEqual(['1994']);
    expect(await titles(null, null)).toHaveLength(4);
  });

  it('类型/年代与可用性、根筛选是「与」关系，不互相顶掉', async () => {
    await seed([
      work(ROOT_A, 'A可播剧集', { mediaKind: 'series', year: 2006, availableCount: 2, lastScannedAt: 500 }),
      work(ROOT_A, 'A缺文件剧集', { mediaKind: 'series', year: 2006, availableCount: 0, hasMissing: true, lastScannedAt: 400 }),
      work(ROOT_A, 'A电影', { mediaKind: 'movie', year: 2006, availableCount: 1, lastScannedAt: 300 }),
      work(ROOT_B, 'B剧集', { mediaKind: 'series', year: 2006, availableCount: 1, lastScannedAt: 200 }),
    ]);

    const result = await libraryService.queryLocalLibrary({
      rootId: ROOT_A,
      mediaKind: 'series',
      yearRange: { from: 2000, to: 2010 },
      availability: 'missing',
    });

    expect(result.items.map((i) => i.title)).toEqual(['A缺文件剧集']);
  });

  it('availability 只看视频：海报/nfo 缺失不算作品缺失', async () => {
    await seed([
      work(ROOT_A, '全好', { availableCount: 2, lastScannedAt: 400 }),
      work(ROOT_A, '有缺失', { availableCount: 1, hasMissing: true, lastScannedAt: 300 }),
      work(ROOT_A, '要权限', { availableCount: 0, hasPermissionIssue: true, lastScannedAt: 200 }),
      work(ROOT_A, '全不可用', { availableCount: 0, lastScannedAt: 100 }),
    ]);

    const titles = async (availability: 'available' | 'missing' | 'permission_required') =>
      (await libraryService.queryLocalLibrary({ availability })).items.map((i) => i.title);

    expect(await titles('available')).toEqual(['全好', '有缺失']);
    expect(await titles('missing')).toEqual(['有缺失']);
    expect(await titles('permission_required')).toEqual(['要权限']);
  });

  it('workIds 命中集合内且**按展示序**返回，重复 id 不重复出条目', async () => {
    await seed([
      work(ROOT_A, '甲', { lastScannedAt: 300 }),
      work(ROOT_A, '乙', { lastScannedAt: 100 }),
      work(ROOT_A, '丙', { lastScannedAt: 200 }),
    ]);
    const wanted = [stableId('lw', ROOT_A, '甲'), stableId('lw', ROOT_A, '丙')];

    const result = await libraryService.queryLocalLibrary({ workIds: [...wanted, wanted[0]] });

    expect(result.items.map((i) => i.title)).toEqual(['甲', '丙']);
  });

  it('pageSize 越界回落到合法区间（脏地址不能把整表读回来）', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => work(ROOT_A, `片${i}`));
    await seed(rows);

    expect((await libraryService.queryLocalLibrary({ pageSize: 1 })).items).toHaveLength(5);
    expect(normalizeLibraryQuery({ pageSize: 1 }).pageSize).toBe(20);
    expect(normalizeLibraryQuery({ pageSize: 10_000 }).pageSize).toBe(100);
    expect(normalizeLibraryQuery({ pageSize: null }).pageSize).toBe(30);
  });
});

describe('queryLocalLibrary 排序', () => {
  beforeEach(async () => {
    await seed([
      work(ROOT_A, 'Chapters 2', { lastScannedAt: 100, fileCount: 3 }),
      work(ROOT_A, 'Chapters 10', { lastScannedAt: 300, fileCount: 1 }),
      work(ROOT_A, '苹果', { lastScannedAt: 200, fileCount: 2 }),
    ]);
  });

  it('默认按 lastScannedAt 倒序', async () => {
    const result = await libraryService.queryLocalLibrary({});
    expect(result.items.map((i) => i.title)).toEqual(['Chapters 10', '苹果', 'Chapters 2']);
  });

  it('title 升序走数字感知比较（Chapters 2 排在 Chapters 10 前）', async () => {
    const asc = await libraryService.queryLocalLibrary({ sort: { by: 'title', direction: 'asc' } });
    const titles = asc.items.map((i) => i.title);
    // 只钉「数字段按数值比」这一件事：字符串 `Chapters 10` < `Chapters 2`，
    // 而拉丁与汉字的相对先后取决于运行环境 locale，不该由用例锁死
    expect(titles).toHaveLength(3);
    expect(titles.indexOf('Chapters 2')).toBeLessThan(titles.indexOf('Chapters 10'));
    const desc = await libraryService.queryLocalLibrary({ sort: { by: 'title', direction: 'desc' } });
    expect(desc.items.map((i) => i.title)).toEqual([...titles].reverse());
  });

  it('fileCount 排序', async () => {
    const result = await libraryService.queryLocalLibrary({ sort: { by: 'fileCount', direction: 'asc' } });
    expect(result.items.map((i) => i.fileCount)).toEqual([1, 2, 3]);
  });

  it('year 排序：没识别出年份的一律垫底，升序降序都一样', async () => {
    await seed([
      work(ROOT_A, '1994', { year: 1994, lastScannedAt: 500 }),
      work(ROOT_A, '2024', { year: 2024, lastScannedAt: 400 }),
      work(ROOT_A, '2006', { year: 2006, lastScannedAt: 300 }),
      work(ROOT_A, '没年份甲', { lastScannedAt: 200 }),
      work(ROOT_A, '没年份乙', { lastScannedAt: 100 }),
    ]);

    const asc = await libraryService.queryLocalLibrary({ sort: { by: 'year', direction: 'asc' } });
    const desc = await libraryService.queryLocalLibrary({ sort: { by: 'year', direction: 'desc' } });

    // 「还不知道」不能被夹在两个真年份中间：那会被读成「这部确实是 0 年」
    expect(asc.items.map((i) => i.year)).toEqual([1994, 2006, 2024, null, null]);
    expect(desc.items.map((i) => i.year)).toEqual([2024, 2006, 1994, null, null]);
    // 垫底那几行之间靠 workId 定序，两轮一致
    expect(asc.items.slice(3).map((i) => i.workId)).toEqual(desc.items.slice(3).map((i) => i.workId));
  });

  it('同值行的先后是确定的（workId 升序），不会每轮随机', async () => {
    await seed([
      work(ROOT_B, '同值甲', { lastScannedAt: 300 }),
      work(ROOT_B, '同值乙', { lastScannedAt: 300 }),
      work(ROOT_B, '同值丙', { lastScannedAt: 300 }),
    ]);

    const first = await libraryService.queryLocalLibrary({ rootId: ROOT_B, sort: { by: 'lastScannedAt' } });
    const again = await libraryService.queryLocalLibrary({ rootId: ROOT_B, sort: { by: 'lastScannedAt' } });

    const expected = [...first.items.map((i) => i.workId)].sort();
    expect(first.items.map((i) => i.workId)).toEqual(expected);
    expect(again.items.map((i) => i.workId)).toEqual(expected);
  });
});

describe('queryLocalLibrary 游标分页', () => {
  /** `LIBRARY_MIN_PAGE_SIZE` 是 20，所以分页用例必须铺够 45 行才真的出现页边界 */
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => work(ROOT_A, `片${String(i).padStart(2, '0')}`, { lastScannedAt: i + 1 }));
  const PAGE = 20;

  /** 按展示序翻到底，返回每行的标题；分页用例用它一次看完「重 / 漏」 */
  async function collectAll(sort: { by: 'lastScannedAt' | 'title' | 'fileCount' | 'year'; direction: 'asc' | 'desc' }) {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await libraryService.queryLocalLibrary({ sort, pageSize: PAGE, cursor });
      seen.push(...page.items.map((i) => i.title));
      if (!page.hasMore) return seen;
      cursor = page.nextCursor;
    }
    throw new Error('翻页没收敛');
  }

  it('逐页取完不重不漏，末页没有游标', async () => {
    await seed(rows(45));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const page = await libraryService.queryLocalLibrary({
        sort: { by: 'lastScannedAt', direction: 'desc' },
        pageSize: PAGE,
        cursor,
      });
      pages += 1;
      seen.push(...page.items.map((i) => i.title));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor, `第 ${pages} 页该带游标`).toBeTruthy();
      cursor = page.nextCursor;
      expect(pages, '不该无限翻页').toBeLessThan(10);
    }

    expect(pages).toBe(3);
    expect(seen).toHaveLength(45);
    expect(new Set(seen).size).toBe(45);
    expect(seen).toEqual(rows(45).map((r) => r.title).reverse());
  });

  it('游标那行在翻页途中被重建删掉：续页既不退回首页也不整页空掉', async () => {
    await seed(rows(45));
    const page1 = await libraryService.queryLocalLibrary({ pageSize: PAGE, sort: { by: 'lastScannedAt', direction: 'desc' } });
    expect(page1.items.map((i) => i.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => `片${String(44 - i).padStart(2, '0')}`),
    );

    // 整根重跑：只剩片00~片29（游标指向的「片25」已经不在了）
    await seed(rows(30));
    const page2 = await libraryService.queryLocalLibrary({
      pageSize: PAGE,
      cursor: page1.nextCursor,
      sort: { by: 'lastScannedAt', direction: 'desc' },
    });

    // 游标是「值 + 主键」的比较，不依赖那一行还存在：从片24 接着往下，而不是回到片44
    expect(page2.items[0]?.title).toBe('片24');
    expect(page2.items.map((i) => i.title)).not.toContain('片25');
    expect(page2.items).toHaveLength(20);
  });

  it('目录名带竖线时游标仍解析正确（按最后一个竖线切）', async () => {
    const pipeRows = Array.from({ length: 25 }, (_, i) =>
      work(ROOT_A, `片|${String(i).padStart(2, '0')}`, { lastScannedAt: 100 }),
    );
    await seed(pipeRows);

    const page1 = await libraryService.queryLocalLibrary({ pageSize: PAGE, sort: { by: 'title', direction: 'asc' } });
    expect(page1.items[19]?.title).toBe('片|19');
    expect(page1.nextCursor).toContain('片|19|');
    const page2 = await libraryService.queryLocalLibrary({
      pageSize: PAGE,
      cursor: page1.nextCursor,
      sort: { by: 'title', direction: 'asc' },
    });

    expect(page2.items.map((i) => i.title)).toEqual(
      Array.from({ length: 5 }, (_, i) => `片|${String(20 + i).padStart(2, '0')}`),
    );
  });

  it('排序值全并列时靠 workId 续页：同值行不重不漏', async () => {
    const tied = Array.from({ length: 25 }, (_, i) => work(ROOT_B, `同值${i}`, { lastScannedAt: 500 }));
    await seed(tied);
    const expectedOrder = tied.map((r) => r.workId).sort();

    const page1 = await libraryService.queryLocalLibrary({ rootId: ROOT_B, pageSize: PAGE });
    const page2 = await libraryService.queryLocalLibrary({
      rootId: ROOT_B,
      pageSize: PAGE,
      cursor: page1.nextCursor,
    });

    expect(page1.items.map((i) => i.workId)).toEqual(expectedOrder.slice(0, 20));
    expect(page2.items.map((i) => i.workId)).toEqual(expectedOrder.slice(20));
    expect(page2.hasMore).toBe(false);
  });

  it('按年份逐页取完不重不漏：未知年份的哨兵游标不会把真年份吃掉', async () => {
    // 年份散布在 1000–9999 之外还混着未识别行；哨兵 `0` 落在合法区间外才安全
    const mixed = Array.from({ length: 45 }, (_, i) =>
      work(ROOT_A, `片${String(i).padStart(2, '0')}`, { year: i % 3 === 0 ? null : 1990 + i }),
    );
    await seed(mixed);

    const order = await collectAll({ by: 'year', direction: 'asc' });
    expect(order).toHaveLength(45);
    expect(new Set(order).size).toBe(45);

    const yearByTitle = new Map(mixed.map((r) => [r.title, r.year ?? null]));
    const years = order.map((title) => yearByTitle.get(title) ?? null);
    const firstNull = years.indexOf(null);
    expect(firstNull).toBeGreaterThanOrEqual(0);
    // 未识别的都在末尾，且升序时真年份单调递增
    expect(years.slice(0, firstNull).every((y, idx, arr) => idx === 0 || Number(arr[idx - 1]) <= Number(y))).toBe(true);
    expect(years.slice(firstNull).every((y) => y === null)).toBe(true);
  });

  it('畸形游标降级成首页而不是报错（地址是用户可以手改的）', async () => {
    await seed(rows(3));

    const result = await libraryService.queryLocalLibrary({ cursor: '不是游标', pageSize: PAGE });

    expect(result.items.map((i) => i.title)).toEqual(['片02', '片01', '片00']);
  });
});

describe('queryLocalLibrary 的年代与类型（MD-02）', () => {
  /** 甲：1997 电影 / 乙：2015 剧集 / 丙：有 nfo 但没写年份与类型 / 丁：根本没有 nfo */
  async function seedMixed(): Promise<void> {
    await seed([
      work(ROOT_A, '甲', { lastScannedAt: 400 }),
      work(ROOT_A, '乙', { lastScannedAt: 300 }),
      work(ROOT_A, '丙', { lastScannedAt: 200 }),
      work(ROOT_A, '丁', { lastScannedAt: 100 }),
    ]);
    await workMetadataRepo.replaceRoot(ROOT_A, [
      meta(stableId('lw', ROOT_A, '甲'), ROOT_A, '甲', { year: 1997, mediaKind: 'movie' }),
      meta(stableId('lw', ROOT_A, '乙'), ROOT_A, '乙', { year: 2015, mediaKind: 'series', episodeCount: 24 }),
      meta(stableId('lw', ROOT_A, '丙'), ROOT_A, '丙', {}),
    ]);
  }

  it('年代排序把「不知道」钉在同一端：升序降序都垫底，不混进真实年份之间', async () => {
    await seedMixed();

    const desc = await libraryService.queryLocalLibrary({ sort: { by: 'year', direction: 'desc' } });
    // 年份相同的两行（这里都是「不知道」）按 workId 定先后，用例只钉年代那两端
    expect(desc.items.map((i) => i.title).slice(0, 2)).toEqual(['乙', '甲']);
    expect(desc.items.map((i) => i.year)).toEqual([2015, 1997, null, null]);

    const asc = await libraryService.queryLocalLibrary({ sort: { by: 'year', direction: 'asc' } });
    // 与 MD-01 那条「一律垫底」同口径：`0` 只是游标哨位，不表示升序时未知年份该排开头
    expect(asc.items.map((i) => i.year)).toEqual([1997, 2015, null, null]);
  });

  it('年代区间只留标了年份且落在区间内的作品', async () => {
    await seedMixed();

    const hit = await libraryService.queryLocalLibrary({ yearRange: { from: 1990, to: 2000 } });
    expect(hit.items.map((i) => i.title)).toEqual(['甲']);

    const open = await libraryService.queryLocalLibrary({ yearRange: { from: 2010, to: null } });
    expect(open.items.map((i) => i.title)).toEqual(['乙']);
  });

  it('类型按 NFO 生效，且集数与年份一起带出来；没 nfo 的行拿不到就不猜', async () => {
    await seedMixed();

    const movies = await libraryService.queryLocalLibrary({ mediaKind: 'movie' });
    expect(movies.items.map((i) => i.title)).toEqual(['甲']);

    const series = await libraryService.queryLocalLibrary({ mediaKind: 'series' });
    expect(series.items[0]).toMatchObject({ title: '乙', year: 2015, mediaKind: 'series', episodeCount: 24 });

    const bare = await libraryService.queryLocalLibrary({});
    const ding = bare.items.find((i) => i.title === '丁');
    expect(ding).toMatchObject({ year: null, mediaKind: null, episodeCount: null });
  });

  it('NFO 判不出的类型不参与筛选（结果等于没筛），并被点名披露', async () => {
    await seedMixed();

    const dirty = normalizeLibraryQuery({ mediaKind: 'anime', versionCount: 'multi', sort: { by: 'versionCount' } });
    const result = await libraryService.queryLocalLibrary(dirty);

    expect(result.items.map((i) => i.title)).toEqual(['甲', '乙', '丙', '丁']);
    expect(result.metadataPartial).toBe(false);
    expect(localIgnoredDimensions(dirty)).toEqual(['mediaKind', 'versionCount', 'sort:versionCount']);
    expect(localIgnoredDimensions(normalizeLibraryQuery({ mediaKind: 'movie' }))).toEqual([]);
    expect(localIgnoredDimensions(normalizeLibraryQuery({ yearRange: { from: 1990 } }))).toEqual([]);
    expect(localIgnoredDimensions(normalizeLibraryQuery({}))).toEqual([]);
  });

  it('纯浏览不做整表元数据读，只点查这一页（冷启动首屏不为年代付全表代价）', async () => {
    await seedMixed();
    const loadSpy = vi.spyOn(workMetadataRepo, 'loadMap');
    const pickSpy = vi.spyOn(workMetadataRepo, 'pickFor');

    const result = await libraryService.queryLocalLibrary({});

    expect(loadSpy).not.toHaveBeenCalled();
    expect(pickSpy).toHaveBeenCalledTimes(1);
    expect(pickSpy.mock.calls[0]?.[0]).toHaveLength(4);
    expect(result.items.map((i) => i.year)).toEqual([1997, 2015, null, null]);
  });

  it('带年代条件时改成整表读，且不再重复点查', async () => {
    await seedMixed();
    const loadSpy = vi.spyOn(workMetadataRepo, 'loadMap');
    const pickSpy = vi.spyOn(workMetadataRepo, 'pickFor');

    await libraryService.queryLocalLibrary({ sort: { by: 'year' } });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(pickSpy).not.toHaveBeenCalled();
  });
});

describe('queryLocalLibrary 的边界与取消', () => {
  it('versionCount 与判不出来源的类型不参与查询，但被点名披露', async () => {
    await seed([
      work(ROOT_A, '甲', { lastScannedAt: 300 }),
      work(ROOT_A, '乙', { lastScannedAt: 100 }),
    ]);
    const dirty = normalizeLibraryQuery({ versionCount: 'multi', sort: { by: 'versionCount' } });

    const result = await libraryService.queryLocalLibrary(dirty);

    // 结果等于「什么都没筛」：不能猜、不能当成空集
    expect(result.items.map((i) => i.title)).toEqual(['甲', '乙']);
    expect(localIgnoredDimensions(dirty)).toEqual(['versionCount', 'sort:versionCount']);
    expect(localIgnoredDimensions(normalizeLibraryQuery({ sort: { by: 'year' } }))).toEqual([]);
    expect(localIgnoredDimensions(normalizeLibraryQuery({ mediaKind: 'movie' }))).toEqual([]);
    expect(localIgnoredDimensions(normalizeLibraryQuery({ yearRange: { from: 1990 } }))).toEqual([]);
    expect(localIgnoredDimensions(normalizeLibraryQuery({}))).toEqual([]);
    // 两种来源（nfo / 文件名）都只分得出电影与剧集：动漫落在「本轮未生效」而不是「筛完为空」
    expect(localIgnoredDimensions(normalizeLibraryQuery({ mediaKind: 'anime' }))).toEqual(['mediaKind']);
  });

  it('非法排序键回落到 lastScannedAt，不抛错', async () => {
    await seed([work(ROOT_A, '甲', { lastScannedAt: 1 }), work(ROOT_A, '乙', { lastScannedAt: 9 })]);

    const result = await libraryService.queryLocalLibrary({ sort: { by: 'unknown' as never } });

    expect(result.items.map((i) => i.title)).toEqual(['乙', '甲']);
  });

  it('请求开始前已取消 → E_ABORTED，且不会把结果写回', async () => {
    await seed([work(ROOT_A, '甲')]);
    const controller = new AbortController();
    controller.abort();

    await expect(libraryService.queryLocalLibrary({ signal: controller.signal })).rejects.toMatchObject({
      code: 'E_ABORTED',
    });
  });

  it('扫描途中取消 → 同一批不再收集，抛 E_ABORTED', async () => {
    await seed(Array.from({ length: 5 }, (_, i) => work(ROOT_A, `片${i}`)));
    const controller = new AbortController();
    const pending = libraryService.queryLocalLibrary({
      pageSize: 2,
      signal: controller.signal,
      // 第一批回调里就取消：批边界是唯一的让出点（口径同扫描侧）
    });
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(AppError);
    await expect(pending).rejects.toMatchObject({ code: 'E_ABORTED' });
  });

  it('仓储只被流式读取，不整体读回（投影的意义就是不必全表进内存）', async () => {
    await seed([work(ROOT_A, '甲')]);
    const spy = vi.spyOn(localWorksRepo, 'scanWorks');

    await libraryService.queryLocalLibrary({ rootId: ROOT_A });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe(ROOT_A);
  });
});
