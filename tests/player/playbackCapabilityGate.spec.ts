/**
 * PL-03 批次 B/D：起播前的容器能力闸门与按位置分档的结论。
 *
 * 断言的是**闸门的两条边界**，不是文案（文案在 `sourceFailure` 侧另有单测）：
 * - `unplayable` 一律在创建引擎之前抛出——没有 `<video>`、没有 `ExoPlayer.prepare`，
 *   用户不等元数据超时就知道结论；
 * - `unknown` 与「未判定」一律照常走链——把「不知道」表现成「不行」是这批要防的第一号错。
 *
 * 另外钉住闸门的位置：它排在 P1-5（离线裸 TS 需要原生引擎）之后，所以「安全模式关了原生」
 * 与「本机没有原生播放器」这两条更准的结论不会被容器结论盖掉。
 *
 * 批次 D 补的是同一批结论的**措辞按位置分档**：网页端不给「换原生播放器」这种本机没有的路，
 * 原生引擎已经失败后的结论不能再说「原生不可用」——错误提示与真实原因一致是 PL-03 的验收项。
 *
 * 批次 E 把这份读数交给诊断包：`getEngineChain()` 在闸门拦下时必须是空数组，原生试过才失败时
 * 必须记着 `native`——否则导出的文本里「预检判死」和「引擎跑过又失败」长得一样。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const h = vi.hoisted(() => {
  type StateCb = (data: { state: string; message?: string; duration?: number; positionMs?: number }) => void;
  const stateListeners = new Set<StateCb>();
  const fakes = {
    prepare: vi.fn(async () => undefined),
    setRect: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    seek: vi.fn(async () => undefined),
    setRate: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setResizeMode: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    progress: vi.fn(async () => ({ positionMs: 0, durationMs: 0, droppedFrames: 0 })),
  };
  return { stateListeners, fakes, android: false };
});

vi.mock('@/native/exoPlayerPlugin', () => ({
  ExoPlayer: {
    ...h.fakes,
    addListener: vi.fn(async (_event: string, cb: (d: { state: string }) => void) => {
      h.stateListeners.add(cb as never);
      return { remove: async () => { h.stateListeners.delete(cb as never); } };
    }),
  },
  exoHeadersOf: (headers: Record<string, string>) =>
    Object.entries(headers).map(([key, value]) => ({ key, value })),
  isExoPlayerAvailable: vi.fn(async () => true),
  getExoPlayerStatus: vi.fn(async () => ({
    available: true,
    supported: true,
    safeMode: false,
    reason: null,
  })),
}));

vi.mock('@/shared/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/platform')>();
  return { ...actual, isAndroid: () => h.android, isNative: () => h.android };
});

import type { PlaybackContainerGuess, PlaybackSource } from '@/types';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import { getExoPlayerStatus } from '@/native/exoPlayerPlugin';
import { guidanceOf } from '@/shared/sourceFailure';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';

const LOCAL_URL = 'blob:pseudo/Movies/x';

function localSource(over: Partial<PlaybackSource> = {}): PlaybackSource {
  return {
    url: LOCAL_URL,
    format: 'other',
    headers: {},
    subtitles: [],
    lineId: 'local',
    quality: null,
    expiresAt: null,
    isLocal: true,
    localScheme: 'blob',
    ...over,
  };
}

function makeOptions(playback: PlaybackSource): PlayerLoadOptions {
  return {
    mediaId: 'media-1',
    episodeId: 'episode-1',
    lineId: 'local',
    title: '本地片',
    posterUrl: null,
    playback,
    startPositionSec: 0,
    totalEpisodes: 1,
    episodes: [{ episodeId: 'episode-1', number: 1, title: '第 1 集' }],
    preferLocal: false,
  };
}

function guess(container: PlaybackContainerGuess['container'], evidence: PlaybackContainerGuess['evidence']): PlaybackContainerGuess {
  return { container, evidence, mismatch: null };
}

function emitState(data: { state: string; duration?: number; positionMs?: number }): void {
  for (const cb of [...h.stateListeners]) cb(data);
}

function mount(ctl: PlayerController): void {
  const el = document.createElement('div');
  document.body.appendChild(el);
  ctl.mount(el);
}

async function settleNative(): Promise<void> {
  await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
  emitState({ state: 'ready', duration: 60000 });
  emitState({ state: 'firstframe', positionMs: 0 });
}

function blockedPayload(): Record<string, unknown> | undefined {
  const hit = vi.mocked(logger.warn).mock.calls.find((call) => call[0] === '播放能力预检：容器层判死，未创建引擎');
  return hit?.[1] as Record<string, unknown> | undefined;
}

describe('PL-03 批次 B/D：容器判死闸门与按位置分档的结论', () => {
  beforeEach(() => {
    h.android = false;
    vi.mocked(getExoPlayerStatus).mockResolvedValue({
      available: true,
      supported: true,
      safeMode: false,
      reason: null,
    });
  });

  afterEach(() => {
    h.stateListeners.clear();
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('头部字节确认的 AVI：引擎都没创建就报错，结论留在控制器上', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const shape = toErrorShape(
      await ctl.load(makeOptions(localSource({ containerGuess: guess('avi', 'head') }))).catch((e: unknown) => e),
    );
    expect(shape.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(shape.retryable).toBe(false);
    expect(String(shape.detail)).toContain('容器=avi');
    expect(String(shape.detail)).toContain('证据=head');
    expect(ctl.getCapabilityAssessment()).toMatchObject({ verdict: 'unplayable', container: 'avi', evidence: 'head' });
    expect(blockedPayload()).toMatchObject({ container: 'avi', evidence: 'head', platform: 'android_native' });
    // 「不创建任何引擎」才是这批的价值：没有内置的等待，也没有原生的 prepare
    expect(document.querySelector('video')).toBeNull();
    expect(h.fakes.prepare).not.toHaveBeenCalled();
    // PL-03 批次 E：诊断链上同样是空的——空链就是「被预检拦下」的形状，事后无需再看日志
    expect(ctl.getEngineChain()).toEqual([]);
    expect(ctl.getCapabilityAssessment()?.platform).toBe('android_native');
    await ctl.destroy();
  });

  it('名字像 AVI 但只有 MIME 证据：算未确定，照常起播', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const loadPromise = ctl.load(makeOptions(localSource({ containerGuess: guess('avi', 'mime') })));
    await settleNative();
    await loadPromise;
    expect(ctl.getCapabilityAssessment()).toMatchObject({
      verdict: 'unknown',
      reason: 'container_unrecognized',
      action: 'try',
    });
    expect(blockedPayload()).toBeUndefined();
    expect(ctl.getEngineKind()).toBe('native');
    await ctl.destroy();
  });

  it('没读过头（未判定）：控制器上是 null，不是「不能播」', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const loadPromise = ctl.load(makeOptions(localSource()));
    await settleNative();
    await loadPromise;
    expect(ctl.getCapabilityAssessment()).toBeNull();
    await ctl.destroy();
  });

  it('原生引擎在跑时裸 TS 是 playable：闸门不拦本机解得开的封装', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const loadPromise = ctl.load(makeOptions(localSource({
      format: 'ts',
      containerGuess: guess('ts', 'head'),
    })));
    await settleNative();
    await loadPromise;
    expect(ctl.getCapabilityAssessment()).toMatchObject({ verdict: 'playable', action: 'play' });
    await ctl.destroy();
  });

  it('纯网页端的裸 TS 说「网页端无法播放」：不给这台设备上不存在的那条出路', async () => {
    vi.mocked(getExoPlayerStatus).mockResolvedValueOnce({
      available: false,
      supported: true,
      safeMode: false,
      reason: null,
    });
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const shape = toErrorShape(
      await ctl.load(makeOptions(localSource({ format: 'ts', containerGuess: guess('ts', 'head') }))).catch((e: unknown) => e),
    );
    // 批次 D：`h.android` 是 false，这里就是浏览器。原先那句「需要原生播放器」在网页端
    // 是一条走不通的路（没有原生可换），措辞必须换成同位置的容器结论 + 可执行的出路。
    expect(shape.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(shape.message).toBe('裸 TS 流在网页端无法播放，可在 Android 端播放，或转封装为 MP4');
    expect(shape.reason).toBe('container_unsupported');
    expect(shape.retryable).toBe(false);
    expect(blockedPayload()).toBeUndefined();
    expect(document.querySelector('video')).toBeNull();
    await ctl.destroy();
  });

  it('Android 的 WebView 里裸 TS 仍由 P1-5 先说「需要原生播放器」：那条路在这台设备上存在', async () => {
    h.android = true;
    vi.mocked(getExoPlayerStatus).mockResolvedValueOnce({
      available: false,
      supported: true,
      safeMode: false,
      reason: null,
    });
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const shape = toErrorShape(
      await ctl.load(makeOptions(localSource({ format: 'ts', containerGuess: guess('ts', 'head') }))).catch((e: unknown) => e),
    );
    expect(shape.message).toBe('该离线文件需要原生播放器，当前不可用');
    expect(shape.reason).toBe('player_capability');
    // 闸门排在 P1-5 之后：更准的那条结论不会被容器结论盖掉
    expect(blockedPayload()).toBeUndefined();
    await ctl.destroy();
  });

  it('原生引擎试过才失败：结论说「原生播放器没能打开」，不再假称原生不可用', async () => {
    h.android = true;
    h.fakes.prepare.mockRejectedValueOnce(new Error('UnrecognizedInputFormatException: content://'));
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    // content:// 是 localOnly 的另一条腿：WebView 没有 content access 配置，回退必然白等
    const outcome = ctl.load(makeOptions(localSource({ localScheme: 'content' }))).catch((e: unknown) => e);
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
    const shape = toErrorShape(await outcome);
    expect(shape.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(shape.reason).toBe('player_capability');
    // 能走到这里说明原生**已经跑过并失败了**，「当前不可用」是假结论
    expect(shape.message).toBe('原生播放器没能打开这个文件，网页内核也读不到它');
    expect(String(shape.detail)).toContain('content://');
    // PL-03 批次 E：链上记着原生确实走过一步——这句结论只有在链非空时才站得住
    expect(ctl.getEngineChain()).toEqual(['native']);
    expect(document.querySelector('video')).toBeNull();
    await ctl.destroy();
  });

  /*
   * PL-03 批次 C 真机补档（2026-12-08，HONOR NTH-AN00）：把已索引的 SAF 文档改名后点播放，
   * 原生抛 `IllegalArgumentException` + `java.io.FileNotFoundException: Missing file for …`。
   * 旧口径把它当成「本机解不开这一层封装」，再被 detail 里的 Java 异常名接管成「源侧执行异常，
   * 建议换源」——而真实原因是文件不在了，出路是回片库重扫目录或重新授权。
   * 错误提示与真实原因一致是本批验收项，这条钉住归属。
   */
  it('原生明细说「文件读不到」：归本地可用性档，不说成播不了', async () => {
    h.android = true;
    h.fakes.prepare.mockRejectedValueOnce(
      new Error(
        `Source error
code=ERROR_CODE_IO_UNSPECIFIED | cause=UnexpectedLoaderException: Unexpected IllegalArgumentException: Failed to determine if primary:Movies/PeanutIM/PL03/E08.mp4 is child of primary:Movies/PeanutIM/PL03: java.io.FileNotFoundException: Missing file for primary:Movies/PeanutIM/PL03/E08.mp4`,
      ),
    );
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const outcome = ctl.load(makeOptions(localSource({ localScheme: 'content' }))).catch((e: unknown) => e);
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
    const shape = toErrorShape(await outcome);
    expect(shape.code).toBe('E_FILE_MOVED');
    expect(shape.message).toBe('文件已移动或改名，请重新扫描该目录');
    // 明细被 NativeEngine 截到 200 字符，`FileNotFoundException` 已在截断之后——判定不依赖它
    expect(String(shape.detail)).toContain('Failed to determine if');
    expect(guidanceOf(shape, { local: true }).kind).toBe('local_unavailable');
    // 文件都没了，重试没有意义：可重试性来自错误码表，不在这里放宽
    expect(shape.retryable).toBe(false);
    await ctl.destroy();
  });

  it('安全模式档：结论还是「安全模式已关闭原生播放器」', async () => {
    vi.mocked(getExoPlayerStatus).mockResolvedValueOnce({
      available: false,
      supported: false,
      safeMode: true,
      reason: 'safe_mode',
    });
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const shape = toErrorShape(
      await ctl.load(makeOptions(localSource({ format: 'ts', containerGuess: guess('ts', 'head') }))).catch((e: unknown) => e),
    );
    expect(shape.code).toBe('E_INVALID_STATE');
    expect(shape.message).toBe('安全模式已关闭原生播放器');
    await ctl.destroy();
  });

  it('Android 的 WebView 档位给出「换原生」的说法，而不是网页端的转封装', async () => {
    h.android = true;
    vi.mocked(getExoPlayerStatus).mockResolvedValueOnce({
      available: false,
      supported: true,
      safeMode: false,
      reason: null,
    });
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const shape = toErrorShape(
      await ctl.load(makeOptions(localSource({ containerGuess: guess('flv', 'head') }))).catch((e: unknown) => e),
    );
    expect(shape.code).toBe('E_UNSUPPORTED_FORMAT');
    // FLV 不在「老容器」名单里，WebView 档位说的是换内核
    expect(shape.message).toContain('FLV');
    expect(shape.message).toContain('原生播放器');
    expect(blockedPayload()).toMatchObject({ container: 'flv', platform: 'android_webview' });
    expect(document.querySelector('video')).toBeNull();
    await ctl.destroy();
  });
});
