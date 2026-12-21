/**
 * B1 第六批：两条「历史指向的东西已经不在了」播报（已下线集 / 历史线路失效）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这两条都只是读数 + 一次性 Toast，跟起播状态机无关，
 * 但各自带一条实测换来的去重口径，散在视图里最容易被后来人在调用点重复触发。
 *
 * 原样保留的三条口径：
 * - AC-68：只有「记录集号 > 当前最大集号」才算已下线；同集号但 id 变了属正常重映射，
 *   由 `resolveTargetEpisode` 按集号命中，不打扰用户。
 * - 同一集号 / 同一线路只播一次（`announced*` 状态在本模块内），切线路与整页重载都不再弹；
 *   换片是另一回事，由视图的 `mediaId` 监听调 `resetAnnouncements()` 清零。
 * - 历史线路失效的判定要等 `detailReady`：详情没到位时 `lines` 是空的，会把「还没加载」误报成失效。
 */
import { computed, ref, type ComputedRef } from 'vue';

import type { Episode, HistoryRecord, MediaItem, PlayLine } from '@/types';
import { useHistoryStore } from '@/stores/historyStore';
import { useToast } from '@/composables/useToast';
import { offlineEpisodeMessage, resolveTargetEpisode } from '@/player/episodeFallback';

export interface PlaybackAnnouncementsOptions {
  item: () => MediaItem | null;
  lines: () => PlayLine[];
  episodes: () => Episode[];
  episodeIdParam: () => string | null;
  lineIdParam: () => string | null;
  detailReady: () => boolean;
  /** 当前作品那条历史行（可能为 null：深链进来还没落库） */
  mediaHistoryRecord: () => HistoryRecord | null;
}

export interface PlaybackAnnouncements {
  offlineEpisodeNumber: ComputedRef<number | null>;
  announceOfflineEpisode: () => void;
  announceHistoryLineFallback: () => void;
  /** 换片时要清零的一次性播报状态（`announced*`），由视图的 media 监听复位 */
  resetAnnouncements: () => void;
}

export function usePlaybackAnnouncements(
  options: PlaybackAnnouncementsOptions,
): PlaybackAnnouncements {
  const history = useHistoryStore();
  const toast = useToast();

  /**
   * 历史记录的集号已超出当前源范围（AC-68）。
   *
   * 路由里的 `episodeId` 在详情加载后可能已经不存在（剧集下线/换线路）。
   * 只有「记录集号 > 当前最大集号」才算已下线；同集号但 id 变了属于正常重映射，
   * 由 `resolveTargetEpisode` 按集号命中，不打扰用户。
   */
  const offlineEpisodeNumber = computed<number | null>(() => {
    const it = options.item();
    const param = options.episodeIdParam();
    const list = options.episodes();
    if (!it || !param || list.length === 0) return null;
    if (list.some((ep) => ep.id === param)) return null;
    const rec = history.progressOf(it.sourceId, it.id);
    if (!rec) return null;
    return resolveTargetEpisode({
      recordedEpisodeId: rec.episodeId,
      recordedNumber: rec.episodeNumber,
      episodes: list,
    }).offlineNumber;
  });

  /** 同一集号只提示一次（避免切线路/重载时重复弹） */
  const announcedOffline = ref<number | null>(null);

  /** 已下线提示：Toast 文案「看到第 N 集（已下线），已从第 1 集开始」 */
  function announceOfflineEpisode(): void {
    const n = offlineEpisodeNumber.value;
    if (n === null || announcedOffline.value === n) return;
    announcedOffline.value = n;
    toast.info(offlineEpisodeMessage(n), 3600);
  }

  const historyLineUnavailable = computed(() => {
    const requested = options.lineIdParam();
    const recorded = options.mediaHistoryRecord()?.lineId;
    return options.detailReady()
      && requested !== null
      && recorded === requested
      && options.lines().length > 0
      && !options.lines().some((line) => line.id === requested);
  });

  const announcedHistoryLineFallback = ref<string | null>(null);

  function announceHistoryLineFallback(): void {
    const requested = options.lineIdParam();
    if (!historyLineUnavailable.value || requested === null) return;
    if (announcedHistoryLineFallback.value === requested) return;
    announcedHistoryLineFallback.value = requested;
    toast.info('历史线路已不可用，已切换到可用线路', 3600);
  }

  /** 换片复位：旧集号的「已下线」与旧线路的「已切换」都不该跟着新片走 */
  function resetAnnouncements(): void {
    announcedOffline.value = null;
    announcedHistoryLineFallback.value = null;
  }

  return {
    offlineEpisodeNumber,
    announceOfflineEpisode,
    announceHistoryLineFallback,
    resetAnnouncements,
  };
}
