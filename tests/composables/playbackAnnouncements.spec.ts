/**
 * B1 第六批：`usePlaybackAnnouncements` 从 `PlayerView.vue` 搬出来的三条播报口径
 *
 * 这块最难守的是「什么时候**不**说话」，所以每例都配反证：
 * 1. **AC-68 只认集号越界**：记录集号 > 当前最大集号才算已下线；同集号但 id 变了是正常
 *    重映射（`resolveTargetEpisode` 按集号命中），弹提示反而是噪声；路由里的 id 仍在列表时
 *    连判定都不进。
 * 2. **一次性**：同一集号、同一线路只播一次——切线路和整页重载不该重复弹；换片由视图调
 *    `resetAnnouncements()` 清零，旧片的读数不能跟着新片走。
 * 3. **历史线路失效要等 `detailReady`**：详情没到位时 `lines` 是空数组，直接判会把
 *    「还没加载」误报成「已失效」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, reactive } from 'vue';

const stub = vi.hoisted(() => ({
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  progressOf: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    info: stub.toastInfo,
    success: stub.toastSuccess,
    error: stub.toastError,
  }),
}));
// 历史行是外部读数：这里只喂「有没有这条记录、指向哪集哪线」，不建 DB
vi.mock('@/stores/historyStore', () => ({
  useHistoryStore: () => ({
    progressOf: (sourceId: string, mediaId: string) => stub.progressOf(sourceId, mediaId),
  }),
}));

import {
  usePlaybackAnnouncements,
  type PlaybackAnnouncements,
} from '@/composables/usePlaybackAnnouncements';
import type { Episode, HistoryRecord, MediaItem, PlayLine } from '@/types';

const ITEM = {
  id: 'm1',
  sourceId: 'src-a',
  sourceItemId: 'si-1',
  title: '测试剧',
} as unknown as MediaItem;
/** 现存三集，且路由里那个 id 已不在列表中（下线/换源后的常见形状） */
const EPISODES = [
  { id: 'e1', number: 1 },
  { id: 'e2', number: 2 },
  { id: 'e3', number: 3 },
] as unknown as Episode[];
const LINES = [{ id: 'L1', name: '线路一' }] as unknown as PlayLine[];
/** 深链进来时的那条历史行：看到第 9 集、走的是 L9 —— 两者在当前源里都已不存在 */
const RECORD = { episodeId: 'e9', episodeNumber: 9, lineId: 'L9' } as unknown as HistoryRecord;

interface Harness {
  api: PlaybackAnnouncements;
  set: (patch: Record<string, unknown>) => void;
}

function setup(
  overrides: Partial<{
    item: MediaItem | null;
    lines: PlayLine[];
    episodes: Episode[];
    episodeIdParam: string | null;
    lineIdParam: string | null;
    detailReady: boolean;
    mediaHistoryRecord: HistoryRecord | null;
  }> = {},
): Harness {
  const state = reactive({
    item: ITEM,
    lines: LINES,
    episodes: EPISODES,
    episodeIdParam: 'e9',
    lineIdParam: 'L9',
    detailReady: true,
    mediaHistoryRecord: RECORD,
    ...overrides,
  }) as Record<string, unknown>;
  // 两条播报读的是同一条历史行：store 的 `progressOf` 直接跟着这份状态走
  stub.progressOf.mockImplementation(() => state.mediaHistoryRecord);

  let api!: PlaybackAnnouncements;
  mount(
    defineComponent({
      setup() {
        api = usePlaybackAnnouncements({
          item: () => state.item as MediaItem | null,
          lines: () => state.lines as PlayLine[],
          episodes: () => state.episodes as Episode[],
          episodeIdParam: () => state.episodeIdParam as string | null,
          lineIdParam: () => state.lineIdParam as string | null,
          detailReady: () => state.detailReady as boolean,
          mediaHistoryRecord: () => state.mediaHistoryRecord as HistoryRecord | null,
        });
        return () => h('div');
      },
    }),
  );

  return {
    api,
    set: (patch) => Object.assign(state, patch),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('usePlaybackAnnouncements · 已下线集（AC-68）', () => {
  it('记录集号越过最大集号才算下线，文案念「已从第 1 集开始」', () => {
    const s = setup();
    expect(s.api.offlineEpisodeNumber.value).toBe(9);
    s.api.announceOfflineEpisode();
    expect(stub.toastInfo).toHaveBeenCalledWith(
      '看到第 9 集（已下线），已从第 1 集开始',
      3600,
    );
  });

  it('反证三则：路由 id 还在列表 / 同集号能命中 / 压根没有历史行，都不算下线', () => {
    const stillThere = setup({ episodeIdParam: 'e2' });
    expect(stillThere.api.offlineEpisodeNumber.value).toBeNull();

    // 集号能命中（id 变了属正常重映射）：只换了 recordedEpisodeId，集号仍在范围内
    const remapped = setup({
      mediaHistoryRecord: { episodeId: 'gone', episodeNumber: 2, lineId: 'L9' } as HistoryRecord,
    });
    expect(remapped.api.offlineEpisodeNumber.value).toBeNull();

    const noHistory = setup({ mediaHistoryRecord: null });
    expect(noHistory.api.offlineEpisodeNumber.value).toBeNull();
  });

  it('同一集号只播一次，resetAnnouncements 之后换片才重新播', () => {
    const s = setup();
    s.api.announceOfflineEpisode();
    s.api.announceOfflineEpisode();
    expect(stub.toastInfo).toHaveBeenCalledTimes(1);

    s.api.resetAnnouncements();
    s.api.announceOfflineEpisode();
    expect(stub.toastInfo).toHaveBeenCalledTimes(2);
  });
});

describe('usePlaybackAnnouncements · 历史线路失效', () => {
  it('详情已到位且请求的线路不在列表里：播一次，重复调用不重播', () => {
    const s = setup();
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).toHaveBeenCalledWith('历史线路已不可用，已切换到可用线路', 3600);
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).toHaveBeenCalledTimes(1);
  });

  it('反证：详情没到位时不判失效（空列表会把「还没加载」误报成「已失效」）', () => {
    const s = setup({ detailReady: false, lines: [] });
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).not.toHaveBeenCalled();
  });

  it('反证：线路还活着 / 请求的不是历史那条 / 没有线路参数，都闭嘴', () => {
    const alive = setup({
      lineIdParam: 'L1',
      mediaHistoryRecord: { lineId: 'L1' } as HistoryRecord,
    });
    alive.api.announceHistoryLineFallback();
    expect(stub.toastInfo).not.toHaveBeenCalled();

    const notFromHistory = setup({ mediaHistoryRecord: null, lineIdParam: 'L9' });
    notFromHistory.api.announceHistoryLineFallback();
    expect(stub.toastInfo).not.toHaveBeenCalled();

    const noParam = setup({ lineIdParam: null });
    noParam.api.announceHistoryLineFallback();
    expect(stub.toastInfo).not.toHaveBeenCalled();
  });

  it('详情后到位：先闭嘴，到位后同一句才播得出去', () => {
    const s = setup({ detailReady: false });
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).not.toHaveBeenCalled();

    s.set({ detailReady: true });
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).toHaveBeenCalledWith('历史线路已不可用，已切换到可用线路', 3600);
  });

  it('resetAnnouncements 清掉这份一次性：换片回同一部同一线还能再播一条', () => {
    const s = setup();
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).toHaveBeenCalledTimes(1);

    s.api.resetAnnouncements();
    s.api.announceHistoryLineFallback();
    expect(stub.toastInfo).toHaveBeenCalledTimes(2);
  });
});
