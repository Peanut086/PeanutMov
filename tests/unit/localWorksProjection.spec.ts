import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { appEvents } from '@/services/events';
import { localRootIdOf } from '@/services/localRootService';
import {
  localWorkProjectionService,
  localWorkIdOf,
  __resetLocalWorkProjection,
} from '@/services/localWorkProjectionService';
import { LOCAL_SCAN_MAX_ENTRIES } from '@/shared/constants';
import { newId } from '@/shared/id';
import type {
  LocalEntryKind,
  LocalFileEntry,
  LocalParseOverride,
  LocalRootRecord,
  LocalScanRun,
  LocalScanStats,
  LocalWorkRecord,
} from '@/types';

import { resetAll, tick } from './helpers';

/**
 * 本地作品投影构建（HM-02B 批次 B）。
 *
 * 投影服务不碰桥，只读 `localFiles` 写 `localWorks`，所以这里**不 mock 文件系统**——
 * 直接造索引条目与台账，断言全部落在库里的行上（"算对了"只有落库才算数）。
 * 钉住的四类回归：
 * - 结算口径全是事实：一个目录一行、字幕按主干配对、可用性分项汇总，没有一项是猜的；
 *   识别字段（MD-01）另走一档——它带把握度落库，认不出就是 `null`，见「识别字段落库」；
 * - 脏轮 / 非干净终态 / 代次对不上，一律不动旧投影——宁可旧，不可假；
 * - 调度是事件驱动、一次一根、串行，重复事件合流成「还要再跑」而不是并发第二条游标；
 * - 单根失败只脏自己，取消不写半个批次。
 * - 用户确认（MD-01 批次 C）只在 `fileId` 与 `revision` 都对得上时才盖过推断，
 *   改名照旧生效、换内容作废但确认行不删、跨根不串。
 * - 用户指定封面（MD-03 批次 C）与确认**判活口径相反**：代次变了照样生效（用户认的是那张图），
 *   但图取不到时不覆盖推断（不给一张加载不出来的封面），且按 `fileId` 跟着文件搬家。
 */

const RUN_ID = 'run-1';
const URI_A = 'local-fs:primary:Movies';
const URI_B = 'local-fs:primary:TV';

function cleanStats(over: Partial<LocalScanStats> = {}): LocalScanStats {
  return {
    seen: 0,
    written: 0,
    skippedByExt: 0,
    dirs: 0,
    failedDirs: 0,
    skippedByDepth: 0,
    ...over,
  };
}

/**
 * 台账主键按根派生：`scanRuns` 以 `id` 为主键，多根共用一个字面量会让后写的根**覆盖**前一个，
 * 于是 `latestByRoot` 查不到轮次，重建被闸门挡下（表现是"投影永远空着"）。
 */
const runIds = new Map<string, string>();
const runIdOf = (rootId: string): string => runIds.get(rootId) ?? RUN_ID;

async function seedRoot(uri = URI_A, over: Partial<LocalRootRecord> = {}): Promise<string> {
  const id = localRootIdOf(uri);
  const runId = `run-${uri}`;
  runIds.set(id, runId);
  await localRootRepo.save({
    id,
    platform: 'android',
    uri,
    displayName: uri.slice(uri.lastIndexOf(':') + 1),
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 10,
    lastScanAt: 100,
    addedAt: 10,
    updatedAt: 100,
    handle: null,
    // 生产语义：settleRun 在终态同事务里清掉 activeScanId，重建事件到达时它必是 null。
    // 闸门判的是 scanGeneration 与台账代次一致（MuMu 验收 D1），不是 activeScanId。
    activeScanId: null,
    scanGeneration: 1,
    ...over,
  });
  return id;
}

/** 写该根的台账。默认 generation=1 与根上的 scanGeneration 同源（闸门要比这两个值）；不调用它则该根没有合格轮 */
async function seedRun(rootId: string, over: Partial<LocalScanRun> = {}): Promise<string> {
  const id = over.id ?? runIdOf(rootId);
  await scanRunRepo.save({
    rootId,
    generation: 1,
    state: 'completed',
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: cleanStats(),
    currentDir: null,
    startedAt: 100,
    updatedAt: 100,
    finishedAt: 100,
    errorCode: null,
    errorMessage: null,
    ...over,
    id,
  });
  return id;
}

/** 追加一条更晚的台账（`latestByRoot` 按 startedAt 倒序取，所以它就成了"最新一轮"） */
async function addLatestRun(rootId: string, over: Partial<LocalScanRun> = {}): Promise<string> {
  return seedRun(rootId, {
    id: `${runIdOf(rootId)}-next`,
    startedAt: 200,
    updatedAt: 200,
    finishedAt: 200,
    ...over,
  });
}

async function seedFiles(
  rootId: string,
  spec: Array<[path: string, kind?: LocalEntryKind, over?: Partial<LocalFileEntry>]>,
): Promise<void> {
  const rows: LocalFileEntry[] = spec.map(([path, kind = 'video', over = {}]) => ({
    id: newId(),
    rootId,
    relativePath: path,
    name: path.split('/').pop() ?? path,
    ext: (path.split('.').pop() ?? '').toLowerCase(),
    kind,
    documentId: `doc:${path}`,
    mimeType: kind === 'subtitle' ? 'text/plain' : 'video/mp4',
    size: 1_024,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: RUN_ID,
    ...over,
  }));
  await localFileRepo.putBatch(rows);
}

/**
 * 拦住「下一次整根折叠」：用来造「重建正在进行」这个现场（合流、取消都依赖它）。
 * 只拦一次，`release()` 之后自动直通真实实现，否则后续轮次会永远挂着。
 */
