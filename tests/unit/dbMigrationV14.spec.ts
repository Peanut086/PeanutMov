import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { newId } from '@/shared/id';
import type {
  LocalEntryKind,
  LocalFileEntry,
  LocalParseOverride,
  LocalPosterOverride,
  LocalRootRecord,
  LocalWorkMetadata,
} from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v14（MD-02 目录级 NFO 元数据）升级链路。
 *
 * 与 v11/v12/v13 那几份同一立场，重心还是三件事：
 * ① 升级只加表，既有表一行不少——尤其 **MD-01 的用户确认（`localParseOverrides`）和 MD-03 的
 *    封面指定（`localPosterOverrides`）必须原样活着**，那是全库仅有的两处「用户说过的话」，
 *    升个版本就丢掉是最不可接受的失败；
 * ② **不回填**——升级当场既没有桥也没有合格轮次，凭空造一批「年代」就是把猜的当真的写进库；
 * ③ 不进备份（决策 U4 的口径从 v9 延续过来）：整表可由设备上的 `.nfo` 重算，
 *    换机搬过去只会搬出一份与本机目录无关的过期声明。
 *
 * 版本号为什么是 14 不是 13：MD-01 占了 v12、MD-03 占了 v13，两批都已进 main。
 * 同一版本号在 IndexedDB 里只会跑一次 `upgrade`，把 `workMetadata` 挤进 v13 那个块里
 * 看着无害，但**已经按 MD-03 升到 13 的设备不会再触发任何升级**，`workMetadata` 就永远建不出来
 * （表现为片库那三格恒空、按年代排序恒不生效，而且一声不响）。
 */

/** 老客户端（v13）的升级回调：跑完全部 v13 逻辑后抹掉 v14 才有的 store */
function upgradeToV13(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 13);
}

async function openAsV13(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 13, { upgrade: upgradeToV13 });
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

