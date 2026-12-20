/**
 * B1 第五批：起播等待的分级进度与「取址 → 握手 → 首帧」三段卡。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这块是**旁路读数**——它不参与取址、不碰引擎，
 * 只把同一条链摊成看得见的进度。留在 3,100 行 setup 里，它随时会被下一个人顺手
 * 「整合」掉；搬出来之后 `tests/arch/bootStageLadder.spec.ts` 守的东西和它住在一起。
 *
 * 三条实测换来的口径原样保留：
 * - 五段文案与权重区间是升级前就定下的，分级卡只是换一种看法，不是换一套进度模型；
 * - `buffering` 与首帧都必须由真事件驱动：`load()` 返回只代表引擎接单，画面可能
 *   一秒都没走（P0-2 同一口径），拿它当首帧会把「接单」报成「出来了」；
 * - 段界只吃阶段戳，两端齐了才填数字——当场取「现在」等于编一个耗时。
 */
import { computed, onBeforeUnmount, ref, type ComputedRef, type Ref } from 'vue';

import type { BootLane } from '@/player/types';
import type { PlaybackSource } from '@/types';
import { appEvents } from '@/services/events';
import { isMediaToolAvailable } from '@/native/mediaToolPlugin';

/** 起播阶段机本体需要的引擎读数：只要这三格，不碰控制器其余面 */
export interface BootProgressEngine {
  loading: boolean;
  waiting: boolean;
  playing: boolean;
}

export interface BootProgressOptions {
  /** 引擎读数（`usePlayerController` 的 store 面）：决定缓冲段与首帧戳 */
  engine: BootProgressEngine;
  /** 当前播放源：起播卡的说明位据此交代「进度条能不能抽帧」 */
  playback: () => PlaybackSource | null;
}

export interface BootProgress {
  loadingStageText: Ref<string>;
  loadingProgress: Ref<number>;
  loadingElapsed: Ref<number>;
  bootLanes: ComputedRef<BootLane[]>;
  bootNote: ComputedRef<string>;
  setStage: (stage: BootStageKey, detail?: string) => void;
  startLoadingProgress: () => void;
  cancelLoadingProgress: () => void;
}

/** 当前所处阶段及其权重区间 [from, to] */
export type BootStageKey =
  | 'resolving'
  | 'preparing'
  | 'connecting'
  | 'buffering'
  | 'done';

const STAGE_RANGES: Record<BootStageKey, [number, number]> = {
  resolving: [0, 45],
  preparing: [45, 52],
  connecting: [52, 80],
  buffering: [80, 95],
  done: [95, 100],
};
const STAGE_TEXT: Record<BootStageKey, string> = {
  resolving: '正在解析播放地址…',
  preparing: '正在准备数据…',
  connecting: '正在连接播放器…',
  buffering: '正在缓冲首帧…',
  done: '即将播放',
};

