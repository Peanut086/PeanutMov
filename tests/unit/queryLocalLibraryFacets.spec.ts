/**
 * 本地片库四维筛选（SE-02 批次 G）：题材 / 地区 / 演员 / 导演。
 *
 * 钉的是四条口径，每条都决定「筛完为什么少了一批」这句话能不能解释：
 * - 只筛 nfo 真写明那一格的作品（不知道 ≠ 不是，与年代/类型同一立场）；
 * - 整格相等 + 归一化比对（写法差异算同一项，但「剧情」不会顺带命中「剧情片」）；
 * - 多维组合相与（AND），与其它筛选维度同一语义；
 * - 元数据整表读触顶时四维跟着退场并报 `metadataPartial`（半截清单筛出的是「这半截没有」）。
 *
 * 本文件把 `LOCAL_METADATA_SCAN_CAP` 压到 4：最后一例铺 5 行元数据触顶，前几例都 ≤ 4 行不受影响
 * （真值 20000 行没法在这里铺，同 `queryLocalLibraryMetaCap.spec.ts` 的做法）。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { libraryService } from '@/services/libraryService';
import { stableId } from '@/shared/id';
import type { LocalWorkMetadata, LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, LOCAL_METADATA_SCAN_CAP: 4 };
});

const ROOT = 'lr:a';
const META_FIELDS = ['genres', 'countries', 'actors', 'directors'] as const;

type MetaValues = Partial<Pick<LocalWorkMetadata, (typeof META_FIELDS)[number]>>;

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

/** 目录 → 这一格采到了什么。没写的格留空，正是要测的「不知道」 */
function meta(dirPath: string, values: MetaValues): LocalWorkMetadata {
  return {
    workId: stableId('lw', ROOT, dirPath),
    rootId: ROOT,
    dirPath,
    provenance: {},
    nfoPath: `${dirPath}/movie.nfo`,
    nfoFileId: `lf:${dirPath}`,
    nfoRevision: 1,
    builtAt: 2_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    ...values,
  };
}

/** 扫描时间按给出顺序递减，默认排序（最近扫描 优先）因此就是清单顺序，断言可读 */
async function seed(rows: Array<[string, MetaValues]>): Promise<void> {
  await localWorksRepo.replaceRoot(
    ROOT,
    rows.map(([dirPath], index) => work(dirPath, { lastScannedAt: 300 - index * 10 })),
  );
  await workMetadataRepo.replaceRoot(ROOT, rows.map(([dirPath, values]) => meta(dirPath, values)));
}

function titles(result: { items: Array<{ title: string }> }): string[] {
  return result.items.map((item) => item.title);
}

beforeEach(async () => {
  await resetAll();
});

it('只筛 nfo 写明那一格的作品：采到但没这项、以及压根没采到的都不出现', async () => {
  await seed([
    ['甲', { genres: ['剧情'] }],
    ['乙', { genres: ['喜剧'] }],
    ['丙', {}],
  ]);
  // 丁：投影有行但 `workMetadata` 里没有（目录没 nfo 或还没采到）
  await localWorksRepo.replaceRoot(ROOT, [
    work('甲', { lastScannedAt: 300 }),
    work('乙', { lastScannedAt: 200 }),
    work('丙', { lastScannedAt: 150 }),
    work('丁', { lastScannedAt: 100 }),
  ]);

  const result = await libraryService.queryLocalLibrary({ genre: '剧情' });

  expect(result.metadataPartial).toBe(false);
  expect(titles(result)).toEqual(['甲']);
});

it('写法差异算同一项，包含关系不算：筛「剧情」不会带出「剧情片」', async () => {
  await seed([
    ['带空格的', { genres: [' 剧情 '] }],
    ['同一写法', { genres: ['剧情'] }],
    ['更宽的一档', { genres: ['剧情片'] }],
  ]);

  expect(titles(await libraryService.queryLocalLibrary({ genre: '剧情' }))).toEqual([
    '带空格的',
    '同一写法',
  ]);
});

it('四维各自生效，组合时相与', async () => {
  await seed([
    ['都对', { genres: ['动作'], countries: ['中国'], actors: ['张三'], directors: ['李四'] }],
    ['演员不对', { genres: ['动作'], countries: ['中国'], actors: ['王五'], directors: ['李四'] }],
    ['地区不对', { genres: ['动作'], countries: ['美国'], actors: ['张三'], directors: ['李四'] }],
    ['导演没有这一格', { genres: ['动作'], countries: ['中国'], actors: ['张三'] }],
  ]);

  expect(titles(await libraryService.queryLocalLibrary({ actor: '张三', country: '中国' }))).toEqual([
    '都对',
    '导演没有这一格',
  ]);
  expect(
    titles(
      await libraryService.queryLocalLibrary({ actor: '张三', country: '中国', director: '李四' }),
    ),
  ).toEqual(['都对']);
});

it('同一行里重复的标签不干扰命中', async () => {
  await seed([['重复', { actors: ['张三', '张三'] }]]);

  expect(titles(await libraryService.queryLocalLibrary({ actor: '张三' }))).toEqual(['重复']);
});

it('四维与既有条件也相与：类型 + 题材一起筛不会各自独立放行', async () => {
  await seed([
    ['电影里的剧情', { genres: ['剧情'] }],
    ['剧集里的剧情', { genres: ['剧情'] }],
  ]);
  await localWorksRepo.replaceRoot(ROOT, [
    work('电影里的剧情', { mediaKind: 'movie', lastScannedAt: 300 }),
    work('剧集里的剧情', { mediaKind: 'series', lastScannedAt: 200 }),
  ]);

  expect(titles(await libraryService.queryLocalLibrary({ genre: '剧情', mediaKind: 'movie' }))).toEqual([
    '电影里的剧情',
  ]);
});

it('超长值归一成「不设限」而不是拿去比对：地址里手改的长串不该筛出空屏', async () => {
  await seed([['甲', { genres: ['剧情'] }]]);

  expect(titles(await libraryService.queryLocalLibrary({ genre: '剧'.repeat(41) }))).toEqual(['甲']);
});

it('元数据整表读触顶：四维跟着退场并报 metadataPartial，结果等于没筛', async () => {
  await seed([
    ['甲', { genres: ['剧情'] }],
    ['乙', { genres: ['喜剧'] }],
    ['丙', { genres: ['科幻'] }],
    ['丁', { genres: ['动作'] }],
    // 第 5 行 > 替身上限 4：整表读触顶，此时拿半截清单筛=替用户宣布「其余四部没有这题材」
    ['戊', { genres: ['剧情'] }],
  ]);

  const result = await libraryService.queryLocalLibrary({ genre: '剧情' });

  expect(result.metadataPartial).toBe(true);
  expect(titles(result)).toEqual(['甲', '乙', '丙', '丁', '戊']);
});
