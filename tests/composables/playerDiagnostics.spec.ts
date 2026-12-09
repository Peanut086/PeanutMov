/**
 * B3②：`usePlayerDiagnostics` 的读数、出口与留痕
 *
 * 拆出来之后这块必须自己站得住，所以钉三件事：
 * 1. 隐私口径——诊断包与剪贴板里的地址只留 host，token 跟着包走出去就是凭据泄漏；
 * 2. 三条出口各有不同文案，组装异常不许伪装成「已导出」（用户会以为已经拿到日志）；
 * 3. 引擎换轨必须留痕，且「选定」与「切换」两种措辞不能混——回退到别的内核是最容易被
 *    用户当成"片源坏了"的静默变化。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

const h = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  notes: [] as Array<{ stage: string; text: string; fields: Record<string, unknown> }>,
  readings: [] as Array<Record<string, unknown>>,
  share: vi.fn<(text: string) => Promise<'shared' | 'copied' | 'failed'>>(),
  lifetime: {
    entryOf: vi.fn<(url: string) => unknown>(),
    ttlOf: vi.fn<(url: string) => number | null>(),
    addressAgeMs: vi.fn<(url: string) => number | null>(),
  },
  cacheStats: {
    aggregate: { entries: 7, entryCap: 20, bytes: 3 * 1024 * 1024, byteCap: 8 * 1024 * 1024, evictions: 31 },
    candidate: { entries: 50, entryCap: 50, bytes: 12_345, inflight: 0, evictions: 120 },
    resolvedPlay: { entries: 200, entryCap: 200, bytes: 999, evictions: 480 },
  } as Record<string, Record<string, number>>,
}));

vi.mock('@/composables/useToast', () => ({ useToast: () => h.toast }));
vi.mock('@/services/playTraceService', () => ({
  playTraceService: {
    note: (stage: string, text: string, fields?: Record<string, unknown>) => {
      h.notes.push({ stage, text, fields: fields ?? {} });
    },
    buildReport: (input: { readings: Record<string, unknown> }) => {
      h.readings.push(input.readings);
      return { steps: [], readings: input.readings };
    },
  },
  formatPlayTraceText: (report: unknown) => JSON.stringify(report),
  sharePlayTraceText: (text: string) => h.share(text),
}));
vi.mock('@/services/playUrlLifetimeService', () => ({
  playUrlLifetimeService: h.lifetime,
}));
// HM-03 批次 1 的读数来自媒体库模块态：这里给一份定死的账，断言文案形状而不是现场数据
vi.mock('@/services/libraryService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/libraryService')>()),
  sessionCacheStats: () => h.cacheStats,
}));

import { hostOf, secondsOf, usePlayerDiagnostics } from '@/composables/usePlayerDiagnostics';
import { usePlayerStore } from '@/stores/playerStore';
import type { PlaybackSource } from '@/types';

const URL_WITH_TOKEN = 'https://cdn.example.com:8443/hd/main.m3u8?token=SECRET-ABC&t=1700000000';

function setup(overrides: Partial<Parameters<typeof usePlayerDiagnostics>[0]> = {}) {
  const player = usePlayerStore();
  const deps = {
    playbackOf: () => ({ url: URL_WITH_TOKEN, format: 'hls' }) as unknown as PlaybackSource,
    lineOf: () => ({ name: '线路一' }),
    nativePreferred: () => false,
    danmakuReading: () => '命中 128 条',
    // PL-03 批次 E：默认桩给的是「在线一轮内置引擎跑通」的形状——未嗅探、无能力结论
    controllerOf: () =>
      ({
        getPlayerState: () => 'playing',
        getEngineChain: () => ['video'],
        getCapabilityAssessment: () => null,
      }) as never,
    ...overrides,
  };
  return { player, diag: usePlayerDiagnostics(deps) };
}

beforeEach(() => {
  setActivePinia(createPinia());
  h.toast.success.mockClear();
  h.toast.error.mockClear();
  h.toast.info.mockClear();
  h.notes.length = 0;
  h.readings.length = 0;
  h.share.mockReset();
  h.lifetime.entryOf.mockReset().mockReturnValue(null);
  h.lifetime.ttlOf.mockReset().mockReturnValue(null);
  h.lifetime.addressAgeMs.mockReset().mockReturnValue(null);
  h.cacheStats = {
    aggregate: { entries: 7, entryCap: 20, bytes: 3 * 1024 * 1024, byteCap: 8 * 1024 * 1024, evictions: 31 },
    candidate: { entries: 50, entryCap: 50, bytes: 12_345, inflight: 0, evictions: 120 },
    resolvedPlay: { entries: 200, entryCap: 200, bytes: 999, evictions: 480 },
  };
});

describe('hostOf / secondsOf', () => {
  it('地址只留 host:port，路径与 query 一并丢掉', () => {
    expect(hostOf(URL_WITH_TOKEN)).toBe('cdn.example.com:8443');
  });

  it('解析不了的地址给占位文案而不是抛（直播直链常缺协议）', () => {
    expect(hostOf('not a url')).toBe('无法解析');
    expect(hostOf('')).toBe('无法解析');
  });

  it('毫秒按四舍五入成秒，null 原样传出去（无学习样本 ≠ 0 秒）', () => {
    expect(secondsOf(null)).toBeNull();
    expect(secondsOf(0)).toBe(0);
    expect(secondsOf(1_499)).toBe(1);
    expect(secondsOf(1_500)).toBe(2);
  });
});

describe('exportPlayTrace', () => {
  it('读数里不许出现原始地址或 token', async () => {
    h.share.mockResolvedValue('shared');
    h.lifetime.entryOf.mockReturnValue({ staleSamples: 3, staleAgeMs: 7_500 });
    h.lifetime.ttlOf.mockReturnValue(12_000);
    h.lifetime.addressAgeMs.mockReturnValue(2_400);
    const { diag } = setup();

    await diag.exportPlayTrace();

    const readings = h.readings[0];
    expect(readings['地址']).toBe('cdn.example.com:8443（hls）');
    expect(readings['地址已发出']).toBe('2s');
    expect(readings['该 host 的地址寿命']).toBe('样本 3 次，最短 8s 失效');
    expect(readings['学到的缓存下界']).toBe(12);
    expect(readings['控制器状态']).toBe('playing');
    expect(readings['弹幕']).toBe('命中 128 条');
    // 反证口径：整份读数序列化后仍然搜不到 token 和路径
    expect(JSON.stringify(readings)).not.toContain('SECRET-ABC');
    expect(JSON.stringify(readings)).not.toContain('main.m3u8');
  });

  it('会话缓存读数带「条数/上限 · 字节 · 淘汰数」，但不带缓存键', async () => {
    h.share.mockResolvedValue('shared');
    const { diag } = setup();

    await diag.exportPlayTrace();

    const reading = h.readings[0]['会话缓存'];
    // 顶到上限的三份缓存要在诊断包里一眼看得出来——HM-03 的验收判据靠这几个数
    expect(reading).toBe('聚合 7/20 键 · 3.0MB/8.0MB · 淘汰 31｜候选 50/50 · 淘汰 120｜地址 200/200 · 淘汰 480');
    // 隐私口径：三份缓存的键都是 ASCII `|` 拼出来的（mediaId|lineId|episodeId、片名+年份+季），
    // 读数里出现竖线就说明把键带出了诊断包（文案自己的分隔符是全角｜，不在此列）
    expect(String(reading)).not.toMatch(/\|/);
    expect(String(reading)).not.toContain('demo:');
  });

  it('冷启动没缓存时读数是一串 0，而不是「未取到」', async () => {
    h.share.mockResolvedValue('shared');
    h.cacheStats = {
      aggregate: { entries: 0, entryCap: 20, bytes: 0, byteCap: 8 * 1024 * 1024, evictions: 0 },
      candidate: { entries: 0, entryCap: 50, bytes: 0, inflight: 0, evictions: 0 },
      resolvedPlay: { entries: 0, entryCap: 200, bytes: 0, evictions: 0 },
    };
    const { diag } = setup();

    await diag.exportPlayTrace();

    // 「0 条」与「读不到」是两回事：前者说明上限没咬过，后者说明链路断了
    expect(h.readings[0]['会话缓存']).toBe('聚合 0/20 键 · 0.0MB/8.0MB · 淘汰 0｜候选 0/50 · 淘汰 0｜地址 0/200 · 淘汰 0');
  });

  it('还没起播时读数降级为中文占位，而不是把 null 印给用户', async () => {
    h.share.mockResolvedValue('shared');
    const { diag } = setup({
      playbackOf: () => null,
      lineOf: () => null,
      controllerOf: () => null,
    });

    await diag.exportPlayTrace();

    const readings = h.readings[0];
    expect(readings['引擎']).toBe('未起播');
    expect(readings['地址']).toBe('本轮未取到');
    expect(readings['地址已发出']).toBe('N/A');
    expect(readings['该 host 的地址寿命']).toBe('样本不足，未参与判定');
    expect(readings['控制器状态']).toBeNull();
    expect(readings['线路']).toBeNull();
    expect(readings['原生引擎偏好']).toBe('关');
  });

  it('三条出口各有文案：系统分享 / 退回剪贴板 / 两者都不可用', async () => {
    const { diag } = setup();
    for (const [outcome, assert] of [
      ['shared', () => expect(h.toast.success).toHaveBeenCalledWith('诊断包已生成，可直接发送')],
      ['copied', () => expect(h.toast.success).toHaveBeenCalledWith('诊断包已复制到剪贴板')],
      ['failed', () => expect(h.toast.error).toHaveBeenCalledWith('诊断包生成失败：分享与剪贴板都不可用')],
    ] as Array<[('shared' | 'copied' | 'failed'), () => void]>) {
      h.toast.success.mockClear();
      h.toast.error.mockClear();
      h.share.mockResolvedValue(outcome);
      await diag.exportPlayTrace();
      assert();
    }
  });

  it('导出进行中的第二次点击被闸门吃掉（并发组装会串包）', async () => {
    const box: { resolve: ((v: 'shared') => void) | null } = { resolve: null };
    h.share.mockReturnValue(new Promise<'shared'>((resolve) => { box.resolve = resolve; }));
    const { diag } = setup();

    const first = diag.exportPlayTrace();
    expect(diag.exporting.value).toBe(true);
    await diag.exportPlayTrace();
    expect(h.readings).toHaveLength(1);

    box.resolve?.('shared');
    await first;
    expect(diag.exporting.value).toBe(false);
  });

  it('组装读数是真实故障：报错误文案并把闸门放开', async () => {
    const { playTraceService } = await import('@/services/playTraceService');
    const spy = vi.spyOn(playTraceService, 'buildReport').mockImplementationOnce(() => {
      throw new Error('读数取用炸了');
    });
    const { diag } = setup();

    await diag.exportPlayTrace();

    // 走统一错误模型：裸 Error 归一成 E_UNKNOWN 的可读文案（不透传底层原文/堆栈），
    // 关键是这条路径必须报错误而不是伪装成「已导出」，并且闸门要放开
    expect(h.toast.error).toHaveBeenCalledWith('操作失败，请重试');
    expect(h.toast.success).not.toHaveBeenCalled();
    expect(diag.exporting.value).toBe(false);
    spy.mockRestore();
  });
});

describe('copyError', () => {
  it('没有错误时不动剪贴板也不弹 toast', async () => {
    const write = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    const { diag } = setup();

    await diag.copyError();

    expect(write).not.toHaveBeenCalled();
    expect(h.toast.success).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('复制的是六行字段：错误码 + 原因 + 地址与格式', async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    const { player, diag } = setup();
    player.error = {
      code: 'E_DECODE',
      message: '无法解码',
      detail: null,
      retryable: false,
      httpStatus: 403,
    };

    await diag.copyError();

    expect(write).toHaveBeenCalledWith(
      ['code=E_DECODE', 'message=无法解码', 'detail=', 'http=403', 'format=hls', `url=${URL_WITH_TOKEN}`].join('\n'),
    );
    expect(h.toast.success).toHaveBeenCalledWith('已复制错误信息');
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('剪贴板被拒时把原文弹出来，至少有内容可以手抄', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => { throw new Error('NotAllowedError'); }) },
      configurable: true,
    });
    const { player, diag } = setup();
    player.error = { code: 'E_PARSE', message: '解析失败', detail: null, retryable: true, httpStatus: null };

    await diag.copyError();

    expect(h.toast.info).toHaveBeenCalledWith(expect.stringContaining('code=E_PARSE'));
    expect(h.toast.success).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('剪贴板整个缺失（非安全上下文）时不谎报已复制，仍把原文弹出来', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const { player, diag } = setup();
    player.error = { code: 'E_NETWORK', message: '连接失败', detail: null, retryable: true, httpStatus: null };

    await diag.copyError();

    expect(h.toast.info).toHaveBeenCalledWith(expect.stringContaining('code=E_NETWORK'));
    // 只弹一次：兜底之后必须收手，否则「缺剪贴板」会连着刷两条同样的原文
    expect(h.toast.info).toHaveBeenCalledTimes(1);
    expect(h.toast.success).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, 'clipboard');
  });
});

describe('引擎换轨留痕', () => {
  it('首次落定说「选定」，之后改内核说「切换」，回落 null 不记', async () => {
    const { player, diag } = setup({ nativePreferred: () => true });
    void diag;

    player.engineKind = 'hls';
    await nextTick();
    player.engineKind = 'native';
    await nextTick();
    player.engineKind = null;
    await nextTick();

    expect(h.notes.map((n) => n.text)).toEqual(['引擎选定：hls', '引擎切换：hls → native']);
    expect(h.notes[0].stage).toBe('engine');
    expect(h.notes[1].fields).toEqual({ preferNative: true, host: 'cdn.example.com:8443' });
  });

  it('还没取到地址时 host 记 null，而不是「无法解析」', async () => {
    const { player, diag } = setup({ playbackOf: () => null });
    void diag;

    player.engineKind = 'video';
    await nextTick();

    expect(h.notes[0].fields.host).toBeNull();
  });
});

/**
 * PL-03 批次 E（方案 §5.5 具体修改⑤）：诊断包的「此刻现场」要带上引擎链、容器与能力判定。
 *
 * 断言的是**读数的形状与隐私**：闸门拦下那一轮没有任何引擎，`引擎` 一行会是「未起播」，
 * 只有 `引擎链` 说得出「没创建引擎」而不是「还没查到」；容器与能力同理，未嗅探/未判定必须
 * 有自己的字面量——把它们印成 `null` 或空串，读的人无法区分「没判」与「判了个空」。
 */
