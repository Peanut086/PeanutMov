/**
 * PL-04 批次 B：销毁链的隔离性、幂等性与跨代交接
 *
 * 三条真机可复现的风险，本文件逐条锁住：
 * 1. **串行尾巴**：改造前 `destroy()` 的尾巴是一条 `a(); b(); c();` 链，任一步抛错，后面的
 *    字幕/全屏/方向/DOM 摘除全部跳过——回收没做但 Promise 已经 resolve，没人知道。
 *    现在每一步单独捕获，所以断言的是「前面炸了后面还在」。
 * 2. **重复销毁**：卸载钩子与下一代实例的交接都会碰 `destroy()`，双拆会二次落盘进度。
 * 3. **跨代重叠**：换源/换线整页重建时，旧页只把销毁发出去（Vue 不等异步钩子），新页立刻起引擎，
 *    两代引擎并存。现在新引擎挂载前先等上一代那条链（有上限）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PlaybackSource } from '@/types';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';
import { getExoPlayerStatus } from '@/native/exoPlayerPlugin';

const h = vi.hoisted(() => {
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
  return { fakes };
});

vi.mock('@/native/exoPlayerPlugin', () => ({
  ExoPlayer: {
    ...h.fakes,
    addListener: vi.fn(async () => ({ remove: async () => {} })),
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

/** 只取测试需要的私有面：销毁链的每一步都在这几个对象上 */
interface Internals {
  engine: { destroy: () => void | Promise<void> } | null;
  subtitles: { clear: () => void };
  fullscreen: { destroy: () => void };
  orientation: { destroy: () => void };
  progress: {
    stop: () => void;
    flush: () => Promise<void>;
    dispose: () => void;
    update: (currentTime: number, duration: number) => void;
    tick: () => Promise<void>;
  };
  /** save 回调要求 load 过（options 非空）才落 onProgress；进度用例直接注入 */
  options: PlayerLoadOptions | null;
  listeners: Map<string, unknown>;
  destroyed: boolean;
}

function internals(ctl: PlayerController): Internals {
  return ctl as unknown as Internals;
}

function makeSource(url = 'https://a.com/video.mp4'): PlaybackSource {
  return {
    url,
    format: 'mp4',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: null,
    expiresAt: null,
    isLocal: false,
  };
}

function makeOptions(preferNative = false): PlayerLoadOptions {
  return {
    mediaId: 'media-1',
    episodeId: 'episode-1',
    lineId: 'line-1',
    title: '测试影片',
    posterUrl: null,
    playback: makeSource(),
    startPositionSec: 0,
    totalEpisodes: 1,
    episodes: [{ episodeId: 'episode-1', number: 1, title: '第 1 集' }],
    preferLocal: false,
    preferNativeEngine: preferNative,
  };
}

function mount(ctl: PlayerController): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  ctl.mount(el);
  return el;
}

/** 装一个假引擎进控制器，销毁链就会走它 */
function withFakeEngine(ctl: PlayerController, destroy: () => void | Promise<void> = () => {}) {
  const engine = { destroy: vi.fn(destroy) };
  internals(ctl).engine = engine as never;
  return engine;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  vi.mocked(getExoPlayerStatus).mockClear();
  vi.mocked(getExoPlayerStatus).mockResolvedValue({
    available: true,
    supported: true,
    safeMode: false,
    reason: null,
  });
  h.fakes.prepare.mockClear();
});

