import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import {
  backupFileKeyOf,
  backupWorkKeyOf,
  buildRelinkItems,
  collectLocalLibrary,
  dirOfRelativePath,
  normalizeLocalLibrary,
  posterPathOf,
  summarizeLocalLibrary,
} from '@/services/backupLocalLibrary';
import { localFileVersionKeyOf } from '@/services/playbackProgressService';
import { localProgressKeyOf, localVersionPreferenceKeyOf } from '@/db/kvKeys';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { RELINK_MAX_ITEMS } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord, LocalWorkRecord, PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 本地片库的便携导出（BK-02 批次 B/C）
 *
 * 这一层是整条重关联链的地基，也是最容易「看起来对、换机就错」的地方。三条最该钉死的：
 *
 * 1. **文档里不许有任何本机身份**（决策 U1）。便携键由 `rootIndex + relativePath` 算出，
 *    换一台机器扫同一个目录必须算出同一个键；出现 `fileId / rootId / workId / uri` 任意一格，
 *    接回去就是把 A 设备的数据钉到 B 设备的条目上，而界面看不出来。
 * 2. **默认口径是「被引用到的文件」**（决策 U2）。全量索引是显式开关，所以「没开就没有」
 *    必须是可证的，否则 20 万条索引会被默默塞进备份。
 * 3. **宁可不带也不带错**（IM-03 决策 W6 同口径）。`hashTier` 不是 sample/full 时那格指纹
 *    是过期基线，带过去会把「换过片」判成「内容一致」——导出侧直接算 null。
 */

const T0 = 1_700_000_000_000;
const ROOT_ID = 'lr-1';
const DIR = '士兵突击';
const WORK_ID = localWorkIdOf(ROOT_ID, DIR);

function root(over: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: ROOT_ID,
    platform: 'android',
    uri: 'content://com.android.externalstorage.documents/tree/primary%3AMovies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: T0,
    lastScanAt: T0,
    addedAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function file(relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const name = relativePath.split('/').pop() ?? relativePath;
  return {
    id: `f:${relativePath}`,
    rootId: ROOT_ID,
    relativePath,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1024,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
    ...over,
  };
}

function work(dirPath: string): LocalWorkRecord {
  return {
    workId: localWorkIdOf(ROOT_ID, dirPath),
    rootId: ROOT_ID,
    dirPath,
    title: dirPath,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: T0,
    sourceRunId: 'run1',
    scanGeneration: 1,
    builtAt: T0,
  };
}

function localProgressRow(fileId: string, over: Partial<PlaybackProgressRecord> = {}): PlaybackProgressRecord {
  return {
    id: localFileVersionKeyOf(fileId),
    origin: 'local',
    showKey: `s:${DIR}#1`,
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId,
    fileRevision: 1,
    rootId: ROOT_ID,
    positionSec: 600,
    durationSec: 2400,
    finished: false,
    availability: 'available',
    rev: 1,
    sessionId: 'dev-a',
    title: DIR,
    createdAt: T0 - 5000,
    updatedAt: T0 - 5000,
    ...over,
  };
}

/** 递归收集一个对象里出现过的所有键名（比对文档形状用，不用字符串包含以免把 `fileKey` 误算成 `fileId`） */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out.add(key);
      keysOf(child, out);
    }
  }
  return out;
}

const NON_PORTABLE = ['uri', 'handle', 'documentId', 'rootId', 'fileId', 'workId'];

