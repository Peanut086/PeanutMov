import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withTx } from '@/db/index';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { backupFileKeyOf } from '@/services/backupLocalLibrary';
import { backupService } from '@/services/backupService';
import { KV_KEY_RELINK_SESSION } from '@/db/kvKeys';
import { AppError } from '@/shared/errors';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import type { BackupFile, FavoriteRecord, HistoryRecord, RelinkItem, Source } from '@/types';

import { resetAll } from './helpers';

/**
 * 备份导入的事务原子性（REV-01 / AC-90 / AC-89）
 *
 * 缺陷：`importData` 在外层 `withTx(['sources','favorites','history'])` 回调里调用
 * 旧版 `historyRepo.save(record)`（内部自开事务）→ 外层事务在 await 期间自动提交，
 * 后续写入抛 `InvalidStateError`；此前已提交的数据无法回滚。
 *
 * 修复：`historyRepo.save/saveMany` 支持可选 `tx`，导入时把外层事务传入。
 * 本文件断言"导入中途某条写入抛错 → 三表全部无变化"。
 */

const NOW = 1_700_000_000_000;

function makeSource(id: string): Source {
  return {
    id,
    key: id,
    name: `源 ${id}`,
    type: 'alist',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://alist.example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeFavorite(sourceId: string, mediaId: string): FavoriteRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    title: `收藏 ${mediaId}`,
    posterUrl: null,
    type: 'movie',
    year: 2024,
    sourceRemoved: false,
    createdAt: NOW,
  };
}

