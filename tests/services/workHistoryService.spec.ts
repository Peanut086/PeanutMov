import { beforeEach, describe, expect, it } from 'vitest';

import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { KV_KEY_HI_WORK_HISTORY_REBUILT } from '@/db/kvKeys';
import { appEvents } from '@/services/events';
import { mediaMergeService } from '@/services/mediaMerge';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import {
  clearAllWorks,
  dropHistoryRecord,
  listSourcesOfWork,
  listWorks,
  rebuild,
  removeWorks,
  restoreWorks,
  touchHistoryRecord,
  touchVersionProgress,
} from '@/services/workHistoryService';
import { workKeyOf } from '@/services/workKey';
import { dirOfPath } from '@/shared/localPaths';
import type { HistoryRecord, LocalFileEntry, PlaybackProgressRecord } from '@/types';

import { resetAll } from '../unit/helpers';

/**
 * 作品级观看记录投影（HI-01 批次 B）
 *
 * 这张表是派生出来的，所以本文件的重点不是「能不能写进去」，而是三件会静默出错的事：
 *
 * 1. **跨源是否真的并成一条**（用户的原始诉求）——并错了比不并更糟：两部片子共用一张卡，
 *    点了「继续观看」会跳到另一部；
 * 2. **写穿与重建是否同一结论**——两条路径算出的卡不一致，用户就会看到「重启 App 后历史变了」，
 *    而这种不一致没有任何报错；
 * 3. **整组删除是否三面同清、撤销是否三面同回**——只清卡不清事实行，下次开机重建会把幽灵卡长回来。
 */

const T0 = 1_700_000_000_000;

function historyRow(over: Partial<HistoryRecord> = {}): HistoryRecord {
  const sourceId = over.sourceId ?? 'src-a';
  const mediaId = over.mediaId ?? 'media-a';
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:l1:3`,
    episodeNumber: 3,
    title: '士兵突击',
    posterUrl: 'https://example.com/a.jpg',
    positionSec: 120,
    durationSec: 600,
    progress: 0.2,
    finished: false,
    totalEpisodes: 30,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function versionRow(over: Partial<PlaybackProgressRecord> = {}): PlaybackProgressRecord {
  return {
    id: 'web:src:m1:e1',
    origin: 'web',
    showKey: 's:士兵突击#1',
    season: 1,
    episodeNumber: 1,
    episodeId: 'm1:e1',
    sourceId: 'src',
    mediaId: 'm1',
    lineId: null,
    taskId: null,
    fileId: null,
    fileRevision: null,
    rootId: '',
    positionSec: 100,
    durationSec: 600,
    finished: false,
    rev: 0,
    sessionId: 'sess-a',
    title: '士兵突击',
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function localFile(over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const relativePath = over.relativePath ?? '士兵突击/士兵突击.EP05.mkv';
  return {
    id: 'file-1',
    rootId: 'root-1',
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: 'mkv',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1000,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run-1',
    ...over,
  };
}

beforeEach(async () => {
  await resetAll();
  // `mergeTable()` 读的是模块级响应式表，`resetAll` 只清库不清它，不刷一遍会带着上个用例的边
  await mediaMergeService.refresh();
});

describe('workKeyOf 聚合键', () => {
  it('季号写法与跨季写法都落回根标题，认不出根的条目自成一张卡', () => {
    expect(workKeyOf('s:士兵突击#2')).toBe('士兵突击');
    expect(workKeyOf('x:士兵突击')).toBe('士兵突击');
    expect(workKeyOf('m:media-x')).toBe('~m:media-x');
    // 根标题自带 `#` 时按最后一个切，否则两部片子会被并成一张卡
    expect(workKeyOf('s:片名 #1#3')).toBe('片名 #1');
  });

  it('手动合并的边把两个根并成同一张卡', async () => {
    // 挑两个 `rootTitleOf` 洗不到一起的标题：洗得拢的话生效的是自动归组而不是这条边，测不出东西
    await mediaMergeService.merge('我的团长我的团', '士兵突击');
    const table = mediaMergeService.table.value;
    expect(workKeyOf('s:我的团长我的团#0', table)).toBe('士兵突击');
    expect(workKeyOf('s:士兵突击#0', table)).toBe('士兵突击');
  });
});

