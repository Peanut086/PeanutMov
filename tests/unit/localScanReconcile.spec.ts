import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { localScanService, reconcileLocalFiles, __resetLocalScanService } from '@/services/localScanService';
import { localRootIdOf } from '@/services/localRootService';
import { sha256HexOfBytes } from '@/shared/digest';
import { LOCAL_SCAN_HASH_BUDGET_PER_RUN, LOCAL_SCAN_REMATCH_LIMIT } from '@/shared/constants';
import type { LocalFileEntry, LocalFsCapability, LocalRootRecord, LocalScanRun } from '@/types';

import { resetAll } from './helpers';

/**
 * IM-03 批次 C：扫描收尾对账（决策 W2/W3/W4/W5/W6）。
 *
 * 与 `localScanService.spec.ts` 同一套替身思路——桥换假的、IndexedDB 用真的：
 * 「谁被标成缺失」「配对改了哪一格」「代次闸门有没有拦住」都只有落库才算数。
 * 钉住的回归面：
 * - 只有干净走完的整轮才有权标 missing，脏轮四类账留缺省（不是 0）；
 * - 目录级授权失效标 `permission_required`，脏轮也标（那是正面证据，不是推论）；
 * - 改名/移动按 size 配，同尺寸多候选必须有可信哈希；配错比不配错更难发现；
 * - 只是被 touch 过（内容没变）不能涨代次，指纹在**批写前**的事务外采样里就能判出来；
 * - 哈希有单轮预算，超了退化成只按 stat 判定并记 `hashSkipped`；首轮入库不采样；
 * - 根被接管后对账整批丢弃。
 */

interface FakeEntry {
  name: string;
  isDirectory: boolean;
  size?: number | null;
  mtime?: number | null;
}

interface FakeState {
  /** 目录相对路径 → 该目录的直接子项（'' 表示根） */
  dirs: Record<string, FakeEntry[]>;
  failPaths: Set<string>;
  failMessage: string;
  /** 相对路径 → 内容标记串。同一标记 = 同一份内容（决定采样摘要） */
  markers: Record<string, string>;
  /** 读不到的文件（枚举给过它，取样时炸掉） */
  unreadable: Set<string>;
  sampleCalls: string[];
}

const h = vi.hoisted(() => ({
  state: {
    dirs: {},
    failPaths: new Set<string>(),
    failMessage: 'E_ROOT_UNAVAILABLE',
    markers: {},
    unreadable: new Set<string>(),
    sampleCalls: [],
  } as unknown as FakeState,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  LOCAL_SCAN_CHILD_LIMIT: 2000,
  normalizeList: (entries: unknown[], nextOffset: number | null) => ({ entries, nextOffset }),
  getLocalFsProvider: () =>
    Promise.resolve({
      capability: async (): Promise<LocalFsCapability> => ({
        supported: true,
        mode: 'fs-access',
        reason: null,
      }),
      listChildren: async (
        _target: unknown,
        dir: { documentId: string | null; path: string },
        opts?: { offset?: number | null; limit?: number },
      ) => {
        if (h.state.failPaths.has(dir.path)) {
          throw new Error(`${h.state.failMessage}：cannot read ${dir.path}`);
        }
        const all = (h.state.dirs[dir.path] ?? []) as never[];
        const offset = opts?.offset ?? 0;
        const take = opts?.limit == null ? all.length - offset : opts.limit;
        const slice = all.slice(offset, offset + take);
        const nextOffset = offset + take < all.length ? offset + take : null;
        const entries = slice.map((e) => ({
          documentId: `doc:${dir.path}/${(e as FakeEntry).name}`,
          name: (e as FakeEntry).name,
          isDirectory: (e as FakeEntry).isDirectory,
          mimeType: null,
          size: (e as FakeEntry).size ?? null,
          mtimeMs: (e as FakeEntry).mtime ?? null,
        }));
        return { entries, nextOffset };
      },
      readSample: async (_target: unknown, file: { relativePath: string }) => {
        h.state.sampleCalls.push(file.relativePath);
        if (h.state.unreadable.has(file.relativePath)) throw new Error('E_ROOT_UNAVAILABLE:gone');
        const marker = h.state.markers[file.relativePath];
        if (marker === undefined) throw new Error('E_ROOT_UNAVAILABLE:no_marker');
        // 只给 head、size 留 null：摘要就退化成 marker 的哈希，断言可以用 hashOf() 直接算
        return { head: new TextEncoder().encode(marker), tail: null, size: null };
      },
    }),
}));

