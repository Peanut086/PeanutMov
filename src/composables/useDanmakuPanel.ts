/**
 * B3 第二批①：弹幕面板这一块（挂载竞态、加载与重匹配、导入本地 XML、顶栏读数、
 * 点中弹幕的互动层、以及搭在同一条取样路上的镜头节奏带）。
 *
 * 从 `PlayerView.vue` 拆出来的动机：弹幕是播放页里唯一「一条链路四种失败各有各的说法」
 * 的子系统——OPT-26 把 boolean 换成 `DanmakuLoadOutcome` 之后，判定口径全在文案里，
 * 而这些文案原来散在 5000 行视图的两个位置（主块在背景播放之后、渲染接线在字幕之后）。
 * 拆出来后这些判定可以单独被用例覆盖（见 `tests/composables/danmakuPanel.spec.ts`），
 * 改提示语不必再在起播与键盘之间翻找。
 *
 * 边界与第一批同一套口径：
 * - **视图拥有的响应式状态仍归视图**（弹幕身份、`pageLoading`、画面区域、播放时钟、
 *   引擎种类、画幅、集号导航），一律 getter 注入，本模块不复制一份真值；
 * - **`DanmakuSettings` 的真相在设置 store**，本模块只按既有写法读缺省值并整体回写，
 *   不新增一条持久化路径（键名与白名单都不动）；
 * - 渲染层实例（`DanmakuOverlay`）与在途链路 Map 属弹幕自己，归本模块持有。
 */
import {
  computed,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type ComputedRef,
  type Ref,
  type ShallowRef,
} from 'vue';

import type { DanmakuComment, DanmakuSettings, ResizeMode } from '@/types';
import { DanmakuOverlay } from '@/player/DanmakuOverlay';
import { isDanmakuBlocked } from '@/player/danmakuBlock';
import {
  isSameDanmakuIdentity,
  type DanmakuPlaybackIdentity,
} from '@/player/danmakuIdentity';
import type { RhythmBand } from '@/player/cutRhythm';
import {
  densityBandOf,
  type DanmakuDensityBand,
} from '@/player/danmakuDensity';
import { logger } from '@/shared/logger';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToast } from '@/composables/useToast';
import { useCutRhythm } from '@/composables/useCutRhythm';
import { useDanmakuContrast, type DanmakuContrastBlockReason } from '@/composables/useDanmakuContrast';
import { useDanmakuPick, type DanmakuPickApi } from '@/composables/useDanmakuPick';
import { danmakuLikeService, type LikeBook } from '@/services/danmakuLikeService';
import { playTraceService, type TraceValue } from '@/services/playTraceService';
import {
  DANMAKU_CHIP_MISS,
  DANMAKU_MISS_GUIDANCE,
  danmakuService,
  type DanmakuMatchResult,
  type DanmakuMissReason,
} from '@/services/danmakuService';

/**
 * 弹幕加载结局。
 *
 * OPT-26（P0-①-2）：这里原来返回 boolean，于是「弹幕不显示」的四种互不相干的原因
 * （没有任何可用源 / 源都没答上来 / 拦下了疑似串片 / 渲染层还没挂上）只能念同一句
 * 「当前集没有匹配到弹幕」；`miss.reason` 直接取自 `danmakuService` 的主因口径，
 * 提示语只在这一处拼，别再在模板里写第二套。
 */
export type DanmakuLoadOutcome =
  | { kind: 'shown'; count: number; yearRelaxed?: boolean }
  | { kind: 'skipped' }
  | { kind: 'not-mounted' }
  | { kind: 'error' }
  | { kind: 'miss'; reason: DanmakuMissReason; candidateYears?: number[] };

export interface DanmakuPanelDeps {
  /** 本集弹幕身份（片名 / 年份 / 集号 + matchKey），未就绪为 null */
  identity: () => DanmakuPlaybackIdentity | null;
  /** 详情页还在加载：这段时间弹幕「可用性」不成立，否则顶栏先念一句错话 */
  pageLoading: () => boolean;
  /** 画面区域元素，渲染层挂在它上面（未挂载为 null） */
  stageOf: () => HTMLElement | null;
  /** 播放时钟与状态：弹幕时间轴按帧推进，原生引擎 1s 才轮询一次，故要按倍速插值 */
  currentTime: () => number;
  /** 本集总时长（节奏带要把秒数折成百分比宽度） */
  duration: () => number;
  playing: () => boolean;
  /** 缓冲中：智能配色的取样路把「等待」也算作画面在动（与拆前一致） */
  waiting: () => boolean;
  rate: () => number;
  /** 当前引擎是否原生（取样路与字幕路都按引擎分流） */
  engineIsNative: () => boolean;
  resizeMode: () => ResizeMode;
  /** 互动层的点赞/定位按媒体记账 */
  mediaId: () => string;
  /** 日志用的片名（重匹配时当前集不存在的告警要带） */
  titleOf: () => string | null;
  /** 点中弹幕后定位到那一秒 */
  seek: (sec: number) => void;
  /** 面板打开期间让控制条停止自动隐藏（与倍速/音量弹层同一套契约） */
  pauseAutoHide: () => void;
}

