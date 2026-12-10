import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord, PlaybackProgressRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v17（BK-02 备份重关联暂存表）升级链路。
 *
 * `relinkItems` 是备份导入与正式表之间的那张暂存表，所以这一代只有三件事可钉：
 * ① 升级只加表——本地片库那几张事实表（根登记、文件索引）与进度表**一行都不许动**，
 *    用户在恢复之前本机就有的东西，恢复动作不该先弄坏它；
 * ② 迁移不回填：表建完是空的，行只能由一次导入摊出来（决策 U6 的两阶段恢复），
 *    versionchange 里也做不了——那里面读不到业务数据；
 * ③ 两个索引就是全部查询面（报告页按会话取、`purgeRoot` 按本机根清账），
 *    升完之后必须当场能写、能按索引读，否则等于给备份恢复留了一张打不开的表。
 */

const T0 = 1_700_000_000_000;
const ROOT_ID = 'lr-v17';
const REL = '士兵突击/ep01.mkv';

/** 老客户端（v16）的升级回调：跑完全部 v16 逻辑后抹掉 v17 才有的 store */
function upgradeToV16(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 16);
}

async function openAsV16(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 16, { upgrade: upgradeToV16 });
}

function rootRow(): LocalRootRecord {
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
    scanGeneration: 2,
  };
}

function fileRow(): LocalFileEntry {
  return {
    id: `f:${REL}`,
    rootId: ROOT_ID,
    relativePath: REL,
    name: 'ep01.mkv',
    ext: 'mkv',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 2048,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
  };
}

function progressRow(): PlaybackProgressRecord {
  return {
    id: `local:${fileRow().id}`,
    origin: 'local',
    showKey: 's:士兵突击#1',
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId: fileRow().id,
    fileRevision: 1,
    rootId: ROOT_ID,
    positionSec: 600,
    durationSec: 2400,
    finished: false,
    availability: 'available',
    rev: 1,
    sessionId: 'dev-a',
    title: '士兵突击',
    createdAt: T0 - 1000,
    updatedAt: T0 - 1000,
  };
}

/** 一张暂存行夹具：升完之后写进新表，验证索引当场可用 */
function stagedRow(sessionId: string) {
  return {
    id: `ri-${sessionId}-file`,
    sessionId,
    kind: 'file' as const,
    rootIndex: 1,
    portableKey: `bk-file:1:${REL}`,
    rootName: 'Movies',
    rootId: ROOT_ID,
    fileId: fileRow().id,
    workId: null,
    match: 'matched' as const,
    matchLevel: 'path' as const,
    payload: null,
    note: null,
    createdAt: T0,
    updatedAt: T0,
  };
}

beforeEach(async () => {
  // 同 v11~v16 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v17：relinkItems（备份重关联暂存表）', () => {
  it('v16 老库升到当前代：新表就位，本地片库与进度一行不少', async () => {
    const db16 = await openAsV16();
    await db16.put(STORE_NAMES.localRoots, rootRow());
    await db16.put(STORE_NAMES.localFiles, fileRow());
    await db16.put(STORE_NAMES.playbackProgress, progressRow());
    await db16.put(STORE_NAMES.kv, { key: 'local-progress:x|1:1', value: { positionSec: 1 }, updatedAt: T0 });
    expect(db16.objectStoreNames.contains(STORE_NAMES.relinkItems)).toBe(false);
    db16.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(
          ['relinkItems', 'localRoots', 'localFiles', 'playbackProgress', 'kv'],
          'readonly',
        );
        const store = tx.objectStore(STORE_NAMES.relinkItems);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasRelinkItems: db.objectStoreNames.contains(STORE_NAMES.relinkItems),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          roots: await tx.objectStore(STORE_NAMES.localRoots).count(),
          files: await tx.objectStore(STORE_NAMES.localFiles).getAll(),
          progress: await tx.objectStore(STORE_NAMES.playbackProgress).getAll(),
          kv: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 本代不再是最新一代（v18 加了 `localScanIssues`），口径同 v11~v16：只钉「至少到 17」，
    // 精确值由 v18 那份用例钉住
    expect(DB_VERSION).toBeGreaterThanOrEqual(17);
    expect(shape.hasRelinkItems).toBe(true);
    expect(shape.keyPath).toBe('id');
    // 两个索引就是全部查询面（升级规则 1：建了删不掉，所以不预留）
    expect(shape.indexes.sort()).toEqual(['by-root', 'by-session']);
    // 既有数据原样活着：恢复动作不许先把本机已有的东西弄坏
    expect(shape.roots).toBe(1);
    expect(shape.files.map((row) => row.id)).toEqual([fileRow().id]);
    expect(shape.progress.map((row) => row.positionSec)).toEqual([600]);
    expect(shape.kv).toBe(1);
  });

  it('迁移不回填：升到当前代之后新表是空的，行只能由一次导入摊出来', async () => {
    const db16 = await openAsV16();
    await db16.put(STORE_NAMES.localRoots, rootRow());
    await db16.put(STORE_NAMES.localFiles, fileRow());
    db16.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await relinkItemRepo.listBySession('sess-v17')).toEqual([]);
    expect(await relinkItemRepo.countBySession('sess-v17')).toBe(0);
  });

  it('升完当场可写可按索引读：按会话取与按本机根清账两个查询面都通', async () => {
    await getDb();
    const row = stagedRow('sess-v17');
    await relinkItemRepo.saveMany([row]);

    expect((await relinkItemRepo.listBySession('sess-v17')).map((item) => item.id)).toEqual([row.id]);
    // `purgeRoot` 的口径：整根移除时属于它的暂存行必须一起清掉，漏删就是死行
    expect(await relinkItemRepo.deleteByRoot(ROOT_ID)).toBe(1);
    expect(await relinkItemRepo.listBySession('sess-v17')).toEqual([]);
  });
});
