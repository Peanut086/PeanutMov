import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { backupFileKeyOf } from '@/services/backupLocalLibrary';
import {
  KV_KEY_RELINK_SESSION,
  relinkJournalKeyOf,
  relinkStatsKeyOf,
} from '@/db/kvKeys';
import {
  downloadProgressKeyOf,
  localFileVersionKeyOf,
  recordProgress,
  webProgressKeyOf,
} from '@/services/playbackProgressService';
import { backupService, summarizeBackup } from '@/services/backupService';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import type { BackupFile, LocalFileEntry, LocalRootRecord, PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 逐版本进度的备份接线（PL-02 决策 V4，备份 schemaVersion 6；BK-02 起 v7）
 *
 * 主表 `playbackProgress` 只带 `origin === 'web'` 那族，理由不是省体积：下载的版本键是本机随机
 * id（`taskId`），搬到别的设备指不到任何东西，收下只会让陌生位置冒充本机进度。
 * BK-02 之后本地那族有了**能跨设备**的说法——`localLibrary` 段用便携键（根序号 + 相对路径）
 * 描述文件，所以本机本地进度随片库段走，不再整族丢弃；没有本地根时它仍然一条都不走。
 * 于是这里最该钉的是三条：**导出漏掉下载族**、**本地族改走片库段**、
 * **覆盖导入不得顺手删掉本机另两族的行**。
 */

const NOW = 1_700_000_000_000;
const TITLE = '士兵突击';

/** 在线那族的现场身份（`episodeId` 每条各填，它决定版本键） */
const WEB_ID = { origin: 'web' as const, sourceId: 'src-a', mediaId: 'src-a:m1', episodeNumber: 3, title: TITLE };

/** 取差异预览里的某一行；找不到就直接失败，别让断言退化成 `undefined` 上的宽松比较 */
function rowLabel(diff: Awaited<ReturnType<typeof backupService.previewImport>>, label: string) {
  const row = diff.rows.find((item) => item.label === label);
  if (!row) throw new Error(`预览里没有「${label}」这一行`);
  return row;
}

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
  it('导出主表只带在线那族：本机没有本地根时连片库段都不产生（决策 V4）', async () => {
    await recordProgress({ origin: 'web', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 100, durationSec: 600, finished: false });
    await recordProgress({ origin: 'download', taskId: 'task-1', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 200, durationSec: 600, finished: false });
    await recordProgress({ origin: 'local', fileId: 'file-1', rootId: 'root-1', episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });
    expect(await playbackProgressRepo.count()).toBe(3);

    const backup = await exportBackup();
    expect(backup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(backup.playbackProgress).toHaveLength(1);
    expect(backup.playbackProgress[0]).toMatchObject({ origin: 'web', positionSec: 100 });
    expect(summarizeBackup(backup).playbackProgress).toBe(1);
    // `file-1 / root-1` 只是凭空写的进度行，没有根也没有索引：片库段整个不写，而不是写个空壳
    expect(backup.localLibrary).toBeUndefined();
  });

  it('导入按字段重算主键与作品键，外来 id / taskId / rootId 一律不照抄', async () => {
    const report = await backupService.importData(skeleton([webRow()]), 'overwrite');
    expect(report.playbackProgress).toBe(1);

    const rows = await playbackProgressRepo.listByShow('s:士兵突击#0');
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.id).toBe(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3'));
    expect(row.showKey).toBe('s:士兵突击#0');
    // 另两族的键位留着，整根移除就会按别人的根标本机行（HI-03 批次 C 起 `purgeRoot` 只标不删）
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

  it('合并模式新者胜：备份更新才覆盖，本机更新则保留并计入报告（HI-03 批次 B，决策 V2）', async () => {
    // 本机两条在线进度：第 3 集比备份旧（该被覆盖），第 5 集比备份新（该被保留）
    await recordProgress({ ...WEB_ID, episodeId: 'src-a:m1:0:3', positionSec: 100, durationSec: 600, finished: false, takenAt: NOW - 600_000 });
    await recordProgress({ ...WEB_ID, episodeId: 'src-a:m1:0:5', positionSec: 120, durationSec: 600, finished: false, takenAt: NOW + 60_000 });

    const backup = skeleton([
      webRow({ episodeId: 'src-a:m1:0:3', episodeNumber: 3, positionSec: 480, finished: true, updatedAt: NOW }),
      webRow({ episodeId: 'src-a:m1:0:5', episodeNumber: 5, positionSec: 60, updatedAt: NOW - 120_000 }),
      webRow({ episodeId: 'src-a:m1:0:4', episodeNumber: 4, positionSec: 60 }),
    ]);
    const report = await backupService.importData(backup, 'merge');

    // 报告说的是「备份里带来几条」，`keptNewerRows` 才是「有几条被本机挡住没写」
    expect(report.playbackProgress).toBe(3);
    expect(report.keptNewerRows).toBe(1);
    expect(await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3'))).toMatchObject({
      positionSec: 480,
      finished: true,
    });
    expect(await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:5'))).toMatchObject({
      positionSec: 120,
      updatedAt: NOW + 60_000,
    });
    expect(await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:4'))).not.toBeNull();
  });

  it('覆盖模式不看新旧，备份即事实（决策 U2，回退快照依赖这条）', async () => {
    await recordProgress({ ...WEB_ID, episodeId: 'src-a:m1:0:3', positionSec: 100, durationSec: 600, finished: false, takenAt: NOW + 600_000 });

    const report = await backupService.importData(skeleton([webRow({ updatedAt: NOW - 120_000 })]), 'overwrite');

    expect(report.keptNewerRows).toBe(0);
    expect(await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3'))).toMatchObject({
      positionSec: 300,
      updatedAt: NOW - 120_000,
    });
  });

  it('合并预览不许把「不会被覆盖」报成「覆盖」（与落库同口径）', async () => {
    await recordProgress({ ...WEB_ID, episodeId: 'src-a:m1:0:3', positionSec: 100, durationSec: 600, finished: false, takenAt: NOW + 600_000 });
    const backup = skeleton([webRow({ updatedAt: NOW })]);

    const merge = await backupService.previewImport(backup, 'merge');
    expect(rowLabel(merge, '逐版本续播')).toMatchObject({ added: 0, overwritten: 0, kept: 1 });

    // 同一份备份换成覆盖模式，就是真会覆盖，且不该出现「保留」
    const overwrite = await backupService.previewImport(backup, 'overwrite');
    expect(rowLabel(overwrite, '逐版本续播')).toMatchObject({ added: 0, overwritten: 1 });
    expect(rowLabel(overwrite, '逐版本续播').kept).toBeUndefined();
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

/* ---------- BK-02：本地那族改走片库段 ---------- */

const ROOT_ID = 'lr-prog';
const REL = '士兵突击/ep01.mkv';

function localRoot(): LocalRootRecord {
  return {
    id: ROOT_ID,
    platform: 'android',
    uri: 'content://com.android.externalstorage.documents/tree/primary%3AMovies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: NOW,
    lastScanAt: NOW,
    addedAt: NOW,
    updatedAt: NOW,
  };
}

function localEntry(): LocalFileEntry {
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
    mtimeMs: NOW,
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    lastScanId: 'run1',
  };
}

/** 一个「真的扫过」的本地根：导出侧要按 `rootId` 回查条目，凭空造的 fileId 换不来便携键 */
async function seedScannedRoot(): Promise<void> {
  await localRootRepo.save(localRoot());
  await localFileRepo.putBatch([localEntry()]);
}

async function importLocalLibrary(backup: BackupFile) {
  return backupService.importData(backup, 'overwrite');
}

describe('备份 · 本地族进度走片库段（BK-02 决策 U1/U6）', () => {
  it('有本地根时本地进度进 `localLibrary.progress`，主表仍只有在线那族', async () => {
    await seedScannedRoot();
    await recordProgress({ ...WEB_ID, episodeId: 'src-a:m1:0:3', positionSec: 100, durationSec: 600, finished: false });
    await recordProgress({ origin: 'download', taskId: 'task-1', sourceId: 'src-a', mediaId: 'src-a:m1', episodeId: 'src-a:m1:0:3', episodeNumber: 3, title: TITLE, positionSec: 250, durationSec: 600, finished: false });
    await recordProgress({ origin: 'local', fileId: localEntry().id, rootId: ROOT_ID, episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });

    const backup = await exportBackup();
    // 下载那族依然无处可去（决策 V4 没变）：主表只在线，片库段只本地
    expect(backup.playbackProgress.map((row) => row.origin)).toEqual(['web']);
    const lib = backup.localLibrary;
    expect(lib?.progress).toHaveLength(1);
    expect(lib?.progress[0]).toMatchObject({
      fileKey: backupFileKeyOf(1, REL),
      rootIndex: 1,
      positionSec: 300,
      durationSec: 600,
    });
    expect(lib?.files.map((node) => node.fileKey)).toContain(backupFileKeyOf(1, REL));
    // 段里不许出现任何本机身份格（静态守卫扫的是源码，这里扫的是真文档）
    expect(JSON.stringify(lib)).not.toMatch(/"(uri|handle|documentId|rootId|fileId|workId)":/);
  });

  it('导入只落暂存表：正式表一条不多，本机既有本地进度不被牵连', async () => {
    await seedScannedRoot();
    await recordProgress({ origin: 'local', fileId: localEntry().id, rootId: ROOT_ID, episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });
    const backup = await exportBackup();
    expect(backup.localLibrary?.progress).toHaveLength(1);

    await resetAll();
    // 换机现场：本机自己有一条本地进度（另一台机器上的另一个文件），位置 45 秒
    await recordProgress({ origin: 'local', fileId: '本机自己的文件', rootId: '本机自己的根', episodeNumber: 7, title: TITLE, positionSec: 45, durationSec: 900, finished: false });

    const report = await importLocalLibrary(backup);
    expect(report.relinkItems).toBeGreaterThan(0);

    const sessionId = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
    expect(typeof sessionId).toBe('string');
    const staged = await relinkItemRepo.listBySession(sessionId!);
    const progressRow = staged.find((item) => item.kind === 'progress');
    expect(progressRow).toMatchObject({ match: 'pending', rootId: '' });
    expect((progressRow?.payload as Record<string, unknown>) ?? {}).toMatchObject({ positionSec: 300 });

    // 进度表里还是本机那一条，位置没被备份值顶掉（备份的 300 秒此刻还没有能钉的文件）
    expect(await playbackProgressRepo.count()).toBe(1);
    expect(await playbackProgressRepo.get(localFileVersionKeyOf('本机自己的文件'))).toMatchObject({
      positionSec: 45,
      episodeNumber: 7,
    });
    // 也不许凭空造出根登记与索引行——那些要等用户授权目录后由扫描产生
    expect(await localRootRepo.count()).toBe(0);
    expect(await localFileRepo.findByPath(ROOT_ID, REL)).toEqual([]);
  });

  it('一次导入取代上一批暂存行，会话指针跟着换', async () => {
    await seedScannedRoot();
    await recordProgress({ origin: 'local', fileId: localEntry().id, rootId: ROOT_ID, episodeNumber: 1, title: TITLE, positionSec: 300, durationSec: 600, finished: false });
    const first = await exportBackup();
    const firstReport = await importLocalLibrary(first);
    const firstSession = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
    expect(firstReport.relinkItems).toBeGreaterThan(0);

    // 第二份备份只有根段没有进度（用户没看片就导出）：换进来后上一批不该还赖在报告里
    const second: Record<string, unknown> = {
      ...first,
      localLibrary: { ...(first.localLibrary as object), progress: [], kv: [] },
    };
    // 上一批留下的两份旁证（匹配台账 + 写回留痕）：会话号是随机的，换批后没人再读得到，必须跟着清
    await kvRepo.set(relinkStatsKeyOf(firstSession!), { 1: { unhashed: 0, hashUsed: 0, cappedGroups: 0, generation: 3 } });
    await kvRepo.set(relinkJournalKeyOf(firstSession!), { sessionId: firstSession, appliedAt: 1, progress: [] });
    const secondReport = await importLocalLibrary(second as unknown as BackupFile);
    const secondSession = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);

    expect(secondSession).not.toBe(firstSession);
    expect(await relinkItemRepo.countBySession(firstSession!)).toBe(0);
    expect(await relinkItemRepo.countBySession(secondSession!)).toBe(secondReport.relinkItems);
    expect(await kvRepo.get(relinkStatsKeyOf(firstSession!))).toBeNull();
    expect(await kvRepo.get(relinkJournalKeyOf(firstSession!))).toBeNull();
  });

  it('v6 及更早没有片库段：不产生暂存行，也不留会话指针', async () => {
    const legacy: Record<string, unknown> = { ...skeleton([webRow()]), schemaVersion: 6 };
    delete legacy.localLibrary;

    const report = await importLocalLibrary(legacy as unknown as BackupFile);
    expect(report.relinkItems).toBe(0);
    expect(await kvRepo.get(KV_KEY_RELINK_SESSION)).toBeNull();
    expect(await relinkItemRepo.listBySession('')).toEqual([]);
    expect(await playbackProgressRepo.count()).toBe(1);
  });
});