/** marker → 采样摘要，口径与 `hashLocalSample` 一致（head 有值、tail/size 皆空） */
async function hashOf(marker: string): Promise<string> {
  return sha256HexOfBytes([new TextEncoder().encode(marker)]);
}

const file = (name: string, size: number | null = 1024, mtime: number | null = 1): FakeEntry => ({
  name,
  isDirectory: false,
  size,
  mtime,
});
const dir = (name: string): FakeEntry => ({ name, isDirectory: true });

async function seedRoot(uri = 'local-fs:primary:Movies', over: Partial<LocalRootRecord> = {}): Promise<string> {
  const id = localRootIdOf(uri);
  await localRootRepo.save({
    id,
    platform: 'web',
    uri,
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...over,
  });
  return id;
}

async function runOnce(rootId: string): Promise<LocalScanRun | null> {
  await localScanService.scan(rootId);
  await localScanService.waitIdle(rootId);
  return localScanService.get(rootId);
}

async function rowsOf(rootId: string): Promise<LocalFileEntry[]> {
  const out: LocalFileEntry[] = [];
  await localFileRepo.scanEntries(rootId, (batch) => {
    out.push(...batch);
  });
  return out;
}

const byPath = (rows: LocalFileEntry[], path: string): LocalFileEntry | undefined =>
  rows.find((r) => r.relativePath === path);

/** 给已入库的行打上手调指纹，模拟「上一轮算过」（本批没有全库预哈希，只能这样造证据） */
async function stampHashes(rootId: string, map: Record<string, string>): Promise<void> {
  const rows = await rowsOf(rootId);
  const patch: LocalFileEntry[] = [];
  for (const [path, marker] of Object.entries(map)) {
    const row = byPath(rows, path);
    if (!row) continue;
    patch.push({ ...row, contentHash: await hashOf(marker), hashTier: 'sample' });
  }
  await localFileRepo.putBatch(patch);
}

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  h.state.dirs = {};
  h.state.failPaths = new Set();
  h.state.failMessage = 'E_ROOT_UNAVAILABLE';
  h.state.markers = {};
  h.state.unreadable = new Set();
  h.state.sampleCalls = [];
});

describe('缺失标记（决策 W3）', () => {
  it('干净轮次里没扫到的条目标 missing，且只改可用性不删行', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4'), file('b.mp4')] };
    expect((await runOnce(rootId))?.state).toBe('completed');

    h.state.dirs = { '': [file('b.mp4')] };
    const run = await runOnce(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats.missing).toBe(1);
    // b.mp4 上一轮就入库了，本轮只少了一个 a.mp4：新增记 0，"不删行"只能靠下面的行数与可用性证
    expect(run?.stats.added).toBe(0);

    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(2);
    expect(byPath(rows, 'a.mp4')?.availability).toBe('missing');
    expect(byPath(rows, 'b.mp4')?.availability).toBe('available');
  });

  it('目录读失败的脏轮不标缺失，四类账留缺省（不是 0）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('MovieA'), file('a.mp4')], MovieA: [file('MovieA.mkv')] };
    await runOnce(rootId);

    // 子目录整个读不动 → 里面的文件"没扫到"，但这是没看到，不是没了
    h.state.dirs = { '': [dir('MovieA'), file('a.mp4')] };
    h.state.failPaths = new Set(['MovieA']);
    const run = await runOnce(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats.missing).toBeUndefined();
    expect(run?.stats.rematched).toBeUndefined();
    expect(run?.stats.unmatched).toBeUndefined();

    const rows = await rowsOf(rootId);
    expect(byPath(rows, 'MovieA/MovieA.mkv')?.availability ?? 'available').toBe('available');
  });

  it('被标缺失的文件重新出现，可用性翻回 available', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4')] };
    await runOnce(rootId);
    h.state.dirs = {};
    const gone = await runOnce(rootId);
    expect(gone?.stats.missing).toBe(1);

    h.state.dirs = { '': [file('a.mp4')] };
    const back = await runOnce(rootId);
    expect(back?.stats.missing).toBe(0);
    expect(back?.state).toBe('completed');
    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(1);
    expect(rows[0].availability).toBe('available');
  });

  it('失败轮根本不进对账：一条都不会被说成没了', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4'), file('b.mp4')] };
    await runOnce(rootId);
    // 让整轮以失败收场：失败轮没有"走完"，无权判缺失
    h.state.failPaths = new Set(['']);
    const run = await runOnce(rootId);
    expect(run?.state).toBe('failed');
    expect(run?.stats.missing).toBeUndefined();
    const rows = await rowsOf(rootId);
    expect(rows.every((r) => (r.availability ?? 'available') === 'available')).toBe(true);
  });
});

