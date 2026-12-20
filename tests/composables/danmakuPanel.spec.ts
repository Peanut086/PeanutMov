/**
 * B3 第二批①：`useDanmakuPanel` 搬出来的那几条口径
 *
 * 弹幕整段从 `PlayerView.vue` 迁出后，视图只剩装配点，所以「搬迁前后不许变」的判定要自己站得住：
 * 1. **可用性闸门**三条件缺一不可（开关 + 本集身份 + 详情加载完）——少了第三条，详情页还没答
 *    上来顶栏就先念「未找到」；
 * 2. **顶栏读数与提示语同源于 `DANMAKU_CHIP_MISS` / `DANMAKU_MISS_GUIDANCE`**（用例直接引用真词表，
 *    并钉住「面板拿到的就是那张表」），且「开」不等于「命中」——还不知道结果时不许猜条数；
 * 3. **同一集只跑一条链路**（P0-①-3 的挂载竞态：身份与画面同一拍到位时两条 watch 都会发起，
 *    对正在限流的源等于白烧一倍请求），换集才允许开新链；
 * 4. **自动路径一次挂载只说一次，手动路径每次都答**；
 * 5. 弹弹play 的时间轴偏移只叠在渲染数据上，缓存里仍是原始时间。
 *
 * 渲染层 / 取样路 / 互动层整体打桩：这里核的是面板自身的判定与链路编排，不碰 canvas 与抓帧。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({
  overlays: [] as Array<{
    attached: number;
    detached: number;
    cleared: number;
    loadedTimes: number[][];
    prunedTimes: number[][];
    pushedSettings: Array<Record<string, unknown>>;
  }>,
  match: vi.fn(),
  rematch: vi.fn(),
  importLocalXml: vi.fn(),
  update: vi.fn(),
  pauseAutoHide: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastAction: vi.fn(),
  /** 互动层拿到的入参：用来验面板把 `seek` 与互动闸门接对了线 */
  pickInput: null as Record<string, unknown> | null,
  /** 点中状态与收起动作：X1 点按屏蔽要靠它构造现场并验操作条收起 */
  pick: null as { value: unknown } | null,
  closePick: vi.fn(),
  state: { settings: {} as Record<string, unknown> },
}));

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    info: stub.toastInfo,
    success: stub.toastSuccess,
    error: stub.toastError,
    action: stub.toastAction,
  }),
}));
vi.mock('@/stores/settingsStore', async () => {
  const { reactive } = await import('vue');
  const state = reactive({ settings: { danmaku: DEFAULT_SETTINGS() } as Record<string, unknown> });
  stub.state = state;
  return { useSettingsStore: () => ({ settings: state.settings, update: stub.update }) };
});
/**
 * 只替「发请求」那几条链：词表必须继续用真模块那一份，否则「读数与提示语同源」这两条
 * 断言就在拿桩里的副本自证，面板里换成第二套措辞也照样绿。
 */
vi.mock('@/services/danmakuService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/danmakuService')>();
  return {
    ...actual,
    DANMAKU_MISS_GUIDANCE: actual.DANMAKU_MISS_GUIDANCE,
    DANMAKU_CHIP_MISS: actual.DANMAKU_CHIP_MISS,
    danmakuService: {
      match: stub.match,
      rematch: stub.rematch,
      importLocalXml: stub.importLocalXml,
      dedupe: (comments: unknown[]) => comments,
    },
  };
});
vi.mock('@/player/DanmakuOverlay', () => {
  class FakeOverlay {
    attached = 0;
    detached = 0;
    cleared = 0;
    loadedTimes: number[][] = [];
    /** prune 后余下的条目时间（X1/X2 收窄走 prune，不整批重载） */
    prunedTimes: number[][] = [];
    pushedSettings: Array<Record<string, unknown>> = [];
    private kept: unknown[] = [];

    constructor() {
      stub.overlays.push(this);
    }

    attach(): void {
      this.attached += 1;
    }

    detach(): void {
      this.detached += 1;
    }

    load(comments: unknown[]): void {
      this.kept = [...comments];
      this.loadedTimes.push(comments.map((c) => (c as { time: number }).time));
    }

    prune(keep: (comment: unknown) => boolean): void {
      this.kept = this.kept.filter(keep);
      this.prunedTimes.push(this.kept.map((c) => (c as { time: number }).time));
    }

    clear(): void {
      this.kept = [];
      this.cleared += 1;
    }

    setSettings(next: Record<string, unknown>): void {
      this.pushedSettings.push(next);
    }

    tick(): void {}
  }
  return { DanmakuOverlay: FakeOverlay };
});
vi.mock('@/composables/useDanmakuContrast', async () => {
  const { ref } = await import('vue');
  return { useDanmakuContrast: () => ({ blocked: ref(null) }) };
});
vi.mock('@/composables/useDanmakuPick', async () => {
  const { ref } = await import('vue');
  return {
    useDanmakuPick: (input: Record<string, unknown>) => {
      stub.pickInput = input;
      const pick = ref<unknown>(null);
      stub.pick = pick;
      return {
        pick,
        liked: ref(false),
        likeCount: ref(0),
        tapAt: () => false,
        toggleLike: vi.fn(async () => true),
        locate: vi.fn(),
        copyText: vi.fn(),
        close: stub.closePick,
      };
    },
  };
});
vi.mock('@/services/playTraceService', () => ({
  playTraceService: { note: vi.fn(), beginAttempt: vi.fn() },
}));

