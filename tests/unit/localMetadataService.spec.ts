import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { appEvents } from '@/services/events';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import {
  buildMetadataRow,
  collectOnce,
  localMetadataService,
  pickNfoRow,
  __resetLocalMetadataService,
} from '@/services/localMetadataService';
import { readLocalNfo } from '@/services/localNfoReader';
import { LOCAL_NFO_PARSE_VER } from '@/shared/constants';
import type { LocalShowMeta } from '@/sources/mapping/localMetadata';
import { newId } from '@/shared/id';
import type {
  LocalEntryKind,
  LocalFileEntry,
  LocalRootRecord,
  LocalScanRun,
  LocalScanStats,
  LocalWorkMetadata,
} from '@/types';

import { resetAll, tick } from './helpers';

/**
 * 目录级 NFO 采集（MD-02 批次 B，DB v12 / `workMetadata`）。
 *
 * 桥读取只替 `readLocalNfo`（编码与解析各有各的 spec），这里要证的是**服务层的五条纪律**：
 * ① 只有干净走完的整轮才有资格采，脏轮一律不动旧行；
 * ② 预算独立计数，触顶只影响「这一轮少采几个」，不许把没看的目录说成「没有 nfo」；
 * ③ 幂等靠 `nfoFileId + nfoRevision`，内容没变连桥都不碰；
 * ④ `unreadable` 保留旧行、`absent` 才删——删错的代价是抹掉用户已有的年代并且无从解释；
 * ⑤ 代次闸门与落库同事务，中途翻代就整批丢弃。
 */

// 真实预算 200 要造 201 个目录才触顶；测试里等价改写常量即可
const { NFO_BUDGET } = vi.hoisted(() => ({ NFO_BUDGET: 2 }));
vi.mock('@/shared/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/constants')>();
  return { ...actual, LOCAL_NFO_BUDGET_PER_RUN: NFO_BUDGET };
});
vi.mock('@/services/localNfoReader', () => ({ readLocalNfo: vi.fn() }));

const readNfo = readLocalNfo as Mock;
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

/** 台账主键按根派生（多根共用字面量会互相覆盖）；闸门比的是 scanGeneration 与台账代次 */
const runIds = new Map<string, string>();
const runIdOf = (rootId: string): string => runIds.get(rootId) ?? 'run-1';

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
    // 生产语义：终态时 activeScanId 已被 settleRun 清掉（MuMu 验收 D1 后闸门不再看它）
    activeScanId: null,
    scanGeneration: 1,
    ...over,
  });
  return id;
}

