/**
 * B3①／B3③：`usePlaybackSession` 的换线与兜底口径
 *
 * 这批断言钉的是「搬迁前后不许变」的判定，而不是实现细节：
 * 1. 切线只认同集号（AC-31）——目标线路没有这一集就必须原地不动，连路由都不许改；
 * 2. 手动切线失败回滚原线路（AC-55），自动兜底**不回滚**（P0-2 的「来回跳」就是这么来的）；
 * 3. `pendingLineSwitchEpisode` 只在切换期间为真——留了尾巴等于把集号 watcher 永久掐掉；
 * 4. B3③：自动换线的 toast 要说「还剩几条」，且这个数取「候选队列剩余」与「本轮额度剩余」的较小值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref, type Ref } from 'vue';

const h = vi.hoisted(() => ({
  toastInfo: vi.fn(),
  logInfo: vi.fn(),
  detail: {
    item: null as unknown,
    lines: [] as unknown[],
    episodes: [] as unknown[],
  },
  player: {
    error: null as unknown,
    currentTime: 0,
    duration: 0,
    engineKind: null as string | null,
  },
  // 真 store 里 `qualities` 是 ref：桩件跟着用 ref，画质 watcher（W1/W2）才收得到变化
  qualities: null as Ref<string[]> | null,
  // 引擎实际解码的画面高度（单变体清单没有 ladder，这是唯一的实测来源）
  videoHeight: null as number | null,
  playing: null as Ref<boolean> | null,
  recordMeasured: vi.fn(),
  invalidatePlayCache: vi.fn(),
}));

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: h.logInfo, warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ info: h.toastInfo, success: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/stores/libraryStore', () => ({
  useLibraryStore: () => ({
    detail: h.detail,
    loadDetail: vi.fn(async () => true),
    invalidatePlayCache: h.invalidatePlayCache,
  }),
}));
vi.mock('@/stores/playerStore', () => ({
  usePlayerStore: () => ({
    // 非响应式 getter：兜底链只读值，测试自己掌控错误，不触发 `watch(() => player.error)` 重入
    get error() {
      return h.player.error;
    },
    currentTime: h.player.currentTime,
    duration: h.player.duration,
    engineKind: h.player.engineKind,
    patch: (partial: Record<string, unknown>) => {
      if ('error' in partial) h.player.error = partial.error ?? null;
    },
    // 真 store 里 `qualities` 是 ref，桩件跟着用 ref：画质 watcher（W1/W2）要靠它收到变化
    get qualities(): string[] {
      return h.qualities?.value ?? [];
    },
    // 同上：画面高度要到首帧前后才可读，watcher 靠播放态变化再读一次
    get playing(): boolean {
      return h.playing?.value ?? false;
    },
  }),
}));
vi.mock('@/services/lineQualityService', async (importOriginal) => ({
  // `heightOfQualityLabel` 用真实现（纯函数）：桩掉它等于把「哪份文案算读出高度」这段判定删掉
  ...(await importOriginal<typeof import('@/services/lineQualityService')>()),
  lineQualityService: { recordMeasured: h.recordMeasured },
}));
/*
 * 决策链服务只桩掉**有状态的那一半**（窗口与事件缓冲属于 `playTrace.spec.ts` 的口径），
 * `locatorTraceFields` 用真实现——PL-03 批次 E 要断言的正是「报错那一行到底带出了哪些读数」，
 * 桩掉它等于把被测的那段代码删掉。
 */
