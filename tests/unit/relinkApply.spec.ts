import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import {
  KV_KEY_RELINK_SESSION,
  localProgressKeyOf,
  localVersionPreferenceKeyOf,
  relinkJournalKeyOf,
  subtitleCharsetKeyOf,
} from '@/db/kvKeys';
import {
  applyRelinkRoot,
  bindRoot,
  discardRelinkSession,
  loadApplyJournal,
  loadSessionItems,
  matchRoot,
  undoRelinkApply,
} from '@/services/backupRelinkService';
import {
  backupFileKeyOf,
  backupWorkKeyOf,
  buildRelinkItems,
} from '@/services/backupLocalLibrary';
import { localFileVersionKeyOf } from '@/services/playbackProgressService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import type {
  BackupLocalFileNode,
  BackupLocalKvNode,
  BackupLocalLibrary,
  BackupLocalParseOverrideNode,
  BackupLocalPosterOverrideNode,
  BackupLocalProgressNode,
  BackupLocalWorkMetadataNode,
  BackupLocalWorkNode,
  LocalFileEntry,
  LocalRootRecord,
  PlaybackProgressRecord,
} from '@/types';

import { resetAll } from './helpers';

/**
 * 写回与撤销（BK-02 批次 C/D 的落库面，决策 U4/V2/U8）
 *
 * 这里是整个特性唯一会碰正式表的地方，所以钉的是四条「错了就伤数据」的口径：
 *
 * 1. **一次 apply 是一个跨表事务**：中途任何一步抛错，前面的进度写也不能留下——
 *    半批写入会让「撤销」的账对不上，而用户看到的是一句成功提示。
 * 2. **扫描代次闸门**：匹配之后又扫过一轮，手里的 `fileId` 可能已经不是那批条目，
 *    整批放弃（`fenced`）比写错安全，且放弃必须是**真的一条都没写**。
 * 3. **新者胜**：本机已有更新的确认/进度/元数据时留着本机的（`keptNewer`），
 *    被留下的暂存行不许退场——报告页还得继续念它们。
 * 4. **撤销按 journal 恢复 apply 前的原值**（决策 U8）：导入前快照不含本地域，用它回退等于
 *    抹掉片库；而「按主键删」会把本机原有那一条一起删掉（12-10 模拟器实测丢过一条进度），
 *    所以只有本机原本没有的行才允许删。
 *
 * IndexedDB 用真的（原子性与 `by-root` 索引就是被测对象），只替原生桥：匹配阶段需要一个
 * 能读的 `readSample`，本批一律给「本机已有可信指纹」的条目，因此不会真的发 IO。
 */

const T0 = 1_700_000_000_000;
const SESSION = 'sess-apply';
const VIDEO = '士兵突击/ep01.mkv';
const POSTER = '士兵突击/folder.jpg';
const NFO = '士兵突击/tvshow.nfo';
const DIR = '士兵突击';
/** 备份侧的采样时刻：比它新的本机数据一律赢 */
const BACKUP_AT = T0 - 60_000;

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  getLocalFsProvider: () =>
    Promise.resolve({
      readSample: async () => {
        throw new Error('本批不该现场采样');
      },
      readFileBytes: async () => new Uint8Array(0),
      readImage: async () => null,
      resolvePlayableUri: async () => ({ uri: 'blob:x', mimeType: null, size: null }),
      requestAccess: async () => ({ decision: 'granted' }),
      release: async () => undefined,
    }),
}));

function root(over: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: 'lr-apply',
    platform: 'android',
    uri: 'content://tree/primary%3AMovies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: T0,
    lastScanAt: T0,
    addedAt: T0,
    updatedAt: T0,
    scanGeneration: 3,
    ...over,
  };
}

