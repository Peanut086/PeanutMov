/**
 * F09：刮削编排层单测
 *
 * 这层的价值全在"敢不敢替你写"这几条判定上，所以钉子是：
 * 1. **低置信与中置信一律不自动入账**（只有用户在候选里点过才算 `high`）；
 * 2. **门类不一致 = low**，年份冲突最多 medium——写错一部会连带生成错的 NFO；
 * 3. **台账落 KV 的独立键**，不碰 `localWorks` 投影（扫描整根重建会把外部数据抹掉）；
 * 4. **整轮会一样的失败要停**（令牌/限流/断网），个别条目读不到只跳过一个；
 * 5. **产物是草稿**：读得到本机那份就做真差异，读不动要说"读不动"而不是"没有文件"。
 *
 * TMDB 那一层用替身（它自己的契约由 `tmdbClientService.spec.ts` 钉），
 * KV / `localWorks` / `workMetadata` 走真库——台账键名与投影不被污染正是要验的东西。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  searchWorks: vi.fn(),
  fetchDetail: vi.fn(),
  isFsAvailable: vi.fn(),
  ensureDir: vi.fn(),
  writeTextFile: vi.fn(),
  isCastShareAvailable: vi.fn(),
  shareFile: vi.fn(),
  copyTextToClipboard: vi.fn(),
  rootGet: vi.fn(),
  fileGet: vi.fn(),
  readFileBytes: vi.fn(),
}));

vi.mock('@/services/tmdbClientService', async (orig) => ({ ...(await orig() as object), searchWorks: h.searchWorks, fetchDetail: h.fetchDetail }));
vi.mock('@/native/fs', async (orig) => ({ ...(await orig() as object), isFsAvailable: h.isFsAvailable, ensureDir: h.ensureDir, writeTextFile: h.writeTextFile }));
vi.mock('@/native/castPlugin', async (orig) => ({ ...(await orig() as object), isCastShareAvailable: h.isCastShareAvailable, shareFile: h.shareFile }));
vi.mock('@/native/localFs', async (orig) => ({ ...(await orig() as object), getLocalFsProvider: async () => ({ readFileBytes: h.readFileBytes }) }));
vi.mock('@/services/relayPackService', async (orig) => ({ ...(await orig() as object), copyTextToClipboard: h.copyTextToClipboard }));
vi.mock('@/services/localRootService', async (orig) => ({ ...(await orig() as object), localRootService: { get: h.rootGet } }));
vi.mock('@/db/repositories/localFileRepo', async (orig) => ({ ...(await orig() as object), localFileRepo: { get: h.fileGet } }));

import {
  applyCandidate,
  clearMatch,
  draftForMatch,
  exportNfo,
  gradeOf,
  listMatches,
  listTargets,
  normalizeMatchRow,
  runBatch,
  saveMatch,
  scoreOf,
  scrapeOne,
  searchCandidates,
} from '@/services/metadataScrapeService';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { metadataScrapeKeyOf } from '@/db/kvKeys';
import { AppError } from '@/shared/errors';
import { DEFAULT_TITLE_THRESHOLD } from '@/sources/mapping/TitleNormalizer';
import { SCRAPE_MAX_CANDIDATES } from '@/shared/constants';
import { readKv, resetAll } from './helpers';
import type { LocalWorkMetadata, LocalWorkRecord, ScrapeCandidate, ScrapeMatch, ScrapeTarget, TmdbWork } from '@/types';

function targetOf(overrides: Partial<ScrapeTarget> = {}): ScrapeTarget {
  return {
    workId: 'root1|电影/盗梦空间 (2010)',
    rootId: 'root1',
    dirPath: '电影/盗梦空间 (2010)',
    dirTitle: '盗梦空间 (2010)',
    parsedTitle: '盗梦空间',
    year: 2010,
    mediaKind: 'movie',
    episodeCount: 1,
    fileCount: 1,
    hasNfo: false,
    ...overrides,
  };
}

function workOf(overrides: Partial<TmdbWork> = {}): TmdbWork {
  return {
    tmdbId: 27205,
    mediaKind: 'movie',
    title: '盗梦空间',
    originalTitle: 'Inception',
    year: 2010,
    firstDate: '2010-07-16',
    overview: '一伙人能潜入别人的梦境。',
    runtimeMin: 148,
    posterPath: '/abc.jpg',
    genres: ['科幻'],
    countries: ['US'],
    studios: ['Legendary'],
    tagline: '',
    actors: ['莱昂纳多·迪卡普里奥'],
    directors: ['克里斯托弗·诺兰'],
    seasonCount: null,
    episodeCount: 1,
    ...overrides,
  };
}

function ok(data: TmdbWork[]) {
  return { ok: true as const, data };
}

function bad(kind: string, message = '上游不行') {
  return { ok: false as const, kind, message };
}

function workRow(overrides: Partial<LocalWorkRecord> = {}): LocalWorkRecord {
  return {
    workId: 'root1|电影/盗梦空间 (2010)',
    rootId: 'root1',
    dirPath: '电影/盗梦空间 (2010)',
    title: '盗梦空间 (2010)',
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: 1_700_000_000_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_700_000_000_000,
    ...overrides,
  };
}

function metaRow(overrides: Partial<LocalWorkMetadata> = {}): LocalWorkMetadata {
  return {
    workId: 'root1|电影/盗梦空间 (2010)',
    rootId: 'root1',
    dirPath: '电影/盗梦空间 (2010)',
    provenance: {},
    nfoPath: '电影/盗梦空间 (2010)/movie.nfo',
    nfoFileId: 'file-nfo-1',
    nfoRevision: 1,
    builtAt: 1_700_000_000_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
  h.searchWorks.mockResolvedValue(ok([workOf()]));
  h.fetchDetail.mockResolvedValue({ ok: true, data: workOf() });
  h.isFsAvailable.mockReturnValue(false);
  h.copyTextToClipboard.mockResolvedValue({ ok: true, message: '已复制' });
});

describe('scoreOf / gradeOf：敢不敢替你写', () => {
  it('目录名是噪声时靠文件名识别结果救回来，与 TMDB 原名也能比', () => {
    const noisy = targetOf({ dirTitle: '1080P', parsedTitle: '盗梦空间' });
    expect(scoreOf(noisy, workOf({ title: '盗梦空间' }))).toBeGreaterThanOrEqual(0.9);
    const onlyOriginal = targetOf({ dirTitle: 'Inception', parsedTitle: null });
    expect(scoreOf(onlyOriginal, workOf())).toBeGreaterThanOrEqual(0.9);
    expect(scoreOf(targetOf({ dirTitle: '凡人修仙传', parsedTitle: null }), workOf())).toBeLessThan(DEFAULT_TITLE_THRESHOLD);
  });

  it('门类不一致一律 low，哪怕名字一模一样', () => {
    expect(gradeOf(targetOf({ mediaKind: 'series' }), workOf({ mediaKind: 'series' }), 1)).toBe('high');
    expect(gradeOf(targetOf({ mediaKind: 'series' }), workOf({ mediaKind: 'movie' }), 1)).toBe('low');
  });

  it('本机判不出门类时不因此降档；年份差一年不算冲突，差三年最多 medium', () => {
    expect(gradeOf(targetOf({ mediaKind: null }), workOf(), 0.95)).toBe('high');
    expect(gradeOf(targetOf({ year: 2011 }), workOf({ year: 2010 }), 0.95)).toBe('high');
    expect(gradeOf(targetOf({ year: 2020 }), workOf({ year: 2010 }), 0.95)).toBe('medium');
    expect(gradeOf(targetOf({ year: 2020 }), workOf({ year: 2010 }), 0.5)).toBe('low');
  });

  it('分档线：≥0.9 才 high，到判定线只算 medium，以下 low', () => {
    expect(gradeOf(targetOf(), workOf(), 0.9)).toBe('high');
    expect(gradeOf(targetOf(), workOf(), DEFAULT_TITLE_THRESHOLD)).toBe('medium');
    expect(gradeOf(targetOf(), workOf(), 0.7)).toBe('low');
  });

  it('只下了半季不参与降档（集数差异是常态，不是"这不是同一部"）', () => {
    expect(gradeOf(targetOf({ mediaKind: 'series', episodeCount: 4 }), workOf({ mediaKind: 'series', episodeCount: 30 }), 0.95)).toBe('high');
  });
});

describe('台账（KV 一行一部）', () => {
  it('自动入账按分档写，用户点选恒为 high，键是 metadata-scrape:<workId>', async () => {
    const weak = workOf({ year: 2020 });
    const auto = await saveMatch(targetOf(), weak, { source: 'auto' });
    expect(auto.confidence).toBe('medium');
    expect(auto.source).toBe('auto');
    expect(auto.titleKey).toBeTruthy();
    expect(await readKv<unknown>(metadataScrapeKeyOf(auto.workId))).not.toBeNull();

    const picked = await saveMatch(targetOf(), weak, { source: 'user' });
    expect(picked.confidence).toBe('high');
    expect(picked.source).toBe('user');
  });

  it('倒序返回、脏行不认、cap 生效', async () => {
    const row = (workId: string, scrapedAt: number) => ({ ...workOf(), workId, confidence: 'high', source: 'user', titleKey: 'k', score: 1, scrapedAt });
    await kvRepo.set(metadataScrapeKeyOf('w-old'), row('w-old', 1_000));
    await kvRepo.set(metadataScrapeKeyOf('w-new'), row('w-new', 2_000));
    await kvRepo.set(metadataScrapeKeyOf('w-dirty'), { workId: 'w-dirty' });
    await kvRepo.set(metadataScrapeKeyOf('w-array'), [1, 2]);
    await kvRepo.set('metadata-scrape-other', { note: '前缀不同的邻居键' });
    expect((await listMatches()).map((r) => r.workId)).toEqual(['w-new', 'w-old']);
    // cap 是"最多扫这么多键"的上界，不是"至少给你 N 条有效行"：脏行也占读取额度（有界扫描，不整表扫）
    expect((await listMatches(3)).map((r) => r.workId)).toEqual(['w-new', 'w-old']);
  });

  it('clearMatch 只删这一部', async () => {
    await saveMatch(targetOf({ workId: 'w-1' }), workOf(), { source: 'user' });
    await saveMatch(targetOf({ workId: 'w-2' }), workOf({ tmdbId: 2 }), { source: 'user' });
    await clearMatch('w-1');
    expect((await listMatches()).map((r) => r.workId)).toEqual(['w-2']);
  });

  it('normalizeMatchRow 把缺数组的老行洗成空数组，界面无需逐格判空', () => {
    const dirty = {
      ...workOf(),
      workId: 'w',
      confidence: 'high',
      source: 'user',
      titleKey: 'k',
      score: 1,
      scrapedAt: 1,
      genres: null,
      actors: undefined,
      countries: [1, '美国'],
    } as unknown as ScrapeMatch;
    const clean = normalizeMatchRow(dirty);
    expect(clean.genres).toEqual([]);
    expect(clean.actors).toEqual([]);
    expect(clean.countries).toEqual(['美国']);
  });
});

describe('listTargets：只读投影，且如实标出已有 nfo', () => {
  it('取目录名与识别结果，limit 触顶就收工，hasNfo 来自 workMetadata', async () => {
    await localWorksRepo.replaceRoot('root1', [
      workRow({ workId: 'w-a', dirPath: 'a', title: '甲' }),
      workRow({ workId: 'w-b', dirPath: 'b', title: '乙', parsedTitle: '乙的片名', mediaKind: 'series', year: 1990, episodeCount: null }),
      workRow({ workId: 'w-c', dirPath: 'c', title: '丙' }),
    ]);
    await workMetadataRepo.replaceRoot('root1', [metaRow({ workId: 'w-b' })]);

    const all = await listTargets('root1', 10);
    expect(all.map((t) => t.workId)).toEqual(['w-a', 'w-b', 'w-c']);
    expect(all.find((t) => t.workId === 'w-b')).toMatchObject({ dirTitle: '乙', parsedTitle: '乙的片名', mediaKind: 'series', year: 1990, hasNfo: true });
    expect(all.filter((t) => t.hasNfo)).toHaveLength(1);

    expect(await listTargets('root1', 2)).toHaveLength(2);
    expect(await listTargets('root2', 10)).toEqual([]);
  });
});

describe('scrapeOne：搜到之后写不写', () => {
  it('高置信才自动入账，并把详情那趟补齐的字段一起写', async () => {
    const res = await scrapeOne(targetOf());
    expect(res.match).toMatchObject({ tmdbId: 27205, confidence: 'high', source: 'auto' });
    expect(res.match?.actors).toEqual(['莱昂纳多·迪卡普里奥']);
    expect(res.message).toBeNull();
    expect(res.failure).toBeNull();
    expect(await readKv<unknown>(metadataScrapeKeyOf(res.match?.workId ?? ''))).not.toBeNull();
    expect(h.fetchDetail).toHaveBeenCalledWith(27205, 'movie', { signal: undefined });
  });

  it('中置信不写台账，只给候选并说清原因', async () => {
    h.searchWorks.mockResolvedValue(ok([workOf({ year: 2030 })]));
    h.fetchDetail.mockResolvedValue({ ok: true, data: workOf({ year: 2030 }) });
    const res = await scrapeOne(targetOf());
    expect(res.match).toBeNull();
    expect(res.candidates.length).toBeGreaterThan(0);
    expect(res.message).toContain('没有自动入账');
    expect(await listMatches()).toEqual([]);
  });

  it('writeLedger=false 时全程只读', async () => {
    const res = await scrapeOne(targetOf(), { writeLedger: false });
    expect(res.match).toBeNull();
    expect(res.message).toBe('只看不动：本轮不写台账');
    expect(await listMatches()).toEqual([]);
  });

  it('上游失败原样带成因，不编候选', async () => {
    h.searchWorks.mockResolvedValue(bad('no_token', '还没填令牌'));
    const res = await scrapeOne(targetOf());
    expect(res).toMatchObject({ match: null, candidates: [], failure: 'no_token', message: '还没填令牌' });
  });

  it('一条都没搜到说"没搜到同名条目"，与"有把握度不够"区分开', async () => {
    h.searchWorks.mockResolvedValue(ok([]));
    const res = await scrapeOne(targetOf());
    expect(res).toMatchObject({ match: null, failure: null, message: '没搜到同名条目' });
  });

  it('详情挂了但命中够像，照样入账并说明演职员没取到', async () => {
    h.fetchDetail.mockResolvedValue(bad('empty', 'TMDB 没返回内容'));
    const res = await scrapeOne(targetOf());
    expect(res.match?.confidence).toBe('high');
    expect(res.message).toContain('演职员详情没取到');
    expect(res.failure).toBeNull();
  });

  it('候选按相似度降序并截到上限，门类未知时两边都问一次', async () => {
    const many = Array.from({ length: SCRAPE_MAX_CANDIDATES + 4 }, (_, i) => workOf({ tmdbId: i + 1, title: `盗梦空间 ${'补'.repeat(i)}` }));
    h.searchWorks.mockResolvedValue(ok(many));
    h.fetchDetail.mockResolvedValue({ ok: true, data: many[0] });
    const res = await scrapeOne(targetOf({ mediaKind: null }));
    expect(h.searchWorks.mock.calls[0][1]).toBeNull();
    expect(res.candidates).toHaveLength(SCRAPE_MAX_CANDIDATES);
    const scores = res.candidates.map((c) => c.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });
});

describe('runBatch：什么时候继续，什么时候停', () => {
  const targets = (names: string[]) => names.map((n) => targetOf({ workId: `w-${n}`, dirTitle: n, parsedTitle: n }));

  beforeEach(() => {
    const byId = new Map<number, TmdbWork>();
    h.searchWorks.mockImplementation(async (query: string) => {
      if (query === '坏') return bad('rate_limited', 'TMDB 限流了');
      if (query === '空') return bad('empty', '这条读不出');
      if (query === '不像') return ok([workOf({ title: '完全不相干的名字', year: null })]);
      const work = workOf({ title: query, tmdbId: query.charCodeAt(0) * 100 + query.length });
      byId.set(work.tmdbId, work);
      return ok([work]);
    });
    h.fetchDetail.mockImplementation(async (id: number) => ({ ok: true, data: byId.get(id) ?? workOf() }));
  });

  it('限流这类整轮都会一样的失败要停，不再白撞后面的', async () => {
    const out = await runBatch(targets(['坏', '甲', '乙', '丙', '丁', '戊']));
    expect(out.scanned).toBeLessThan(6);
    expect(out.stoppedEarly).toBe(true);
    expect(out.failed).toBe(1);
    expect(out.message).toBe('TMDB 限流了');
  });

  it('个别条目读不出只跳过一个，后面的照刮', async () => {
    const out = await runBatch(targets(['空', '甲']));
    expect(out).toMatchObject({ scanned: 2, failed: 1, stoppedEarly: false });
    expect(out.message).toContain('1 部没刮成');
  });

  it('把握度不够算"未入账"而不是"失败"，台账里没有它', async () => {
    const out = await runBatch(targets(['不像']));
    expect(out).toMatchObject({ scanned: 1, matched: 0, unmatched: 1, failed: 0, highConfidence: 0 });
    expect(out.message).toBeNull();
    expect(await listMatches()).toEqual([]);
  });

  it('入账数与高置信数一致时台账真有行；writeLedger=false 时一行都不写', async () => {
    const write = await runBatch(targets(['甲', '乙']));
    expect(write).toMatchObject({ matched: 2, highConfidence: 2 });
    expect(new Set((await listMatches()).map((r) => r.title))).toEqual(new Set(['甲', '乙']));

    await resetAll();
    const dry = await runBatch(targets(['甲', '乙']), { writeLedger: false });
    expect(dry.matched).toBe(0);
    expect(await listMatches()).toEqual([]);
  });

  it('起手先报一次进度，总数按上限收', async () => {
    const seen: Array<{ total: number; done: number; current: string }> = [];
    await runBatch(targets(['甲']), { onProgress: (p) => seen.push({ total: p.total, done: p.done, current: p.current }) });
    expect(seen[0]).toEqual({ total: 1, done: 0, current: '' });
    expect(seen.some((s) => s.current === '甲')).toBe(true);
  });

  it('单部抛异常不掀翻整轮，只记一笔失败', async () => {
    h.searchWorks.mockRejectedValueOnce(new Error('事务竞争'));
    h.searchWorks.mockImplementation(async (q: string) => ok([workOf({ title: q })]));
    const out = await runBatch(targets(['坏', '甲']));
    expect(out.scanned).toBeGreaterThanOrEqual(1);
    expect(out.failed).toBeGreaterThanOrEqual(1);
  });
});

describe('用户手选那一路', () => {
  it('候选用用户改过的检索词，排序与截断同 scrapeOne', async () => {
    h.searchWorks.mockResolvedValue(ok(Array.from({ length: SCRAPE_MAX_CANDIDATES + 3 }, (_, i) => workOf({ tmdbId: i + 1, title: `盗梦空间 ${'补'.repeat(i)}` }))));
    const list = await searchCandidates(targetOf(), '  盗梦空间  ');
    expect(h.searchWorks.mock.calls[0][0]).toBe('盗梦空间');
    expect(list).toHaveLength(SCRAPE_MAX_CANDIDATES);
  });

  it('没令牌报"输入不对"，其他上游故障报"源不可用"，都不是静默空列表', async () => {
    h.searchWorks.mockResolvedValue(bad('no_token', '还没填令牌'));
    const e1 = await searchCandidates(targetOf()).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(AppError);
    expect((e1 as AppError).code).toBe('E_INVALID_INPUT');
    h.searchWorks.mockResolvedValue(bad('network', '连不上 TMDB'));
    expect((await searchCandidates(targetOf()).catch((e: unknown) => e) as AppError).code).toBe('E_SOURCE_UNAVAILABLE');
  });

  it('点选一条就取详情入账为 user/high', async () => {
    const candidate: ScrapeCandidate = { tmdbId: 27205, mediaKind: 'movie', title: '盗梦空间', originalTitle: 'Inception', year: 2010, posterPath: '/a.jpg', score: 0.4 };
    const row = await applyCandidate(targetOf({ year: 1999 }), candidate);
    expect(row).toMatchObject({ source: 'user', confidence: 'high', tmdbId: 27205 });
    expect(await readKv<unknown>(metadataScrapeKeyOf(row.workId))).not.toBeNull();
  });

  it('详情取不到就抛，不落半行台账', async () => {
    h.fetchDetail.mockResolvedValue(bad('unauthorized', '令牌被拒'));
    await expect(applyCandidate(targetOf(), { tmdbId: 1, mediaKind: 'movie', title: 'x', originalTitle: '', year: null, posterPath: null, score: 1 })).rejects.toBeInstanceOf(AppError);
    expect(await listMatches()).toEqual([]);
  });
});

describe('draftForMatch / exportNfo：草稿与带走', () => {
  it('本机没有 nfo 行时说"没有文件"', async () => {
    const draft = await draftForMatch({ ...workOf(), workId: 'w-1', confidence: 'high', source: 'user', titleKey: 'k', score: 1, scrapedAt: 1 });
    expect(draft).toMatchObject({ fileName: 'movie.nfo', hasExisting: false, existingState: 'absent' });
    expect(draft.xml).toContain('<title>盗梦空间</title>');
  });

  it('本机有一份读得到的：差异里带上"改前"，而不是只给新内容', async () => {
    await workMetadataRepo.replaceRoot('root1', [metaRow()]);
    h.rootGet.mockResolvedValue({ id: 'root1', uri: 'content://x', handle: null });
    h.fileGet.mockResolvedValue({ id: 'file-nfo-1', documentId: 'primary:a/movie.nfo', relativePath: 'movie.nfo', size: 64 });
    h.readFileBytes.mockImplementation(async () => new TextEncoder().encode('<movie><title>旧名</title><year>1999</year></movie>').slice());
    const draft = await draftForMatch({ ...workOf(), workId: 'root1|电影/盗梦空间 (2010)', confidence: 'high', source: 'user', titleKey: 'k', score: 1, scrapedAt: 1 });
    expect(draft).toMatchObject({ hasExisting: true, existingState: 'ok' });
    const title = draft.diffs.find((r) => r.tag === 'title');
    expect(title).toMatchObject({ before: ['旧名'], after: ['盗梦空间'], changed: true });
    expect(h.readFileBytes).toHaveBeenCalled();
  });

  it('根掉了授权与解码失败都说"读不动"，只有文件行没了才说"没有"', async () => {
    const match = { ...workOf(), workId: 'root1|电影/盗梦空间 (2010)', confidence: 'high' as const, source: 'user' as const, titleKey: 'k', score: 1, scrapedAt: 1 };
    await workMetadataRepo.replaceRoot('root1', [metaRow()]);
    h.rootGet.mockResolvedValue(null);
    expect(await draftForMatch(match)).toMatchObject({ existingState: 'unreadable', hasExisting: false });

    h.rootGet.mockResolvedValue({ id: 'root1', uri: 'content://x', handle: null });
    h.fileGet.mockResolvedValue(null);
    expect(await draftForMatch(match)).toMatchObject({ existingState: 'absent' });

    h.fileGet.mockResolvedValue({ id: 'file-nfo-1', documentId: 'primary:a/movie.nfo', relativePath: '', size: 64 });
    h.readFileBytes.mockRejectedValue(new Error('授权已失效'));
    expect(await draftForMatch(match)).toMatchObject({ existingState: 'unreadable' });
  });

  it('Web 端没有文件系统通道：退回剪贴板并说清原因，不假装落了盘', async () => {
    h.isFsAvailable.mockReturnValue(false);
    const draft = await draftForMatch({ ...workOf(), workId: 'w', confidence: 'high', source: 'user', titleKey: 'k', score: 1, scrapedAt: 1 });
    const out = await exportNfo(draft, { ...workOf(), workId: 'w', confidence: 'high', source: 'user', titleKey: 'k', score: 1, scrapedAt: 1 });
    expect(out).toEqual({ ok: true, path: null, message: '这台设备上没有文件系统通道，整份 NFO 已复制到剪贴板' });
    expect(h.copyTextToClipboard).toHaveBeenCalledWith(draft.xml);
  });

  it('剪贴板也不成时如实报失败，不返回"成功"', async () => {
    h.copyTextToClipboard.mockResolvedValue({ ok: false, message: '浏览器拒绝了剪贴板写入' });
    const row = { ...workOf(), workId: 'w', confidence: 'high' as const, source: 'user' as const, titleKey: 'k', score: 1, scrapedAt: 1 };
    const out = await exportNfo(await draftForMatch(row), row);
    expect(out).toEqual({ ok: false, path: null, message: '浏览器拒绝了剪贴板写入' });
  });

  it('原生端写到 metadata-nfo/ 下再交给分享面板，文件名里的非法字符换成下划线', async () => {
    h.isFsAvailable.mockReturnValue(true);
    h.isCastShareAvailable.mockResolvedValue(true);
    const row = { ...workOf({ title: '盗梦空间 / 2D <IMAX>' }), workId: 'w', confidence: 'high' as const, source: 'user' as const, titleKey: 'k', score: 1, scrapedAt: 1 };
    const out = await exportNfo(await draftForMatch(row), row);
    expect(out).toMatchObject({ ok: true, path: 'metadata-nfo/盗梦空间_2D_IMAX_-movie.nfo' });
    expect(h.ensureDir).toHaveBeenCalledWith('metadata-nfo');
    expect(h.writeTextFile).toHaveBeenCalledWith(out.path, expect.stringContaining('<title>盗梦空间 / 2D &lt;IMAX&gt;</title>'));
    expect(h.shareFile).toHaveBeenCalledWith({ path: out.path, mime: 'application/xml', title: '盗梦空间_2D_IMAX_-movie.nfo' });
    expect(out.message).toContain('分享面板');
  });

  it('没有分享面板、分享本身失败、写盘失败：三句话各不相同', async () => {
    h.isFsAvailable.mockReturnValue(true);
    const row = { ...workOf(), workId: 'w', confidence: 'high' as const, source: 'user' as const, titleKey: 'k', score: 1, scrapedAt: 1 };
    const draft = await draftForMatch(row);

    h.isCastShareAvailable.mockResolvedValue(false);
    expect((await exportNfo(draft, row)).message).toContain('没有分享面板');

    h.isCastShareAvailable.mockResolvedValue(true);
    h.shareFile.mockRejectedValue(new Error('没有应用能接收'));
    const shared = await exportNfo(draft, row);
    expect(shared.ok).toBe(true);
    expect(shared.message).toContain('分享没走通');

    h.writeTextFile.mockRejectedValue(new Error('磁盘满'));
    const written = await exportNfo(draft, row);
    expect(written).toMatchObject({ ok: false, path: null });
    expect(written.message).toContain('磁盘满');
  });

  it('剧集的草稿文件名用 tvshow.nfo', async () => {
    const row = { ...workOf({ mediaKind: 'series', title: '某剧' }), workId: 'w', confidence: 'high' as const, source: 'user' as const, titleKey: 'k', score: 1, scrapedAt: 1 };
    expect((await draftForMatch(row)).fileName).toBe('tvshow.nfo');
  });
});

describe('边界自查', () => {
  it('刮削结果不进 localWorks 投影，扫描整根重建也不会带回来', async () => {
    await localWorksRepo.replaceRoot('root1', [workRow()]);
    const res = await scrapeOne(targetOf());
    const workId = res.match?.workId ?? '';
    expect(workId).not.toBe('');
    expect(JSON.stringify(await localWorksRepo.get(workId))).not.toContain('27205');
    expect(JSON.stringify(await readKv<unknown>(metadataScrapeKeyOf(workId)))).toContain('27205');
  });

  it('上行只带片名：本机根编号与目录路径都不出去', async () => {
    await scrapeOne(targetOf({ rootId: 'root-secret', dirPath: '私密目录/电影/盗梦空间 (2010)' }));
    const uplink = JSON.stringify(h.searchWorks.mock.calls);
    expect(uplink).toContain('盗梦空间');
    expect(uplink).not.toContain('root-secret');
    expect(uplink).not.toContain('私密目录');
  });
});