function gateNextScan(rootIds?: string[]) {
  const original = localFileRepo.scanPathsInOrder.bind(localFileRepo);
  let pending: (() => void) | null = null;
  let armed = true;
  const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder').mockImplementation(((
    rootId: string,
    onBatch: Parameters<typeof original>[1],
    batchSize?: number,
  ) => {
    if (!armed || (rootIds && !rootIds.includes(rootId))) {
      return original(rootId, onBatch, batchSize);
    }
    armed = false;
    return new Promise<{ scanned: number; stoppedEarly: boolean }>((resolve) => {
      pending = () => {
        void original(rootId, onBatch, batchSize).then(resolve);
      };
    });
  }) as typeof localFileRepo.scanPathsInOrder);
  return {
    spy,
    get blocked(): boolean {
      return pending !== null;
    },
    release(): void {
      const run = pending;
      pending = null;
      run?.();
    },
  };
}

/** 等排队中的重建跑完：`requestRebuild` 是事件式的、不返回 Promise，只能靠让位收敛 */
async function settleRounds(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await tick(1);
}

async function dirsOf(rootId: string): Promise<string[]> {
  const out: string[] = [];
  await localWorksRepo.scanWorks(rootId, (batch) => {
    out.push(...batch.map((r) => r.dirPath));
  });
  return out.sort();
}

async function rowsOf(rootId: string): Promise<LocalWorkRecord[]> {
  const out: LocalWorkRecord[] = [];
  await localWorksRepo.scanWorks(rootId, (batch) => {
    out.push(...batch);
  });
  return out;
}

const byDir = (rows: LocalWorkRecord[]): Map<string, LocalWorkRecord> =>
  new Map(rows.map((r) => [r.dirPath, r]));

beforeEach(async () => {
  await resetAll();
  __resetLocalWorkProjection();
});

afterEach(() => {
  vi.restoreAllMocks();
  __resetLocalWorkProjection();
});

describe('单目录结算（计数与可用性是事实）', () => {
  it('一个目录一行：目录名即标题，根目录散文件用授权展示名', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['love-restaurant/S01E01.mp4'],
      ['love-restaurant/S01E02.mp4'],
      ['other/episode.mkv'],
      ['loose.mp4'],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = byDir(await rowsOf(rootId));
    expect([...rows.keys()].sort()).toEqual(['', 'love-restaurant', 'other']);
    expect(rows.get('')).toMatchObject({ title: 'Movies', fileCount: 1 });
    expect(rows.get('love-restaurant')).toMatchObject({ title: 'love-restaurant', fileCount: 2 });
    expect(rows.get('other')).toMatchObject({ title: 'other', fileCount: 1 });
    expect(localWorkProjectionService.stateOf(rootId)?.state).toBe('ready');
    expect(localWorkProjectionService.stateOf(rootId)?.works).toBe(3);
  });

  it('嵌套目录各自成行，不把整棵子树并成一个作品', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/b/y.mp4'], ['a/b/c/z.mp4']]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect(await dirsOf(rootId)).toEqual(['a', 'a/b', 'a/b/c']);
  });

  it('纯字幕 / 纯图片目录不成行；计数分别只数自己的类', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/a.srt', 'subtitle'],
      ['movie/fanart.jpg', 'image'],
      ['movie/tvshow.nfo', 'nfo'],
      ['subs-only/only.srt', 'subtitle'],
      ['pics-only/poster.jpg', 'image'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = await rowsOf(rootId);
    expect(rows.map((r) => r.dirPath)).toEqual(['movie']);
    expect(rows[0]).toMatchObject({ fileCount: 1, subtitleCount: 1, title: 'movie' });
    // 主键由「根 + 目录」派生：重复重建必定落回同一行，不会越建越多
    expect(rows[0]?.workId).toBe(localWorkIdOf(rootId, 'movie'));
  });

  it('字幕配对：同主干与「主干 + .」都算，不同主干不算', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['a/ep1.mp4', 'video'],
      ['a/ep1.srt', 'subtitle'],
      ['b/ep2.mp4', 'video'],
      ['b/ep2.chs.srt', 'subtitle'],
      ['c/ep3.mp4', 'video'],
      ['c/other.srt', 'subtitle'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = byDir(await rowsOf(rootId));
    expect(rows.get('a')?.hasSubtitle).toBe(true);
    expect(rows.get('b')?.hasSubtitle).toBe(true);
    expect(rows.get('c')?.hasSubtitle).toBe(false);
  });

  it('字幕在路径序里排在视频前面时也配对（流式折叠不能只判"视频先到"那一侧）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    // `z.chs.srt` 排在 `z.mp4` 之前（'c' < 'm'），所以字幕先进桶
    await seedFiles(rootId, [
      ['d/z.chs.srt', 'subtitle'],
      ['d/z.mp4', 'video'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const rows = byDir(await rowsOf(rootId));
    expect(rows.get('d')).toMatchObject({ hasSubtitle: true, fileCount: 1, subtitleCount: 1 });
  });

  it('可用性汇总：missing 与 permission_required 各标各的，availableCount 只数可用', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['ok/a.mp4', 'video', { availability: 'available' }],
      ['gone/b.mp4', 'video', { availability: 'missing' }],
      ['locked/c.mkv', 'video', { availability: 'permission_required' }],
      // 没有 availability 格的 v10 存量行按可用读，不能算成缺失
      ['legacy/d.mp4', 'video'],
      // 可用性只数视频：一张取不到的海报不能说「这个作品有内容缺失」，
      // 一个还在的字幕也不该给 availableCount 凑数
      ['ok/fanart.jpg', 'image', { availability: 'missing' }],
      ['gone/a.srt', 'subtitle', { availability: 'available' }],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = byDir(await rowsOf(rootId));
    expect(rows.get('ok')).toMatchObject({
      hasMissing: false,
      hasPermissionIssue: false,
      availableCount: 1,
    });
    expect(rows.get('gone')).toMatchObject({
      hasMissing: true,
      hasPermissionIssue: false,
      availableCount: 0,
    });
    expect(rows.get('locked')).toMatchObject({
      hasMissing: false,
      hasPermissionIssue: true,
      availableCount: 0,
    });
    expect(rows.get('legacy')).toMatchObject({ hasMissing: false, availableCount: 1 });
  });

  it('lastScannedAt 取目录内最大值，来源轮次与代次一并留痕', async () => {
    const rootId = await seedRoot(URI_A, { scanGeneration: 4 });
    await seedRun(rootId, { generation: 4 });
    await seedFiles(rootId, [
      ['e/a.mp4', 'video', { lastSeenAt: 300 }],
      ['e/b.mp4', 'video', { lastSeenAt: 900 }],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = await rowsOf(rootId);
    expect(rows[0]).toMatchObject({
      lastScannedAt: 900,
      sourceRunId: runIdOf(rootId),
      scanGeneration: 4,
    });
    expect((rows[0]?.builtAt ?? 0).toString()).not.toBe('0');
  });

  it('只算自己那根：别的根的条目一条都不会混进来', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['shared/x.mp4', 'video']]);
    await seedFiles(rootB, [
      ['shared/y.mp4', 'video'],
      ['shared/z.mp4', 'video'],
    ]);

    await localWorkProjectionService.requestRebuild(rootA);
    await settleRounds();
    expect((await rowsOf(rootA)).map((r) => r.fileCount)).toEqual([1]);
    expect(await localWorksRepo.countByRoot(rootB)).toBe(0);
    expect(localWorkProjectionService.stateOf(rootB)).toBeNull();
  });
});

