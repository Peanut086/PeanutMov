import { openDB } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { upgrade } from '@/db/migrations';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION, LOCAL_SCAN_KEEP_RUNS } from '@/shared/constants';
import { newId, stableId } from '@/shared/id';
import type { LocalFileEntry, LocalRootRecord, LocalScanRun } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v10（IM-02 扫描台账 + 本地文件索引）升级链路。
 *
 * 两张表都是「可整体重建的派生数据」，所以用例重心不在保数据，而在两件事：
 * ① 升级没动到既有表（尤其 `localRoots` 的存量根要照常读得出来，那两个新字段是可选的）；
 * ② `by-root-path` 确实**非唯一**——一旦有人后续把它收成唯一索引，一次枚举撞上重名
 *    就会整批 ConstraintError，表现为"扫描永远停在某个目录"，极难归因，所以在这里钉住。
 */

/** 老客户端（v9）的升级回调：跑完全部 v9 逻辑后抹掉 v10 才有的 store */
function upgradeToV9(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 9);
}

function run(rootId: string, over: Partial<LocalScanRun> = {}): LocalScanRun {
  return {
    id: newId(),
    rootId,
    generation: 1,
    state: 'completed',
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: { seen: 0, written: 0, skippedByExt: 0, dirs: 0, failedDirs: 0, skippedByDepth: 0 },
    currentDir: null,
    startedAt: 100,
    updatedAt: 100,
    finishedAt: 100,
    errorCode: null,
    errorMessage: null,
    ...over,
  };
}

function entry(rootId: string, relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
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
    lastScanId: 'scan-1',
    ...over,
  };
}