export interface DanmakuPanel {
  /** 弹幕设置抽屉的开关（模板 `v-model:open`） */
  danmakuOpen: Ref<boolean>;
  /** 样式面板开关 */
  danmakuStylePanelOpen: Ref<boolean>;
  /** 设置里的弹幕偏好（含缺省值），模板与渲染层都只认这一份 */
  danmakuSettings: ComputedRef<DanmakuSettings>;
  /** 可用性：设置开启 + 有当前集身份 + 详情页加载完 */
  danmakuReady: ComputedRef<boolean>;
  /** 顶栏那一格的读数（P1-①-4：命中要看得见条数） */
  danmakuChipReading: ComputedRef<string>;
  /** 本集是否具备「忽略年份重匹配」的条件 */
  canIgnoreDanmakuYear: ComputedRef<boolean>;
  /** 未命中且年份被拦时源站同名池的候选年份（空数组 = 无），设置面板据此给「按某年重试」 */
  danmakuCandidateYears: ComputedRef<number[]>;
  /** 智能配色自动关闭的原因（null = 正常在跑） */
  danmakuContrastBlocked: Ref<DanmakuContrastBlockReason | null>;
  /** 镜头节奏带数据（取样路关掉时为 null） */
  rhythmBandData: ComputedRef<RhythmBand | null>;
  /** 进度条弹幕密度带（X7；弹幕没加载或太少时为 null） */
  densityBandData: ComputedRef<DanmakuDensityBand | null>;
  /** 互动层 API（模板要 `copyText` / `locate` / `close`） */
  danmakuPick: DanmakuPickApi;
  danmakuPicked: DanmakuPickApi['pick'];
  danmakuLiked: DanmakuPickApi['liked'];
  danmakuLikeCount: DanmakuPickApi['likeCount'];
  /** P-F 旁听席：出画列的开关（几何在视图，数据与点赞在这三行） */
  danmakuSidecarOpen: Ref<boolean>;
  /** 过屏蔽词后画面正在渲染的那一份弹幕：出画列同源读它，不在视图里再算一遍偏移 */
  danmakuComments: ShallowRef<DanmakuComment[]>;
  danmakuLikes: ComputedRef<LikeBook>;
  toggleDanmakuSidecar(): void;
  likeDanmakuComment(comment: DanmakuComment): Promise<boolean>;
  toggleDanmaku(): Promise<void>;
  rematchDanmaku(): Promise<void>;
  rematchDanmakuIgnoringYear(): Promise<void>;
  rematchDanmakuWithYear(year: number): Promise<void>;
  importLocalDanmaku(file: File): Promise<void>;
  onDanmakuLike(): void;
  /** X1 点按屏蔽：把当前点中那条的完整原文写进屏蔽词表（exact 档）并收起操作条 */
  blockPickedDanmaku(): void;
  copyDanmakuText(text: string): Promise<void>;
}

