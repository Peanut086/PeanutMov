import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { KV_KEY_RELINK_SESSION, relinkStatsKeyOf } from '@/db/kvKeys';
import {
  applyManualAssignment,
  bindRoot,
  buildPlan,
  countMissingProgressByRoot,
  discardRelinkSession,
  estimateRootOverlap,
  getRelinkReport,
  listManualCandidates,
  listRelinkRoots,
  loadSessionItems,
  matchRoot,
} from '@/services/backupRelinkService';
import { backupFileKeyOf, backupWorkKeyOf, buildRelinkItems } from '@/services/backupLocalLibrary';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { LOCAL_SCAN_REMATCH_LIMIT } from '@/shared/constants';
import type {
  BackupLocalFileNode,
  BackupLocalLibrary,
  BackupLocalParseOverrideNode,
  BackupLocalProgressNode,
  BackupLocalWorkNode,
  LocalFileEntry,
  LocalRootRecord,
  RelinkItem,
  RelinkReport,
} from '@/types';

import { resetAll } from './helpers';

/**
 * 四级匹配与冲突判定（BK-02 批次 C/D 的核心口径）
 *
 * 这一层只有两种错法，且都很贵：**误配**（把 A 片的观看进度钉到 B 片上，用户看不出来）与
 * **漏配但不说**（报告念 0，用户以为备份是空的）。所以这里钉的是：
 *
 * - 每一级判定各自命中/各自留证；`size+mtime` 只许唯一候选，多一条就 `conflict`；
 * - 「没算成指纹」与「算了但不一样」在数据上必须是两回事（`unhashed` 单独记账，界面念「未核算」）；
 * - 候选触顶不许退化成「挑一个」，而是 `conflict` 交回用户；
 * - 依赖行（确认 / 进度 / kv）只镜像文件行，不自作主张；
 * - 换绑目标目录必须把上一轮结论清掉，否则 apply 会把旧根的文件写成新根的匹配。
 *
 * IndexedDB 用真的（匹配结论落在 `relinkItems`，用假仓储等于跳过唯一索引与事务），
 * 只替桥：`readSample` 的返回由用例决定，指纹走真实的 `hashLocalSample`。
 */

const T0 = 1_700_000_000_000;
const ROOT_ID = 'lr-target';
const SESSION = 'sess-1';
const h = vi.hoisted(() => ({ sample: null as Uint8Array | null, throws: false, reads: [] as string[] }));

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  getLocalFsProvider: () =>
    Promise.resolve({
      readSample: async (_target: unknown, file: { relativePath: string }) => {
        h.reads.push(file.relativePath);
        if (h.throws) throw new Error('桥层读不到这个文件');
        return { head: h.sample, tail: null, size: h.sample?.length ?? null };
      },
      readFileBytes: async () => new Uint8Array(0),
      readImage: async () => null,
      resolvePlayableUri: async () => ({ uri: 'blob:x', mimeType: null, size: null }),
      requestAccess: async () => ({ decision: 'granted' }),
      release: async () => undefined,
    }),
}));