function entry(relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const name = relativePath.split('/').pop() ?? relativePath;
  return {
    id: `e:${relativePath}`,
    rootId: 'lr-apply',
    relativePath,
    name,
    ext: name.slice(name.lastIndexOf('.') + 1).toLowerCase(),
    kind: name.endsWith('.mkv') ? 'video' : name.endsWith('.jpg') ? 'image' : 'nfo',
    documentId: null,
    mimeType: null,
    size: 4096,
    mtimeMs: T0 - 10_000,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
    contentHash: `hash-${relativePath}`,
    hashTier: 'sample',
    ...over,
  };
}

function fileNode(relativePath: string, rootIndex = 1): BackupLocalFileNode {
  return {
    fileKey: backupFileKeyOf(rootIndex, relativePath),
    rootIndex,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    kind: relativePath.endsWith('.mkv') ? 'video' : relativePath.endsWith('.jpg') ? 'image' : 'nfo',
    size: 4096,
    mtimeMs: T0 - 10_000,
    contentHash: `hash-${relativePath}`,
    hashTier: 'sample',
    availability: 'available',
  };
}

/** 一份「什么都带一点」的备份文档，够覆盖 apply 的五个写面（默认是第 1 个备份目录） */
function library(): BackupLocalLibrary {
  return libraryFor(1, DIR);
}

/**
 * 同一个形状挪到第 N 个备份目录：两根累加那条用例要拿它造第二个根的记录，
 * 便携键是按根序号算的，所以 `fileKey` / `workKey` 必须跟着序号走，不能复制粘贴字面量。
 */
function libraryFor(rootIndex: number, dir: string): BackupLocalLibrary {
  const video = `${dir}/ep01.mkv`;
  const poster = `${dir}/folder.jpg`;
  const nfo = `${dir}/tvshow.nfo`;
  const node = (rel: string) => fileNode(rel, rootIndex);
  const workNode: BackupLocalWorkNode = { workKey: backupWorkKeyOf(rootIndex, dir), rootIndex, dirPath: dir, title: dir };
  const parse: BackupLocalParseOverrideNode = {
    fileKey: node(video).fileKey,
    rootIndex,
    relativePath: video,
    name: 'ep01.mkv',
    revision: 1,
    patch: { season: 1, episode: 1 },
    confirmedAt: BACKUP_AT,
  };
  const posterNode: BackupLocalPosterOverrideNode = {
    fileKey: node(poster).fileKey,
    rootIndex,
    dirPath: dir,
    name: 'folder.jpg',
    revision: 1,
    pickedAt: BACKUP_AT,
  };
  const metadata: BackupLocalWorkMetadataNode = {
    workKey: workNode.workKey,
    rootIndex,
    dirPath: dir,
    year: 2006,
    mediaKind: 'series',
    provenance: { year: { source: 'nfo', confidence: 1, updatedAt: BACKUP_AT } },
    nfoPath: nfo,
    nfoFileKey: node(nfo).fileKey,
    nfoRevision: 1,
    builtAt: BACKUP_AT,
  };
  const progress: BackupLocalProgressNode = {
    fileKey: node(video).fileKey,
    rootIndex,
    showKey: `s:${dir}#1`,
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    positionSec: 900,
    durationSec: 2700,
    finished: false,
    availability: 'available',
    title: dir,
    rev: 4,
    updatedAt: BACKUP_AT,
  };
  const kv: BackupLocalKvNode[] = [
    {
      family: 'local-progress',
      workKey: workNode.workKey,
      episodeKey: '1:1',
      fileKey: parse.fileKey,
      rootIndex,
      value: { positionSec: 800, durationSec: 2700, updatedAt: BACKUP_AT },
    },
    {
      family: 'local-version-pref',
      workKey: workNode.workKey,
      episodeKey: '1:1',
      fileKey: parse.fileKey,
      rootIndex,
      value: null,
    },
    {
      family: 'subtitle-charset',
      workKey: null,
      episodeKey: null,
      fileKey: parse.fileKey,
      rootIndex,
      value: 'GBK',
    },
  ];
  return {
    scope: 'referenced',
    truncated: false,
    exportedAt: T0,
    roots: [{ rootIndex, displayName: dir, platform: 'android', pathDigest: 'abc', fileCount: 3, state: 'granted' }],
    files: [node(video), node(poster), node(nfo)],
    works: [workNode],
    parseOverrides: [parse],
    posterOverrides: [posterNode],
    workMetadata: [metadata],
    progress: [progress],
    kv,
    excludedRoots: [],
  };
}

