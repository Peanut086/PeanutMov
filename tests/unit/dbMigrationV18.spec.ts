import { openDB, type IDBPDatabase } from 'idb';
import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection, withTx } from '@/db/index';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { upgrade } from '@/db/migrations';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { STORE_NAMES, type CinemaDB } from '@/db/schema';
import { backupService } from '@/services/backupService';
import { LOCAL_SCAN_ISSUE_CAP, BACKUP_SCHEMA_VERSION, DB_NAME, DB_VERSION } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { HistoryRecord, RelinkItem, WorkHistoryRecord } from '@/types';

import { dropNewerStores, tick } from './helpers';

/**
 * DB v18（IM-04 批次 B：扫描逐条证据）升级链路。
 *
 * 本代钉四件事：
 * ① 升级只加表，`history` / `workHistory` / `kv` / 上一代（v17）的 `relinkItems` 一行不少——
 *    证据表是样本，不是任何表的来源；
 * ② **迁移不回填，也不顺手发起扫描**：证据只有「真枚举到一个读不动的目录 / 一个不收的扩展名」
 *    才产得出，升级当场两者都没有。老库升完报告仍是批次 A 的「知道有几条、不知道是哪条」；
 * ③ 主键是 `stableId('lsi', rootId, kind, relativePath)`——**不含 runId**，所以续扫换轮
 *    不会把上一段攒下的证据变成孤儿行（同路径再撞是覆盖写）；
 * ④ 整表**不进备份**：可由重算重扫重建，且 `relativePath` 换机后指向别的内容。
 */

/** 老客户端（v17）的升级回调：跑完全部 v17 逻辑后抹掉 v18 才有的 store */
function upgradeToV17(...args: Parameters<typeof upgrade>): void {
  const [db, oldVersion, newVersion, tx] = args;
  upgrade(db, oldVersion, newVersion, tx);
  dropNewerStores(db, 17);
}

async function openAsV17(): Promise<IDBPDatabase<CinemaDB>> {
  return openDB<CinemaDB>(DB_NAME, 17, { upgrade: upgradeToV17 });
}

