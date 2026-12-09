import { beforeEach, describe, expect, it } from 'vitest';

import { historyRepo } from '@/db/repositories/historyRepo';
import { historyService } from '@/services/historyService';
import { appEvents } from '@/services/events';
import type { HistoryRecord, SaveProgressInput } from '@/types';

import { resetAll } from '../unit/helpers';

/**
 * 历史那一跳的陈旧判定（HI-03 批次 A，决策 U1）
 *
 * 缺陷形态：第 8 集的 5s 定时器在切集途中又跑一次，两笔写的**落库先后是随机的**，
 * 谁后落盘谁赢——于是「看到第 9 集」能被一次迟到的第 8 集采样盖回去。
 * 修法是让调用方把**采样时刻**带下来（`takenAt`），判定按观察时间而不是落库时间。
 *
 * 三条口径各自对应一种会静默出错的情况：
 * ① 带 `takenAt` 且库内更新 → 整笔拒掉，并且**不发 `history:changed`**（库没变，
 *    发事件就是让「继续观看」白重算一轮，还会把屏幕上那份新位置刷成旧值）；
 * ② 不带 `takenAt` 的调用点（完播直写、退页 flush）行为与本条加入前完全一致；
 * ③ 行上的 `updatedAt` 用采样时刻——否则拒写判定每次都只能拿写库时刻比，等于没修。
 */

const T0 = 1_700_000_000_000;

function input(overrides: Partial<SaveProgressInput> = {}): SaveProgressInput {
  return {
    sourceId: 'src-a',
    mediaId: 'src-a:m1',
    episodeId: 'src-a:m1:0:8',
    episodeNumber: 8,
    title: '士兵突击',
    posterUrl: null,
    positionSec: 400,
    durationSec: 600,
    totalEpisodes: 30,
    ...overrides,
  };
}

describe('历史写回的陈旧判定（决策 U1）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('首写带 takenAt：行上的时间戳就是采样时刻，不是落库时刻', async () => {
    const { record, outcome } = await historyService.saveProgressWithOutcome(input({ takenAt: T0 }));
    expect(outcome).toBe('written');
    expect(record.updatedAt).toBe(T0);
    expect((await historyRepo.get(record.id))?.updatedAt).toBe(T0);
  });

  it('库内行更新 → 整笔拒掉、行一字不动，且不发 history:changed', async () => {
    const ids: Array<string | null> = [];
    const off = appEvents.on('history:changed', (e) => ids.push(e.id));

    const first = await historyService.saveProgressWithOutcome(
      input({ episodeId: 'src-a:m1:0:9', episodeNumber: 9, positionSec: 100, takenAt: T0 + 60_000 }),
    );
    expect(first.outcome).toBe('written');
    expect(ids).toHaveLength(1);

    // 迟到的第 8 集采样：观察时间比第 9 集那笔早，必须让路
    const late = await historyService.saveProgressWithOutcome(input({ positionSec: 550, takenAt: T0 }));
    expect(late.outcome).toBe('rejected_stale');
    expect(ids, '拒写不该让继续观看重算一轮').toHaveLength(1);
    expect(late.record).toMatchObject({ episodeNumber: 9, positionSec: 100 });

    const row = await historyRepo.get(first.record.id);
    expect(row).toMatchObject({ episodeNumber: 9, episodeId: 'src-a:m1:0:9', positionSec: 100, updatedAt: T0 + 60_000 });
    off();
  });

  it('库内行更旧 → 照常覆盖（换设备回来续看不能被判陈旧）', async () => {
    const first = await historyService.saveProgressWithOutcome(input({ positionSec: 100, takenAt: T0 }));
    expect(first.outcome).toBe('written');

    const second = await historyService.saveProgressWithOutcome(
      input({ episodeId: 'src-a:m1:0:9', episodeNumber: 9, positionSec: 200, takenAt: T0 + 1_000 }),
    );
    expect(second.outcome).toBe('written');
    expect(second.record).toMatchObject({ episodeNumber: 9, positionSec: 200, updatedAt: T0 + 1_000 });
  });

  it('缺省不带 takenAt：与本条加入前同行为（按落库时刻，写就写）', async () => {
    const before = await historyService.saveProgress(input({ positionSec: 100 }));
    expect(before.updatedAt).toBeGreaterThan(0);

    // 同一集再写一次仍是覆盖而不是被自己拒：没有采样时刻就没有「谁更新」的依据
    const after = await historyService.saveProgress(input({ positionSec: 300 }));
    expect(after).toMatchObject({ positionSec: 300, id: before.id });
  });

  it('takenAt 非有限值时退回落库时刻（不把 NaN 写进时间格）', async () => {
    const { record, outcome } = await historyService.saveProgressWithOutcome(
      input({ takenAt: Number.NaN }),
    );
    expect(outcome).toBe('written');
    expect(Number.isFinite(record.updatedAt)).toBe(true);
    expect(record.updatedAt).toBeGreaterThan(0);
  });
});

