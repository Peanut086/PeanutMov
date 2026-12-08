import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { __resetLocalWorkProjection } from '@/services/localWorkProjectionService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { newId, stableId } from '@/shared/id';
import type { LocalFileEntry, LocalParseOverride, LocalRootRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v12（MD-01 用户确认）升级链路。
 *
 * `localParseOverrides` 存的是**用户说过的话**，不是派生数据，所以这里钉的四件事与 v11 那张
 * 正好互补：
 * ① 升级只加表，既有表一行不少（`localFiles` 少一条就是少一个文件，`localWorks` 少一行只是少一次投影）；
 * ② **迁移不回填**——versionchange 窗口里没有可确认的对象，回填等于替用户承认他没认过的东西；
 * ③ 主键是 `fileId` 而不是 `workId`（决策 X4）：升级后的库直接能写确认，且按根隔离得清；
 * ④ 不进备份：`fileId` 由 `newId()` 随机生成，换机重扫必然换值，搬过去的确认指不到任何文件。
 *
 * 第 ④ 条的代价（换机后手工修正会丢）是方案里写明的已知欠账，这里只钉「确实没进备份文件」这个事实。
 */

/** 老客户端（v11）的升级回调：跑完全部 v11 逻辑后抹掉 v12 才有的 store */
function upgradeToV11(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 11);
}

async function openAsV11(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 11, { upgrade: upgradeToV11 });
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

function overrideOf(row: LocalFileEntry, patch: LocalParseOverride['patch']): LocalParseOverride {
  return {
    fileId: row.id,
    rootId: row.rootId,
    relativePath: row.relativePath,
    name: row.name,
    revision: 1,
    patch,
    confirmedAt: 1_700_000_200_000,
  };
}

beforeEach(async () => {
  // 同 v11 那份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`，v11 那几步白跑
  await deleteDatabase();
  resetDbConnection();
  __resetLocalWorkProjection();
});

describe('DB v12：localParseOverrides（识别结果的用户确认）', () => {
  it('v11 老库升到 v12：新表就位，既有表一行不少', async () => {
    const db11 = await openAsV11();
    const root = seedRoot();
    const video = entry(root.id, '沙丘/Dune.2021.mkv');
    await db11.put(STORE_NAMES.localRoots, root);
    await db11.put(STORE_NAMES.localFiles, video);
    await db11.put(STORE_NAMES.localWorks, {
      workId: stableId('lw', root.id, '沙丘'),
      rootId: root.id,
      dirPath: '沙丘',
      title: '沙丘',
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
    });
    await db11.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db11.objectStoreNames.contains(STORE_NAMES.localParseOverrides)).toBe(false);
    db11.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(
          ['localParseOverrides', 'localFiles', 'localWorks', 'localRoots', 'kv'],
          'readonly',
        );
        const overrides = tx.objectStore(STORE_NAMES.localParseOverrides);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasOverrides: db.objectStoreNames.contains(STORE_NAMES.localParseOverrides),
          overridesKeyPath: overrides.keyPath,
          overridesIndexes: [...overrides.indexNames],
          filesCount: await tx.objectStore(STORE_NAMES.localFiles).count(),
          worksCount: await tx.objectStore(STORE_NAMES.localWorks).count(),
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

    expect(shape.hasOverrides).toBe(true);
    // 主键是 `fileId` 不是 `workId`（决策 X4）：确认钉在文件身份上，投影整根重写也冲不掉
    expect(shape.overridesKeyPath).toBe('fileId');
    // 只建 `by-root`：预载与移除根都靠它，多余的索引是升级后删不掉的成本（同 v11 取舍）
    expect(shape.overridesIndexes).toEqual(['by-root']);
    expect(shape.filesCount).toBe(1);
    expect(shape.worksCount).toBe(1);
    expect(shape.rootsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有索引条目与投影，升完确认表仍是空的（确认只能由用户点出来）', async () => {
    const db11 = await openAsV11();
    const root = seedRoot();
    await db11.put(STORE_NAMES.localRoots, root);
    for (const p of ['沙丘/Dune.2021.mkv', '沙丘/花絮.mp4', '别的/片.mp4']) {
      await db11.put(STORE_NAMES.localFiles, entry(root.id, p));
    }
    db11.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await localParseOverrideRepo.listByRoot(root.id)).toEqual([]);
    // 老库的条目都还在：确认表是加出来的，不是把别的表改造成出来的
    expect((await localFileRepo.listByRoot(root.id)).length).toBeGreaterThan(0);
  });

  it('升级后的库直接能写确认，读取按根与按目录各归各', async () => {
    const db11 = await openAsV11();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await db11.put(STORE_NAMES.localRoots, rootA);
    await db11.put(STORE_NAMES.localRoots, rootB);
    db11.close();
    await tick();
    resetDbConnection();

    await getDb();
    const aRow = entry(rootA.id, '沙丘/Dune.2021.mkv');
    const bRow = entry(rootB.id, '沙丘/Dune.2019.mkv');
    await localFileRepo.putBatch([aRow, bRow]);
    await localParseOverrideRepo.save(overrideOf(aRow, { year: 1994 }));

    expect((await localParseOverrideRepo.get(aRow.id))?.patch.year).toBe(1994);
    expect((await localParseOverrideRepo.mapByRoot(rootA.id)).size).toBe(1);
    expect(await localParseOverrideRepo.listByRoot(rootB.id)).toEqual([]);
    expect((await localParseOverrideRepo.listByDir(rootA.id, '沙丘')).map((r) => r.fileId)).toEqual([aRow.id]);
    expect(await localParseOverrideRepo.listByDir(rootA.id, '别的目录')).toEqual([]);
  });

  it('v12 升版本了，备份没为确认开域：确认不进备份文件', async () => {
    // 本代只钉「至少升到 12」：整库当前版本归最新那一代的迁移用例钉死，否则每加一代表
    // 就得回来改一句与本批结论无关的旧断言（同 dbMigrationV11 的写法）
    expect(DB_VERSION).toBeGreaterThanOrEqual(12);
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);

    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    const video = entry(root.id, '沙丘/Dune.2021.mkv');
    await localFileRepo.putBatch([video]);
    await localParseOverrideRepo.save(overrideOf(video, { year: 1994 }));

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    // 确认按随机 `fileId` 存，搬到别的设备指不到任何文件——所以它和投影一样不进备份
    expect(Object.keys(payload)).not.toContain('localParseOverrides');
    expect(Object.keys(payload)).not.toContain('localWorks');
    expect(Object.keys(payload)).not.toContain('localFiles');
  });

  it('装过 v12 的设备开回 v11 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);

    // idb 抛的是 `DOMException`（`name: 'VersionError'`），不是字符串——`db/index.ts` 把它翻成
    // `E_VERSION_UNSUPPORTED` 并刻意不删库，所以降级只能靠清应用数据
    const error = await openDB(DB_NAME, 11, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
