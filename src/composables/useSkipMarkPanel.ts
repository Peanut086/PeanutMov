/**
 * B1 第六批：跳过片头/片尾面板（B-06 + P1 人工校正三件套）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这一族对外只有三处——面板开关、进度条那三个读数
 * （`marks` / `zone` / `tier`）和一组「用户点了什么」的意图转发；归属解析（哪一集、
 * 哪条线路、哪份快照）才是它真正的内容。留在视图里时，改一次面板要多滚两千行。
 *
 * 原样保留的四条口径：
 * - 标记按「正在播的这一集」存取，本地起播时路由 `episodeId` 会带偏，所以先取播放身份
 *   （`playingIdentity.episodeId`），没有才退到路由参数。
 * - 归属标题取条目原名：换源/换线路的同季条目共享一份标记；详情还没加载完（本地优先
 *   起播）时用下载任务里存下的那份标题快照，集号解析不出时由 service 退到「整季通用」。
 * - 偏置键复用线路健康那套 `lineKey` 口径，学到的经验只作用于当前这一条线路。
 * - 续播起播点 > 0 时不自动跳（`useSkipIntro` 的 auto 闸门），这条口径由本模块喂给它。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue';

import { formatPlayerClock } from '@/shared/time';
import type { DownloadTask, MediaItem, PlayerSettings, PlayLine } from '@/types';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToast } from '@/composables/useToast';
import { useSkipIntro, type SkipIntroApi } from '@/composables/useSkipIntro';
import { skipMarkService, type SkipMarkTarget } from '@/services/skipMarkService';
import { lineKey } from '@/services/lineHealthService';

/** 只需要引擎这几个读数；整块 controller 面传进来会让本模块没法独立测 */
export interface SkipPanelPlayer {
  currentTime: number;
  duration: number;
  /** 本次起播点：> 0 即续播，见口径 4 */
  resumeStartSec: number;
}

export interface SkipMarkPanelOptions {
  item: () => MediaItem | null;
  lines: () => PlayLine[];
  mediaId: () => string;
  currentLineId: () => string | null;
  /** 本地优先起播时详情可能还没到位，这份是当时的下载任务快照 */
  playingLocalTask: () => DownloadTask | null;
  playingIdentity: () => { episodeId: string; episodeNumber: number | null } | null;
  episodeIdParam: () => string | null;
  playerSettings: () => PlayerSettings;
  player: SkipPanelPlayer;
  seek: (sec: number) => void;
}

export interface SkipMarkPanel {
  skipMarkOpen: Ref<boolean>;
  skipTarget: ComputedRef<SkipMarkTarget>;
  /** 进度条分段用（无数据为 null，进度条退回原样） */
  skipMarks: SkipIntroApi['marks'];
  skipZone: SkipIntroApi['zone'];
  skipAuto: SkipIntroApi['auto'];
  skipTier: SkipIntroApi['tier'];
  /** 点胶囊：跳出区间 */
  skipNow: SkipIntroApi['skip'];
  /** 点 ✕：本集该区段不再提示 */
  skipDismiss: SkipIntroApi['dismiss'];
  skipTargetSec: ComputedRef<number>;
  onSkipMark: (side: 'intro' | 'credits', sec: number) => Promise<void>;
  onSkipClear: (side: 'intro' | 'credits') => Promise<void>;
  onSkipNudge: (side: 'intro' | 'credits', deltaSec: number) => Promise<void>;
  onSkipApplySeason: () => Promise<void>;
  onSkipLock: (on: boolean) => Promise<void>;
  onAutoSkipChange: (value: boolean) => void;
}