/**
 * 备份合并的历史侧原语（HI-03 批次 B，决策 V2）
 *
 * `saveManyNewestWins` 是「新者胜」唯一该走的一条路：备份里更旧的那条留本机，
 * 返回的是**保留下来的条数**而不是写进去的条数——报告里那句「本机未覆盖 N 条」用它算。
 */
describe('historyRepo.saveManyNewestWins（决策 V2）', () => {
  function row(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
    const sourceId = overrides.sourceId ?? 'src-a';
    const mediaId = overrides.mediaId ?? `${sourceId}:m1`;
    return {
      id: `${sourceId}:${mediaId}`,
      sourceId,
      mediaId,
      episodeId: `${mediaId}:0:3`,
      episodeNumber: 3,
      title: '士兵突击',
      posterUrl: null,
      positionSec: 100,
      durationSec: 600,
      progress: 1 / 6,
      finished: false,
      totalEpisodes: 30,
      createdAt: T0 - 100_000,
      updatedAt: T0,
      ...overrides,
    };
  }

  beforeEach(async () => {
    await resetAll();
  });

  it('备份更新才覆盖；本机更新的原样留着并如实报数', async () => {
    await historyRepo.saveMany([row({ sourceId: 'src-a', updatedAt: T0 + 50_000, positionSec: 400 })]);
    await historyRepo.saveMany([row({ sourceId: 'src-b', mediaId: 'src-b:m2', id: 'src-b:src-b:m2', updatedAt: T0 - 50_000, positionSec: 50 })]);

    const incoming = [
      row({ sourceId: 'src-a', updatedAt: T0, positionSec: 111 }),
      row({ sourceId: 'src-b', mediaId: 'src-b:m2', id: 'src-b:src-b:m2', updatedAt: T0, positionSec: 222 }),
    ];
    expect(await historyRepo.saveManyNewestWins(incoming)).toBe(1);

    expect(await historyRepo.get('src-a:src-a:m1')).toMatchObject({ positionSec: 400, updatedAt: T0 + 50_000 });
    expect(await historyRepo.get('src-b:src-b:m2')).toMatchObject({ positionSec: 222, updatedAt: T0 });
  });

  it('时刻相等按「备份即事实」覆盖（与覆盖模式同一取向，避免两机僵持）', async () => {
    await historyRepo.saveMany([row({ positionSec: 400, updatedAt: T0 })]);
    expect(await historyRepo.saveManyNewestWins([row({ positionSec: 111, updatedAt: T0 })])).toBe(0);
    expect(await historyRepo.get('src-a:src-a:m1')).toMatchObject({ positionSec: 111 });
  });

  it('本机没有的同键直接建，一条都不算保留', async () => {
    expect(await historyRepo.saveManyNewestWins([row()])).toBe(0);
    expect(await historyRepo.count()).toBe(1);
  });
});