describe('识别字段落库（MD-01 批次 B）', () => {
  it('目录级身份随投影一起落库：集数、类型、年份、待确认数都是读回来的', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['士兵突击/S01E01.1080p.mkv'],
      ['士兵突击/S01E02.1080p.mkv'],
      ['士兵突击/S01E03.1080p.mkv'],
      ['Round 6 (2021)/Round.6.2021.S01E01.mkv'],
      ['Round 6 (2021)/Round.6.2021.S01E02.mkv'],
      ['随手拍/a.mp4', 'video'],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const rows = byDir(await rowsOf(rootId));

    expect(rows.get('士兵突击')).toMatchObject({
      title: '士兵突击',
      mediaKind: 'series',
      episodeCount: 3,
      parseConfidence: 'high',
      needsReviewCount: 0,
      year: null,
    });
    expect(rows.get('Round 6 (2021)')).toMatchObject({
      mediaKind: 'series',
      episodeCount: 2,
      year: 2021,
      parsedTitle: 'Round 6',
    });
    // 认不出来就整片留空：`title` 还是目录名，其余一律 null，不填 0 也不填 'other'
    expect(rows.get('随手拍')).toMatchObject({
      title: '随手拍',
      mediaKind: null,
      episodeCount: null,
      year: null,
      parsedTitle: null,
      parseConfidence: 'low',
    });
  });

  it('重建是幂等的：同一批条目连建两轮，识别字段不会漂', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['狂飙/S01E01.mkv'],
      ['狂飙/S01E02.mkv'],
      ['狂飙/S01E03.mkv'],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const first = await rowsOf(rootId);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const second = await rowsOf(rootId);

    const identity = (rows: LocalWorkRecord[]) =>
      rows.map((r) => [
        r.dirPath, r.year, r.mediaKind, r.episodeCount, r.parsedTitle, r.parseConfidence, r.needsReviewCount,
      ]);
    expect(identity(second)).toEqual(identity(first));
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ episodeCount: 3, mediaKind: 'series', parseConfidence: 'high' });
  });

  it('脏轮跳过重建时，旧投影里已经确认过的识别字段原样留着', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['老友记/S01E01.mkv'],
      ['老友记/S01E02.mkv'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    // 下一轮半途取消（脏轮）：闸门该拦住整根替换，识别结果不能凭空变成 null
    await addLatestRun(rootId, { state: 'canceled', stats: cleanStats({ seen: 3 }) });
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = byDir(await rowsOf(rootId));
    expect(rows.get('老友记')).toMatchObject({ episodeCount: 2, mediaKind: 'series' });
    expect(localWorkProjectionService.stateOf(rootId)?.lastSkipped).toBeTruthy();
  });
});