describe('销毁链的单项隔离', () => {
  it('字幕释放抛错：全屏/方向/DOM/监听仍全部回收，destroy 不抛', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const host = mount(ctl);
    const engine = withFakeEngine(ctl);
    const inner = internals(ctl);
    const fullscreen = vi.spyOn(inner.fullscreen, 'destroy');
    const orientation = vi.spyOn(inner.orientation, 'destroy');
    vi.spyOn(inner.subtitles, 'clear').mockImplementation(() => {
      throw new Error('字幕层炸了');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(ctl.destroy()).resolves.toBeUndefined();

    expect(engine.destroy).toHaveBeenCalledTimes(1);
    expect(fullscreen).toHaveBeenCalledTimes(1);
    expect(orientation).toHaveBeenCalledTimes(1);
    expect(host.children.length).toBe(0); // videoHost 已摘
    expect(inner.listeners.size).toBe(0);
    warn.mockRestore();
  });

  it('引擎 destroy 抛错：不影响后续回收，也不向上抛', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const host = mount(ctl);
    withFakeEngine(ctl, () => {
      throw new Error('原生释放失败');
    });
    const inner = internals(ctl);
    const subtitles = vi.spyOn(inner.subtitles, 'clear');
    const fullscreen = vi.spyOn(inner.fullscreen, 'destroy');

    await expect(ctl.destroy()).resolves.toBeUndefined();

    expect(subtitles).toHaveBeenCalledTimes(1);
    expect(fullscreen).toHaveBeenCalledTimes(1);
    expect(host.children.length).toBe(0);
  });

  it('进度落盘抛错：progress.dispose 与后续回收照做（真机那次的形状）', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const inner = internals(ctl);
    const dispose = vi.spyOn(inner.progress, 'dispose');
    const recognizerDestroy = vi.fn();
    (ctl as unknown as { recognizer: { destroy: () => void } | null }).recognizer = {
      destroy: recognizerDestroy,
    };
    vi.spyOn(inner.progress, 'flush').mockRejectedValue(new Error('IndexedDB blocked'));

    await expect(ctl.destroy()).resolves.toBeUndefined();

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(recognizerDestroy).toHaveBeenCalledTimes(1);
  });

  it('DOM 摘除抛错：监听器仍清空，状态回到 idle', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const host = mount(ctl);
    const inner = internals(ctl);
    const realParent = host.removeChild.bind(host);
    vi.spyOn(host, 'removeChild').mockImplementation(() => {
      realParent(host.children[0] as Node);
      throw new Error('宿主被改过');
    });
    const fullscreen = vi.spyOn(inner.fullscreen, 'destroy');

    await expect(ctl.destroy()).resolves.toBeUndefined();
    expect(fullscreen).toHaveBeenCalledTimes(1);
    expect(ctl.getPlayerState()).toBe('idle');
  });
});