/** 摊暂存行 → 绑根 → 匹配，返回可直接 apply 的会话（默认第 1 个备份目录） */
async function stagedMatchedRoot(rootIndex = 1, boundRootId = 'lr-apply', dir = DIR): Promise<void> {
  const { items } = buildRelinkItems(libraryFor(rootIndex, dir), SESSION, T0);
  await relinkItemRepo.saveMany(items);
  await kvRepo.set(KV_KEY_RELINK_SESSION, SESSION);
  expect(await bindRoot(SESSION, rootIndex, boundRootId)).toBeGreaterThan(0);
  await matchRoot(SESSION, rootIndex);
}

/** 本机会话里那五条正式行的主键（断言写没写、撤没撤都按它们查） */
const progressId = localFileVersionKeyOf(`e:${VIDEO}`);
const workId = localWorkIdOf('lr-apply', DIR);
const charsetKey = subtitleCharsetKeyOf(`e:${VIDEO}`);
const progressKey = localProgressKeyOf(workId, '1:1');
const versionPrefKey = localVersionPreferenceKeyOf(workId, '1:1');

async function progressRow(): Promise<PlaybackProgressRecord | null> {
  return playbackProgressRepo.get(progressId);
}

beforeEach(async () => {
  await resetAll();
  await localRootRepo.save(root());
  await localFileRepo.putBatch([entry(VIDEO), entry(POSTER), entry(NFO)]);
});

describe('写回正式表（BK-02 批次 C/D）', () => {
  it('五个写面各落一行，且都钉在本机新身份上', async () => {
    await stagedMatchedRoot();
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.fenced).toBe(false);
    expect(result).toMatchObject({ progress: 1, parseOverrides: 1, posterOverrides: 1, workMetadata: 1, kv: 3, keptNewer: 0 });

    const row = await progressRow();
    expect(row).toMatchObject({
      origin: 'local',
      fileId: `e:${VIDEO}`,
      rootId: 'lr-apply',
      positionSec: 900,
      availability: 'available',
      sessionId: `relink:${SESSION}`,
    });
    expect(row?.fileRevision).toBeTypeOf('number');

    const parse = await localParseOverrideRepo.get(`e:${VIDEO}`);
    // 路径/代次写本机当前值，不是备份里那份（钉在新身份上过期判定才对）
    expect(parse).toMatchObject({ rootId: 'lr-apply', relativePath: VIDEO, patch: { season: 1, episode: 1 } });

    const poster = await localPosterOverrideRepo.get(`e:${POSTER}`);
    expect(poster).toMatchObject({ fileId: `e:${POSTER}`, dirPath: DIR });

    const metadata = await workMetadataRepo.get(workId);
    expect(metadata).toMatchObject({
      workId,
      rootId: 'lr-apply',
      dirPath: DIR,
      year: 2006,
      nfoFileId: `e:${NFO}`,
      scanGeneration: 3,
      sourceRunId: `relink:${SESSION}`,
    });

    expect(await kvRepo.get(charsetKey)).toBe('GBK');
    expect(await kvRepo.get(progressKey)).toMatchObject({ fileId: `e:${VIDEO}`, positionSec: 800 });
    expect(await kvRepo.get(versionPrefKey)).toBe(`e:${VIDEO}`);
  });

  it('写成功的暂存行退场，配上但没写数据的文件/作品行留着（报告还要念）', async () => {
    await stagedMatchedRoot();
    const before = await loadSessionItems(SESSION);
    await applyRelinkRoot(SESSION, 1);
    const after = await loadSessionItems(SESSION);
    const gone = new Set(before.map((row) => row.id).filter((id) => !after.some((row) => row.id === id)));
    // 退场的正好是「根行 + 真写了数据的 7 行」：进度、确认、封面、元数据、kv 三族各一行
    expect(gone.size).toBe(8);
    // 只作证据的 file/work 两类行不退场：报告页还要靠它们解释「这条进度接在哪个文件上」
    const kept = after.filter((row) => !gone.has(row.id));
    expect(kept.filter((row) => row.kind === 'file')).toHaveLength(3);
    expect(kept.filter((row) => row.kind === 'work')).toHaveLength(1);
    expect(kept.some((row) => row.kind === 'progress')).toBe(false);
  });

  it('再 apply 一次报「没有该目录的记录」（根行随首批退场，写回天然幂等）', async () => {
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    await expect(applyRelinkRoot(SESSION, 1)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    expect((await progressRow())?.updatedAt).toBe(BACKUP_AT);
    expect((await progressRow())?.positionSec).toBe(900);
  });

  it('只绑根没匹配就想写回 → 拒绝（没有代次台账就没有闸门依据）', async () => {
    const { items } = buildRelinkItems(library(), SESSION, T0);
    await relinkItemRepo.saveMany(items);
    await kvRepo.set(KV_KEY_RELINK_SESSION, SESSION);
    await bindRoot(SESSION, 1, 'lr-apply');
    await expect(applyRelinkRoot(SESSION, 1)).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(await progressRow()).toBeNull();
  });
});