describe('rebuild 跨源归并', () => {
  it('三个源各一条历史，投影只出一张卡，账本收全', async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 100 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', title: '士兵突击 2007', updatedAt: T0 + 200 }),
      historyRow({ sourceId: 'src-c', mediaId: 'm3', title: '我的团长我的团', updatedAt: T0 + 50 }),
    ]);
    const report = await rebuild({ force: true });
    const cards = await listWorks();
    expect(report.written).toBe(2);
    expect(cards.map((card) => card.id)).toEqual(['士兵突击', '我的团长我的团']);
    expect(cards[0]!.showKeys).toEqual(['s:士兵突击#0']);
    expect(cards[0]!.historyIds).toEqual(['src-a:m1', 'src-b:m2']);
    // 最近那条说话：季集/进度/线索同源
    expect(cards[0]!.episodeNumber).toBe(3);
    expect(cards[0]!.nav?.sourceId).toBe('src-b');
    expect(cards[0]!.updatedAt).toBe(T0 + 200);
  });

  it('同刻平局时版本行胜出（它是实际播放写回的那次采样）', async () => {
    await historyRepo.saveMany([historyRow({ updatedAt: T0, positionSec: 10 })]);
    await playbackProgressRepo.saveMany([versionRow({ updatedAt: T0, positionSec: 500 })]);
    await rebuild({ force: true });
    const [card] = await listWorks();
    expect(card!.positionSec).toBe(500);
    expect(card!.nav?.taskId).toBeNull();
    expect(card!.nav?.mediaId).toBe('m1');
  });

  it('完播行按 history 的同一口径收敛：进度记满、位置归零', async () => {
    await historyRepo.saveMany([historyRow({ finished: true, positionSec: 590, progress: 1 })]);
    await rebuild({ force: true });
    const [card] = await listWorks();
    expect(card!.finished).toBe(true);
    expect(card!.progress).toBe(1);
    expect(card!.positionSec).toBe(0);
  });

  it('缺时长与位置为负的行不进投影（画不出进度就不该占一张卡）', async () => {
    await historyRepo.saveMany([
      historyRow({ durationSec: 0 }),
      historyRow({ sourceId: 'src-z', mediaId: 'm9', positionSec: -1 }),
    ]);
    expect((await rebuild({ force: true })).written).toBe(0);
    expect(await workHistoryRepo.count()).toBe(0);
  });

  it('重建幂等：连跑两次结果逐字段相同', async () => {
    await historyRepo.saveMany([historyRow({ sourceId: 'src-b', mediaId: 'm2', updatedAt: T0 + 30 })]);
    await playbackProgressRepo.saveMany([versionRow({ updatedAt: T0 + 90 })]);
    await rebuild({ force: true });
    const first = await listWorks();
    await rebuild({ force: true });
    expect(await listWorks()).toEqual(first);
  });

  it('闸门：事实面没有更新的行就整段跳过，force 仍然重算', async () => {
    await historyRepo.saveMany([historyRow()]);
    await rebuild({ force: true });
    // 同标题 → 同一张卡：新增的是这一组里的第二个源，卡数不变
    await historyRepo.saveMany([historyRow({ sourceId: 'src-d', mediaId: 'm4' })]);
    expect((await rebuild()).written).toBe(0);
    expect((await rebuild({ force: true })).written).toBe(1);
    expect((await listWorks())[0]!.historyIds).toHaveLength(2);
    expect(await kvRepo.get<number>(KV_KEY_HI_WORK_HISTORY_REBUILT)).toBe(T0);
  });

  it('开机补建跑通并把标记写进 kv（不在迁移里做，升级规则；bootstrap 那道只是包了日志）', async () => {
    await historyRepo.saveMany([historyRow()]);
    await rebuild();
    expect(await workHistoryRepo.count()).toBe(1);
    expect(await kvRepo.get<number>(KV_KEY_HI_WORK_HISTORY_REBUILT)).toBe(T0);
  });
});