import { DANMAKU_CHIP_MISS, DANMAKU_MISS_GUIDANCE } from '@/services/danmakuService';
import { useDanmakuPanel, type DanmakuPanel } from '@/composables/useDanmakuPanel';
import type { DanmakuPlaybackIdentity } from '@/player/danmakuIdentity';
import type {
  DanmakuMatchResult,
  DanmakuMissReason,
} from '@/services/danmakuService';
import type { DanmakuComment } from '@/types';

const EP1: DanmakuPlaybackIdentity = {
  episodeId: 'E1',
  episodeNumber: 1,
  title: '测试剧',
  year: 2024,
  matchKey: '测试剧|2024|1',
};
const EP2: DanmakuPlaybackIdentity = {
  ...EP1,
  episodeId: 'E2',
  episodeNumber: 2,
  matchKey: '测试剧|2024|2',
};

/** 与生产缺省值同形（面板那条兜底分支的形状也顺带钉住） */
function DEFAULT_SETTINGS(): Record<string, unknown> {
  return {
    enabled: true,
    fontSize: 16,
    opacity: 0.8,
    speed: 1,
    areaPercent: 50,
    merge: true,
    safeBottomPercent: 15,
    bold: false,
    strokeStyle: 'shadow',
    density: 'normal',
    filterTop: false,
    filterBottom: false,
    interactive: true,
    autoContrast: true,
    blocklist: [],
  };
}

function comments(count: number): DanmakuComment[] {
  return Array.from({ length: count }, (_, i) => ({
    time: i,
    text: `#${i}`,
    color: 16777215,
    mode: 'scroll',
  })) as unknown as DanmakuComment[];
}

function hit(count: number, offsetSec = 0, yearRelaxed = false): DanmakuMatchResult {
  return {
    match: {
      provider: 'dandanplay',
      matchedTitle: '测试剧',
      offsetSec,
      comments: comments(count),
    },
    via: 'provider',
    missReason: null,
    attempts: [],
    ...(yearRelaxed ? { yearRelaxed: true } : {}),
  };
}

function miss(reason: DanmakuMissReason, candidateYears?: number[]): DanmakuMatchResult {
  return {
    match: null,
    via: null,
    missReason: reason,
    attempts: [],
    ...(candidateYears !== undefined ? { candidateYears } : {}),
  };
}

const firstOverlay = () => stub.overlays[0];

/** 挂载那一拍的 watch 是同步发出请求的，等一拍就够；念提示要等完整条 promise 链 */
async function oneTick(): Promise<void> {
  await nextTick();
}

/** 走完 immediate 挂载 watch（flush: post）与在途 promise 的 then 链 */
async function settled(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
  await nextTick();
}

/** 只统计念某句结局的 toast，「正在重新匹配…」这类进度提示不参与断言 */
function toastTimes(text: string): number {
  return stub.toastInfo.mock.calls.filter((call) => call[0] === text).length;
}

interface Harness {
  panel: DanmakuPanel;
  source: {
    identity: Ref<DanmakuPlaybackIdentity | null>;
    stage: Ref<HTMLElement | null>;
    pageLoading: Ref<boolean>;
  };
  seek: ReturnType<typeof vi.fn>;
  unmount: () => void;
}

/**
 * 每例结束后必须真的卸载：设置 store 是共享的响应式对象，留着上一例的面板会继续跟着
 * 下一例的设置写入重挂渲染层，`match` 调用数就成了跨例串味的假数。
 */
const mounted: ReturnType<typeof mount>[] = [];

