import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { __resetLocalWorkProjection } from '@/services/localWorkProjectionService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { newId, stableId } from '@/shared/id';
import type { LocalFileEntry, LocalPosterOverride, LocalRootRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v13（MD-03 用户指定封面）升级链路。
 *
 * 这张表与 v12 是同一类东西——**用户说过的话**，所以这里钉的四件事基本照抄那份，
 * 只有一处口径不同值得单独钉：封面这条**不按 `revision` 判过期**。用户认的是「用这张图」，
 * 同名文件换了一张海报进来，那句话照样成立；识别确认反过来（内容变了，「这是第 3 集」
 * 说的就不是现在这个文件了）。所以第 ③ 条测的是「代次变了指定仍然生效」而不是「失效」。
 *
 * ① 升级只加表，既有表一行不少；② 迁移不回填（回填等于替用户挑封面）；
 * ③ 主键是「被挑中那张图的 `fileId`」，且一个目录只留一条；
 * ④ 不进备份（`fileId` 随机，换机重扫必然换值，搬过去的指定指不到任何图）。
 */

/** 老客户端（v12）的升级回调：跑完全部 v12 逻辑后抹掉 v13 才有的 store */
function upgradeToV12(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 12);
}

async function openAsV12(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 12, { upgrade: upgradeToV12 });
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

function entry(rootId: string, relativePath: string, kind: LocalFileEntry['kind']): LocalFileEntry {
  return {
    id: newId(),
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: (relativePath.split('.').pop() ?? '').toLowerCase(),
    kind,
    documentId: `doc:${relativePath}`,
    mimeType: kind === 'image' ? 'image/jpeg' : 'video/mp4',
    size: 1_024,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'run-1',
  };
}

function pickOf(row: LocalFileEntry, dirPath: string): LocalPosterOverride {
  return {
    fileId: row.id,
    rootId: row.rootId,
    dirPath,
    name: row.name,
    revision: row.revision ?? 1,
    pickedAt: 1_700_000_200_000,
  };
}

beforeEach(async () => {
  // 同 v12 那份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`，v12 那几步白跑
  await deleteDatabase();
  resetDbConnection();
  __resetLocalWorkProjection();
});

