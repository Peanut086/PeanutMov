/**
 * B1 第六批：线路健康读数（状态点 / 探测耗时 / 推荐线路）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这三格都是 `lineHealthService` 的纯读数，不参与起播状态机，
 * 也不被脚本任何一处回写——留在 3,000 行的 setup 里只会让「换线」相关改动每次都翻同一屏。
 *
 * 两条实测换来的口径原样保留：
 * - P1-4：未探测过的线路**不给数字**，`statusOf() === 'unknown'` 时落 `null`，
 *   而不是把 `lastResolveMs` 的缺省 0 当成「0ms 极快」。
 * - 推荐线路与续播线路解耦：`rankLines` 这里传 `historyEpisodeId: null`，续播那条自己走路由参数。
 */
import { computed, type ComputedRef } from 'vue';

import type { Episode, MediaItem, PlayLine } from '@/types';
import { lineHealthService, lineKey, type LineHealthStatus } from '@/services/lineHealthService';
import { rankLines } from '@/services/lineRanking';

export interface LineHealthReadoutOptions {
  item: () => MediaItem | null;
  lines: () => PlayLine[];
  episodes: () => Episode[];
}

export interface LineHealthReadout {
  lineStatuses: ComputedRef<Map<string, LineHealthStatus>>;
  lineLatencies: ComputedRef<Map<string, number | null>>;
  recommendedLineId: ComputedRef<string | null>;
}

export function useLineHealthReadout(options: LineHealthReadoutOptions): LineHealthReadout {
  /** 批次1：线路健康状态 Map（供 LineSelector 显示状态点） */
  const lineStatuses = computed(() => {
    const map = new Map<string, LineHealthStatus>();
    const it = options.item();
    if (!it) return map;
    for (const line of options.lines()) {
      const key = lineKey(it.sourceId, it.sourceItemId, line.name);
      map.set(line.id, lineHealthService.statusOf(key));
    }
    return map;
  });

  /** P1-4：线路最近一次探测耗时（ms）；未探测过的线路不给数字，不编造 */
  const lineLatencies = computed(() => {
    const map = new Map<string, number | null>();
    const it = options.item();
    if (!it) return map;
    for (const line of options.lines()) {
      const key = lineKey(it.sourceId, it.sourceItemId, line.name);
      const known = lineHealthService.statusOf(key) !== 'unknown';
      map.set(line.id, known ? (lineHealthService.entryOf(key)?.lastResolveMs ?? null) : null);
    }
    return map;
  });

  /** 批次1：推荐的线路 ID（评分最高） */
  const recommendedLineId = computed(() => {
    const it = options.item();
    const lines = options.lines();
    if (!it || lines.length === 0) return null;
    const ranked = rankLines({
      lines,
      historyEpisodeId: null, // 评分推荐与续播线路解耦
      episodes: options.episodes(),
      buildKey: (line) => lineKey(it.sourceId, it.sourceItemId, line.name),
    });
    return ranked[0]?.id ?? null;
  });

  return { lineStatuses, lineLatencies, recommendedLineId };
}
