import { beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '@/db/index';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import type { PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 逐版本进度仓储（PL-02 批次 A）
 *
 * 这张表存在的唯一理由是「旧值不许覆盖新值」，所以本文件的重点不是读写通不通，
 * 而是三件会静默出错的事：陈旧判定拿的时刻是采样时刻还是写库时刻、同会话会不会被自己拒、
 * 以及进索引的两格是不是真的没有 null（null 会让整行漏出索引，比写错值更难查）。
 */

const T0 = 1_700_000_000_000;

function makeRow(overrides: Partial<PlaybackProgressRecord> = {}): PlaybackProgressRecord {
  return {
    id: 'web:src:m1:e1',
    origin: 'web',
    showKey: 's:士兵突击:1',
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
    ...overrides,
  };
}

describe('playbackProgressRepo 陈旧闸门（PL-02 验收 5）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('首写 created 且 rev 从 1 起；同会话续写永不拒，rev 递增', async () => {
    expect(await playbackProgressRepo.putGuarded(makeRow(), T0)).toBe('created');
    expect(await playbackProgressRepo.putGuarded(makeRow({ positionSec: 200 }), T0 - 10_000)).toBe('updated');
    const row = await playbackProgressRepo.get('web:src:m1:e1');
    expect(row?.rev).toBe(2);
    expect(row?.positionSec).toBe(200);
    // 同会话即使「对方」时间更新也不判陈旧：会话内是串行的，拒自己等于丢最后一笔
    expect(await playbackProgressRepo.putGuarded(makeRow({ positionSec: 300, updatedAt: T0 + 9e9 }), T0)).toBe('updated');
    expect((await playbackProgressRepo.get('web:src:m1:e1'))?.rev).toBe(3);
  });

  it('跨会话且现存行比采样时刻新 → rejected_stale，行一字不动', async () => {
    await playbackProgressRepo.putGuarded(makeRow({ positionSec: 400, sessionId: 'sess-b', updatedAt: T0 + 5000 }), T0 + 5000);
    const before = await playbackProgressRepo.get('web:src:m1:e1');

    // 旧会话（sess-a）在 4000ms 采的样，晚到 6000ms 才落库：必须拒
    const outcome = await playbackProgressRepo.putGuarded(
      makeRow({ positionSec: 50, sessionId: 'sess-a', updatedAt: T0 + 6000 }),
      T0 + 4000,
    );
    expect(outcome).toBe('rejected_stale');

    const after = await playbackProgressRepo.get('web:src:m1:e1');
    expect(after).toEqual(before);
  });

  it('跨会话但现存行更旧 → 照常覆盖（换设备回来续看不能被判陈旧）', async () => {
    await playbackProgressRepo.putGuarded(makeRow({ sessionId: 'sess-b', updatedAt: T0 }), T0);
    expect(await playbackProgressRepo.putGuarded(makeRow({ sessionId: 'sess-c', updatedAt: T0 + 1000 }), T0 + 1000)).toBe('updated');
  });

  it('putGuarded 可在外层事务内调用（与备份/清账共用一个事务）', async () => {
    await withTx(['playbackProgress'], 'readwrite', async (tx) => {
      expect(await playbackProgressRepo.putGuarded(makeRow(), T0, tx)).toBe('created');
      expect(await playbackProgressRepo.putGuarded(makeRow({ positionSec: 120 }), T0 + 1, tx)).toBe('updated');
    });
    expect((await playbackProgressRepo.get('web:src:m1:e1'))?.positionSec).toBe(120);
  });
});

