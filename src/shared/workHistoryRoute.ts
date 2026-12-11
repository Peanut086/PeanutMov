/**
 * 重播线索 → 播放页路由（HI-02 批次 D 从 `HistoryView` 抽出）
 *
 * 同一条 `WorkHistoryNav` 有两个消费面：观看历史的作品卡与片单的条目卡。键的口径只在播放页
 * 一处定义（`?local=1&work=&ep=&file=` 是本地片库，`?local=1` 是下载产物，其余只带线路），
 * 抄第二份的话，播放页改 query 时必然漏掉一边——而漏掉那一边是「点了不播」这种用户会当成
 * 崩溃的失败，不是能靠肉眼 review 稳住的差别。
 */
import type { RouteLocationRaw } from 'vue-router';

import type { WorkHistoryNav } from '@/types';

export function routeOfNav(nav: WorkHistoryNav): RouteLocationRaw {
  if (nav.origin === 'local') {
    return {
      name: 'player',
      params: { mediaId: nav.mediaId ?? '' },
      query: {
        local: '1',
        work: nav.mediaId ?? '',
        ...(nav.episodeId ? { ep: nav.episodeId } : {}),
        ...(nav.fileId ? { file: nav.fileId } : {}),
      },
    };
  }
  if (nav.origin === 'download') {
    return {
      name: 'player',
      params: { mediaId: nav.mediaId ?? '', ...(nav.episodeId ? { episodeId: nav.episodeId } : {}) },
      query: { local: '1', ...(nav.lineId ? { lineId: nav.lineId } : {}) },
    };
  }
  return {
    name: 'player',
    params: { mediaId: nav.mediaId ?? '', ...(nav.episodeId ? { episodeId: nav.episodeId } : {}) },
    query: nav.lineId ? { lineId: nav.lineId } : {},
  };
}

/** 起播前那一问：线索指不出可播目标，或它依赖的源已经不在了。返回 `null` 表示可以走 */
export function navBlocker(nav: WorkHistoryNav | null, sourceAlive: (sourceId: string | null) => boolean): string | null {
  if (!nav?.mediaId) return '这条记录指不出播放目标，请到媒体库或详情页重新起播';
  if (!sourceAlive(nav.sourceId)) return '无法播放，源已移除';
  return null;
}