describe('确认覆盖生效与判活（MD-01 批次 C / 决策 X4）', () => {
  async function firstEntry(rootId: string, dirPath = ''): Promise<LocalFileEntry> {
    const { entries } = await localFileRepo.listDirEntries(rootId, dirPath);
    const row = entries[0];
    if (!row) throw new Error(`夹具缺少 ${dirPath} 的条目`);
    return row;
  }

  /** 写一条确认，形状与 `localParseReviewService` 落库的完全一致（判定只看 fileId + revision） */
  async function confirmFile(
    entry: LocalFileEntry,
    patch: LocalParseOverride['patch'],
    over: Partial<LocalParseOverride> = {},
  ): Promise<void> {
    await localParseOverrideRepo.save({
      fileId: entry.id,
      rootId: entry.rootId,
      relativePath: entry.relativePath,
      name: entry.name,
      revision: entry.revision ?? 1,
      patch,
      confirmedAt: 2_000,
      ...over,
    });
  }

  it('确认过的那几格随投影落库，把握度记成 `user`', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['随手拍/a.mp4'], ['随手拍/b.mp4']]);
    // 整目录读不出任何东西：无确认时是 low，两条都要过目
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect(byDir(await rowsOf(rootId)).get('随手拍')).toMatchObject({
      parseConfidence: 'low',
      year: null,
      needsReviewCount: 2,
    });

    await confirmFile(await firstEntry(rootId, '随手拍'), { year: 1994 });
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const row = byDir(await rowsOf(rootId)).get('随手拍');
    expect(row).toMatchObject({ year: 1994, parseConfidence: 'user' });
    // 生效那条退出队列，另一条还留着：徽标该从 2 变 1，不是清零
    expect(row?.needsReviewCount).toBe(1);
  });

  it('改名（`fileId` 与代次都没动）后重扫，确认照样生效', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['沙丘/Dune.2021.1080p.mkv']]);
    const entry = await firstEntry(rootId, '沙丘');
    await confirmFile(entry, { title: '沙丘', year: 2021 });

    // 用户在文件系统里改了名：扫描侧按同一身份更新条目（`id` 不变、代次不变）
    await localFileRepo.putBatch([{ ...entry, relativePath: '沙丘/沙丘.mp4', name: '沙丘.mp4', ext: 'mp4' }]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(byDir(await rowsOf(rootId)).get('沙丘')).toMatchObject({
      parsedTitle: '沙丘',
      year: 2021,
      parseConfidence: 'user',
      needsReviewCount: 0,
    });
  });

  it('内容换了（代次不一致）→ 本轮不采用确认，但确认行留着', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['沙丘/Dune.2021.mkv']]);
    const entry = await firstEntry(rootId, '沙丘');
    await confirmFile(entry, { year: 1994 });

    // 同一路径换内容：`revision` +1，那条确认说的已经不是现在这个文件
    await localFileRepo.putBatch([{ ...entry, revision: 2 }]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const row = byDir(await rowsOf(rootId)).get('沙丘');
    expect(row).toMatchObject({ year: 2021, needsReviewCount: 1 });
    expect(row?.parseConfidence).not.toBe('user');
    // 一次内容变化不该把用户说过的话抹掉：行仍在库里，等他重新确认
    expect(await localParseOverrideRepo.get(entry.id)).toMatchObject({ revision: 1, patch: { year: 1994 } });
  });

  it('确认按根隔离：别的根有同名同路径文件也不会被顶掉', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['沙丘/Dune.2021.mkv']]);
    await seedFiles(rootB, [['沙丘/Dune.1984.mkv']]);
    await confirmFile(await firstEntry(rootA, '沙丘'), { year: 1970 });

    await localWorkProjectionService.requestRebuild(rootA);
    await localWorkProjectionService.requestRebuild(rootB);
    await settleRounds();

    expect(byDir(await rowsOf(rootA)).get('沙丘')).toMatchObject({ year: 1970, parseConfidence: 'user' });
    expect(byDir(await rowsOf(rootB)).get('沙丘')).toMatchObject({ year: 1984 });
    expect(byDir(await rowsOf(rootB)).get('沙丘')?.parseConfidence).not.toBe('user');
  });
});

describe('重建闸门（脏轮不动旧投影）', () => {
  /** 先建出一版可辨认的旧投影，再改台账，看它动不动 */
  async function seedWithPriorProjection(): Promise<string> {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['old/a.mp4', 'video']]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect(await dirsOf(rootId)).toEqual(['old']);
    return rootId;
  }

  it('取消的轮次不重建，旧投影原样留着并标「本轮未重建」', async () => {
    const rootId = await seedWithPriorProjection();
    await addLatestRun(rootId, { state: 'canceled' });
    await seedFiles(rootId, [['newer/b.mp4', 'video']]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(await dirsOf(rootId)).toEqual(['old']);
    const status = localWorkProjectionService.stateOf(rootId);
    expect(status?.state).toBe('ready');
    expect(status?.lastSkipped).toBe('not_clean_terminal');
  });

  const dirtyCases: Array<[string, Partial<LocalScanStats>]> = [
    ['枚举失败的目录', { failedDirs: 1 }],
    ['超过深度上限', { skippedByDepth: 3 }],
    ['条目数触顶', { written: LOCAL_SCAN_MAX_ENTRIES }],
  ];
  it.each(dirtyCases)('脏轮（%s）不重建，旧投影留着', async (_label, statsOver) => {
    const rootId = await seedWithPriorProjection();
    await addLatestRun(rootId, { stats: cleanStats(statsOver) });
    await seedFiles(rootId, [['newer/b.mp4', 'video']]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(await dirsOf(rootId)).toEqual(['old']);
    expect(localWorkProjectionService.stateOf(rootId)?.lastSkipped).toBe('dirty_run');
  });

  it('从没扫完过（interrupted）时既不建也不留：状态停在 none', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId, { state: 'interrupted' });
    await seedFiles(rootId, [['a/x.mp4', 'video']]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect(await localWorksRepo.countByRoot(rootId)).toBe(0);
    const status = localWorkProjectionService.stateOf(rootId);
    expect(status?.state).toBe('none');
    expect(status?.lastSkipped).toBe('not_clean_terminal');
    expect(localWorkProjectionService.isAvailable()).toBe(false);
  });

  it('代次闸门：根的 scanGeneration 已被新一轮推走时整批丢弃（旧行不动，归「本轮未重建」）', async () => {
    const rootId = await seedWithPriorProjection();
    await addLatestRun(rootId);
    // 折叠期间来了新一轮扫描：startRun 已把根上的代次推到 2，而最新完成轮还停在 1
    await localRootRepo.save({
      ...(await localRootRepo.get(rootId))!,
      scanGeneration: 2,
    });

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(await dirsOf(rootId)).toEqual(['old']);
    const status = localWorkProjectionService.stateOf(rootId);
    // fenced 不是失败：新一轮跑完会再触发一次重建，状态回落到 ready / none 而不是 failed
    expect(status?.state).toBe('ready');
    expect(status?.lastSkipped).toBe('fenced');
    expect(status?.lastError).toBeNull();
  });

  it('根记录已被删除时不动任何行，也不把状态说成可用', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4', 'video']]);
    await localRootRepo.remove(rootId);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect(await localWorksRepo.countByRoot(rootId)).toBe(0);
    expect(localWorkProjectionService.stateOf(rootId)?.state).toBe('none');
  });
});

