import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withTx } from '@/db/index';
import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { backupFileKeyOf } from '@/services/backupLocalLibrary';
import { backupService } from '@/services/backupService';
import { collectionItemIdOf, collectionItemKeyOf } from '@/services/collectionService';
import { KV_KEY_RELINK_SESSION } from '@/db/kvKeys';
import { AppError } from '@/shared/errors';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import type {
  BackupFile,
  CollectionItemRecord,
  CollectionRecord,
  FavoriteRecord,
  HistoryRecord,
  RelinkItem,
  Source,
} from '@/types';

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
    excludedRoots: [],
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

/* ---------- HI-02（批次 C，备份 v8）：片单两张表跟着同一笔事务走 ---------- */

const DOC_COL_ID = 'col-doc';

/** 文档里的条目节点形状（不是库内记录：没有 `id`，线索只有 `nav` / `localRef` 两格） */
function docItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collectionId: DOC_COL_ID,
    root: '士兵突击',
    fallbackKey: null,
    title: '士兵突击',
    posterUrl: null,
    type: 'series',
    year: 2006,
    note: '第九集那段',
    sourceIds: ['src-a'],
    sortOrder: 1024,
    addedAt: NOW - 5000,
    updatedAt: NOW - 1000,
    nav: null,
    localRef: null,
    ...over,
  };
}

function collectionsSection(items: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    exportedAt: NOW,
    collections: [
      { id: DOC_COL_ID, name: '想看', note: null, createdAt: NOW - 9000, updatedAt: NOW - 1000 },
    ],
    items,
  };
}

/** 库内那条片单记录（本机侧现况，用于断言「没带段就不动」与「新者胜」） */
function localCollection(over: Partial<CollectionRecord> = {}): CollectionRecord {
  return {
    id: 'col-local',
    name: '本机想看',
    note: null,
    createdAt: NOW - 20_000,
    updatedAt: NOW - 20_000,
    ...over,
  };
}

function localItemRow(over: Partial<CollectionItemRecord> = {}): CollectionItemRecord {
  return {
    id: collectionItemIdOf(DOC_COL_ID, collectionItemKeyOf({ root: '士兵突击', fallbackKey: null, title: '士兵突击' })),
    collectionId: DOC_COL_ID,
    root: '士兵突击',
    fallbackKey: null,
    title: '士兵突击',
    posterUrl: null,
    type: 'series',
    year: 2006,
    note: '本机刚改的备注',
    nav: null,
    sourceIds: [],
    pendingRelink: false,
    sortOrder: 1024,
    addedAt: NOW - 20_000,
    updatedAt: NOW - 20_000,
    ...over,
  };
}

function v8Backup(tag: string, items: Array<Record<string, unknown>>): BackupFile {
  // 片单段刻意按「未经校验的原始 JSON」传：类型只能经 `unknown` 落地，那正是被测的防线
  return { ...localBackup(tag), collections: collectionsSection(items) } as unknown as BackupFile;
}