async function seedRun(rootId: string, over: Partial<LocalScanRun> = {}): Promise<string> {
  const id = over.id ?? runIdOf(rootId);
  await scanRunRepo.save({
    rootId,
    generation: 1,
    state: 'completed',
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: cleanStats({ seen: 4, written: 4, dirs: 2 }),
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

async function seedFiles(
  rootId: string,
  spec: Array<[path: string, kind?: LocalEntryKind, over?: Partial<LocalFileEntry>]>,
): Promise<void> {
  await localFileRepo.putBatch(
    spec.map(([path, kind = 'video', over = {}]) => ({
      id: newId(),
      rootId,
      relativePath: path,
      name: path.split('/').pop() ?? path,
      ext: (path.split('.').pop() ?? '').toLowerCase(),
      kind,
      documentId: `doc:${path}`,
      mimeType: kind === 'video' ? 'video/mp4' : null,
      size: 1_024,
      mtimeMs: 1_700_000_000_000,
      firstSeenAt: 100,
      lastSeenAt: 100,
      lastScanId: runIdOf(rootId),
      ...over,
    })),
  );
}

const meta = (over: Partial<LocalShowMeta> = {}): LocalShowMeta => ({
  title: null,
  plot: null,
  year: 1997,
  kind: 'movie',
  episodeCount: 0,
  episodeMeta: [],
  actors: [],
  directors: [],
  genres: [],
  countries: [],
  ...over,
});

/**
 * 采集结果的可控替身：按 nfo 路径给结论。
 * 没登记的路径一律回 `unreadable`——漏登记会表现为「保留旧行」而不是「默默当成 absent 删行」，
 * 后者会让断言看起来通过而实际什么都没测。
 */
function bridgeByPath(map: Record<string, 'absent' | Partial<LocalShowMeta>>): void {
  readNfo.mockImplementation((_provider: unknown, _target: unknown, file: { relativePath: string }) => {
    const hit = map[file.relativePath];
    if (!hit) return Promise.resolve({ status: 'unreadable', reason: 'bridge_failed' });
    if (hit === 'absent') return Promise.resolve({ status: 'absent', bytesRead: 10 });
    return Promise.resolve({ status: 'parsed', meta: meta(hit), bytesRead: 10 });
  });
}

/** 手写一行元数据：幂等/保留旧行那几条要精确控制 fileId、revision 与 builtAt */
function metaRow(
  rootId: string,
  dirPath: string,
  over: Partial<LocalWorkMetadata> = {},
): LocalWorkMetadata {
  const provenance: LocalWorkMetadata['provenance'] = {
    year: { source: 'nfo', confidence: 1, updatedAt: 1_100 },
  };
  return {
    workId: localWorkIdOf(rootId, dirPath),
    rootId,
    dirPath,
    nfoPath: `${dirPath}/tvshow.nfo`,
    nfoFileId: `lf-${dirPath}`,
    nfoRevision: 1,
    year: 1990,
    mediaKind: 'series',
    // 存量行的默认代次 = 当前解析口径：幂等那条用例要证的是「文件没变」，
    // 口径落后那种情形另有一条（旧行必须重采），两者不能混在同一句里
    parseVer: LOCAL_NFO_PARSE_VER,
    provenance,
    builtAt: 1_100,
    sourceRunId: runIdOf(rootId),
    scanGeneration: 1,
    ...over,
  };
}

const rowsOf = (rootId: string): Promise<LocalWorkMetadata[]> => workMetadataRepo.listByRoot(rootId);

/** `requestCollect` 不返回 Promise，只能靠让位收敛 */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await tick(1);
}

beforeEach(async () => {
  await resetAll();
  __resetLocalMetadataService();
  runIds.clear();
  readNfo.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  localMetadataService.stop();
  __resetLocalMetadataService();
});

describe('采集资格：只有干净走完的整轮（决策 V1 复用 judgeCleanRun）', () => {
  it('没有合格轮次：零桥调用、零写入', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    bridgeByPath({});

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('skipped_not_clean_terminal');
    expect(readNfo).not.toHaveBeenCalled();
    expect(await rowsOf(rootId)).toEqual([]);
  });

  it('最新一轮没走完（canceled）：同样不算合格', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId, { state: 'canceled' });
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    bridgeByPath({});

    expect((await collectOnce(rootId)).outcome).toBe('skipped_not_clean_terminal');
    expect(readNfo).not.toHaveBeenCalled();
  });

  it('脏轮（有失败目录）：旧行一字不动，宁可旧不可假', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId, { stats: cleanStats({ written: 4, failedDirs: 1 }) });
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { year: 1984 })]);
    bridgeByPath({ 'a/tvshow.nfo': meta({ year: 2020 }) });

    expect((await collectOnce(rootId)).outcome).toBe('skipped_dirty_run');
    expect(readNfo).not.toHaveBeenCalled();
    expect(await rowsOf(rootId)).toMatchObject([{ dirPath: 'a', year: 1984, builtAt: 1_100 }]);
  });
});