describe('DB v10：scanRuns / localFiles', () => {
  beforeEach(async () => {
    await deleteDatabase();
    resetDbConnection();
  });

  it('v9 老库升级后两张表就位、索引按契约建出，by-root-path 非唯一', async () => {
    const db9 = await openDB<CinemaDB>(DB_NAME, 9, { upgrade: upgradeToV9 });
    expect(db9.objectStoreNames.contains(STORE_NAMES.scanRuns)).toBe(false);
    expect(db9.objectStoreNames.contains(STORE_NAMES.localFiles)).toBe(false);
    await db9.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    db9.close();
    await tick();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    // 结构与计数一次读齐再断言，且无论如何都要关连接：未关的连接会把下一条用例的
    // deleteDatabase 堵到 hook 超时（60s × 每条），一个断言失败就会拖红整份文件。
    const shape = await (async () => {
      try {
        const tx = db.transaction(['scanRuns', 'localFiles'], 'readonly');
        const runs = tx.objectStore(STORE_NAMES.scanRuns);
        const files = tx.objectStore(STORE_NAMES.localFiles);
        // 静态属性必须在任何 await 之前读完：事务转入 inactive 之后再摸 store/index
        // 就是 TransactionInactiveError（fake-indexeddb 与真浏览器同口径）。
        const statics = {
          hasRuns: db.objectStoreNames.contains(STORE_NAMES.scanRuns),
          hasFiles: db.objectStoreNames.contains(STORE_NAMES.localFiles),
          runsKeyPath: runs.keyPath,
          filesKeyPath: files.keyPath,
          runsIndexes: [...runs.indexNames].sort(),
          filesIndexes: [...files.indexNames].sort(),
          pathKeyPath: files.index('by-root-path').keyPath,
          pathUnique: files.index('by-root-path').unique,
          rootUnique: files.index('by-root').unique,
        };
        const [runsCount, filesCount] = await Promise.all([runs.count(), files.count()]);
        await tx.done;
        return { ...statics, runsCount, filesCount, kvCount: await db.count(STORE_NAMES.kv) };
      } finally {
        db.close();
      }
    })();
    await tick();

    expect(shape.hasRuns).toBe(true);
    expect(shape.hasFiles).toBe(true);
    expect(shape.runsCount).toBe(0);
    expect(shape.filesCount).toBe(0);
    expect(shape.kvCount).toBe(1);
    expect(shape.runsKeyPath).toBe('id');
    expect(shape.filesKeyPath).toBe('id');
    expect(shape.runsIndexes).toEqual(['by-root']);
    expect(shape.filesIndexes).toEqual(['by-root', 'by-root-path']);
    expect(shape.pathKeyPath).toEqual(['rootId', 'relativePath']);
    // 唯一 = 一次枚举撞重名就整批失败。这条断言是刻意留下来的护栏。
    expect(shape.pathUnique).toBe(false);
    expect(shape.rootUnique).toBe(false);
  });

  it('v9 时代的根升级后照常读，新字段按缺省兼容（不迁移、不回填）', async () => {
    const legacyRoot: LocalRootRecord = {
      id: stableId('lr', 'content://tree/primary:Movies'),
      platform: 'android',
      uri: 'content://tree/primary:Movies',
      displayName: 'Movies',
      state: 'granted',
      stateReason: null,
      stateCheckedAt: 10,
      lastScanAt: null,
      addedAt: 10,
      updatedAt: 10,
      handle: null,
    };
    const db9 = await openDB<CinemaDB>(DB_NAME, 9, { upgrade: upgradeToV9 });
    await db9.put(STORE_NAMES.localRoots, legacyRoot);
    db9.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    const back = await localRootRepo.get(legacyRoot.id);
    expect(back?.displayName).toBe('Movies');
    // 字段变更走代码层兼容读取（migrations 头部规则 2）：缺格读到 undefined，服务层 ?? null / ?? 0
    expect(back?.activeScanId ?? null).toBeNull();
    expect(back?.scanGeneration ?? 0).toBe(0);
  });

  it('localFileRepo 批量写入幂等：同 id 重放不增行，同路径不同 id 可共存', async () => {
    await getDb();
    const a = entry('root-1', 'movies/S01E01.mp4');
    await localFileRepo.putBatch([a, entry('root-1', 'movies/S01E02.mp4')]);
    expect(await localFileRepo.countByRoot('root-1')).toBe(2);

    // 增量扫描的核心：同一轮重放（同 id）必须落回同一条
    await localFileRepo.putBatch([{ ...a, lastSeenAt: 200, lastScanId: 'scan-2' }]);
    expect(await localFileRepo.countByRoot('root-1')).toBe(2);
    const again = await localFileRepo.get(a.id);
    expect(again?.lastSeenAt).toBe(200);
    expect(again?.lastScanId).toBe('scan-2');
    expect(again?.firstSeenAt).toBe(100);

    // 非唯一索引的直接后果：同路径两条都能存（重名/大小写场景），查询拿到的是候选
    const dup = entry('root-1', a.relativePath, { documentId: 'doc:other' });
    await localFileRepo.putBatch([dup]);
    const hits = await localFileRepo.findByPath('root-1', a.relativePath);
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.documentId).sort()).toEqual(['doc:movies/S01E01.mp4', 'doc:other']);
    // 另一个根的同路径不会被串味
    expect(await localFileRepo.countByRoot('root-2')).toBe(0);
  });

  it('listPathsUnder 只回前缀内的路径，clearByRoot 与 deleteMany 各管各的', async () => {
    await getDb();
    await localFileRepo.putBatch([
      entry('root-1', 'a/x.mp4'),
      entry('root-1', 'a/b/y.mp4'),
      entry('root-1', 'ab/z.mp4'),
      entry('root-1', 'b/w.mp4'),
      entry('root-2', 'a/v.mp4'),
    ]);
    expect((await localFileRepo.listPathsUnder('root-1', 'a/')).sort()).toEqual([
      'a/b/y.mp4',
      'a/x.mp4',
    ]);
    expect(await localFileRepo.listPathsUnder('root-1', '')).toHaveLength(4);

    const doomed = await localFileRepo.findByPath('root-1', 'ab/z.mp4');
    await localFileRepo.deleteMany(doomed.map((d) => d.id));
    expect(await localFileRepo.countByRoot('root-1')).toBe(3);

    await localFileRepo.clearByRoot('root-1');
    expect(await localFileRepo.countByRoot('root-1')).toBe(0);
    expect(await localFileRepo.countByRoot('root-2')).toBe(1);
  });

  it('scanRunRepo 按根隔离、倒序取最新，prune 只留最近 KEEP_RUNS 条', async () => {
    await getDb();
    const rows = Array.from({ length: LOCAL_SCAN_KEEP_RUNS + 5 }, (_, i) =>
      run('root-1', { startedAt: 1_000 + i, updatedAt: 1_000 + i, state: 'canceled' }),
    );
    rows.push(run('root-2', { startedAt: 9_000, state: 'running' }));
    for (const r of rows) await scanRunRepo.save(r);

    expect(await scanRunRepo.listByRoot('root-1')).toHaveLength(rows.length - 1);
    const latest = await scanRunRepo.latestByRoot('root-1');
    expect(latest?.startedAt).toBe(1_000 + LOCAL_SCAN_KEEP_RUNS + 4);
    expect((await scanRunRepo.latestByRoot('root-2'))?.state).toBe('running');
    // 未结束的三条口径：queued/running/paused 计入，completed/failed/canceled 不计
    await scanRunRepo.save(run('root-3', { state: 'paused' }));
    await scanRunRepo.save(run('root-3', { state: 'completed' }));
    const active = await scanRunRepo.listActive();
    expect(active.map((r) => r.rootId).sort()).toEqual(['root-2', 'root-3']);

    expect(await scanRunRepo.prune('root-1')).toBe(5);
    expect(await scanRunRepo.listByRoot('root-1')).toHaveLength(LOCAL_SCAN_KEEP_RUNS);
    expect(await scanRunRepo.prune('root-1')).toBe(0);
    // 裁剪不影响别的根
    expect(await scanRunRepo.listByRoot('root-2')).toHaveLength(1);

    await scanRunRepo.clearByRoot('root-1');
    expect(await scanRunRepo.listByRoot('root-1')).toEqual([]);
  });

  it('游标与统计随记录结构化克隆，中断态可原样落回台账', async () => {
    await getDb();
    const paused = run('root-1', {
      state: 'interrupted',
      cursor: {
        pendingDirs: [
          { documentId: 'primary:Movies/a/b', path: 'a/b' },
          { documentId: null, path: '' },
        ],
        offset: 2_000,
      },
      stats: { seen: 512, written: 300, skippedByExt: 212, dirs: 7, failedDirs: 1, skippedByDepth: 0 },
      currentDir: 'a/b',
      trigger: 'resume',
      finishedAt: null,
    });
    await scanRunRepo.save(paused);
    const back = await scanRunRepo.get(paused.id);
    // 游标是嵌套数组，必须原样进出（结构化克隆，不走 JSON）
    expect(back?.cursor.pendingDirs).toEqual([
      { documentId: 'primary:Movies/a/b', path: 'a/b' },
      { documentId: null, path: '' },
    ]);
    expect(back?.cursor.offset).toBe(2_000);
    expect(back?.stats).toEqual({ seen: 512, written: 300, skippedByExt: 212, dirs: 7, failedDirs: 1, skippedByDepth: 0 });
    expect(back?.state).toBe('interrupted');
    expect(back?.finishedAt).toBeNull();
  });
});
