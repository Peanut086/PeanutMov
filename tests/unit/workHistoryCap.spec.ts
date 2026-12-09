/**
 * 作品级投影的行数上限（HI-01 批次 E 收口）单独成文件。
 *
 * `WORK_HISTORY_MAX` 真值是 1000，主用例文件不可能真铺一千张卡来验证触顶；这里用替身常量
 * （口径同 `queryLocalLibraryCap.spec.ts`）只钉两件事：
 * ① 触顶淘汰的是**最久没看**的那张卡（`by-updated` 升序游标），不是随机一张、也不是刚写的；
 * ② 淘汰只发生在真的多出行时——同作品键写穿更新是覆盖，不该把别的卡挤掉。
 * 裁卡对用户的代价是「历史页少一部老作品」，比整表无上限涨下去更可控，但必须可回归。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import type { WorkHistoryRecord } from '@/types';

import { resetAll } from './helpers';

const h = vi.hoisted(() => ({ cap: 3 }));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, WORK_HISTORY_MAX: h.cap };
});

const T0 = 1_700_000_000_000;

function row(id: string, updatedAt: number, over: Partial<WorkHistoryRecord> = {}): WorkHistoryRecord {
  return {
    id,
    title: id,
    posterUrl: null,
    season: 1,
    episodeNumber: 1,
    nav: { origin: 'web', sourceId: 'src', mediaId: `m-${id}`, episodeId: `m-${id}:l1:1`, lineId: 'l1', taskId: null, fileId: null },
    positionSec: 300,
    durationSec: 1_200,
    progress: 0.25,
    finished: false,
    historyIds: [`src:m-${id}`],
    showKeys: [`s:${id}:1`],
    createdAt: updatedAt,
    updatedAt,
    ...over,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('workHistory 超限淘汰', () => {
  it('铺到触顶再写新卡：最久没看的那张被裁，新的留下', async () => {
    await workHistoryRepo.saveMany([row('a', T0 + 1_000), row('b', T0 + 2_000), row('c', T0 + 3_000)]);
    expect(await workHistoryRepo.count()).toBe(h.cap);

    await workHistoryRepo.putKeepNewer(row('d', T0 + 4_000));
    expect(await workHistoryRepo.count()).toBe(h.cap);
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['d', 'c', 'b']);
    expect(await workHistoryRepo.get('a')).toBeNull();
  });

  it('同作品键的写穿更新是覆盖不是加行：不该把别的卡挤掉', async () => {
    await workHistoryRepo.saveMany([row('a', T0 + 1_000), row('b', T0 + 2_000), row('c', T0 + 3_000)]);
    await workHistoryRepo.putKeepNewer(row('a', T0 + 4_000, { positionSec: 900 }));
    expect(await workHistoryRepo.count()).toBe(h.cap);
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['a', 'c', 'b']);
    expect((await workHistoryRepo.get('a'))?.positionSec).toBe(900);
  });

  it('saveMany 逐行写也逐行裁：重建一次铺过上限只会留最近几张', async () => {
    await workHistoryRepo.saveMany([
      row('w-1', T0 + 1_000),
      row('w-2', T0 + 2_000),
      row('w-3', T0 + 3_000),
      row('w-4', T0 + 4_000),
      row('w-5', T0 + 5_000),
    ]);
    expect((await workHistoryRepo.listByUpdated()).map((r) => r.id)).toEqual(['w-5', 'w-4', 'w-3']);
  });

  it('没触顶时一张都不裁：老作品不会因为我刚看了别的东西就消失', async () => {
    await workHistoryRepo.saveMany([row('a', T0 + 1_000), row('b', T0 + 2_000)]);
    expect(await workHistoryRepo.count()).toBe(2);
    expect(await workHistoryRepo.get('a')).not.toBeNull();
  });
});