describe('正常采集：结论落库与字段出处', () => {
  it('读到 tvshow.nfo：年份/类型/集数连同逐格出处写进 workMetadata', async () => {
    const rootId = await seedRoot();
    const runId = await seedRun(rootId);
    const nfoId = 'lf-a';
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo', { id: nfoId }]]);
    bridgeByPath({ 'a/tvshow.nfo': meta({ year: 1997, kind: 'series', episodeCount: 12 }) });

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('collected');
    expect(report.rows).toBe(1);
    expect(report.unreadable).toBe(0);
    expect(report.skippedBudget).toBe(0);
    expect(report.cleared).toBe(0);

    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workId: localWorkIdOf(rootId, 'a'),
      dirPath: 'a',
      year: 1997,
      mediaKind: 'series',
      episodeCount: 12,
      nfoPath: 'a/tvshow.nfo',
      nfoFileId: nfoId,
      sourceRunId: runId,
      scanGeneration: 1,
    });
    // 出处逐格标，且时刻与行的 builtAt 同源（不是 nfo 的 mtime）
    expect(rows[0]?.provenance.year).toEqual({
      source: 'nfo',
      confidence: 1,
      updatedAt: rows[0]?.builtAt,
    });
    expect(Object.keys(rows[0]?.provenance ?? {}).sort()).toEqual(['episodeCount', 'mediaKind', 'year']);
  });

  it('目录里没有视频就不建行：纯 nfo / 纯海报目录是 join 不上的死行', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/tvshow.nfo', 'nfo'], ['b/fanart.jpg', 'image']]);
    bridgeByPath({});

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('collected');
    expect(report.rows).toBe(0);
    expect(readNfo).not.toHaveBeenCalled();
    expect(await rowsOf(rootId)).toEqual([]);
  });

  it('每个候选恰好一个桥请求，参数就是那一份 nfo（不批量、不二次取）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['a/x.mp4'],
      ['a/tvshow.nfo', 'nfo'],
      ['b/y.mp4'],
      ['b/movie.nfo', 'nfo'],
    ]);
    bridgeByPath({ 'a/tvshow.nfo': meta(), 'b/movie.nfo': meta() });

    await collectOnce(rootId);
    expect(readNfo).toHaveBeenCalledTimes(2);
    expect(readNfo.mock.calls.every((call) => call.length === 3)).toBe(true);
    expect(readNfo.mock.calls.map((call) => (call[2] as LocalFileEntry).relativePath).sort()).toEqual([
      'a/tvshow.nfo',
      'b/movie.nfo',
    ]);
  });

  it('按根隔离：A 根的采集不动 B 根的行', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedFiles(rootA, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await workMetadataRepo.replaceRoot(rootB, [metaRow(rootB, 'q', { year: 1970 })]);
    bridgeByPath({ 'a/tvshow.nfo': meta() });

    await collectOnce(rootA);
    expect(await workMetadataRepo.countByRoot(rootA)).toBe(1);
    expect(await rowsOf(rootB)).toMatchObject([{ dirPath: 'q', year: 1970 }]);
  });
});

describe('预算独立计数（决策 V2）', () => {
  it('触顶只影响少采几个：没轮到的目录保留旧行，不当成「没有 nfo」', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [
      ['a/x.mp4'],
      ['a/tvshow.nfo', 'nfo'],
      ['b/y.mp4'],
      ['b/tvshow.nfo', 'nfo'],
      ['c/z.mp4'],
      ['c/tvshow.nfo', 'nfo'],
    ]);
    await workMetadataRepo.replaceRoot(rootId, [
      metaRow(rootId, 'a', { year: 1981 }),
      metaRow(rootId, 'b', { year: 1982 }),
      metaRow(rootId, 'c', { year: 1983 }),
    ]);
    bridgeByPath({
      'a/tvshow.nfo': meta({ year: 2026 }),
      'b/tvshow.nfo': meta({ year: 2026 }),
      'c/tvshow.nfo': meta({ year: 2026 }),
    });

    const report = await collectOnce(rootId);
    expect(readNfo).toHaveBeenCalledTimes(NFO_BUDGET);
    expect(report.outcome).toBe('collected');
    expect(report.skippedBudget).toBe(1);

    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(3);
    // 谁被跳过取决于游标序，测试不锁具体目录，只锁「读满预算 + 剩一格保留旧值」
    expect(rows.filter((r) => r.year === 2026)).toHaveLength(NFO_BUDGET);
    const stale = rows.filter((r) => r.builtAt === 1_100);
    expect(stale).toHaveLength(1);
    expect([1981, 1982, 1983]).toContain(stale[0]?.year);
    expect(stale[0]?.provenance.year?.updatedAt).toBe(1_100);
  });

  it('触顶的根不改变台账统计：nfo 预算与指纹预算各数各的', async () => {
    const rootId = await seedRoot();
    const runId = await seedRun(rootId);
    await seedFiles(rootId, [
      ['a/x.mp4'],
      ['a/tvshow.nfo', 'nfo'],
      ['b/y.mp4'],
      ['b/tvshow.nfo', 'nfo'],
      ['c/z.mp4'],
      ['c/tvshow.nfo', 'nfo'],
    ]);
    bridgeByPath({});

    await collectOnce(rootId);
    const run = await scanRunRepo.get(runId);
    expect(run?.stats).toMatchObject({ failedDirs: 0, skippedByDepth: 0, written: 4 });
  });
});