export function useSkipMarkPanel(options: SkipMarkPanelOptions): SkipMarkPanel {
  const settings = useSettingsStore();
  const toast = useToast();

  const skipMarkOpen = ref(false);
  /** 片头/片尾标记按「正在播的这一集」存取；本地起播时不能被详情列表带偏 */
  const playingEpisodeId = computed(
    () => options.playingIdentity()?.episodeId ?? options.episodeIdParam() ?? '',
  );
  /**
   * 标记归属：作品身份由标题解析（换源/换线路的同季条目共享一份标记），集号解析不出时
   * 退到「整季通用」。
   */
  const skipTarget = computed<SkipMarkTarget>(() => {
    const it = options.item();
    const line = options.lines().find((l) => l.id === options.currentLineId());
    const task = options.playingLocalTask();
    return {
      mediaId: options.mediaId(),
      episodeNumber: options.playingIdentity()?.episodeNumber ?? null,
      // 详情还没加载完（本地优先起播）就用下载任务里存的那份标题快照
      title: it?.title ?? task?.title ?? null,
      // P2：同指纹版本按原秒直传；偏置键复用线路健康那套口径，学到的经验只作用于这一条线路
      contentDigest: task?.contentDigest ?? null,
      biasKey: it && line ? lineKey(it.sourceId, it.sourceItemId, line.name) : null,
    };
  });

  const skipIntro = useSkipIntro({
    target: skipTarget,
    episodeId: playingEpisodeId,
    currentTime: computed(() => options.player.currentTime),
    duration: computed(() => options.player.duration),
    autoSkip: computed(() => options.playerSettings().autoSkipIntro),
    // 续播起播不当自动跳的触发条件：见 useSkipIntro 的 auto 闸门
    resumed: computed(() => options.player.resumeStartSec > 0),
    seek: options.seek,
  });
  // 嵌套 ref 在模板里不会自动解包，摊平成顶层绑定再喂给控件
  const skipMarks = skipIntro.marks;
  const skipZone = skipIntro.zone;
  const skipAuto = skipIntro.auto;
  const skipTier = skipIntro.tier;

  /** 跳过条右侧的数字：片头给结束时刻，片尾给片尾长度 */
  const skipTargetSec = computed(() => {
    const marks = skipMarks.value;
    if (!marks) return 0;
    if (skipZone.value === 'credits') {
      return marks.creditsStartSec === null
        ? 0
        : Math.max(0, options.player.duration - marks.creditsStartSec);
    }
    return marks.introEndSec ?? 0;
  });

  /**
   * 手动标记一次。
   * 源站返回体里没有章节载体（TVBox/爬虫都没有），所以现阶段只吃手动标记；
   * 将来有源站数据时在这里合并优先级，手动标记仍然最可信赖。
   */
  async function onSkipMark(side: 'intro' | 'credits', sec: number): Promise<void> {
    const label = side === 'intro' ? '片头结束于' : '片尾开始于';
    const ok =
      side === 'intro'
        ? await skipMarkService.markIntroEnd(skipTarget.value, sec, options.player.duration)
        : await skipMarkService.markCreditsStart(skipTarget.value, sec, options.player.duration);
    if (ok) toast.success(`${label} ${formatPlayerClock(sec)}，同季各版本按尾部锚点自动对齐`);
    else toast.error('这个位置离片头/片尾太近，标了也不会跳');
  }

  async function onSkipClear(side: 'intro' | 'credits'): Promise<void> {
    await skipMarkService.clearSide(skipTarget.value, side, options.player.duration);
  }

  /**
   * P1 人工校正三件套（微调 / 套用整季 / 锁定）。写库口径全在 skipMarkService 里，
   * 面板只发意图；失败只给一条 toast，不弹错误页——标记面板不该打断播放。
   */
  async function onSkipNudge(side: 'intro' | 'credits', deltaSec: number): Promise<void> {
    const ok = await skipMarkService.nudgeSide(
      skipTarget.value,
      side,
      deltaSec,
      options.player.duration,
    );
    if (!ok) toast.error('这一侧还没有标记，先点「此刻」标一个位置');
  }

  async function onSkipApplySeason(): Promise<void> {
    const ok = await skipMarkService.applyToSeason(skipTarget.value, options.player.duration);
    if (ok) toast.success('已把当前边界设为整季默认，同季各集按时长各自对齐');
    else toast.error('还没有可套用的边界');
  }

  async function onSkipLock(on: boolean): Promise<void> {
    const ok = await skipMarkService.setLock(skipTarget.value, on, options.player.duration);
    if (ok) {
      toast.success(on ? '已锁定：本集边界不再被自动校准覆盖' : '已解锁：自动校准可覆盖本集边界');
    } else {
      toast.error('还没有可锁定的边界');
    }
  }

  function onAutoSkipChange(value: boolean): void {
    settings.updateNonBlocking({
      player: { ...options.playerSettings(), autoSkipIntro: value },
    });
  }

  return {
    skipMarkOpen,
    skipTarget,
    skipMarks,
    skipZone,
    skipAuto,
    skipTier,
    skipNow: skipIntro.skip,
    skipDismiss: skipIntro.dismiss,
    skipTargetSec,
    onSkipMark,
    onSkipClear,
    onSkipNudge,
    onSkipApplySeason,
    onSkipLock,
    onAutoSkipChange,
  };
}
