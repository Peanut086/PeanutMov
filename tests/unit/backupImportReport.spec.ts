import { beforeEach, describe, expect, it, vi } from 'vitest';

import { historyRepo } from '@/db/repositories/historyRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { backupFileKeyOf, collectLocalLibrary } from '@/services/backupLocalLibrary';
import {
  backupService,
  reminderText,
  signpostOf,
} from '@/services/backupService';
import { normalizeBackupFile, normalizeBackupFileWithStats } from '@/services/backupParse';
import { settingsService } from '@/services/settingsService';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { HISTORY_MAX } from '@/shared/constants';
import type { BackupFile, BackupReportStep, HistoryRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 恢复报告（BK-03 批次 C，需求 ③ + 决策 D6）
 *
 * 这一批要钉的是「报告说出口的每句话都得真」：
 *
 * 1. **旁路步骤不许再静默吞掉**。设置回落、快照、投影重建、标记搬表、提醒对账这五件都在
 *    主事务之外，以前全走 `.catch(logger.warn)`——「恢复成功」和「设置压根没回来」在界面上
 *    一模一样。现在每段都要留结果，失败段 `ok = false` 且带着原因。
 * 2. **丢掉的行要计入**（`droppedRows`）。归一化会丢弃结构不符的行与不在白名单的 kv 键，
 *    这些以前是无声消失的，导致「已导入 N 条」与库里实际条数对不上。
 * 3. **导入段不新造「冲突」**（决策 D6）。合并模式里本机更新的进度念成「本机更新的 N 条未覆盖」；
 *    跨源同集谁赢仍归重关联报告，导入段没有判定资格。
 * 4. **本机专属引用要单独报数**：下载任务、待重关联的进度、提醒排期、本地片库投影这四类
 *    恢复了也不在这台机器上生效，用户要在**点确认之前**就看到这个量级。
 */

const NOW = 1_700_000_000_000;

function stepOf(steps: BackupReportStep[], key: BackupReportStep['key']): BackupReportStep {
  const found = steps.find((row) => row.key === key);
  expect(found, `报告里缺少 ${key} 段`).toBeDefined();
  return found as BackupReportStep;
}

async function exportBackup(): Promise<BackupFile> {
  const blob = await backupService.exportData({ includeCredentials: false });
  return JSON.parse(await blob.text()) as BackupFile;
}

function historyRow(id: string, updatedAt: number): HistoryRecord {
  return {
    id,
    sourceId: 's1',
    mediaId: id,
    episodeId: `${id}:e1`,
    episodeNumber: 1,
    title: `片 ${id}`,
    posterUrl: null,
    positionSec: 10,
    durationSec: 100,
    progress: 0.1,
    finished: false,
    totalEpisodes: 1,
    createdAt: updatedAt,
    updatedAt,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('报告六段与失败留痕', () => {
  it('每段都在、顺序固定，且都带得出一句话', async () => {
    await sourceRepo.save({
      id: 's1',
      key: 's1',
      name: '源一',
      type: 'json',
      enabled: true,
      builtin: false,
      sort: 0,
      baseUrl: 'https://a.example.com',
      pathPrefix: null,
      auth: { mode: 'none', username: null, password: null, token: null },
      headers: {},
      ext: null,
      subscriptionId: null,
      createdAt: NOW,
      updatedAt: NOW,
    } as never);
    const file = await exportBackup();

    const report = await backupService.importData(file, 'merge');
    expect(report.steps.map((row) => row.key)).toEqual([
      'snapshot',
      'settings',
      'workHistory',
      'skipMarks',
      'reminders',
      'relink',
    ]);
    for (const row of report.steps) {
      expect(row.label.length).toBeGreaterThan(0);
      expect(row.detail, `${row.key} 段没有说明`).not.toBeNull();
    }
    expect(stepOf(report.steps, 'snapshot').count).toBe(1);
    expect(stepOf(report.steps, 'snapshot').detail).toContain('快照');
    expect(stepOf(report.steps, 'settings').detail).toContain('设置');
    expect(stepOf(report.steps, 'workHistory').detail).toContain('投影');
  });

  it('设置回落失败：该段标红并带上原因，其余段不受影响', async () => {
    const file = await exportBackup();
    const spy = vi.spyOn(settingsService, 'update').mockRejectedValueOnce(new Error('磁盘写入被拒'));
    try {
      const report = await backupService.importData(file, 'overwrite');
      const settings = stepOf(report.steps, 'settings');
      expect(report.settingsRestored).toBe(false);
      expect(settings.ok).toBe(false);
      expect(settings.detail).toContain('设置恢复失败');
      expect(settings.detail).toContain('磁盘写入被拒');
      expect(stepOf(report.steps, 'workHistory').ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('带提醒的备份会把对账跑完并留在报告里（不再 fire-and-forget）', async () => {
    const file = await exportBackup();
    file.reminders = [
      {
        id: 'r1',
        liveSourceId: 'live-1',
        epgSourceId: null,
        channelKey: 'cctv1',
        channelName: '频道一',
        programmeKey: 'p1',
        programmeTitle: '新闻',
        startAt: NOW + 3_600_000,
        endAt: NOW + 7_200_000,
        leadMinutes: 5,
        notifyAt: NOW + 3_300_000,
        state: 'scheduled',
        nativeId: 0,
        lastError: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ] as never;

    const report = await backupService.importData(file, 'merge');
    const reminders = stepOf(report.steps, 'reminders');
    expect(report.reminders).toBe(1);
    expect(reminders.count).toBe(1);
    expect(reminders.detail).not.toBe('本次未涉及节目提醒');
    // Web 端没有原生排期：对账照样跑完并给出读数，不是一句「已导入」
    expect(reminders.detail).toMatch(/原生排期已重新对账|节目提醒对账失败/);
  });

  it('备份未携带设置时不算失败，只说明「备份未携带设置」', async () => {
    const file = await exportBackup();
    file.settings = null;
    const report = await backupService.importData(file, 'merge');
    const settings = stepOf(report.steps, 'settings');
    expect(settings.ok).toBe(true);
    expect(settings.detail).toBe('备份未携带设置');
  });
});

describe('丢弃行计数（droppedRows）', () => {
  it('结构不符的行与不在白名单的 kv 键都计入，且不会写进库', async () => {
    const file = await exportBackup();
    const bad = { id: 'broken', name: '缺字段的源' } as never;
    file.sources = [...file.sources, bad];
    file.kvEntries = [
      ...file.kvEntries,
      { key: 'app-settings', value: { nope: 1 } },
      { key: 'skipmark:s1|m1', value: { introSec: 30, creditsSec: 40, updatedAt: NOW } },
    ];
    expect(file.sources).toHaveLength(1);

    const report = await backupService.importData(file, 'overwrite');
    // 坏源 + `app-settings` 各一行；`skipmark:` 在白名单里，不算丢弃
    expect(report.droppedRows).toBe(2);
    expect(await sourceRepo.list()).toHaveLength(0);
  });

  it('干净备份的 droppedRows 为 0（不是缺格）', async () => {
    const file = await exportBackup();
    expect((await backupService.importData(file, 'merge')).droppedRows).toBe(0);
  });

  it('归一化的两个出口给出同一份文档，只多一个计数', () => {
    const raw = {
      schemaVersion: 7,
      exportedAt: NOW,
      sources: [{ id: 'ok' }],
      favorites: [],
      history: [],
      settings: null,
      downloads: [],
      lives: [],
      epgSources: [],
      channelPrefs: [],
      reminders: [],
      kvEntries: [{ key: 'app-settings', value: 1 }],
      skipMarks: [],
      subscriptions: [],
      playbackProgress: [],
    };
    const stats = normalizeBackupFileWithStats(raw);
    expect(stats.droppedRows).toBe(2);
    expect(stats.file.sources).toEqual(normalizeBackupFile(raw).sources);
    expect(stats.file.schemaVersion).toBe(7);
  });
});

describe('本机专属引用（signpost）', () => {
  it('下载 / 待重关联进度 / 提醒排期 / 本地片库投影四类合计，并分类列名', () => {
    const file = {
      schemaVersion: 8,
      appVersion: '0.0.0',
      exportedAt: NOW,
      sources: [],
      favorites: [],
      history: [],
      settings: null,
      downloads: [{ id: 'd1' }, { id: 'd2' }],
      lives: [],
      epgSources: [],
      channelPrefs: [],
      reminders: [{ id: 'r1' }],
      kvEntries: [],
      skipMarks: [],
      subscriptions: [],
      playbackProgress: [],
      localLibrary: {
        scope: 'referenced',
        truncated: false,
        exportedAt: NOW,
        roots: [],
        files: [
          {
            fileKey: backupFileKeyOf(1, '士兵突击/ep01.mkv'),
            rootIndex: 1,
            relativePath: '士兵突击/ep01.mkv',
            name: 'ep01.mkv',
            kind: 'video',
            size: 2048,
            mtimeMs: NOW,
            contentHash: null,
            hashTier: 'none',
            availability: 'available',
          },
        ],
        works: [],
        parseOverrides: [],
        posterOverrides: [],
        workMetadata: [],
        progress: [
          {
            fileKey: backupFileKeyOf(1, '士兵突击/ep01.mkv'),
            rootIndex: 1,
            showKey: 's:士兵突击#1',
            season: 1,
            episodeNumber: 1,
            episodeId: null,
            positionSec: 300,
            durationSec: 600,
            finished: false,
            availability: 'available',
            title: '士兵突击',
            rev: 1,
            updatedAt: NOW,
          },
        ],
        kv: [],
        excludedRoots: [],
      },
    } as unknown as BackupFile;

    const got = signpostOf(file);
    // 下载 2 + 待重关联进度 1 + 提醒排期 1 + 片库投影 1（文件行）= 5
    expect(got.count).toBe(5);
    expect(got.detail).toContain('5 条本机专属引用未随备份恢复');
    expect(got.detail).toContain('下载 2');
    expect(got.detail).toContain('待重关联的进度 1');
    expect(got.detail).toContain('提醒排期 1');
    expect(got.detail).toContain('本地片库投影 1');
  });

  it('只有设置与源的备份没有本机专属引用，detail 为空', async () => {
    const file = await exportBackup();
    expect(signpostOf(file)).toEqual({ count: 0, detail: null });
  });

  it('预览就报得出这个量级，与导入报告的数同一口径', async () => {
    const file = await exportBackup();
    // 归一化会丢掉结构不合的下载行，这里给一条合格的元数据
    file.downloads = [
      {
        id: 'd1',
        episodeId: 'e1',
        mediaId: 'm1',
        sourceId: 's1',
        url: 'https://a.example.com/v.mp4',
        title: '片子',
      },
    ] as never;
    const diff = await backupService.previewImport(file, 'merge');
    expect(diff.signpost.count).toBe(1);
    expect(diff.signpost.detail).toContain('下载 1');
  });
});

describe('决策 D6：导入段不新造「冲突」', () => {
  it('合并模式本机更新的进度念成「本机更新的 N 条未覆盖」，全文无「冲突」', async () => {
    await historyRepo.save(historyRow('m-new', NOW + 60_000));
    const file = await exportBackup();
    // 备份里同一集更旧：合并是新者胜，本机这条不该被盖掉
    file.history = [historyRow('m-new', NOW - 60_000)];
    file.sources = [];
    file.favorites = [];

    const report = await backupService.importData(file, 'merge');
    expect(report.keptNewerRows).toBe(1);
    const work = stepOf(report.steps, 'workHistory');
    expect(work.detail).toContain('本机更新的 1 条未覆盖');
    expect(JSON.stringify(report.steps)).not.toContain('冲突');
    expect((await historyRepo.listAllRaw()).map((row) => row.updatedAt)).toEqual([NOW + 60_000]);
  });

  it('重关联段带上导出时的排除留痕，说清「这几个目录是主动排的」', async () => {
    await localRootRepo.save({
      id: 'lr-movies',
      platform: 'android',
      uri: 'content://com.android.externalstorage.documents/tree/primary%3AMovies',
      displayName: 'Movies',
      state: 'granted',
      stateReason: null,
      stateCheckedAt: NOW,
      lastScanAt: NOW,
      addedAt: NOW,
      updatedAt: NOW,
    });
    const library = await collectLocalLibrary({ fullIndex: true, excludedRootIds: ['lr-movies'] });
    expect(library).not.toBeNull();
    const file = await exportBackup();
    file.localLibrary = library;

    const report = await backupService.importData(file, 'merge');
    const relink = stepOf(report.steps, 'relink');
    expect(relink.detail).toContain('排掉了 1 个目录');
    expect(relink.count).toBe(0);
  });
});

describe('预览与导入的口径一致（HI-03 未覆盖②）', () => {
  it('预览按 HISTORY_MAX 截断，不与「实际只写 1000 条」打架', async () => {
    const file = await exportBackup();
    file.history = Array.from({ length: HISTORY_MAX + 5 }, (_, i) =>
      historyRow(`m${i}`, NOW + i),
    );
    const diff = await backupService.previewImport(file, 'overwrite');
    const row = diff.rows.find((r) => r.label === '观看历史');
    expect(row?.added).toBe(HISTORY_MAX);
  });
});

describe('reminderText', () => {
  it('把对账读数念成一句人话，失败单独成句', () => {
    expect(reminderText(null)).toBe('本次未涉及节目提醒');
    expect(
      reminderText({
        checked: 4,
        fired: 1,
        missed: 2,
        rescheduled: 3,
        elapsedMs: 12,
        firedReminders: [],
      }),
    ).toBe('原生排期已重新对账：核对 4 条、改期 3 条、错过 2 条、到点提示 1 条');
    expect(reminderText(null, new Error('桥不可用'))).toContain('节目提醒对账失败：桥不可用');
  });
});
