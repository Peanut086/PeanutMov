import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { historyRepo } from '@/db/repositories/historyRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { newId } from '@/shared/id';
import type {
  HistoryRecord,
  LocalFileEntry,
  LocalParseOverride,
  LocalPosterOverride,
  LocalRootRecord,
  LocalWorkMetadata,
  PlaybackProgressRecord,
} from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v15（PL-02 逐集逐文件版本续播）升级链路。
 *
 * 这张表与 v11/v14 相反——它存的是**用户看过多少**，不是可重算的派生数据，所以本代多钉一件事：
 * ① 升级只加表，既有表一行不少，尤其 v12/v13 那两处用户指定和 v14 的元数据必须原样活着；
 * ② **迁移不回填**——回填要从 `history` 反推版本键，而 `history` 每剧只有一行、按
 *    `sourceId:mediaId` 存，反推出来的「版本」是猜的；补建是批次 E 的独立动作，有自己的闸门；
 * ③ 主键是**版本键**（决策 U1：`local:` / `dl:` / `web:` 三族），不是文档里的四元组；
 * ④ 备份只带 `origin === 'web'` 的行（决策 V4）：本地与下载的版本键分别是随机 `fileId`
 *    和设备上的任务 id，搬到别的设备指不到任何文件，只有在线那族跨设备可重放。
 *
 * 第 ④ 条是 v11~v14 的例外（那几代都是「整表不进备份」），所以本代同时钉「web 进」与
 * 「local/dl 不进」——只钉一边，将来有人把整表搬进备份就检测不出来。
 */

/** 老客户端（v14）的升级回调：跑完全部 v14 逻辑后抹掉 v15 才有的 store */
function upgradeToV14(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 14);
}

async function openAsV14(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 14, { upgrade: upgradeToV14 });
}

function seedRoot(id = localRootIdOf('local-fs:primary:Movies')): LocalRootRecord {
  return {
    id,
    platform: 'android',
    uri: 'local-fs:primary:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 10,
    lastScanAt: 20,
    addedAt: 10,
    updatedAt: 20,
    handle: null,
    activeScanId: 'run-1',
    scanGeneration: 1,
  };
}

function entry(rootId: string, relativePath: string, kind: LocalFileEntry['kind'] = 'video'): LocalFileEntry {
  return {
    id: newId(),
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: (relativePath.split('.').pop() ?? '').toLowerCase(),
    kind,
    documentId: `doc:${relativePath}`,
    mimeType: kind === 'video' ? 'video/mp4' : null,
    size: 1_024,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'run-1',
  };
}

function overrideRow(rootId: string, fileId: string, relativePath: string): LocalParseOverride {
  return {
    fileId,
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    revision: 1,
    patch: { year: 1997 },
    confirmedAt: 1_500,
  };
}

function posterRow(rootId: string, fileId: string, dirPath: string): LocalPosterOverride {
  return {
    fileId,
    rootId,
    dirPath,
    name: `${dirPath}/poster.jpg`,
    revision: 1,
    pickedAt: 1_600,
  };
}

function metaRow(rootId: string, dirPath: string): LocalWorkMetadata {
  const at = 2_000;
  return {
    workId: localWorkIdOf(rootId, dirPath),
    rootId,
    dirPath,
    nfoPath: `${dirPath}/movie.nfo`,
    nfoFileId: `lf:${rootId}:${dirPath}`,
    nfoRevision: 1,
    provenance: { year: { source: 'nfo', confidence: 1, updatedAt: at } },
    year: 1997,
    builtAt: at,
    sourceRunId: 'run-1',
    scanGeneration: 1,
  };
}