describe('授权失效标记（决策 W4）', () => {
  it('目录级 E_PERMISSION_REQUIRED 把该目录已知条目标成 permission_required，别的目录不动', async () => {
    const rootId = await seedRoot();
    h.state.dirs = {
      '': [dir('MovieA'), dir('MovieB'), file('a.mp4')],
      MovieA: [file('a1.mkv'), file('a2.mkv')],
      MovieB: [file('b1.mkv')],
    };
    await runOnce(rootId);

    h.state.failPaths = new Set(['MovieA']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    const run = await runOnce(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats.permissionMarked).toBe(2);
    // 脏轮（有目录失败）仍然不标缺失
    expect(run?.stats.missing).toBeUndefined();

    const rows = await rowsOf(rootId);
    expect(byPath(rows, 'MovieA/a1.mkv')?.availability).toBe('permission_required');
    expect(byPath(rows, 'MovieA/a2.mkv')?.availability).toBe('permission_required');
    expect(byPath(rows, 'MovieB/b1.mkv')?.availability).toBe('available');
    expect(byPath(rows, 'a.mp4')?.availability).toBe('available');
    // 证据落在台账上，供界面与 IM-04 报告页念
    const ledger = await scanRunRepo.get(run!.id);
    expect(ledger?.permissionDirs).toEqual(['MovieA']);
  });

  it('E_ROOT_UNAVAILABLE 的目录失败不写 permission_required', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('MovieA')], MovieA: [file('a1.mkv')] };
    await runOnce(rootId);

    h.state.failPaths = new Set(['MovieA']);
    h.state.failMessage = 'E_ROOT_UNAVAILABLE';
    const run = await runOnce(rootId);
    expect(run?.stats.permissionMarked).toBe(0);
    const rows = await rowsOf(rootId);
    expect(byPath(rows, 'MovieA/a1.mkv')?.availability).toBe('available');
  });
});

