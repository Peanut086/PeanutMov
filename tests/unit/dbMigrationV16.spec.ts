import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection } from '@/db/index';
import { historyRepo } from '@/db/repositories/historyRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { upgrade } from '@/db/migrations';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION, HISTORY_MAX, WORK_HISTORY_MAX } from '@/shared/constants';
import type { HistoryRecord, PlaybackProgressRecord, WorkHistoryRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v16（HI-01 作品级观看记录投影）升级链路。
 *
 * 这张表与 v15 是一对：v15 存事实（一行 = 一个版本），v16 存投影（一行 = 一部作品的一张卡）。
 * 本代钉四件事：
 * ① 升级只加表，`history` 与 `playbackProgress` 一行不少——投影坏了两张事实表还能重算；
 * ② **迁移不回填**：投影要从两张表现算再折叠手动合并边，全是业务读，versionchange 里做不了；
 *    建卡是 `workHistoryService.rebuild()` 的动作（批次 C），不是迁移的；
 * ③ 主键是**作品键**（折叠合并边后的根标题），不是 `workId` 也不是 mediaId——后者一部剧会有多条；
 * ④ 整表**不进备份**：派生数据，换机后由那台机器自己的事实表算出来才可信
 *    （与 v9~v14 同规，与 v15 的「只收 web 域」不同——那张表里躺着用户真实看过的位置）。
 */

/** 老客户端（v15）的升级回调：跑完全部 v15 逻辑后抹掉 v16 才有的 store */
function upgradeToV15(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 15);
}

async function openAsV15(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 15, { upgrade: upgradeToV15 });
}