describe('幂等：内容没变连桥都不碰', () => {
  it('同 fileId + 同 revision → 零桥调用，旧行原样沿用（出处不每轮抖动）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    const nfoId = 'lf-a';
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo', { id: nfoId, revision: 3 }]]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { nfoFileId: nfoId, nfoRevision: 3 })]);
    bridgeByPath({});

    const report = await collectOnce(rootId);
    expect(readNfo).not.toHaveBeenCalled();
    expect(report.rows).toBe(1);
    expect(await rowsOf(rootId)).toMatchObject([
      { nfoFileId: nfoId, nfoRevision: 3, year: 1990, builtAt: 1_100 },
    ]);
  });

  it('旧口径采的行即使文件没变也重采：解析层新学的维度不该被幂等快路永远挡在外面', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    const nfoId = 'lf-a';
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo', { id: nfoId, revision: 3 }]]);
    // 批次 G 之前采的行：文件指针完全一致，只是没有 parseVer（读作 0）
    await workMetadataRepo.replaceRoot(
      rootId,
      [metaRow(rootId, 'a', { nfoFileId: nfoId, nfoRevision: 3, parseVer: undefined })],
    );
    bridgeByPath({
      'a/tvshow.nfo': meta({ year: 1990, genres: ['剧情'], countries: ['中国'], actors: ['陈道明'] }),
    });

    const report = await collectOnce(rootId);
    // 少了这一判据，「文件没变」就等于「不用重采」，四维对存量库一次也补不上
    expect(readNfo).toHaveBeenCalledTimes(1);
    expect(report.rows).toBe(1);
    const rows = await rowsOf(rootId);
    expect(rows[0]).toMatchObject({
      parseVer: LOCAL_NFO_PARSE_VER,
      genres: ['剧情'],
      countries: ['中国'],
      actors: ['陈道明'],
    });
  });

  it('nfo 内容代次变了 → 重读，并把指针与出处一起换到本轮', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    const nfoId = 'lf-a';
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo', { id: nfoId, revision: 4 }]]);
    await workMetadataRepo.replaceRoot(
      rootId,
      [metaRow(rootId, 'a', { nfoFileId: nfoId, nfoRevision: 3, year: 1990 })],
    );
    bridgeByPath({ 'a/tvshow.nfo': meta({ year: 1990 }) });

    await collectOnce(rootId);
    expect(readNfo).toHaveBeenCalledTimes(1);
    const rows = await rowsOf(rootId);
    // 值一样但文件确实变过：留新行（旧行的指针停在已换掉的文件上，下一轮就走不进幂等快路）
    expect(rows[0]).toMatchObject({ nfoRevision: 4, year: 1990 });
    expect(rows[0]?.builtAt).toBeGreaterThan(1_100);
  });
});