describe('调度：事件驱动、一次一根、可取消', () => {
  it('扫描完成事件自动触发重建：整根替换成当前内容，不需要界面点名', async () => {
    // 这条同时钉住一个真实踩过的坑：冷启动「所有根都已有投影」= 队列空 = 那一轮同步跑完，
    // 若串行闸门写在 promise 变量上（`worker = (async () => { ...; worker = null })()`），
    // 清理会先于赋值执行，闸门从此永久占住，之后每次 completed 都排不进队且全程无报错。
    // 预置一行对不上当前索引的旧投影（`stale-dir`）：事件生效后它必须消失。
    // 只断言「有行」是空转——冷启动也会建，看不出事件有没有接上。
    const rootId = await seedCleanRootWithProjection();
    await localWorksRepo.replaceRoot(rootId, [
      {
        workId: localWorkIdOf(rootId, 'stale-dir'),
        rootId,
        dirPath: 'stale-dir',
        title: 'stale-dir',
        fileCount: 1,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 1,
        lastScannedAt: 50,
        sourceRunId: RUN_ID,
        scanGeneration: 1,
        builtAt: 700,
      },
    ]);
    localWorkProjectionService.start();
    await settleRounds();
    expect(await dirsOf(rootId)).toEqual(['stale-dir']);

    appEvents.emit('localScan:changed', { rootId, runId: RUN_ID, state: 'completed' });
    await settleRounds();
    expect(await dirsOf(rootId)).toEqual(['a']);
  });

  /**
   * 造「投影已就位、台账干净」的现场：冷启动核对看到已有行就不会自己开游标，
   * 于是「spy 有没有被调用」只反映被测的那次事件，而不是启动补建——否则用例是空转的。
   */
  async function seedCleanRootWithProjection(uri = URI_A): Promise<string> {
    const rootId = await seedRoot(uri);
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4', 'video']]);
    await localWorksRepo.replaceRoot(rootId, [
      {
        workId: localWorkIdOf(rootId, 'a'),
        rootId,
        dirPath: 'a',
        title: 'a',
        fileCount: 1,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 1,
        lastScannedAt: 100,
        sourceRunId: RUN_ID,
        scanGeneration: 1,
        builtAt: 777,
      },
    ]);
    return rootId;
  }

  it('非 completed 的终态事件不排队（暂停 / 取消 / 失败 / 在跑都不该整根重读）', async () => {
    const rootId = await seedCleanRootWithProjection();
    const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder');
    localWorkProjectionService.start();
    await settleRounds();
    expect(spy).not.toHaveBeenCalled();

    for (const state of ['paused', 'canceled', 'failed', 'running'] as const) {
      appEvents.emit('localScan:changed', { rootId, runId: RUN_ID, state });
    }
    await settleRounds();
    expect(spy, '这四种状态都不该触发整根折叠').not.toHaveBeenCalled();
  });

  it('completed 事件在同样现场下确实会排队（上一条的反证，防止 spy 断言空转）', async () => {
    const rootId = await seedCleanRootWithProjection();
    const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder');
    localWorkProjectionService.start();
    await settleRounds();

    appEvents.emit('localScan:changed', { rootId, runId: RUN_ID, state: 'completed' });
    await settleRounds();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('stop 之后事件不再触发重建（重复装配不能留下野监听）', async () => {
    const rootId = await seedCleanRootWithProjection();
    localWorkProjectionService.start();
    await settleRounds();
    localWorkProjectionService.stop();
    localWorkProjectionService.stop();

    const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder');
    appEvents.emit('localScan:changed', { rootId, runId: RUN_ID, state: 'completed' });
    await settleRounds();
    expect(spy).not.toHaveBeenCalled();
  });

  it('重建在飞时再来事件只记「还要再跑」：整根读两轮，不是并发三条游标', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['a/x.mp4', 'video'],
      ['b/y.mp4', 'video'],
    ]);
    const gate = gateNextScan([rootId]);

    localWorkProjectionService.requestRebuild(rootId);
    for (let i = 0; i < 20 && !gate.blocked; i += 1) await tick(1);
    expect(gate.blocked, '第一轮应卡在整根折叠里').toBe(true);

    localWorkProjectionService.requestRebuild(rootId);
    localWorkProjectionService.requestRebuild(rootId);
    expect(localWorkProjectionService.stateOf(rootId)?.state).toBe('pending');

    gate.release();
    await settleRounds();

    // 合流生效 = 2 轮（在飞那轮 + 「还要再跑」那轮）；没合流会是 3 轮
    expect(gate.spy).toHaveBeenCalledTimes(2);
    expect(await dirsOf(rootId)).toEqual(['a', 'b']);
    expect(localWorkProjectionService.stateOf(rootId)?.state).toBe('ready');
  });

  it('取消：在跑的那根状态落回事实、整队清空，半个批次也不写库', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['a/x.mp4', 'video']]);
    await seedFiles(rootB, [['b/y.mp4', 'video']]);
    const gate = gateNextScan([rootA]);

    localWorkProjectionService.requestRebuild(rootA);
    localWorkProjectionService.requestRebuild(rootB);
    for (let i = 0; i < 20 && !gate.blocked; i += 1) await tick(1);
    expect(gate.blocked, 'rootA 应卡在整根折叠里').toBe(true);

    localWorkProjectionService.cancel();
    gate.release();
    await settleRounds();

    // A 被中断在批边界：不写半个批次；B 因为整队清空而根本不该读
    expect(await localWorksRepo.countByRoot(rootA)).toBe(0);
    expect(await localWorksRepo.countByRoot(rootB)).toBe(0);
    const status = localWorkProjectionService.stateOf(rootA);
    expect(status?.state).toBe('none');
    expect(status?.lastSkipped).toBe('canceled');
  });

  it('单根重建抛错只脏那根，别的根照常重建', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['a/x.mp4', 'video']]);
    await seedFiles(rootB, [['b/y.mp4', 'video']]);
    const original = localFileRepo.scanPathsInOrder.bind(localFileRepo);
    vi.spyOn(localFileRepo, 'scanPathsInOrder').mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      if (args[0] === rootA) return Promise.reject(new Error('桥挂了'));
      return original(...args);
    }) as typeof localFileRepo.scanPathsInOrder);

    localWorkProjectionService.requestRebuild(rootA);
    await settleRounds();
    expect(localWorkProjectionService.stateOf(rootA)?.state).toBe('failed');
    expect(localWorkProjectionService.stateOf(rootA)?.lastError).toBe('桥挂了');

    await localWorkProjectionService.ensureForKnownRoots();
    expect(localWorkProjectionService.stateOf(rootB)?.state).toBe('ready');
    expect(await dirsOf(rootB)).toEqual(['b']);
    expect(await localWorksRepo.countByRoot(rootA)).toBe(0);
    // 一个根失败不影响「库里有可用投影」这个结论
    expect(localWorkProjectionService.isAvailable()).toBe(true);
  });
});

