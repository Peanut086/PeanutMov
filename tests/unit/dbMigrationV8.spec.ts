import { openDB } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { skipMarkRepo } from '@/db/repositories/skipMarkRepo';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import type { SkipMarkRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v8（B-06 片头/片尾标记表）升级链路。
 *
 * 这一步把标记从 `kv` 的散装 JSON 挪进真正的 store，风险集中在两处：
 * 升级不能碰任何既有数据（用户的收藏/历史/源），以及老库升上来必须立刻能读写
 * `by-show` 复合索引——投影取候选全靠它，缺索引时 `listByShow` 直接抛错，
 * 表现是"标记全没了"而不是报错。
 */

/** 老客户端（v7）的升级回调：跑完全部 v7 逻辑后抹掉 v8 才有的 store，还原真实老库形态 */
function upgradeToV7(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 7);
}

function mark(episodeNumber: number, updatedAt: number): SkipMarkRecord {
  return {
    id: `skip-${episodeNumber}`,
    showKey: 's:破刃之剑#2',
    season: 2,
    episodeNumber,
    introEndSec: 90,
    creditsStartSec: 540,
    refDurationSec: 600,
    originMediaId: 'src-1:item-1',
    source: 'manual',
    verified: true,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe('DB v8：skipMarks（片头/片尾标记）', () => {
  beforeEach(async () => {
    await deleteDatabase();
    resetDbConnection();
  });

  it('v7 老库升级后 store 与索引都在，既有数据一条没丢，升级本身不写数据', async () => {
    const db7 = await openDB<CinemaDB>(DB_NAME, 7, { upgrade: upgradeToV7 });
    expect(db7.objectStoreNames.contains(STORE_NAMES.skipMarks)).toBe(false);
    await db7.put(STORE_NAMES.kv, { key: 'skipmark:legacy-1', value: { introEndSec: 90 }, updatedAt: 1 });
    await db7.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    db7.close();
    await tick();

    const db8 = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    expect(db8.objectStoreNames.contains(STORE_NAMES.skipMarks)).toBe(true);
    // 升级窗口只建表不搬数据（搬表在 skipMarkService.migrateLegacyKvMarks，事务里读不到业务数据）
    expect(await db8.count(STORE_NAMES.skipMarks)).toBe(0);
    expect(await db8.count(STORE_NAMES.kv)).toBe(2);
    const tx = db8.transaction(STORE_NAMES.skipMarks, 'readonly');
    const store = tx.objectStore(STORE_NAMES.skipMarks);
    expect([...store.indexNames].sort()).toEqual(['by-show', 'by-updated']);
    expect(store.keyPath).toBe('id');
    await tx.done;
    db8.close();
    await tick();
  });

  it('升上来的库通过仓储可直接读写，by-show 只捞得到本作品的集', async () => {
    const db7 = await openDB<CinemaDB>(DB_NAME, 7, { upgrade: upgradeToV7 });
    db7.close();
    await tick();
    resetDbConnection();

    const db8 = await getDb();
    expect(db8.objectStoreNames.contains(STORE_NAMES.skipMarks)).toBe(true);

    await skipMarkRepo.save(mark(1, 10));
    await skipMarkRepo.save(mark(2, 20));
    await skipMarkRepo.save(mark(-1, 5));
    await skipMarkRepo.save({ ...mark(3, 30), showKey: 's:别的剧#1' });

    const show = await skipMarkRepo.listByShow('s:破刃之剑#2');
    // 集号升序，含整季通用条（-1），不含别的剧
    expect(show.map((row) => row.episodeNumber)).toEqual([-1, 1, 2]);
    expect((await skipMarkRepo.list()).map((row) => row.updatedAt)).toEqual([30, 20, 10, 5]);
    expect(await skipMarkRepo.count()).toBe(4);
    // 同一季集重复标记落在同一条上（主键由 showKey + 集号派生）
    await skipMarkRepo.save({ ...mark(1, 99), introEndSec: 100 });
    expect(await skipMarkRepo.count()).toBe(4);
    expect((await skipMarkRepo.get(mark(1, 99).id))?.introEndSec).toBe(100);
  });

  it('全新建库（oldVersion 0）同样带 skipMarks store', async () => {
    const db = await getDb();
    expect(db.objectStoreNames.contains(STORE_NAMES.skipMarks)).toBe(true);
    expect(await skipMarkRepo.list()).toEqual([]);
  });

  it('重复打开同一版本不再触发建表（升级回调幂等）', async () => {
    await getDb();
    resetDbConnection();
    const again = await getDb();
    expect(again.objectStoreNames.contains(STORE_NAMES.skipMarks)).toBe(true);
    expect(await skipMarkRepo.count()).toBe(0);
  });
});