vi.mock('@/services/playTraceService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/playTraceService')>()),
  playTraceService: { note: vi.fn(), beginAttempt: vi.fn() },
}));
vi.mock('@/services/lineHealthService', () => ({
  lineHealthService: { recordFail: vi.fn(), recordSuccess: vi.fn() },
  lineKey: (sourceId: string, itemId: string, name: string) => `${sourceId}|${itemId}|${name}`,
}));
vi.mock('@/services/playUrlLifetimeService', () => ({
  playUrlLifetimeService: {
    recordStale: vi.fn(),
    entryOf: vi.fn(),
    ttlOf: vi.fn(),
    addressAgeMs: vi.fn(() => 0),
  },
}));
vi.mock('@/services/lineRanking', () => ({
  rankLines: (input: { lines: unknown[] }) => input.lines,
}));
vi.mock('@/services/libraryService', () => ({
  libraryService: { search: vi.fn(async () => ({ items: [] })), getDetail: vi.fn() },
}));
vi.mock('@/services/sourceService', () => ({ sourceService: { list: vi.fn(async () => []) } }));
vi.mock('@/services/healthService', () => ({ healthService: { latencyOf: vi.fn(() => 0) } }));
vi.mock('@/services/sourceBlockState', () => ({ isSourceBlocked: vi.fn(() => false) }));
vi.mock('@/sources/douban/playMatch', () => ({ pickPlayCandidates: vi.fn(() => []) }));
vi.mock('@/sources/mapping/TitleNormalizer', () => ({ parseSeasonNumber: vi.fn(() => 1) }));

import { PLAYER_FAILOVER_MAX_LINES } from '@/shared/constants';
import type { AppErrorShape, Episode, MediaItem, PlayLine } from '@/types';
import { __resetFailoverSession } from '@/player/failoverSession';
import { playTraceService } from '@/services/playTraceService';
import { usePlaybackSession, type PlaybackSessionDeps } from '@/composables/usePlaybackSession';

const ITEM = {
  id: 'M1',
  title: '测试剧',
  year: 2024,
  sourceId: 'S1',
  sourceItemId: 'remote-1',
} as MediaItem;

/** L1 正在播；L4 故意没有第 3 集（P1-1 的拦截点） */
const BASE_LINES = [
  { id: 'L1', name: '线路一' },
  { id: 'L2', name: '线路二' },
  { id: 'L3', name: '线路三' },
  { id: 'L4', name: '线路四' },
] as unknown as PlayLine[];

/** 每条线路 2/3 两集，`L4` 缺第 3 集 */
function buildEpisodes(lines: PlayLine[]): Episode[] {
  const list: Episode[] = [];
  for (const line of lines) {
    for (const number of [2, 3]) {
      if (line.id === 'L4' && number === 3) continue;
      list.push({ id: `${line.id}-e${number}`, number, lineId: line.id } as Episode);
    }
  }
  return list;
}

function err(code: AppErrorShape['code']): AppErrorShape {
  return {
    code,
    message: '起播失败',
    detail: null,
    retryable: true,
    httpStatus: null,
  } as AppErrorShape;
}

interface Harness {
  deps: PlaybackSessionDeps;
  lineId: Ref<string | null>;
  loadError: Ref<string | null>;
  loadErrorShape: Ref<AppErrorShape | null>;
  routerReplace: ReturnType<typeof vi.fn>;
  resolveAndLoad: ReturnType<typeof vi.fn>;
  seeked: number[];
}