describe('改名 / 移动配对（决策 W6）', () => {
  it('同尺寸唯一候选直接配对：保留 fileId、代次不动、新增行被吃掉', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4', 4096)] };
    await runOnce(rootId);
    const before = byPath(await rowsOf(rootId), 'a.mp4');
    expect(before?.id).toBeTruthy();

    h.state.dirs = { '': [file('Mov[1080p].mp4', 4096)] };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(1);
    expect(run?.stats.missing).toBe(0);
    // 唯一同尺寸候选这一档不需要读字节
    expect(h.state.sampleCalls).toEqual([]);

    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(1);
    expect(rows[0].relativePath).toBe('Mov[1080p].mp4');
    expect(rows[0].id).toBe(before?.id);
    expect(rows[0].firstSeenAt).toBe(before?.firstSeenAt);
    expect(rows[0].revision).toBe(1);
    expect(rows[0].availability).toBe('available');
  });

  it('同尺寸多候选：哈希对得上才配，配不成就留 missing + added 两条现状', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'x1.mp4': 'CONTENT-X1', 'x2.mp4': 'CONTENT-X2' });
    const x1 = byPath(await rowsOf(rootId), 'x1.mp4');

    // 两个都"消失"，新增一个同尺寸文件——没有哈希就分不清是哪个改的名
    h.state.dirs = { '': [file('y.mp4', 4096)] };
    h.state.markers = { 'y.mp4': 'CONTENT-X2' };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(1);
    expect(run?.stats.missing).toBe(1);
    expect(run?.stats.unmatched).toBe(0);

    const rows = await rowsOf(rootId);
    const paired = byPath(rows, 'y.mp4');
    expect(paired?.id).not.toBe(x1?.id);
    expect(paired?.availability).toBe('available');
    expect(byPath(rows, 'x1.mp4')?.availability).toBe('missing');
  });

  it('多候选且没有可信指纹时宁可不配（误配比漏配更难发现）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);

    h.state.dirs = { '': [file('y.mp4', 4096)] };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(0);
    expect(run?.stats.unmatched).toBe(1);
    expect(run?.stats.missing).toBe(2);
    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(3);
    expect(byPath(rows, 'y.mp4')?.availability).toBe('available');
  });

  it('指纹证据能只靠扫描自己攒出来：上一轮 stat 变过，这一轮就走到哈希档', async () => {
    const rootId = await seedRoot();
    // 首轮：首次入库不采样（决策 W2 不做全库预哈希），一条指纹都不该有
    h.state.dirs = { '': [file('x1.mp4', 4096, 1), file('x2.mp4', 4096, 1)] };
    await runOnce(rootId);
    expect(h.state.sampleCalls).toEqual([]);
    expect((await rowsOf(rootId)).every((r) => !r.contentHash)).toBe(true);

    // 次轮：两条都被动过 stat → 批写前各采一次样，指纹从这一刻起是真的
    h.state.dirs = { '': [file('x1.mp4', 4096, 5), file('x2.mp4', 4096, 5)] };
    h.state.markers = { 'x1.mp4': 'CONTENT-X1', 'x2.mp4': 'CONTENT-X2' };
    await runOnce(rootId);
    expect(h.state.sampleCalls).toEqual(['x1.mp4', 'x2.mp4']);

    // 三轮：两条一起"消失"、新增一个同尺寸文件——只有哈希能认出它是 x2 改的名
    const x2 = byPath(await rowsOf(rootId), 'x2.mp4');
    h.state.dirs = { '': [file('y.mp4', 4096, 1)] };
    h.state.markers = { ...h.state.markers, 'y.mp4': 'CONTENT-X2' };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(1);
    expect(run?.stats.missing).toBe(1);
    expect(run?.stats.unmatched).toBe(0);

    const rows = await rowsOf(rootId);
    const paired = byPath(rows, 'y.mp4');
    expect(paired?.id).toBe(x2?.id);
    expect(paired?.revision).toBe(x2?.revision);
    expect(paired?.contentHash).toBe(await hashOf('CONTENT-X2'));
    expect(byPath(rows, 'x1.mp4')?.availability).toBe('missing');
  });

  it('不同 kind 的同尺寸不配对（视频不会配到字幕上）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mkv', 2048), file('keep.srt', 7)] };
    await runOnce(rootId);

    h.state.dirs = { '': [file('b.srt', 2048), file('keep.srt', 7)] };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(0);
    const rows = await rowsOf(rootId);
    expect(byPath(rows, 'a.mkv')?.availability).toBe('missing');
    expect(byPath(rows, 'b.srt')?.kind).toBe('subtitle');
  });

  it('脏轮不配对：目录读不到时的"消失"不是改名', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('MovieA'), file('new.mp4', 4096)], MovieA: [file('old.mp4', 4096)] };
    await runOnce(rootId);

    // MovieA 整个读不到（授权掉了），同时根目录新增一个同尺寸文件
    h.state.failPaths = new Set(['MovieA']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    h.state.dirs = { '': [dir('MovieA'), file('new.mp4', 4096)] };
    const run = await runOnce(rootId);
    // 脏轮连配对的账都不写（缺省 ≠ 0）：这一轮的"消失集合"本身不成立
    expect(run?.stats.rematched).toBeUndefined();
    expect(run?.stats.missing).toBeUndefined();
    const rows = await rowsOf(rootId);
    expect(byPath(rows, 'MovieA/old.mp4')?.availability).toBe('permission_required');
    expect(byPath(rows, 'new.mp4')?.availability).toBe('available');
    expect(rows).toHaveLength(2);
  });
});

