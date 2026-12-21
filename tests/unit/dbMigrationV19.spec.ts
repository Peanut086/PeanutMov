import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { deleteDatabase, getDb, resetDbConnection, withTx } from '@/db/index';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { CollectionItemRecord, CollectionRecord, FavoriteRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v19（HI-02：片单数据域）升级链路。
 *
 * 本代钉四件事：
 * ① 升级只加两张表，`favorites` / `localScanIssues` / `kv` 一行不少——片单是并列的新数据域，
 *    不是从收藏里搬出来的；
 * ② **迁移不回填**：片单只能由用户在界面上建，老库没有「待归拢的片单」。尤其不把收藏自动
 *    转成一张片单——收藏按 `sourceId:mediaId` 一行，同一部作品在三个源上就是三条，照搬进片单
 *    会把「跨源同作品只出现一个主条目」这条验收实现反；
 * ③ 条目的**主键即去重**：`stableId('colitem', collectionId, 作品键)` 让同单同作品天然一行，
 *    重复添加是覆盖写；复合索引 `[collectionId, sortOrder]` 是这张表唯一的列表读法；
 * ④ 与 v9~v18 的本地域表相反，这两张**进备份**（用户手工数据），备份节点的断言在
 *    `backupCollections.spec.ts`，本文件只管库结构。
 */

/** 老客户端（v18）的升级回调：跑完全部 v18 逻辑后抹掉 v19 才有的 store */
function upgradeToV18(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 18);
}

async function openAsV18(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 18, { upgrade: upgradeToV18 });
}

function favoriteRow(sourceId: string, mediaId: string): FavoriteRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    title: '琅琊榜',
    posterUrl: null,
    type: 'series',
    year: 2015,
    sourceRemoved: false,
    createdAt: 1_000,
  };
}

/** 上一代（v18）的证据行夹具：升完之后必须原样活着 */
function issueRow() {
  return {
    id: stableId('lsi', 'root-a', 'ext_skipped', 'a.txt'),
    rootId: 'root-a',
    runId: 'run-1',
    kind: 'ext_skipped' as const,
    relativePath: 'a.txt',
    code: null,
    detail: 'txt',
    at: 1_000,
  };
}

function collectionRow(id: string, name: string, updatedAt: number): CollectionRecord {
  return { id, name, note: null, createdAt: 1_000, updatedAt };
}