function setup(
  opts: { lines?: PlayLine[]; resolve?: () => Promise<boolean>; playback?: unknown } = {},
): Harness {
  const lines = opts.lines ?? BASE_LINES;
  const eps = buildEpisodes(lines);
  h.detail.item = ITEM;
  h.detail.lines = lines;
  h.detail.episodes = eps;
  h.player.error = null;

  const lineId = ref<string | null>('L1');
  const loadError = ref<string | null>(null);
  const loadErrorShape = ref<AppErrorShape | null>(null);
  const routerReplace = vi.fn(async () => undefined);
  const seeked: number[] = [];
  const controller = {
    getState: () => ({ currentTime: 42 }),
    seek: (sec: number) => {
      seeked.push(sec);
    },
    getNativeAttemptedInLastChain: () => false,
    getVideoHeight: () => h.videoHeight,
    // PL-03 批次 E：诊断链要读引擎链，桩件给一条「内置失败后降级原生」的真实形状
    getEngineChain: () => ['video', 'native'],
  };
  const resolveAndLoad = vi.fn(opts.resolve ?? (async () => true));

  const deps = {
    router: { replace: routerReplace },
    mediaId: computed(() => 'M1'),
    episodeIdParam: computed<string | null>(() => 'L1-e3'),
    lineIdParam: computed<string | null>(() => 'L1'),
    localFirst: () => false,
    lineId,
    episodes: computed<Episode[]>(() => eps),
    currentLine: computed<PlayLine | null>(() => lines[0] ?? null),
    currentLineId: computed(() => lineId.value),
    currentEpisode: computed<Episode | null>(() => eps.find((e) => e.id === 'L1-e3') ?? null),
    targetEpisodeNumber: computed(() => 3),
    routeEpisodeNumber: computed(() => 3),
    playback: ref(opts.playback ?? null),
    controller: () => controller,
    loadError,
    loadErrorShape,
    forceNativeEngine: ref(false),
    pageAlive: () => true,
    pageAbort: new AbortController().signal,
    resolveAndLoad,
    armLocalStallRedownload: vi.fn(),
    localStallTaskId: ref<string | null>(null),
  } as unknown as PlaybackSessionDeps;

  return { deps, lineId, loadError, loadErrorShape, routerReplace, resolveAndLoad, seeked };
}

beforeEach(() => {
  h.toastInfo.mockClear();
  h.logInfo.mockClear();
  h.invalidatePlayCache.mockClear();
  h.recordMeasured.mockClear();
  h.qualities = ref<string[]>([]);
  h.videoHeight = null;
  h.playing = ref(false);
  __resetFailoverSession();
});

afterEach(() => {
  __resetFailoverSession();
});

describe('switchLine（AC-31 同集号 / AC-55 手动回滚）', () => {
  it('目标线路没有同一集号时：不改路由、不改线路，只提示保持原线路', async () => {
    const c = setup();
    const session = usePlaybackSession(c.deps);

    await expect(session.switchLine('L4')).resolves.toBe(false);

    expect(c.routerReplace).not.toHaveBeenCalled();
    expect(c.lineId.value).toBe('L1');
    expect(c.resolveAndLoad).not.toHaveBeenCalled();
    expect(h.toastInfo).toHaveBeenCalledWith('线路四 没有第 3 集，已保持原线路');
    expect(session.switchingLine.value).toBe(false);
  });

  it('手动切线失败：线路号与集号都退回原线路并重载一次（AC-55）', async () => {
    let calls = 0;
    const c = setup({
      resolve: async () => {
        calls += 1;
        return calls > 1;
      },
    });
    const session = usePlaybackSession(c.deps);

    await expect(session.switchLine('L2')).resolves.toBe(false);

    expect(c.lineId.value).toBe('L1');
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(2);
    // 回滚靠 lineId + pendingLineSwitchEpisode 复位，不再改路由（集号 watcher 被抑制后由这次重载收尾）
    expect(c.routerReplace).toHaveBeenCalledTimes(1);
    expect(c.routerReplace).toHaveBeenCalledWith(
      expect.objectContaining({ params: { mediaId: 'M1', episodeId: 'L2-e3' } }),
    );
    expect(h.toastInfo).toHaveBeenCalledWith('切换失败，已保持原线路');
    expect(session.pendingLineSwitchEpisode.value).toBeNull();
  });

  it('自动兜底（auto）失败不回滚：线路停在目标线，只加载一次', async () => {
    const c = setup({ resolve: async () => false });
    const session = usePlaybackSession(c.deps);

    await expect(session.switchLine('L2', { auto: true })).resolves.toBe(false);

    expect(c.lineId.value).toBe('L2');
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(1);
    expect(h.toastInfo).not.toHaveBeenCalledWith('切换失败，已保持原线路');
  });

  it('切线成功后续播原位置（P1-4），并把待加载标记收干净', async () => {
    const c = setup();
    const session = usePlaybackSession(c.deps);

    await expect(session.switchLine('L2')).resolves.toBe(true);

    expect(c.seeked).toEqual([42]);
    expect(session.pendingLineSwitchEpisode.value).toBeNull();
    expect(session.switchingLine.value).toBe(false);
  });

  it('切线进行中的第二次调用被闸门挡掉（REV-05 防并发加载）', async () => {
    const c = setup();
    const session = usePlaybackSession(c.deps);

    // switchLine 同步跑到 replaceRoute 才让出：闸门与第一次路由都已经落下
    const first = session.switchLine('L2');
    expect(session.switchingLine.value).toBe(true);
    expect(c.routerReplace).toHaveBeenCalledTimes(1);

    await expect(session.switchLine('L3')).resolves.toBe(false);
    expect(c.routerReplace).toHaveBeenCalledTimes(1);

    await first;
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(1);
    expect(session.switchingLine.value).toBe(false);
  });
});

