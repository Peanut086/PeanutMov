import { beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '@/db/index';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { AppError } from '@/shared/errors';
import type { WorkHistoryRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 作品级观看记录投影仓储（HI-01 批次 A）
 *
 * 本表是派生投影，不是事实源，所以这里的重点与 v15 那张表相反：不在「写进去对不对」，
 * 而在三条会静默错掉的规矩——① 两条写穿链路赛跑时迟到的旧读数必须被拒（否则卡片会退回「看得更少」）；
 * ② 撤销整组删除走 `saveMany`，**不判陈旧**（判了撤销就撤不回来）；
 * ③ 重建的 clear + saveMany 要能并进外层事务（同 REV-01：事务内只 await 本事务的请求）。
 */

const T0 = 1_700_000_000_000;

function makeRow(overrides: Partial<WorkHistoryRecord> = {}): WorkHistoryRecord {
  return {
    id: '士兵突击',
    title: '士兵突击',
    posterUrl: 'https://example.com/p.jpg',
    season: 1,
    episodeNumber: 8,
    nav: { origin: 'web', sourceId: 'src', mediaId: 'm1', episodeId: 'm1:line-1:8', lineId: 'line-1', taskId: null, fileId: null },
    positionSec: 600,
    durationSec: 2_700,
    progress: 0.222,
    finished: false,
    historyIds: ['src:m1'],
    showKeys: ['s:士兵突击:1'],
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('workHistoryRepo 写穿闸门', () => {
  it('首写落库；同作品键是覆盖不是加行（一行 = 一部作品）', async () => {
    expect(await workHistoryRepo.putKeepNewer(makeRow())).toBe(true);
    expect(await workHistoryRepo.putKeepNewer(makeRow({ episodeNumber: 9, updatedAt: T0 + 1_000 }))).toBe(true);
    expect(await workHistoryRepo.count()).toBe(1);
    const row = await workHistoryRepo.get('士兵突击');
    expect(row?.episodeNumber).toBe(9);
    // createdAt 认首写：卡的「第一次看」不能被后续写穿冲掉
    expect(row?.createdAt).toBe(T0);
  });

  it('迟到的旧读数整行不写：卡片不会退回「看得更少」', async () => {
    await workHistoryRepo.putKeepNewer(makeRow({ episodeNumber: 12, positionSec: 1_200, updatedAt: T0 + 5_000 }));
    // 另一条写穿链路带着更早的事实时刻到达（并发进度写 / 备份导入后的补写）
    expect(await workHistoryRepo.putKeepNewer(makeRow({ episodeNumber: 3, positionSec: 100, updatedAt: T0 + 1_000 }))).toBe(false);
    const row = await workHistoryRepo.get('士兵突击');
    expect(row?.episodeNumber).toBe(12);
    expect(row?.positionSec).toBe(1_200);
  });

  it('同刻平局放行：两条链路对同一事实时刻各算一次，结果应当一致而不是随机留一份', async () => {
    await workHistoryRepo.putKeepNewer(makeRow({ updatedAt: T0 + 2_000 }));
    expect(await workHistoryRepo.putKeepNewer(makeRow({ episodeNumber: 4, updatedAt: T0 + 2_000 }))).toBe(true);
    expect((await workHistoryRepo.get('士兵突击'))?.episodeNumber).toBe(4);
  });

  it('nav / season 为 null 的行照常往返：不进索引的两格允许缺（只有 by-updated）', async () => {
    await workHistoryRepo.putKeepNewer(makeRow({ nav: null, season: null, episodeNumber: -1 }));
    const row = await workHistoryRepo.get('士兵突击');
    expect(row?.nav).toBeNull();
    expect(row?.season).toBeNull();
    // 进索引之外的「不知道」仍写 -1 哨兵，与 v15 同口径
    expect(row?.episodeNumber).toBe(-1);
  });
});

describe('workHistoryRepo 读取形态', () => {
  it('listByUpdated 按 updatedAt 倒序，limit 生效', async () => {
    await workHistoryRepo.saveMany([
      makeRow({ id: 'a', updatedAt: T0 + 1 }),
      makeRow({ id: 'b', updatedAt: T0 + 3 }),
      makeRow({ id: 'c', updatedAt: T0 + 2 }),
    ]);
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect((await workHistoryRepo.listByUpdated(2)).map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('listByIds 按入参顺序返回，账本里指向不存在的行按缺失跳过', async () => {
    await workHistoryRepo.saveMany([makeRow({ id: 'a' }), makeRow({ id: 'b' })]);
    expect((await workHistoryRepo.listByIds(['b', 'missing', 'a'])).map((r) => r.id)).toEqual(['b', 'a']);
    expect(await workHistoryRepo.listByIds([])).toEqual([]);
  });
});

describe('workHistoryRepo 重建与整组写回', () => {
  it('saveMany 不判陈旧（撤销删除要能盖回更新的卡），clear 复位整表', async () => {
    await workHistoryRepo.putKeepNewer(makeRow({ episodeNumber: 20, updatedAt: T0 + 9_000 }));
    await workHistoryRepo.saveMany([makeRow({ episodeNumber: 5, updatedAt: T0 + 100 })]);
    expect((await workHistoryRepo.get('士兵突击'))?.episodeNumber).toBe(5);
    expect(await workHistoryRepo.count()).toBe(1);
    await workHistoryRepo.clear();
    expect(await workHistoryRepo.count()).toBe(0);
  });

  it('传入外层 tx 时并入该事务，且随外层一起回滚（重建的 clear + saveMany 必须同事务）', async () => {
    await workHistoryRepo.saveMany([makeRow({ id: 'keep' })]);
    await expect(
      withTx(['workHistory'], 'readwrite', async (tx) => {
        await workHistoryRepo.clear(tx);
        await workHistoryRepo.putKeepNewer(makeRow({ id: 'soldier' }), tx);
        expect(await workHistoryRepo.count(tx)).toBe(1);
        throw new Error('boom');
      }),
    ).rejects.toBeInstanceOf(AppError);
    // 外层回滚：clear 与那条写入都没生效，老行还在
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['keep']);
  });

  it('remove 只删点到的那张卡', async () => {
    await workHistoryRepo.saveMany([makeRow({ id: 'a' }), makeRow({ id: 'b' })]);
    await workHistoryRepo.remove('a');
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['b']);
  });
});
