import { beforeEach, describe, expect, it } from 'vitest';

import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import {
  downloadProgressKeyOf,
  localFileVersionKeyOf,
  recordProgress,
  webProgressKeyOf,
} from '@/services/playbackProgressService';
import { backupService, summarizeBackup } from '@/services/backupService';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import type { BackupFile, PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 逐版本进度的备份接线（PL-02 决策 V4，备份 schemaVersion 6）
 *
 * 只带 `origin === 'web'` 那族，理由不是省体积：本地/下载的版本键是本机随机 id
 * （`fileId` / `taskId`），搬到别的设备指不到任何东西，收下只会让陌生位置冒充本机进度。
 * 于是这里最该钉的两条是：**导出漏掉另两族**、**覆盖导入不得顺手删掉本机另两族的行**。
 */

const NOW = 1_700_000_000_000;
const TITLE = '士兵突击';

function webRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'whatever-the-file-says',
    origin: 'web',
    showKey: 's:伪造#9',
    season: 9,
    episodeNumber: 3,
    episodeId: 'src-a:m1:0:3',
    sourceId: 'src-a',
    mediaId: 'src-a:m1',
    lineId: 'src-a:m1:0',
    taskId: '外来任务 id',
    fileId: '外来文件 id',
    fileRevision: 4,
    rootId: '外来根 id',
    positionSec: 300,
    durationSec: 600,
    finished: false,
    rev: 3,
    sessionId: 'other-device',
    title: TITLE,
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    ...overrides,
  };
}

function skeleton(rows: unknown[]): BackupFile {
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion: 'test',
    exportedAt: NOW,
    sources: [],
    favorites: [],
    history: [],
    settings: null,
    downloads: [],
    lives: [],
    epgSources: [],
    channelPrefs: [],
    reminders: [],
    kvEntries: [],
    skipMarks: [],
    subscriptions: [],
    playbackProgress: rows as unknown as PlaybackProgressRecord[],
  };
}

async function exportBackup(): Promise<BackupFile> {
  const blob = await backupService.exportData({ includeCredentials: true });
  return JSON.parse(await blob.text()) as BackupFile;
}

beforeEach(async () => {
  await resetAll();
});

describe('备份 · playbackProgress（schemaVersion 6）', () => {
  it('导出只带在线那族，另两族一条都不走（决策 V4）', async () => {
    await recordProgress({ origin: 'web', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 100, durationSec: 600, finished: false });
    await recordProgress({ origin: 'download', taskId: 'task-1', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 200, durationSec: 600, finished: false });
    await recordProgress({ origin: 'local', fileId: 'file-1', rootId: 'root-1', episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });
    expect(await playbackProgressRepo.count()).toBe(3);

    const backup = await exportBackup();
    expect(backup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(backup.playbackProgress).toHaveLength(1);
    expect(backup.playbackProgress[0]).toMatchObject({ origin: 'web', positionSec: 100 });
    expect(summarizeBackup(backup).playbackProgress).toBe(1);
  });

  it('导入按字段重算主键与作品键，外来 id / taskId / rootId 一律不照抄', async () => {
    const report = await backupService.importData(skeleton([webRow()]), 'overwrite');
    expect(report.playbackProgress).toBe(1);

    const rows = await playbackProgressRepo.listByShow('s:士兵突击#0');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.id).toBe(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3'));
    expect(row.showKey).toBe('s:士兵突击#0');
    // 另两族的键位留着，`purgeRoot` 就会按别人的根删本机行
    expect([row.taskId, row.fileId, row.fileRevision, row.rootId]).toEqual([null, null, null, '']);
    // 会话 id 沿用来源设备：本机下一次写是「别的会话 + 更新时刻」，闸门照常生效
    expect(row.sessionId).toBe('other-device');
  });

  it('非 web 域、缺必需格、位置/时长不可信的行整批丢弃（宁缺勿脏）', async () => {
    const dirty = [
      webRow({ id: 'x1' }),
      webRow({ origin: 'local', episodeId: 'x2', sourceId: 's', mediaId: 'm' }),
      webRow({ origin: 'download', episodeId: 'x3', sourceId: 's', mediaId: 'm', taskId: 't' }),
      webRow({ episodeId: null }),
      webRow({ sourceId: '' }),
      webRow({ positionSec: -1 }),
      webRow({ durationSec: 0 }),
      'not-a-record',
    ];
    const report = await backupService.importData(skeleton(dirty), 'overwrite');
    expect(report.playbackProgress).toBe(1);
    expect(await playbackProgressRepo.count()).toBe(1);
  });

  it('覆盖导入只清在线那族：本机本地/下载进度不被牵连', async () => {
    await recordProgress({ origin: 'download', taskId: 'task-1', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 200, durationSec: 600, finished: false });
    await recordProgress({ origin: 'local', fileId: 'file-1', rootId: 'root-1', episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });
    // 本机又看了别的在线集：覆盖语义下它该消失，但另两族不该陪葬
    await recordProgress({ origin: 'web', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:9', episodeNumber: 9, title: TITLE, positionSec: 10, durationSec: 600, finished: false });

    const report = await backupService.importData(skeleton([webRow()]), 'overwrite');
    expect(report.playbackProgress).toBe(1);

    expect(await playbackProgressRepo.count()).toBe(3);
    expect(await playbackProgressRepo.get(downloadProgressKeyOf('task-1'))).not.toBeNull();
    expect(await playbackProgressRepo.get(localFileVersionKeyOf('file-1'))).not.toBeNull();
    expect(await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:9'))).toBeNull();
  });

  it('合并模式以文件为准覆盖同键，异键并存', async () => {
    await recordProgress({ origin: 'web', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 100, durationSec: 600, finished: false });

    const backup = skeleton([webRow({ positionSec: 480, finished: true }), webRow({ episodeId: 'src-a:m1:0:4', episodeNumber: 4, positionSec: 60 })]);
    const report = await backupService.importData(backup, 'merge');
    expect(report.playbackProgress).toBe(2);

    const rows = await playbackProgressRepo.listByShow('s:士兵突击#0');
    expect(rows).toHaveLength(2);
    const hit = await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3'));
    expect(hit).toMatchObject({ positionSec: 480, finished: true });
  });

  it('预览给出「逐版本续播」差量行，且只比在线那族', async () => {
    await recordProgress({ origin: 'download', taskId: 'task-1', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 200, durationSec: 600, finished: false });
    const preview = await backupService.previewImport(skeleton([webRow()]), 'overwrite');
    const row = preview.rows.find((item) => item.label === '逐版本续播');
    expect(row).toMatchObject({ added: 1, overwritten: 0, removed: 0 });
  });

  it('v5 及更早的备份没有这一域：导入后进度表保持为空，其它域照常恢复', async () => {
    // 旧备份是「没有这个字段」，不是「字段为空数组」：得真的把键删掉才叫 v5 现场
    const legacy: Record<string, unknown> = { ...skeleton([]), schemaVersion: 5 };
    delete legacy.playbackProgress;

    const report = await backupService.importData(legacy as unknown as BackupFile, 'overwrite');
    expect(report.playbackProgress).toBe(0);
    expect(await playbackProgressRepo.count()).toBe(0);
  });
});
