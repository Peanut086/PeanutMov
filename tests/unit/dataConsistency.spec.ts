/**
 * C2 数据一致性巡检（E5）
 *
 * 验收指标写的是「人为造三类孤儿记录，巡检全部命中」。这里一次造**六族**，因为把
 * `media.merge.*` 纳进来时，§B9 与 `resolveMergeRoot` 的注释都明确把「陈旧边/环状边无人清理」
 * 推给了 C2——不测它，那两个「等 C2」就还挂着。
 *
 * 除了命中，另外钉住四件在真实库里最容易出事的事：
 * 1. **两族历史必须分开**：源已删（REV-24 要保留）与 `sourceId=local`（身份在作品投影表）
 *    都不能被算进「指向已删条目的历史」，否则一次修复就把用户的观看史删掉半截；
 * 2. **有快照的历史只报不修**：`mediaSnapshot` 是能自愈的凭证，删了才是破坏；
 * 3. **触顶不判**：台账超过上限时结论是 `unavailable` + `count: null`，界面上写「未判」，
 *    绝不折算成 0（IM-04 的口径）；
 * 4. **修复必须可撤销，且撤销不会把别的数据盖掉**：撤销只放回快照里那些主键，
 *    中途用户自己写进去的更新不受影响。快照超过 `UNDO_MAX_ROWS` 时修复直接中止。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadRepo } from '@/db/repositories/downloadRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { KV_PREFIX_MEDIA_MERGE } from '@/db/kvKeys';
import { dataConsistencyService } from '@/services/dataConsistencyService';
import { mediaMergeService } from '@/services/mediaMerge';
import type { DownloadTask, HistoryRecord, LocalWorkRecord, MediaItem, Source } from '@/types';

import { resetAll } from './helpers';

const NOW = 1_700_000_000_000;
const LIVE = 'src-live';

/** 被引用面的标题：`甲剧` 由条目引用、`乙剧` 由本地作品引用（巡检不看 localWorks 就会误判空转） */
function mediaOf(id: string, sourceId: string, title: string): MediaItem {
  return {
    id,
    sourceId,
    sourceItemId: id,
    title,
    originalTitle: null,
    type: 'movie',
    year: 2020,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: title,
    isDemo: false,
    cachedAt: NOW,
    updatedAt: NOW,
  };
}