describe('冷启动核对（pending → ready 那段）', () => {
  it('有投影的根直接标 ready 且不重跑；缺投影但有合格轮的补建；没扫过的标 none', async () => {
    const built = await seedRoot('local-fs:primary:Built');
    const pending = await seedRoot('local-fs:primary:Pending');
    const never = await seedRoot('local-fs:primary:Never');
    await seedRun(built);
    await seedRun(pending);
    await seedFiles(built, [['x/a.mp4', 'video']]);
    await seedFiles(pending, [['y/b.mp4', 'video']]);
    await localWorksRepo.replaceRoot(built, [
      {
        workId: localWorkIdOf(built, 'x'),
        rootId: built,
        dirPath: 'x',
        title: 'x',
        fileCount: 1,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 1,
        lastScannedAt: 100,
        sourceRunId: RUN_ID,
        scanGeneration: 1,
        builtAt: 777,
      },
    ]);
    const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder');

    await localWorkProjectionService.ensureForKnownRoots();

    expect(localWorkProjectionService.stateOf(built)?.state).toBe('ready');
    expect(localWorkProjectionService.stateOf(pending)?.state).toBe('ready');
    expect(localWorkProjectionService.stateOf(never)?.state).toBe('none');
    // 已有投影的根不重跑：整根读只发生一次（给缺投影那根补建）
    expect(spy).toHaveBeenCalledTimes(1);
    // 状态里的 builtAt 是「本次进程内的重建时刻」，冷启动没重建过就是 0；
    // 库里那行的 builtAt 才是上次建立时刻，冷启动不许改写它（否则「索引有多旧」永远显示成刚刚）
    expect(localWorkProjectionService.stateOf(built)?.builtAt).toBe(0);
    expect((await rowsOf(built))[0]?.builtAt).toBe(777);
    expect(await localWorksRepo.countByRoot(pending)).toBe(1);
  });

  it('扫描侧整库广播（rootId 与 state 皆 null）走全量核对', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4', 'video']]);
    const spy = vi.spyOn(localFileRepo, 'scanPathsInOrder');
    localWorkProjectionService.start();
    await settleRounds();
    // 装配期那一次核对已经把所有根过了一遍，只读一次整根
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await dirsOf(rootId)).toEqual(['a']);

    spy.mockClear();
    appEvents.emit('localScan:changed', { rootId: null, runId: null, state: null });
    await settleRounds();
    // 已就绪的根不该被整库广播再读一遍（扫描侧每批都可能广播）
    expect(spy, '整库广播不该把已建好的根重跑').not.toHaveBeenCalled();

    // 反证：投影缺失时，同一次广播必须把它补回来——否则上一条断言只是空转
    await localWorksRepo.deleteByRoot(rootId);
    localWorkProjectionService.forget(rootId);
    appEvents.emit('localScan:changed', { rootId: null, runId: null, state: null });
    await settleRounds();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await dirsOf(rootId)).toEqual(['a']);
  });

  it('根被移除后状态自动摘掉：不会替一个不存在的根说「可用」', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['a/x.mp4', 'video']]);
    await seedFiles(rootB, [['b/y.mp4', 'video']]);
    await localWorkProjectionService.ensureForKnownRoots();
    expect(localWorkProjectionService.isAvailable()).toBe(true);

    await localRootRepo.remove(rootA);
    await localWorksRepo.deleteByRoot(rootA);
    await localWorkProjectionService.ensureForKnownRoots();
    expect(localWorkProjectionService.stateOf(rootA)).toBeNull();
    expect(localWorkProjectionService.stateOf(rootB)?.state).toBe('ready');
    expect(localWorkProjectionService.isAvailable()).toBe(true);

    await localRootRepo.remove(rootB);
    await localWorksRepo.deleteByRoot(rootB);
    await localWorkProjectionService.ensureForKnownRoots();
    expect(localWorkProjectionService.isAvailable()).toBe(false);
  });

  it('statuses 是 shallowRef 快照：整表替换，界面 watch 引用即可看到状态翻转', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4', 'video']]);
    const before = localWorkProjectionService.statuses.value;
    await localWorkProjectionService.ensureForKnownRoots();
    expect(localWorkProjectionService.statuses.value).not.toBe(before);
    expect(localWorkProjectionService.statuses.value[rootId]?.state).toBe('ready');
  });
});