describe('有结论才删行：unreadable 保留、absent 才清', () => {
  it('读了但拿不准（解码失败）→ 旧行保留，cleared 为 0', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { year: 1984 })]);
    readNfo.mockImplementation(() => Promise.resolve({ status: 'unreadable', reason: 'undecodable' }));

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('collected');
    expect(report.unreadable).toBe(1);
    expect(report.cleared).toBe(0);
    expect(await rowsOf(rootId)).toMatchObject([{ dirPath: 'a', year: 1984 }]);
  });

  it('读全了且确实没有目录级元数据 → 删旧行（这就是「nfo 被改成空壳」的证据）', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { year: 1984 })]);
    bridgeByPath({ 'a/tvshow.nfo': 'absent' });

    const report = await collectOnce(rootId);
    expect(report.cleared).toBe(1);
    expect(report.rows).toBe(0);
    expect(await rowsOf(rootId)).toEqual([]);
  });

  it('整轮一个结论都没拿到、且无旧行可留 → 判 failed 不写库', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    readNfo.mockImplementation(() =>
      Promise.resolve({ status: 'unreadable', reason: 'permission_required' }),
    );

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('failed');
    expect(report.reason).toBe('nothing_read');
    expect(report.rows).toBe(0);
    expect(await rowsOf(rootId)).toEqual([]);
  });

  it('干净轮里 nfo 已消失（availability=missing）→ 不读它，旧行随整根替换一起清', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo', { availability: 'missing' }]]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { year: 1984 })]);
    bridgeByPath({});

    const report = await collectOnce(rootId);
    expect(readNfo).not.toHaveBeenCalled();
    expect(report.cleared).toBe(1);
    expect(await rowsOf(rootId)).toEqual([]);
  });
});

describe('代次闸门与中止', () => {
  it('采集中途扫描换代 → 整批丢弃（fenced），库里还是上一代的样子', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await workMetadataRepo.replaceRoot(rootId, [metaRow(rootId, 'a', { year: 1984 })]);
    readNfo.mockImplementation(async () => {
      // 模拟新扫描在桥读取期间起来并把根翻到下一代
      const fresh = await localRootRepo.get(rootId);
      await localRootRepo.save({
        ...(fresh as LocalRootRecord),
        activeScanId: 'run-new',
        scanGeneration: 2,
      });
      return { status: 'parsed', meta: meta({ year: 2026 }), bytesRead: 10 };
    });

    const report = await collectOnce(rootId);
    expect(report.outcome).toBe('fenced');
    expect(await rowsOf(rootId)).toMatchObject([{ dirPath: 'a', year: 1984 }]);
  });

  it('信号已中止：一个桥请求都不发，也不写库', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    bridgeByPath({ 'a/tvshow.nfo': meta() });
    const controller = new AbortController();
    controller.abort();

    const report = await collectOnce(rootId, controller.signal);
    expect(report.outcome).toBe('skipped_not_clean_terminal');
    expect(readNfo).not.toHaveBeenCalled();
    expect(await rowsOf(rootId)).toEqual([]);
  });

  it('cancel 之后队列清空：在跑的那根中止，排队的第二根不再采', async () => {
    const rootA = await seedRoot(URI_A);
    const rootB = await seedRoot(URI_B);
    await seedRun(rootA);
    await seedRun(rootB);
    await seedFiles(rootA, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    await seedFiles(rootB, [['b/y.mp4'], ['b/tvshow.nfo', 'nfo']]);
    bridgeByPath({ 'a/tvshow.nfo': meta(), 'b/tvshow.nfo': meta() });

    // 拦住第一次整根游标读，造出「rootA 在跑、rootB 在排队」的现场
    const original = localFileRepo.scanPathsInOrder.bind(localFileRepo);
    let armed = true;
    const gate: { release: (() => void) | null } = { release: null };
    vi.spyOn(localFileRepo, 'scanPathsInOrder').mockImplementation(((
      rootId: string,
      onBatch: Parameters<typeof original>[1],
      batchSize?: number,
    ) => {
      if (!armed) return original(rootId, onBatch, batchSize);
      armed = false;
      return new Promise((resolve) => {
        gate.release = () => void original(rootId, onBatch, batchSize).then(resolve);
      });
    }) as typeof localFileRepo.scanPathsInOrder);

    localMetadataService.requestCollect(rootA);
    localMetadataService.requestCollect(rootB);
    // 闸门是否被撞上取决于调度链拍了几个 await，不赌固定拍数：轮询到出现为止
    for (let i = 0; i < 30 && gate.release === null; i += 1) await tick(1);
    expect(gate.release, 'rootA 没走到整根游标读，现场没造出来').not.toBeNull();

    localMetadataService.cancel();
    gate.release?.();
    await settle();

    expect(await rowsOf(rootA)).toEqual([]);
    expect(await rowsOf(rootB)).toEqual([]);
  });
});