describe('onSwitchLine / hasSameEpisodeOnOtherLine（P2）', () => {
  it('有多条线路但其它线路都缺当前集：提示均没有该集，不切到缺集线路', async () => {
    const lines = [BASE_LINES[0]!, BASE_LINES[3]!] as unknown as PlayLine[];
    const c = setup({ lines });
    const session = usePlaybackSession(c.deps);

    expect(session.hasSameEpisodeOnOtherLine.value).toBe(false);
    await session.onSwitchLine();

    expect(h.toastInfo).toHaveBeenCalledWith('其他线路均没有第 3 集');
    expect(c.routerReplace).not.toHaveBeenCalled();
    expect(c.lineId.value).toBe('L1');
    expect(session.hasSameEpisodeOnOtherLine.value).toBe(false);
  });

  it('跳过缺当前集的线路，切到真正有这一集的备用线路', async () => {
    const lines = [BASE_LINES[0]!, BASE_LINES[3]!, BASE_LINES[1]!] as unknown as PlayLine[];
    const c = setup({ lines });
    const session = usePlaybackSession(c.deps);

    expect(session.hasSameEpisodeOnOtherLine.value).toBe(true);
    await session.onSwitchLine();

    expect(c.routerReplace).toHaveBeenCalledWith(
      expect.objectContaining({ params: { mediaId: 'M1', episodeId: 'L2-e3' } }),
    );
    expect(c.lineId.value).toBe('L2');
  });

  it('只有一条线路：保留原文案「该内容只有一条线路」', async () => {
    const lines = [BASE_LINES[0]!] as unknown as PlayLine[];
    const c = setup({ lines });
    const session = usePlaybackSession(c.deps);

    expect(session.hasSameEpisodeOnOtherLine.value).toBe(false);
    await session.onSwitchLine();

    expect(h.toastInfo).toHaveBeenCalledWith('该内容只有一条线路');
    expect(c.routerReplace).not.toHaveBeenCalled();
  });
});

/** 只统计换线播报，其它 toast（忙态、换源、回滚提示）不参与断言 */
function switchToasts(): string[] {
  return h.toastInfo.mock.calls
    .map((call) => String(call[0]))
    .filter((text) => text.includes('自动切换到线路'));
}

