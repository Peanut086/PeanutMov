/**
 * 播放器瞬时状态 Store（PKG-A 自有）
 *
 * 高频更新（timeupdate 4~10Hz）只写内存，不落库；进度落库由
 * `ProgressReporter` → `PlayerController` 的 onProgress 回调完成。
 * 契约见技术方案 API-14 的 `playerStore`。
 */
import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';

import type { AppErrorShape, PlaybackRate, SubtitleTrack } from '@/types';
import type { AssDocument } from '@/player/assTypes';
import { DEFAULT_PLAYBACK_RATE } from '@/shared/constants';

export const usePlayerStore = defineStore('player', () => {
  const mediaId = ref<string | null>(null);
  const episodeId = ref<string | null>(null);
  const lineId = ref<string | null>(null);

  const playing = ref(false);
  const waiting = ref(false);
  const currentTime = ref(0);
  const duration = ref(0);
  const durationKnown = ref(false);
  const seekable = ref(false);
  const seekReliable = ref(false);
  const buffered = ref(0);
  const rate = ref<PlaybackRate>(DEFAULT_PLAYBACK_RATE);
  /**
   * 音量 0~100。
   *
   * `levelSource === 'system'` 时是系统媒体音量档位百分比（引擎倍率恒为满量），
   * `'app'` 时是播放器倍率（Web / 原生能力缺失）。
   */
  const volume = ref(100);
  /** 画面亮度 0~100（唯一真相；落到背光还是遮罩由 levelSource 决定，换算见 player/brightness） */
  const brightness = ref(100);
  /**
   * 亮度/音量的落点：
   * - `'system'`：原生窗口背光 + 系统媒体音量档位（播放页探测成功后置位）；
   * - `'app'`：黑色遮罩 + 播放器倍率（Web、或原生插件缺失时的回退，默认值）。
   */
  const levelSource = ref<'app' | 'system'>('app');
  const fullscreen = ref(false);
  const controlsVisible = ref(true);

  const subtitles = ref<SubtitleTrack[]>([]);
  const activeSubtitleId = ref<string | null>(null);
  const subtitleText = ref<string>('');
  /** 加载失败的字幕轨 id（AC-46：面板标记「不可用」） */
  const failedSubtitleIds = ref<string[]>([]);
  /**
   * 当前激活轨道的 ASS 文档（MD-04 / 决策 Y4）；纯文本轨为 `null`。
   *
   * `shallowRef` 是刻意的：一份 5000 事件的 ASS 深层响应式化会白烧掉一次遍历，
   * 而渲染层每帧只读不换引用。
   */
  const subtitleAss = shallowRef<AssDocument | null>(null);
  /** 双语副轨（X11）：id 与当前文本；渲染固定在画面顶部的纯文本条带 */
  const activeSubtitleSecondaryId = ref<string | null>(null);
  const subtitleTextSecondary = ref<string>('');

  const quality = ref('auto');
  const qualities = ref<string[]>([]);
  const error = ref<AppErrorShape | null>(null);
  const loading = ref(false);
  /** v1.8/CHG-25：当前引擎类型（native/hls/video）；null = 尚未加载 */
  const engineKind = ref<'native' | 'hls' | 'video' | null>(null);
  /**
   * 本次起播用的是哪一秒的续播位置（0 = 从头起播）。
   *
   * `currentTime` 会被引擎盖掉，「这次是不是续播进来的」只能单独记一份：片头胶囊要它才不会
   * 在用户明确「继续上次」之后 3 秒把播放头顶到片头边界上（见 `useSkipIntro` 的自动跳闸门）。
   */
  const resumeStartSec = ref(0);

  const progress = computed(() => (duration.value > 0 ? currentTime.value / duration.value : 0));

  function reset(): void {
    mediaId.value = null;
    episodeId.value = null;
    lineId.value = null;
    playing.value = false;
    waiting.value = false;
    currentTime.value = 0;
    duration.value = 0;
    durationKnown.value = false;
    seekable.value = false;
    seekReliable.value = false;
    buffered.value = 0;
    rate.value = DEFAULT_PLAYBACK_RATE;
    volume.value = 100;
    brightness.value = 100;
    levelSource.value = 'app';
    fullscreen.value = false;
    controlsVisible.value = true;
    subtitles.value = [];
    activeSubtitleId.value = null;
    subtitleText.value = '';
    failedSubtitleIds.value = [];
    subtitleAss.value = null;
    activeSubtitleSecondaryId.value = null;
    subtitleTextSecondary.value = '';
    quality.value = 'auto';
    qualities.value = [];
    error.value = null;
    loading.value = false;
    engineKind.value = null;
    resumeStartSec.value = 0;
  }

  /** 批量补丁：只更新传入的字段（避免整对象替换导致响应式抖动） */
  function patch(p: Partial<{
    mediaId: string | null;
    episodeId: string | null;
    lineId: string | null;
    playing: boolean;
    waiting: boolean;
    currentTime: number;
    duration: number;
    durationKnown: boolean;
    seekable: boolean;
    seekReliable: boolean;
    buffered: number;
    rate: PlaybackRate;
    volume: number;
    brightness: number;
    levelSource: 'app' | 'system';
    fullscreen: boolean;
    controlsVisible: boolean;
    subtitles: SubtitleTrack[];
    activeSubtitleId: string | null;
    subtitleText: string;
    failedSubtitleIds: string[];
    subtitleAss: AssDocument | null;
    activeSubtitleSecondaryId: string | null;
    subtitleTextSecondary: string;
    quality: string;
    qualities: string[];
    error: AppErrorShape | null;
    loading: boolean;
    engineKind: 'native' | 'hls' | 'video' | null;
    resumeStartSec: number;
  }>): void {
    if (p.mediaId !== undefined) mediaId.value = p.mediaId;
    if (p.episodeId !== undefined) episodeId.value = p.episodeId;
    if (p.lineId !== undefined) lineId.value = p.lineId;
    if (p.playing !== undefined) playing.value = p.playing;
    if (p.waiting !== undefined) waiting.value = p.waiting;
    if (p.currentTime !== undefined) currentTime.value = p.currentTime;
    if (p.duration !== undefined) duration.value = p.duration;
    if (p.durationKnown !== undefined) durationKnown.value = p.durationKnown;
    if (p.seekable !== undefined) seekable.value = p.seekable;
    if (p.seekReliable !== undefined) seekReliable.value = p.seekReliable;
    if (p.buffered !== undefined) buffered.value = p.buffered;
    if (p.rate !== undefined) rate.value = p.rate;
    if (p.volume !== undefined) volume.value = p.volume;
    if (p.brightness !== undefined) brightness.value = p.brightness;
    if (p.levelSource !== undefined) levelSource.value = p.levelSource;
    if (p.fullscreen !== undefined) fullscreen.value = p.fullscreen;
    if (p.controlsVisible !== undefined) controlsVisible.value = p.controlsVisible;
    if (p.subtitles !== undefined) subtitles.value = p.subtitles;
    if (p.activeSubtitleId !== undefined) activeSubtitleId.value = p.activeSubtitleId;
    if (p.subtitleText !== undefined) subtitleText.value = p.subtitleText;
    if (p.failedSubtitleIds !== undefined) failedSubtitleIds.value = p.failedSubtitleIds;
    if (p.subtitleAss !== undefined) subtitleAss.value = p.subtitleAss;
    if (p.activeSubtitleSecondaryId !== undefined)
      activeSubtitleSecondaryId.value = p.activeSubtitleSecondaryId;
    if (p.subtitleTextSecondary !== undefined) subtitleTextSecondary.value = p.subtitleTextSecondary;
    if (p.quality !== undefined) quality.value = p.quality;
    if (p.qualities !== undefined) qualities.value = p.qualities;
    if (p.error !== undefined) error.value = p.error;
    if (p.loading !== undefined) loading.value = p.loading;
    if (p.engineKind !== undefined) engineKind.value = p.engineKind;
    if (p.resumeStartSec !== undefined) resumeStartSec.value = p.resumeStartSec;
  }

  return {
    mediaId,
    episodeId,
    lineId,
    playing,
    waiting,
    currentTime,
    duration,
    durationKnown,
    seekable,
    seekReliable,
    buffered,
    rate,
    volume,
    brightness,
    levelSource,
    fullscreen,
    controlsVisible,
    subtitles,
    activeSubtitleId,
    subtitleText,
    failedSubtitleIds,
    subtitleAss,
    activeSubtitleSecondaryId,
    subtitleTextSecondary,
    quality,
    qualities,
    error,
    loading,
    engineKind,
    resumeStartSec,
    progress,
    reset,
    patch,
  };
});