describe('HI-02 片单域导入（备份 v8）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('没带片单段的备份不动本机片单，覆盖模式也不清（决策 U2 的边界）', async () => {
    await collectionRepo.save(localCollection());
    await collectionItemRepo.save(localItemRow());

    const report = await backupService.importData(localBackup('v7'), 'overwrite');

    expect(report.collections).toBe(0);
    expect(report.collectionItems).toBe(0);
    expect((await collectionRepo.list()).map((row) => row.id)).toEqual(['col-local']);
    expect(await collectionItemRepo.countAll()).toBe(1);
  });

  it('带段即事实：覆盖模式先清两张表，再按备份写回', async () => {
    await collectionRepo.save(localCollection());
    await collectionItemRepo.save(localItemRow({ collectionId: 'col-local', root: '本机那条' }));

    const report = await backupService.importData(v8Backup('v8', [docItem()]), 'overwrite');

    expect(report).toMatchObject({ collections: 1, collectionItems: 1, collectionItemsPendingRelink: 0 });
    expect((await collectionRepo.list()).map((row) => row.id)).toEqual([DOC_COL_ID]);
    const rows = await collectionItemRepo.listAll();
    expect(rows.map((row) => row.collectionId)).toEqual([DOC_COL_ID]);
    expect(rows[0]).toMatchObject({ note: '第九集那段', year: 2006, sortOrder: 1024, pendingRelink: false });
  });

  it('锚点接得回来的条目才标 pending，并摊出一条 collectionItem 暂存行', async () => {
    const items = [
      docItem(),
      docItem({
        root: '凡人修仙传',
        title: '凡人修仙传',
        localRef: { rootIndex: 1, fileKey: backupFileKeyOf(1, '凡人修仙传/ep01.mkv'), relativePath: '凡人修仙传/ep01.mkv' },
      }),
      docItem({
        root: '没有那个根',
        title: '没有那个根',
        localRef: { rootIndex: 7, fileKey: backupFileKeyOf(7, 'x/y.mkv'), relativePath: 'x/y.mkv' },
      }),
    ];

    const report = await backupService.importData(v8Backup('v8', items), 'merge');

    // 报告念的是「真标了几条待重关联」：rootIndex 7 不在快照的根里，标了就是条消不掉的告警
    expect(report).toMatchObject({ collectionItems: 3, collectionItemsPendingRelink: 1 });
    const rows = await collectionItemRepo.listAll();
    expect(rows).toHaveLength(3);
    const pendingByTitle = new Map(rows.map((row) => [row.title, row.pendingRelink]));
    expect(pendingByTitle.get('士兵突击')).toBe(false);
    expect(pendingByTitle.get('凡人修仙传')).toBe(true);
    expect(pendingByTitle.get('没有那个根')).toBe(false);

    const sessionId = await kvRepo.get<string>(KV_KEY_RELINK_SESSION);
    const staging = (await relinkItemRepo.listBySession(sessionId!)).filter((row) => row.kind === 'collectionItem');
    expect(staging).toHaveLength(1);
    expect(staging[0]).toMatchObject({ rootIndex: 1, match: 'pending', rootId: '', fileId: null });
    expect((staging[0].payload as { title?: string }).title).toBe('凡人修仙传');
  });

  it('merge 新者胜：本机改得更晚的条目不被备份盖回旧备注', async () => {
    await collectionRepo.save(localCollection({ id: DOC_COL_ID, updatedAt: NOW - 3000 }));
    await collectionItemRepo.save(localItemRow({ updatedAt: NOW + 10_000 }));

    const report = await backupService.importData(v8Backup('v8', [docItem()]), 'merge');

    expect(report).toMatchObject({ collections: 1, collectionItems: 0 });
    expect((await collectionItemRepo.listAll())[0].note).toBe('本机刚改的备注');
  });

  it('正控制：本机更旧时同一条 merge 导入确实会写回备份内容', async () => {
    await collectionItemRepo.save(localItemRow({ updatedAt: NOW - 30_000 }));

    const report = await backupService.importData(v8Backup('v8', [docItem()]), 'merge');

    expect(report.collectionItems).toBe(1);
    expect((await collectionItemRepo.listAll())[0].note).toBe('第九集那段');
  });

  it('条目主键由备份算出（幂等）：同一份备份连导两次不攒重复行', async () => {
    const backup = v8Backup('v8', [docItem()]);
    await backupService.importData(backup, 'merge');
    const first = await collectionItemRepo.listAll();
    await backupService.importData(backup, 'merge');
    const second = await collectionItemRepo.listAll();

    expect(second.map((row) => row.id)).toEqual(first.map((row) => row.id));
    expect(second).toHaveLength(1);
    // 主键口径与写侧完全一致：重关联就是拿这个 id 去接那条暂存行
    expect(second[0].id).toBe(collectionItemIdOf(DOC_COL_ID, collectionItemKeyOf(second[0])));
  });
});
