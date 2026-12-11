import { beforeEach, describe, expect, it } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { backupFileKeyOf, collectLocalLibrary, normalizeLocalLibrary, summarizeLocalLibrary } from '@/services/backupLocalLibrary';
import { backupService } from '@/services/backupService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { localFileVersionKeyOf } from '@/services/playbackProgressService';
import { settingsService } from '@/services/settingsService';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import type { BackupFile, LocalFileEntry, LocalRootRecord, PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 备份排除指定目录（BK-03 批次 B，决策 D3 / D4 / D5）
 *
 * 这一批要钉的是四件「做错照样跑得通」的事：
 *
 * 1. **排除是整根连用户数据一起排**（D4）。片库节点排掉了但进度/确认/封面/元数据还留着，
 *    恢复端就会拿到一堆指向不存在目录的便携键——比不排还糟。
 * 2. **保留根的序号不许因为排除而前移**（D3 的落地口径）。`fileKey = stableId('bk-file',
 *    rootIndex, path)`，重编号等于把「这次没备份那个目录」变成「这些数据的身份变了」，
 *    同一台机器上前后两份备份就对不上。
 * 3. **排除要在文档里留痕**（D5）。`excludedRoots` 只有名称与条数：没有它，「我主动排的」
 *    和「导出漏了」在备份文件里长得一模一样。
 * 4. **排除清单本身不出本机**（D3）。格子里是 `localRootIdOf(uri)`——根 uri 的哈希，
 *    属 BK-02 决策 U1 禁止出门的本机身份面；而且换台机器它压根指不到东西。
 */

const T0 = 1_700_000_000_000;
const ROOT_A = 'lr-movies';
/** 故意起得像机密串：用例据此断言它不会出现在备份文件里 */
const ROOT_B = 'lr-anime-secret';

function root(id: string, displayName: string, addedAt: number): LocalRootRecord {
  return {
    id,
    platform: 'android',
    uri: `content://com.android.externalstorage.documents/tree/primary%3A${displayName}`,
    displayName,
    state: 'granted',
    stateReason: null,
    stateCheckedAt: T0,
    lastScanAt: T0,
    addedAt,
    updatedAt: T0,
  };
}

function file(rootId: string, relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const name = relativePath.split('/').pop() ?? relativePath;
  return {
    id: `${rootId}:${relativePath}`,
    rootId,
    relativePath,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1024,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
    ...over,
  };
}

function progressRow(rootId: string, fileId: string, dir: string): PlaybackProgressRecord {
  return {
    id: localFileVersionKeyOf(fileId),
    origin: 'local',
    showKey: `s:${dir}#1`,
    season: 1,
    episodeNumber: 1,
    episodeId: null,
    sourceId: null,
    mediaId: null,
    lineId: null,
    taskId: null,
    fileId,
    fileRevision: 1,
    rootId,
    positionSec: 600,
    durationSec: 2400,
    finished: false,
    availability: 'available',
    rev: 1,
    sessionId: 'dev-a',
    title: dir,
    createdAt: T0 - 5000,
    updatedAt: T0 - 5000,
  };
}

/** 两个根各带一套「文件 + 作品 + 确认 + 进度」，排除侧的任何漏网都能在条数上现形 */
async function seedTwoRoots(): Promise<void> {
  await localRootRepo.save(root(ROOT_A, 'Movies', T0));
  await localRootRepo.save(root(ROOT_B, 'Anime', T0 + 1000));
  await localFileRepo.putBatch([
    file(ROOT_A, '士兵突击/ep01.mkv'),
    file(ROOT_A, '士兵突击/folder.jpg', { kind: 'image' }),
    file(ROOT_B, '灌篮高手/ep01.mkv'),
    file(ROOT_B, '灌篮高手/folder.jpg', { kind: 'image' }),
  ]);
  await localWorksRepo.replaceRoot(ROOT_A, [
    {
      workId: localWorkIdOf(ROOT_A, '士兵突击'),
      rootId: ROOT_A,
      dirPath: '士兵突击',
      title: '士兵突击',
      fileCount: 1,
      subtitleCount: 0,
      hasSubtitle: false,
      hasMissing: false,
      hasPermissionIssue: false,
      availableCount: 1,
      lastScannedAt: T0,
      sourceRunId: 'run1',
      scanGeneration: 1,
      builtAt: T0,
    },
  ]);
  await localWorksRepo.replaceRoot(ROOT_B, [
    {
      workId: localWorkIdOf(ROOT_B, '灌篮高手'),
      rootId: ROOT_B,
      dirPath: '灌篮高手',
      title: '灌篮高手',
      fileCount: 1,
      subtitleCount: 0,
      hasSubtitle: false,
      hasMissing: false,
      hasPermissionIssue: false,
      availableCount: 1,
      lastScannedAt: T0,
      sourceRunId: 'run1',
      scanGeneration: 1,
      builtAt: T0,
    },
  ]);
  await localParseOverrideRepo.save({
    fileId: file(ROOT_A, '士兵突击/ep01.mkv').id,
    rootId: ROOT_A,
    relativePath: '士兵突击/ep01.mkv',
    name: 'ep01.mkv',
    revision: 1,
    patch: { season: 1, episode: 1 },
    confirmedAt: T0 - 1000,
  });
  await localParseOverrideRepo.save({
    fileId: file(ROOT_B, '灌篮高手/ep01.mkv').id,
    rootId: ROOT_B,
    relativePath: '灌篮高手/ep01.mkv',
    name: 'ep01.mkv',
    revision: 1,
    patch: { season: 1, episode: 1 },
    confirmedAt: T0 - 1000,
  });
  await playbackProgressRepo.saveMany([
    progressRow(ROOT_A, file(ROOT_A, '士兵突击/ep01.mkv').id, '士兵突击'),
    progressRow(ROOT_B, file(ROOT_B, '灌篮高手/ep01.mkv').id, '灌篮高手'),
  ]);
}

beforeEach(async () => {
  await resetAll();
});

describe('导出侧整根排除', () => {
  it('排掉的根连同其文件、确认与进度一起出备份（决策 D4）', async () => {
    await seedTwoRoots();
    const lib = await collectLocalLibrary({ fullIndex: true, excludedRootIds: [ROOT_B] });
    expect(lib).not.toBeNull();

    expect(lib?.roots.map((row) => row.displayName)).toEqual(['Movies']);
    expect(lib?.files.map((row) => row.relativePath)).toEqual(['士兵突击/ep01.mkv', '士兵突击/folder.jpg']);
    expect(lib?.works.map((row) => row.dirPath)).toEqual(['士兵突击']);
    expect(lib?.parseOverrides.map((row) => row.relativePath)).toEqual(['士兵突击/ep01.mkv']);
    expect(lib?.progress.map((row) => row.title)).toEqual(['士兵突击']);
    // 留痕（决策 D5）：说得出排了谁、排掉的那儿有多少条
    expect(lib?.excludedRoots).toEqual([{ displayName: 'Anime', fileCount: 2 }]);
    expect(summarizeLocalLibrary(lib).excluded).toBe(1);
  });

  it('不排时什么都还在，留痕为空数组（排除必须是显式的）', async () => {
    await seedTwoRoots();
    const lib = await collectLocalLibrary({ fullIndex: true });
    expect(lib?.roots.map((row) => row.displayName)).toEqual(['Movies', 'Anime']);
    expect(lib?.files).toHaveLength(4);
    expect(lib?.excludedRoots).toEqual([]);
    expect(summarizeLocalLibrary(lib).excluded).toBe(0);
  });

  it('排除别的根不会挪动保留根的序号与便携键（决策 D3 的落地口径）', async () => {
    await seedTwoRoots();
    const full = await collectLocalLibrary({ fullIndex: true });
    const kept = await collectLocalLibrary({ fullIndex: true, excludedRootIds: [ROOT_A] });
    expect(kept).not.toBeNull();

    // Anime 在完整根清单里是第 2 个：排掉 Movies 之后它仍然是 2，不是补位成 1
    expect(kept?.roots.map((row) => row.rootIndex)).toEqual([2]);
    const pathsOf = (lib: typeof full) => new Map((lib?.files ?? []).map((row) => [row.relativePath, row.fileKey]));
    const fullKeys = pathsOf(full);
    for (const row of kept?.files ?? []) {
      expect(row.rootIndex).toBe(2);
      expect(row.fileKey).toBe(fullKeys.get(row.relativePath));
      expect(row.fileKey).toBe(backupFileKeyOf(2, row.relativePath));
    }
    expect(kept?.progress.every((row) => row.rootIndex === 2)).toBe(true);
  });

  it('全部排除：文档只剩留痕，归一化后仍算「带了本地数据」', async () => {
    await seedTwoRoots();
    const lib = await collectLocalLibrary({ fullIndex: true, excludedRootIds: [ROOT_A, ROOT_B] });
    expect(lib?.roots).toEqual([]);
    expect(lib?.files).toEqual([]);
    expect(lib?.excludedRoots.map((row) => row.displayName)).toEqual(['Movies', 'Anime']);

    const round = normalizeLocalLibrary(JSON.parse(JSON.stringify(lib)));
    expect(round, '只剩留痕的本地节被归一化成了 null，界面会念成「这份备份没带本地数据」').not.toBeNull();
    expect(round?.excludedRoots).toEqual([
      { displayName: 'Movies', fileCount: 2 },
      { displayName: 'Anime', fileCount: 2 },
    ]);
    const summary = summarizeLocalLibrary(round);
    expect(summary.excluded).toBe(2);
    expect(summary.roots).toBe(0);
  });

  it('v7 及更早的备份没有 excludedRoots：读成空数组而不是缺格', async () => {
    await seedTwoRoots();
    const lib = await collectLocalLibrary({ fullIndex: true });
    const legacy = JSON.parse(JSON.stringify(lib)) as Record<string, unknown>;
    delete legacy.excludedRoots;
    expect(normalizeLocalLibrary(legacy)?.excludedRoots).toEqual([]);
  });
});

describe('排除清单只留在本机', () => {
  it('备份文件里既没有根 id，设置里那一格也被清空', async () => {
    await seedTwoRoots();
    await settingsService.update({ backup: { excludedRootIds: [ROOT_B] } });

    const blob = await backupService.exportData({ includeCredentials: true });
    const json = JSON.parse(await blob.text()) as BackupFile;
    expect(json.settings?.backup?.excludedRootIds).toEqual([]);
    expect(JSON.stringify(json)).not.toContain(ROOT_B);
    // 留痕走名称，不受「根 id 不出门」影响
    expect(json.localLibrary?.excludedRoots).toEqual([{ displayName: 'Anime', fileCount: 2 }]);
  });

  it('旧备份携带的排除清单不会盖掉本机选择', async () => {
    await settingsService.update({ backup: { excludedRootIds: [ROOT_A] } });
    const backup = JSON.parse(await (await backupService.exportData({ includeCredentials: true })).text()) as BackupFile;
    const poisoned = {
      ...backup,
      settings: {
        ...backup.settings,
        backup: { ...backup.settings?.backup, excludedRootIds: [ROOT_B], scheduleMode: 'weekly' },
      },
    } as unknown as BackupFile;

    await backupService.importData(poisoned, 'merge');

    const got = await settingsService.get();
    // 同一段里的普通格子照常恢复，只有本机专属那格不动
    expect(got.backup?.scheduleMode).toBe('weekly');
    expect(got.backup?.excludedRootIds).toEqual([ROOT_A]);
  });

  it('schemaVersion 因这一格升到 v9（旧版读不到是预期行为）', () => {
    // v8 那格被 HI-02 的片单先占了，本批按「后落地一支让位」记 v9
    expect(BACKUP_SCHEMA_VERSION).toBe(9);
  });
});
