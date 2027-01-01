import type { ComputedRef, Ref } from 'vue';
import type { Router } from 'vue-router';

import type { Episode, MediaItem, PlayLine } from '@/types';
import type { useSourceStore } from '@/stores/sourceStore';
import type { useUiStore } from '@/stores/uiStore';
import type { useToast } from '@/composables/useToast';
import { describeNetdiskLoginFailure, diagnoseNetdiskLogin } from '@/services/netdiskLoginGuard';
import { beginNetdiskLoginRetry, clearNetdiskLoginRetry, peekNetdiskLoginRetry } from '@/services/netdiskLoginRetry';
import { netdiskPlatformOfSource } from '@/services/netdiskPlatforms';
import { sourceService } from '@/services/sourceService';

export interface NetdiskLoginFlowDeps {
  router: Router;
  ui: ReturnType<typeof useUiStore>;
  toast: ReturnType<typeof useToast>;
  sources: ReturnType<typeof useSourceStore>;
  item: ComputedRef<MediaItem | null>;
  currentLine: ComputedRef<PlayLine | null>;
  lines: ComputedRef<PlayLine[]>;
  episodes: ComputedRef<Episode[]>;
  lineId: Ref<string | null>;
  manualLineId: Ref<string | null>;
  playEpisode: (ep: Episode | null, restart?: boolean) => Promise<void>;
}

export function useNetdiskLoginFlow(deps: NetdiskLoginFlowDeps) {
  const { router, ui, toast, sources, item, currentLine, lines, episodes, lineId, manualLineId, playEpisode } = deps;

  /** 网盘取址失败：按源配置识别平台并自检，给出对应提示；用户前往设置时登记返回后的重试目标 */
  async function handleNetdiskLoginRequired(ep: Episode): Promise<void> {
    const it = item.value;
    if (!it) return;
    let source = sources.sources.find((s) => s.id === it.sourceId) ?? null;
    if (!source) source = await sourceService.get(it.sourceId).catch(() => null);
    const platformKey = source ? netdiskPlatformOfSource(source) : null;
    const diagnosis = await diagnoseNetdiskLogin(platformKey);
    const ok = await ui.confirm({ ...describeNetdiskLoginFailure(diagnosis), cancelText: '取消' });
    if (!ok) return;
    if (diagnosis.status !== 'no-access') {
      beginNetdiskLoginRetry({
        mediaId: it.id,
        sourceId: it.sourceId,
        lineName: currentLine.value?.name ?? null,
        episodeId: ep.id,
        episodeNumber: ep.number,
        platformKey,
      });
    }
    await router.push('/settings/netdisk');
  }

  /** 登录返回后只提示重试发起前的剧集；线路或剧集缺失就放弃，不回退首集 */
  async function consumeNetdiskLoginRetry(): Promise<void> {
    const pending = peekNetdiskLoginRetry();
    if (!pending) return;
    clearNetdiskLoginRetry();
    const it = item.value;
    if (!it || pending.phase !== 'ready' || pending.mediaId !== it.id || pending.sourceId !== it.sourceId) return;
    const line = pending.lineName ? lines.value.find((l) => l.name === pending.lineName) : null;
    if (line) {
      lineId.value = line.id;
      manualLineId.value = line.id;
    }
    // 只在目标线路的剧集里找：同一集号在别的线路也存在，不能跨线路命中
    const hasLineIds = episodes.value.some((ep) => Boolean(ep.lineId));
    const pool = line
      ? hasLineIds
        ? episodes.value.filter((ep) => ep.lineId === line.id)
        : episodes.value
      : [];
    const target =
      pool.find((ep) => ep.id === pending.episodeId)
      ?? pool.find((ep) => ep.number === pending.episodeNumber);
    if (!target) {
      toast.info(`未找到第 ${pending.episodeNumber} 集，请重新选择`);
      return;
    }
    const ok = await ui.confirm({
      title: '登录信息已保存',
      message: `是否重试第 ${pending.episodeNumber} 集？`,
      confirmText: '重试播放',
      cancelText: '取消',
    });
    if (ok) await playEpisode(target, false);
  }

  return { handleNetdiskLoginRequired, consumeNetdiskLoginRetry };
}