describe('事务原子性与代次闸门', () => {
  it('代次变了 → fenced，且一条正式表数据都没落、暂存行也没退场', async () => {
    await stagedMatchedRoot();
    const stale = await localRootRepo.get('lr-apply');
    await localRootRepo.save({ ...stale!, scanGeneration: 4, updatedAt: T0 + 1 });
    const before = await loadSessionItems(SESSION);
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.fenced).toBe(true);
    expect(result).toMatchObject({ progress: 0, parseOverrides: 0, kv: 0, workMetadata: 0, keptNewer: 0 });
    expect(await progressRow()).toBeNull();
    expect(await localParseOverrideRepo.get(`e:${VIDEO}`)).toBeNull();
    expect(await kvRepo.get(charsetKey)).toBeNull();
    expect(await loadApplyJournal(SESSION)).toBeNull();
    // 什么都没写，暂存行就必须原样留着，否则用户重跑一次连上一步都没了
    expect((await loadSessionItems(SESSION)).length).toBe(before.length);
  });

  it('中途抛错 → 前面已写的进度一起回滚（不留半批）', async () => {
    await stagedMatchedRoot();
    const spy = vi.spyOn(localParseOverrideRepo, 'save').mockRejectedValueOnce(new Error('磁盘写不下'));
    await expect(applyRelinkRoot(SESSION, 1)).rejects.toMatchObject({ code: 'E_DB' });
    spy.mockRestore();
    expect(await progressRow()).toBeNull();
    expect(await localPosterOverrideRepo.get(`e:${POSTER}`)).toBeNull();
    expect(await kvRepo.get(charsetKey)).toBeNull();
    expect(await loadApplyJournal(SESSION)).toBeNull();
    // 事务回滚之后暂存行也还在（退场和写入同批）
    expect((await loadSessionItems(SESSION)).some((row) => row.kind === 'progress')).toBe(true);
  });
});