describe('封面身份落库（MD-03 批次 A）', () => {
  it('目录里的图选一张盖上作品：带 fileId / revision / 来源，只有身份没有地址', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['爱在黎明/爱在黎明.mp4', 'video'],
      ['爱在黎明/爱在黎明.jpg', 'image'],
      ['爱在黎明/poster.jpg', 'image'],
      ['爱在黎明/剧照.S01E02.jpg', 'image'],
      ['纯图/poster.jpg', 'image'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const rows = byDir(await rowsOf(rootId));
    // 纯图片目录仍然不成行（批次 A 没改变「只有视频才是一个作品」这条）
    expect([...rows.keys()].sort()).toEqual(['爱在黎明']);
    const poster = rows.get('爱在黎明')?.poster;
    // 与作品同名那张赢过 poster.jpg；剧照那张不参与——候选名里不含集号
    expect(poster?.source).toBe('dir-image');
    expect(poster?.revision).toBe(1);
    const picked = poster ? await localFileRepo.get(poster.fileId) : null;
    expect(picked?.relativePath).toBe('爱在黎明/爱在黎明.jpg');
  });

  it('图片取不到不影响可用性三格：那三项只数视频', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/poster.jpg', 'image', { availability: 'missing' }],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const row = (await rowsOf(rootId))[0];
    expect(row?.poster).toBeNull();
    // 一张取不到的海报不该替作品说「有内容缺失」——那会让筛选「可用」把片库筛空
    expect(row).toMatchObject({ hasMissing: false, hasPermissionIssue: false, fileCount: 1 });
  });

  it('内容代次跟着走：海报换了 revision +1，身份随之指向新内容', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/poster.jpg', 'image', { revision: 4 }],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    expect((await rowsOf(rootId))[0]?.poster).toMatchObject({ revision: 4 });
  });

  it('重复重建选出同一张：封面身份不能每次扫一遍就漂', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/b.jpg', 'image'],
      ['movie/z.jpg', 'image'],
    ]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const first = (await rowsOf(rootId))[0]?.poster;

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const second = (await rowsOf(rootId))[0]?.poster;
    // 命中同一行（workId 派生）且选出同一条 fileId，缓存键才不会天天失效
    expect(second).toEqual(first);
    expect(await localWorksRepo.countByRoot(rootId)).toBe(1);
  });
});

