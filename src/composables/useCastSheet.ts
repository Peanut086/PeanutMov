/**
 * F08 投屏控制面板的状态：设备列表、会话、远端进度读数，以及「交回手机继续看」。
 *
 * 放在 composable 而不是 PlayerView 里，是 PlayerView 的体积闸门逼出来的（脚本块已到顶格），
 * 但确实更合适：这一堆状态只有弹层会读，视图只需要「开面板」这一个动作。
 *
 * 会话生命周期三条收口，缺一条就会留下一个还在给电视放片的局域网端口：
 * - 用户点「停止投屏」/「回到手机看」→ `finish()`；
 * - 弹层关闭**不**收口（电视继续放是这条功能的本意）；
 * - 组件卸载（离开播放页）→ 静默 `finish()`。
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';

import { dlnaService } from '@/services/dlnaService';
import { castService } from '@/services/castService';
import { isDlnaAvailable, type DlnaDevice } from '@/native/dlnaPlugin';
import { useToast } from '@/composables/useToast';
import { logger } from '@/shared/logger';
import { formatPlayerClock } from '@/shared/time';
import type { CastMode, CastSession } from '@/services/dlnaService';
import type { PlaybackSource } from '@/types';

export interface CastSheetOptions {
  playback: () => PlaybackSource | null;
  title: () => string;
  durationSec: () => number;
  /** 投出去之后手机不再出声：先暂停本机播放 */
  pauseLocal: () => void;
  /** 交回手机时按电视位置续播（秒） */
  resumeLocal: (seconds: number) => void;
}

export interface CastSheet {
  castOpen: Ref<boolean>;
  dlnaSupported: Ref<boolean | null>;
  devices: Ref<DlnaDevice[]>;
  scanning: Ref<boolean>;
  starting: Ref<boolean>;
  castNotice: Ref<string | null>;
  session: Ref<CastSession | null>;
  remoteState: Ref<string>;
  readonly remoteLabel: ComputedRef<string>;
  readonly modeLabel: ComputedRef<string | null>;
  open: () => void;
  rescan: () => Promise<void>;
  pick: (device: DlnaDevice) => Promise<void>;
  togglePlay: () => Promise<void>;
  nudge: (deltaSec: number) => Promise<void>;
  handBack: () => Promise<void>;
  stopCast: () => Promise<void>;
  shareViaSystem: () => Promise<void>;
}

/** 投屏模式的人话说明：用户需要知道的是「手机能不能锁屏」，不是 UPnP 术语 */
const MODE_TEXT: Record<CastMode, string> = {
  file: '已把本机下载的成品交给电视，进度可随便拖',
  direct: '电视直接连源站，手机可以离手',
  upstream: '这条线路要经手机中转，投屏期间别关应用或断网',
};

const POLL_MS = 5000;