/** 弹幕链路的桩行为要在挂载之前摆好：挂载那一拍的 watch 是同步发出请求的 */
function setup(
  fetcher: () => Promise<DanmakuMatchResult>,
  opts: {
    enabled?: boolean;
    interactive?: boolean;
    pageLoading?: boolean;
    /** 本集身份与画面区域都还没到位（用来复现挂载竞态） */
    pending?: boolean;
    /** 屏蔽词表（X1/X2）：缺省空表 = 不拦 */
    blocklist?: Array<{ text: string; mode: 'exact' | 'contains' }>;
  } = {},
): Harness {
  stub.state.settings.danmaku = {
    ...DEFAULT_SETTINGS(),
    enabled: opts.enabled ?? true,
    interactive: opts.interactive ?? true,
    blocklist: opts.blocklist ?? [],
  };
  stub.match.mockImplementation(fetcher);
  const seek = vi.fn();
  const source = {
    identity: ref<DanmakuPlaybackIdentity | null>(opts.pending ? null : EP1),
    stage: ref<HTMLElement | null>(opts.pending ? null : document.createElement('div')),
    pageLoading: ref(opts.pageLoading ?? false),
  };
  let panel!: DanmakuPanel;
  const wrapper = mount(
    defineComponent({
      setup() {
        panel = useDanmakuPanel({
          identity: () => source.identity.value,
          pageLoading: () => source.pageLoading.value,
          stageOf: () => source.stage.value,
          currentTime: () => 0,
          duration: () => 1200,
          playing: () => true,
          waiting: () => false,
          rate: () => 1,
          engineIsNative: () => false,
          resizeMode: () => 'contain',
          mediaId: () => 'M1',
          titleOf: () => '测试剧',
          seek,
          pauseAutoHide: stub.pauseAutoHide,
        });
        return () => h('div');
      },
    }),
  );
  mounted.push(wrapper);
  return {
    panel,
    source,
    seek,
    unmount: () => wrapper.unmount(),
  };
}

/** 只取渲染层拿到的时间（`load` 是唯一入口），用来区分「缓存里的原始时间」与「画布上的时间」 */
function loadedTimes(): number[][] {
  return stub.overlays.map((overlay) => overlay.loadedTimes).flat();
}

beforeEach(() => {
  stub.overlays.length = 0;
  stub.pickInput = null;
  stub.pick = null;
  stub.closePick.mockReset();
  stub.match.mockReset();
  stub.rematch.mockReset();
  stub.importLocalXml.mockReset();
  stub.pauseAutoHide.mockReset();
  stub.toastInfo.mockReset();
  stub.toastSuccess.mockReset();
  stub.toastError.mockReset();
  stub.toastAction.mockReset();
  // `mockReset` 连实现一起清掉了，写设置的这条要每例重新装上
  stub.update.mockReset();
  stub.update.mockImplementation(async (patch: Record<string, unknown>) => {
    Object.assign(stub.state.settings, patch);
  });
});

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.useRealTimers();
});

describe('useDanmakuPanel · 可用性闸门', () => {
  it('详情还在加载时不发请求，读数停在「开」而不是猜条数', async () => {
    const { source, panel } = setup(async () => hit(2), { pageLoading: true });
    await oneTick();
    expect(stub.match).not.toHaveBeenCalled();
    expect(panel.danmakuReady.value).toBe(false);
    expect(panel.danmakuChipReading.value).toBe('开');

    source.pageLoading.value = false;
    await settled();
    expect(panel.danmakuReady.value).toBe(true);
    expect(stub.match).toHaveBeenCalledTimes(1);
    expect(panel.danmakuChipReading.value).toBe('2 条');
  });

  it('关掉总开关：不发请求、不挂渲染层，读数直接是「关」', async () => {
    const { panel } = setup(async () => hit(2), { enabled: false });
    await oneTick();
    expect(stub.match).not.toHaveBeenCalled();
    expect(stub.overlays).toHaveLength(0);
    expect(panel.danmakuChipReading.value).toBe('关');
  });

  it('画面区域还没出现时读数不许报条数（挂不上就是没显示）', async () => {
    const { source, panel } = setup(async () => hit(6), { pending: true });
    source.identity.value = EP1;
    await settled();
    expect(panel.danmakuChipReading.value).toBe('没挂上');
    expect(stub.toastInfo).toHaveBeenCalledWith('画面还没就绪，重进本集后弹幕才会显示', 2800);
  });
});