function historyRow(sourceId: string, mediaId: string, episodeNumber: number): HistoryRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:line-1:${episodeNumber}`,
    episodeNumber,
    title: '士兵突击',
    posterUrl: 'https://example.com/p.jpg',
    positionSec: episodeNumber * 60,
    durationSec: 2_700,
    progress: 0.5,
    finished: false,
    totalEpisodes: 30,
    createdAt: 1_000,
    updatedAt: 1_000 + episodeNumber,
  };
}

function progressRow(id: string, origin: PlaybackProgressRecord['origin'], updatedAt: number): PlaybackProgressRecord {
  return {
    id,
    origin,
    showKey: 'm:soldier',
    season: 1,
    episodeNumber: 3,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId: null,
    fileRevision: null,
    rootId: '',
    positionSec: 120,
    durationSec: 2_700,
    finished: false,
    rev: 0,
    sessionId: 'session-a',
    title: '士兵突击',
    createdAt: 1_000,
    updatedAt,
  };
}

function workRow(id: string, updatedAt: number, overrides: Partial<WorkHistoryRecord> = {}): WorkHistoryRecord {
  return {
    id,
    title: '士兵突击',
    posterUrl: 'https://example.com/p.jpg',
    season: 1,
    episodeNumber: 3,
    nav: { origin: 'web', sourceId: 'demo', mediaId: 'soldier', episodeId: 'e3', lineId: 'l1', taskId: null, fileId: null },
    positionSec: 180,
    durationSec: 2_700,
    progress: 0.066,
    finished: false,
    historyIds: ['demo:soldier'],
    showKeys: ['m:soldier'],
    createdAt: 1_000,
    updatedAt,
    ...overrides,
  };
}

beforeEach(async () => {
  // 同 v11~v15 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v16：workHistory（作品级观看记录投影）', () => {
  it('v15 老库升到 v16：新表就位，history 与 playbackProgress 一行不少', async () => {
    const db15 = await openAsV15();
    await db15.put(STORE_NAMES.history, historyRow('demo', 'soldier', 7));
    await db15.put(STORE_NAMES.playbackProgress, progressRow('web:demo:soldier:e7', 'web', 2_000));
    await db15.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db15.objectStoreNames.contains(STORE_NAMES.workHistory)).toBe(false);
    db15.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['workHistory', 'history', 'playbackProgress', 'kv'], 'readonly');
        const store = tx.objectStore(STORE_NAMES.workHistory);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasWorkHistory: db.objectStoreNames.contains(STORE_NAMES.workHistory),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          historyCount: await tx.objectStore(STORE_NAMES.history).count(),
          progressCount: await tx.objectStore(STORE_NAMES.playbackProgress).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 上一代（v16）只钉「至少到 16」：最新一代（v17，BK-02）的精确断言在 v17 那份用例里
    expect(DB_VERSION).toBeGreaterThanOrEqual(16);
    expect(shape.hasWorkHistory).toBe(true);
    // 主键是作品键（决策 W1：整部剧一张卡），不是 workId / mediaId
    expect(shape.keyPath).toBe('id');
    // 只建 by-updated：分组排序与超限淘汰同一个口子，没有预留位（升级规则 1）
    expect(shape.indexes).toEqual(['by-updated']);
    // 两张事实表原样活着：投影坏了还能重算，靠的就是它们没被碰过
    expect(shape.historyCount).toBe(1);
    expect(shape.progressCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库两张事实表都有行，升完投影表仍是空的（建卡是服务层的 rebuild）', async () => {
    const db15 = await openAsV15();
    await db15.put(STORE_NAMES.history, historyRow('demo', 'soldier', 7));
    await db15.put(STORE_NAMES.history, historyRow('demo', 'langya', 3));
    await db15.put(STORE_NAMES.playbackProgress, progressRow('web:demo:soldier:e7', 'web', 2_000));
    db15.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    // 钉「升到当前代」而不是字面 16：本代之后 DB_VERSION 还会走（v17 起就是 17）
    expect(db.version).toBe(DB_VERSION);
    expect(await workHistoryRepo.count()).toBe(0);
    expect(await historyRepo.count()).toBe(2);
    expect(await playbackProgressRepo.count()).toBe(1);
  });

  it('升级后的库直接能写卡：同作品键是覆盖不是加行，迟到写被闸门挡住', async () => {
    await getDb();
    expect(await workHistoryRepo.putKeepNewer(workRow('士兵突击', 3_000))).toBe(true);
    // 一行 = 一部作品：同键再写是覆盖
    expect(await workHistoryRepo.putKeepNewer(workRow('士兵突击', 4_000, { positionSec: 900 }))).toBe(true);
    expect(await workHistoryRepo.count()).toBe(1);
    expect((await workHistoryRepo.get('士兵突击'))?.positionSec).toBe(900);
    // 迟到的旧读数（另一条写穿链路先落了新卡）整行不写
    expect(await workHistoryRepo.putKeepNewer(workRow('士兵突击', 3_500, { positionSec: 10 }))).toBe(false);
    expect((await workHistoryRepo.get('士兵突击'))?.positionSec).toBe(900);

    await workHistoryRepo.putKeepNewer(workRow('琅琊榜', 5_000));
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['琅琊榜', '士兵突击']);
  });

  it('投影表不进备份：备份里没有 workHistory 键，schema 版本不因本域上抬', async () => {
    await getDb();
    await historyRepo.save(historyRow('demo', 'soldier', 7));
    await playbackProgressRepo.saveMany([progressRow('web:demo:soldier:e7', 'web', 2_000)]);
    await workHistoryRepo.saveMany([workRow('士兵突击', 2_000)]);

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    // 事实行照旧进（v15 的 web 域），派生卡不进
    expect((payload['playbackProgress'] as PlaybackProgressRecord[] | undefined)?.map((r) => r.id)).toEqual([
      'web:demo:soldier:e7',
    ]);
    expect(Object.keys(payload)).not.toContain('workHistory');
    // 上限口径：投影是「作品」量级，闸门必须宽于 history，否则裁卡早于裁事实行
    expect(WORK_HISTORY_MAX).toBeGreaterThan(HISTORY_MAX);
  });

  it('装过 v16 的设备开回 v15 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    await workHistoryRepo.saveMany([workRow('士兵突击', 2_000)]);

    const error = await openDB(DB_NAME, 15, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