describe('卸载前的新鲜进度读取（captureFreshProgress）', () => {
  /**
   * 真机 MuMu 2026-12-10 定案的形状：原生引擎进度靠 1s 轮询进 reporter，
   * 卸载 flush 用轮询缓存值与最近一次 5s 采样判重（差 <0.5s）被吞，
   * 离开瞬间的位置最多丢 ~2s。销毁链第一步必须从引擎读一次真实位置。
   */
  it('引擎报新鲜位置：flush 写下离开瞬间的位置，判重吞不掉', async () => {
    const onProgress = vi.fn((_snapshot: { positionSec: number }) => {});
    const ctl = new PlayerController({ onProgress });
    mount(ctl);
    const engine = {
      destroy: vi.fn(),
      readProgress: vi.fn(async () => ({ currentTime: 6.5, duration: 14.16 })),
    };
    internals(ctl).engine = engine as never;
    const inner = internals(ctl);
    // 5s 采样已把轮询缓存值 4.8 写进 lastSnapshot
    inner.options = makeOptions();
    inner.progress.update(4.8, 14.16);
    await inner.progress.tick();
    expect(onProgress).toHaveBeenCalledTimes(1);

    await ctl.destroy();

    expect(engine.readProgress).toHaveBeenCalledTimes(1);
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress.mock.calls[1]?.[0]?.positionSec).toBe(6.5);
  });

  it('新鲜位置与最近采样差 <0.5s：判重仍生效，不双写', async () => {
    const onProgress = vi.fn(() => {});
    const ctl = new PlayerController({ onProgress });
    mount(ctl);
    internals(ctl).engine = {
      destroy: vi.fn(),
      readProgress: vi.fn(async () => ({ currentTime: 5.1, duration: 14.16 })),
    } as never;
    const inner = internals(ctl);
    inner.options = makeOptions();
    inner.progress.update(4.8, 14.16);
    await inner.progress.tick();

    await ctl.destroy();

    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it('readProgress 卡死：300ms 上限放弃，销毁链照常走完', async () => {
    vi.useFakeTimers();
    const onProgress = vi.fn(() => {});
    const ctl = new PlayerController({ onProgress });
    mount(ctl);
    const engine = {
      destroy: vi.fn(),
      readProgress: vi.fn(() => new Promise<null>(() => {})),
    };
    internals(ctl).engine = engine as never;

    const pending = ctl.destroy();
    await vi.advanceTimersByTimeAsync(300);
    await pending;

    expect(engine.destroy).toHaveBeenCalledTimes(1);
  });

  it('引擎没有 readProgress（Web 引擎/测试假件）：直接按缓存值落库', async () => {
    const onProgress = vi.fn(() => {});
    const ctl = new PlayerController({ onProgress });
    mount(ctl);
    withFakeEngine(ctl);
    const inner = internals(ctl);
    inner.options = makeOptions();
    inner.progress.update(4.8, 14.16);
    await inner.progress.tick();

    await expect(ctl.destroy()).resolves.toBeUndefined();
    expect(onProgress).toHaveBeenCalledTimes(1);
  });
});

describe('销毁的幂等与可等待', () => {
  it('destroy 两次只释放一次，且不再重跑回收', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const engine = withFakeEngine(ctl);
    const inner = internals(ctl);
    const dispose = vi.spyOn(inner.progress, 'dispose');
    const subtitles = vi.spyOn(inner.subtitles, 'clear');

    await Promise.all([ctl.destroy(), ctl.destroy(), ctl.destroy()]);

    expect(engine.destroy).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(subtitles).toHaveBeenCalledTimes(1);
    // 交接方拿到的是同一条已落地的链，不会每次拿到新的等待对象
    expect(ctl.whenDestroyed()).toBe(ctl.whenDestroyed());
  });

  it('whenDestroyed 在未销毁时立即 resolve，销毁后给出同一条已落地的链', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    await expect(ctl.whenDestroyed()).resolves.toBeUndefined();

    const destroy = ctl.destroy();
    let settled = false;
    const watcher = ctl.whenDestroyed().then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    await destroy;
    await watcher;
    expect(settled).toBe(true);
  });

  it('销毁闸门先立：destroy 一经调用，未 await 也立刻拒绝新的加载', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    const pending = ctl.destroy();
    expect(internals(ctl).destroyed).toBe(true);
    await expect(ctl.load(makeOptions())).rejects.toThrow();
    await pending;
  });
});

describe('跨代引擎交接（priorRelease）', () => {
  it('上一代还没释放完，就不起新引擎', async () => {
    let releasePrior: (() => void) | null = null;
    const prior = new Promise<void>((resolve) => {
      releasePrior = resolve;
    });
    const ctl = new PlayerController({ onProgress: () => {}, priorRelease: () => prior });
    mount(ctl);

    // 引擎起不来，load 会停在等元数据；本用例只关心中间那段闸门，不等它结算
    void ctl.load(makeOptions(true)).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.fakes.prepare).not.toHaveBeenCalled();
    expect(vi.mocked(getExoPlayerStatus)).not.toHaveBeenCalled(); // 连引擎选择都还没开始

    releasePrior!();
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
    await ctl.destroy();
  });

  it('priorRelease 不注入时零开销：引擎选择照常立刻发生', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    mount(ctl);
    void ctl.load(makeOptions(true)).catch(() => undefined);
    await vi.waitFor(() => expect(vi.mocked(getExoPlayerStatus)).toHaveBeenCalled());
    await ctl.destroy();
  });

  it('上一代卡住不放行：到上限（1s）自己走，不把新片拖黑', async () => {
    vi.useFakeTimers();
    const ctl = new PlayerController({
      onProgress: () => {},
      // 永不落地的销毁链，模拟原生 release 卡死
      priorRelease: () => new Promise<void>(() => {}),
    });
    mount(ctl);
    void ctl.load(makeOptions(true)).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
    vi.useRealTimers();
    await ctl.destroy();
  });
});