async function seedLibrary(): Promise<void> {
  await localRootRepo.save(root());
  await localFileRepo.putBatch([
    file(`${DIR}/ep01.mkv`, { contentHash: 'h-ep01', hashTier: 'sample' }),
    file(`${DIR}/ep01.srt`, { kind: 'subtitle' }),
    file(`${DIR}/folder.jpg`, { kind: 'image' }),
    file('未引用的片.mkv'),
  ]);
  await localWorksRepo.replaceRoot(ROOT_ID, [work(DIR)]);
  await localParseOverrideRepo.save({
    fileId: file(`${DIR}/ep01.mkv`).id,
    rootId: ROOT_ID,
    relativePath: `${DIR}/ep01.mkv`,
    name: 'ep01.mkv',
    revision: 1,
    patch: { season: 1, episode: 1 },
    confirmedAt: T0 - 1000,
  });
  await localPosterOverrideRepo.replaceForDir({
    fileId: file(`${DIR}/folder.jpg`).id,
    rootId: ROOT_ID,
    dirPath: DIR,
    name: 'folder.jpg',
    revision: 1,
    pickedAt: T0 - 1000,
  });
  await workMetadataRepo.replaceRoot(ROOT_ID, [
    {
      workId: WORK_ID,
      rootId: ROOT_ID,
      dirPath: DIR,
      year: 2006,
      mediaKind: 'series',
      provenance: { year: { source: 'nfo', confidence: 1, updatedAt: T0 - 1000 } },
      nfoPath: `${DIR}/tvshow.nfo`,
      // NFO 文件行已被用户删掉：这条引用要走「兜底路径」那支，不能整行丢
      nfoFileId: 'f:已消失.nfo',
      nfoRevision: 1,
      builtAt: T0 - 1000,
      sourceRunId: 'run1',
      scanGeneration: 1,
    },
  ]);
  await playbackProgressRepo.saveMany([localProgressRow(file(`${DIR}/ep01.mkv`).id)]);
  await kvRepo.set(localProgressKeyOf(WORK_ID, '1:1'), {
    positionSec: 120,
    durationSec: 2400,
    fileId: file(`${DIR}/ep01.mkv`).id,
    updatedAt: T0 - 1000,
  });
  await kvRepo.set(localVersionPreferenceKeyOf(WORK_ID, '1:1'), file(`${DIR}/ep01.mkv`).id);
}

beforeEach(async () => {
  await resetAll();
});

describe('便携键', () => {
  it('同根序号 + 同相对路径永远算出同一个键，且与本机 id 无关', () => {
    expect(backupFileKeyOf(1, '士兵突击/ep01.mkv')).toBe(backupFileKeyOf(1, '士兵突击/ep01.mkv'));
    expect(backupFileKeyOf(1, 'a.mkv')).not.toBe(backupFileKeyOf(2, 'a.mkv'));
    expect(backupWorkKeyOf(1, '士兵突击')).toBe(backupWorkKeyOf(1, '士兵突击'));
    expect(backupWorkKeyOf(1, '士兵突击')).not.toBe(backupWorkKeyOf(1, '我的团长我的团'));
  });

  it('路径辅助口径与扫描侧一致', () => {
    expect(dirOfRelativePath('a/b/c.mkv')).toBe('a/b');
    expect(dirOfRelativePath('c.mkv')).toBe('');
    expect(posterPathOf('a/b', 'folder.jpg')).toBe('a/b/folder.jpg');
  });
});