describe('候选择一与缺格口径（纯函数）', () => {
  it('同目录多份 nfo 按 tvshow > movie > series 择一', () => {
    const row = (name: string): LocalFileEntry =>
      ({ id: name, name, relativePath: `d/${name}` }) as LocalFileEntry;
    expect(pickNfoRow([row('movie.nfo'), row('tvshow.nfo'), row('series.nfo')])?.name).toBe('tvshow.nfo');
    expect(pickNfoRow([row('movie.nfo'), row('series.nfo')])?.name).toBe('movie.nfo');
    expect(pickNfoRow([row('season01.nfo')])).toBeNull();
    expect(pickNfoRow([])).toBeNull();
  });

  it('NFO 没写的字段连格子一起缺：不写 0、不写 other（决策 U2/U3）', () => {
    const rootId = 'root-x';
    const row = buildMetadataRow({
      rootId,
      candidate: {
        dirPath: 'a',
        file: { documentId: null, relativePath: 'a/tvshow.nfo', size: 100 },
        fileId: 'lf-a',
        revision: 1,
      },
      year: null,
      mediaKind: 'anime',
      episodeCount: 0,
      actors: [],
      directors: [],
      genres: [],
      countries: [],
      runId: 'run-1',
      generation: 1,
      builtAt: 1_100,
    });
    expect(Object.keys(row)).not.toContain('year');
    expect(Object.keys(row)).not.toContain('mediaKind');
    expect(Object.keys(row)).not.toContain('episodeCount');
    // 四维同样是「一个都没读到就连格子一起缺」：空数组会伪装成「这部片没有类型」
    for (const field of ['actors', 'directors', 'genres', 'countries'] as const) {
      expect(Object.keys(row)).not.toContain(field);
    }
    expect(row.provenance).toEqual({});
    // 行出自当前解析口径：幂等快路据此判断这行还能不能照抄
    expect(row.parseVer).toBe(LOCAL_NFO_PARSE_VER);
    expect(row.workId).toBe(localWorkIdOf(rootId, 'a'));
  });

  it('集数与类型有值才落格：episodeCount 0 → 缺格，movie/series → 落格', () => {
    const input = (episodeCount: number, mediaKind: string | null) =>
      buildMetadataRow({
        rootId: 'root-x',
        candidate: {
          dirPath: 'a',
          file: { documentId: null, relativePath: 'a/movie.nfo', size: 100 },
          fileId: 'lf-a',
          revision: 1,
        },
        year: 2001,
        mediaKind,
        episodeCount,
        actors: [],
        directors: [],
        genres: [],
        countries: [],
        runId: 'run-1',
        generation: 1,
        builtAt: 1_100,
      });
    expect(input(0, 'movie')).toMatchObject({ year: 2001, mediaKind: 'movie' });
    expect(Object.keys(input(0, 'movie'))).not.toContain('episodeCount');
    expect(input(7, 'series')).toMatchObject({ episodeCount: 7, mediaKind: 'series' });
    expect(Object.keys(input(7, null))).not.toContain('mediaKind');
  });

  it('四维有值才落格，并且逐格带出处（SE-02 批次 G）', () => {
    type FourDims = Partial<
      Pick<Parameters<typeof buildMetadataRow>[0], 'actors' | 'directors' | 'genres' | 'countries'>
    >;
    const build = (over: FourDims = {}) =>
      buildMetadataRow({
        rootId: 'root-x',
        candidate: {
          dirPath: 'a',
          file: { documentId: null, relativePath: 'a/tvshow.nfo', size: 100 },
          fileId: 'lf-a',
          revision: 1,
        },
        year: null,
        mediaKind: null,
        episodeCount: 0,
        actors: over.actors ?? [],
        directors: over.directors ?? [],
        genres: over.genres ?? [],
        countries: over.countries ?? [],
        runId: 'run-1',
        generation: 1,
        builtAt: 1_100,
      });

    const full = build({
      actors: ['陈道明', '方鸿渐'],
      directors: ['黄蜀芹'],
      genres: ['剧情'],
      countries: ['中国'],
    });
    expect(full.actors).toEqual(['陈道明', '方鸿渐']);
    expect(full.directors).toEqual(['黄蜀芹']);
    expect(full.genres).toEqual(['剧情']);
    expect(full.countries).toEqual(['中国']);
    // 每格各自有出处：某格说不出谁写的，界面就只能整行不说
    for (const field of ['actors', 'directors', 'genres', 'countries'] as const) {
      expect(full.provenance[field]).toEqual({ source: 'nfo', confidence: 1, updatedAt: 1_100 });
    }

    // 只采到一维时，另三维连格子都不留——「nfo 没写」与「写成了空列表」不能混成一个值
    const partial = build({ genres: ['喜剧'] });
    expect(partial.genres).toEqual(['喜剧']);
    expect(Object.keys(partial)).not.toContain('actors');
    expect(Object.keys(partial)).not.toContain('directors');
    expect(Object.keys(partial)).not.toContain('countries');
    expect(Object.keys(partial.provenance)).toEqual(['genres']);
  });
});

