/**
 * B1 第六批：`useLineHealthReadout` 从 `PlayerView.vue` 搬出来的两条实测口径
 *
 * 1. **未探测过的线路不给数字**（P1-4）：`statusOf === 'unknown'` 时落 `null`，
 *    而不是把 `lastResolveMs` 的缺省 0 念成「0ms 极快」——那是最容易骗到自己人的一种假数据；
 * 2. **推荐线路与续播线路解耦**：评分那次 `rankLines` 恒传 `historyEpisodeId: null`，
 *    续播位置由路由参数自己走，不许混进推荐（否则续播过一次就把推荐钉死在旧线上）。
 *
 * 键的口径也钉住：状态与耗时都按 `sourceId|sourceItemId|lineName` 取，换线路名即换一份经验。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stub = vi.hoisted(() => ({
  statuses: new Map<string, string>(),
  entries: new Map<string, { lastResolveMs: number } | null>(),
  ranked: [] as { id: string }[],
  rankLines: vi.fn((_: unknown) => stub.ranked),
}));

vi.mock('@/services/lineHealthService', () => ({
  lineHealthService: {
    statusOf: (key: string) => stub.statuses.get(key) ?? 'unknown',
    entryOf: (key: string) => stub.entries.get(key) ?? null,
  },
  lineKey: (sourceId: string, sourceItemId: string, lineName: string) =>
    `${sourceId}|${sourceItemId}|${lineName}`,
}));
vi.mock('@/services/lineRanking', () => ({ rankLines: stub.rankLines }));

import { ref } from 'vue';
import { useLineHealthReadout } from '@/composables/useLineHealthReadout';
import type { Episode, MediaItem, PlayLine } from '@/types';

const ITEM = {
  id: 'm1',
  sourceId: 'src-a',
  sourceItemId: 'si-1',
  title: '测试剧',
} as unknown as MediaItem;
const LINES: PlayLine[] = [
  { id: 'L1', name: '线路一' },
  { id: 'L2', name: '线路二' },
] as unknown as PlayLine[];
const EPISODES = [{ id: 'e1', number: 1 }] as unknown as Episode[];

function setup(item: MediaItem | null = ITEM, lines: PlayLine[] = LINES) {
  const itemRef = ref<MediaItem | null>(item);
  const readout = useLineHealthReadout({
    item: () => itemRef.value,
    lines: () => lines,
    episodes: () => EPISODES,
  });
  return { readout, itemRef };
}

beforeEach(() => {
  stub.statuses.clear();
  stub.entries.clear();
  stub.ranked = [];
  stub.rankLines.mockClear();
});

describe('useLineHealthReadout · 状态与耗时', () => {
  it('没有条目时三格全空：不拿线路 id 猜一份健康度', () => {
    const { readout } = setup(null);
    expect([...readout.lineStatuses.value.keys()]).toEqual([]);
    expect([...readout.lineLatencies.value.keys()]).toEqual([]);
    expect(readout.recommendedLineId.value).toBeNull();
  });

  it('按 lineKey 逐线取状态，键里带线路名而不是线路 id', () => {
    stub.statuses.set('src-a|si-1|线路一', 'dead');
    const { readout } = setup();
    expect(readout.lineStatuses.value.get('L1')).toBe('dead');
    expect(readout.lineStatuses.value.get('L2')).toBe('unknown');
  });

  it('P1-4：没探测过的线路给 null，不给缺省的 0', () => {
    stub.statuses.set('src-a|si-1|线路一', 'healthy');
    stub.entries.set('src-a|si-1|线路一', { lastResolveMs: 0 });
    stub.entries.set('src-a|si-1|线路二', { lastResolveMs: 880 });
    const { readout } = setup();
    // 反证：探过的线路即便耗时真是 0 也照念——被挡掉的只是「没数据」那条路
    expect(readout.lineLatencies.value.get('L1')).toBe(0);
    expect(readout.lineLatencies.value.get('L2')).toBeNull();
  });

  it('条目换成 null 后读数跟着清空，不留上一部的旧状态', () => {
    stub.statuses.set('src-a|si-1|线路一', 'dead');
    const { readout, itemRef } = setup();
    expect(readout.lineStatuses.value.get('L1')).toBe('dead');
    itemRef.value = null;
    expect([...readout.lineStatuses.value.keys()]).toEqual([]);
  });
});

describe('useLineHealthReadout · 推荐线路', () => {
  it('取排名第一那条的 id，且不把续播集号掺进评分', () => {
    stub.ranked = [{ id: 'L2' }, { id: 'L1' }];
    const { readout } = setup();
    expect(readout.recommendedLineId.value).toBe('L2');
    expect(stub.rankLines).toHaveBeenCalledWith({
      lines: LINES,
      historyEpisodeId: null,
      episodes: EPISODES,
      buildKey: expect.any(Function),
    });
  });

  it('有线路但一条都没评上分时报不出推荐，也不编一个首条', () => {
    stub.ranked = [];
    const { readout } = setup();
    expect(readout.recommendedLineId.value).toBeNull();
  });

  it('buildKey 用的是条目身份：换条目后评分键跟着换', () => {
    stub.ranked = [{ id: 'L1' }];
    const { readout, itemRef } = setup();
    expect(readout.recommendedLineId.value).toBe('L1');
    type RankArg = { buildKey: (l: PlayLine) => string };
    const arg = stub.rankLines.mock.calls.at(-1)![0] as RankArg;
    expect(arg.buildKey(LINES[0]!)).toBe('src-a|si-1|线路一');

    itemRef.value = {
      ...ITEM,
      sourceId: 'src-b',
      sourceItemId: 'si-2',
    } as unknown as MediaItem;
    expect(readout.recommendedLineId.value).toBe('L1');
    const next = stub.rankLines.mock.calls.at(-1)![0] as RankArg;
    expect(next).not.toBe(arg);
    expect(next.buildKey(LINES[1]!)).toBe('src-b|si-2|线路二');
  });
});