/** 一格走了多久：亚秒给一位小数，十秒以上取整；不到 0.1 秒写「<0.1s」而不是冒充 0.0s */
function laneDurationText(ms: number): string {
  if (ms < 100) return '<0.1s';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

export function useBootProgress(options: BootProgressOptions): BootProgress {
  const player = options.engine;

  /**
   * 起播等待分级进度（问题一）：
   * resolvePlay → preparing → connecting → buffering → done，按阶段权重推进 progress。
   * 同一阶段内按已耗时秒数做对数渐进，避免视觉卡死。
   */
  const loadingStageText = ref('正在加载…');
  const loadingProgress = ref(0);
  const loadingElapsed = ref(0);
  let loadingStartTime = 0;
  let loadingRafId = 0;
  let currentStage: BootStageKey = 'resolving';

  /**
   * P-D（U6）｜起播阶段耗时戳：只在播放页内存活，不落库、不进日志导出。
   * 纯旁路——文案、`STAGE_RANGES` 权重、原有的五个 `setStage` 调用点一概没改；
   * 一个戳都没有时 `bootLanes` 给空数组，加载卡就是升级前的「单串文案 + 总耗时」。
   */
  const stageMarks = ref<Partial<Record<BootStageKey, number>>>({});
  /**
   * 首帧落地时刻（0 = 还没出画）。与 `done` 不同源：`load()` 返回只代表引擎接单，
   * 画面可能一秒都没走（P0-2 同一口径），所以分级卡最后一段只认这个戳。
   */
  const firstFrameAt = ref(0);

  function setStage(stage: BootStageKey, detail?: string): void {
    if (stage === currentStage && !detail) return;
    currentStage = stage;
    stageMarks.value = { ...stageMarks.value, [stage]: Date.now() };
    if (stage === 'done') {
      loadingProgress.value = 100;
      loadingStageText.value = STAGE_TEXT.done;
      return;
    }
    loadingStageText.value = detail
      ? `${STAGE_TEXT[stage]}（${detail}）`
      : STAGE_TEXT[stage];
    // 阶段切换时把 progress 拉到区间起点，避免回退
    const [from] = STAGE_RANGES[stage];
    if (loadingProgress.value < from) loadingProgress.value = from;
  }

  function startLoadingProgress(): void {
    cancelLoadingProgress();
    loadingStartTime = Date.now();
    loadingProgress.value = 0;
    loadingElapsed.value = 0;
    currentStage = 'resolving';
    stageMarks.value = { resolving: loadingStartTime };
    firstFrameAt.value = 0;
    loadingStageText.value = STAGE_TEXT.resolving;
    const tick = (): void => {
      const elapsedMs = Date.now() - loadingStartTime;
      loadingElapsed.value = Math.floor(elapsedMs / 1000);
      // P-D：`buffering` 原先是个死阶段（没人调用），首帧那一段全靠「正在连接播放器…」硬撑。
      // 地址已经交给引擎、引擎却说还没画面可给，就推进到「正在缓冲首帧…」；
      // 首帧只认引擎报回「在播」（P0-2 口径），`load()` 返回不算。
      if (currentStage === 'connecting' && (player.loading || player.waiting)) {
        setStage('buffering');
      }
      if (currentStage === 'buffering' && !firstFrameAt.value && player.playing) {
        firstFrameAt.value = Date.now();
      }
      const [from, to] = STAGE_RANGES[currentStage];
      const span = to - from;
      // 对数渐进：阶段内按 sqrt(elapsed/预算) 逼近上限，避免卡死感
      const stageBudgetMs = currentStage === 'resolving' ? 10_000 : 5_000;
      const ratio = Math.min(1, Math.sqrt(elapsedMs / stageBudgetMs));
      const target = from + span * ratio * 0.9; // 留 10% 给事件驱动跳变
      if (target > loadingProgress.value) loadingProgress.value = target;
      // 6s 后升级文案（保留旧逻辑的"源响应较慢"提示）
      if (elapsedMs > 6000 && currentStage === 'resolving') {
        loadingStageText.value = '源响应较慢，仍在连接…';
      }
      loadingRafId = requestAnimationFrame(tick);
    };
    loadingRafId = requestAnimationFrame(tick);
  }

  function cancelLoadingProgress(): void {
    if (loadingRafId) {
      cancelAnimationFrame(loadingRafId);
      loadingRafId = 0;
    }
  }

  // 监听 play:stage 事件（来自 libraryService 重试上报等）
  const offPlayStage = appEvents.on('play:stage', (payload) => {
    if (payload.stage === 'retrying') {
      setStage('resolving', '首次连接失败，正在重试…');
      loadingProgress.value = 20;
      loadingStartTime = Date.now(); // 重置已耗时
      // 取址戳跟着挪：分级卡与总耗时同一个时钟，都算「本轮」，不把首轮白等并进第一段
    }
  });
  onBeforeUnmount(() => {
    offPlayStage();
    // 起播进度 rAF 是自续的（tick 里反复 requestAnimationFrame），不受各条链路的 finally
    // 守卫保护：不在卸载这一拍显式取消，页面走了循环还在跑。
    cancelLoadingProgress();
  });

  /**
   * P-D｜起播三段（设计稿 note 06）：取址 → 线路握手 → 首帧，各带自己的耗时。
   * 段界只吃阶段戳，两端齐了才填数字，否则填「…」/「待出」；连第一个戳都没有时
   * 返回空数组，卡片整个退化成升级前的样子（U6 否决就是这条路径）。
   */
  const bootLanes = computed<BootLane[]>(() => {
    const resolve = stageMarks.value.resolving;
    const prepare = stageMarks.value.preparing;
    const connect = stageMarks.value.connecting;
    const landed = firstFrameAt.value;
    if (resolve === undefined) return [];
    return [
      {
        key: 'resolve',
        name: '取址',
        state: prepare === undefined ? 'now' : 'done',
        value: prepare === undefined ? '…' : laneDurationText(prepare - resolve),
      },
      {
        key: 'handshake',
        name: '线路握手',
        state:
          connect !== undefined ? 'done' : prepare === undefined ? 'todo' : 'now',
        value:
          connect !== undefined && prepare !== undefined
            ? laneDurationText(connect - prepare)
            : connect !== undefined
              ? '…'
              : '待出',
      },
      {
        key: 'firstFrame',
        name: '首帧',
        state: landed ? 'done' : connect === undefined ? 'todo' : 'now',
        value:
          landed && connect !== undefined
            ? laneDurationText(landed - connect)
            : connect === undefined
              ? '待出'
              : '…',
      },
    ];
  });

  /**
   * 起播卡的说明位（note 06 后半段）：这一段等待顺带交代「进度条能不能抽帧」。
   * 抽帧要三件事同时成立——本地文件、拿得到落盘路径、原生取帧能力在场；
   * 缺哪件就写清不给哪件，比在进度条上画一块灰格子诚实。
   * 判据与 `useSeekThumbnails` 的 `enabled` 同源，卡上不会说一套做一套。
   */
  const bootNote = computed(() => {
    const playback = options.playback();
    if (!playback) return '';
    if (!playback.isLocal || !playback.localPath) {
      return '在线源无本地容器 · 首帧只能给缓冲进度，不给帧预览';
    }
    if (!isMediaToolAvailable()) {
      return '本机取帧能力不可用 · 进度条只给时间，不给帧预览';
    }
    return '本地容器已就绪 · 首帧出来后，胶片抽屉即可抽帧';
  });

  return {
    loadingStageText,
    loadingProgress,
    loadingElapsed,
    bootLanes,
    bootNote,
    setStage,
    startLoadingProgress,
    cancelLoadingProgress,
  };
}