describe('批次 E 新增读数（引擎链 / 容器 / 能力判定）', () => {
  it('本地判死那一轮：链是空的，容器带证据强度与冲突，能力带位置', async () => {
    h.share.mockResolvedValue('shared');
    const { diag } = setup({
      playbackOf: () =>
        ({
          url: 'blob:http%3A//localhost/8f31ab',
          format: 'other',
          isLocal: true,
          containerGuess: { container: 'mkv', evidence: 'head', mismatch: 'mp4' },
        }) as unknown as PlaybackSource,
      controllerOf: () =>
        ({
          getPlayerState: () => 'error',
          getEngineChain: () => [],
          getCapabilityAssessment: () => ({
            verdict: 'unplayable',
            reason: 'container_unsupported',
            action: 'remux',
            container: 'mkv',
            evidence: 'head',
            platform: 'web',
          }),
        }) as never,
    });

    await diag.exportPlayTrace();

    const readings = h.readings[0];
    expect(readings['引擎']).toBe('未起播');
    expect(String(readings['引擎链'])).toContain('未创建引擎');
    expect(readings['容器']).toBe('mkv/head（名字侧是 mp4）');
    expect(readings['能力判定']).toBe('unplayable/container_unsupported/web');
    // 隐私口径不变：本地 blob / content 地址与文件名都不许进读数
    expect(JSON.stringify(readings)).not.toContain('blob:');
    expect(JSON.stringify(readings)).not.toContain('content://');
  });

  it('回退过原生再落内置：链按顺序拼出 native→video，与「终点是 video」同时给出', async () => {
    h.share.mockResolvedValue('shared');
    const { player, diag } = setup({
      controllerOf: () =>
        ({
          getPlayerState: () => 'playing',
          getEngineChain: () => ['native', 'video'],
          getCapabilityAssessment: () => null,
        }) as never,
    });
    player.engineKind = 'video';

    await diag.exportPlayTrace();

    const readings = h.readings[0];
    expect(readings['引擎']).toBe('video');
    expect(readings['引擎链']).toBe('native→video');
    // 在线源没有容器结论：这一档说的是「没判」，不是「判成能播」
    expect(readings['容器']).toBe('未嗅探');
    expect(readings['能力判定']).toBe('未判定');
  });

  it('控制器还没创建：三项读数各就各位，不抛也不印 null', async () => {
    h.share.mockResolvedValue('shared');
    const { diag } = setup({ playbackOf: () => null, controllerOf: () => null });

    await diag.exportPlayTrace();

    const readings = h.readings[0];
    expect(String(readings['引擎链'])).toContain('未创建引擎');
    expect(readings['容器']).toBe('未嗅探');
    expect(readings['能力判定']).toBe('未判定');
  });
});