function itemRow(
  collectionId: string,
  key: string,
  overrides: Partial<CollectionItemRecord> = {},
): CollectionItemRecord {
  const now = 2_000;
  return {
    id: stableId('colitem', collectionId, key),
    collectionId,
    root: key,
    fallbackKey: null,
    title: key,
    posterUrl: null,
    type: 'series',
    year: null,
    note: null,
    nav: null,
    sourceIds: ['demo'],
    pendingRelink: false,
    sortOrder: 0,
    addedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

beforeEach(async () => {
  // 同 v11~v18 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v19：collections / collectionItems（片单）', () => {
  it('v18 老库升到 v19：两张新表就位，既有表一行不少', async () => {
    const db18 = await openAsV18();
    await db18.put(STORE_NAMES.favorites, favoriteRow('demo', 'langya'));
    await db18.put(STORE_NAMES.localScanIssues, issueRow());
    await db18.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db18.objectStoreNames.contains(STORE_NAMES.collections)).toBe(false);
    expect(db18.objectStoreNames.contains(STORE_NAMES.collectionItems)).toBe(false);
    db18.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['collections', 'collectionItems', 'favorites', 'localScanIssues', 'kv'], 'readonly');
        const cols = tx.objectStore(STORE_NAMES.collections);
        const items = tx.objectStore(STORE_NAMES.collectionItems);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasCollections: db.objectStoreNames.contains(STORE_NAMES.collections),
          hasItems: db.objectStoreNames.contains(STORE_NAMES.collectionItems),
          collectionKeyPath: cols.keyPath,
          collectionIndexes: [...cols.indexNames],
          itemKeyPath: items.keyPath,
          itemIndexes: [...items.indexNames],
          itemIndexKeyPath: items.index('by-collection').keyPath,
          favoritesCount: await tx.objectStore(STORE_NAMES.favorites).count(),
          issueCount: await tx.objectStore(STORE_NAMES.localScanIssues).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 钉「至少到 19」而不是字面 19：v20（E6/C3 封面缓存）之后 DB_VERSION 还会走，
    // 精确值由最新一代那份用例（dbMigrationV20）负责
    expect(DB_VERSION).toBeGreaterThanOrEqual(19);
    expect(shape.hasCollections).toBe(true);
    expect(shape.hasItems).toBe(true);
    // 片单只有 by-updated（列表那一个读法），不预留 by-name（升级规则 1：建了删不掉）
    expect(shape.collectionKeyPath).toBe('id');
    expect(shape.collectionIndexes).toEqual(['by-updated']);
    // 条目只有 [collectionId, sortOrder] 复合：同单去重靠主键，跨单查询靠 fold 现数
    expect(shape.itemKeyPath).toBe('id');
    expect(shape.itemIndexes).toEqual(['by-collection']);
    expect(shape.itemIndexKeyPath).toEqual(['collectionId', 'sortOrder']);
    // 三张表原样活着：片单是并列的新数据域，升级不该动收藏，也不该动上一代的证据
    expect(shape.favoritesCount).toBe(1);
    expect(shape.issueCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有满桌收藏，升完两张片单表仍是空的（片单要用户自己建）', async () => {
    const db18 = await openAsV18();
    await db18.put(STORE_NAMES.favorites, favoriteRow('demo', 'langya'));
    await db18.put(STORE_NAMES.favorites, favoriteRow('src-b', 'langya-b'));
    await db18.put(STORE_NAMES.favorites, favoriteRow('src-c', 'langya-c'));
    db18.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await collectionRepo.list()).toEqual([]);
    expect(await collectionItemRepo.listAll()).toEqual([]);
    // 收藏一行没被搬走：片单与收藏是两个域，不做双向同步（决策 D4）
    expect(await favoriteRepo.count()).toBe(3);
  });

  it('升级后的库直接能写片单与条目：同键覆盖不产生第二行，复合索引按手动序返回', async () => {
    await getDb();
    await collectionRepo.save(collectionRow('col-1', '周末看', 3_000));
    // 同单同作品（同键）是覆盖写：主键即去重，不靠索引也不靠服务层先查后插
    await collectionItemRepo.save(itemRow('col-1', '琅琊榜', { note: '先看前六集', sortOrder: 1 }));
    await collectionItemRepo.save(itemRow('col-1', '琅琊榜', { note: '改过一次的备注', sortOrder: 1 }));
    await collectionItemRepo.save(itemRow('col-1', '士兵突击', { sortOrder: 0 }));

    const rows = await collectionItemRepo.listByCollection('col-1');
    expect(rows.map((r) => r.root)).toEqual(['士兵突击', '琅琊榜']);
    expect(rows.map((r) => r.sortOrder)).toEqual([0, 1]);
    expect(rows[1].note).toBe('改过一次的备注');
    expect(await collectionItemRepo.countAll()).toBe(2);

    // 级联清行由调用方给同一个事务：删单与清条目不许分两次提交（REV-01）
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionRepo.remove('col-1', tx);
      expect(await collectionItemRepo.deleteByCollection('col-1', tx)).toBe(2);
    });
    expect(await collectionRepo.list()).toEqual([]);
    expect(await collectionItemRepo.listAll()).toEqual([]);
  });

  it('跨单不串：条目按 collectionId 前缀取，另一张单的同名作品各算一条', async () => {
    await getDb();
    await collectionRepo.save(collectionRow('col-a', 'A 单', 3_000));
    await collectionRepo.save(collectionRow('col-b', 'B 单', 4_000));
    await collectionItemRepo.saveMany([itemRow('col-a', '琅琊榜'), itemRow('col-b', '琅琊榜')]);

    expect(await collectionItemRepo.listByCollection('col-a')).toHaveLength(1);
    expect(await collectionItemRepo.listByCollection('col-b')).toHaveLength(1);
    // 两张单里的同一作品是两行（各自的手动序与备注互不干涉），只有单内去重
    expect((await collectionItemRepo.listAll()).map((r) => r.id)[0]).not.toBe(
      (await collectionItemRepo.listAll()).map((r) => r.id)[1],
    );
    // 列表按 updatedAt 倒序：最近更新在前
    expect((await collectionRepo.list()).map((c) => c.id)).toEqual(['col-b', 'col-a']);
  });

  it('装过 v19 的设备开回 v18 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    const error = await openDB(DB_NAME, 18, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
