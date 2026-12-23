import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { updateRadarRepo } from '@/db/repositories/updateRadarRepo';
import { backupService } from '@/services/backupService';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import type { UpdateRadarRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v22（F01：剧集更新雷达）升级链路。
 *
 * 本代钉四件事：
 * ① 升级只加一张表，`collections` / `offlinePlans` / `kv` 一行不少——雷达是下载与聚合之上的
 *    读数台账，不反过来改写任何既有域；
 * ② **迁移不回填**：追更记录只能由用户点「追这部剧」建出来，老库里没有「等着被转正的追更清单」；
 *    收藏与历史都不算追更（追更是「我会回来看有没有新集」这个明确动作，不能从看过推断）；
 * ③ 只建 `by-next-check`：检查轮次唯一的批量读法是「到点的先查」，走这个索引的 upperBound 游标。
 *    不给 `title` / `mediaId` 建索引——整表只有几十行（`RADAR_MAX_WORKS` 封顶），
 *    雷达页那条倒序读在内存里排比多养一个删不掉的索引便宜（升级规则 1）；
 * ④ **不进备份**：行里是 `mediaId` / `sourceIds` / 事件上的 `batchId` 这些本机 id，换机搬过去会指向
 *    别的东西；而「追这部剧」这件事靠片名 + 年份就能在另一台机器上重建。导出侧没有
 *    `updateRadar` 节点（`src/types/backup.ts` + `backupService` 白名单），末条用例钉住这一点。
 */

/** 老客户端（v21）的升级回调：跑完全部 v21 逻辑后抹掉 v22 才有的 store */
function upgradeToV21(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 21);
}

async function openAsV21(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 21, { upgrade: upgradeToV21 });
}

function rowOf(workKey: string, nextCheckAt: number, over: Partial<UpdateRadarRecord> = {}): UpdateRadarRecord {
  return {
    workKey,
    title: `追更 ${workKey}`,
    year: 2020,
    season: null,
    mediaId: 'src-a:m1',
    sourceIds: ['src-a'],
    enabled: true,
    notify: true,
    autoDownload: false,
    lastKnownEpisode: 12,
    lastFingerprint: `-:12:src-a`,
    nextCheckAt,
    lastCheckedAt: nextCheckAt - 1_000,
    lastError: null,
    seenAt: null,
    events: [{ at: nextCheckAt - 1_000, kind: 'no-change', episode: 12, text: '仍到第 12 集', batchId: null }],
    createdAt: nextCheckAt,
    updatedAt: nextCheckAt,
    ...over,
  };
}