describe('useDanmakuPanel · 读数与提示语同源', () => {
  it('面板用的就是服务里那张词表，不是拆出来时抄的副本', async () => {
    const real = await vi.importActual<typeof import('@/services/danmakuService')>(
      '@/services/danmakuService',
    );
    expect(DANMAKU_CHIP_MISS).toBe(real.DANMAKU_CHIP_MISS);
    expect(DANMAKU_MISS_GUIDANCE).toBe(real.DANMAKU_MISS_GUIDANCE);
  });

  it('命中念条数，未命中念词表里的短读数', async () => {
    const a = setup(async () => hit(12));
    await settled();
    expect(a.panel.danmakuChipReading.value).toBe('12 条');
    a.unmount();

    const b = setup(async () => miss('below_threshold'));
    await settled();
    expect(b.panel.danmakuChipReading.value).toBe(DANMAKU_CHIP_MISS.below_threshold);
  });

  it('门槛拦下的未命中只念词表那句，不弹按钮', async () => {
    const { panel } = setup(async () => miss('below_threshold'));
    await settled();
    expect(toastTimes(DANMAKU_MISS_GUIDANCE.below_threshold.text)).toBe(1);
    expect(stub.toastAction).not.toHaveBeenCalled();
    expect(panel.danmakuChipReading.value).toBe(DANMAKU_CHIP_MISS.below_threshold);
  });

  it('「本机没有可用源」才带按钮，点开设置抽屉顺带让控制条停止自动隐藏', async () => {
    const { panel } = setup(async () => miss('all_unavailable'));
    await settled();
    expect(stub.toastAction).toHaveBeenCalledTimes(1);
    const [text, options] = stub.toastAction.mock.calls[0] as [
      string,
      { label: string; onClick: () => void },
    ];
    expect(text).toBe(
      `${DANMAKU_MISS_GUIDANCE.all_unavailable.text}，可在这里配置聚合弹幕源或导入本地 XML`,
    );
    expect(options.label).toBe('弹幕设置');

    stub.pauseAutoHide.mockClear();
    options.onClick();
    await nextTick();
    expect(panel.danmakuOpen.value).toBe(true);
    expect(stub.pauseAutoHide).toHaveBeenCalledTimes(1);
  });
});

describe('useDanmakuPanel · 同一集只跑一条链路', () => {
  it('身份与画面同一拍到位也只发一次请求（P0-①-3 的挂载竞态）', async () => {
    const { source } = setup(async () => hit(1), { pending: true });
    await oneTick();
    expect(stub.match).not.toHaveBeenCalled();

    source.identity.value = EP1;
    source.stage.value = document.createElement('div');
    await nextTick();
    // 挂载那条 watch 与切集那条 watch 同一批到货，只允许留下一条在途链路
    expect(stub.match).toHaveBeenCalledTimes(1);
    await settled();
  });

  it('画面区域事后被换掉不再重拉一次（渲染层已挂上，重复拉就是白烧一条链）', async () => {
    const { source } = setup(async () => hit(8));
    await settled();
    expect(stub.match).toHaveBeenCalledTimes(1);

    source.stage.value = document.createElement('div');
    await settled();
    // `alreadyMounted` 这一支守的就是这里：watcher 跟着 stageRef 又跑了一跳，
    // 但渲染层早在上一跳就挂好了，拉取只该发生在「从无到有」那一拍
    expect(stub.match).toHaveBeenCalledTimes(1);
    expect(stub.overlays).toHaveLength(1);
  });

  it('换集开新链，且上一集的迟到结果不顶着这一集的读数', async () => {
    let resolveEp1!: (v: DanmakuMatchResult) => void;
    const { source, panel } = setup(
      () => new Promise<DanmakuMatchResult>((r) => (resolveEp1 = r)),
    );
    await oneTick();
    expect(stub.match).toHaveBeenCalledTimes(1);

    source.identity.value = EP2;
    stub.match.mockResolvedValue(hit(4));
    await nextTick();
    expect(stub.match).toHaveBeenCalledTimes(2);

    resolveEp1(hit(9));
    await settled();
    // 9 条是上一集的结局，读数必须停在当前这一集
    expect(panel.danmakuChipReading.value).toBe('4 条');
  });

  it('没加载完之前读数收回「开」，上一集的条数不许顶着这一集', async () => {
    let resolveEp1!: (v: DanmakuMatchResult) => void;
    const { source, panel } = setup(
      () => new Promise<DanmakuMatchResult>((r) => (resolveEp1 = r)),
    );
    await oneTick();
    resolveEp1(hit(2096));
    await settled();
    expect(panel.danmakuChipReading.value).toBe('2096 条');

    source.identity.value = EP2;
    stub.match.mockImplementation(() => new Promise<DanmakuMatchResult>(() => undefined));
    await nextTick();
    expect(panel.danmakuChipReading.value).toBe('开');
  });
});