function historyRow(sourceId: string, mediaId: string, episodeNumber: number): HistoryRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:line-1:${episodeNumber}`,
    episodeNumber,
    title: '士兵突击',
    posterUrl: null,
    positionSec: episodeNumber * 60,
    durationSec: 2_700,
    progress: 0.5,
    finished: false,
    totalEpisodes: 30,
    createdAt: 1_000,
    updatedAt: 1_000 + episodeNumber,
  };
}

/** 一行进度。版本键由调用方给（迁移层不关心键怎么算，那是服务层的口径） */
function progressRow(
  id: string,
  origin: PlaybackProgressRecord['origin'],
  overrides: Partial<PlaybackProgressRecord> = {},
): PlaybackProgressRecord {
  return {
    id,
    origin,
    showKey: '士兵突击',
    season: null,
    episodeNumber: 3,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId: null,
    fileRevision: null,
    rootId: '',
    positionSec: 120,
    durationSec: 2_700,
    finished: false,
    rev: 0,
    sessionId: 'session-a',
    title: '士兵突击',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

beforeEach(async () => {
  // 同 v11~v14 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v15：playbackProgress（逐集逐文件版本进度）', () => {
  it('v14 老库升到 v15：新表就位，既有表一行不少（用户指定与元数据都活着）', async () => {
    const db14 = await openAsV14();
    const root = seedRoot();
    const video = entry(root.id, 'a/x.mp4');
    const poster = entry(root.id, 'a/poster.jpg', 'image');
    await db14.put(STORE_NAMES.localRoots, root);
    await db14.put(STORE_NAMES.localFiles, video);
    await db14.put(STORE_NAMES.localFiles, poster);
    await db14.put(STORE_NAMES.localParseOverrides, overrideRow(root.id, video.id, 'a/x.mp4'));
    await db14.put(STORE_NAMES.localPosterOverrides, posterRow(root.id, poster.id, 'a'));
    await db14.put(STORE_NAMES.workMetadata, metaRow(root.id, 'a'));
    await db14.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db14.objectStoreNames.contains(STORE_NAMES.playbackProgress)).toBe(false);
    db14.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(
          [
            'playbackProgress',
            'localParseOverrides',
            'localPosterOverrides',
            'workMetadata',
            'localFiles',
            'localRoots',
            'kv',
          ],
          'readonly',
        );
        const store = tx.objectStore(STORE_NAMES.playbackProgress);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasProgress: db.objectStoreNames.contains(STORE_NAMES.playbackProgress),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          overridesCount: await tx.objectStore(STORE_NAMES.localParseOverrides).count(),
          postersCount: await tx.objectStore(STORE_NAMES.localPosterOverrides).count(),
          metaCount: await tx.objectStore(STORE_NAMES.workMetadata).count(),
          filesCount: await tx.objectStore(STORE_NAMES.localFiles).count(),
          rootsCount: await tx.objectStore(STORE_NAMES.localRoots).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 上一代（v15）只钉「至少到 15」：最新一代的精确断言在 v16 那份用例里
    expect(DB_VERSION).toBeGreaterThanOrEqual(15);
    expect(shape.hasProgress).toBe(true);
    // 主键是版本键（决策 U1），不是文档里的 workId 四元组
    expect(shape.keyPath).toBe('id');
    // 三个索引各有消费面（同集回退 / 超限淘汰 / purgeRoot 清账），没有预留位
    expect(shape.indexes.sort()).toEqual(['by-root', 'by-show-episode', 'by-updated']);
    expect(shape.overridesCount).toBe(1);
    expect(shape.postersCount).toBe(1);
    expect(shape.metaCount).toBe(1);
    expect(shape.filesCount).toBe(2);
    expect(shape.rootsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有 history 行，升完进度表仍是空的（补建是批次 E 的独立动作）', async () => {
    const db14 = await openAsV14();
    const root = seedRoot();
    await db14.put(STORE_NAMES.localRoots, root);
    for (const p of ['a/x.mp4', 'a/movie.nfo']) {
      await db14.put(STORE_NAMES.localFiles, entry(root.id, p, p.endsWith('.nfo') ? 'nfo' : 'video'));
    }
    await db14.put(STORE_NAMES.history, historyRow('demo', 'm1', 7));
    await db14.put(STORE_NAMES.history, historyRow('demo', 'm2', 3));
    db14.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    // 钉「升到当前代」而不是字面 15：本代之后 DB_VERSION 还会走（v16 起就是 16）
    expect(db.version).toBe(DB_VERSION);
    expect(await playbackProgressRepo.count()).toBe(0);
    // 老库的历史一行不少：进度表是「另起一表并行写」，不是把 history 改造掉
    expect(await historyRepo.count()).toBe(2);
    expect(await localFileRepo.countByRoot(root.id)).toBe(2);
  });

  it('升级后的库直接能写进度：同版本键覆盖、同集取候选、按根清账互不越界', async () => {
    const db14 = await openAsV14();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await db14.put(STORE_NAMES.localRoots, rootA);
    await db14.put(STORE_NAMES.localRoots, rootB);
    db14.close();
    await tick();
    resetDbConnection();

    await getDb();
    expect(await playbackProgressRepo.putGuarded(progressRow('local:f1', 'local', { rootId: rootA.id }), 1_000)).toBe('created');
    // 同一版本键再写是覆盖而不是加行——「一行 = 一个版本」是本表的不变量
    expect(await playbackProgressRepo.putGuarded(progressRow('local:f1', 'local', { rootId: rootA.id, positionSec: 300 }), 2_000)).toBe('updated');
    expect((await playbackProgressRepo.get('local:f1'))?.positionSec).toBe(300);
    expect(await playbackProgressRepo.count()).toBe(1);

    // 同集候选按 updatedAt 倒序，且只收同 `[showKey, episodeNumber]` 的行
    await playbackProgressRepo.putGuarded(progressRow('dl:t1', 'download', { positionSec: 60, updatedAt: 3_000 }), 3_000);
    await playbackProgressRepo.putGuarded(progressRow('web:s1:m1:e1', 'web', { episodeNumber: 4, updatedAt: 4_000 }), 4_000);
    expect((await playbackProgressRepo.listByEpisode('士兵突击', 3)).map((r) => r.id)).toEqual(['dl:t1', 'local:f1']);

    // 按根隔离：本地行跟着自己的根走，非本地行（rootId 为空串）不受影响
    expect(await playbackProgressRepo.deleteByRoot(rootA.id)).toBe(1);
    expect(await playbackProgressRepo.get('dl:t1')).not.toBeNull();
    expect(await playbackProgressRepo.deleteByRoot(rootB.id)).toBe(0);
  });

  it('备份只带在线那族进度：本地与下载的版本键跨设备无意义', async () => {
    // 本代是四代里第一个「部分进备份」的表，所以两侧都要钉
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);

    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    const video = entry(root.id, 'a/x.mp4');
    await localFileRepo.putBatch([video]);
    await playbackProgressRepo.saveMany([
      progressRow('local:f1', 'local', { rootId: root.id, fileId: video.id }),
      progressRow('dl:t1', 'download', { taskId: 't1' }),
      progressRow('web:demo:m1:e1', 'web', { sourceId: 'demo', mediaId: 'm1', episodeId: 'e1' }),
    ]);

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    const exported = payload['playbackProgress'] as PlaybackProgressRecord[] | undefined;
    expect(exported?.map((r) => r.id)).toEqual(['web:demo:m1:e1']);
    // 派生表照旧不进备份
    expect(Object.keys(payload)).not.toContain('localWorks');
    expect(Object.keys(payload)).not.toContain('localFiles');
  });

  it('装过 v15 的设备开回 v14 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);

    // idb 抛的是 `DOMException`（`name: 'VersionError'`），不是字符串——`db/index.ts` 把它翻成
    // `E_VERSION_UNSUPPORTED` 并刻意不删库，所以降级只能靠清应用数据
    const error = await openDB(DB_NAME, 14, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