describe('导出快照', () => {
  it('文档里没有任何本机身份键（决策 U1 的可移植性前提）', async () => {
    await seedLibrary();
    const lib = await collectLocalLibrary({ fullIndex: true });
    expect(lib).not.toBeNull();
    const keys = keysOf(lib);
    for (const forbidden of NON_PORTABLE) {
      expect([...keys], `导出文档出现了本机身份键 ${forbidden}`).not.toContain(forbidden);
    }
    expect([...keys]).toEqual(expect.arrayContaining(['fileKey', 'workKey', 'rootIndex', 'relativePath']));
  });

  it('默认只带被引用到的文件，全量口径才带上未引用的条目（决策 U2）', async () => {
    await seedLibrary();
    const referenced = await collectLocalLibrary({ fullIndex: false });
    const full = await collectLocalLibrary({ fullIndex: true });
    const pathsOf = (lib: typeof full) => (lib?.files ?? []).map((row) => row.relativePath);
    expect(referenced?.scope).toBe('referenced');
    expect(full?.scope).toBe('full');
    expect(pathsOf(full)).toContain('未引用的片.mkv');
    expect(pathsOf(referenced)).not.toContain('未引用的片.mkv');
  });

  it('指纹档位不可信时不导出指纹，可信时导出（决策 U3 / IM-03 W6）', async () => {
    await seedLibrary();
    await localFileRepo.putBatch([
      file('过期基线.mkv', { contentHash: 'h-stale', hashTier: 'none' }),
      file('可信基线.mkv', { contentHash: 'h-fresh', hashTier: 'full' }),
    ]);
    await localParseOverrideRepo.save({
      fileId: 'f:过期基线.mkv',
      rootId: ROOT_ID,
      relativePath: '过期基线.mkv',
      name: '过期基线.mkv',
      revision: 1,
      patch: { episode: 2 },
      confirmedAt: T0 - 1000,
    });
    await localParseOverrideRepo.save({
      fileId: 'f:可信基线.mkv',
      rootId: ROOT_ID,
      relativePath: '可信基线.mkv',
      name: '可信基线.mkv',
      revision: 1,
      patch: { episode: 3 },
      confirmedAt: T0 - 1000,
    });
    const lib = await collectLocalLibrary({ fullIndex: false });
    const stale = lib?.files.find((row) => row.relativePath === '过期基线.mkv');
    const fresh = lib?.files.find((row) => row.relativePath === '可信基线.mkv');
    expect(stale?.contentHash).toBeNull();
    expect(stale?.hashTier).toBe('none');
    expect(fresh?.contentHash).toBe('h-fresh');
  });

  it('用户数据引用的文件行已不在索引里时，兜底出一条 availability=missing 的节点而不是丢行', async () => {
    await seedLibrary();
    const lib = await collectLocalLibrary({ fullIndex: false });
    const orphan = lib?.files.find((row) => row.relativePath === `${DIR}/tvshow.nfo`);
    expect(orphan).toBeTruthy();
    expect(orphan?.availability).toBe('missing');
    expect(orphan?.size).toBeNull();
    expect(orphan?.kind).toBe('nfo');
    const meta = lib?.workMetadata[0];
    expect(meta?.nfoFileKey).toBe(backupFileKeyOf(1, `${DIR}/tvshow.nfo`));
  });

  it('kv 两族的值不带走本机 fileId（值就是 id 的那族直接置 null）', async () => {
    await seedLibrary();
    const lib = await collectLocalLibrary({ fullIndex: false });
    const progress = lib?.kv.find((row) => row.family === 'local-progress');
    const pref = lib?.kv.find((row) => row.family === 'local-version-pref');
    expect(progress).toBeTruthy();
    expect(progress?.value).toEqual({ positionSec: 120, durationSec: 2400, updatedAt: T0 - 1000 });
    expect((progress?.value as Record<string, unknown>)?.fileId).toBeUndefined();
    expect(pref?.value).toBeNull();
    expect([...keysOf(lib?.kv ?? [])]).not.toContain('fileId');
  });

  it('没有本地根时导出为空，不会凭空造出一个空片库段', async () => {
    expect(await collectLocalLibrary({ fullIndex: true })).toBeNull();
  });
});