describe('useDanmakuPanel · 自动路径不刷屏，手动路径每次都答', () => {
  it('一次挂载只自动念一次，换集不再刷；手动重匹配必给回应', async () => {
    const text = DANMAKU_MISS_GUIDANCE.below_threshold.text;
    const { source, panel } = setup(async () => miss('below_threshold'));
    await settled();
    expect(toastTimes(text)).toBe(1);

    source.identity.value = EP2;
    await settled();
    expect(toastTimes(text)).toBe(1);

    stub.rematch.mockResolvedValue(miss('below_threshold'));
    await panel.rematchDanmaku();
    expect(toastTimes(text)).toBe(2);
  });

  it('「各源都没有」才允许忽略年份重匹配（别把串片当成年份写错）', async () => {
    const { source, panel } = setup(async () => miss('no_result'));
    await settled();
    expect(panel.canIgnoreDanmakuYear.value).toBe(true);

    source.identity.value = EP2;
    stub.match.mockResolvedValue(miss('timeout'));
    await settled();
    expect(panel.canIgnoreDanmakuYear.value).toBe(false);
  });

  it('源异常也留痕：念「出错了」而不是静默，顶栏读数同步', async () => {
    const { panel } = setup(async () => {
      throw new Error('provider down');
    });
    await settled();
    expect(stub.toastInfo).toHaveBeenCalledWith('弹幕加载出错了，可在弹幕设置里重试', 2800);
    expect(panel.danmakuChipReading.value).toBe('出错');
  });
});

describe('useDanmakuPanel · 年份放宽与按年份重试', () => {
  const RELAX_HINT = '源站年份与本机不同，已自动放宽年份匹配了弹幕';

  it('自动放宽命中只披露一次，手动重匹配每次都答', async () => {
    const { source, panel } = setup(async () => hit(6, 0, true));
    await settled();
    expect(toastTimes(RELAX_HINT)).toBe(1);

    source.identity.value = EP2;
    await settled();
    expect(toastTimes(RELAX_HINT)).toBe(1);

    stub.rematch.mockResolvedValue(hit(6, 0, true));
    await panel.rematchDanmaku();
    expect(toastTimes(RELAX_HINT)).toBe(2);
  });

  it('普通命中不念年份披露', async () => {
    setup(async () => hit(3));
    await settled();
    expect(toastTimes(RELAX_HINT)).toBe(0);
  });

  it('年份被拦也允许忽略年份，候选年份交给按年份重试', async () => {
    const { panel } = setup(async () => miss('year_blocked', [2019, 2024]));
    await settled();
    expect(panel.canIgnoreDanmakuYear.value).toBe(true);
    expect(panel.danmakuCandidateYears.value).toEqual([2019, 2024]);

    stub.rematch.mockResolvedValue(hit(5));
    await panel.rematchDanmakuWithYear(2024);
    expect(stub.toastInfo).toHaveBeenCalledWith('正在按 2024 年重新匹配本集弹幕…', 1600);
    expect(stub.rematch).toHaveBeenCalledWith('测试剧', 2024, 1, { overrideYear: 2024 });
    expect(panel.danmakuChipReading.value).toBe('5 条');
  });

  it('命中后候选年份清空', async () => {
    const { panel } = setup(async () => hit(2));
    await settled();
    expect(panel.danmakuCandidateYears.value).toEqual([]);
  });
});