function makeHistory(sourceId: string, mediaId: string): HistoryRecord {
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:e1`,
    episodeNumber: 1,
    title: `历史 ${mediaId}`,
    posterUrl: null,
    positionSec: 30,
    durationSec: 100,
    progress: 0.3,
    finished: false,
    totalEpisodes: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeBackup(): BackupFile {
  return {
    schemaVersion: 1,
    appVersion: 'test',
    exportedAt: NOW,
    sources: [makeSource('import-src')],
    favorites: [makeFavorite('import-src', 'm1')],
    history: [makeHistory('import-src', 'm1')],
    settings: null,
    downloads: [],
    lives: [],
    epgSources: [],
    channelPrefs: [],
    reminders: [],
    kvEntries: [],
    skipMarks: [],
    subscriptions: [],
    playbackProgress: [],
  };
}

/** 先写入一套"现有数据"，用于断言失败后未被修改 */
async function seedExisting(): Promise<void> {
  await sourceRepo.save(makeSource('keep-src'));
  await favoriteRepo.save(makeFavorite('keep-src', 'k1'));
  await historyRepo.save(makeHistory('keep-src', 'k1'));
}

async function snapshot(): Promise<{ sources: string[]; favorites: string[]; history: string[] }> {
  const [sources, favorites, history] = await Promise.all([
    sourceRepo.list(),
    favoriteRepo.listAll(),
    historyRepo.listAllRaw(),
  ]);
  return {
    sources: sources.map((row) => row.id).sort(),
    favorites: favorites.map((row) => row.id).sort(),
    history: history.map((row) => row.id).sort(),
  };
}

describe('REV-01 backupService.importData 事务原子性', () => {
  beforeEach(async () => {
    await resetAll();
    await seedExisting();
  });

  it('导入中途写入抛错 → sources/favorites/history 三表全部无变化（AC-90）', async () => {
    const before = await snapshot();
    const original = backupService.importData.bind(backupService);

    // 让第 2 条历史的 put 抛错（模拟"导入中途某条写入失败"）
    const spy = vi.spyOn(historyRepo, 'saveMany').mockImplementation(async (records, tx) => {
      if (tx) {
        const store = tx.objectStore('history');
        // 第 1 条正常写入（此时事务内已有 sources/favorites 的写入）
        await store.put(records[0] as HistoryRecord);
        throw new AppError('E_INVALID_STATE', '模拟导入中途失败');
      }
      return Promise.resolve();
    });

    try {
      await expect(original(makeBackup(), 'overwrite')).rejects.toBeInstanceOf(AppError);

      const after = await snapshot();
      expect(after).toEqual(before);
      expect(after.sources).toEqual(['keep-src']);
      expect(after.favorites).toEqual(['keep-src:k1']);
      expect(after.history).toEqual(['keep-src:k1']);
    } finally {
      // 失败也要摘桩：留着它，本文件后面的用例会拿到「模拟写历史失败」而连带变红
      spy.mockRestore();
    }
  });

  it('merge 模式中途失败同样整体回滚（不清空既有数据、不落新数据）', async () => {
    const before = await snapshot();
    // sources 已在事务内写入后，写历史时抛错 → 整体回滚
    // 注在 merge 真正走的那一跳（新者胜）上：注错方法等于没测——这是 HI-03 批次 B 改的分支
    const guarded = vi.spyOn(historyRepo, 'saveManyNewestWins').mockImplementation(() => {
      throw new AppError('E_DB', '模拟写历史失败');
    });
    const bare = vi.spyOn(historyRepo, 'saveMany');

    try {
      await expect(backupService.importData(makeBackup(), 'merge')).rejects.toBeInstanceOf(AppError);
      expect(await snapshot()).toEqual(before);
      // 决策 U2：merge 用条件写，裸覆盖只属于 overwrite（备份即事实）
      expect(bare).not.toHaveBeenCalled();
    } finally {
      guarded.mockRestore();
      bare.mockRestore();
    }
  });

  it('正常导入写入一次事务：三表均为新数据，旧数据被 overwrite 清空', async () => {
    const report = await backupService.importData(makeBackup(), 'overwrite');
    expect(report).toMatchObject({ sources: 1, favorites: 1, history: 1 });

    const after = await snapshot();
    expect(after).toEqual({
      sources: ['import-src'],
      favorites: ['import-src:m1'],
      history: ['import-src:m1'],
    });
  });

  it('historyRepo.save/saveMany 接受 tx 时不再自开事务（可在外层事务内多次调用）', async () => {
    await withTx(['sources', 'history'], 'readwrite', async (tx) => {
      await tx.objectStore('sources').put(makeSource('inline-src'));
      await tx.objectStore('sources').put(makeSource('inline-src-2'));
      await historyRepo.save(makeHistory('inline-src', 'h1'), tx);
      await historyRepo.saveMany([makeHistory('inline-src', 'h2'), makeHistory('inline-src', 'h3')], tx);
    });

    expect((await sourceRepo.list()).map((row) => row.id).sort()).toEqual(['inline-src', 'inline-src-2', 'keep-src']);
    expect((await historyRepo.listAllRaw()).map((row) => row.id).sort()).toEqual([
      'inline-src:h1',
      'inline-src:h2',
      'inline-src:h3',
      'keep-src:k1',
    ]);
  });

  it('withTx 检测到"回调结束但事务已提前提交"时输出错误日志（开发期护栏）', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await withTx(['sources', 'history'], 'readwrite', async (tx) => {
      await tx.objectStore('sources').put(makeSource('early-src'));
      // 故意调用未传 tx 的版本：外层事务在 await 期间自动提交（缺陷形态）
      await historyRepo.save(makeHistory('early-src', 'h1'));
    });

    const messages = errorSpy.mock.calls.map((args) => String(args[1] ?? ''));
    expect(messages.some((text) => text.includes('事务已提前结束'))).toBe(true);
    errorSpy.mockRestore();
  });
});

/* ---------- BK-02（决策 U6）：暂存表的写入与主事务同生共死 ---------- */

const REL = '士兵突击/ep01.mkv';

/** 一份「真的会摊出暂存行」的本地片库段：一个根、一条索引、一行进度 */
function localLibrarySection() {
  return {
    scope: 'referenced' as const,
    truncated: false,
    exportedAt: NOW,
    roots: [
      {
        rootIndex: 1,
        displayName: 'Movies',
        platform: 'android' as const,
        pathDigest: null,
        fileCount: 1,
        state: 'granted' as const,
      },
    ],
    files: [
      {
        fileKey: backupFileKeyOf(1, REL),
        rootIndex: 1,
        relativePath: REL,
        name: 'ep01.mkv',
        kind: 'video' as const,
        size: 2048,
        mtimeMs: NOW,
        contentHash: null,
        hashTier: 'none' as const,
        availability: 'available' as const,
      },
    ],
    works: [],
    parseOverrides: [],
    posterOverrides: [],
    workMetadata: [],
    progress: [
      {
        fileKey: backupFileKeyOf(1, REL),
        rootIndex: 1,
        showKey: 's:士兵突击#1',
        season: 1,
        episodeNumber: 1,
        episodeId: null,
        positionSec: 300,
        durationSec: 600,
        finished: false,
        availability: 'available' as const,
        title: '士兵突击',
        rev: 1,
        updatedAt: NOW,
      },
    ],
    kv: [],
  };
}

function localBackup(tag: string): BackupFile {
  return {
    ...makeBackup(),
    schemaVersion: BACKUP_SCHEMA_VERSION,
    // 两笔导入用不同身份：事务若像 REV-01 那样提前提交，失败那批的 id 会留在库里，看得见
    sources: [makeSource(`${tag}-src`)],
    favorites: [makeFavorite(`${tag}-src`, 'm1')],
    history: [makeHistory(`${tag}-src`, 'm1')],
    localLibrary: localLibrarySection(),
  } as BackupFile;
}

async function stagingCount(): Promise<number> {
  return withTx(['relinkItems'], 'readonly', (tx) => tx.objectStore('relinkItems').count());
}

describe('BK-02 暂存写入的事务原子性（决策 U6）', () => {
  // 本块从空库开始：上一块的 `keep-*` 数据会混进「快照未变」的比较里，让回滚断言失去意义
  beforeEach(async () => {
    await resetAll();
    await seedExisting();
  });

  it('暂存写入中途抛错 → 覆盖模式已清的表与上一批暂存行一起回滚', async () => {
    const first = await backupService.importData(localBackup('first'), 'overwrite');
    expect(first.relinkItems).toBeGreaterThan(0);
    const firstSession = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
    const before = await snapshot();
    const stagingBefore = await stagingCount();
    expect(stagingBefore).toBe(first.relinkItems);

    const original = backupService.importData.bind(backupService);
    // 暂存写在外层事务的最后一步：前面的清表与写入都已发生，只有整笔回滚才算原子
    const spy = vi.spyOn(relinkItemRepo, 'saveMany').mockImplementation(async (rows, tx) => {
      if (!tx) return;
      await tx.objectStore('relinkItems').put(rows[0] as RelinkItem);
      throw new AppError('E_INVALID_STATE', '模拟暂存写入中途失败');
    });

    try {
      await expect(original(localBackup('second'), 'overwrite')).rejects.toBeInstanceOf(AppError);
      // 覆盖模式本该先清 sources/favorites/history，再清上一批暂存行——失败后两者都得原样回来
      expect(await snapshot()).toEqual(before);
      expect(await sourceRepo.list()).not.toContainEqual(expect.objectContaining({ id: 'second-src' }));
      expect(await relinkItemRepo.countBySession(firstSession!)).toBe(stagingBefore);
      expect(await stagingCount()).toBe(stagingBefore);
      expect(await kvRepo.get(KV_KEY_RELINK_SESSION)).toBe(firstSession);
    } finally {
      spy.mockRestore();
    }
  });

  it('正控制：不换内容时覆盖导入确实会重写这些表（否则上面的回滚断言是空的）', async () => {
    await backupService.importData(localBackup('first'), 'overwrite');
    const before = await snapshot();

    await backupService.importData(localBackup('second'), 'overwrite');

    const after = await snapshot();
    expect(after).not.toEqual(before);
    expect(after.sources).toContain('second-src');
    expect(after.sources).not.toContain('first-src');
  });

  it('正常导入把暂存行与会话指针写进同一笔事务，正式本地表不受影响', async () => {
    const report = await backupService.importData(localBackup('merge'), 'merge');
    const sessionId = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
    expect(report.relinkItems).toBe(await relinkItemRepo.countBySession(sessionId!));
    // 指针指向的会话必须就是这批行的会话：对不上等于报告页刷新后找不到自己导入的那批
    const rows = await relinkItemRepo.listBySession(sessionId!);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.sessionId === sessionId && row.match === 'pending')).toBe(true);
    expect(new Set(rows.map((row) => row.rootId))).toEqual(new Set(['']));
  });
});
