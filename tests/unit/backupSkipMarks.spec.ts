import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { skipMarkRepo } from '@/db/repositories/skipMarkRepo';
import { backupService, summarizeBackup } from '@/services/backupService';
import { skipMarkService } from '@/services/skipMarkService';
import { EPISODE_ANY, showRefOf, skipMarkIdOf } from '@/services/skipProjection';
import { BACKUP_SCHEMA_VERSION, KV_KEY_SKIPMARK_PREFIX } from '@/shared/constants';
import type { BackupFile, MediaItem, SkipMarkRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 片头/片尾标记的备份接线（B-06 / 备份 schemaVersion 4）
 *
 * 标记的价值在于「换机、换版本都不用重标」，所以备份里最怕两件事：
 * 一是只带新表、恢复到没升 v8 的旧版本等于全丢（这里同时保留 `skipmark:*` kv 原行）；
 * 二是照抄外部 id —— 库里有 `id === skipMarkIdOf(showKey, episodeNumber)` 这条硬不变量，
 * 抄了外部 id 会让同一集出现两行，`by-show` 只查得到派生键那行，另一行永远阴在表里。
 */

const DURATION = 600;
const SHOW = '破刃之剑 第二季';

let seq = 0;
function nextMediaId(): string {
  seq += 1;
  return `src-${seq}:item-${seq}`;
}

function mediaItem(id: string, title: string): MediaItem {
  return {
    id,
    sourceId: id.split(':')[0],
    sourceItemId: id,
    title,
    titleLower: title.toLowerCase(),
    originalTitle: null,
    type: 'series',
    year: 2024,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    description: '',
    posterUrl: null,
    backdropUrl: null,
    durationSec: DURATION,
    episodeCount: 12,
    updatedAt: 1_700_000_000_000,
    cachedAt: 1_700_000_000_000,
    isDemo: false,
  };
}

async function exportBackup(): Promise<BackupFile> {
  const blob = await backupService.exportData({ includeCredentials: true });
  return JSON.parse(await blob.text()) as BackupFile;
}

function rows(): Promise<SkipMarkRecord[]> {
  return skipMarkRepo.listByShow(showRefOf(SHOW, 'probe').showKey);
}

beforeEach(async () => {
  await resetAll();
  skipMarkService.resetCache();
});

describe('备份 · skipMarks（schemaVersion 4）', () => {
  it('新表整表带走，v7 的 skipmark:* kv 原行同时带上', async () => {
    const id = nextMediaId();
    await mediaRepo.save(mediaItem(id, SHOW));
    await kvRepo.set(`${KV_KEY_SKIPMARK_PREFIX}${id}`, {
      introEndSec: 88,
      creditsStartSec: 540,
      updatedAt: 1_600_000_000_000,
    });
    await skipMarkService.markIntroEnd({ mediaId: id, episodeNumber: 2, title: SHOW }, 90, DURATION);

    const backup = await exportBackup();
    // v4 引入 skipMarks；此处只保证导出的是当前版本（后续升版不必再改断言）
    expect(backup.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(backup.skipMarks).toHaveLength(1);
    expect(backup.skipMarks[0]).toMatchObject({ episodeNumber: 2, introEndSec: 90, refDurationSec: 600 });
    expect(backup.kvEntries.map((entry) => entry.key)).toEqual([`${KV_KEY_SKIPMARK_PREFIX}${id}`]);
  });

  it('overwrite 导入：本机多出的标记被备份取代，跨源条目仍能直接复用恢复后的标记', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd({ mediaId: id, episodeNumber: 2, title: SHOW }, 90, DURATION);
    await skipMarkService.markCreditsStart({ mediaId: id, episodeNumber: 2, title: SHOW }, 540, DURATION);
    const backup = await exportBackup();

    // 备份之后本机又标了别的集，overwrite 语义下应被备份内容取代
    await skipMarkService.markIntroEnd({ mediaId: id, episodeNumber: 5, title: SHOW }, 100, DURATION);
    expect(await rows()).toHaveLength(2);

    const report = await backupService.importData(backup, 'overwrite');
    expect(report.skipMarks).toBe(1);
    expect(summarizeBackup(backup).skipMarks).toBe(1);

    const restored = await rows();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ episodeNumber: 2, introEndSec: 90, creditsStartSec: 540 });

    // 同季另一条线路：不用重标，片尾按尾部锚点投影
    expect(await skipMarkService.resolve({ mediaId: nextMediaId(), episodeNumber: 2, title: SHOW }, 540))
      .toMatchObject({ introEndSec: 90, creditsStartSec: 480 });
  });

  it('v3 及更早的备份没有 skipMarks 表：导入后就地搬表，本轮会话即生效', async () => {
    const id = nextMediaId();
    await mediaRepo.save(mediaItem(id, SHOW));
    await kvRepo.set(`${KV_KEY_SKIPMARK_PREFIX}${id}`, {
      introEndSec: 90,
      creditsStartSec: 540,
      updatedAt: 1_600_000_000_000,
    });
    const backup = await exportBackup();
    const legacy = { ...backup, schemaVersion: 3 } as unknown as BackupFile;
    delete (legacy as Partial<BackupFile>).skipMarks;
    expect(await skipMarkRepo.count()).toBe(0);

    const report = await backupService.importData(legacy, 'overwrite');
    expect(report.skipMarks).toBe(0);

    const rowsAfter = await rows();
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0]).toMatchObject({
      episodeNumber: EPISODE_ANY,
      introEndSec: 90,
      creditsStartSec: 540,
      refDurationSec: 0,
      source: 'kv_legacy',
    });
    expect(await skipMarkService.resolve({ mediaId: nextMediaId(), episodeNumber: 7, title: SHOW }, DURATION))
      .toMatchObject({ introEndSec: 90, creditsStartSec: 540 });
  });

  it('外部脏值：主键按 showKey + 集号重算，非有限边界归 null，缺 showKey/集号的整条丢弃', async () => {
    const showKey = showRefOf(SHOW, 'probe').showKey;
    const backup = await exportBackup();
    const poisoned = {
      ...backup,
      skipMarks: [
        {
          id: 'shadow-id',
          showKey,
          episodeNumber: 2.7,
          introEndSec: 90.6,
          creditsStartSec: 'x',
          refDurationSec: -5,
          originMediaId: 42,
          source: 'attacker',
          verified: false,
        },
        { id: 'no-show', episodeNumber: 1, introEndSec: 90 },
        { showKey, episodeNumber: Number.NaN, introEndSec: 90 },
        null,
      ],
    } as unknown as BackupFile;

    const report = await backupService.importData(poisoned, 'overwrite');
    expect(report.skipMarks).toBe(1);

    const cleaned = await rows();
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]).toMatchObject({
      id: skipMarkIdOf(showKey, 3),
      episodeNumber: 3,
      introEndSec: 91,
      creditsStartSec: null,
      refDurationSec: 0,
      originMediaId: '',
      source: 'manual',
      verified: false,
    });
    // 重复导入不产生第二行（派生键自洽，`by-show` 查得到即证明没有影子行）
    await backupService.importData(poisoned, 'merge');
    expect(await skipMarkRepo.count()).toBe(1);
  });
});