describe('useDanmakuPanel · 开关、重匹配与本地导入', () => {
  it('关掉弹幕清画面；再打开重拉一次并念出条数', async () => {
    const { panel } = setup(async () => hit(3));
    await settled();
    expect(stub.match).toHaveBeenCalledTimes(1);

    await panel.toggleDanmaku();
    expect(
      (stub.update.mock.calls[0][0] as { danmaku: { enabled: boolean } }).danmaku.enabled,
    ).toBe(false);
    expect(stub.toastInfo).toHaveBeenCalledWith('弹幕已关闭');
    // 画面收走有两条路（面板自己 clear / 就绪度掉下来的 watch detach），谁先到都行，
    // 钉的是「关掉之后这一集画面上不再飘字」
    expect(firstOverlay().cleared + firstOverlay().detached).toBeGreaterThan(0);

    stub.match.mockClear();
    await panel.toggleDanmaku();
    expect(stub.match).toHaveBeenCalledTimes(1);
    expect(stub.toastInfo).toHaveBeenCalledWith('弹幕已开启（3 条）', 1800);
  });

  it('忽略年份重匹配走 rematch，弹幕本来关着会先打开', async () => {
    const { panel } = setup(async () => hit(7), { enabled: false });
    await oneTick();
    expect(stub.overlays).toHaveLength(0);

    stub.rematch.mockResolvedValue(hit(7));
    await panel.rematchDanmakuIgnoringYear();
    expect(stub.update).toHaveBeenCalled();
    expect(stub.rematch).toHaveBeenCalledWith('测试剧', 2024, 1, { ignoreYear: true });
    expect(panel.danmakuChipReading.value).toBe('7 条');
  });

  it('普通重匹配走清缓存那条链，且不许用成对副的年份忽略', async () => {
    const { panel } = setup(async () => hit(4));
    await settled();
    stub.rematch.mockResolvedValue(hit(9));
    await panel.rematchDanmaku();
    expect(stub.rematch).toHaveBeenCalledWith('测试剧', 2024, 1);
    expect(panel.danmakuChipReading.value).toBe('9 条');
  });

  it('导入空文件只说明原因、不重拉；有结果才作废在途链路重载', async () => {
    const { panel } = setup(async () => hit(5));
    await settled();
    stub.match.mockClear();

    stub.importLocalXml.mockResolvedValue(0);
    await panel.importLocalDanmaku(new File(['x'], 'a.xml'));
    expect(stub.toastInfo).toHaveBeenCalledWith(
      '这个文件没有解析出弹幕（需要 B 站格式 xml）',
      2800,
    );
    expect(stub.match).not.toHaveBeenCalled();

    stub.importLocalXml.mockResolvedValue(5);
    await panel.importLocalDanmaku(new File(['y'], 'b.xml'));
    expect(stub.match).toHaveBeenCalledTimes(1);
    expect(stub.toastInfo).toHaveBeenCalledWith('已导入本地弹幕 5 条', 1800);
    expect(panel.danmakuChipReading.value).toBe('5 条');
  });

  it('读文件失败只报一句，不把异常抛给播放链路', async () => {
    const { panel } = setup(async () => hit(5));
    await settled();
    stub.importLocalXml.mockRejectedValue(new Error('读不了'));
    await panel.importLocalDanmaku(new File(['x'], 'a.xml'));
    expect(stub.toastInfo).toHaveBeenCalledWith('本地弹幕文件读取失败', 2400);
    expect(stub.match).toHaveBeenCalledTimes(1);
  });

  it('弹幕关着时导入会先打开再重拉，用户至少看得见结果', async () => {
    const { panel } = setup(async () => hit(8), { enabled: false });
    await oneTick();
    stub.match.mockClear();
    stub.importLocalXml.mockResolvedValue(8);
    await panel.importLocalDanmaku(new File(['z'], 'c.xml'));
    expect(stub.update).toHaveBeenCalled();
    // 关掉时导入会连跑两条链（与拆前 PlayerView 逐行一致，不是提取引入的）：settings.update 让
    // danmakuReady 变真 → 挂载 watcher 自己拉一次；importLocalDanmaku 末尾再显式重拉一次。
    // 后者是有意为之（要看到刚写进缓存的 xml），前者是它的副产物——同一集多烧一次请求。
    expect(stub.match).toHaveBeenCalledTimes(2);
    expect(panel.danmakuChipReading.value).toBe('8 条');
  });

  it('弹弹play 的时间轴偏移只叠在渲染数据上（缓存仍是原始时间）', async () => {
    setup(async () => hit(2, 5));
    await flushPromises();
    expect(loadedTimes()).toEqual([[5, 6]]);
  });

  it('设置改动即时推给渲染层，不必重进本集', async () => {
    setup(async () => hit(2));
    await settled();
    stub.state.settings.danmaku = { ...DEFAULT_SETTINGS(), fontSize: 22 };
    await nextTick();
    expect(firstOverlay().pushedSettings.at(-1)?.fontSize).toBe(22);
  });
});

describe('useDanmakuPanel · 与视图的接缝', () => {
  it('互动层拿到的是面板转发的 seek，且互动闸门跟着设置', async () => {
    const { panel, seek } = setup(async () => hit(1));
    await settled();
    const input = stub.pickInput as {
      enabled: { value: boolean };
      seek: (sec: number) => void;
    };
    expect(input.enabled.value).toBe(true);
    input.seek(12);
    expect(seek).toHaveBeenCalledWith(12);
    expect(panel.danmakuPick.locate).toBeTypeOf('function');
  });

  it('关掉互动开关后不再吃单击', async () => {
    setup(async () => hit(1), { interactive: false });
    await settled();
    const input = stub.pickInput as { enabled: { value: boolean } };
    expect(input.enabled.value).toBe(false);
  });

  it('卸载时断开渲染层，不让它继续跟着播放时钟跑', async () => {
    const { unmount } = setup(async () => hit(2));
    await settled();
    expect(firstOverlay().detached).toBe(0);
    unmount();
    expect(firstOverlay().detached).toBe(1);
  });
});