describe('DB v13：localPosterOverrides（用户指定的封面图）', () => {
  it('v12 老库升到 v13：新表就位，既有表一行不少', async () => {
    const db12 = await openAsV12();
    const root = seedRoot();
    const video = entry(root.id, '沙丘/Dune.2021.mkv', 'video');
    await db12.put(STORE_NAMES.localRoots, root);
    await db12.put(STORE_NAMES.localFiles, video);
    await db12.put(STORE_NAMES.localWorks, {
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
    await db12.put(STORE_NAMES.localParseOverrides, {
      fileId: video.id,
      rootId: root.id,
      relativePath: video.relativePath,
      name: video.name,
      revision: 1,
      patch: { year: 1994 },
      confirmedAt: 1_700_000_200_000,
    });
    await db12.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db12.objectStoreNames.contains(STORE_NAMES.localPosterOverrides)).toBe(false);
    db12.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(
          [
            'localPosterOverrides',
            'localParseOverrides',
            'localFiles',
            'localWorks',
            'localRoots',
            'kv',
          ],
          'readonly',
        );
        const posters = tx.objectStore(STORE_NAMES.localPosterOverrides);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasPosters: db.objectStoreNames.contains(STORE_NAMES.localPosterOverrides),
          postersKeyPath: posters.keyPath,
          postersIndexes: [...posters.indexNames],
          parseCount: await tx.objectStore(STORE_NAMES.localParseOverrides).count(),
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

    expect(shape.hasPosters).toBe(true);
    // 主键是「被挑中那张图的 fileId」而不是 workId（决策 X4）：投影整根重写冲不掉用户的话
    expect(shape.postersKeyPath).toBe('fileId');
    // 只建 `by-root`：预载与移除根都靠它，别的都是升级后删不掉的成本（同 v11/v12 取舍）
    expect(shape.postersIndexes).toEqual(['by-root']);
    expect(shape.parseCount).toBe(1);
    expect(shape.filesCount).toBe(1);
    expect(shape.worksCount).toBe(1);
    expect(shape.rootsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有索引条目与投影，升完指定表仍是空的（封面只能由用户点出来）', async () => {
    const db12 = await openAsV12();
    const root = seedRoot();
    await db12.put(STORE_NAMES.localRoots, root);
    for (const [p, kind] of [
      ['沙丘/Dune.2021.mkv', 'video'],
      ['沙丘/Dune.2021.jpg', 'image'],
      ['沙丘/TV.jpg', 'image'],
    ] as const) {
      await db12.put(STORE_NAMES.localFiles, entry(root.id, p, kind));
    }
    db12.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await localPosterOverrideRepo.listByRoot(root.id)).toEqual([]);
    // 老库的条目都还在：指定表是加出来的，不是把别的表改造成出来的
    expect((await localFileRepo.listByRoot(root.id)).length).toBeGreaterThan(0);
  });

  it('升级后的库直接能写指定：同目录换一张会撤掉上一张，别的目录互不影响', async () => {
    const db12 = await openAsV12();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await db12.put(STORE_NAMES.localRoots, rootA);
    await db12.put(STORE_NAMES.localRoots, rootB);
    db12.close();
    await tick();
    resetDbConnection();

    await getDb();
    const first = entry(rootA.id, '沙丘/fanart.jpg', 'image');
    const second = entry(rootA.id, '沙丘/poster.jpg', 'image');
    const other = entry(rootB.id, '别的/cover.jpg', 'image');
    await localFileRepo.putBatch([first, second, other]);

    expect(await localPosterOverrideRepo.replaceForDir(pickOf(first, '沙丘'))).toBe(0);
    expect((await localPosterOverrideRepo.get(first.id))?.dirPath).toBe('沙丘');
    // 换一张 = 同目录只留一条，旧条随之撤掉（这是这张表的不变量，落在 replaceForDir 一个口子上）
    expect(await localPosterOverrideRepo.replaceForDir(pickOf(second, '沙丘'))).toBe(1);
    expect(await localPosterOverrideRepo.get(first.id)).toBeNull();
    expect((await localPosterOverrideRepo.listByRoot(rootA.id)).map((r) => r.fileId)).toEqual([
      second.id,
    ]);
    // 代次不作闸门（决策 U5）这条是投影的行为，钉在 `localWorkProjectionUserPoster` 那份用例里，
    // 这里只保证表结构容得下「同一张图、代次已变」的写法
    await localFileRepo.putBatch([{ ...second, revision: 4 }]);
    await localPosterOverrideRepo.replaceForDir(pickOf({ ...second, revision: 4 }, '沙丘'));
    expect((await localPosterOverrideRepo.get(second.id))?.revision).toBe(4);
    // 按根隔离：移除根时清自己那份账，碰不到另一个根的指定
    await localPosterOverrideRepo.replaceForDir(pickOf(other, ''));
    expect(await localPosterOverrideRepo.deleteByRoot(rootA.id)).toBe(1);
    expect((await localPosterOverrideRepo.listByRoot(rootB.id)).map((r) => r.fileId)).toEqual([
      other.id,
    ]);
  });

  it('v13 升版本了，备份没为指定开域：指定不进备份文件', async () => {
    // 本代只钉「至少升到 13」：整库当前版本归最新那一代的迁移用例钉死，否则每加一代表
    // 就得回来改一句与本批结论无关的旧断言（同 dbMigrationV11/V12 的写法）
    expect(DB_VERSION).toBeGreaterThanOrEqual(13);
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);

    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    const poster = entry(root.id, '沙丘/fanart.jpg', 'image');
    await localFileRepo.putBatch([poster]);
    await localPosterOverrideRepo.replaceForDir(pickOf(poster, '沙丘'));

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    // 指定按随机 `fileId` 存，搬到别的设备指不到任何图——所以它和投影、索引一样不进备份
    expect(Object.keys(payload)).not.toContain('localPosterOverrides');
    expect(Object.keys(payload)).not.toContain('localParseOverrides');
    expect(Object.keys(payload)).not.toContain('localWorks');
    expect(Object.keys(payload)).not.toContain('localFiles');
  });

  it('装过 v13 的设备开回 v12 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);

    // idb 抛的是 `DOMException`（`name: 'VersionError'`），不是字符串——`db/index.ts` 把它翻成
    // `E_VERSION_UNSUPPORTED` 并刻意不删库，所以降级只能靠清应用数据
    const error = await openDB(DB_NAME, 12, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