export function useDanmakuPanel(deps: DanmakuPanelDeps): DanmakuPanel {
  const settings = useSettingsStore();
  const toast = useToast();

  const danmakuOpen = ref(false);
  const danmakuStylePanelOpen = ref(false);
  const danmakuOverlay = shallowRef<DanmakuOverlay | null>(null);
  /**
   * P-F：喂给渲染层的那一份弹幕（已含 offset、已按 `merge` 去重、已过屏蔽词）。
   *
   * 与 `danmakuRaw` 配对：raw 是过屏蔽词前的全量，词表一变从它重过滤，不用重走匹配链。
   * 这两份只在这一个模块里写、跟着 `overlay.load/prune/clear` 同步，出画列才可能与
   * 画面上飘的字对不上号——视图里再拉一次 `danmakuService` 会得出第二份顺序，那是双口径。
   */
  const danmakuComments = shallowRef<DanmakuComment[]>([]);
  /** 过屏蔽词前的全量：点按屏蔽/改词表时从它重过滤，匹配结果与缓存都不动 */
  const danmakuRaw = shallowRef<DanmakuComment[]>([]);
  const danmakuSidecarOpen = ref(false);

  /** 响应式镜像：视图侧只给 getter，这里包一层 computed 供 watch / 子 composable 用 */
  const identityRef = computed(() => deps.identity());
  const stageRef = computed(() => deps.stageOf());
  const engineIsNative = computed(() => deps.engineIsNative());
  const resizeModeRef = computed(() => deps.resizeMode());
  const mediaIdRef = computed(() => deps.mediaId());

  /** P1-3：弹幕设置面板打开时也暂停自动隐藏 */
  watch(danmakuOpen, (open) => {
    if (open) deps.pauseAutoHide();
  });
  watch(danmakuStylePanelOpen, (open) => {
    if (open) deps.pauseAutoHide();
  });
  // 旁听席与另两块面板同一待遇：开着就不让控制条自动收
  watch(danmakuSidecarOpen, (open) => {
    if (open) deps.pauseAutoHide();
  });
  // 无数据即无内容可听：切集/关弹幕/未命中把列表清空时，出画态跟着退，
  // 否则顶栏第二段还亮着、右列却是一片空
  watch(danmakuComments, (list) => {
    if (list.length === 0) danmakuSidecarOpen.value = false;
  });

  const danmakuSettings = computed<DanmakuSettings>(
    () =>
      settings.settings?.danmaku ?? {
        enabled: false,
        fontSize: 16,
        opacity: 0.8,
        speed: 1,
        areaPercent: 50,
        merge: true,
        safeBottomPercent: 15,
        bold: false,
        strokeStyle: 'shadow' as const,
        density: 'normal' as const,
        filterTop: false,
        filterBottom: false,
        interactive: true,
        autoContrast: true,
        blocklist: [],
      },
  );

  /** 弹幕可用性：设置开启 + 正在播放 + 有当前集号 */
  const danmakuReady = computed(
    () =>
      danmakuSettings.value.enabled &&
      identityRef.value !== null &&
      !deps.pageLoading(),
  );

  /** 自动链路（挂载/切集）的提示：一次进入本页只说一次，切集不再刷屏 */
  const danmakuAutoHintShown = ref(false);
  /** 自动放宽年份的披露：同一次进入本页只说一次（手动重试每次都说） */
  const danmakuYearRelaxHintShown = ref(false);

  function describeDanmakuOutcome(
    outcome: DanmakuLoadOutcome,
  ): Record<string, TraceValue> {
    if (outcome.kind === 'shown')
      return {
        count: outcome.count,
        ...(outcome.yearRelaxed === true ? { yearRelaxed: true } : {}),
      };
    if (outcome.kind === 'miss')
      return {
        reason: outcome.reason,
        guidance: DANMAKU_MISS_GUIDANCE[outcome.reason].text,
        ...(outcome.candidateYears !== undefined && outcome.candidateYears.length > 0
          ? { candidateYears: outcome.candidateYears.join('/') }
          : {}),
      };
    return {};
  }

  /**
   * 把结局念出来（提示语来自 `DANMAKU_MISS_GUIDANCE`，与主因词表同源）。
   *
   * `manual`（弹幕开关、导入本地 xml）每次都答——用户刚点了东西，没有回应比坏消息更糟；
   * 自动路径只在第一次未命中时说一次。自动放宽年份命中也要披露（否则用户不知道弹幕是按别的年份取的）。
   */
  function announceDanmaku(outcome: DanmakuLoadOutcome, manual: boolean): void {
    if (outcome.kind === 'shown') {
      if (outcome.yearRelaxed === true) {
        if (!manual) {
          if (danmakuYearRelaxHintShown.value) return;
          danmakuYearRelaxHintShown.value = true;
        }
        toast.info('源站年份与本机不同，已自动放宽年份匹配了弹幕', 2800);
      }
      return;
    }
    if (outcome.kind === 'skipped') return;
    if (!manual) {
      if (danmakuAutoHintShown.value) return;
      danmakuAutoHintShown.value = true;
    }
    if (outcome.kind === 'not-mounted') {
      toast.info('画面还没就绪，重进本集后弹幕才会显示', 2800);
      return;
    }
    if (outcome.kind === 'error') {
      toast.info('弹幕加载出错了，可在弹幕设置里重试', 2800);
      return;
    }
    const hint = DANMAKU_MISS_GUIDANCE[outcome.reason];
    if (hint.openSettings) {
      toast.action(
        `${hint.text}，可在这里配置聚合弹幕源或导入本地 XML`,
        {
          label: '弹幕设置',
          onClick: () => {
            danmakuOpen.value = true;
          },
        },
        'info',
        5200,
      );
      return;
    }
    toast.info(hint.text, 3200);
  }

  /**
   * 挂载弹幕渲染层（幂等）。
   *
   * 以前只有 `watch(danmakuReady)` 会新建它：本集先就绪、画面区域后出现时，那一跳里
   * `stageRef` 还是 null，之后再没人补挂——弹幕永远不显示且毫无提示（P0-①-3 的挂载竞态）。
   * 现在「加载」与「挂载」都经过这里，`stageRef` 到位后自动补上。
   */
  function ensureDanmakuOverlay(): DanmakuOverlay | null {
    if (!danmakuReady.value || stageRef.value === null) return null;
    if (danmakuOverlay.value !== null) return danmakuOverlay.value;
    const overlay = new DanmakuOverlay({
      settings: danmakuSettings.value,
      getTime: () => deps.currentTime(),
      // 原生引擎 1s 才轮询一次进度：帧内按播放状态/倍速在锚点上插值
      isPlaying: () => deps.playing(),
      getRate: () => deps.rate(),
    });
    overlay.attach(stageRef.value);
    danmakuOverlay.value = overlay;
    return overlay;
  }

  function releaseDanmakuOverlay(): void {
    const overlay = danmakuOverlay.value;
    if (overlay === null) return;
    overlay.detach();
    danmakuOverlay.value = null;
  }

  /**
   * 弹幕整批撤出画面时唯一的清场动作：渲染层和出画列（P-F）一起收。
   * 只清渲染层的话，右列还会念着画面上已经不存在的那一批。
   */
  function clearDanmakuRendered(overlay: DanmakuOverlay | null): void {
    overlay?.clear();
    danmakuComments.value = [];
    danmakuRaw.value = [];
  }

  /**
   * 屏蔽词过滤的唯一收口（X1/X2）：raw → 可见 → 喂渲染层。
   * 只是收窄（规则变多）就 `prune` 摘掉命中条，其余照常滚；有规则被移除才整批重载，
   * 让被放行的条目回来。
   */
  function applyBlocklist(): void {
    const rules = danmakuSettings.value.blocklist ?? [];
    const raw = danmakuRaw.value;
    const rendered =
      rules.length === 0 ? raw : raw.filter((comment) => !isDanmakuBlocked(comment.text, rules));
    const previous = danmakuComments.value;
    const outcome = danmakuOutcome.value;
    if (outcome?.kind === 'shown') {
      // 顶栏条数与上屏条数同源：屏蔽掉几条，读数就得跟着掉
      danmakuOutcome.value = { ...outcome, count: rendered.length };
    }
    const overlay = danmakuOverlay.value;
    if (overlay === null) {
      danmakuComments.value = rendered;
      return;
    }
    const before = new Set(previous);
    if (rendered.every((comment) => before.has(comment))) {
      overlay.prune((comment) => !isDanmakuBlocked(comment.text, rules));
      danmakuComments.value = rendered;
    } else {
      overlay.load(rendered);
      danmakuComments.value = rendered;
    }
  }

  /**
   * 同一集只跑一条匹配链路。
   *
   * 挂载那一跳（`danmakuReady`/`stageRef` 到位）和切集那一跳可能先后触发同一个集号，甚至落在
   * 同一批 watcher flush 里（本集就绪与画面区域出现是同一拍）；未命中不会写缓存，于是两条链
   * 把整条回退打两遍——对正在限流的源等于白烧一倍请求。
   */
  const danmakuInFlight = new Map<string, Promise<DanmakuLoadOutcome>>();

  /** 本集弹幕的最新结局，顶栏那一格读数由它来（P1-①-4：命中要看得见条数） */
  const danmakuOutcome = ref<DanmakuLoadOutcome | null>(null);

  /** 顶栏弹幕格的读数：开着但还不知道结果时保持原来的「开」，不猜 */
  const danmakuChipReading = computed(() => {
    if (!danmakuSettings.value.enabled) return '关';
    const outcome = danmakuOutcome.value;
    if (outcome === null) return '开';
    if (outcome.kind === 'shown') return `${outcome.count} 条`;
    if (outcome.kind === 'miss') return DANMAKU_CHIP_MISS[outcome.reason];
    if (outcome.kind === 'error') return '出错';
    if (outcome.kind === 'not-mounted') return '没挂上';
    return '开';
  });

  const canIgnoreDanmakuYear = computed(() => {
    const year = identityRef.value?.year;
    const outcome = danmakuOutcome.value;
    return (
      year !== null &&
      year !== undefined &&
      outcome?.kind === 'miss' &&
      (outcome.reason === 'no_result' || outcome.reason === 'year_blocked')
    );
  });

  const danmakuCandidateYears = computed<number[]>(() => {
    const outcome = danmakuOutcome.value;
    return outcome?.kind === 'miss' ? (outcome.candidateYears ?? []) : [];
  });

  /**
   * 加载本集弹幕（缓存命中离线可用；关闭开关不发请求）。
   * 交回 `DanmakuLoadOutcome`：调用方据此决定念哪句提示，而不是「点了没反应」。
   *
   * `fetcher` 供「重新匹配本集弹幕」换用清缓存的那条链（P1-①-6）；默认的 `match` 会命中缓存。
   */
  function loadDanmaku(
    fetcher: (
      title: string,
      year: number | null,
      episode: number,
    ) => Promise<DanmakuMatchResult> = (title, year, episode) =>
      danmakuService.match(title, year, episode),
  ): Promise<DanmakuLoadOutcome> {
    const identity = identityRef.value;
    if (!identity || !danmakuSettings.value.enabled) {
      clearDanmakuRendered(danmakuOverlay.value);
      return Promise.resolve({ kind: 'skipped' });
    }
    const key = `${identity.episodeId}|${identity.matchKey}`;
    const running = danmakuInFlight.get(key);
    if (running !== undefined) return running;
    // 新一轮判定开始：先收回上一集的读数，别让「2096 条」顶着正在加载的这一集
    danmakuOutcome.value = null;
    const promise = fetchDanmaku(identity, fetcher)
      .then((outcome) => {
        // 只报当前这一集的结局：切集之后上一集的判定不该顶着这一集的读数
        if (isSameDanmakuIdentity(identityRef.value, identity)) {
          danmakuOutcome.value = outcome;
          playTraceService.note(
            'danmaku',
            `弹幕结局：${outcome.kind}`,
            describeDanmakuOutcome(outcome),
          );
        }
        return outcome;
      })
      .finally(() => {
        // 只清自己：导入本地 xml 会把这一集的在途链路作废（见 `importLocalDanmaku`）
        if (danmakuInFlight.get(key) === promise) danmakuInFlight.delete(key);
      });
    danmakuInFlight.set(key, promise);
    return promise;
  }

  async function fetchDanmaku(
    identity: DanmakuPlaybackIdentity,
    fetcher: (
      title: string,
      year: number | null,
      episode: number,
    ) => Promise<DanmakuMatchResult>,
  ): Promise<DanmakuLoadOutcome> {
    const { title, year, episodeNumber: episode } = identity;
    const overlay = ensureDanmakuOverlay();
    if (overlay === null) {
      // 渲染层挂不上就谈不上「显示」：以前这里照样返回 true，界面念「弹幕已开启」而画面是空的
      logger.warn('弹幕渲染层未就绪，本集弹幕未加载', { title, episode });
      return { kind: 'not-mounted' };
    }
    try {
      const { match, missReason, yearRelaxed, candidateYears } = await fetcher(title, year, episode);
      if (!isSameDanmakuIdentity(identityRef.value, identity))
        return { kind: 'skipped' };
      if (match === null || match.comments.length === 0) {
        // 上一集的弹幕不能留在这一集画面上：未命中先清空，界面才不会念「有弹幕」而飘着别集的字
        clearDanmakuRendered(overlay);
        return {
          kind: 'miss',
          reason: missReason ?? (match === null ? 'no_result' : 'below_threshold'),
          ...(candidateYears !== undefined && candidateYears.length > 0 ? { candidateYears } : {}),
        };
      }
      const base = danmakuSettings.value.merge
        ? danmakuService.dedupe(match.comments)
        : match.comments;
      // 弹弹play 的 `shift`：缓存里存原始时间轴，偏移只在渲染时叠加（换源/重进不回写缓存）
      const offset = Number.isFinite(match.offsetSec) ? match.offsetSec : 0;
      const rendered =
        offset === 0
          ? base
          : base.map((comment) => ({
              ...comment,
              time: Math.max(0, comment.time + offset),
            }));
      danmakuRaw.value = rendered;
      applyBlocklist();
      return {
        kind: 'shown',
        count: danmakuComments.value.length,
        ...(yearRelaxed === true ? { yearRelaxed: true } : {}),
      };
    } catch (e) {
      /* 弹幕异常不打扰播放，但必须留痕：否则「弹幕不显示」在日志里是一片空白 */
      logger.warn('弹幕加载异常（不影响播放）', { title, episode }, e);
      return { kind: 'error' };
    }
  }

  /**
   * 「弹幕设置 → 导入本地弹幕 XML」的落点：解析成功后直接写本集缓存再重载。
   * 导入即代表用户想用这份文件，所以顺带打开弹幕总开关（否则缓存写了也看不见）。
   */
  async function importLocalDanmaku(file: File): Promise<void> {
    const identity = identityRef.value;
    if (!identity) return;
    let count = 0;
    try {
      count = await danmakuService.importLocalXml(
        identity.title,
        identity.year,
        identity.episodeNumber,
        file,
      );
    } catch (e) {
      logger.warn(
        '本地弹幕文件读取失败',
        {
          title: identity.title,
          episode: identity.episodeNumber,
          name: file.name,
        },
        e,
      );
      toast.info('本地弹幕文件读取失败', 2400);
      return;
    }
    if (count === 0) {
      toast.info('这个文件没有解析出弹幕（需要 B 站格式 xml）', 2800);
      return;
    }
    if (!danmakuSettings.value.enabled) {
      await settings.update({
        danmaku: { ...danmakuSettings.value, enabled: true },
      });
    }
    // 这一集可能正有一条链在途（它是导入前发起的，看不到刚写进缓存的 xml）：作废它，重新拉一次
    danmakuInFlight.clear();
    const outcome = await loadDanmaku();
    toast.info(
      outcome.kind === 'shown'
        ? `已导入本地弹幕 ${count} 条`
        : '导入成功，重进本集后生效',
      outcome.kind === 'shown' ? 1800 : 2600,
    );
  }

  /**
   * 「弹幕设置 → 重新匹配本集弹幕」（P1-①-6）：先作废本集缓存，再走一遍完整链路。
   *
   * 没有这个入口时，用户唯一的重试手段是退出重进（而缓存 30 天有效，退出重进也只会把同一条再端
   * 回来）；「命中了串片」「当时源正在限流」这两种情况在界面上就都没有第二次机会。
   *
   * `ignoreYear` / `overrideYear` 是用户显式放宽年份（覆盖会被记住，同类片名下次自动沿用）。
   */
  async function runDanmakuRematch(ignoreYear: boolean, overrideYear?: number): Promise<void> {
    const identity = identityRef.value;
    if (!identity) {
      logger.warn('重新匹配弹幕时当前集不存在', { title: deps.titleOf() });
      return;
    }
    if (!danmakuSettings.value.enabled) {
      await settings.update({
        danmaku: { ...danmakuSettings.value, enabled: true },
      });
    }
    toast.info(
      overrideYear !== undefined
        ? `正在按 ${overrideYear} 年重新匹配本集弹幕…`
        : ignoreYear
          ? '正在忽略年份重新匹配本集弹幕…'
          : '正在重新匹配本集弹幕…',
      1600,
    );
    // 上一轮可能还在途（它用的仍是旧缓存）：作废后按「清缓存 + 重跑」那条链再来一次
    danmakuInFlight.clear();
    const outcome = await loadDanmaku((title, year, episode) => {
      if (overrideYear !== undefined)
        return danmakuService.rematch(title, year, episode, { overrideYear });
      return ignoreYear
        ? danmakuService.rematch(title, year, episode, { ignoreYear: true })
        : danmakuService.rematch(title, year, episode);
    });
    announceDanmaku(outcome, true);
  }

  async function rematchDanmaku(): Promise<void> {
    await runDanmakuRematch(false);
  }

  async function rematchDanmakuIgnoringYear(): Promise<void> {
    await runDanmakuRematch(true);
  }

  async function rematchDanmakuWithYear(year: number): Promise<void> {
    await runDanmakuRematch(false, year);
  }

  async function toggleDanmaku(): Promise<void> {
    const next = !danmakuSettings.value.enabled;
    await settings.update({
      danmaku: { ...danmakuSettings.value, enabled: next },
    });
    if (!next) {
      clearDanmakuRendered(danmakuOverlay.value);
      toast.info('弹幕已关闭');
      return;
    }
    const outcome = await loadDanmaku();
    if (outcome.kind === 'shown') {
      toast.info(`弹幕已开启（${outcome.count} 条）`, 1800);
      return;
    }
    announceDanmaku(outcome, true);
  }

  /**
   * 设置开启/关闭 → 挂载或卸载渲染层。
   *
   * `stageRef` 也在依赖里：本集就绪早于画面区域出现时，只盯 `danmakuReady` 的那一跳会看到
   * `stageRef === null` 然后不再回来（P0-①-3）；这里等画面到位后补挂并补拉一次弹幕。
   */
  watch(
    [danmakuReady, stageRef],
    () => {
      if (danmakuReady.value) {
        const alreadyMounted = danmakuOverlay.value !== null;
        if (ensureDanmakuOverlay() === null) return;
        if (!alreadyMounted)
          void loadDanmaku().then((o) => announceDanmaku(o, false));
        return;
      }
      releaseDanmakuOverlay();
    },
    { immediate: true, flush: 'post' },
  );

  // 设置变化（字号/速度等）即时生效
  watch(danmakuSettings, (next) => danmakuOverlay.value?.setSettings(next), {
    deep: true,
  });

  /**
   * 屏蔽词一变就把已取到的那份重过滤（X1/X2 的即时生效路径）。
   * 序列化成键再 watch：`sanitize` 每次都重建数组，直接盯引用会把字号/速度等任何
   * 弹幕设置改动都误当成词表变化，白跑一遍 O(n) 重过滤。
   */
  watch(
    () => JSON.stringify(danmakuSettings.value.blocklist ?? []),
    () => applyBlocklist(),
  );

  /** 智能配色（11-17）：缺省开——老设置里没有这个键 */
  const danmakuAutoContrast = computed(
    () => danmakuSettings.value.autoContrast !== false,
  );

  /** G-C05：节奏带的记账层（数据由下面 useDanmakuContrast 的 onField 递进来） */
  const cutRhythm = useCutRhythm();

  const { blocked: danmakuContrastBlocked } = useDanmakuContrast({
    overlay: danmakuOverlay,
    stage: stageRef,
    enabled: computed(() => danmakuReady.value && danmakuAutoContrast.value),
    native: engineIsNative,
    resizeMode: resizeModeRef,
    // 暂停时画面不会自己变，不必白取帧
    isPlaying: () => deps.playing() || deps.waiting(),
    // G-C05：节奏带蹭这一条取样路（自己再开一条等于给播放加一份过桥抓帧的负担）
    onField: (field) =>
      cutRhythm.sample(field, deps.currentTime(), deps.duration()),
  });

  /**
   * G-C05：镜头节奏带。
   *
   * 原料是智能配色那张亮度场，所以取样路一关就必须连数据一起收掉——留着上一段的格子
   * 给这一集画一张"很平"的节奏，比不画更误导。
   */
  const rhythmBandOn = computed(
    () =>
      danmakuAutoContrast.value && danmakuSettings.value.rhythmBand !== false,
  );
  const rhythmBandData = computed(() =>
    rhythmBandOn.value ? cutRhythm.band.value : null,
  );

  watch(rhythmBandOn, (on) => {
    if (!on) cutRhythm.reset();
  });

  /**
   * X7：进度条弹幕密度带。
   *
   * 只认 `danmakuComments` 这一个真相源：弹幕关掉、本集未命中、被屏蔽词挡掉，这份列表自己
   * 就空了，带子跟着消失——再设一个开关去复刻这些条件，只会多出一处「屏上有弹幕、带上没有」
   * 的裂口。分母取整到秒：引擎每帧都往 store 里 patch 时长，HLS 追加切片时会亚秒级爬行，
   * 不量化就等于让几万条弹幕每帧重数一遍，而带子的分辨率本来就不需要那一层精度。
   */
  const densityBandData = computed(() =>
    densityBandOf(danmakuComments.value, Math.round(deps.duration())),
  );

  // 播放进度驱动弹幕时间轴（store.currentTime 由 timeupdate 事件更新）
  // 用 rAF 合并：多次 currentTime 变化合并为一帧 tick，避免高频 watch 开销
  let danmakuRafId = 0;
  watch(
    () => deps.currentTime(),
    (t) => {
      if (danmakuRafId) return; // 已有 pending rAF，跳过
      danmakuRafId = requestAnimationFrame(() => {
        danmakuRafId = 0;
        danmakuOverlay.value?.tick(t);
      });
    },
  );

  // 切集重新匹配弹幕
  watch(
    () => {
      const identity = identityRef.value;
      return identity ? `${identity.episodeId}|${identity.matchKey}` : null;
    },
    () => {
      // 节奏属于这一集：不换集会拿上一集的格子给这一集画一条假曲线
      cutRhythm.reset();
      if (!danmakuReady.value) return;
      void loadDanmaku().then((outcome) => announceDanmaku(outcome, false));
    },
  );

  /* ---------- B-04：点中弹幕 → 冻结它 + 头顶出操作条 ---------- */

  const danmakuInteractive = computed(
    () =>
      danmakuSettings.value.enabled &&
      danmakuSettings.value.interactive &&
      // P-F：出画时字不在画面上，点中一条去「冻结 + 头顶操作条」等于指着一片空白；
      // 关掉这一路后互动层自己收掉已弹出的操作条，移回画面即恢复
      !danmakuSidecarOpen.value,
  );

  /** 分集桶：互动层与旁听席（P-F）的点赞同读这一个，别在两处各写一遍 `?? 0` */
  const danmakuEpisodeNumber = computed(() => identityRef.value?.episodeNumber ?? null);

  const danmakuPick = useDanmakuPick({
    overlay: danmakuOverlay,
    enabled: danmakuInteractive,
    mediaId: mediaIdRef,
    episodeNumber: danmakuEpisodeNumber,
    seek: (sec) => deps.seek(sec),
    copy: (text) => void copyDanmakuText(text),
  });

  /* ---------- P-F：旁听席（把整批弹幕搬出画面，读右列） ---------- */

  const danmakuLikes = computed<LikeBook>(
    () =>
      danmakuLikeService.countsRef(
        mediaIdRef.value,
        danmakuEpisodeNumber.value ?? 0,
      ).value,
  );

  function toggleDanmakuSidecar(): void {
    const next = !danmakuSidecarOpen.value;
    danmakuSidecarOpen.value = next;
    // 点赞表只在真要读右列时拉：没出画过的集不该多一次 kv 读
    if (next) {
      void danmakuLikeService.loadLikes(
        mediaIdRef.value,
        danmakuEpisodeNumber.value ?? 0,
      );
    }
  }

  function likeDanmakuComment(comment: DanmakuComment): Promise<boolean> {
    return danmakuLikeService.toggleLike(
      mediaIdRef.value,
      danmakuEpisodeNumber.value ?? 0,
      comment,
    );
  }

  // 模板只自动解包顶层 ref，嵌套在对象里的要摊平出来
  const danmakuPicked = danmakuPick.pick;
  const danmakuLiked = danmakuPick.liked;
  const danmakuLikeCount = danmakuPick.likeCount;

  async function copyDanmakuText(text: string): Promise<void> {
    // 非安全上下文里 `navigator.clipboard` 是 undefined：`?.` 会把表达式短路成 undefined
    // 而不抛错，于是报「已复制弹幕」却什么都没写。缺剪贴板要和写入被拒一样退到可见文案。
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      toast.info(text);
      return;
    }
    try {
      await clipboard.writeText(text);
      toast.success('已复制弹幕');
    } catch {
      toast.info(text);
    }
  }

  function onDanmakuLike(): void {
    void danmakuPick.toggleLike();
  }

  /**
   * X1 点按屏蔽：把那条弹幕的完整原文写进屏蔽词表（exact 档）。
   * exact 自包含保证「同文本 0 条上屏」，又不误伤把该文本当子串的其它弹幕（其余条数不变）。
   */
  async function blockDanmakuText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === '') return;
    const rules = [...(danmakuSettings.value.blocklist ?? [])];
    if (rules.some((rule) => rule.mode === 'exact' && rule.text === trimmed)) return;
    rules.push({ text: trimmed, mode: 'exact' });
    await settings.update({ danmaku: { ...danmakuSettings.value, blocklist: rules } });
    toast.success('已屏蔽这条弹幕（可在弹幕设置里解除）');
  }

  function blockPickedDanmaku(): void {
    const comment = danmakuPick.pick.value?.comment;
    if (!comment) return;
    danmakuPick.close();
    void blockDanmakuText(comment.text);
  }

  onBeforeUnmount(() => {
    if (danmakuRafId) {
      cancelAnimationFrame(danmakuRafId);
      danmakuRafId = 0;
    }
    danmakuOverlay.value?.detach();
    danmakuOverlay.value = null;
  });

  return {
    danmakuOpen,
    danmakuStylePanelOpen,
    danmakuSettings,
    danmakuReady,
    danmakuChipReading,
    canIgnoreDanmakuYear,
    danmakuCandidateYears,
    danmakuContrastBlocked,
    rhythmBandData,
    densityBandData,
    danmakuPick,
    danmakuPicked,
    danmakuLiked,
    danmakuLikeCount,
    danmakuSidecarOpen,
    danmakuComments,
    danmakuLikes,
    toggleDanmakuSidecar,
    likeDanmakuComment,
    toggleDanmaku,
    rematchDanmaku,
    rematchDanmakuIgnoringYear,
    rematchDanmakuWithYear,
    importLocalDanmaku,
    onDanmakuLike,
    blockPickedDanmaku,
    copyDanmakuText,
  };
}