function historyOf(id: string, sourceId: string, mediaId: string, withSnapshot: boolean): HistoryRecord {
  return {
    id,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:e1`,
    episodeNumber: 1,
    title: `历史 ${id}`,
    posterUrl: null,
    positionSec: 30,
    durationSec: 100,
    progress: 0.3,
    finished: false,
    totalEpisodes: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...(withSnapshot
      ? { mediaSnapshot: { sourceItemId: mediaId, type: 'movie', year: null, episodeCount: null, originalTitle: null } }
      : {}),
  };
}

function taskOf(id: string, overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id,
    sourceId: LIVE,
    mediaId: 'm-live',
    episodeId: 'm-live:e1',
    episodeNumber: 1,
    title: '甲剧',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: NOW,
    totalBytes: 1000,
    downloadedBytes: 1000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: `downloads/${id}.mp4`,
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

function sourceOf(id: string): Source {
  return {
    id,
    key: id,
    name: `源 ${id}`,
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function findingOf<T extends { kind: string }>(rows: T[], kind: string): T {
  const hit = rows.find((item) => item.kind === kind);
  if (!hit) throw new Error(`巡检结果里没有 ${kind} 这条判据`);
  return hit;
}

/** 边键就是 `media.merge.<归一化根>`，写入时已是根口径（同 `mediaMergeKeyOf`） */
async function seedEdge(from: string, into: string): Promise<void> {
  await kvRepo.set(`${KV_PREFIX_MEDIA_MERGE}${from}`, { into, at: NOW });
}

/** 作品投影行：`第2季` 这类季号写法会被 `normalizeMediaRoot` 剥掉，落回根标题「乙剧」 */
function localWorkOf(title: string): LocalWorkRecord {
  return {
    workId: 'lw-root/dir',
    rootId: 'root',
    dirPath: 'dir',
    title,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: NOW,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: NOW,
  };
}

/** 造齐六族的现场：每族一行命中 + 若干对照行，断言看的是「就是这一行」而不是「碰巧有一行」 */
async function seedWorld(): Promise<void> {
  await sourceRepo.saveMany([sourceOf(LIVE)]);
  await mediaRepo.upsertMany([
    mediaOf('m-live', LIVE, '甲剧'),
    mediaOf('m-orphan', 'src-gone', '丙剧'),
    mediaOf('m-fold', LIVE, '甲剧 2020'),
  ]);
  await historyRepo.saveMany([
    historyOf('h-ok', LIVE, 'm-live', false),
    // 断链且无快照 → dangling-history
    historyOf('h-dangling', LIVE, 'm-missing', false),
    // 断链但有快照 → snapshot-history（只报不修）
    historyOf('h-snapshot', LIVE, 'm-missing-2', true),
    // 源已删的历史：REV-24 明确保留，不许被算进断链
    historyOf('h-source-gone', 'src-gone', 'm-orphan', false),
    // 本地播放的历史：身份在作品投影表，不在 media 表
    historyOf('h-local', 'local', 'lw-root/dir', false),
  ]);
  await Promise.all([
    downloadRepo.save(
      taskOf('dl-suspect', {
        integrity: { state: 'suspect', checkedAt: NOW, reason: 'artifact-short', artifactBytes: 100, expectedBytes: 1000, ratio: 0.1 },
      }),
    ),
    downloadRepo.save(taskOf('dl-ok', { integrity: { state: 'ok', checkedAt: NOW } })),
    downloadRepo.save(taskOf('dl-never-checked', { integrity: null })),
  ]);
  // 乙剧 只有本地作品在用（投影行标题洗出来正是它）；甲剧 被条目标题引用；
  // 丁剧 四份台账里没人提 → 空转；环 = A ⇄ B
  await localWorksRepo.replaceRoot('root', [localWorkOf('乙剧 第2季')]);
  await seedEdge('乙剧', '甲剧');
  await seedEdge('丁剧', '甲剧');
  await seedEdge('环A', '环B');
  await seedEdge('环B', '环A');
  await mediaMergeService.refresh();
}

beforeEach(async () => {
  await resetAll();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('C2 数据一致性巡检', () => {
  it('人为造的六族孤儿记录，巡检全部命中', async () => {
    await seedWorld();
    const report = await dataConsistencyService.inspect(NOW);
    const byKind = report.findings;

    expect(findingOf(byKind, 'orphan-media').count).toBe(1);
    expect(findingOf(byKind, 'orphan-media').items.map((row) => row.id)).toEqual(['m-orphan']);
    expect(findingOf(byKind, 'dangling-history').count).toBe(1);
    expect(findingOf(byKind, 'dangling-history').items.map((row) => row.id)).toEqual(['h-dangling']);
    expect(findingOf(byKind, 'snapshot-history').count).toBe(1);
    expect(findingOf(byKind, 'snapshot-history').items.map((row) => row.id)).toEqual(['h-snapshot']);
    expect(findingOf(byKind, 'suspect-artifact').count).toBe(1);
    expect(findingOf(byKind, 'suspect-artifact').items.map((row) => row.id)).toEqual(['dl-suspect']);
    expect(findingOf(byKind, 'stale-merge-edge').count).toBe(1);
    expect(findingOf(byKind, 'stale-merge-edge').items.map((row) => row.id)).toEqual([
      `${KV_PREFIX_MEDIA_MERGE}丁剧`,
    ]);
    expect(findingOf(byKind, 'loop-merge-edge').count).toBe(2);
    expect(report.overCap).toEqual([]);
    expect(report.census).toEqual({
      sources: 1,
      media: 3,
      history: 5,
      downloads: 3,
      localWorks: 1,
      mergeEdges: 4,
    });
  });

  it('源已删与本地播放的历史都不进断链判据；带快照的只报不修', async () => {
    await seedWorld();
    const report = await dataConsistencyService.inspect(NOW);
    const dangling = findingOf(report.findings, 'dangling-history');
    const ids = dangling.items.map((row) => row.id);
    expect(ids).not.toContain('h-source-gone');
    expect(ids).not.toContain('h-local');
    expect(dangling.repairable).toBe(true);
    // 快照族没有修复按钮：它是自愈凭证，不是垃圾
    expect(findingOf(report.findings, 'snapshot-history').repairable).toBe(false);
  });

  it('链（A→B→C）不算环，自环算', async () => {
    await sourceRepo.saveMany([sourceOf(LIVE)]);
    await mediaRepo.upsertMany([mediaOf('m-live', LIVE, '片A')]);
    await seedEdge('片A', '片B');
    await seedEdge('片B', '片C');
    await seedEdge('自环', '自环');
    await mediaMergeService.refresh();

    const report = await dataConsistencyService.inspect(NOW);
    const loops = findingOf(report.findings, 'loop-merge-edge');
    expect(loops.items.map((row) => row.id)).toEqual([`${KV_PREFIX_MEDIA_MERGE}自环`]);
  });

  it('三类修复都能落库，撤销把每一类都原样放回', async () => {
    await seedWorld();
    expect((await mediaRepo.get('m-orphan'))?.id).toBe('m-orphan');

    const mediaRepair = await dataConsistencyService.repair('orphan-media');
    expect(mediaRepair.removed).toBe(1);
    expect(await mediaRepo.get('m-orphan')).toBeNull();
    expect(mediaRepair.undoId).toMatch(/^orphan-media-/);
    expect(await dataConsistencyService.restoreUndo(mediaRepair.undoId!)).toMatchObject({ restored: 1 });
    expect((await mediaRepo.get('m-orphan'))?.title).toBe('丙剧');

    const historyRepair = await dataConsistencyService.repair('dangling-history');
    expect(historyRepair.removed).toBe(1);
    expect(await historyRepo.get('h-dangling')).toBeNull();
    // 只删断链那一条：快照族、源已删族、本地族都还在
    expect(await historyRepo.get('h-snapshot')).not.toBeNull();
    expect(await historyRepo.get('h-local')).not.toBeNull();
    await dataConsistencyService.restoreUndo(historyRepair.undoId!);
    expect((await historyRepo.get('h-dangling'))?.mediaId).toBe('m-missing');

    const edgeRepair = await dataConsistencyService.repair('stale-merge-edge');
    expect(edgeRepair.removed).toBe(1);
    expect(await kvRepo.get(`${KV_PREFIX_MEDIA_MERGE}丁剧`)).toBeNull();
    // 放回的是原样（含当初的写入时刻 `at`），不是重新折一次
    expect((await dataConsistencyService.restoreUndo(edgeRepair.undoId!)).restored).toBe(1);
    expect(await kvRepo.get(`${KV_PREFIX_MEDIA_MERGE}丁剧`)).toEqual({ into: '甲剧', at: NOW });

    const loopRepair = await dataConsistencyService.repair('loop-merge-edge');
    expect(loopRepair.removed).toBe(2);
    expect(await kvRepo.get(`${KV_PREFIX_MEDIA_MERGE}环A`)).toBeNull();
    expect(await kvRepo.get(`${KV_PREFIX_MEDIA_MERGE}环B`)).toBeNull();
  });

  it('撤销只放回快照里的行：中途用户自己写的更新不被盖掉', async () => {
    await seedWorld();
    const repair = await dataConsistencyService.repair('dangling-history');
    // 删完之后用户又往同一主键写了新位置（例如重新播了一遍），撤销不该拿旧值盖它
    await historyRepo.save({ ...historyOf('h-dangling', LIVE, 'm-missing', false), positionSec: 88 });
    await dataConsistencyService.restoreUndo(repair.undoId!);
    expect((await historyRepo.get('h-dangling'))?.positionSec).toBe(88);
  });

  it('台账触顶：依赖它的判据一律未判（不是 0），修复也中止', async () => {
    await seedWorld();
    vi.spyOn(mediaRepo, 'count').mockResolvedValue(20_001);
    const report = await dataConsistencyService.inspect(NOW);

    expect(report.overCap).toEqual(['media']);
    for (const kind of ['orphan-media', 'dangling-history', 'snapshot-history', 'stale-merge-edge', 'loop-merge-edge']) {
      const finding = findingOf(report.findings, kind);
      expect(finding.evidence, kind).toBe('unavailable');
      expect(finding.count, kind).toBeNull();
      expect(finding.repairable, kind).toBe(false);
    }
    // 下载台账没触顶，那一族照常给数
    expect(findingOf(report.findings, 'suspect-artifact').count).toBe(1);
    expect((await dataConsistencyService.repair('orphan-media')).removed).toBe(0);
    expect((await dataConsistencyService.repair('stale-merge-edge')).removed).toBe(0);
  });

  it('合并边台账触顶：两族判据都算未判，修复也中止（不拿扫到一半的边做删除裁决）', async () => {
    await seedWorld();
    vi.spyOn(kvRepo, 'scanPrefix').mockImplementation(async (_prefix, _limit, onRow) => {
      onRow(`${KV_PREFIX_MEDIA_MERGE}丁剧`, { into: '甲剧', at: NOW });
      return { rows: 20_001, truncated: true };
    });

    const report = await dataConsistencyService.inspect(NOW);
    expect(report.overCap).toContain('mergeEdges');
    for (const kind of ['stale-merge-edge', 'loop-merge-edge']) {
      expect(findingOf(report.findings, kind).evidence, kind).toBe('unavailable');
      expect(findingOf(report.findings, kind).count, kind).toBeNull();
      expect(findingOf(report.findings, kind).repairable, kind).toBe(false);
    }
    // 台账那一格照旧给数（它是「扫到的条数」），但「本轮未扫」里点名了 mergeEdges
    expect(report.census.mergeEdges).toBe(1);
    expect((await dataConsistencyService.repair('stale-merge-edge')).removed).toBe(0);
    expect(await kvRepo.get(`${KV_PREFIX_MEDIA_MERGE}丁剧`)).not.toBeNull();
  });

  it('超出单次快照上限时中止修复，不做不可回退的批量删除', async () => {
    await seedWorld();
    // 现场造 2001 行没有意义（`saveVia` 会按 `HISTORY_MAX` 淘汰），越界判定看的是全量集合本身，
    // 所以直接把 `collect` 的结果灌成刚好越界的一批，验的是修复入口那道闸门
    const rows = Array.from({ length: 2001 }, (_, i) => historyOf(`h_bulk_${i}`, LIVE, `m-missing-${i}`, false));
    vi.spyOn(dataConsistencyService, 'collectDanglingHistory').mockResolvedValue({ rows });

    const result = await dataConsistencyService.repair('dangling-history');
    expect(result.removed).toBe(0);
    expect(result.undoId).toBeNull();
    expect(result.message).toContain('超出单次快照上限');
    // 一道都没删：原来那条真断链行还在，也没留下半截撤销记录
    expect(await historyRepo.get('h-dangling')).not.toBeNull();
    expect(await dataConsistencyService.listUndoEntries()).toEqual([]);
  });

  it('正控制：巡检确实会改判——修完再扫，命中数归零', async () => {
    await seedWorld();
    const before = await dataConsistencyService.inspect(NOW);
    expect(findingOf(before.findings, 'dangling-history').count).toBe(1);

    await dataConsistencyService.repair('dangling-history');
    const after = await dataConsistencyService.inspect(NOW);
    expect(findingOf(after.findings, 'dangling-history').count).toBe(0);
    expect(findingOf(after.findings, 'dangling-history').evidence).toBe('count_only');
    // 修完的批次仍可撤销
    expect((await dataConsistencyService.listUndoEntries()).map((entry) => entry.kind)).toEqual([
      'dangling-history',
    ]);
  });
});