/** 文本互相包含的三条：exact 与 contains 两档的差别只有靠它们才分得开 */
const overlapping: DanmakuComment[] = [
  { time: 0, text: '#1', color: 16777215, mode: 'scroll' },
  { time: 1, text: '#11', color: 16777215, mode: 'scroll' },
  { time: 2, text: 'x#1x', color: 16777215, mode: 'scroll' },
] as unknown as DanmakuComment[];

function hitList(list: DanmakuComment[]): DanmakuMatchResult {
  return {
    match: {
      provider: 'dandanplay',
      matchedTitle: '测试剧',
      offsetSec: 0,
      comments: list,
    },
    via: 'provider',
    missReason: null,
    attempts: [],
  };
}

describe('useDanmakuPanel · 屏蔽词（X1/X2）', () => {
  it('空表逐条一致：过滤前后输出与现行为完全相同（回归口径）', async () => {
    const { panel } = setup(async () => hit(5));
    await settled();
    expect(loadedTimes()).toEqual([[0, 1, 2, 3, 4]]);
    expect(panel.danmakuComments.value).toHaveLength(5);
    expect(panel.danmakuChipReading.value).toBe('5 条');
  });

  it('contains 档子串过滤在喂渲染层之前：含词 0 条上屏，顶栏条数跟着掉', async () => {
    const { panel } = setup(async () => hit(5), {
      blocklist: [{ text: '#1', mode: 'contains' }],
    });
    await settled();
    expect(loadedTimes()).toEqual([[0, 2, 3, 4]]);
    expect(panel.danmakuChipReading.value).toBe('4 条');
  });

  it('exact 档只拦整条相同：同文本 0 条上屏，把该文本当子串的弹幕一条不动', async () => {
    const { panel } = setup(async () => hitList(overlapping), {
      blocklist: [{ text: '#1', mode: 'exact' }],
    });
    await settled();
    expect(panel.danmakuComments.value.map((c) => c.text)).toEqual(['#11', 'x#1x']);
    expect(loadedTimes()).toEqual([[1, 2]]);
  });

  it('contains 档子串连坐：同样三条全拦（与 exact 档的差别就在这）', async () => {
    const { panel } = setup(async () => hitList(overlapping), {
      blocklist: [{ text: '#1', mode: 'contains' }],
    });
    await settled();
    expect(panel.danmakuComments.value).toEqual([]);
  });

  it('X1 点按屏蔽：完整原文进 exact 档、操作条收起；同文本即刻 0 条在列、其余条数不变', async () => {
    const { panel } = setup(async () => hit(5));
    await settled();
    expect(loadedTimes()).toEqual([[0, 1, 2, 3, 4]]);

    stub.pick!.value = {
      comment: { time: 1, text: '#1', color: 16777215, mode: 'scroll' },
      rect: { left: 0, top: 0, width: 10, height: 10 },
    };
    panel.blockPickedDanmaku();
    await settled();

    expect(stub.closePick).toHaveBeenCalled();
    expect(stub.update).toHaveBeenCalledWith({
      danmaku: expect.objectContaining({ blocklist: [{ text: '#1', mode: 'exact' }] }),
    });
    // 收窄走 prune 不整批重载：其余 4 条一条不动
    expect(firstOverlay().prunedTimes[0]).toEqual([0, 2, 3, 4]);
    expect(firstOverlay().loadedTimes).toHaveLength(1);
    expect(panel.danmakuComments.value.map((c) => c.text)).toEqual(['#0', '#2', '#3', '#4']);
    expect(panel.danmakuChipReading.value).toBe('4 条');
    expect(stub.toastSuccess).toHaveBeenCalledWith('已屏蔽这条弹幕（可在弹幕设置里解除）');
  });

  it('取消屏蔽恢复：词表一放宽，被拦的条目整批重灌回来', async () => {
    const { panel } = setup(async () => hit(5), {
      blocklist: [{ text: '#1', mode: 'exact' }],
    });
    await settled();
    expect(loadedTimes()).toEqual([[0, 2, 3, 4]]);

    stub.state.settings.danmaku = {
      ...(stub.state.settings.danmaku as Record<string, unknown>),
      blocklist: [],
    };
    await oneTick();
    expect(loadedTimes()).toEqual([
      [0, 2, 3, 4],
      [0, 1, 2, 3, 4],
    ]);
    expect(panel.danmakuComments.value).toHaveLength(5);
    expect(panel.danmakuChipReading.value).toBe('5 条');
  });

  it('同文本整条屏蔽是幂等的：再点一次不写第二条，也不再折腾画面', async () => {
    const { panel } = setup(async () => hit(5));
    await settled();
    stub.pick!.value = {
      comment: { time: 1, text: '#1', color: 16777215, mode: 'scroll' },
      rect: { left: 0, top: 0, width: 10, height: 10 },
    };
    panel.blockPickedDanmaku();
    await settled();
    const updates = stub.update.mock.calls.length;

    stub.pick!.value = {
      comment: { time: 1, text: '#1', color: 16777215, mode: 'scroll' },
      rect: { left: 0, top: 0, width: 10, height: 10 },
    };
    panel.blockPickedDanmaku();
    await settled();
    expect(stub.update.mock.calls.length).toBe(updates);
  });
});