describe('写穿与重建一致', () => {
  it('逐条写穿后的表 == 整表重建的表（本服务唯一的硬不变量）', async () => {
    const histories = [
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 10 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', title: '士兵突击 2007', updatedAt: T0 + 40 }),
      historyRow({ sourceId: 'src-c', mediaId: 'm3', title: '我的团长我的团', updatedAt: T0 + 20 }),
    ];
    const versions = [
      versionRow({ id: 'v1', showKey: 's:士兵突击#1', updatedAt: T0 + 30 }),
      versionRow({ id: 'v2', showKey: 's:我的团长我的团#0', updatedAt: T0 + 50 }),
    ];
    // 写穿的读回是按账本查库，所以「先落库再写穿」才是实况顺序（批次 C 接的就是这个次序）
    await historyRepo.saveMany(histories);
    await playbackProgressRepo.saveMany(versions);
    for (const record of histories) await touchHistoryRecord(record);
    for (const row of versions) await touchVersionProgress(row);
    const incremental = await listWorks();

    await rebuild({ force: true });
    expect(await listWorks()).toEqual(incremental);
  });

  it('写穿会并入账本：同作品后来的第二个源扩到同一张卡上', async () => {
    const first = historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 10 });
    await historyRepo.save(first);
    await touchHistoryRecord(first);
    expect((await listWorks())[0]!.historyIds).toHaveLength(1);
    const second = historyRow({ sourceId: 'src-b', mediaId: 'm2', updatedAt: T0 + 20 });
    await historyRepo.save(second);
    await touchHistoryRecord(second);
    const [card] = await listWorks();
    expect(card!.historyIds).toHaveLength(2);
    expect(card!.nav?.sourceId).toBe('src-b');
  });

  it('陈旧读数写不动新卡（updatedAt 闸门），但账本不丢', async () => {
    await touchHistoryRecord(historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 1000 }));
    const before = (await listWorks())[0]!;
    await touchHistoryRecord(historyRow({ sourceId: 'src-b', mediaId: 'm2', updatedAt: T0 - 1000 }));
    const after = (await listWorks())[0]!;
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.positionSec).toBe(before.positionSec);
    expect(after.historyIds).toEqual(before.historyIds);
  });

  it('写穿会发一次带作品键的事件，供历史页刷新', async () => {
    let seen: string | null | undefined;
    const off = appEvents.on('work-history:changed', (payload) => {
      seen = payload.workId;
    });
    await touchHistoryRecord(historyRow());
    off();
    expect(seen).toBe('士兵突击');
  });
});

describe('本地链路的重播线索', () => {
  it('本地版本行按文件行反推作品与集号，带上用户的解析修正', async () => {
    await localFileRepo.putBatch([localFile({ id: 'file-9', relativePath: '士兵突击/EP05.mkv' })]);
    await localParseOverrideRepo.save({
      fileId: 'file-9',
      rootId: 'root-1',
      relativePath: '士兵突击/EP05.mkv',
      name: 'EP05.mkv',
      revision: 1,
      patch: { episode: 7 },
      confirmedAt: T0,
    });
    await touchVersionProgress(versionRow({
      id: 'local:file-9',
      origin: 'local',
      showKey: 's:士兵突击#1',
      episodeNumber: 7,
      sourceId: null,
      mediaId: null,
      episodeId: null,
      fileId: 'file-9',
    }));
    const [card] = await listWorks();
    expect(card!.nav).toEqual({
      origin: 'local',
      sourceId: null,
      mediaId: localWorkIdOf('root-1', dirOfPath('士兵突击/EP05.mkv')),
      episodeId: '-|7',
      lineId: 'local',
      taskId: null,
      fileId: 'file-9',
    });
  });

  it('文件行已不在索引里就不发起播线索（点了必报错，不如只显进度）', async () => {
    await touchVersionProgress(versionRow({ id: 'local:x', origin: 'local', fileId: 'gone' }));
    expect((await listWorks())[0]!.nav).toBeNull();
  });
});