describe('runFailover 的换线播报（B3③ 剩余条数）', () => {
  /** 打开本轮预算：`noteFailoverLoad` 是唯一的开轮入口，错误按「播放器侧」在位 */
  function openRound(session: ReturnType<typeof usePlaybackSession>): void {
    h.player.error = err('E_NETWORK');
    session.noteFailoverLoad('S1|L1|L1-e3', 'resolveAndLoad');
  }

  it('候选两条时：第一条报「后面还有 1 条」，第二条报「本轮最后一条」', async () => {
    const c = setup({ resolve: async () => false });
    const session = usePlaybackSession(c.deps);
    openRound(session);

    await session.runFailover(err('E_NETWORK'), 'player');

    expect(switchToasts()).toEqual([
      '起播失败，自动切换到线路「线路二」，后面还有 1 条…',
      '起播失败，自动切换到线路「线路三」，这是本轮最后一条…',
    ]);
  });

  it('候选多于额度时：只播 PLAYER_FAILOVER_MAX_LINES 条，且报出的剩余数永不超额度', async () => {
    const many = [
      ...BASE_LINES.slice(0, 3),
      { id: 'L5', name: '线路五' },
      { id: 'L6', name: '线路六' },
      { id: 'L4', name: '线路四' },
    ] as unknown as PlayLine[];
    const c = setup({ lines: many, resolve: async () => false });
    const session = usePlaybackSession(c.deps);
    openRound(session);

    await session.runFailover(err('E_NETWORK'), 'player');

    const reported = switchToasts();
    // 队列 4 条（L4 缺第 3 集压根没进候选），额度 3 条 —— 报 3 条即被卡住
    expect(reported).toHaveLength(PLAYER_FAILOVER_MAX_LINES);
    expect(reported[0]).toBe('起播失败，自动切换到线路「线路二」，后面还有 1 条…');
    expect(reported.slice(1)).toEqual([
      '起播失败，自动切换到线路「线路三」，这是本轮最后一条…',
      '起播失败，自动切换到线路「线路五」，这是本轮最后一条…',
    ]);
    for (const text of reported) {
      const left = Number(/后面还有 (\d+) 条/.exec(text)?.[1] ?? 0);
      expect(left).toBeLessThan(PLAYER_FAILOVER_MAX_LINES);
    }
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(PLAYER_FAILOVER_MAX_LINES);
  });

  /**
   * #55：三条全死那支实测只自动换了 1 条线——本集起播那条线在会话构造时就记进已试集合，
   * 健康度把它顶回队首时，旧写法用 `break` 让整条换链当场中止，剩下的线路一条都不试。
   */
  it('队首是本轮已试过的线路时：跳过它继续试后面的，且候选队列不再数它', async () => {
    let loads = 0;
    const c = setup({
      resolve: async () => {
        loads += 1;
        // attempt1 那次真的起播了：真实 resolveAndLoad 成功即把播放器错误清掉
        if (loads === 1) h.player.error = null;
        return loads === 1;
      },
    });
    const session = usePlaybackSession(c.deps);
    openRound(session);

    await session.runFailover(err('E_NETWORK'), 'player');
    expect(switchToasts()).toEqual([
      '起播失败，自动切换到线路「线路二」，后面还有 1 条…',
    ]);
    expect(c.lineId.value).toBe('L2');

    // 同目标重进（换线引起的路由重建）：沿用上一轮预算，L1 仍在已试集合里
    h.player.error = err('E_NETWORK');
    session.noteFailoverLoad('S1|L2|L2-e3', 'resolveAndLoad');
    h.logInfo.mockClear();
    await session.runFailover(err('E_NETWORK'), 'player');

    expect(h.logInfo).toHaveBeenCalledWith(
      '兜底链：换线候选',
      expect.objectContaining({ candidateNames: ['线路三'] }),
    );
    expect(switchToasts()).toEqual([
      '起播失败，自动切换到线路「线路二」，后面还有 1 条…',
      '起播失败，自动切换到线路「线路三」，这是本轮最后一条…',
    ]);
    expect(c.lineId.value).toBe('L3');
  });

  it('离线时一条都不试（换线/换源都要网络），直接落错误面板', async () => {

    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    try {
      const c = setup({ resolve: async () => false });
      const session = usePlaybackSession(c.deps);
      openRound(session);

      await session.runFailover(err('E_NETWORK'), 'player');

      expect(switchToasts()).toEqual([]);
      expect(c.resolveAndLoad).not.toHaveBeenCalled();
      // 播放器错误已在位，兜底链短路不许把它擦掉
      expect(h.player.error).not.toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'onLine');
    }
  });
});

