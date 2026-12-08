import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkProjectionService, __resetLocalWorkProjection } from '@/services/localWorkProjectionService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { newId, stableId } from '@/shared/id';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v11（HM-02B 本地作品投影）升级链路。
 *
 * `localWorks` 是 `localFiles` 的派生投影，所以用例的重心是三件事：
 * ① 升级只加表，既有表一行不少（投影行数量级 = 目录数，丢行是小事，丢索引条目是大事）；
 * ② **迁移不回填**——升级当场既没有轮次也没有代次，凭空造一批「作品」就是把猜的当真的；
 * ③ 不进备份（决策 U2 的口径从 v9 延续过来）：可整根重建的设备本地数据，搬到别的设备
 *    只会搬出一份过期的片库假象（`workId` 的目录语义按决策 X1 保持不变，用户数据另有 v12 表）。
 */

/** 老客户端（v10）的升级回调：跑完全部 v10 逻辑后抹掉 v11 才有的 store */
function upgradeToV10(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 10);
}

async function openAsV10(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 10, { upgrade: upgradeToV10 });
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

function entry(rootId: string, relativePath: string): LocalFileEntry {
  return {
    id: newId(),
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: (relativePath.split('.').pop() ?? '').toLowerCase(),
    kind: 'video',
    documentId: `doc:${relativePath}`,
    mimeType: 'video/mp4',
    size: 1_024,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'run-1',
  };
}

beforeEach(async () => {
  // 这里刻意不用 `resetAll()`：本文件要自己控制开库版本号，
  // 而 helpers 的装配会把连接停在 `DB_VERSION`，v10 那几步就白跑了
  await deleteDatabase();
  resetDbConnection();
  __resetLocalWorkProjection();
});

describe('DB v11：localWorks（本地作品投影）', () => {
  it('v10 老库升到 v11：新表就位，既有表一行不少', async () => {
    const db10 = await openAsV10();
    const root = seedRoot();
    await db10.put(STORE_NAMES.localRoots, root);
    await db10.put(STORE_NAMES.localFiles, entry(root.id, 'a/x.mp4'));
    await db10.put(STORE_NAMES.localFiles, entry(root.id, 'a/y.mp4'));
    await db10.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db10.objectStoreNames.contains(STORE_NAMES.localWorks)).toBe(false);
    db10.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['localWorks', 'localFiles', 'localRoots', 'kv'], 'readonly');
        const works = tx.objectStore(STORE_NAMES.localWorks);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasWorks: db.objectStoreNames.contains(STORE_NAMES.localWorks),
          worksKeyPath: works.keyPath,
          worksIndexes: [...works.indexNames],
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

    expect(shape.hasWorks).toBe(true);
    expect(shape.worksKeyPath).toBe('workId');
    expect(shape.worksIndexes).toEqual(['by-root']);
    expect(shape.filesCount).toBe(2);
    expect(shape.rootsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有索引条目，升完投影仍是空表（等一轮干净扫描自己建）', async () => {
    const db10 = await openAsV10();
    const root = seedRoot();
    await db10.put(STORE_NAMES.localRoots, root);
    for (const p of ['a/x.mp4', 'a/y.mp4', 'b/z.mp4']) {
      await db10.put(STORE_NAMES.localFiles, entry(root.id, p));
    }
    db10.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await localWorksRepo.count()).toBe(0);
    expect(await localWorksRepo.countByRoot(root.id)).toBe(0);
    // 「最近一次重建时刻」在空表上回 0，界面据此说「从未重建」而不是 1970 年
    expect(await localWorksRepo.maxBuiltAt()).toBe(0);
  });

  it('升级后的库直接可读写投影，且按根隔离', async () => {
    const db10 = await openAsV10();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await db10.put(STORE_NAMES.localRoots, rootA);
    await db10.put(STORE_NAMES.localRoots, rootB);
    db10.close();
    await tick();
    resetDbConnection();

    await getDb();
    const builtAt = 1_700_000_100_000;
    await localWorksRepo.replaceRoot(rootA.id, [
      {
        workId: stableId('lw', rootA.id, 'a'),
        rootId: rootA.id,
        dirPath: 'a',
        title: 'a',
        fileCount: 2,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 2,
        lastScannedAt: 100,
        sourceRunId: 'run-1',
        scanGeneration: 1,
        builtAt,
      },
    ]);
    expect(await localWorksRepo.countByRoot(rootA.id)).toBe(1);
    expect(await localWorksRepo.countByRoot(rootB.id)).toBe(0);
    expect(await localWorksRepo.maxBuiltAt()).toBe(builtAt);
    expect(await localWorksRepo.hasAnyFor(rootA.id)).toBe(true);
    expect(await localWorksRepo.hasAnyFor(rootB.id)).toBe(false);
  });

  it('v11 升版本了，备份没为投影开域：投影不进备份文件', async () => {
    // 精确的当前版本由最新那一版的迁移用例钉；这里只钉「至少到 11」，
    // 免得将来每升一次版本都要回来改这句与本批结论无关的断言（同 dbMigrationV5 的写法）
    expect(DB_VERSION).toBeGreaterThanOrEqual(11);
    // 备份文件格式版本与 DB 版本是两件事，本代只钉「不低于 5」：v15 为在线进度开过一次备份域，
    // 但那时加的是 `playbackProgress`，投影/索引这些派生表至今仍然不进备份
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);

    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    await localWorksRepo.replaceRoot(root.id, [
      {
        workId: stableId('lw', root.id, ''),
        rootId: root.id,
        dirPath: '',
        title: root.displayName,
        fileCount: 1,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 1,
        lastScannedAt: 100,
        sourceRunId: 'run-1',
        scanGeneration: 1,
        builtAt: 1_700_000_100_000,
      },
    ]);

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    expect(Object.keys(payload)).not.toContain('localWorks');
    expect(Object.keys(payload)).not.toContain('localFiles');
    expect(Object.keys(payload)).not.toContain('localRoots');
  });

  it('冷启动补建入口在投影服务上：已扫过但没投影的根会被排队（不静默跳过）', async () => {
    // 这条同时钉住「迁移不回填」的下游：迁移留下的空表由服务层补，而不是由迁移造
    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    await localFileRepo.putBatch([entry(root.id, 'a/x.mp4')]);
    await scanRunRepo.save({
      id: 'run-1',
      rootId: root.id,
      generation: 1,
      state: 'completed',
      trigger: 'manual',
      cursor: { pendingDirs: [], offset: null },
      stats: { seen: 1, written: 1, skippedByExt: 0, dirs: 1, failedDirs: 0, skippedByDepth: 0 },
      currentDir: null,
      startedAt: 100,
      updatedAt: 100,
      finishedAt: 100,
      errorCode: null,
      errorMessage: null,
    });
    expect(await localWorksRepo.count()).toBe(0);

    await localWorkProjectionService.ensureForKnownRoots();
    expect(await localWorksRepo.countByRoot(root.id)).toBe(1);
    expect(localWorkProjectionService.stateOf(root.id)?.state).toBe('ready');
  });
});