describe('删一条历史后的重算', () => {
  it('删掉最新那行，卡退回次新的结论（陈旧闸门会拒掉这种回退，故走覆盖写）', async () => {
    const a = historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 10, positionSec: 111 });
    const b = historyRow({ sourceId: 'src-b', mediaId: 'm2', updatedAt: T0 + 40, positionSec: 222 });
    await historyRepo.saveMany([a, b]);
    await touchHistoryRecord(a);
    await touchHistoryRecord(b);
    expect((await listWorks())[0]!.positionSec).toBe(222);

    await historyRepo.remove(b.id);
    await dropHistoryRecord(b);
    const [card] = await listWorks();
    expect(card.positionSec).toBe(111);
    expect(card.updatedAt).toBe(T0 + 10);
    expect(card.historyIds).toEqual([a.id]);
  });

  it('删掉组里最后一行就整张卡删掉（事实表已空，留着就是幽灵卡）', async () => {
    const only = historyRow();
    await historyRepo.save(only);
    await touchHistoryRecord(only);
    expect(await workHistoryRepo.count()).toBe(1);
    await historyRepo.remove(only.id);
    await dropHistoryRecord(only);
    expect(await workHistoryRepo.count()).toBe(0);
  });
});

describe('整组清账与撤销（决策 W4）', () => {
  beforeEach(async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 + 10 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', title: '士兵突击 2007', updatedAt: T0 + 40 }),
      historyRow({ sourceId: 'src-c', mediaId: 'm3', title: '我的团长我的团', updatedAt: T0 + 20 }),
    ]);
    await playbackProgressRepo.saveMany([
      versionRow({ id: 'v1', showKey: 's:士兵突击#1', updatedAt: T0 + 30 }),
      versionRow({ id: 'v2', showKey: 's:我的团长我的团#0', updatedAt: T0 + 50 }),
    ]);
    await rebuild({ force: true });
  });

  it('删一张卡带走它的历史行与版本行，另一部作品分毫不动', async () => {
    const snapshots = await removeWorks(['士兵突击']);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.histories).toHaveLength(2);
    expect(snapshots[0]!.progresses.map((row) => row.id)).toEqual(['v1']);
    expect((await historyRepo.listAllRaw()).map((row) => row.id)).toEqual(['src-c:m3']);
    expect((await playbackProgressRepo.listAllForRollup()).map((row) => row.id)).toEqual(['v2']);
    expect((await listWorks()).map((card) => card.id)).toEqual(['我的团长我的团']);
  });

  it('删完再重建不会长出幽灵卡', async () => {
    await removeWorks(['士兵突击']);
    await rebuild({ force: true });
    expect((await listWorks()).map((card) => card.id)).toEqual(['我的团长我的团']);
  });

  it('撤销整组写回：三面原样回来，投影逐字段复原', async () => {
    const before = await listWorks();
    const snapshots = await removeWorks(['士兵突击']);
    await restoreWorks(snapshots);
    const after = await listWorks();
    expect(after.find((card) => card.id === '士兵突击')).toEqual(
      before.find((card) => card.id === '士兵突击'),
    );
    expect(after).toHaveLength(2);
    expect((await historyRepo.listAllRaw()).length).toBe(3);
    expect((await playbackProgressRepo.listAllForRollup()).length).toBe(2);
  });

  it('展开「各源进度」实时读事实行（决策 W6），不是卡上固化的摘要', async () => {
    const rows = await listSourcesOfWork('士兵突击');
    expect(rows.map((row) => row.id)).toEqual(['src-b:m2', 'src-a:m1']);
    // 事实行被别处改掉后立刻可见：卡里只记账本，不抄各源摘要
    await historyRepo.save(historyRow({ sourceId: 'src-b', mediaId: 'm2', positionSec: 555, updatedAt: T0 + 40 }));
    const rows2 = await listSourcesOfWork('士兵突击');
    expect(rows2.find((row) => row.id === 'src-b:m2')!.positionSec).toBe(555);
    // 卡片正文只由写穿/重建刷新：绕过服务直接改库不动它，这正是「投影不是事实源」的样子
    expect((await listWorks()).find((card) => card.id === '士兵突击')!.positionSec).toBe(120);
  });

  it('清空投影后标记一并抹掉，下次开机必然重算', async () => {
    await clearAllWorks();
    expect(await workHistoryRepo.count()).toBe(0);
    expect(await kvRepo.get(KV_KEY_HI_WORK_HISTORY_REBUILT)).toBeNull();
    expect((await rebuild()).written).toBeGreaterThan(0);
  });
});