beforeEach(async () => {
  // 同 v11~v21 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v22：updateRadar（更新雷达台账）', () => {
  it('v21 老库升到 v22：新表就位且结构如设计，既有表一行不少', async () => {
    const db21 = await openAsV21();
    await db21.put(STORE_NAMES.collections, { id: 'col-1', name: '周末看', note: null, createdAt: 1, updatedAt: 2 });
    await db21.put(STORE_NAMES.offlinePlans, {
      id: 'p-1',
      workKey: 'w-1',
      mediaId: 'src-a:m1',
      sourceId: 'src-a',
      title: '片单 1',
      mode: 'next-episodes',
      targetHours: null,
      requestedCount: 6,
      quality: 'max',
      maxBytes: null,
      episodeIds: [],
      estimatedBytes: 1,
      unknownBytesCount: 0,
      batchIds: [],
      status: 'draft',
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
    });
    await db21.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db21.objectStoreNames.contains(STORE_NAMES.updateRadar)).toBe(false);
    db21.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['updateRadar', 'collections', 'offlinePlans', 'kv'], 'readonly');
        const store = tx.objectStore(STORE_NAMES.updateRadar);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasRadar: db.objectStoreNames.contains(STORE_NAMES.updateRadar),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          indexKeyPath: store.index('by-next-check').keyPath,
          collectionsCount: await tx.objectStore(STORE_NAMES.collections).count(),
          plansCount: await tx.objectStore(STORE_NAMES.offlinePlans).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 本代是最新一代，精确钉住；v21 那份用例只钉「到 21」
    expect(DB_VERSION).toBe(22);
    expect(shape.hasRadar).toBe(true);
    // 主键就是作品键：一部剧一行，不需要再造一个synthetic id
    expect(shape.keyPath).toBe('workKey');
    expect(shape.indexes).toEqual(['by-next-check']);
    expect(shape.indexKeyPath).toBe('nextCheckAt');
    // 上一代的用户数据与 kv 原样活着
    expect(shape.collectionsCount).toBe(1);
    expect(shape.plansCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有满桌片单与片记，升完雷达仍是空的', async () => {
    const db21 = await openAsV21();
    await db21.put(STORE_NAMES.collections, { id: 'col-a', name: 'A 单', note: null, createdAt: 1, updatedAt: 1 });
    await db21.put(STORE_NAMES.collections, { id: 'col-b', name: 'B 单', note: null, createdAt: 1, updatedAt: 1 });
    db21.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await updateRadarRepo.count()).toBe(0);
    expect(await updateRadarRepo.list()).toEqual([]);
  });

  it('升级后的库直接能写：同作品键覆盖只有一行，到点读法按 nextCheckAt 升序', async () => {
    await getDb();
    await updateRadarRepo.save(rowOf('w-3', 3_000));
    await updateRadarRepo.save(rowOf('w-1', 1_000));
    await updateRadarRepo.save(rowOf('w-2', 2_000));

    // 雷达页整表读：最近更新在前（内存排序，不靠索引）
    expect((await updateRadarRepo.list()).map((row) => row.workKey)).toEqual(['w-3', 'w-2', 'w-1']);
    // 检查轮次读法：只取到点的、按到点先后排
    expect((await updateRadarRepo.listDue(2_500, 10)).map((row) => row.workKey)).toEqual(['w-1', 'w-2']);
    expect(await updateRadarRepo.listDue(500, 10)).toEqual([]);
    expect((await updateRadarRepo.listDue(9_000, 2)).length).toBe(2);

    // 就地推进读数：同键覆盖不产生第二行
    await updateRadarRepo.save(rowOf('w-1', 9_000, { lastKnownEpisode: 18 }));
    expect(await updateRadarRepo.count()).toBe(3);
    expect((await updateRadarRepo.get('w-1'))?.lastKnownEpisode).toBe(18);

    // 响应式代理对象直接写库会 DataCloneError，仓储层已把两个数组字段浅拷贝过
    const reactiveish = rowOf('w-4', 4_000);
    await updateRadarRepo.save({
      ...reactiveish,
      sourceIds: reactiveish.sourceIds.slice(),
      events: reactiveish.events.map((event) => ({ ...event })),
    });
    expect(await updateRadarRepo.get('w-4')).not.toBeNull();

    await updateRadarRepo.remove('w-3');
    expect(await updateRadarRepo.get('w-3')).toBeNull();
    await updateRadarRepo.clear();
    expect(await updateRadarRepo.count()).toBe(0);
  });

  it('装过 v22 的设备开回 v21 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    const error = await openDB(DB_NAME, 21, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });

  it('不进备份：导出文档里没有雷达节点，行内容一条都不出现', async () => {
    // 这条钉住本代的设计决定（文件头 ④）：`updateRadar` 刻意不加进备份结构，
    // 将来谁加了节点又没做跨机重映射，这条会先红——而不是悄悄把本机 id 搬到别机
    await getDb();
    await updateRadarRepo.save(rowOf('w-1', 1_000));

    const blob = await backupService.exportData({ includeCredentials: true });
    const text = await blob.text();
    const doc = JSON.parse(text) as Record<string, unknown>;
    expect(doc).not.toHaveProperty('updateRadar');
    expect(text).not.toContain('追更 w-1');
    expect(text).not.toContain('src-a:m1');
  });
});