describe('内容变化与 touch（决策 W5）', () => {
  it('只是被 touch 过（mtime 变、内容没变）：预支的 +1 撤销，档位回到 sample', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4', 4096, 1)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'a.mp4': 'CONTENT-A' });
    const before = byPath(await rowsOf(rootId), 'a.mp4');
    const baseline = before?.contentHash;

    h.state.dirs = { '': [file('a.mp4', 4096, 999)] };
    h.state.markers = { 'a.mp4': 'CONTENT-A' };
    const run = await runOnce(rootId);
    expect(run?.stats.changed).toBe(1);

    const after = byPath(await rowsOf(rootId), 'a.mp4');
    expect(after?.id).toBe(before?.id);
    expect(after?.revision).toBe(1);
    expect(after?.hashTier).toBe('sample');
    expect(after?.contentHash).toBe(baseline);
  });

  it('内容真变了（哈希不一致）：代次保留 +1，指纹换新，档位 sample', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4', 4096, 1)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'a.mp4': 'CONTENT-A' });
    const before = byPath(await rowsOf(rootId), 'a.mp4');

    h.state.dirs = { '': [file('a.mp4', 4096, 999)] };
    h.state.markers = { 'a.mp4': 'CONTENT-B' };
    const run = await runOnce(rootId);
    expect(run?.stats.changed).toBe(1);
    expect(run?.stats.rematched).toBe(0);

    const after = byPath(await rowsOf(rootId), 'a.mp4');
    expect(after?.id).toBe(before?.id);
    expect(after?.revision).toBe(2);
    expect(after?.contentHash).toBe(await hashOf('CONTENT-B'));
    expect(after?.hashTier).toBe('sample');
  });

  it('没算成指纹时旧哈希继续当基线（档位停在 none，下一轮还会重试）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4', 4096, 1)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'a.mp4': 'CONTENT-A' });
    const baseline = byPath(await rowsOf(rootId), 'a.mp4')?.contentHash;

    h.state.dirs = { '': [file('a.mp4', 4096, 999)] };
    h.state.unreadable = new Set(['a.mp4']);
    const run = await runOnce(rootId);
    expect(run?.stats.hashSkipped).toBe(1);

    const after = byPath(await rowsOf(rootId), 'a.mp4');
    expect(after?.hashTier).toBe('none');
    expect(after?.contentHash).toBe(baseline);
    expect(after?.revision).toBe(2);
  });
});

describe('采样预算（决策 W2）', () => {
  it('一轮最多采 LOCAL_SCAN_HASH_BUDGET_PER_RUN 次，超出的退化成只按 stat 判定', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_HASH_BUDGET_PER_RUN + 3 }, (_, i) =>
      file(`v${i}.mp4`, 100 + i, 1),
    );
    h.state.dirs = { '': many };
    await runOnce(rootId);
    // 造「上一轮算过指纹」的证据：首轮不采样，基线只能手调（真实场景是历史轮次攒的）
    const rows = await rowsOf(rootId);
    await localFileRepo.putBatch(
      rows.map((r) => ({ ...r, contentHash: 'stale-baseline', hashTier: 'none' as const })),
    );
    for (const r of rows) h.state.markers[r.relativePath] = `MARK-${r.relativePath}`;

    // 每一条都换 mtime = 全部触发采样，量刻意超过预算
    h.state.dirs = { '': many.map((f) => ({ ...f, mtime: 999 })) };
    h.state.sampleCalls = [];
    const run = await runOnce(rootId);
    expect(h.state.sampleCalls).toHaveLength(LOCAL_SCAN_HASH_BUDGET_PER_RUN);
    expect(run?.stats.hashSkipped).toBe(3);

    const after = await rowsOf(rootId);
    expect(after.filter((r) => r.hashTier === 'sample')).toHaveLength(LOCAL_SCAN_HASH_BUDGET_PER_RUN);
    expect(after.filter((r) => r.hashTier === 'none')).toHaveLength(3);
    // 没算成的那些行：旧基线还在、代次保守 +1，下一轮还会被捞出来重试
    expect(after.filter((r) => r.hashTier === 'none').every((r) => r.contentHash === 'stale-baseline')).toBe(
      true,
    );
    expect(after.filter((r) => r.hashTier === 'none').every((r) => r.revision === 2)).toBe(true);
  });

  it('预算跨批复用，且下一轮重新铺满', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_HASH_BUDGET_PER_RUN + 3 }, (_, i) =>
      file(`v${i}.mp4`, 100 + i, 1),
    );
    h.state.dirs = { '': many };
    for (const f of many) h.state.markers[f.name] = `MARK-${f.name}`;

    // 首轮就把预算花光（首次入库不采样，所以这里靠第二轮触发）
    await runOnce(rootId);
    h.state.dirs = { '': many.map((f) => ({ ...f, mtime: 999 })) };
    h.state.sampleCalls = [];
    await runOnce(rootId);
    expect(h.state.sampleCalls).toHaveLength(LOCAL_SCAN_HASH_BUDGET_PER_RUN);

    // 再改一次 mtime 重跑：预算是「每轮」的，新一轮又能采满
    h.state.dirs = { '': many.map((f) => ({ ...f, mtime: 1234 })) };
    h.state.sampleCalls = [];
    const run = await runOnce(rootId);
    expect(h.state.sampleCalls).toHaveLength(LOCAL_SCAN_HASH_BUDGET_PER_RUN);
    expect(run?.stats.hashSkipped).toBe(3);
  });
});