describe('新者胜（决策 V2）', () => {
  it('本机进度更新时留着本机的，且那条暂存行不退场', async () => {
    await playbackProgressRepo.saveMany([
      {
        ...(await baseProgressRow()),
        positionSec: 2000,
        updatedAt: T0 + 5_000,
        rev: 9,
      },
    ]);
    await stagedMatchedRoot();
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.keptNewer).toBe(1);
    expect(result.progress).toBe(0);
    expect((await progressRow())?.positionSec).toBe(2000);
    const staged = await loadSessionItems(SESSION);
    const progressStaged = staged.find((row) => row.kind === 'progress');
    expect(progressStaged?.match).toBe('matched');
    expect(progressStaged?.fileId).toBe(`e:${VIDEO}`);
  });

  it('本机确认记录更新时不覆盖；元数据同理由 builtAt 判', async () => {
    await localParseOverrideRepo.save({
      fileId: `e:${VIDEO}`,
      rootId: 'lr-apply',
      relativePath: VIDEO,
      name: 'ep01.mkv',
      revision: 1,
      patch: { season: 2, episode: 7 },
      confirmedAt: T0 + 1,
    });
    await workMetadataRepo.replaceRoot('lr-apply', [
      {
        workId,
        rootId: 'lr-apply',
        dirPath: DIR,
        year: 2007,
        provenance: {},
        nfoPath: NFO,
        nfoFileId: `e:${NFO}`,
        nfoRevision: 1,
        builtAt: T0 + 1,
        sourceRunId: 'run1',
        scanGeneration: 3,
      },
    ]);
    await stagedMatchedRoot();
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.keptNewer).toBe(2);
    expect(result.parseOverrides).toBe(0);
    expect(result.workMetadata).toBe(0);
    expect((await localParseOverrideRepo.get(`e:${VIDEO}`))?.patch).toEqual({ season: 2, episode: 7 });
    expect((await workMetadataRepo.get(workId))?.year).toBe(2007);
  });

  it('字幕偏好没有可比时间戳：本机已有值就不动（这一台机器的人耳调校优先）', async () => {
    await kvRepo.set(charsetKey, 'UTF-8');
    await stagedMatchedRoot();
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.keptNewer).toBe(1);
    expect(await kvRepo.get(charsetKey)).toBe('UTF-8');
  });
});