export function useCastSheet(options: CastSheetOptions): CastSheet {
  const toast = useToast();

  const castOpen = ref(false);
  const dlnaSupported = ref<boolean | null>(null);
  const devices = ref<DlnaDevice[]>([]);
  const scanning = ref(false);
  const starting = ref(false);
  const castNotice = ref<string | null>(null);
  const session = ref<CastSession | null>(null);
  const remoteState = ref('unknown');
  const remoteSec = ref(0);
  const totalSec = ref(0);
  let poll: ReturnType<typeof setInterval> | null = null;

  const remoteLabel = computed(() => {
    const total = totalSec.value || options.durationSec();
    return `${formatPlayerClock(remoteSec.value)}${total > 0 ? ` / ${formatPlayerClock(total)}` : ''}`;
  });

  const modeLabel = computed(() => (session.value ? MODE_TEXT[session.value.mode] : null));

  function stopPolling(): void {
    if (poll) clearInterval(poll);
    poll = null;
  }

  async function pollOnce(): Promise<void> {
    if (!session.value) return;
    const here = await dlnaService.readPosition();
    if (!here) return;
    // 读不到传输态就保留上一次已知态：把它抹成 unknown 会让「暂停」按钮变成「继续」，
    // 下一次点击于是给正在放的电视又发一遍 Play。
    if (here.state && here.state !== 'unknown') remoteState.value = here.state;
    // 渲染器偶尔在暂停时回 0，别把读数抹成 00:00 让用户以为片头重放
    if (here.relTimeSec > 0) remoteSec.value = here.relTimeSec;
    if (here.durationSec > 0) totalSec.value = here.durationSec;
  }

  function startPolling(): void {
    stopPolling();
    void pollOnce();
    poll = setInterval(() => void pollOnce(), POLL_MS);
  }

  async function rescan(): Promise<void> {
    if (scanning.value) return;
    scanning.value = true;
    castNotice.value = null;
    const result = await dlnaService.scan();
    devices.value = result.devices;
    scanning.value = false;
    if (result.error) castNotice.value = result.error;
    else if (result.notice) castNotice.value = result.notice;
    else if (result.devices.length === 0) castNotice.value = '没找到可投的设备，确认电视与手机在同一个 WiFi';
  }

  async function pick(device: DlnaDevice): Promise<void> {
    if (starting.value) return;
    starting.value = true;
    const result = await dlnaService.start({
      device,
      playback: options.playback(),
      title: options.title(),
      durationSec: options.durationSec(),
    });
    starting.value = false;
    if (!result.ok) {
      castNotice.value = result.message;
      return;
    }
    options.pauseLocal();
    session.value = dlnaService.current();
    remoteState.value = 'PLAYING';
    remoteSec.value = 0;
    startPolling();
    toast.success(`已投到 ${device.name || '客厅电视'}`);
  }

  async function togglePlay(): Promise<void> {
    const active = session.value;
    if (!active) return;
    const next = remoteState.value === 'PLAYING' ? 'Pause' : 'Play';
    const result = await dlnaService.send(next);
    if (!result.ok) {
      castNotice.value = result.error ?? '电视没响应这条指令';
      return;
    }
    remoteState.value = next === 'Pause' ? 'PAUSED_PLAYBACK' : 'PLAYING';
    castNotice.value = null;
  }

  async function nudge(deltaSec: number): Promise<void> {
    const active = session.value;
    if (!active) return;
    const result = await dlnaService.nudge(deltaSec);
    if (!result.ok) {
      castNotice.value = result.error ?? '这台电视不支持拖动进度';
      return;
    }
    remoteSec.value = Math.max(0, remoteSec.value + deltaSec);
    castNotice.value = null;
  }

  async function endSession(): Promise<number> {
    stopPolling();
    const { handedBackSec } = await dlnaService.finish();
    session.value = null;
    remoteState.value = 'unknown';
    return handedBackSec;
  }

  async function handBack(): Promise<void> {
    const sec = await endSession();
    castOpen.value = false;
    if (sec > 0) {
      options.resumeLocal(sec);
      toast.success(`已回到手机，接着 ${formatPlayerClock(sec)} 这里放`);
      return;
    }
    options.resumeLocal(0);
    toast.info('已回到手机播放');
  }

  async function stopCast(): Promise<void> {
    await endSession();
    castOpen.value = false;
    toast.info('已停止投屏');
  }

  /** 系统分享通道（`CastShare`）保留为面板里的第二选择：投别的 App，而不是投渲染器 */
  async function shareViaSystem(): Promise<void> {
    const playback = options.playback();
    if (!playback?.url) {
      toast.info('暂无可投屏的内容');
      return;
    }
    try {
      const result = await castService.cast({
        kind: 'url',
        url: playback.url,
        mime: playback.format === 'hls' ? 'application/x-mpegURL' : 'video/*',
        title: options.title(),
        linkedUrl: playback.url,
      });
      if (!result.started) {
        toast.info(result.reason === 'canceled' ? '已取消投屏' : '未找到可用的投屏目标');
      }
    } catch (e) {
      toast.info(e instanceof Error ? e.message : '分享失败');
    }
  }

  function open(): void {
    castOpen.value = true;
    if (dlnaSupported.value === null) {
      void isDlnaAvailable().then((ok) => {
        dlnaSupported.value = ok;
        if (!ok) castNotice.value = '当前环境没有 DLNA 投屏通道（仅 Android App 可用）';
        else void rescan();
      });
      return;
    }
    if (dlnaSupported.value) void rescan();
    else castNotice.value = '当前环境没有 DLNA 投屏通道（仅 Android App 可用）';
  }

  // 面板关着就别轮询：UPnP 的 GetPositionInfo 是 HTTP 请求，白问一次也是问
  watch(castOpen, (isOpen) => {
    if (!isOpen) stopPolling();
    else if (session.value) startPolling();
  });

  onBeforeUnmount(() => {
    stopPolling();
    if (dlnaService.current()) {
      void dlnaService
        .finish()
        .then(() => logger.info('离开播放页，投屏会话已收口', {}))
        .catch(() => undefined);
    }
  });

  return {
    castOpen,
    dlnaSupported,
    devices,
    scanning,
    starting,
    castNotice,
    session,
    remoteLabel,
    remoteState,
    modeLabel,
    open,
    rescan,
    pick,
    togglePlay,
    nudge,
    handBack,
    stopCast,
    shareViaSystem,
  };
}