describe('归一化与暂存摊行', () => {
  it('手改过的文档按合法域夹回来，非法值不炸也不当可信', async () => {
    const raw = {
      roots: [{ rootIndex: 1, displayName: 'Movies', platform: 'smb', pathDigest: 42, fileCount: 'x' }],
      files: [
        { fileKey: 'k1', rootIndex: 1, relativePath: 'a.mkv', name: 'a.mkv', kind: 'weird', hashTier: 'bogus', contentHash: 7, size: -1, availability: 'nope' },
      ],
      works: [{ workKey: 'w1', rootIndex: 1, dirPath: 'a', title: 'A' }],
      parseOverrides: [],
      posterOverrides: [],
      workMetadata: [],
      progress: [{ fileKey: 'k1', rootIndex: 1, showKey: 's', season: 'x', episodeNumber: null, positionSec: -5, durationSec: 0, finished: 'y', title: 'A', updatedAt: 'z' }],
      kv: [{ family: 'not-a-family', workKey: 'w1', episodeKey: '1:1', fileKey: null, rootIndex: 1, value: 1 }],
    };
    const lib = normalizeLocalLibrary(raw);
    expect(lib).not.toBeNull();
    expect(lib?.roots[0]?.platform).toBe('web');
    expect(lib?.roots[0]?.pathDigest).toBeNull();
    expect(lib?.files[0]?.kind).toBe('video');
    expect(lib?.files[0]?.hashTier).toBe('none');
    expect(lib?.files[0]?.contentHash).toBeNull();
    expect(lib?.files[0]?.availability).toBe('available');
    // 季号读不出来是「不知道」而不是 0 季：写成 0 会让接回后的行去对不上任何一季
    expect(lib?.progress[0]?.season).toBeNull();
    expect(lib?.progress[0]?.positionSec).toBe(0);
    expect(lib?.progress[0]?.finished).toBe(false);
    // 陌生 kv 族整行丢：接不回任何东西的值留在文档里只是让报告虚高
    expect(lib?.kv).toEqual([]);
  });

  it('非对象、缺 roots/files 的输入一律判「没带本地片库」而不是抛', () => {
    expect(normalizeLocalLibrary(null)).toBeNull();
    expect(normalizeLocalLibrary('x')).toBeNull();
    expect(normalizeLocalLibrary({ roots: [] })).toBeNull();
    expect(normalizeLocalLibrary({ roots: [1], files: [] })).toBeNull();
  });

  it('摊成暂存行时每类都有、身份留空、状态是 pending', async () => {
    await seedLibrary();
    const lib = await collectLocalLibrary({ fullIndex: true });
    expect(lib).not.toBeNull();
    const { items, dropped } = buildRelinkItems(lib as NonNullable<typeof lib>, 'sess-1', T0);
    expect(dropped).toBe(0);
    expect(items.length).toBe(
      lib!.roots.length + lib!.files.length + lib!.works.length + lib!.parseOverrides.length
        + lib!.posterOverrides.length + lib!.workMetadata.length + lib!.progress.length + lib!.kv.length,
    );
    for (const item of items) {
      expect(item.sessionId).toBe('sess-1');
      expect(item.rootId).toBe('');
      expect(item.fileId).toBeNull();
      expect(item.workId).toBeNull();
      expect(item.match).toBe('pending');
      expect(item.matchLevel).toBeNull();
    }
    expect([...new Set(items.map((item) => item.id))].length).toBe(items.length);
    expect(new Set(items.map((item) => item.kind))).toEqual(
      new Set(['root', 'file', 'work', 'parseOverride', 'posterOverride', 'workMetadata', 'progress', 'localProgress', 'versionPref']),
    );
  });

  it('整根移除后只留位置的进度行仍被摊出来（键用 nofile 兜底）', async () => {
    await seedLibrary();
    // 模拟 HI-03 决策 U4 的现场：进度行标了 missing，文件行已经不在了
    await playbackProgressRepo.saveMany([
      localProgressRow('f:消失的那集.mkv', { availability: 'missing', fileId: 'f:消失的那集.mkv', rootId: ROOT_ID }),
    ]);
    const lib = await collectLocalLibrary({ fullIndex: false });
    const node = lib?.progress.find((row) => row.fileKey === null);
    expect(node).toBeTruthy();
    const { items } = buildRelinkItems(lib as NonNullable<typeof lib>, 'sess-2', T0);
    const row = items.find((item) => item.kind === 'progress' && item.portableKey.startsWith('nofile:'));
    expect(row?.payload).toBeTruthy();
  });

  it('摘要只念条数，且与文档实数一致', async () => {
    await seedLibrary();
    const lib = await collectLocalLibrary({ fullIndex: true });
    const summary = summarizeLocalLibrary(lib);
    expect(summary.files).toBe(lib?.files.length);
    expect(summary.roots).toBe(1);
    expect(summary.scope).toBe('full');
    expect(summary.truncated).toBe(false);
    expect(summarizeLocalLibrary(null).files).toBe(0);
  });

  it('暂存摊行按 RELINK_MAX_ITEMS 截断并如实报 dropped（不能让用户以为「全在这」）', () => {
    // 纯内存夹具：走 IDB 塞两万行会把用例变成压力测试，而这条护栏本身与数据库无关
    const big = {
      scope: 'full' as const,
      truncated: false,
      exportedAt: T0,
      roots: [{ rootIndex: 1, displayName: 'Movies', platform: 'android' as const, pathDigest: null, fileCount: 0, state: 'granted' as const }],
      files: Array.from({ length: RELINK_MAX_ITEMS }, (_, i) => ({
        fileKey: `k${i}`,
        rootIndex: 1,
        relativePath: `${i}.mkv`,
        name: `${i}.mkv`,
        kind: 'video' as const,
        size: null,
        mtimeMs: null,
        contentHash: null,
        hashTier: 'none' as const,
        availability: 'available' as const,
      })),
      works: [],
      parseOverrides: [],
      posterOverrides: [],
      workMetadata: [],
      progress: [],
      kv: [],
      excludedRoots: [],
    };
    const { items, dropped } = buildRelinkItems(big, 'sess-cap', T0);
    expect(items.length).toBe(RELINK_MAX_ITEMS);
    // 根节点 1 条 + 文件 30 000 条 = 30 001 个对象，只能留下前 30 000 个
    expect(dropped).toBe(1);
    expect(items.some((item) => item.kind === 'root')).toBe(true);
    expect(items[items.length - 1]?.kind).toBe('file');
  });
});