describe('调度与事件接线（决策 V1：事件驱动、一次一根、串行）', () => {
  it('扫描 completed 才排队采集；非终态事件不动', async () => {
    const collect = vi.spyOn(localMetadataService, 'requestCollect').mockImplementation(() => {});
    localMetadataService.start();

    appEvents.emit('localScan:changed', { rootId: 'r1', runId: 'run-1', state: 'running' });
    expect(collect).not.toHaveBeenCalled();
    appEvents.emit('localScan:changed', { rootId: 'r1', runId: 'run-1', state: 'failed' });
    expect(collect).not.toHaveBeenCalled();
    appEvents.emit('localScan:changed', { rootId: 'r1', runId: 'run-1', state: 'completed' });
    expect(collect).toHaveBeenCalledWith('r1');
  });

  it('整库广播（rootId=null）走全量核对，而不是猜哪些根要重采', async () => {
    const ensure = vi.spyOn(localMetadataService, 'ensureForKnownRoots').mockResolvedValue(undefined);
    localMetadataService.start();
    // start() 自带一次冷启动核对，这里只关心广播是否又触发一次
    const coldStartCalls = ensure.mock.calls.length;
    appEvents.emit('localScan:changed', { rootId: null, runId: null, state: null });
    await tick(1);
    expect(ensure).toHaveBeenCalledTimes(coldStartCalls + 1);
  });

  it('冷启动补采：已扫过但没元数据的根会被补上', async () => {
    const rootId = await seedRoot();
    await seedRun(rootId);
    await seedFiles(rootId, [['a/x.mp4'], ['a/tvshow.nfo', 'nfo']]);
    bridgeByPath({ 'a/tvshow.nfo': meta({ year: 1997 }) });

    expect(await rowsOf(rootId)).toEqual([]);
    await localMetadataService.ensureForKnownRoots();
    expect(await rowsOf(rootId)).toMatchObject([{ dirPath: 'a', year: 1997 }]);
  });

  it('没有合格轮的根不进队：冷启动不会为空片库白跑一趟', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [['a/x.mp4']]);
    const spy = vi.spyOn(localMetadataService, 'requestCollect');
    await localMetadataService.ensureForKnownRoots();
    expect(spy).not.toHaveBeenCalled();
    expect(await rowsOf(rootId)).toEqual([]);
  });
});