describe('可用性标记与撤销（决策 U4/U8）', () => {
  it('写回成功后整根的 missing 标记翻回 available', async () => {
    await playbackProgressRepo.saveMany([{ ...(await baseProgressRow()), id: 'other-row', fileId: 'f:别的', availability: 'missing' }]);
    expect(await playbackProgressRepo.countMissingByRoot('lr-apply')).toBe(1);
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    expect(await playbackProgressRepo.countMissingByRoot('lr-apply')).toBe(0);
  });

  it('撤销按 journal 精确删：本机原本没有的五面都退干净', async () => {
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    const journal = await loadApplyJournal(SESSION);
    expect(journal).toMatchObject({ sessionId: SESSION });
    expect(journal?.counts).toMatchObject({ progress: 1, parseOverride: 1, posterOverride: 1, workMetadata: 1, kv: 3 });
    // `prev: null` = 这批真的新建，撤销才允许删（有原值的那支见下面几条）
    expect(journal?.progress).toEqual([{ id: progressId, prev: null }]);
    const undone = await undoRelinkApply(SESSION);
    expect(undone?.progress.map((entry) => entry.id)).toEqual([progressId]);
    expect(await progressRow()).toBeNull();
    expect(await localParseOverrideRepo.get(`e:${VIDEO}`)).toBeNull();
    expect(await localPosterOverrideRepo.get(`e:${POSTER}`)).toBeNull();
    expect(await workMetadataRepo.get(workId)).toBeNull();
    expect(await kvRepo.get(charsetKey)).toBeNull();
    expect(await kvRepo.get(progressKey)).toBeNull();
    expect(await kvRepo.get(versionPrefKey)).toBeNull();
    // 撤完不留旧账：第二次撤销必须是空操作而不是又删一遍
    expect(await undoRelinkApply(SESSION)).toBeNull();
    expect(await kvRepo.get(relinkJournalKeyOf(SESSION))).toBeNull();
  });

  it('撤销不碰别的根：同 workId 之外那条本机进度还在', async () => {
    await playbackProgressRepo.saveMany([{ ...(await baseProgressRow()), id: 'keep-me', fileId: 'f:无关', positionSec: 42 }]);
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    await undoRelinkApply(SESSION);
    expect((await playbackProgressRepo.get('keep-me'))?.positionSec).toBe(42);
  });

  it('本机原有那一行撤销后放回原值，不是被删掉（12-10 模拟器实测的丢数据分支）', async () => {
    // 本机这条更旧 → 新者胜让位给备份，apply 是覆盖而不是新建。撤销若按主键删，
    // 用户自己看过的进度就凭空少一条（当时进度表 86 → 85），所以这里钉的是「放回原值」
    await playbackProgressRepo.saveMany([{ ...(await baseProgressRow()), positionSec: 10, updatedAt: T0 - 9_000_000 }]);
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    expect((await progressRow())?.positionSec).toBe(900);
    const journal = await loadApplyJournal(SESSION);
    expect(journal?.progress[0]?.prev).toMatchObject({ positionSec: 10, rev: 1 });
    await undoRelinkApply(SESSION);
    expect(await progressRow()).toMatchObject({
      positionSec: 10,
      rev: 1,
      sessionId: 'dev',
      fileRevision: 1,
      updatedAt: T0 - 9_000_000,
    });
  });

  it('确认/元数据/kv 三面同样放回原值；封面按目录恢复成 apply 前那一张', async () => {
    await localParseOverrideRepo.save({
      fileId: `e:${VIDEO}`,
      rootId: 'lr-apply',
      relativePath: VIDEO,
      name: 'ep01.mkv',
      revision: 1,
      patch: { season: 2, episode: 7 },
      confirmedAt: T0 - 9_000_000,
    });
    await workMetadataRepo.replaceRoot('lr-apply', [
      {
        workId,
        rootId: 'lr-apply',
        dirPath: DIR,
        year: 2007,
        provenance: {},
        nfoPath: NFO,
        nfoFileId: `e:${NFO}`,
        nfoRevision: 1,
        builtAt: T0 - 9_000_000,
        sourceRunId: 'run1',
        scanGeneration: 3,
      },
    ]);
    await kvRepo.set(progressKey, { positionSec: 5, durationSec: 2700, fileId: 'f:别的', updatedAt: T0 - 9_000_000 });
    await kvRepo.set(versionPrefKey, 'f:别的');
    // 同目录的本机旧封面：apply 换掉它，撤销要把这一张放回来且只剩它（MD-03 一个目录一条）
    const priorPoster = entry('士兵突击/旧封面.jpg');
    await localFileRepo.putBatch([priorPoster]);
    await localPosterOverrideRepo.replaceForDir({
      fileId: priorPoster.id,
      rootId: 'lr-apply',
      dirPath: DIR,
      name: priorPoster.name,
      revision: 1,
      pickedAt: T0 - 9_000_000,
    });

    await stagedMatchedRoot();
    const result = await applyRelinkRoot(SESSION, 1);
    expect(result.keptNewer).toBe(0);
    expect((await localParseOverrideRepo.get(`e:${VIDEO}`))?.patch).toEqual({ season: 1, episode: 1 });
    expect((await workMetadataRepo.get(workId))?.year).toBe(2006);
    expect(await kvRepo.get(progressKey)).toMatchObject({ positionSec: 800 });
    expect((await localPosterOverrideRepo.listByRoot('lr-apply')).map((row) => row.fileId)).toEqual([`e:${POSTER}`]);

    await undoRelinkApply(SESSION);
    expect((await localParseOverrideRepo.get(`e:${VIDEO}`))?.patch).toEqual({ season: 2, episode: 7 });
    expect(await workMetadataRepo.get(workId)).toMatchObject({ year: 2007, sourceRunId: 'run1' });
    expect(await kvRepo.get(progressKey)).toMatchObject({ positionSec: 5, fileId: 'f:别的' });
    expect(await kvRepo.get(versionPrefKey)).toBe('f:别的');
    // 备份那张撤掉，本机旧的那张放回：一张都不多留
    expect(await localPosterOverrideRepo.get(`e:${POSTER}`)).toBeNull();
    const posters = await localPosterOverrideRepo.listByRoot('lr-apply');
    expect(posters.map((row) => row.fileId)).toEqual([priorPoster.id]);
    expect(posters[0]?.pickedAt).toBe(T0 - 9_000_000);
  });

  it('撤销把消费掉的暂存行放回报告，且能直接再写回一次（不是单向门）', async () => {
    await stagedMatchedRoot();
    const before = await loadSessionItems(SESSION);
    await applyRelinkRoot(SESSION, 1);
    expect((await loadSessionItems(SESSION)).length).toBeLessThan(before.length);

    await undoRelinkApply(SESSION);
    const restored = await loadSessionItems(SESSION);
    expect(restored.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
    // 放回来的行带着匹配结论：撤销不该把用户已经做过的绑定与匹配一起清掉
    expect(restored.find((row) => row.kind === 'progress')?.match).toBe('matched');

    const again = await applyRelinkRoot(SESSION, 1);
    expect(again.progress).toBe(1);
    expect((await progressRow())?.positionSec).toBe(900);
  });

  it('同会话写回两个根：留痕按会话累加，撤销把两个根一起退掉（决策 U8）', async () => {
    await stagedMatchedRoot();
    // 界面上「逐根写回」是允许的：后一个根的留痕不许整份盖掉前一个根，否则撤销只退得掉最后一个
    const dir2 = '第二目录';
    const video2 = `${dir2}/ep01.mkv`;
    await localRootRepo.save(root({ id: 'lr-apply-2', displayName: dir2 }));
    await localFileRepo.putBatch([entry(video2, { id: `e2:${video2}`, rootId: 'lr-apply-2' })]);
    await stagedMatchedRoot(2, 'lr-apply-2', dir2);

    await applyRelinkRoot(SESSION, 1);
    await applyRelinkRoot(SESSION, 2);
    const journal = await loadApplyJournal(SESSION);
    expect(journal?.progress.map((entry) => entry.id).sort()).toEqual(
      [progressId, localFileVersionKeyOf(`e2:${video2}`)].sort(),
    );
    expect(journal?.counts.progress).toBe(2);
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(`e2:${video2}`))).not.toBeNull();

    await undoRelinkApply(SESSION);
    expect(await progressRow()).toBeNull();
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(`e2:${video2}`))).toBeNull();
    // 两个根的暂存行都回来了
    const staged = await loadSessionItems(SESSION);
    expect(staged.filter((row) => row.kind === 'progress').map((row) => row.rootIndex).sort()).toEqual([1, 2]);
  });
});