function entry(rootId: string, relativePath: string, kind: LocalEntryKind = 'video'): LocalFileEntry {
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

/** 一条用户确认（v12 / MD-01 的表）。升版本最容易丢的就是这种行，单独钉住 */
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

/** 一条封面指定（v13 / MD-03 的表）。与 `localParseOverrides` 同类：也是用户说过的话 */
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

/** 造一行「采集结果」，字段缺省与 `buildMetadataRow` 同口径（没值就连格子一起缺） */
function metaRow(
  rootId: string,
  dirPath: string,
  fields: { year?: number; mediaKind?: LocalWorkMetadata['mediaKind'] } = {},
): LocalWorkMetadata {
  const at = 2_000;
  const provenance: LocalWorkMetadata['provenance'] = {};
  const row: LocalWorkMetadata = {
    workId: localWorkIdOf(rootId, dirPath),
    rootId,
    dirPath,
    nfoPath: `${dirPath}/movie.nfo`,
    nfoFileId: `lf:${rootId}:${dirPath}`,
    nfoRevision: 1,
    provenance,
    builtAt: at,
    sourceRunId: 'run-1',
    scanGeneration: 1,
  };
  if (fields.year !== undefined) {
    row.year = fields.year;
    provenance.year = { source: 'nfo', confidence: 1, updatedAt: at };
  }
  if (fields.mediaKind !== undefined) {
    row.mediaKind = fields.mediaKind;
    provenance.mediaKind = { source: 'nfo', confidence: 1, updatedAt: at };
  }
  return row;
}

beforeEach(async () => {
  // 同 v11/v12/v13 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v14：workMetadata（目录级 NFO 元数据）', () => {
  it('v13 老库升到 v14：新表就位，既有表一行不少（两处用户指定都活着）', async () => {
    const db13 = await openAsV13();
    const root = seedRoot();
    const video = entry(root.id, 'a/x.mp4');
    const poster = entry(root.id, 'a/poster.jpg', 'image');
    await db13.put(STORE_NAMES.localRoots, root);
    await db13.put(STORE_NAMES.localFiles, video);
    await db13.put(STORE_NAMES.localFiles, entry(root.id, 'a/tvshow.nfo', 'nfo'));
    // 用户确认（v12 / MD-01）与封面指定（v13 / MD-03）：全库仅有的两处「用户说过的话」，升版本不许动
    await db13.put(STORE_NAMES.localParseOverrides, overrideRow(root.id, video.id, 'a/x.mp4'));
    await db13.put(STORE_NAMES.localPosterOverrides, posterRow(root.id, poster.id, 'a'));
    await db13.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db13.objectStoreNames.contains(STORE_NAMES.workMetadata)).toBe(false);
    db13.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(
          [
            'workMetadata',
            'localParseOverrides',
            'localPosterOverrides',
            'localFiles',
            'localRoots',
            'kv',
          ],
          'readonly',
        );
        const store = tx.objectStore(STORE_NAMES.workMetadata);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasMetadata: db.objectStoreNames.contains(STORE_NAMES.workMetadata),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          overridesCount: await tx.objectStore(STORE_NAMES.localParseOverrides).count(),
          postersCount: await tx.objectStore(STORE_NAMES.localPosterOverrides).count(),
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

    expect(DB_VERSION).toBeGreaterThanOrEqual(14);
    expect(shape.hasMetadata).toBe(true);
    expect(shape.keyPath).toBe('workId');
    expect(shape.indexes).toEqual(['by-root']);
    expect(shape.overridesCount).toBe(1);
    expect(shape.postersCount).toBe(1);
    expect(shape.filesCount).toBe(2);
    expect(shape.rootsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有 nfo 条目，升完元数据表仍是空的（等一轮采集自己写）', async () => {
    const db13 = await openAsV13();
    const root = seedRoot();
    await db13.put(STORE_NAMES.localRoots, root);
    for (const p of ['a/x.mp4', 'a/tvshow.nfo', 'b/y.mp4', 'b/tvshow.nfo']) {
      await db13.put(STORE_NAMES.localFiles, entry(root.id, p, p.endsWith('.nfo') ? 'nfo' : 'video'));
    }
    db13.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await workMetadataRepo.loadMap()).toEqual({ byWork: new Map(), truncated: false });
    expect(await workMetadataRepo.countByRoot(root.id)).toBe(0);
    expect(await workMetadataRepo.listByRoot(root.id)).toEqual([]);
    // 老库的索引条目还在：元数据是「另起一表」，不是从 `localFiles` 里搬走 nfo 行
    expect(await localFileRepo.countByRoot(root.id)).toBe(4);
  });

  it('升级后的库直接可读写元数据，且按根隔离', async () => {
    const db13 = await openAsV13();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await db13.put(STORE_NAMES.localRoots, rootA);
    await db13.put(STORE_NAMES.localRoots, rootB);
    db13.close();
    await tick();
    resetDbConnection();

    await getDb();
    // 返回的是「删掉的旧行数」，首次整根替换是 0
    expect(await workMetadataRepo.replaceRoot(rootA.id, [metaRow(rootA.id, 'a', { year: 1997, mediaKind: 'movie' }), metaRow(rootA.id, 'b')])).toBe(0);
    expect(await workMetadataRepo.countByRoot(rootA.id)).toBe(2);
    expect(await workMetadataRepo.countByRoot(rootB.id)).toBe(0);

    const hit = await workMetadataRepo.get(localWorkIdOf(rootA.id, 'a'));
    expect(hit).toMatchObject({ year: 1997, mediaKind: 'movie', nfoPath: 'a/movie.nfo' });
    expect(hit?.provenance.year).toEqual({ source: 'nfo', confidence: 1, updatedAt: 2_000 });

    // 缺格就是没有这一格，不是 0 / 'other'（决策 U2/U3 在存储层的体现）
    const bare = await workMetadataRepo.get(localWorkIdOf(rootA.id, 'b'));
    expect(bare).not.toBeNull();
    expect(Object.keys(bare ?? {})).not.toContain('year');
    expect(Object.keys(bare?.provenance ?? {})).toEqual([]);

    const picked = await workMetadataRepo.pickFor([
      localWorkIdOf(rootA.id, 'a'),
      localWorkIdOf(rootB.id, 'nope'),
    ]);
    expect([...picked.keys()]).toEqual([localWorkIdOf(rootA.id, 'a')]);
  });

  it('整根替换只影响本根：没再采到的目录随替换消失，别根不动', async () => {
    await getDb();
    const rootA = seedRoot();
    const rootB = seedRoot(localRootIdOf('local-fs:primary:TV'));
    await workMetadataRepo.replaceRoot(rootA.id, [metaRow(rootA.id, 'a', { year: 1997 }), metaRow(rootA.id, 'old')]);
    await workMetadataRepo.replaceRoot(rootB.id, [metaRow(rootB.id, 'z')]);

    expect(await workMetadataRepo.replaceRoot(rootA.id, [metaRow(rootA.id, 'a', { year: 1997 })])).toBe(2);
    expect(await workMetadataRepo.get(localWorkIdOf(rootA.id, 'old'))).toBeNull();
    expect(await workMetadataRepo.countByRoot(rootA.id)).toBe(1);
    expect(await workMetadataRepo.countByRoot(rootB.id)).toBe(1);
  });

  it('用户指定的封面在元数据整根替换后仍然生效（两张表互不越界）', async () => {
    const root = seedRoot();
    const poster = entry(root.id, 'a/poster.jpg', 'image');
    await getDb();
    await localPosterOverrideRepo.replaceForDir(posterRow(root.id, poster.id, 'a'));

    await workMetadataRepo.replaceRoot(root.id, [metaRow(root.id, 'a', { year: 1997, mediaKind: 'movie' })]);
    expect((await localPosterOverrideRepo.listByRoot(root.id)).map((r) => r.fileId)).toEqual([poster.id]);

    // 反方向也一样：清元数据不该动用户挑的那张图
    await workMetadataRepo.replaceRoot(root.id, []);
    expect(await localPosterOverrideRepo.get(poster.id)).not.toBeNull();
  });

  it('v14 升版本了，备份没为元数据开域：元数据不进备份文件', async () => {
    // 备份文件格式版本与 DB 版本是两件事，本代只钉「不低于 5」：v15 为在线进度开过一次备份域，
    // 但 NFO 元数据至今仍然不进备份（全部可由设备上的 .nfo 重算）
    expect(BACKUP_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);

    const root = seedRoot();
    await getDb();
    await localRootRepo.save(root);
    await localFileRepo.putBatch([entry(root.id, 'a/movie.nfo', 'nfo')]);
    await workMetadataRepo.replaceRoot(root.id, [metaRow(root.id, 'a', { year: 1997, mediaKind: 'movie' })]);

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    expect(Object.keys(payload)).not.toContain('workMetadata');
    expect(Object.keys(payload)).not.toContain('localWorks');
    expect(Object.keys(payload)).not.toContain('localFiles');
    expect(Object.keys(payload)).not.toContain('localRoots');
  });
});