function historyRow(sourceId: string, mediaId: string): HistoryRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:line-1:3`,
    episodeNumber: 3,
    title: '士兵突击',
    posterUrl: null,
    positionSec: 180,
    durationSec: 2_700,
    progress: 0.066,
    finished: false,
    totalEpisodes: 30,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function workRow(id: string): WorkHistoryRecord {
  return {
    id,
    title: id,
    posterUrl: null,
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
    updatedAt: 1_000,
  };
}

/** 上一代（v17）的暂存行夹具：升完之后必须原样活着 */
function relinkRow(): RelinkItem {
  return {
    id: 'ri-v18-1',
    sessionId: 'sess-v18',
    kind: 'file',
    rootIndex: 0,
    portableKey: 'bk-file:0:MovieA/a.mp4',
    rootName: 'Movies',
    rootId: 'root-a',
    fileId: 'file-1',
    workId: null,
    match: 'matched',
    matchLevel: 'path',
    payload: null,
    note: null,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

beforeEach(async () => {
  // 同 v11~v17 那几份：本文件自己控制开库版本号，`resetAll()` 会把连接停在 `DB_VERSION`
  await deleteDatabase();
  resetDbConnection();
});

describe('DB v18：localScanIssues（扫描逐条证据）', () => {
  it('v17 老库升到 v18：新表就位，既有表一行不少', async () => {
    const db17 = await openAsV17();
    await db17.put(STORE_NAMES.history, historyRow('demo', 'soldier'));
    await db17.put(STORE_NAMES.workHistory, workRow('士兵突击'));
    await db17.put(STORE_NAMES.relinkItems, relinkRow());
    await db17.put(STORE_NAMES.kv, { key: 'app-settings', value: { schemaVersion: 1 }, updatedAt: 1 });
    expect(db17.objectStoreNames.contains(STORE_NAMES.localScanIssues)).toBe(false);
    db17.close();
    await tick();
    resetDbConnection();

    const db = await openDB<CinemaDB>(DB_NAME, DB_VERSION, { upgrade });
    const shape = await (async () => {
      try {
        const tx = db.transaction(['localScanIssues', 'history', 'workHistory', 'relinkItems', 'kv'], 'readonly');
        const store = tx.objectStore(STORE_NAMES.localScanIssues);
        // 静态属性在任何 await 之前读完（事务转 inactive 后摸 store/index 会 TransactionInactiveError）
        const statics = {
          hasIssues: db.objectStoreNames.contains(STORE_NAMES.localScanIssues),
          keyPath: store.keyPath,
          indexes: [...store.indexNames],
          historyCount: await tx.objectStore(STORE_NAMES.history).count(),
          workHistoryCount: await tx.objectStore(STORE_NAMES.workHistory).count(),
          relinkCount: await tx.objectStore(STORE_NAMES.relinkItems).count(),
          kvCount: await tx.objectStore(STORE_NAMES.kv).count(),
        };
        await tx.done;
        return statics;
      } finally {
        db.close();
      }
    })();
    await tick();

    // 钉「至少到 18」而不是字面 18：v19（HI-02 片单）之后 DB_VERSION 还会走，
    // 本代只保证「升得到 18」，最新一代的精确钉法在 v19 那份
    expect(DB_VERSION).toBeGreaterThanOrEqual(18);
    expect(shape.hasIssues).toBe(true);
    // 主键是路径派生的稳定串（决策：续扫换轮不能把证据变成孤儿）
    expect(shape.keyPath).toBe('id');
    // 只建 by-root：报告与队列都是「一个根一次取一页」，`by-run` 没有消费面（升级规则 1）
    expect(shape.indexes).toEqual(['by-root']);
    // 四张表原样活着：证据只是样本，升级不该动任何人的账
    expect(shape.historyCount).toBe(1);
    expect(shape.workHistoryCount).toBe(1);
    expect(shape.relinkCount).toBe(1);
    expect(shape.kvCount).toBe(1);
  });

  it('迁移不回填：老库有台账有文件，升完证据表仍是空的（证据要真扫一遍才产得出）', async () => {
    const db17 = await openAsV17();
    await db17.put(STORE_NAMES.history, historyRow('demo', 'soldier'));
    await db17.put(STORE_NAMES.localFiles, {
      id: 'file-1',
      rootId: 'root-a',
      relativePath: 'MovieA/a.mp4',
      name: 'a.mp4',
      ext: 'mp4',
      kind: 'video',
      documentId: null,
      mimeType: null,
      size: 10,
      mtimeMs: null,
      firstSeenAt: 1,
      lastSeenAt: 1,
      lastScanId: 'run-1',
    });
    db17.close();
    await tick();
    resetDbConnection();

    const db = await getDb();
    // 同上面那条：升到的是「当前代」而不是字面 18
    expect(db.version).toBe(DB_VERSION);
    expect(await localScanIssueRepo.listByRoot('root-a')).toEqual([]);
    expect(await historyRepo.count()).toBe(1);
  });

  it('升级后的库直接能写证据：同根同路径是覆盖，跨根隔离，按根清账', async () => {
    await getDb();
    const mk = (rootId: string, path: string) => ({
      id: stableId('lsi', rootId, 'ext_skipped', path),
      rootId,
      runId: 'run-2',
      kind: 'ext_skipped' as const,
      relativePath: path,
      code: null,
      detail: 'txt',
      at: 2_000,
    });
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch([mk('root-a', 'a.txt'), mk('root-a', 'b.txt'), mk('root-b', 'c.txt')], tx),
    );
    expect((await localScanIssueRepo.listByRoot('root-a')).map((r) => r.relativePath).sort()).toEqual([
      'a.txt',
      'b.txt',
    ]);
    expect(await localScanIssueRepo.deleteByRoot('root-a')).toBe(2);
    expect(await localScanIssueRepo.listByRoot('root-a')).toEqual([]);
    expect(await localScanIssueRepo.listByRoot('root-b')).toHaveLength(1);
  });

  it('证据表不进备份：备份里没有 localScanIssues 键，schema 版本不因本域上抬', async () => {
    await getDb();
    await historyRepo.save(historyRow('demo', 'soldier'));
    await workHistoryRepo.saveMany([workRow('士兵突击')]);

    const text = await (await backupService.exportData({ includeCredentials: false })).text();
    const payload = JSON.parse(text) as Record<string, unknown>;
    expect(payload['schemaVersion']).toBe(BACKUP_SCHEMA_VERSION);
    // 事实行照旧进（history 在备份里），派生样本不进
    expect(payload['history']).toBeInstanceOf(Array);
    expect(Object.keys(payload)).not.toContain('localScanIssues');
    // 上限口径：证据是「一轮最多留这么多条样本」，界面上的条数仍取台账计数
    expect(LOCAL_SCAN_ISSUE_CAP).toBeGreaterThan(0);
  });

  it('装过 v18 的设备开回 v17 是版本过低而不是静默少表（降级需清应用数据）', async () => {
    await getDb();
    const error = await openDB(DB_NAME, 17, { upgrade: () => undefined }).catch((e: unknown) => e);
    expect((error as DOMException).name).toBe('VersionError');
  });
});
