/**
 * 四维候选清单（SE-02 批次 G）：`libraryService.listLocalFacets()`。
 *
 * 这份清单是筛选弹层那四行 chip 的唯一数据来源，所以钉的是「它会不会骗人」：
 * 只列库里真出现过的值、同一个值的写法差异合并计一次、按根收窄，以及两条截断各自回报
 * （`metaTruncated` = 元数据没读全，`listTruncated` = 每维只列最常见的那几项）。
 */
import { beforeEach, expect, it } from 'vitest';

import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { libraryService } from '@/services/libraryService';
import { LOCAL_FACET_OPTIONS_MAX } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkMetadata, LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

const ROOT = 'lr:a';
const OTHER_ROOT = 'lr:b';

function work(rootId: string, dirPath: string): LocalWorkRecord {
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
    lastScannedAt: 100,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
  };
}

function meta(rootId: string, dirPath: string, values: Partial<Pick<LocalWorkMetadata, 'genres' | 'actors' | 'directors' | 'countries'>>): LocalWorkMetadata {
  return {
    workId: stableId('lw', rootId, dirPath),
    rootId,
    dirPath,
    provenance: {},
    nfoPath: `${dirPath}/movie.nfo`,
    nfoFileId: `lf:${rootId}:${dirPath}`,
    nfoRevision: 1,
    builtAt: 2_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    ...values,
  };
}

beforeEach(async () => {
  await resetAll();
});

it('按有这一项的作品数排、同数按字面排，写法差异合并成一项', async () => {
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a'), work(ROOT, 'b'), work(ROOT, 'c')]);
  await workMetadataRepo.replaceRoot(ROOT, [
    // 与上一行的「剧情」只差空白，合并成同一项：清单里出现两个「剧情」会被读成两个条件
    meta(ROOT, 'a', { genres: ['剧情', '动作', '纪录'] }),
    meta(ROOT, 'b', { genres: [' 剧情 '] }),
    meta(ROOT, 'c', { genres: ['科幻'] }),
  ]);

  const facets = await libraryService.listLocalFacets();
  const values = facets.genre.map((opt) => opt.value);

  expect(facets.genre).toHaveLength(4);
  // 数量多的在前：`剧情` 两个写法合并成一项，计 2 部
  expect(values[0]).toBe('剧情');
  expect(facets.genre[0]).toEqual({ value: '剧情', count: 2 });
  // 同数那一组按字面升序。不断言具体次序：中文与英文谁前谁后由 ICU 的 locale 决定，
  // 把那个写进断言会变成「换台机器就红」的假测试，这里只要求它自洽且稳定。
  const rest = values.slice(1);
  expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b)));
  expect(facets.genre.slice(1).every((opt) => opt.count === 1)).toBe(true);
  expect(facets.metaTruncated).toBe(false);
  expect(facets.listTruncated).toBe(false);
});

it('同一行里重复的标签只数一次：count 是「几部作品有这项」，不是出现次数', async () => {
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a')]);
  await workMetadataRepo.replaceRoot(ROOT, [meta(ROOT, 'a', { actors: ['张三', '张三'] })]);

  expect(await libraryService.listLocalFacets()).toMatchObject({ actor: [{ value: '张三', count: 1 }] });
});

it('四维分开统计，纯符号那类取不到值的标签不进清单', async () => {
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a')]);
  await workMetadataRepo.replaceRoot(ROOT, [
    meta(ROOT, 'a', { genres: ['剧情', ''], countries: ['中国'], actors: ['-'], directors: ['李四'] }),
  ]);

  const facets = await libraryService.listLocalFacets();

  expect(facets.genre.map((o) => o.value)).toEqual(['剧情']);
  expect(facets.country).toEqual([{ value: '中国', count: 1 }]);
  expect(facets.actor).toEqual([{ value: '-', count: 1 }]);
  expect(facets.director).toEqual([{ value: '李四', count: 1 }]);
});

it('给定根时只统计那个目录里的元数据：候选值域跟着筛选范围走', async () => {
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a')]);
  await localWorksRepo.replaceRoot(OTHER_ROOT, [work(OTHER_ROOT, 'b')]);
  await workMetadataRepo.replaceRoot(ROOT, [meta(ROOT, 'a', { genres: ['剧情'] })]);
  await workMetadataRepo.replaceRoot(OTHER_ROOT, [meta(OTHER_ROOT, 'b', { genres: ['科幻'] })]);

  expect((await libraryService.listLocalFacets(ROOT)).genre).toEqual([{ value: '剧情', count: 1 }]);
  expect((await libraryService.listLocalFacets(null)).genre.map((o) => o.value)).toEqual([
    '剧情',
    '科幻',
  ]);
});

it('一维都没采到时给出四个空清单，让界面说「本库还没采到这四维」', async () => {
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a')]);
  await workMetadataRepo.replaceRoot(ROOT, [meta(ROOT, 'a', {})]);

  const facets = await libraryService.listLocalFacets();

  expect(facets).toMatchObject({
    genre: [],
    country: [],
    actor: [],
    director: [],
    metaTruncated: false,
    listTruncated: false,
  });
});

it('每维最多列 LOCAL_FACET_OPTIONS_MAX 项并回报 listTruncated：剩下的靠输入框', async () => {
  const genres = Array.from({ length: LOCAL_FACET_OPTIONS_MAX + 3 }, (_, i) => `题材${i}`);
  await localWorksRepo.replaceRoot(ROOT, [work(ROOT, 'a')]);
  await workMetadataRepo.replaceRoot(ROOT, [meta(ROOT, 'a', { genres })]);

  const facets = await libraryService.listLocalFacets();

  expect(facets.genre).toHaveLength(LOCAL_FACET_OPTIONS_MAX);
  expect(facets.listTruncated).toBe(true);
  expect(facets.metaTruncated).toBe(false);
});
