import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { offlinePlanRepo } from '@/db/repositories/offlinePlanRepo';
import { backupService } from '@/services/backupService';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { DB_NAME, DB_VERSION } from '@/shared/constants';
import type { OfflinePlanRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v21（F04：智能离线片单）升级链路。
 *
 * 本代钉四件事：
 * ① 升级只加一张表，`downloads` / `collections` / `kv` 一行不少——片单是下载之上的编排层，
 *    不反过来改写任务行；
 * ② **迁移不回填**：片单只能由用户点「生成片单」建出来，老库里没有「等着被转正的离线计划」；
 * ③ 只建 `by-created`：台账页唯一的读法是「最近生成的排前面」。不给 `mediaId` / `workKey` 建索引
 *    ——反查一张片单只有几十字节，全表扫比多一个删不掉的索引便宜（升级规则 1）；
 * ④ **不进备份**：行里全是本机 id（`mediaId` / `episodeIds` / `batchIds`），换机搬过去会指向
 *    别的东西，重生成一遍比搬台账更正确。导出侧根本没有 `offlinePlans` 这个节点
 *    （`src/types/backup.ts` 的文档结构 + `backupService` 的白名单），要搬得先加节点；
 *    本代刻意不加，也就没有「备份里多一节没人读的东西」（末条用例钉住）。
 */

/** 老客户端（v20）的升级回调：跑完全部 v20 逻辑后抹掉 v21 才有的 store */
function upgradeToV20(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 20);
}

async function openAsV20(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 20, { upgrade: upgradeToV20 });
}

function planRow(id: string, createdAt: number, over: Partial<OfflinePlanRecord> = {}): OfflinePlanRecord {
  return {
    id,
    workKey: `w-${id}`,
    mediaId: 'src-a:m1',
    sourceId: 'src-a',
    title: `片单 ${id}`,
    mode: 'next-episodes',
    targetHours: null,
    requestedCount: 6,
    quality: 'max',
    maxBytes: null,
    episodeIds: ['src-a:m1:e1', 'src-a:m1:e2'],
    estimatedBytes: 1_200_000_000,
    unknownBytesCount: 0,
    batchIds: [],
    status: 'draft',
    lastError: null,
    createdAt,
    updatedAt: createdAt,
    ...over,
  };
}

beforeEach(async () => {
  // 同 v11~v20 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v21：offlinePlans（离线片单台账）', () => {
  it('v20 老库升到 v21：新表就位且结构如设计，既有表一行不少', async () => {
    const db20 = await openAsV20();
    await db20.put(STORE_NAMES.collections, { id: 'col-1', name: '周末看', note: null, createdAt: 1, updatedAt: 2 });
    await db20.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db20.objectStoreNames.contains(STORE_NAMES.offlinePlans)).toBe(false);
    db20.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['offlinePlans', 'collections', 'kv'], 'readonly');
        const store = tx.objectStore(STORE_NAMES.offlinePlans);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasOfflinePlans: db.objectStoreNames.contains(STORE_NAMES.offlinePlans),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          indexKeyPath: store.index('by-created').keyPath,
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

    // 钉「至少到 21」而不是字面 21：v22（F01 更新雷达）之后 DB_VERSION 还会走，
    // 精确值由最新一代那份用例（dbMigrationV22）负责
    expect(DB_VERSION).toBeGreaterThanOrEqual(21);
    expect(shape.hasOfflinePlans).toBe(true);
    expect(shape.keyPath).toBe('id');
    // 只有一个 by-created：台账没有第二种批量读法，不预留 by-media / by-work
    expect(shape.indexes).toEqual(['by-created']);
    expect(shape.indexKeyPath).toBe('createdAt');
    // 上一代的用户数据与 kv 原样活着
    expect(shape.collectionsCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有满桌片单与下载任务，升完台账仍是空的', async () => {
    const db20 = await openAsV20();
    await db20.put(STORE_NAMES.collections, { id: 'col-a', name: 'A 单', note: null, createdAt: 1, updatedAt: 1 });
    await db20.put(STORE_NAMES.collections, { id: 'col-b', name: 'B 单', note: null, createdAt: 1, updatedAt: 1 });
    db20.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    expect(db.version).toBe(DB_VERSION);
    expect(await offlinePlanRepo.count()).toBe(0);
    expect(await offlinePlanRepo.list()).toEqual([]);
  });

  it('升级后的库直接能写片单行：同 id 覆盖不产生第二行，list 按最近生成在前', async () => {
    await getDb();
    await offlinePlanRepo.save(planRow('p-1', 1_000));
    await offlinePlanRepo.save(planRow('p-2', 3_000));
    await offlinePlanRepo.save(planRow('p-3', 2_000));
    expect((await offlinePlanRepo.list()).map((row) => row.id)).toEqual(['p-2', 'p-3', 'p-1']);

    // 确认入队是同一行的覆盖写：状态与 batchIds 就地推进
    await offlinePlanRepo.save(planRow('p-2', 3_000, { status: 'queued', batchIds: ['b1'] }));
    expect(await offlinePlanRepo.count()).toBe(3);
    const stored = await offlinePlanRepo.get('p-2');
    expect(stored?.status).toBe('queued');
    expect(stored?.batchIds).toEqual(['b1']);

    // 响应式代理对象直接写库会 DataCloneError，仓储层已经浅拷贝过数组
    const reactiveish = planRow('p-4', 4_000);
    await offlinePlanRepo.save({ ...reactiveish, episodeIds: reactiveish.episodeIds.slice() });
    expect(await offlinePlanRepo.get('p-4')).not.toBeNull();

    await offlinePlanRepo.remove('p-1');
    expect(await offlinePlanRepo.get('p-1')).toBeNull();
    await offlinePlanRepo.clear();
    expect(await offlinePlanRepo.count()).toBe(0);
  });

  it('装过 v21 的设备开回 v20 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    const error = await openDB(DB_NAME, 20, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });

  it('不进备份：导出文档里没有片单节点，行内容一条都不出现', async () => {
    // 这条钉住本代的设计决定（文件头 ④）：`offlinePlans` 刻意不加进备份结构，
    // 将来谁加了节点又没做跨机重映射，这条会先红——而不是悄悄把本机 id 搬到别机
    await getDb();
    await offlinePlanRepo.save(planRow('p-1', 1_000, { batchIds: ['b1'] }));

    const blob = await backupService.exportData({ includeCredentials: true });
    const text = await blob.text();
    const doc = JSON.parse(text) as Record<string, unknown>;
    expect(doc).not.toHaveProperty('offlinePlans');
    expect(text).not.toContain('片单 p-1');
    expect(text).not.toContain('src-a:m1:e1');
  });
});
