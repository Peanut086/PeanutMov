import { openDB } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { upgrade } from '@/db/migrations';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION, LOCAL_ROOT_MAX_COUNT } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalRootRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v9（IM-01 本地目录根表）升级链路。
 *
 * 这张表里存的是「这台设备上的一次目录授权」：丢了就得重新选一次目录，
 * 但绝不能把别的表一起带走——所以用例的重心是「既有数据一条没动」，
 * 其次是「句柄能原样跟着记录进出 IndexedDB」（JSON 往返会把它削成 `{}`，
 * 那是本功能最难查的一种坏法：落库成功，读出来是个空对象，表现成"授权了但一直读不到"）。
 */

/** 老客户端（v8）的升级回调：跑完全部 v8 逻辑后抹掉 v9 才有的 store，还原真实老库形态 */
function upgradeToV8(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 8);
}

function root(uri: string, over: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: stableId('lr', uri),
    platform: 'web',
    uri,
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 10,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...over,
  };
}

describe('DB v9：localRoots（本地目录根）', () => {
  beforeEach(async () => {
    await deleteDatabase();
    resetDbConnection();
  });

  it('v8 老库升级后 store 就位，索引一个没建，既有数据不受影响', async () => {
    const db8 = await openDB<CinemaDB>(DB_NAME, 8, { upgrade: upgradeToV8 });
    expect(db8.objectStoreNames.contains(STORE_NAMES.localRoots)).toBe(false);
    await db8.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    await db8.put(STORE_NAMES.skipMarks, {
      id: 'skip-legacy',
      showKey: 's:破刃之剑#2',
      season: 2,
      episodeNumber: 1,
      introEndSec: 90,
      creditsStartSec: 540,
      refDurationSec: 600,
      originMediaId: 'src-1:item-1',
      source: 'manual',
      verified: true,
      createdAt: 1,
      updatedAt: 1,
    });
    db8.close();
    await tick();

    const db9 = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    expect(db9.objectStoreNames.contains(STORE_NAMES.localRoots)).toBe(true);
    // 升级窗口只建表不写数据：授权是"这台设备上的一次用户动作"，凭别的表反推不出来
    expect(await db9.count(STORE_NAMES.localRoots)).toBe(0);
    expect(await db9.count(STORE_NAMES.kv)).toBe(1);
    expect(await db9.count(STORE_NAMES.skipMarks)).toBe(1);

    const tx = db9.transaction(STORE_NAMES.localRoots, 'readonly');
    const store = tx.objectStore(STORE_NAMES.localRoots);
    // 刻意为空：根上限 LOCAL_ROOT_MAX_COUNT（=10），核验与列表都是全表读 + 内存排序
    expect([...store.indexNames]).toEqual([]);
    expect([...store.indexNames].length).toBeLessThan(2);
    expect(store.keyPath).toBe('id');
    expect(LOCAL_ROOT_MAX_COUNT).toBeLessThanOrEqual(10);
    await tx.done;
    db9.close();
    await tick();
  });

  it('升上来的库通过仓储可直接读写，同 uri 重复保存落回同一条', async () => {
    const db8 = await openDB<CinemaDB>(DB_NAME, 8, { upgrade: upgradeToV8 });
    db8.close();
    await tick();
    resetDbConnection();

    const db9 = await getDb();
    expect(db9.objectStoreNames.contains(STORE_NAMES.localRoots)).toBe(true);

    await localRootRepo.save(root('content://tree/primary:Movies', { addedAt: 30 }));
    await localRootRepo.save(root('local-fs:Download#abc', { addedAt: 10, displayName: 'Download' }));
    // 列表按添加时间升序：核验会不停刷 updatedAt，用它排序会让行乱跳
    expect((await localRootRepo.list()).map((r) => r.displayName)).toEqual(['Download', 'Movies']);

    const again = root('content://tree/primary:Movies', {
      addedAt: 30,
      state: 'revoked',
      updatedAt: 99,
    });
    expect(again.id).toBe(root('content://tree/primary:Movies').id);
    await localRootRepo.save(again);
    expect(await localRootRepo.count()).toBe(2);
    expect((await localRootRepo.get(again.id))?.state).toBe('revoked');
    // 同名不同目录不是一回事：uri 不同 → id 不同（Web 侧 uri 带 nonce 正是为了这个）
    expect(root('local-fs:Movies#1').id).not.toBe(root('local-fs:Movies#2').id);
  });

  it('目录句柄随记录原样进出，不会被序列化削平', async () => {
    await getDb();
    // 只放一个 Date 作探针：结构化克隆认得 Date，JSON 往返会把它变成字符串。
    // 真实句柄是平台对象（JSON 直接削成 `{}`），这里用可断言的等价物钉住"不走 JSON"。
    const handle = { name: 'Movies', since: new Date(1_700_000_000_000) };
    await localRootRepo.save(root('local-fs:Movies#h', { handle }));
    const back = await localRootRepo.get(stableId('lr', 'local-fs:Movies#h'));
    const restored = back?.handle as { name?: string; since?: Date } | null | undefined;
    expect(restored).toBeTruthy();
    expect(restored?.name).toBe('Movies');
    expect(restored?.since instanceof Date).toBe(true);
    expect(restored?.since?.getTime()).toBe(1_700_000_000_000);
  });

  it('全新建库同样带 localRoots，且重复打开不重建（升级回调幂等）', async () => {
    const db = await getDb();
    expect(db.objectStoreNames.contains(STORE_NAMES.localRoots)).toBe(true);
    expect(await localRootRepo.list()).toEqual([]);

    resetDbConnection();
    const again = await getDb();
    expect(again.objectStoreNames.contains(STORE_NAMES.localRoots)).toBe(true);
    expect(await localRootRepo.count()).toBe(0);
  });
});