/**
 * P0-2：地址级失效（401/402/403）先作废缓存重新取址，而不是把同一个坏地址换着引擎撞。
 *
 * 真机现场是密钥 URI 的 `expire` 早过、上游回 401：旧口径只认 402/403，401 既不进刷新支路
 * 也不在 `FAILOVER_ERROR_CODES` 里，于是兜底链直接 return，用户看到的就是一次次同样的报错。
 * 反过来，解析阶段的凭据 401（没登录）不该白烧一轮换线——那条由 `format`/`isLocal` 挡在门外。
 */
describe('runFailover 的地址刷新（P0-2 401）', () => {
  const HLS_PLAYBACK = { isLocal: false, format: 'hls', url: 'https://cdn.example.com/a/index.m3u8' };

  function statusErr(code: AppErrorShape['code'], httpStatus: number): AppErrorShape {
    return { ...err(code), httpStatus };
  }

  function openRound(session: ReturnType<typeof usePlaybackSession>): void {
    h.player.error = statusErr('E_HTTP_401', 401);
    session.noteFailoverLoad('S1|L1|L1-e3', 'resolveAndLoad');
  }

  it.each([
    ['E_HTTP_401', 401],
    ['E_SOURCE_UNAVAILABLE', 402],
    ['E_HTTP_403', 403],
  ] as const)('%s：%i 先刷新当前线路的地址，刷新成功就不换线', async (code, status) => {
    const c = setup({ playback: HLS_PLAYBACK });
    const session = usePlaybackSession(c.deps);
    h.player.error = statusErr(code, status);
    session.noteFailoverLoad('S1|L1|L1-e3', 'resolveAndLoad');

    await session.runFailover(statusErr(code, status), 'player');

    expect(h.invalidatePlayCache).toHaveBeenCalledWith('M1');
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(1);
    expect(h.toastInfo).toHaveBeenCalledWith('播放地址已失效，正在重新获取…');
    expect(switchToasts()).toEqual([]);
  });

  it('401 刷新后仍失败：继续走换线，地址刷新每轮只 claim 一次', async () => {
    const c = setup({
      playback: HLS_PLAYBACK,
      resolve: async () => {
        // 刷新拿回的还是播不开：把错误放回位，链子继续
        h.player.error = statusErr('E_HTTP_401', 401);
        return false;
      },
    });
    const session = usePlaybackSession(c.deps);
    openRound(session);

    await session.runFailover(statusErr('E_HTTP_401', 401), 'player');

    expect(h.invalidatePlayCache).toHaveBeenCalledTimes(1);
    // 一次地址刷新 + 两条换线候选（L2/L3；L1 本轮已试、L4 没有第 3 集），刷新不吞掉后面的兜底
    expect(switchToasts()).toHaveLength(2);
    expect(c.resolveAndLoad).toHaveBeenCalledTimes(3);
  });

  it('非 HLS 的 401 不进这条支路：既不重新取址也不换线（凭据问题换线是白烧）', async () => {
    const c = setup({ playback: { ...HLS_PLAYBACK, format: 'mp4' } });
    const session = usePlaybackSession(c.deps);
    h.player.error = statusErr('E_HTTP_401', 401);
    session.noteFailoverLoad('S1|L1|L1-e3', 'resolveAndLoad');

    await session.runFailover(statusErr('E_HTTP_401', 401), 'player');

    expect(h.invalidatePlayCache).not.toHaveBeenCalled();
    expect(c.resolveAndLoad).not.toHaveBeenCalled();
    expect(switchToasts()).toEqual([]);
  });
});

/**
 * PL-03 批次 E：兜底链那一行也要带上「已经走过哪些引擎」。
 *
 * 换线/换源值不值得再试，取决于失败发生在哪个内核上——原先这行只有 `plan` 与线路名，
 * 事后看导出会把「原生试过又回退」和「压根没碰过原生」读成同一件事。
 */
