/**
 * B3①：选集 / 换线 / 起播失败自动兜底（换线 → 换源）这条会话链。
 *
 * 从 `PlayerView.vue` 拆出来的动机：这条链是播放页里唯一「状态跨路由重建还要继续算」的部分
 * （deadline、线路/换源额度、待加载集号、错误面板派生态），它的正确性靠的是判定口径，
 * 不是 DOM。放在 4000 行视图里，每一次改起播逻辑都要在模板与弹幕之间找半天；
 * 拆出来后这条链可以单独被用例覆盖（见 `tests/composables/playbackSession.spec.ts`）。
 *
 * 边界是刻意收窄的：
 * - **视图拥有的响应式状态仍归视图**（`lineId` / `loadError` / `forceNativeEngine` /
 *   `localIdentity` / `resolveAndLoad`），通过 getter 注入，本模块不复制一份真值；
 * - **`pageAlive` / `pageAbort` 由视图的生命周期决定**，兜底链每跨一次 await 都要重问一次，
 *   否则卸载后迟到的候选仍会改路由；
 * - 线路预算本身在 `@/player/failoverSession`（模块级、跨路由存活），这里只持有句柄。
 */
import { computed, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue';
import type { Router } from 'vue-router';

import type { SourceFailureGuidance } from '@/shared/sourceFailure';
import { guidanceOf, magnetUrlOf, technicalLineOf } from '@/shared/sourceFailure';
import { PLAYER_FAILOVER_MAX_LINES } from '@/shared/constants';
import { isStaleAddressStatus } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { AppErrorShape, Episode, MediaItem, PlaybackSource, PlayLine } from '@/types';
import type { PlayerController } from '@/player/PlayerController';
import {
  activeFailoverRound,
  armFailoverNavigation,
  beginLoadAttempt,
  BUSY_WAIT_MAX_MS,
  busyFailoverPlan,
  failoverAttemptKey,
  type FailoverAnchor,
  type FailoverRound,
} from '@/player/failoverSession';
import { useBusyRetryGate } from '@/composables/useBusyRetryGate';
import { hostOf } from '@/composables/usePlayerDiagnostics';
import { useLibraryStore } from '@/stores/libraryStore';
import { usePlayerStore } from '@/stores/playerStore';
import { useToast } from '@/composables/useToast';
import { healthService } from '@/services/healthService';
import { isSourceBlocked } from '@/services/sourceBlockState';
import { libraryService } from '@/services/libraryService';
import { lineHealthService, lineKey } from '@/services/lineHealthService';
import { heightOfQualityLabel, lineQualityService } from '@/services/lineQualityService';
import { locatorTraceFields, playTraceService } from '@/services/playTraceService';
import { playUrlLifetimeService } from '@/services/playUrlLifetimeService';
import { rankLines } from '@/services/lineRanking';
import { sourceService } from '@/services/sourceService';
import { pickPlayCandidates } from '@/sources/douban/playMatch';
import { parseSeasonNumber } from '@/sources/mapping/TitleNormalizer';

export interface PlaybackSessionDeps {
  /** 换线 / 换源都靠改路由落地，加载由本模块自己触发 */
  router: Router;
  mediaId: Readonly<Ref<string>>;
  episodeIdParam: Readonly<Ref<string | null>>;
  lineIdParam: Readonly<Ref<string | null>>;
  /** 本次播放是否「本地优先」（`?local=1` 或已锁定本地身份）——换线时要把它带回 query */
  localFirst: () => boolean;
  /** 用户显式选择的线路，换线成功与手动回滚都要写它 */
  lineId: Ref<string | null>;
  episodes: Readonly<Ref<Episode[]>>;
  currentLine: Readonly<Ref<PlayLine | null>>;
  currentLineId: Readonly<Ref<string | null>>;
  currentEpisode: Readonly<Ref<Episode | null>>;
  /** 会话钉住的集号（换源对齐用），与 `routeEpisodeNumber` 的区别见 `PlayerView` 定义处 */
  targetEpisodeNumber: Readonly<Ref<number | null>>;
  routeEpisodeNumber: Readonly<Ref<number | null>>;
  playback: Readonly<Ref<PlaybackSource | null>>;
  /** 播放器实例（未创建为 null）：切线后续播位置与「本轮试过原生没有」都问它 */
  controller: () => PlayerController | null;
  loadError: Ref<string | null>;
  loadErrorShape: Ref<AppErrorShape | null>;
  /** 会话内黑屏兜底强制原生，退出重进恢复默认 */
  forceNativeEngine: Ref<boolean>;
  pageAlive: () => boolean;
  pageAbort: AbortSignal;
  resolveAndLoad: () => Promise<boolean>;
  armLocalStallRedownload: () => void;
  localStallTaskId: Ref<string | null>;
}

export interface PlaybackSession {
  /** 线路切换进行中（防连点造成两次并发加载，REV-05） */
  switchingLine: Ref<boolean>;
  /** 兜底链并发锁（同一实例内不重入；真正的额度约束在会话里） */
  failoverRunning: Ref<boolean>;
  /** 换线自己发起的路由变化：`episodeId` watcher 靠它吞掉重复加载 */
  pendingLineSwitchEpisode: Ref<string | null>;
  /** 换源自己发起的路由变化：`mediaId` watcher 靠它吞掉重复加载 */
  pendingMediaSwitch: Ref<string | null>;
  canHealthCheck: ComputedRef<boolean>;
  canSwitchSourceManual: ComputedRef<boolean>;
  loadErrorGuidance: ComputedRef<SourceFailureGuidance | null>;
  loadErrorMagnet: ComputedRef<string | null>;
  /** P-E（稿 `err__code`）｜页级错误卡的技术行，空串 = 这一行不出现 */
  loadErrorTechLine: ComputedRef<string>;
  loadErrorGateMs: Ref<number>;
  loadErrorRetryLabel: ComputedRef<string>;
  canRetryNative: ComputedRef<boolean>;
  /** 是否存在另一条包含当前集号的线路（停滞面板据此决定是否展示「换线路」） */
  hasSameEpisodeOnOtherLine: ComputedRef<boolean>;
  /** P-E（稿 `err__k`）｜本轮引擎出过画没有：决定错误卡写「播放中断」还是「播放失败」 */
  playbackStarted: ComputedRef<boolean>;
  isExpiredHlsAddress(error: AppErrorShape): boolean;
  failoverHandle(): FailoverRound | null;
  noteFailoverLoad(key: string | null, trigger: string, userIntent?: boolean): void;
  notePlaybackAdvanced(): void;
  cancelAlternateSourceSearch(): void;
  runFailover(error: AppErrorShape, origin: 'player' | 'resolve'): Promise<void>;
  switchLine(targetLineId: string, opts?: { auto?: boolean }): Promise<boolean>;
  playFromFirstEpisode(): Promise<void>;
  onSwitchLine(): Promise<void>;
  onSwitchLineById(id: string): Promise<void>;
  onSwitchSource(): Promise<void>;
  retryWithNativeEngine(): Promise<void>;
}

/** 源侧故障码（与 17.6 口径一致 + 解码/无地址），命中才考虑自动兜底 */
const FAILOVER_ERROR_CODES = new Set([
  'E_NETWORK',
  'E_TIMEOUT',
  'E_DECODE',
  'E_SOURCE_UNAVAILABLE',
  'E_NO_PLAY_URL',
  'E_UNSUPPORTED_FORMAT',
  'E_PARSE',
  // A8②：线路给的是 200 假内容时，换线/换源正是唯一有效动作——不加进来，
  // 归因修对了反而把自动兜底关掉（`runFailover` 只认这张表）。
  'E_FAKE_SOURCE_CONTENT',
  // P1-③-7：忙态也是「这条源此刻给不出地址」，值得兜底——但兜法与坏了不同，见 `runFailover`
  'E_SOURCE_BUSY',
]);

/** v1.8/CHG-26：错误码指向「源健康问题」时，错误面板给出去体检的入口 */
const HEALTH_CHECK_CODES = new Set([
  'E_SOURCE_UNAVAILABLE',
  'E_NETWORK',
  'E_TIMEOUT',
  'E_HTTP_401',
  'E_HTTP_403',
  'E_HTTP_429',
  'E_HTTP_5XX',
]);

/**
 * P1-3：轻量换源——限制搜索范围与超时，避免用户等太久。
 *
 * 与详情页的完整跨源搜索不同，播放中换源只尝试「健康度最好的 5 个其它源」，
 * 整体超时 12s。找到第一个可播候选即返回，不再继续搜索。
 */
const ALTERNATE_SEARCH_TIMEOUT_MS = 12000;
const ALTERNATE_MAX_CANDIDATES = 5;

export function usePlaybackSession(d: PlaybackSessionDeps): PlaybackSession {
  const library = useLibraryStore();
  const player = usePlayerStore();
  const toast = useToast();

  const item = computed<MediaItem | null>(() => library.detail?.item ?? null);
  const lines = computed<PlayLine[]>(() => library.detail?.lines ?? []);

  /** 线路切换进行中（防连点造成两次并发加载，REV-05） */
  const switchingLine = ref(false);
  const failoverRunning = ref(false);

  /* ---------- P0-2：换线 / 换源会话（跨路由存活的预算） ---------- */

  /**
   * 为什么要搬到模块级会话：`App.vue` 的路由 key 会在线路/换源等导航时重建播放页。过去预算记在实例 ref 上（`failoverStartedAt` /
   * `failoverLineTried` / `failoverSourceTried`），重建即归零——真机表现就是集号在 ep1/ep2
   * 之间来回跳、线路一直自动切到全部失效：每一轮都以为自己是第一次，35 秒窗口和
   * 「最多再试几条线路」的上限从未真正生效。
   *
   * 现在实例只持有会话句柄（`failoverHandle()` 每次与模块里的当前会话对齐）：deadline、
   * 已试线路集、线路/换源额度与目标季/集锚定都在 `failoverSession` 里。目标相同即沿用同一轮，
   * 换线引起的路由重建因此拿不到新预算；换集 / 换片 / 用户明确重试才开新一轮。
   */
  const failoverRound = shallowRef<FailoverRound | null>(null);

  /**
   * 线路切换内部改路由时，`episodeId` watcher 会跟着触发第二次加载。
   * 这里用"待加载目标集"标记让 watcher 跳过——比布尔开关更精确（只吞自己发起的那一次）。
   */
  const pendingLineSwitchEpisode = ref<string | null>(null);

  /**
   * 换源/外部导航改路由时，`mediaId` watcher 会触发重复加载。
   * 用"待加载目标媒体"标记让 watcher 跳过自己发起的那一次。
   */
  const pendingMediaSwitch = ref<string | null>(null);

  /** 在飞换源搜索的取消器与超时器（P0-2 ④：不留孤儿定时器/请求） */
  let alternateSearchAbort: AbortController | null = null;
  let alternateSearchTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 切换线路时只认同一集（保持集号，AC-31）。
   * 目标线路没有这一集返回 null，由调用方决定——不再拿首集冒充切线成功。
   */
  function episodeOnLine(lineIdValue: string, number: number): Episode | null {
    const all = library.detail?.episodes ?? [];
    const list = all
      .filter((ep) => ep.lineId === lineIdValue)
      .sort((a, b) => a.number - b.number);
    return list.find((ep) => ep.number === number) ?? null;
  }

  /** 只更新路由（集号 / 线路 query），加载由调用方统一负责 */
  async function replaceRoute(
    episodeId: string | null,
    targetLineId: string | null,
  ): Promise<void> {
    if (episodeId === d.episodeIdParam.value && targetLineId === d.lineIdParam.value)
      return;
    await d.router.replace({
      name: 'player',
      params: { mediaId: d.mediaId.value, ...(episodeId ? { episodeId } : {}) },
      query: {
        ...(d.localFirst() ? { local: '1' } : {}),
        ...(targetLineId ? { lineId: targetLineId } : {}),
      },
    });
  }

  /**
   * P1-1 披露态的出口：目标集找不到时，由用户明确点「从第 1 集播放」。
   * 改路由后集号口径自然恢复；`episodeIdParam` watcher 用待加载标记吞掉，只加载一次。
   */
  async function playFromFirstEpisode(): Promise<void> {
    const first = d.episodes.value[0];
    if (!first) return;
    pendingLineSwitchEpisode.value = first.id;
    try {
      await replaceRoute(first.id, d.lineIdParam.value);
      await d.resolveAndLoad();
    } finally {
      pendingLineSwitchEpisode.value = null;
    }
  }

  /**
   * 切换到目标线路；**手动**切换失败时恢复原线路与原集并提示（AC-55）。
   *
   * `resolveAndLoad()` 会重建引擎，因此"回退"是重新加载原线路（不是复用旧实例），
   * 对用户表现为"未切走"；原线路也失败时给出更明确的提示。
   *
   * P1-1：目标线路没有同一集号时直接不切——过去会切过去并播该线路的第 1 集，
   * 用户以为"换线路成功"，实际看的是完全不同的一集。
   *
   * P0-2：`auto: true`（自动兜底链发起）时**不回滚**——回滚等于重播上一条失败线路，
   * 正是"来回跳"的来源；自动链只在候选之间向前推进，收口交给会话与错误面板。
   */
  async function switchLine(
    targetLineId: string,
    opts: { auto?: boolean } = {},
  ): Promise<boolean> {
    const it = item.value;
    const previousLineId = d.currentLineId.value;
    if (!it || targetLineId === previousLineId || switchingLine.value)
      return false;
    const current = d.currentEpisode.value;
    if (!current) return false;
    const previousEpisodeId = current.id;
    const targetEpisode = episodeOnLine(targetLineId, current.number);
    if (!targetEpisode) {
      const name =
        lines.value.find((l) => l.id === targetLineId)?.name ?? '该线路';
      toast.info(`${name} 没有第 ${current.number} 集，已保持原线路`);
      return false;
    }

    // P1-4: 记住当前播放位置，切线后续播
    const currentPositionSec =
      d.controller()?.getState().currentTime ?? 0;

    switchingLine.value = true;
    try {
      d.lineId.value = targetLineId;
      pendingLineSwitchEpisode.value = targetEpisode.id;
      // P0-2：这一次路由变化属于本轮，重建后的实例沿用同一份预算
      // P0-5：`auto` 时它是兜底链的候选，不代表用户确认过这条线路
      armFailoverNavigation(opts.auto === true);
      await replaceRoute(targetEpisode.id, targetLineId);
      if (!d.pageAlive()) return false;
      if (await d.resolveAndLoad()) {
        if (!d.pageAlive()) return false;
        // P1-4: 切线成功后跳转到原位置（跳过前 5 秒的"从头开始"场景）
        if (currentPositionSec > 5) {
          d.controller()?.seek(currentPositionSec);
        }
        return true;
      }

      // ---- 回退原线路（仅手动切换；自动兜底不回滚，见函数头 P0-2 说明）----
      if (opts.auto) return false;
      if (!d.pageAlive()) return false;
      d.lineId.value = previousLineId;
      pendingLineSwitchEpisode.value = previousEpisodeId;
      const restored = await d.resolveAndLoad();
      toast.info(
        restored ? '切换失败，已保持原线路' : '切换失败，原线路也无法播放',
      );
      return false;
    } finally {
      pendingLineSwitchEpisode.value = null;
      switchingLine.value = false;
    }
  }

  const hasSameEpisodeOnOtherLine = computed(() => {
    const current = d.currentEpisode.value;
    if (!current) return false;
    return lines.value.some(
      (line) => line.id !== d.currentLineId.value && episodeOnLine(line.id, current.number) !== null,
    );
  });

  async function onSwitchLine(): Promise<void> {
    const others = lines.value.filter((l) => l.id !== d.currentLineId.value);
    if (others.length === 0) {
      toast.info('该内容只有一条线路');
      return;
    }
    const current = d.currentEpisode.value;
    if (!current) return;
    const next = others.find((l) => episodeOnLine(l.id, current.number) !== null);
    if (!next) {
      toast.info(`其他线路均没有第 ${current.number} 集`);
      return;
    }
    await switchLine(next.id);
  }

  /* ---------- v1.7/CHG-21 + P0-2：起播失败自动换线 → 换源（FR-53） ---------- */

  /** HLS 直链被源站拒绝时先刷新地址，不把同一坏 URL 再交给内置引擎重撞（状态码口径见 isStaleAddressStatus，含 401） */
  function isExpiredHlsAddress(error: AppErrorShape): boolean {
    const playback = d.playback.value;
    return playback?.isLocal !== true
      && playback?.format === 'hls'
      && isStaleAddressStatus(error.httpStatus);
  }

  const canHealthCheck = computed(() => {
    const err = player.error ?? null;
    return err !== null && HEALTH_CHECK_CODES.has(err.code);
  });

  /** v1.8/CHG-26：手动换源可用性——有详情且在线（跨源候选搜索需要网络） */
  const canSwitchSourceManual = computed(
    () => item.value !== null && isOnlineNow(),
  );

  /* ---------- P0-1 / P1-4：解析失败的可行动引导 ---------- */

  /** 解析失败的可行动原因（源站真死 / 解析超时 / 协议不支持 / 规则脚本异常） */
  const loadErrorGuidance = computed(() =>
    d.loadErrorShape.value ? guidanceOf(d.loadErrorShape.value) : null,
  );

  /** 磁力地址：有值时给「用外部应用打开」，否则重试没有任何意义 */
  const loadErrorMagnet = computed(() => magnetUrlOf(d.loadErrorShape.value));

  /**
   * P-E（稿 `err__code`）｜页级错误卡的技术行：错误码 + 已收敛明细。
   * 与播放错误面板共用 `technicalLineOf`——同一个码在两块卡上必须长一样，否则用户会以为
   * 是两件事。没有 shape 的页级失败（源已移除、目标集缺失）返回空串，那一行整行不出现。
   */
  const loadErrorTechLine = computed(() => technicalLineOf(d.loadErrorShape.value));

  /*
   * OPT-26（P0-③-2）：解析失败里「该源正忙」不是坏了，是上一个请求还压在这个爬虫实例上。
   * 页面级错误层的「重试」与 PlayerErrorPanel 共用同一个闸门口径（禁用 + 真实倒计时 +
   * 到点自动重试一次），两处面板不许各猜一套秒数。
   */
  const { remainMs: loadErrorGateMs, retryLabel: loadErrorRetryLabel } = useBusyRetryGate(
    () => d.loadErrorShape.value,
    () => void d.resolveAndLoad(),
  );

  /**
   * OPT-26（P1-②-3）：错误面板给不给「用原生引擎重试」。
   *
   * 两个条件缺一不可：
   * 1. 结论得是"本机内核接不住"——`guidanceOf` 里只有 player_capability 这一档声明了
   *    `retry-native` 动作（网络断、鉴权失效、种子地址换成原生引擎都没有用）；
   * 2. 本轮确实没碰过原生引擎。口径取自 `PlayerController` 的引擎链：用户开着实验性原生、
   *    本地文件（一律原生）、或内置失败后已自动降级过原生，都已经试过，再摆一次只会让用户
   *    原地打转。黑屏兜底那个入口不判这条，是因为它出现在"还在播但没画面"的场景，
   *    与"加载就失败"不是同一条链。
   */
  const canRetryNative = computed(() => {
    const err = player.error;
    if (!err || !guidanceOf(err).actions.includes('retry-native')) return false;
    return d.controller()?.getNativeAttemptedInLastChain() !== true;
  });

  /**
   * P-E（稿 `err__k`）｜错误卡的状态词：本轮引擎有没有真出过一帧。
   *
   * 出过画再断是「播放中断」，压根没起来是「播放失败」——这两句话给出的下一步不一样，
   * 而卡上此前只有原因，没有位置。判据只认 `PlayerController` 的 P1-5 首帧位（与
   * 「无画面检测」同一位，`attachEngine` 每次清零），不认播放页分级卡那个 rAF 抽样戳。
   *
   * 先判 `player.error` 再读引擎：那位布尔量不是响应式的，错误每变一次才重算一次，
   * 顺序反过来会让上一次加载的答案粘到下一次错误上。
   */
  const playbackStarted = computed(() => {
    if (player.error === null) return false;
    return d.controller()?.hasSeenFirstFrame() === true;
  });

  /**
   * 黑屏兜底：用原生引擎（ExoPlayer）重试当前集。
   * 不写设置——只在本次页面会话内强制，退出重进恢复默认。
   */
  async function retryWithNativeEngine(): Promise<void> {
    d.forceNativeEngine.value = true;
    toast.info('已切换原生引擎重试');
    await d.resolveAndLoad();
    if (!d.pageAlive()) return;
    if (player.error || d.loadError.value) {
      d.forceNativeEngine.value = false;
      toast.info('原生引擎也没能解码，建议换线路');
    }
  }

  /**
   * P0-2：本轮会话是否还允许继续兜底。
   *
   * deadline、线路/换源额度、已试线路集都在 `failoverSession` 里，跨路由重建存活；
   * 这里只把"实例手里的句柄"和"模块里的当前会话"对齐一次。已收口或已到点（含定时器
   * 还没来得及跑的同一 tick）一律返回 null：调用方只保证错误面板在位，不再新开预算。
   */
  function failoverHandle(): FailoverRound | null {
    const held = failoverRound.value ?? activeFailoverRound();
    const usable = held && held.acceptsAttempts() ? held : null;
    if (failoverRound.value !== usable) failoverRound.value = usable;
    return usable;
  }

  /**
   * 起播前登记一次尝试：起播时刻即本轮预算的起算点。
   *
   * 锚定值取「路由意图」集号（`routeEpisodeNumber`），不是被本轮影响过的解析结果——
   * 目标相同就沿用上一轮预算，所以换线引起的路由重建拿不到新预算；只有换集 / 换片 /
   * 用户明确重试（`userIntent`）才开新一轮。
   */
  function noteFailoverLoad(
    key: string | null,
    trigger: string,
    userIntent = false,
  ): void {
    const anchor: FailoverAnchor = {
      seasonNumber: parseSeasonNumber(item.value?.title ?? ''),
      episodeNumber: d.routeEpisodeNumber.value,
    };
    failoverRound.value = beginLoadAttempt({ anchor, trigger, key, userIntent });
  }

  /**
   * 本轮是否已经推进过播放器（成功的唯一口径）。
   *
   * 以 `player.currentTime` 实际前进为准，不看 `load()` 的返回值——`load()` 在起播前就返回，
   * 过去"换线成功又立刻失败"的循环就是这么判成功的。
   */
  function notePlaybackAdvanced(): void {
    failoverRound.value?.markAdvanced();
  }

  function cancelAlternateSourceSearch(): void {
    if (alternateSearchTimer !== null) {
      clearTimeout(alternateSearchTimer);
      alternateSearchTimer = null;
    }
    alternateSearchAbort?.abort();
    alternateSearchAbort = null;
  }

  async function lookupAlternateSource(round?: FailoverRound | null): Promise<{
    mediaId: string;
    episodeId: string;
    sourceName: string;
  } | null> {
    const it = item.value;
    if (!it || !isOnlineNow() || d.pageAbort.aborted) return null;
    const budgetMs = round
      ? Math.min(ALTERNATE_SEARCH_TIMEOUT_MS, round.remainingMs())
      : ALTERNATE_SEARCH_TIMEOUT_MS;
    if (budgetMs <= 0) return null;
    const abort = new AbortController();
    alternateSearchAbort = abort;
    alternateSearchTimer = setTimeout(() => abort.abort(), budgetMs);
    const onPageAbort = () => abort.abort();
    d.pageAbort.addEventListener('abort', onPageAbort, { once: true });
    try {
      const [result, allSources] = await Promise.all([
        libraryService.search({ keyword: it.title, signal: abort.signal }),
        sourceService.list(),
      ]);
      if (!d.pageAlive()) return null;
      const sourceById = new Map(allSources.map((s) => [s.id, s]));
      const candidates = pickPlayCandidates(
        it.title,
        it.year,
        result.items,
        sourceById,
        (id) => healthService.latencyOf(id),
      )
        .filter((candidate) => candidate.source.id !== it.sourceId)
        .filter((candidate) => !isSourceBlocked(candidate.source.id))
        .slice(0, ALTERNATE_MAX_CANDIDATES);
      // P0-2：集号以会话钉住的目标为准，路由抖动后的当前集不能代替用户意图
      const number = round?.anchor.episodeNumber ?? d.targetEpisodeNumber.value;
      for (const candidate of candidates) {
        if (!d.pageAlive() || abort.signal.aborted) return null;
        try {
          const detail = await libraryService.getDetail(candidate.item.id);
          if (!d.pageAlive()) return null;
          // P1-1：换源按集号对齐；候选源没有同号集就顺延下一个源，不拿它的首集冒充
          const target =
            number === null
              ? (detail.episodes[0] ?? null)
              : (detail.episodes.find((ep) => ep.number === number) ?? null);
          if (!target) continue;
          return {
            mediaId: candidate.item.id,
            episodeId: target.id,
            sourceName: candidate.source.name,
          };
        } catch {
          continue; // 候选源也失败 → 顺延下一个
        }
      }
    } catch {
      /* 搜索失败/超时/已取消：按无候选处理 */
    } finally {
      d.pageAbort.removeEventListener('abort', onPageAbort);
      if (alternateSearchTimer !== null) {
        clearTimeout(alternateSearchTimer);
        alternateSearchTimer = null;
      }
      if (alternateSearchAbort === abort) alternateSearchAbort = null;
    }
    return null;
  }

  /**
   * 应用换源结果：导航到目标 mediaId/episodeId、加载详情、复位线路、触发播放。
   * 每一步都检查 pageAlive，避免后台链路劫持路由。
   */
  async function applyAlternateSource(target: {
    mediaId: string;
    episodeId: string;
    sourceName: string;
  }): Promise<boolean> {
    if (!d.pageAlive()) return false;
    // 复位线路（旧线路 id 对新片无效）
    d.lineId.value = null;
    // 抑制 episodeId / mediaId watcher 重复加载（与 switchLine 共用机制）
    pendingLineSwitchEpisode.value = target.episodeId;
    pendingMediaSwitch.value = target.mediaId;
    // P0-2：这次导航属于本轮延续——重建后的实例必须沿用预算，而不是重开一轮
    // P0-5：换源同样是自动兜底链的候选，不该写进冷启动恢复目标
    armFailoverNavigation(true);
    try {
      // P0-2：显式清空 lineId query，避免旧线路 id 残留导致新源 0 集
      await d.router.replace({
        name: 'player',
        params: { mediaId: target.mediaId, episodeId: target.episodeId },
        query: {},
      });
      if (!d.pageAlive()) return false;
      await library.loadDetail(target.mediaId);
      if (!d.pageAlive()) return false;
      return await d.resolveAndLoad();
    } finally {
      pendingLineSwitchEpisode.value = null;
      pendingMediaSwitch.value = null;
    }
  }

  function isOnlineNow(): boolean {
    return navigator.onLine !== false;
  }

  /**
   * 起播窗口内失败：自动换线（按评分排序，额度 `PLAYER_FAILOVER_MAX_LINES`）→ 自动换源
   * （额度 `PLAYER_FAILOVER_MAX_SOURCES`）→ 才落到错误面板。
   *
   * P0-2 收口点：
   * - 预算（deadline / 已试线路 / 线路与换源额度 / 钉住的集号）全在跨路由存活的会话里，
   *   路由重建不再归零，"来回跳 ep1/ep2"与"切到全部线路失效"都失去土壤；
   * - 同一次尝试（`attemptId`）的解析错误与引擎错误只推进一次状态机；
   * - 线路候选跳过已试过的、以及没有正在播的这一集的线路（AC-31 同集号口径）；
   * - 自动换线失败**不回滚**重播上一条失败线路；
   * - 本轮已收口（到点 / 额度用尽 / 被取代）时只保证错误面板在位，**不新开预算**。
   *
   * 离线时直接落错误面板——换线/换源都要网络，徒增等待。
   */
  async function runFailover(
    error: AppErrorShape,
    origin: 'player' | 'resolve',
  ): Promise<void> {
    if (failoverRunning.value) return;
    if (!FAILOVER_ERROR_CODES.has(error.code) && !isExpiredHlsAddress(error)) return;
    const opened = failoverHandle();
    if (!opened) {
      publishFailoverError(error, origin);
      return;
    }
    // 解析错误与引擎错误按 attemptId 去重：同一次尝试只推进一条兜底链
    if (!opened.noteFailure(opened.attemptId)) return;
    // 离线短路：换线/换源均需网络，直接落错误面板
    if (!isOnlineNow()) {
      publishFailoverError(error, origin);
      return;
    }
    failoverRunning.value = true;
    try {
      if (isExpiredHlsAddress(error) && opened.claimAddressRefresh()) {
        logger.warn('兜底链：HLS 地址失效，刷新当前线路', {
          ...opened.snapshot(),
          httpStatus: error.httpStatus,
          fromLineId: d.currentLineId.value,
        });
        playTraceService.note('failover', 'HLS 地址失效，刷新当前线路', {
          httpStatus: error.httpStatus,
          line: d.currentLine.value?.name ?? null,
        });
        player.patch({ error: null });
        toast.info('播放地址已失效，正在重新获取…');
        library.invalidatePlayCache(d.mediaId.value);
        await d.resolveAndLoad();
        if (!d.pageAlive()) return;
        if (player.error === null && d.loadError.value === null) return;
      }
      // P1-③-7：「该源正忙」不是这条线路坏了——同一个源的其它线路共用那个还压着上一个请求的爬虫实例，
      // 换线只是白撞一次闸门。于是冷却在 `BUSY_WAIT_MAX_MS` 以内就原地等闸门（面板上的倒计时到点自动
      // 重试一次，P0-③-2 已做成），超过它才跳过换线直接换源。两种都不消耗换线额度，
      // 线路健康也不记 busy（`lineHealthService` 的 NON_LINE_FAILURE_CODES）。
      // 判定口径在 `busyFailoverPlan`（换线与换源都读它），这里只负责落地。
      const plan = busyFailoverPlan(error.code, error.retryAfterMs);
      playTraceService.note('failover', `兜底链启动（${origin}：${error.code}）`, {
        plan,
        retryAfterMs: error.retryAfterMs ?? 0,
        line: d.currentLine.value?.name ?? null,
        // PL-03 批次 E：换线前有没有试过原生内核，决定这条兜底该不该期待"再试一次就好"
        engineChain: (d.controller()?.getEngineChain() ?? []).join('→') || null,
      });
      if (plan === 'wait') {
        publishFailoverError(error, origin);
        return;
      }
      const skipLines = plan === 'switch-source';
      if (plan !== 'not-busy') {
        // 忙态兜底是「等」还是「走」，决定这一集接下来 8 秒的行为，必须能在生产日志里复盘
        logger.info('兜底链：源正忙', {
          plan,
          retryAfterMs: error.retryAfterMs ?? 0,
          waitMaxMs: BUSY_WAIT_MAX_MS,
          ...opened.snapshot(),
        });
      }
      // P1-1 + P0-2：只试"确实有正在播的这一集"的线路——否则换线"成功"等于悄悄换了集。
      // 集号以会话钉住的目标为准（当前集定位失败时仍不能拿首集当代号）。
      const it = item.value;
      const number =
        opened.anchor.episodeNumber ?? d.currentEpisode.value?.number ?? null;
      const ranked = it
        ? rankLines({
            lines: lines.value,
            historyEpisodeId: null, // failover 不恢复历史
            episodes: d.episodes.value,
            buildKey: (line) => lineKey(it.sourceId, it.sourceItemId, line.name),
          })
        : lines.value;
      // #55：本轮已试过的线路压根不进队列——顶在队首时它会把整条换链截断，且「后面还有 N 条」
      // 的队列项会把不会真试的线路算进去
      const candidates = (skipLines ? [] : ranked)
        .filter((l) => l.id !== d.currentLineId.value)
        .filter((l) => number === null || episodeOnLine(l.id, number) !== null)
        .filter((l) => !opened.hasTriedLine(l.id));
      // 「这一轮到底有几条线可选」是判断空转与否的第一现场，生产日志必须看得见
      logger.info('兜底链：换线候选', {
        ...opened.snapshot(),
        origin,
        errorCode: error.code,
        skipLines,
        fromLineId: d.currentLineId.value,
        episodeNumber: number,
        candidateCount: candidates.length,
        candidateNames: candidates.map((l) => l.name),
      });

      // ① 换线：额度与去重都由会话判定，超限/到点自动停
      for (const [index, candidate] of candidates.entries()) {
        const round = failoverHandle();
        if (!round) break;
        if (!round.allowLine(candidate.id)) {
          // 嵌套链路可能在中途把后面的候选记成已试：那只跳过这一条，额度与截止才是整链的止境
          if (round.hasTriedLine(candidate.id)) continue;
          break;
        }
        if (!d.pageAlive()) return;
        const targetEpisode = episodeOnLine(candidate.id, number ?? 0);
        round.chargeLineAttempt(
          failoverAttemptKey(
            it?.sourceId ?? '',
            candidate.id,
            targetEpisode?.id ?? '',
          ),
        );
        const budget = round.snapshot();
        logger.info('兜底链：换线尝试', {
          ...budget,
          toLineId: candidate.id,
          toLineName: candidate.name,
          toEpisodeId: targetEpisode?.id ?? null,
        });
        playTraceService.note('failover', `换线尝试 → ${candidate.name}`, {
          from: d.currentLine.value?.name ?? null,
          episodeNumber: number,
        });
        // B3③：只说"正在切换"用户仍然不知道还要被切几次，剩余条数取「队列还剩」与
        // 「本轮额度还剩」的较小值——两个上限都在跑，报任何一个单独口径都会撒谎。
        const left = Math.max(
          0,
          Math.min(
            candidates.length - index - 1,
            PLAYER_FAILOVER_MAX_LINES - budget.linesTried - 1,
          ),
        );
        toast.info(
          left > 0
            ? `起播失败，自动切换到线路「${candidate.name}」，后面还有 ${left} 条…`
            : `起播失败，自动切换到线路「${candidate.name}」，这是本轮最后一条…`,
        );
        await switchLine(candidate.id, { auto: true });
        if (!d.pageAlive()) return;
        if (player.error === null && d.loadError.value === null) return; // 换线成功
      }

      // ② 换源（同名同年在其它源重找片源；进度按集号延续）
      const round = failoverHandle();
      if (round && round.allowSource()) {
        round.chargeSourceAttempt();
        logger.info('兜底链：换源尝试', {
          ...round.snapshot(),
          origin,
          errorCode: error.code,
          skipLines,
        });
        player.patch({ error: null });
        toast.info(
          skipLines
            ? '这个源还在忙（上一个请求没跑完），正在尝试其它来源…'
            : '当前源无法播放，正在尝试其它来源…',
        );
        const target = await lookupAlternateSource(round);
        if (!d.pageAlive()) return;
        if (target) {
          toast.info(`已切换到「${target.sourceName}」继续播放`);
          const ok = await applyAlternateSource(target);
          if (!d.pageAlive()) return;
          if (ok && player.error === null && d.loadError.value === null) return;
        }
      }
      // 兜底失败：恢复错误面板（清掉的错误重新呈现）
      publishFailoverError(error, origin);
    } finally {
      failoverRunning.value = false;
    }
  }

  /** 兜底链走完仍失败（或根本不该兜底）时，保证错误面板落在位且不重复覆盖画面 */
  function publishFailoverError(
    error: AppErrorShape,
    origin: 'player' | 'resolve',
  ): void {
    if (!d.pageAlive()) return;
    if (player.error === null && d.loadError.value === null) {
      if (origin === 'player') player.patch({ error });
      else {
        d.loadErrorShape.value = error;
        d.loadError.value = error.message;
      }
    }
  }

  watch(
    () => player.error,
    (error) => {
      if (error) {
        // P0-2 / FIX-PLAY-C1：离线文件自身的问题（时间轴停滞、解码损坏）与线路/源无关——
        // 不记线路失败、不作废播放地址缓存，只挂出"重新下载"出口
        // （两者都不在 FAILOVER_ERROR_CODES 内，不会走换线/换源）
        if (error.code === 'E_LOCAL_STALL' || error.code === 'E_LOCAL_CORRUPT') {
          d.armLocalStallRedownload();
          return;
        }
        // P0-3：播放出错时失效缓存，避免重试/换线复用已过期的坏 URL
        library.invalidatePlayCache(d.mediaId.value);
        /*
         * OPT-26（P2-⑫）：播开过之后再断流/超时，这条地址当前的年龄就是一条寿命证据。
         * 只认这两种码：解不了格式、源正忙之类与地址放久了无关。
         */
        const played = d.playback.value;
        if (
          played &&
          !played.isLocal &&
          player.currentTime > 0 &&
          (error.code === 'E_NETWORK' || error.code === 'E_TIMEOUT')
        ) {
          playUrlLifetimeService.recordStale(played.url);
        }
        // 批次1：记录线路失败（按错误分类）
        const line = d.currentLine.value;
        const it = item.value;
        if (line && it && !isExpiredHlsAddress(error)) {
          lineHealthService.recordFail(
            lineKey(it.sourceId, it.sourceItemId, line.name),
            error.code,
          );
        }
        playTraceService.note('error', `引擎报错：${error.code}`, {
          message: error.message,
          engine: player.engineKind,
          positionSec: Math.round(player.currentTime),
          durationSec: Math.round(player.duration),
          url: hostOf(d.playback.value?.url ?? ''),
          /*
           * PL-03 批次 E：报错时最缺的是「这一条是怎么走到这个引擎的」。
           * 引擎链给出创建顺序（`native→video` 与 `video` 是两种故事），容器与能力结论
           * 给出预检当时看到什么、判了什么——没有这两项，「格式不支持」只能靠猜。
           */
          ...locatorTraceFields({
            playback: d.playback.value ?? null,
            engineChain: d.controller()?.getEngineChain() ?? null,
          }),
        });
        void runFailover(error, 'player');
      } else {
        // 错误清除（重试/换集成功）：停滞出口跟着撤
        d.localStallTaskId.value = null;
      }
    },
  );

  /** LineSelector 选择线路：保持当前集号（AC-31） */
  async function onSwitchLineById(id: string): Promise<void> {
    await switchLine(id);
  }

  /**
   * v1.8/CHG-26：手动换源——复用自动链的 findAlternateSource（同名同年跨源）。
   * 预算由会话判定：上一轮已收口时，随后的 `resolveAndLoad` 自然开新一轮，
   * 这里不再手动复位任何计数（旧实现把 `failoverLineTried/SourceTried` 记在实例上，
   * 一次路由重建就归零，正是"切到全部线路失效"的成因）。
   */
  async function onSwitchSource(): Promise<void> {
    if (failoverRunning.value) return;
    const lastError = player.error;
    failoverRunning.value = true;
    player.patch({ error: null });
    try {
      toast.info('正在尝试其它来源…');
      const target = await lookupAlternateSource();
      if (!d.pageAlive()) return;
      if (target) {
        toast.info(`已切换到「${target.sourceName}」继续播放`);
        const ok = await applyAlternateSource(target);
        if (!d.pageAlive()) return;
        if (ok && player.error === null && d.loadError.value === null) return;
      }
    } finally {
      failoverRunning.value = false;
    }
    // 手动也失败：恢复错误面板（清掉的错误重新呈现）
    if (!d.pageAlive()) return;
    if (player.error === null && d.loadError.value === null && lastError) {
      player.patch({ error: lastError });
    }
  }

  /**
   * 画质记忆：引擎报出的档位与**实际解码的画面高度**都算这条线路的实测证据。
   *
   * hls.js 的 `level.height` 与 Exo 的 `Format.height` 都已在各自引擎里折成 `1080p` / `4K`
   * 这类文案（`HlsEngine.qualityOf`、`ExoPlayerPlugin` 的 `f.height + "p"`），这里读回高度即可，
   * 起播零额外请求。取档位列表的**最大**值：自适应流的多档属于同一条线路，
   * 用户在这条线路上能拿到的画质就是最高那档。
   *
   * 档位列表在单变体清单上是空的（原生侧只收 `bitrate > 0` 的候选轨），所以还要读一次
   * 画面高度——真机实测：CMS 源的 m3u8 全是单变体，只盯档位会一条实测都攒不到。
   * 时长/播放态进依赖，是因为画面高度要到首帧前后才可读，起播那一刻常常还是 0。
   */
  watch(
    () => `${player.qualities.join(',')}|${d.currentLine.value?.name ?? ''}|${player.duration}|${player.playing}`,
    () => {
      const it = item.value;
      const lineName = d.currentLine.value?.name;
      if (!it || !lineName) return;
      let best = 0;
      for (const label of player.qualities) {
        best = Math.max(best, heightOfQualityLabel(label) ?? 0);
      }
      best = Math.max(best, d.controller()?.getVideoHeight() ?? 0);
      if (best > 0) lineQualityService.recordMeasured(it.sourceId, it.sourceItemId, lineName, best);
    },
  );

  return {
    switchingLine,
    failoverRunning,
    pendingLineSwitchEpisode,
    pendingMediaSwitch,
    canHealthCheck,
    canSwitchSourceManual,
    loadErrorGuidance,
    loadErrorMagnet,
    loadErrorTechLine,
    loadErrorGateMs,
    loadErrorRetryLabel,
    canRetryNative,
    hasSameEpisodeOnOtherLine,
    playbackStarted,
    isExpiredHlsAddress,
    failoverHandle,
    noteFailoverLoad,
    notePlaybackAdvanced,
    cancelAlternateSourceSearch,
    runFailover,
    switchLine,
    playFromFirstEpisode,
    onSwitchLine,
    onSwitchLineById,
    onSwitchSource,
    retryWithNativeEngine,
  };
}