describe('代次闸门', () => {
  it('扫描结束后单独调用不会补账（只对进行中且仍持有写权限的那一轮有效）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4')] };
    const run = await runOnce(rootId);
    h.state.dirs = {};
    const report = await reconcileLocalFiles(rootId, run!.id);
    expect(report.skippedReason).toBe('not_running');
    const rows = await rowsOf(rootId);
    expect(rows[0].availability ?? 'available').toBe('available');
  });

  it('根被别的扫描接管时，对账整批丢弃', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('a.mp4'), file('b.mp4')] };
    await runOnce(rootId);

    // 手工造一个"还在跑但根已被接管"的轮次：状态 running，根上的 activeScanId 指向别处
    const hijacked: LocalScanRun = {
      id: 'run-hijacked',
      rootId,
      generation: 1,
      state: 'running',
      trigger: 'manual',
      cursor: { pendingDirs: [], offset: 0 },
      stats: {
        seen: 2,
        written: 2,
        skippedByExt: 0,
        dirs: 1,
        failedDirs: 0,
        skippedByDepth: 0,
      },
      currentDir: null,
      startedAt: 1,
      updatedAt: 1,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    };
    await scanRunRepo.save(hijacked);
    const root = await localRootRepo.get(rootId);
    await localRootRepo.save({ ...root!, activeScanId: 'run-somebody-else' });

    const report = await reconcileLocalFiles(rootId, hijacked.id);
    expect(report.skippedReason).toBe('fenced');
    // a.mp4 / b.mp4 这一轮都没扫到，但一条都没被标缺失
    const rows = await rowsOf(rootId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => (r.availability ?? 'available') === 'available')).toBe(true);
    const ledger = await scanRunRepo.get(hijacked.id);
    expect(ledger?.stats.missing).toBeUndefined();
  });
});

/**
 * BUG-04 批次 C：配对失败留下逐条证据。
 *
 * 以前四种成因只汇成一个 `unmatched` 数字，界面对「哪个新文件没接到旧条目上」一无所知。
 * 这一节按成因逐个造场景（`code` 是短码、`detail` 是念给用户的那句话），并钉两条口径：
 * ① 未触顶时证据条数与 `unmatched` 相等（报告的「另有 N 条」靠这两个数相减）；
 * ② 这一族随每轮收尾对账重算——改名接上之后，旧结论不许继续占着修复队列。
 */