/**
 * X7：进度条弹幕密度带只认 `danmakuComments` 这一个真相源。
 *
 * 钉的是「带子念的数与画面上飘的字永远同一份」——所以三条链路都从渲染层那份列表走：
 * 命中、屏蔽词收紧、整批关弹幕。任何一处需要面板自己再判一次开关，就说明又多了一个真相源。
 * （夹具时长 1200s、弹幕落在第 0~19 秒，60 格每格 20s，因此全部计入第 0 格。）
 */
describe('useDanmakuPanel · 弹幕密度带与画面同源（X7）', () => {
  it('命中即出带子：条数就是渲染层那一份，峰值落在夹具那一格', async () => {
    const { panel } = setup(async () => hit(20));
    await settled();

    const band = panel.densityBandData.value;
    expect(band).not.toBeNull();
    expect(band!.counts.reduce((a, b) => a + b, 0)).toBe(20);
    expect(band!.topBin).toBe(0);
    expect(band!.peaks).toEqual([0]);
  });

  it('未命中不给带子（空带子会被读成「这片没人发弹幕」）', async () => {
    const { panel } = setup(async () => miss('no_result'));
    await settled();
    expect(panel.danmakuChipReading.value).not.toBe('0 条');
    expect(panel.densityBandData.value).toBeNull();
  });

  it('条数太少也不给：门槛住在算法层，面板不重复一套阈值', async () => {
    const { panel } = setup(async () => hit(6));
    await settled();
    expect(panel.danmakuComments.value).toHaveLength(6);
    expect(panel.densityBandData.value).toBeNull();
  });

  it('屏蔽词拦掉几条，带子就少几条：画面与带子不会各说一套', async () => {
    const { panel } = setup(async () => hit(20), {
      blocklist: [{ text: '#5', mode: 'exact' }],
    });
    await settled();

    const band = panel.densityBandData.value;
    expect(panel.danmakuComments.value).toHaveLength(19);
    expect(band!.counts.reduce((a, b) => a + b, 0)).toBe(19);
  });

  it('关掉弹幕带子一起收：不另设开关去复刻这些条件', async () => {
    const { panel } = setup(async () => hit(20));
    await settled();
    expect(panel.densityBandData.value).not.toBeNull();

    await panel.toggleDanmaku();
    expect(panel.danmakuComments.value).toEqual([]);
    expect(panel.densityBandData.value).toBeNull();
  });
});

/**
 * A6：`navigator.clipboard?.writeText` 的 `?.` 在非安全上下文里会把整条表达式短路成
 * undefined 而不是抛错——于是 `catch` 不触发，面板照旧弹「已复制弹幕」，用户粘贴出来是空的。
 * 三例把「有剪贴板 / 写入被拒 / 根本没有剪贴板」分开钉住，防止后来者把守卫当成冗余删掉。
 */
describe('useDanmakuPanel · 复制弹幕不把没复制说成已复制（A6）', () => {
  const TEXT = '这条弹幕要能被复制';

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('剪贴板可用：写入原文并报成功', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { panel } = setup(async () => hit(1));
    await settled();

    await panel.copyDanmakuText(TEXT);

    expect(writeText).toHaveBeenCalledWith(TEXT);
    expect(stub.toastSuccess).toHaveBeenCalledWith('已复制弹幕');
    expect(stub.toastInfo).not.toHaveBeenCalledWith(TEXT);
  });

  it('写入被拒：退成把原文念出来的可见文案，不报成功', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) },
      configurable: true,
    });
    const { panel } = setup(async () => hit(1));
    await settled();

    await panel.copyDanmakuText(TEXT);

    expect(stub.toastSuccess).not.toHaveBeenCalled();
    expect(stub.toastInfo).toHaveBeenCalledWith(TEXT);
  });

  it('非安全上下文没有剪贴板：同样退成可见文案，而不是短路成 undefined 后谎报成功', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const { panel } = setup(async () => hit(1));
    await settled();

    await panel.copyDanmakuText(TEXT);

    expect(stub.toastSuccess).not.toHaveBeenCalled();
    expect(stub.toastInfo).toHaveBeenCalledWith(TEXT);
  });
});