function targetRoot(over: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: ROOT_ID,
    platform: 'android',
    uri: 'content://tree/secondary%3ASD',
    displayName: 'SD 卡',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: T0,
    lastScanAt: T0,
    addedAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function entry(relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const name = relativePath.split('/').pop() ?? relativePath;
  return {
    id: `e:${relativePath}`,
    rootId: ROOT_ID,
    relativePath,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 2048,
    mtimeMs: T0 - 10_000,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
    ...over,
  };
}

function fileNode(relativePath: string, over: Partial<BackupLocalFileNode> = {}): BackupLocalFileNode {
  return {
    fileKey: backupFileKeyOf(1, relativePath),
    rootIndex: 1,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    kind: 'video',
    size: 2048,
    mtimeMs: T0 - 10_000,
    contentHash: null,
    hashTier: 'none',
    availability: 'available',
    ...over,
  };
}

function workNode(dirPath: string): BackupLocalWorkNode {
  return { workKey: backupWorkKeyOf(1, dirPath), rootIndex: 1, dirPath, title: dirPath };
}

function parseNode(relativePath: string): BackupLocalParseOverrideNode {
  return {
    fileKey: backupFileKeyOf(1, relativePath),
    rootIndex: 1,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    revision: 1,
    patch: { season: 1, episode: 1 },
    confirmedAt: T0 - 1000,
  };
}

function progressNode(relativePath: string): BackupLocalProgressNode {
  return {
    fileKey: backupFileKeyOf(1, relativePath),
    rootIndex: 1,
    showKey: 's:士兵突击#1',
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    positionSec: 900,
    durationSec: 2700,
    finished: false,
    availability: 'available',
    title: '士兵突击',
    rev: 1,
    updatedAt: T0 - 1000,
  };
}

/** 用便携文档摊出暂存行并落库（与 `backupService.importData` 走的是同一个函数） */
async function stage(files: BackupLocalFileNode[], extras: { works?: BackupLocalWorkNode[]; parse?: BackupLocalParseOverrideNode[]; progress?: BackupLocalProgressNode[] } = {}): Promise<void> {
  const lib: BackupLocalLibrary = {
    scope: 'referenced',
    truncated: false,
    exportedAt: T0,
    roots: [{ rootIndex: 1, displayName: 'Movies', platform: 'android', pathDigest: 'abc', fileCount: files.length, state: 'granted' }],
    files,
    works: extras.works ?? [],
    parseOverrides: extras.parse ?? [],
    posterOverrides: [],
    workMetadata: [],
    progress: extras.progress ?? [],
    kv: [],
    excludedRoots: [],
  };
  const { items } = buildRelinkItems(lib, SESSION, T0);
  await relinkItemRepo.saveMany(items);
  await kvRepo.set(KV_KEY_RELINK_SESSION, SESSION);
}

async function rowOf(kind: RelinkItem['kind'], relativePath: string): Promise<RelinkItem> {
  const key = kind === 'file' ? backupFileKeyOf(1, relativePath) : backupFileKeyOf(1, relativePath);
  const row = (await loadSessionItems(SESSION)).find((item) => item.kind === kind && item.portableKey === key);
  if (!row) throw new Error(`暂存表里没有 ${kind}/${relativePath} 这一行`);
  return row;
}

async function bindAndMatch(): Promise<RelinkItem[]> {
  expect(await bindRoot(SESSION, 1, ROOT_ID)).toBeGreaterThan(0);
  await matchRoot(SESSION, 1);
  return loadSessionItems(SESSION);
}

beforeEach(async () => {
  h.sample = null;
  h.throws = false;
  h.reads = [];
  await resetAll();
  await localRootRepo.save(targetRoot());
});

describe('第一级：相对路径', () => {
  it('路径一致且指纹可信相同 → matched/path，且不需要现场采样', async () => {
    await localFileRepo.putBatch([entry('士兵突击/ep01.mkv', { contentHash: 'h-same', hashTier: 'sample' })]);
    await stage([fileNode('士兵突击/ep01.mkv', { contentHash: 'h-same', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('matched');
    expect(row.matchLevel).toBe('path');
    expect(row.fileId).toBe('e:士兵突击/ep01.mkv');
    expect(row.note).toBeNull();
    expect(h.reads).toEqual([]);
  });

  it('路径一致但内容换了 → changed（仍给 fileId，位置接得上，报告必须说明内容不同）', async () => {
    await localFileRepo.putBatch([entry('士兵突击/ep01.mkv', { contentHash: 'h-old', hashTier: 'sample' })]);
    await stage([fileNode('士兵突击/ep01.mkv', { contentHash: 'h-new', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('changed');
    expect(row.matchLevel).toBe('path');
    expect(row.note).toContain('内容指纹不同');
  });

  it('同路径两条本机条目 → conflict，绝不挑一条', async () => {
    await localFileRepo.putBatch([
      entry('a.mkv', { id: 'e1', contentHash: 'h1', hashTier: 'sample' }),
      entry('a.mkv', { id: 'e2', contentHash: 'h2', hashTier: 'sample' }),
    ]);
    await stage([fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('conflict');
    expect(row.fileId).toBeNull();
    expect(row.note).toContain('同路径有 2 条');
  });

  it('本机同路径但那条已标 missing（点不开）→ 不算命中', async () => {
    await localFileRepo.putBatch([entry('a.mkv', { availability: 'missing', contentHash: 'h1', hashTier: 'sample' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    expect((rows.find((item) => item.kind === 'file') as RelinkItem).match).toBe('missing');
  });
});

describe('第二级：内容指纹', () => {
  it('路径变了但指纹一致 → relocated/fingerprint，note 说清从哪挪到哪', async () => {
    await localFileRepo.putBatch([entry('新位置/ep01.mkv', { contentHash: 'h-move', hashTier: 'sample' })]);
    await stage([fileNode('旧位置/ep01.mkv', { contentHash: 'h-move', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('relocated');
    expect(row.matchLevel).toBe('fingerprint');
    expect(row.fileId).toBe('e:新位置/ep01.mkv');
    expect(row.note).toContain('旧位置/ep01.mkv');
  });

  it('指纹重复出现 → conflict（一条指纹对多条条目没有判定价值）', async () => {
    await localFileRepo.putBatch([
      entry('x/1.mkv', { id: 'dup1', contentHash: 'h-dup', hashTier: 'sample' }),
      entry('y/2.mkv', { id: 'dup2', contentHash: 'h-dup', hashTier: 'sample' }),
    ]);
    await stage([fileNode('z/3.mkv', { contentHash: 'h-dup', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    expect((rows.find((item) => item.kind === 'file') as RelinkItem).match).toBe('conflict');
  });

  it('备份里的档位不可信（hashTier=none）时不用它当第二级依据', async () => {
    await localFileRepo.putBatch([entry('别处/a.mkv', { contentHash: 'h-x', hashTier: 'sample' })]);
    await stage([fileNode('原处/a.mkv', { contentHash: 'h-x', hashTier: 'none', size: 7, mtimeMs: 11 })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('missing');
    expect(row.matchLevel).toBeNull();
  });
});

describe('第三级：大小 + 修改时间', () => {
  it('唯一候选才认，且记为未核算（无指纹可比）', async () => {
    await localFileRepo.putBatch([entry('挪过/ep02.mkv', { id: 'e-stat', size: 4096, mtimeMs: 999_000 })]);
    await stage([fileNode('原样/ep02.mkv', { size: 4096, mtimeMs: 999_000 })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('relocated');
    expect(row.matchLevel).toBe('stat');
    expect(row.note).toContain('仅按大小与修改时间判定');
    const report = await getRelinkReport(SESSION);
    // 未核算不是 0：这一行确实没有内容证据
    expect(report.unhashed).toBe(1);
  });

  it('同尺寸同改期两条 → 同名那条被救回，另一条不参与判定', async () => {
    await localFileRepo.putBatch([
      entry('别处的片子.mkv', { id: 'same1', name: '别处的片子.mkv', size: 8192, mtimeMs: 888 }),
      entry('换个位置/ep03.mkv', { id: 'same2', size: 8192, mtimeMs: 888 }),
    ]);
    await stage([fileNode('原来/ep03.mkv', { size: 8192, mtimeMs: 888 })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('relocated');
    expect(row.matchLevel).toBe('stat');
    expect(row.fileId).toBe('same2');
  });

  it('同尺寸同改期且都不同名 → conflict（宁可交回用户也不挑一条）', async () => {
    await localFileRepo.putBatch([
      entry('甲/一.mkv', { id: 'x1', name: '一.mkv', size: 8192, mtimeMs: 888 }),
      entry('乙/二.mkv', { id: 'x2', name: '二.mkv', size: 8192, mtimeMs: 888 }),
    ]);
    await stage([fileNode('丙/ep03.mkv', { size: 8192, mtimeMs: 888 })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('conflict');
    expect(row.note).toContain('2 条条目大小与修改时间相同');
  });

  it('两条同名同尺寸同改期 → conflict（真撞车时不猜）', async () => {
    await localFileRepo.putBatch([
      entry('a/ep04.mkv', { id: 't1', size: 512, mtimeMs: 777 }),
      entry('b/ep04.mkv', { id: 't2', size: 512, mtimeMs: 777 }),
    ]);
    await stage([fileNode('c/ep04.mkv', { size: 512, mtimeMs: 777 })]);
    const rows = await bindAndMatch();
    expect((rows.find((item) => item.kind === 'file') as RelinkItem).match).toBe('conflict');
  });

  it('候选格触顶 → 未判定交回用户，而不是留 missing 让人以为本机没这文件', async () => {
    const many: LocalFileEntry[] = [];
    for (let i = 0; i < LOCAL_SCAN_REMATCH_LIMIT + 1; i += 1) {
      many.push(entry(`散落/${i}/副本.mkv`, { id: `bulk-${i}`, name: `副本${i}.mkv`, size: 600, mtimeMs: 600 }));
    }
    await localFileRepo.putBatch(many);
    await stage([fileNode('ep05-备份里的.mkv', { size: 600, mtimeMs: 600 })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('conflict');
    expect(row.note).toContain('触顶');
    const report = await getRelinkReport(SESSION);
    expect(report.unmatched).toBe(1);
    expect(report.conflict).toBe(1);
  });

  it('触顶只算它那一格：不相干的备份记录照常判 missing', async () => {
    const many: LocalFileEntry[] = [];
    for (let i = 0; i < LOCAL_SCAN_REMATCH_LIMIT + 1; i += 1) {
      many.push(entry(`堆/${i}/副本.mkv`, { id: `pile-${i}`, name: `副本${i}.mkv`, size: 700, mtimeMs: 700 }));
    }
    await localFileRepo.putBatch(many);
    await stage(
      [fileNode('堆里那一坨.mkv', { size: 700, mtimeMs: 700 }), fileNode('本机真没有.mkv', { size: 900, mtimeMs: 900 })],
    );
    const rows = await bindAndMatch();
    const byKey = new Map(rows.filter((item) => item.kind === 'file').map((item) => [item.portableKey, item]));
    const capped = byKey.get(backupFileKeyOf(1, '堆里那一坨.mkv')) as RelinkItem;
    const absent = byKey.get(backupFileKeyOf(1, '本机真没有.mkv')) as RelinkItem;
    expect(capped.note).toContain('触顶');
    expect(absent.match).toBe('missing');
    expect(absent.note).toBeNull();
    // 报告里的「触顶组数」只数真的撞上那一格的，不是一格触顶全体加一
    expect((await getRelinkReport(SESSION)).unmatched).toBe(1);
  });
});

describe('采样与预算', () => {
  it('本机没有指纹时现场采一次；采到了且一致 → matched，并记一次采样账', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    h.sample = bytes;
    const { hashLocalSample } = await import('@/services/localFingerprint');
    const localHash = await hashLocalSample({ head: bytes, tail: null, size: bytes.length });
    await localFileRepo.putBatch([entry('a.mkv', { hashTier: 'none' })]);
    await stage([fileNode('a.mkv', { contentHash: localHash, hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('matched');
    expect(h.reads).toEqual(['a.mkv']);
    expect((await getRelinkReport(SESSION)).hashUsed).toBe(1);
  });

  it('桥读不到采样 → 仍按路径命中，但记未核算并在 note 里说明', async () => {
    h.throws = true;
    await localFileRepo.putBatch([entry('a.mkv', { hashTier: 'none' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h-any', hashTier: 'sample' })]);
    const rows = await bindAndMatch();
    const row = rows.find((item) => item.kind === 'file') as RelinkItem;
    expect(row.match).toBe('matched');
    expect(row.note).toContain('本机读不到采样');
    const report = await getRelinkReport(SESSION);
    expect(report.unhashed).toBe(1);
    expect(report.matched).toBe(1);
  });

  it('中止信号生效后不再改写文件行（保持 pending，重跑可续）', async () => {
    await localFileRepo.putBatch([entry('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await bindRoot(SESSION, 1, ROOT_ID);
    await matchRoot(SESSION, 1, { signal: { aborted: true } });
    const row = await rowOf('file', 'a.mkv');
    expect(row.match).toBe('pending');
    expect(row.fileId).toBeNull();
  });

  it('未绑定就匹配 → 直接报错，不允许对空根跑判定', async () => {
    await stage([fileNode('a.mkv')]);
    await expect(matchRoot(SESSION, 1)).rejects.toThrow(/请先选择/);
    // 备份里没有的根序号同样报错
    await expect(matchRoot(SESSION, 9)).rejects.toThrow(/没有该目录的记录/);
  });
});

describe('依赖行与换绑', () => {
  it('确认行与进度行只镜像文件行的结论', async () => {
    await localFileRepo.putBatch([entry('士兵突击/ep01.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await stage(
      [fileNode('士兵突击/ep01.mkv', { contentHash: 'h1', hashTier: 'sample' })],
      { parse: [parseNode('士兵突击/ep01.mkv')], progress: [progressNode('士兵突击/ep01.mkv')] },
    );
    const rows = await bindAndMatch();
    const parse = rows.find((item) => item.kind === 'parseOverride') as RelinkItem;
    const progress = rows.find((item) => item.kind === 'progress') as RelinkItem;
    expect(parse.match).toBe('matched');
    expect(parse.matchLevel).toBe('path');
    expect(parse.fileId).toBe('e:士兵突击/ep01.mkv');
    expect(progress.match).toBe('matched');
    expect(progress.fileId).toBe('e:士兵突击/ep01.mkv');
  });

  it('文件行没配上时依赖行跟着悬空，note 说明是「所属文件未匹配」', async () => {
    await stage(
      [fileNode('不存在/ep09.mkv', { size: null, mtimeMs: null })],
      { parse: [parseNode('不存在/ep09.mkv')] },
    );
    const rows = await bindAndMatch();
    const parse = rows.find((item) => item.kind === 'parseOverride') as RelinkItem;
    expect(parse.match).toBe('missing');
    expect(parse.fileId).toBeNull();
    expect(parse.note).toContain('所属文件未匹配');
  });

  it('作品行绑了根就算配上（workId 由根 + 目录可重算）', async () => {
    await stage([fileNode('a.mkv', { size: null, mtimeMs: null })], { works: [workNode('士兵突击')] });
    const rows = await bindAndMatch();
    const work = rows.find((item) => item.kind === 'work') as RelinkItem;
    expect(work.match).toBe('matched');
    expect(work.workId).toBe(localWorkIdOf(ROOT_ID, '士兵突击'));
  });

  it('换绑到别的目录会把上一轮结论清回 pending（否则 apply 会写旧根的 fileId）', async () => {
    const other = { ...targetRoot(), id: 'lr-other', uri: 'content://tree/primary%3AOthers' };
    await localRootRepo.save(other);
    await localFileRepo.putBatch([entry('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await bindAndMatch();
    expect((await rowOf('file', 'a.mkv')).fileId).toBe('e:a.mkv');
    await bindRoot(SESSION, 1, 'lr-other');
    const after = await rowOf('file', 'a.mkv');
    expect(after.rootId).toBe('lr-other');
    expect(after.match).toBe('pending');
    expect(after.fileId).toBeNull();
    expect(after.matchLevel).toBeNull();
    // 重绑回同一个根不该白白抹掉已算好的结论
    await bindRoot(SESSION, 1, 'lr-other');
    expect((await rowOf('file', 'a.mkv')).match).toBe('pending');
    await bindRoot(SESSION, 1, ROOT_ID);
    expect((await rowOf('file', 'a.mkv')).match).toBe('pending');
    await matchRoot(SESSION, 1);
    expect((await rowOf('file', 'a.mkv')).match).toBe('matched');
  });

  it('计划只收配上那批，条数与报告一致（审阅的数即写入的数）', async () => {
    await localFileRepo.putBatch([entry('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await stage(
      [fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' }), fileNode('丢了的.mkv', { size: null, mtimeMs: null })],
      { parse: [parseNode('a.mkv')], progress: [progressNode('a.mkv')] },
    );
    const report = await bindAndMatch().then(() => getRelinkReport(SESSION));
    const plan = await buildPlan(SESSION);
    // 只有那个真的没配上的文件行算 missing：确认行与进度行跟着 a.mkv 一起配上了
    expect(report.missing).toBe(1);
    expect(plan.items.map((item) => item.kind).sort()).toEqual(['file', 'parseOverride', 'progress']);
    expect(plan.items.length).toBe(report.matched + report.relocated + report.changed + report.manual);
    // 计划里的报告也得带着同一份证据台账，否则确认框念的数与上面报告页对不上
    expect(plan.report.unhashed).toBe(report.unhashed);
  });
});

describe('手工指认与读数', () => {
  it('只对 conflict / missing 开，已自动配上的不许改成手工', async () => {
    await localFileRepo.putBatch([entry('a.mkv', { id: 'ok1', contentHash: 'h1', hashTier: 'sample' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h1', hashTier: 'sample' })]);
    await bindAndMatch();
    await expect(applyManualAssignment(SESSION, { portableKey: backupFileKeyOf(1, 'a.mkv'), kind: 'file', fileId: 'ok1' }))
      .rejects.toThrow(/只有未匹配或有冲突/);
  });

  it('手工指认把结论写成 manual/path 之外的等级留痕，并带动依赖行', async () => {
    await localFileRepo.putBatch([
      entry('同名/一.mkv', { id: 'm1', size: 300, mtimeMs: 300 }),
      entry('同名/二.mkv', { id: 'm2', size: 300, mtimeMs: 300 }),
    ]);
    await stage(
      [fileNode('原样/同名.mkv', { name: '同名.mkv', size: 300, mtimeMs: 300 })],
      { parse: [parseNode('原样/同名.mkv')] },
    );
    const rows = await bindAndMatch();
    expect((rows.find((item) => item.kind === 'file') as RelinkItem).match).toBe('conflict');
    const assigned = await applyManualAssignment(SESSION, {
      portableKey: backupFileKeyOf(1, '原样/同名.mkv'),
      kind: 'file',
      fileId: 'm2',
    });
    expect(assigned.match).toBe('manual');
    expect(assigned.matchLevel).toBe('manual');
    const after = await loadSessionItems(SESSION);
    const parse = after.find((item) => item.kind === 'parseOverride') as RelinkItem;
    expect(parse.match).toBe('manual');
    expect(parse.fileId).toBe('m2');
    expect((await getRelinkReport(SESSION)).manual).toBe(2);
  });

  it('指认一个不在索引里的文件 → 报错并让用户先重扫', async () => {
    await stage([fileNode('a.mkv', { size: null, mtimeMs: null })]);
    await bindRoot(SESSION, 1, ROOT_ID);
    await expect(applyManualAssignment(SESSION, { portableKey: backupFileKeyOf(1, 'a.mkv'), kind: 'file', fileId: '不存在' }))
      .rejects.toThrow(/不在索引里/);
  });

  it('候选只给视频条目、按路径排序、并如实报触顶', async () => {
    await localFileRepo.putBatch([
      entry('b.mkv', { id: 'v2' }),
      entry('a.mkv', { id: 'v1' }),
      entry('a.srt', { id: 's1', kind: 'subtitle' }),
    ]);
    const first = await listManualCandidates(ROOT_ID, 500);
    expect(first.entries.map((row) => row.id)).toEqual(['v1', 'v2']);
    expect(first.truncated).toBe(false);
    const tight = await listManualCandidates(ROOT_ID, 1);
    expect(tight.entries.map((row) => row.id)).toEqual(['v1']);
    expect(tight.truncated).toBe(true);
  });

  it('重合度抽检按备份相对路径数命中率，无文件索引时回 null 而不是 0%', async () => {
    await localFileRepo.putBatch([entry('a.mkv'), entry('b.mkv')]);
    await stage([fileNode('a.mkv', { size: null, mtimeMs: null }), fileNode('丢了的.mkv', { size: null, mtimeMs: null })]);
    const hit = await estimateRootOverlap(SESSION, 1, ROOT_ID);
    expect(hit.sampled).toBe(2);
    expect(hit.hit).toBe(1);
    expect(hit.ratio).toBeCloseTo(0.5, 5);
    const empty = await estimateRootOverlap(SESSION, 7, ROOT_ID);
    expect(empty.ratio).toBeNull();
  });

  it('countMissingProgressByRoot 只数标了 missing 的行（进度还在、文件不在）', async () => {
    await playbackProgressRepo.saveMany([
      { ...rowFor('p1'), availability: 'missing' },
      { ...rowFor('p2'), availability: 'available' },
      { ...rowFor('p3'), availability: 'missing', rootId: '另一个根' },
    ]);
    expect(await countMissingProgressByRoot(ROOT_ID)).toBe(1);
    expect(await countMissingProgressByRoot('另一个根')).toBe(1);
    expect(await countMissingProgressByRoot('没这个根')).toBe(0);
  });
});

/** `countMissingByRoot` 走 `by-root` 索引，夹具只需要那几格 */
function rowFor(id: string): import('@/types').PlaybackProgressRecord {
  return {
    id,
    origin: 'local',
    showKey: 's:x#1',
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId: `f:${id}`,
    fileRevision: 1,
    rootId: ROOT_ID,
    positionSec: 100,
    durationSec: 1000,
    finished: false,
    availability: 'available',
    rev: 1,
    sessionId: 'dev',
    title: 'x',
    createdAt: T0,
    updatedAt: T0,
  };
}

describe('报告读数', () => {
  it('五类计数 + 未核算 + 待匹配一起进报告，逐类明细能对上', async () => {
    await localFileRepo.putBatch([
      entry('same.mkv', { contentHash: 'h-same', hashTier: 'sample' }),
      entry('moved.mkv', { contentHash: 'h-moved', hashTier: 'sample' }),
      entry('changed.mkv', { contentHash: 'h-changed', hashTier: 'sample' }),
    ]);
    await stage([
      fileNode('same.mkv', { contentHash: 'h-same', hashTier: 'sample' }),
      fileNode('old.mkv', { contentHash: 'h-moved', hashTier: 'sample' }),
      fileNode('changed.mkv', { contentHash: 'h-other', hashTier: 'sample' }),
      fileNode('none.mkv', { size: null, mtimeMs: null }),
      fileNode('dup.mkv', { size: null, mtimeMs: null }),
    ]);
    await bindAndMatch();
    const report = await getRelinkReport(SESSION);
    // 6 行 = 5 个文件 + 1 个根行；根行不参与判定，所以它一直在 pending 那一格里
    expect(report.total).toBe(6);
    expect(report.matched).toBe(1);
    expect(report.relocated).toBe(1);
    expect(report.changed).toBe(1);
    expect(report.missing).toBe(2);
    expect(report.pending).toBe(1);
    expect(report.manual).toBe(0);
    // `byKind` 里的 matched 是「配上」的大口径（matched + relocated + changed）
    expect(report.byKind.find((row) => row.kind === 'file')).toEqual({
      kind: 'file', matched: 3, missing: 2, conflict: 0, pending: 0,
    });
    const roots = await listRelinkRoots(SESSION);
    expect(roots[0]?.boundRootId).toBe(ROOT_ID);
    expect(roots[0]?.boundDisplayName).toBe('SD 卡');
    expect(roots[0]?.matched).toBe(3);
    expect(roots[0]?.total).toBe(6);
  });

  it('采样台账跨刷新留存：读第二次报告不能把「未核算」念成 0', async () => {
    h.throws = true;
    await localFileRepo.putBatch([entry('a.mkv', { hashTier: 'none' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h-any', hashTier: 'sample' })]);
    const fromMatch = await matchRootAfterBind();
    expect(fromMatch.unhashed).toBe(1);
    // 向导里离开再回来（重新进页面只会调 `getRelinkReport`）之后，同一句话还得念得出来
    const later = await getRelinkReport(SESSION);
    expect(later.unhashed).toBe(1);
    expect(later.hashUsed).toBe(1);
    expect(await kvRepo.get(relinkStatsKeyOf(SESSION))).toBeTruthy();
  });

  it('换绑目录把台账一起清掉：结论退回 pending 时不许留着「未核算」', async () => {
    const other = { ...targetRoot(), id: 'lr-other', uri: 'content://tree/primary%3AOthers' };
    await localRootRepo.save(other);
    h.throws = true;
    await localFileRepo.putBatch([entry('a.mkv', { hashTier: 'none' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h-any', hashTier: 'sample' })]);
    await matchRootAfterBind();
    expect((await getRelinkReport(SESSION)).unhashed).toBe(1);
    await bindRoot(SESSION, 1, 'lr-other');
    const after = await getRelinkReport(SESSION);
    expect(after.unhashed).toBe(0);
    expect(after.hashUsed).toBe(0);
    expect(after.pending).toBe(2);
  });

  it('放弃会话把台账删干净（不留孤儿 kv 记录）', async () => {
    h.throws = true;
    await localFileRepo.putBatch([entry('a.mkv', { hashTier: 'none' })]);
    await stage([fileNode('a.mkv', { contentHash: 'h-any', hashTier: 'sample' })]);
    await matchRootAfterBind();
    expect(await discardRelinkSession(SESSION)).toBeGreaterThan(0);
    expect(await kvRepo.get(relinkStatsKeyOf(SESSION))).toBeNull();
    expect(await loadSessionItems(SESSION)).toEqual([]);
  });
});

/** 绑根 + 匹配一趟，返回匹配当场算出的报告（台账落盘前的那份） */
async function matchRootAfterBind(): Promise<RelinkReport> {
  await bindRoot(SESSION, 1, ROOT_ID);
  return matchRoot(SESSION, 1);
}
