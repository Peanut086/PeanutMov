import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { posterCacheRepo } from '@/db/repositories/posterCacheRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import type { CollectionRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v20（E6/C3：网络封面离线缓存）升级链路。
 *
 * 本代钉四件事：
 * ① 升级只加一张表，`collections` / `kv` / `blobs` 一行不少——封面缓存与片单是并列的两件事，
 *    和上一代「片单不从收藏搬」同一个立场；
 * ② **迁移不回填**：缓存行只能来自真实取到的字节，versionchange 窗口里既没有网络也没有图；
 * ③ 主键是**归一化 URL 本身**（`keyPath: 'url'`），唯一的批量读法是 `by-seen`：
 *    「同一张图的两次签名撞到同一行」这件事只有键本身能保证，加唯一索引做不到（索引不阻止写入）；
 * ④ **不进备份**（沿用 v11/v16/v18 的可再生缓存口径）：断言在 `backupStores.spec.ts` 那一族，
 *    本文件只管库结构。
 */

/** 老客户端（v19）的升级回调：跑完全部 v19 逻辑后抹掉 v20 才有的 store */
function upgradeToV19(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 19);
}

async function openAsV19(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 19, { upgrade: upgradeToV19 });
}

function collectionRow(id: string, name: string): CollectionRecord {
  return { id, name, note: null, createdAt: 1_000, updatedAt: 2_000 };
}

beforeEach(async () => {
  // 同 v11~v19 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v20：posterCache（网络封面字节缓存）', () => {
  it('v19 老库升到 v20：新表就位且结构如设计，既有表一行不少', async () => {
    const db19 = await openAsV19();
    await db19.put(STORE_NAMES.collections, collectionRow('col-1', '周末看'));
    await db19.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db19.objectStoreNames.contains(STORE_NAMES.posterCache)).toBe(false);
    db19.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['posterCache', 'collections', 'kv'], 'readonly');
        const store = tx.objectStore(STORE_NAMES.posterCache);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasPosterCache: db.objectStoreNames.contains(STORE_NAMES.posterCache),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          indexKeyPath: store.index('by-seen').keyPath,
          collectionsCount: await tx.objectStore(STORE_NAMES.collections).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 钉「至少到 20」而不是字面 20：v21（F04 离线片单）之后 DB_VERSION 还会走，
    // 精确值由最新一代那份用例（dbMigrationV21）负责
    expect(DB_VERSION).toBeGreaterThanOrEqual(20);
    expect(shape.hasPosterCache).toBe(true);
    // 键就是 URL：不给它自造 id，也不用哈希（撞车会静默错档一张永久错误的封面）
    expect(shape.keyPath).toBe('url');
    // 只有一个 by-seen：LRU 淘汰是这张表唯一的批量读法，不预留 by-saved / by-mime
    expect(shape.indexes).toEqual(['by-seen']);
    expect(shape.indexKeyPath).toBe('lastSeenAt');
    // 上一代的用户数据与 kv 原样活着
    expect(shape.collectionsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有满桌片单，升完封面缓存仍是空的（缓存只能来自真实字节）', async () => {
    const db19 = await openAsV19();
    await db19.put(STORE_NAMES.collections, collectionRow('col-a', 'A 单'));
    await db19.put(STORE_NAMES.collections, collectionRow('col-b', 'B 单'));
    db19.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await posterCacheRepo.count()).toBe(0);
    expect(await posterCacheRepo.totalBytes()).toBe(0);
    expect(await posterCacheRepo.listKeys()).toEqual([]);
  });

  it('升级后的库直接能写缓存行：同 URL 覆盖不产生第二行，by-seen 按最久未见返回', async () => {
    await getDb();
    await posterCacheRepo.put({
      url: 'https://cdn.example.com/a.jpg',
      blob: new Blob(['x'], { type: 'image/jpeg' }),
      bytes: 1,
      mime: 'image/jpeg',
      savedAt: 1_000,
      lastSeenAt: 3_000,
    });
    // 同一个键是覆盖写：一部剧几百集取到同一张封面只会留一行
    await posterCacheRepo.put({
      url: 'https://cdn.example.com/a.jpg',
      blob: new Blob(['xy'], { type: 'image/jpeg' }),
      bytes: 2,
      mime: 'image/jpeg',
      savedAt: 2_000,
      lastSeenAt: 4_000,
    });
    await posterCacheRepo.put({
      url: 'https://cdn.example.com/b.jpg',
      blob: new Blob(['z'], { type: 'image/jpeg' }),
      bytes: 1,
      mime: 'image/jpeg',
      savedAt: 1_500,
      lastSeenAt: 2_000,
    });

    expect(await posterCacheRepo.count()).toBe(2);
    expect((await posterCacheRepo.get('https://cdn.example.com/a.jpg'))?.bytes).toBe(2);
    // 淘汰读法：b 比 a 更久未见，排在前面
    expect((await posterCacheRepo.oldest(5)).map((row) => row.url)).toEqual([
      'https://cdn.example.com/b.jpg',
      'https://cdn.example.com/a.jpg',
    ]);
    // touch 只挪 lastSeenAt，不动字节
    await posterCacheRepo.touch('https://cdn.example.com/b.jpg', 9_000);
    expect((await posterCacheRepo.oldest(5)).map((row) => row.url)).toEqual([
      'https://cdn.example.com/a.jpg',
      'https://cdn.example.com/b.jpg',
    ]);
    expect((await posterCacheRepo.get('https://cdn.example.com/b.jpg'))?.bytes).toBe(1);

    await posterCacheRepo.removeMany(['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg']);
    expect(await posterCacheRepo.count()).toBe(0);
  });

  it('装过 v20 的设备开回 v19 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    const error = await openDB(DB_NAME, 19, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
