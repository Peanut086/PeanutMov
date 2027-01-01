/**
 * P1：在线流停滞的自动重取址与交还用户。
 *
 * 自动重取址最多连续两次（按集计数，换集清零）；额度用尽不再继续发请求，
 * 而是保留停滞位置并把决定权交还用户（重新获取地址 / 换同集备用线路）。
 * 离线、本地播放、换线/换源兜底进行中都不触发。
 */
import { computed, getCurrentScope, onScopeDispose, ref, watch } from 'vue';
import type { ComputedRef, Ref } from 'vue';

import type { PlaybackSource } from '@/types';
import type { PlayerController } from '@/player/PlayerController';
import type { useLibraryStore } from '@/stores/libraryStore';
import type { useUiStore } from '@/stores/uiStore';
import { logger } from '@/shared/logger';
import { playTraceService } from '@/services/playTraceService';
import { playUrlLifetimeService } from '@/services/playUrlLifetimeService';
import { secondsOf } from '@/composables/usePlayerDiagnostics';

export const ONLINE_STALL_AUTO_LIMIT = 2;

export interface OnlineStallRecoveryDeps {
  mediaId: Readonly<Ref<string | null>>;
  playback: Readonly<Ref<PlaybackSource | null>>;
  stallSignal: Readonly<Ref<{ positionSec: number } | null>>;
  failoverRunning: Readonly<Ref<boolean>>;
  hasPendingFailoverNavigation: () => boolean;
  pageAlive: () => boolean;
  isOnline: () => boolean;
  resolveAndLoad: () => Promise<boolean>;
  controller: () => PlayerController | null;
  engineKind: () => string | null;
  library: Pick<ReturnType<typeof useLibraryStore>, 'invalidatePlayCache'>;
  ui: Pick<ReturnType<typeof useUiStore>, 'toast'>;
  playing: () => boolean;
  waiting: () => boolean;
  hasError: () => boolean;
}

export interface OnlineStallRecovery {
  stallExhausted: ComputedRef<boolean>;
  stalledPositionSec: Ref<number | null>;
  retryStalledPlayback: () => Promise<boolean>;
  resetStallRecovery: () => void;
}

export function useOnlineStallRecovery(d: OnlineStallRecoveryDeps): OnlineStallRecovery {
  const rounds = ref(0);
  const stalledPositionSec = ref<number | null>(null);
  const stallExhausted = computed(() => stalledPositionSec.value !== null);
  let disposed = false;

  function resetStallRecovery(): void {
    rounds.value = 0;
    stalledPositionSec.value = null;
  }

  async function recoverAt(positionSec: number, mode: 'auto' | 'manual'): Promise<boolean> {
    const playback = d.playback.value;
    if (!playback || playback.isLocal || !d.pageAlive() || !d.isOnline()) return false;
    if (mode === 'auto') {
      rounds.value += 1;
      playTraceService.note('stall', '在线流停滞，自动重新取址续播', {
        positionSec: Math.round(positionSec),
        round: rounds.value,
        engine: d.engineKind(),
        addressAgeSec: Math.round(
          (playUrlLifetimeService.addressAgeMs(playback.url) ?? 0) / 1000,
        ),
        learnedTtlSec: secondsOf(playUrlLifetimeService.ttlOf(playback.url)),
      });
      // 顺手把这次断供记成该 host 的地址寿命样本：下次起播前就该重新取址，而不是等画面停住
      const addressAgeSec = playUrlLifetimeService.recordStale(playback.url);
      logger.warn('在线流停滞，自动重新取址续播', {
        positionSec,
        engine: d.engineKind(),
        addressAgeSec,
        url: playback.url,
      });
      d.ui.toast('播放中断，正在重新获取地址', 'info', 2200);
    } else {
      playTraceService.note('stall', '用户手动重新获取播放地址', {
        positionSec: Math.round(positionSec),
        engine: d.engineKind(),
      });
      logger.info('在线流停滞，用户手动重新取址续播', {
        positionSec,
        engine: d.engineKind(),
      });
    }
    // 先把位置写回历史：`resolveAndLoad` 的续播位取自历史记录，不 flush 就退回上一个写入点
    await d.controller()?.flushProgress();
    d.library.invalidatePlayCache(d.mediaId.value ?? '');
    const ok = await d.resolveAndLoad();
    if (!ok || !d.pageAlive() || disposed) return false;
    const ctl = d.controller();
    // 历史续播位可能比停滞位置旧几秒，差得多就直接定位回停滞点
    if (ctl && Math.abs(ctl.getState().currentTime - positionSec) > 2) ctl.seek(positionSec);
    return true;
  }

  async function autoRecover(positionSec: number): Promise<void> {
    const playback = d.playback.value;
    if (!playback || playback.isLocal || !d.pageAlive() || !d.isOnline()) return;
    if (d.failoverRunning.value || d.hasPendingFailoverNavigation()) return;
    if (rounds.value >= ONLINE_STALL_AUTO_LIMIT) {
      logger.warn('在线流停滞，自动恢复额度已用尽', {
        positionSec,
        url: playback.url,
      });
      stalledPositionSec.value = positionSec;
      return;
    }
    await recoverAt(positionSec, 'auto');
  }

  /** 面板主操作：用户明确点按才重置自动额度，并沿用保存的停滞位置 */
  async function retryStalledPlayback(): Promise<boolean> {
    const positionSec = stalledPositionSec.value;
    if (positionSec === null) return false;
    if (!d.isOnline()) {
      d.ui.toast('当前处于离线状态，无法重新获取地址', 'info');
      return false;
    }
    stalledPositionSec.value = null;
    rounds.value = 0;
    return recoverAt(positionSec, 'manual');
  }

  watch(d.stallSignal, (signal) => {
    if (signal) void autoRecover(signal.positionSec);
  });

  watch(
    () => [d.playing(), d.waiting(), d.hasError()] as const,
    ([playing, waiting, hasError]) => {
      // 画面自行恢复：撤掉交还面板；不返还自动额度，避免“停一下恢复一下”变成无限自动重连
      if (stalledPositionSec.value !== null && playing && !waiting && !hasError) {
        stalledPositionSec.value = null;
      }
    },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      resetStallRecovery();
    });
  }

  return { stallExhausted, stalledPositionSec, retryStalledPlayback, resetStallRecovery };
}
