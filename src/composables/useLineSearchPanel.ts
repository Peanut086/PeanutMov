/**
 * B1 第六批：台词搜索与 A-B 复读面板（X6 / X9）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这一族是「有字幕才存在」的两个面板，除了 `seek` 和
 * 控制器句柄，跟起播状态机没有任何耦合；散在视图里时，`abLoop.clear()` 的作废时机
 * （换集、换片）容易被后来人漏掉一处。
 *
 * 原样保留的三条口径：
 * - 台词读数刻意先摸一遍 `player.subtitles`：cue 是异步解析出来的，不挂这个依赖，面板可能
 *   一直拿着解析前的空读数，用户看到的就是「明明有字幕却搜不到」。
 * - 无字幕 / 内嵌轨没有文本时入口整颗不出现（不是禁用）：禁用只会让人以为是 bug。
 * - 复读区间按集、按片作废（两部的时长与台词都不相干），由 `clearAbLoop()` 在两个监听里调。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue';

import { formatPlayerClock } from '@/shared/time';
import type { SubtitleTrack } from '@/types';
import type { PlayerController } from '@/player/PlayerController';
import type { ParsedCue } from '@/player/SrtConverter';
import { useToast } from '@/composables/useToast';
import { useAbLoop, type AbLoopApi } from '@/composables/useAbLoop';
import { exportLineCard, type LineCardContent } from '@/services/lineCardService';

/** 只吃这几个引擎读数；控制器句柄用工厂函数传，避免在计算里固化旧实例 */
export interface LinePanelPlayer {
  currentTime: number;
  duration: number;
  /** `seekReliable` 为假时复读没有落地保证 */
  seekReliable: boolean;
  subtitles: SubtitleTrack[];
  activeSubtitleId: string | null;
}

export interface LineSearchPanelOptions {
  player: LinePanelPlayer;
  controller: () => PlayerController | null;
  seek: (sec: number) => void;
}

export interface LineSearchPanel {
  lineSearchOpen: Ref<boolean>;
  abLoopOpen: Ref<boolean>;
  subtitleCues: ComputedRef<ParsedCue[]>;
  canSearchLines: ComputedRef<boolean>;
  activeSubtitleLabel: ComputedRef<string | null>;
  abA: AbLoopApi['a'];
  abB: AbLoopApi['b'];
  abRange: AbLoopApi['range'];
  abActive: AbLoopApi['active'];
  abReady: AbLoopApi['ready'];
  abHint: AbLoopApi['hint'];
  abSpan: AbLoopApi['spanText'];
  abMarkA: AbLoopApi['markA'];
  abMarkB: AbLoopApi['markB'];
  abToggle: AbLoopApi['toggle'];
  clearAbLoop: AbLoopApi['clear'];
  onLineJump: (sec: number) => void;
  onLineSetPoint: (kind: 'a' | 'b', sec: number) => void;
  onLineExport: (content: LineCardContent) => Promise<void>;
}

export function useLineSearchPanel(options: LineSearchPanelOptions): LineSearchPanel {
  const toast = useToast();

  const lineSearchOpen = ref(false);
  const abLoopOpen = ref(false);

  /**
   * 当前轨的台词。刻意先摸一遍 `player.subtitles`：cue 是异步解析出来的，解析完成会重发一次
   * 字幕状态——不挂这个依赖，面板可能一直拿着空的旧读数。
   */
  const subtitleCues = computed(() => {
    const active = options.player.subtitles.find((t) => t.id === options.player.activeSubtitleId);
    if (!active) return [];
    return options.controller()?.getSubtitleCues() ?? [];
  });
  /** 无字幕 / 内嵌轨没有文本 → 入口整颗不出现（不是禁用）：禁用只会让人以为是 bug */
  const canSearchLines = computed(() => subtitleCues.value.length > 0);
  const activeSubtitleLabel = computed(() => {
    const active = options.player.subtitles.find((t) => t.id === options.player.activeSubtitleId);
    return active?.label ?? null;
  });

  const abLoop = useAbLoop({
    currentTime: computed(() => options.player.currentTime),
    duration: computed(() => options.player.duration),
    seekReliable: computed(() => options.player.seekReliable),
    controller: options.controller,
    notify: (text) => toast.info(text, 2400),
  });
  // 嵌套 ref 在模板里不会自动解包，摊平成顶层绑定（同 skipMarks 的处理）
  const abA = abLoop.a;
  const abB = abLoop.b;
  const abRange = abLoop.range;
  const abActive = abLoop.active;
  const abReady = abLoop.ready;
  const abHint = abLoop.hint;
  const abSpan = abLoop.spanText;

  /** 点命中项：跳过去，面板留着——逐条回看是常态，跳一次就关等于让人重开重搜 */
  function onLineJump(sec: number): void {
    options.seek(sec);
  }

  function onLineSetPoint(kind: 'a' | 'b', sec: number): void {
    if (kind === 'a') abLoop.markA(sec);
    else abLoop.markB(sec);
    toast.info(`${kind.toUpperCase()} 点 = ${formatPlayerClock(sec)}`, 1600);
  }

  /** 导出防连点：一次画布导出没落地前，第二次的结果会盖掉第一次 */
  const lineCardBusy = ref(false);

  async function onLineExport(content: LineCardContent): Promise<void> {
    if (lineCardBusy.value) return;
    lineCardBusy.value = true;
    const result = await exportLineCard(content);
    if (result.ok) toast.success(result.message, 2200);
    else toast.error(result.message, 2600);
    lineCardBusy.value = false;
  }

  return {
    lineSearchOpen,
    abLoopOpen,
    subtitleCues,
    canSearchLines,
    activeSubtitleLabel,
    abA,
    abB,
    abRange,
    abActive,
    abReady,
    abHint,
    abSpan,
    abMarkA: abLoop.markA,
    abMarkB: abLoop.markB,
    abToggle: abLoop.toggle,
    clearAbLoop: abLoop.clear,
    onLineJump,
    onLineSetPoint,
    onLineExport,
  };
}