describe('playbackProgressRepo 索引读取（PL-02 批次 A/F）', () => {
  beforeEach(async () => {
    await resetAll();
    await playbackProgressRepo.saveMany([
      makeRow({ id: 'a', showKey: 's:x:1', episodeNumber: 1, sessionId: 's1', updatedAt: T0 + 100, positionSec: 10 }),
      makeRow({ id: 'b', showKey: 's:x:1', episodeNumber: 1, sessionId: 's1', updatedAt: T0 + 300, positionSec: 20 }),
      makeRow({ id: 'c', showKey: 's:x:1', episodeNumber: 1, sessionId: 's1', updatedAt: T0 + 200, positionSec: 30 }),
      makeRow({ id: 'd', showKey: 's:x:1', episodeNumber: 2, sessionId: 's1', updatedAt: T0 + 400 }),
      // 决策 U4 的哨兵行：电影/未知集号落 -1，仍在本作品区间内
      makeRow({ id: 'e', showKey: 's:x:1', episodeNumber: -1, sessionId: 's1', updatedAt: T0 + 500 }),
      makeRow({ id: 'f', showKey: 's:y:1', episodeNumber: 1, sessionId: 's1', updatedAt: T0 + 600 }),
    ]);
  });

  it('listByEpisode 只回同作品同集，按 updatedAt 倒序', async () => {
    expect((await playbackProgressRepo.listByEpisode('s:x:1', 1)).map((row) => row.id)).toEqual(['b', 'c', 'a']);
    expect(await playbackProgressRepo.listByEpisode('s:x:1', 9)).toEqual([]);
  });

  it('listByShow 按作品前缀取全（含 -1 哨兵行），不带出别的作品', async () => {
    expect((await playbackProgressRepo.listByShow('s:x:1')).map((row) => row.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect((await playbackProgressRepo.listByShow('s:y:1')).map((row) => row.id)).toEqual(['f']);
    expect(await playbackProgressRepo.listByShow('s:zzz:1')).toEqual([]);
  });

  it('进索引的两格永不为 null（写 null 会让整行静默漏出索引）', async () => {
    const rows = await playbackProgressRepo.listByShow('s:x:1');
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(typeof row.episodeNumber).toBe('number');
      expect(typeof row.rootId).toBe('string');
    }
  });
});

describe('playbackProgressRepo 清账与备份写入', () => {
  beforeEach(async () => {
    await resetAll();
    await playbackProgressRepo.saveMany([
      makeRow({ id: 'w1', origin: 'web', sessionId: 's1' }),
      makeRow({ id: 'w2', origin: 'web', episodeNumber: 2, sessionId: 's1' }),
      makeRow({ id: 'd1', origin: 'download', taskId: 'task-1', sessionId: 's1' }),
      makeRow({ id: 'l1', origin: 'local', fileId: 'file-1', rootId: 'root-1', sessionId: 's1' }),
      makeRow({ id: 'l2', origin: 'local', fileId: 'file-2', rootId: 'root-2', sessionId: 's1' }),
    ]);
  });

  it('deleteByOrigin 只删那一族并返回条数（游标删除后必须继续前进）', async () => {
    expect(await playbackProgressRepo.deleteByOrigin('web')).toBe(2);
    expect((await playbackProgressRepo.listExportable()).map((row) => row.id).sort()).toEqual(['d1', 'l1', 'l2']);
    expect(await playbackProgressRepo.deleteByOrigin('web')).toBe(0);
  });

  it('deleteByRoot 只带走那个根的行，空串哨兵行（非本地链路）不受牵连', async () => {
    expect(await playbackProgressRepo.deleteByRoot('root-1')).toBe(1);
    expect((await playbackProgressRepo.listExportable()).map((row) => row.id).sort()).toEqual(['d1', 'l2', 'w1', 'w2']);
  });

  it('saveMany 覆盖同键且不做陈旧判定（导入是用户明确动作，以文件为准）', async () => {
    await playbackProgressRepo.saveMany([
      makeRow({ id: 'w1', origin: 'web', positionSec: 999, rev: 7, updatedAt: T0 - 100_000 }),
    ]);
    const row = await playbackProgressRepo.get('w1');
    expect(row?.positionSec).toBe(999);
    // 导入路径不碰 rev（陈旧判定只属于实际播放写回），文件里是什么就是什么
    expect(row?.rev).toBe(7);
  });

  it('clear 与 count 对账（resetAllData 的清单口径）', async () => {
    expect(await playbackProgressRepo.count()).toBe(5);
    await playbackProgressRepo.clear();
    expect(await playbackProgressRepo.count()).toBe(0);
  });
});