describe('配对失败的逐条证据（BUG-04 批次 C）', () => {
  const rematchRows = async (rootId: string) =>
    (await localScanIssueRepo.listByRoot(rootId))
      .filter((r) => r.kind === 'rematch_unmatched')
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  it('同尺寸多候选且都没有可信指纹：落 ambiguous，证据数与 unmatched 相等', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);

    h.state.dirs = { '': [file('y.mp4', 4096)] };
    const run = await runOnce(rootId);
    expect(run?.stats.unmatched).toBe(1);

    const rows = await rematchRows(rootId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rootId,
      relativePath: 'y.mp4',
      code: 'ambiguous',
      detail: '同尺寸候选不止一个，且都没有可信指纹，认不出对应哪一条',
    });
    expect(rows[0]?.runId).toBe(run?.id);
    expect(run?.stats.issueRematchKept).toBe(rows.length);
  });

  it('新文件采样读不到：落 sample_failed，与「对不上」分得开', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'x1.mp4': 'CONTENT-X1', 'x2.mp4': 'CONTENT-X2' });

    h.state.dirs = { '': [file('y.mp4', 4096)] };
    h.state.unreadable = new Set(['y.mp4']);
    const run = await runOnce(rootId);
    expect(run?.stats.unmatched).toBe(1);

    const rows = await rematchRows(rootId);
    expect(rows.map((r) => [r.relativePath, r.code])).toEqual([['y.mp4', 'sample_failed']]);
    expect(rows[0]?.detail).toContain('采样读不到');
  });

  it('指纹与所有候选都对不上：落 hash_mismatch，配对仍不成立', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);
    await stampHashes(rootId, { 'x1.mp4': 'CONTENT-X1', 'x2.mp4': 'CONTENT-X2' });

    // y 是新内容：两个候选都有指纹，但没有一个对得上
    h.state.dirs = { '': [file('y.mp4', 4096)] };
    h.state.markers = { 'y.mp4': 'CONTENT-Y' };
    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(0);
    expect(run?.stats.unmatched).toBe(1);

    const rows = await rematchRows(rootId);
    expect(rows.map((r) => [r.relativePath, r.code])).toEqual([['y.mp4', 'hash_mismatch']]);
    expect(rows[0]?.detail).toContain('对不上');
  });

  it('配对额度用尽：第 N+1 个改名落 cap，前 N 个配对成功的不留证据', async () => {
    const rootId = await seedRoot();
    // 每条尺寸互不相同 → 每轮配对都走「唯一同尺寸候选」那一档，不需要读字节也不会撞哈希档
    const width = LOCAL_SCAN_REMATCH_LIMIT + 1;
    h.state.dirs = { '': Array.from({ length: width }, (_, i) => file(`v${i}.mp4`, 4096 + i)) };
    await runOnce(rootId);
    h.state.dirs = { '': Array.from({ length: width }, (_, i) => file(`n${i}.mp4`, 4096 + i)) };

    const run = await runOnce(rootId);
    expect(run?.stats.rematched).toBe(LOCAL_SCAN_REMATCH_LIMIT);
    expect(run?.stats.unmatched).toBe(1);

    const rows = await rematchRows(rootId);
    expect(rows.map((r) => r.code)).toEqual(['cap']);
    expect(rows[0]?.detail).toContain('工作量已用尽');
    // 裁样前两者相等：报告的「另有 N 条」在触顶时才算得出差额
    expect(run?.stats.issueRematchKept).toBe(1);
  });


  // 下面两例直接驱动 `reconcileLocalFiles`（口径同上「代次闸门」那例）：续扫轮不走 `beginRun`
  // 的整根清账，是唯一能带着上一轮证据进到段 3 的路径，也是这一族「本轮重算」语义生效的地方。
  it('续扫轮读全了却没再判出未接上：本轮结论重算，旧证据不留账', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);
    h.state.dirs = { '': [file('y.mp4', 4096)] };
    const first = await runOnce(rootId);
    expect(await rematchRows(rootId)).toHaveLength(1);

    const carried = 'run-carried-clean';
    const ledger = await scanRunRepo.get(first!.id);
    await scanRunRepo.save({
      ...ledger!,
      id: carried,
      state: 'running',
      startedAt: Date.now() + 1_000,
      finishedAt: null,
    });
    const root = await localRootRepo.get(rootId);
    await localRootRepo.save({ ...root!, activeScanId: carried });

    const report = await reconcileLocalFiles(rootId, carried);
    expect(report.unmatched).toBe(0);
    expect(await rematchRows(rootId)).toEqual([]);
    expect((await scanRunRepo.get(carried))?.stats.issueRematchKept).toBe(0);
  });

  it('脏续扫轮没资格下结论：既不新写证据，也不洗掉上一轮那一族', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [file('x1.mp4', 4096), file('x2.mp4', 4096)] };
    await runOnce(rootId);
    h.state.dirs = { '': [file('y.mp4', 4096)] };
    const first = await runOnce(rootId);
    expect(await rematchRows(rootId)).toHaveLength(1);

    // 有目录读不动 → `cleanRun` 不成立 → 段 2b 整段跳过：它没说「接上了」，就不能拿这份没跑完的读上去洗账
    const dirty = 'run-carried-dirty';
    const ledger = await scanRunRepo.get(first!.id);
    await scanRunRepo.save({
      ...ledger!,
      id: dirty,
      state: 'running',
      startedAt: Date.now() + 1_000,
      finishedAt: null,
      stats: { ...ledger!.stats, failedDirs: 1 },
    });
    const root = await localRootRepo.get(rootId);
    await localRootRepo.save({ ...root!, activeScanId: dirty });

    const report = await reconcileLocalFiles(rootId, dirty);
    expect(report.unmatched).toBe(0);
    expect(await rematchRows(rootId)).toHaveLength(1);
    // 台账里仍是上一轮那个读数：脏轮整段没进，既不写也不改
    expect((await scanRunRepo.get(dirty))?.stats.issueRematchKept).toBe(1);
  });
});