describe('会话收尾', () => {
  it('放弃会话清掉暂存行与指针，正式表一条都不动', async () => {
    await stagedMatchedRoot();
    await applyRelinkRoot(SESSION, 1);
    const written = await progressRow();
    expect(await discardRelinkSession(SESSION)).toBeGreaterThan(0);
    expect(await loadSessionItems(SESSION)).toEqual([]);
    expect(await kvRepo.get(KV_KEY_RELINK_SESSION)).toBeNull();
    // 留痕跟着一起清：暂存表都没了还留着它，等于给已放弃那批留一个能塞回正式表的口子
    expect(await kvRepo.get(relinkJournalKeyOf(SESSION))).toBeNull();
    expect((await progressRow())?.positionSec).toBe(written?.positionSec);
  });
});

/** 一条本机进度夹具：撤销/新者胜两支都要在它上面改格子 */
async function baseProgressRow(): Promise<PlaybackProgressRecord> {
  return {
    id: progressId,
    origin: 'local',
    showKey: 's:士兵突击#1',
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId: `e:${VIDEO}`,
    fileRevision: 1,
    rootId: 'lr-apply',
    positionSec: 100,
    durationSec: 2700,
    finished: false,
    availability: 'available',
    rev: 1,
    sessionId: 'dev',
    title: '士兵突击',
    createdAt: T0 - 1000,
    updatedAt: T0 - 1000,
  };
}