describe('兜底链事件的引擎链读数', () => {
  it('note 里给出按顺序拼好的 engineChain，供诊断包复盘', async () => {
    const c = setup({ resolve: async () => false });
    const session = usePlaybackSession(c.deps);
    const note = vi.mocked(playTraceService.note);
    note.mockClear();
    h.player.error = err('E_NETWORK');
    session.noteFailoverLoad('S1|L1|L1-e3', 'resolveAndLoad');

    await session.runFailover(err('E_NETWORK'), 'player');

    const failover = note.mock.calls.find((call) => call[0] === 'failover');
    expect(failover?.[2]).toMatchObject({ engineChain: 'video→native' });
  });
});

/**
 * W1／W2：引擎报出的档位与**实际解码的画面高度**都是这条线路的实测证据。
 *
 * 起播路径本来就读得到 `qualities`（hls 的 `level.height`、Exo 的 `Format.height` 都折成
 * `1080p`／`4K` 这类文案），所以这里零额外请求。三条围栏：键用**线路名**（与健康记忆同
 * 口径，`lineId` 写进去永远读不到）、读不出高度的文案不猜、没证据时一份证据都不写。
 *
 * 真机实测（12-24 MuMu）：CMS 源的 m3u8 全是单变体，原生侧 `bitrate > 0` 那道闸门把唯一的
 * 轨丢了，`getQualities()` 恒空——只盯档位列表一条实测都攒不到，所以画面高度也得进证据源。
 */
describe('引擎档位的画质记档（W1/W2）', () => {
  it('起播报出档位即按线路名记实测高度，取列表里最高那档', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.qualities!.value = ['480p', '1080p', '720p'];
    await nextTick();

    expect(h.recordMeasured).toHaveBeenCalledTimes(1);
    expect(h.recordMeasured).toHaveBeenCalledWith('S1', 'remote-1', '线路一', 1080);
  });

  it('4K 文案按 4000 记（与版本侦探同一套换算）', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.qualities!.value = ['4K'];
    await nextTick();

    expect(h.recordMeasured).toHaveBeenCalledWith('S1', 'remote-1', '线路一', 4000);
  });

  it('读不出高度的文案不写证据（「蓝光原盘」不等于某一档）', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.qualities!.value = ['蓝光原盘', '自动'];
    await nextTick();

    expect(h.recordMeasured).not.toHaveBeenCalled();
  });

  it('线路名换了就记到新线路名下，不沿用上一条', async () => {
    const c = setup({ lines: [BASE_LINES[1]!, ...BASE_LINES.slice(0, 1), ...BASE_LINES.slice(2)] });
    usePlaybackSession(c.deps);

    h.qualities!.value = ['720p'];
    await nextTick();

    expect(h.recordMeasured).toHaveBeenCalledWith('S1', 'remote-1', '线路二', 720);
  });

  it('单变体清单没有档位时，引擎画面高度也算实测证据', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.videoHeight = 1080;
    h.playing!.value = true;
    await nextTick();

    expect(h.recordMeasured).toHaveBeenCalledTimes(1);
    expect(h.recordMeasured).toHaveBeenCalledWith('S1', 'remote-1', '线路一', 1080);
  });

  it('档位与画面高度同时可得时取更大者', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.qualities!.value = ['480p'];
    await nextTick();
    h.videoHeight = 2160;
    h.playing!.value = true;
    await nextTick();

    expect(h.recordMeasured).toHaveBeenLastCalledWith('S1', 'remote-1', '线路一', 2160);
  });

  it('首帧前读不到高度就不写，播放态变了再补一次', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.qualities!.value = [];
    await nextTick();
    expect(h.recordMeasured).not.toHaveBeenCalled();

    h.videoHeight = 720;
    h.playing!.value = true;
    await nextTick();
    expect(h.recordMeasured).toHaveBeenCalledWith('S1', 'remote-1', '线路一', 720);
  });

  it('高度为 0 不冒充标清', async () => {
    const c = setup();
    usePlaybackSession(c.deps);

    h.videoHeight = 0;
    h.playing!.value = true;
    await nextTick();

    expect(h.recordMeasured).not.toHaveBeenCalled();
  });
});