describe('用户指定封面盖过推断（MD-03 批次 C）', () => {
  /** 指定一条：口径与面板写入一致（`dirPath` 只作显示，不参与判定） */
  async function pickPoster(entry: LocalFileEntry, dirPath: string): Promise<void> {
    await localPosterOverrideRepo.replaceForDir({
      fileId: entry.id,
      rootId: entry.rootId,
      dirPath,
      name: entry.name,
      revision: entry.revision ?? 1,
      pickedAt: 1_700_000_300_000,
    });
  }

  it('挑中的那张赢过同名图：来源记 `user`，推断的结果不再作数', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['爱在黎明/爱在黎明.mp4', 'video'],
      ['爱在黎明/爱在黎明.jpg', 'image'],
      ['爱在黎明/剧照.S01E02.jpg', 'image'],
    ]);
    const rows = await localFileRepo.listByRoot(rootId, 50);
    await pickPoster(rows.find((r) => r.name === '剧照.S01E02.jpg') as LocalFileEntry, '爱在黎明');

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const poster = (await rowsOf(rootId))[0]?.poster;
    // 没有用户指定时同名图会赢（批次 A 已钉）；这里指定的那张必须盖过它
    expect(poster?.source).toBe('user');
    const picked = poster ? await localFileRepo.get(poster.fileId) : null;
    expect(picked?.name).toBe('剧照.S01E02.jpg');
  });

  it('图换了内容仍然生效（与识别确认相反）：用户认的是「这张图」，代次只跟着身份走', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/poster.jpg', 'image'],
    ]);
    const picked = (await localFileRepo.listByRoot(rootId, 50)).find((r) => r.kind === 'image');
    expect(picked).toBeTruthy();
    await pickPoster(picked as LocalFileEntry, 'movie');

    // 同名文件被换成另一张海报：`revision` +1，`fileId` 不变
    await localFileRepo.putBatch([{ ...(picked as LocalFileEntry), revision: 7, mtimeMs: 1_800_000_000_000 }]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const poster = (await rowsOf(rootId))[0]?.poster;
    expect(poster).toMatchObject({ fileId: (picked as LocalFileEntry).id, source: 'user' });
    // 缓存键必须指向新内容，否则换完海报卡片还是旧字节
    expect(poster?.revision).toBe(7);
  });

  it('指定的那张现在取不到时退回推断：宁可给一张能显示的，也不给一张永远加载不出来的', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/a.jpg', 'image'],
      ['movie/b.jpg', 'image'],
    ]);
    const rows = await localFileRepo.listByRoot(rootId, 50);
    // 指定的是 `a.jpg`（同名图，本来就会赢），但它现在取不到了
    await pickPoster(rows.find((r) => r.name === 'a.jpg') as LocalFileEntry, 'movie');
    await localFileRepo.putBatch([{ ...(rows.find((r) => r.name === 'a.jpg') as LocalFileEntry), availability: 'missing' }]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const poster = (await rowsOf(rootId))[0]?.poster;
    expect(poster?.source).toBe('dir-image');
    const picked = poster ? await localFileRepo.get(poster.fileId) : null;
    expect(picked?.name).toBe('b.jpg');
  });

  it('图搬进别的目录后指定跟着走：老目录退回推断，新目录用它，不留一条指不到东西的挂账', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['甲/a.mp4', 'video'],
      ['甲/pick.jpg', 'image'],
      ['乙/b.mp4', 'video'],
    ]);
    const picked = (await localFileRepo.listByRoot(rootId, 50)).find((r) => r.kind === 'image');
    expect(picked).toBeTruthy();
    await pickPoster(picked as LocalFileEntry, '甲');

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();
    const byDirA = byDir(await rowsOf(rootId));
    expect(byDirA.get('甲')?.poster?.source).toBe('user');
    expect(byDirA.get('乙')?.poster).toBeNull();

    // 搬家 = 同一条 `fileId` 换了相对路径（IM-03 的改名保留身份），指定行的 `dirPath` 已是旧值。
    // 老路径不必单独删：`putBatch` 写的是同一主键，条目从甲移到乙，索引里只剩一条
    await localFileRepo.putBatch([{ ...(picked as LocalFileEntry), relativePath: '乙/pick.jpg', name: 'pick.jpg' }]);
    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    const moved = byDir(await rowsOf(rootId));
    expect(moved.get('乙')?.poster?.source).toBe('user');
    // 老目录没有别的图了：它退回「没有封面」，而不是继续认那张已经不在这里的图
    expect(moved.get('甲')?.poster).toBeNull();
  });

  it('跨根不串：两个根里同名同路径的文件，各自只认自己的指定', async () => {
    const rootA = await seedRoot();
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [
      ['movie/a.mp4', 'video'],
      ['movie/a.jpg', 'image'],
      ['movie/b.jpg', 'image'],
    ]);
    await seedFiles(rootB, [
      ['movie/b.mp4', 'video'],
      ['movie/a.jpg', 'image'],
      ['movie/b.jpg', 'image'],
    ]);
    const rowsB = await localFileRepo.listByRoot(rootB, 50);
    await pickPoster(rowsB.find((r) => r.name === 'b.jpg') as LocalFileEntry, 'movie');

    await localWorkProjectionService.requestRebuild(rootA);
    await localWorkProjectionService.requestRebuild(rootB);
    await settleRounds();

    expect(byDir(await rowsOf(rootA)).get('movie')?.poster?.source).toBe('dir-image');
    const bPoster = byDir(await rowsOf(rootB)).get('movie')?.poster;
    expect(bPoster?.source).toBe('user');
    expect(bPoster?.fileId).toBe((rowsB.find((r) => r.name === 'b.jpg') as LocalFileEntry).id);
  });

  it('重建冲得掉投影行，冲不掉指定：第二轮仍是 `user`（用户的话不随整根替换蒸发）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video'],
      ['movie/a.jpg', 'image'],
      ['movie/b.jpg', 'image'],
    ]);
    const rows = await localFileRepo.listByRoot(rootId, 50);
    const wanted = rows.find((r) => r.name === 'b.jpg') as LocalFileEntry;
    await pickPoster(wanted, 'movie');

    for (let i = 0; i < 2; i += 1) {
      await localWorkProjectionService.requestRebuild(rootId);
      await settleRounds();
      expect((await rowsOf(rootId))[0]?.poster).toMatchObject({ fileId: wanted.id, source: 'user' });
    }
  });
});

describe('体积与入库时间落库（SE-02 批次 B / 决策 U7 U8）', () => {
  it('totalSize 只数视频，字幕与海报的字节不进「这部片多大」', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video', { size: 1_000 }],
      ['movie/b.mp4', 'video', { size: 2_500 }],
      ['movie/a.srt', 'subtitle', { size: 999_999 }],
      ['movie/a.jpg', 'image', { size: 888_888 }],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(byDir(await rowsOf(rootId)).get('movie')).toMatchObject({
      fileCount: 2,
      totalSize: 3_500,
    });
  });

  it('任一视频没有体积就整格未知：半截和会比空着更像结论', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video', { size: 1_000 }],
      ['movie/b.mp4', 'video', { size: null }],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(byDir(await rowsOf(rootId)).get('movie')?.totalSize).toBeNull();
  });

  it('视频全都有体积才给数；取不到体积的行不折成 0（0 字节是「知道它空」）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video', { size: 0 }],
      ['movie/b.mp4', 'video', { size: 0 }],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    // 0 是可信读数（空文件 / 服务端明确说没大小已知为 0），与「不知道」必须分得开
    expect(byDir(await rowsOf(rootId)).get('movie')?.totalSize).toBe(0);
  });

  it('addedAt 取目录内最早的 firstSeenAt，且只数视频', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['movie/a.mp4', 'video', { firstSeenAt: 500 }],
      ['movie/b.mp4', 'video', { firstSeenAt: 300 }],
      // 封面先扫到也不该把整部作品的入库时间提前到它身上
      ['movie/cover.jpg', 'image', { firstSeenAt: 1 }],
    ]);

    await localWorkProjectionService.requestRebuild(rootId);
    await settleRounds();

    expect(byDir(await rowsOf(rootId)).get('movie')?.addedAt).toBe(300);
  });
});
