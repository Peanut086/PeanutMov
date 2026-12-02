/**
 * B3 第三批③：`usePlayerPip` 搬出来的画中画双通道状态机
 *
 * 拆出来必须自己站得住的五条：
 * 1. **通道判定只有一处**：原生走控制器插件（无事件桥，只能轮询），WebView 走 `pipService`
 *    （有 enter/exit/listen）；引擎切换要重新判定，且重入前必须拆掉上一轮监听与轮询；
 * 2. **进入小窗收起控制条、退出还回来**：原生用 `setControlsVisible`（唯一真相），Web 用
 *    ref 直写——两条路的口径不同是原样搬过来的，不许在拆的时候顺手统一；
 * 3. **Android 没有主动退出原生 PiP 的 API**：已激活时再按只能提示用户操作小窗，不能假装退出；
 * 4. **小窗里必须继续播**：原生 PiP 会让 WebView 收到 hidden 并挂「回前台续播」，一旦发现
 *    「PiP 中 + 被后台暂停」立即恢复；
 * 5. **生命周期只有一处配对**：`visibilitychange`、appState 订阅、轮询、listen 与离开页面时
 *    主动退出 Web PiP（原生随 Activity 结束）都在同一对钩子里，漏一条就留下常驻 1.5s 定时器
 *    或残留浮窗。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({
  info: vi.fn(),
  isSupported: vi.fn(async () => true),
  enter: vi.fn(async () => undefined),
  exit: vi.fn(async () => undefined),
  listen: vi.fn(),
  appStateCb: null as ((state: string) => void) | null,
  appDetach: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ info: stub.info, success: vi.fn(), error: vi.fn(), action: vi.fn() }),
}));
vi.mock('@/native/pipService', async () => {
  const { ref } = await import('vue');
  return {
    // 视图里另有 `pipAspectRatio` 之类的消费方，本用例只关心这四个动作
    pipSupportedRef: ref(true),
    pipService: {
      isSupported: stub.isSupported,
      enter: stub.enter,
      exit: stub.exit,
      listen: stub.listen,
    },
  };
});
vi.mock('@/native/appLifecycle', () => ({
  onAppStateChange: vi.fn((cb: (state: string) => void) => {
    stub.appStateCb = cb;
    return stub.appDetach;
  }),
}));

import { usePlayerPip, type PlayerPip } from '@/composables/usePlayerPip';
import type { PlayerController } from '@/player/PlayerController';
import { usePlayerStore } from '@/stores/playerStore';

interface PipHandlers {
  onEnter: () => void;
  onLeave: () => void;
  onError: () => void;
}

interface CtlStub {
  isNativePipSupported: ReturnType<typeof vi.fn>;
  isNativePipActive: ReturnType<typeof vi.fn>;
  enterNativePip: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
}

interface Harness {
  pip: PlayerPip;
  ctl: CtlStub;
  cleanup: ReturnType<typeof vi.fn>;
  handlers: () => PipHandlers;
  controlsVisible: Ref<boolean>;
  backgroundPaused: Ref<boolean>;
  resumeFromBackground: ReturnType<typeof vi.fn>;
  setControlsVisible: ReturnType<typeof vi.fn>;
  pipAutoEnter: Ref<boolean>;
  unmount: () => void;
}

const mounted: ReturnType<typeof mount>[] = [];
/** 与 `usePlayerPip` 内的轮询间隔保持一致（改一处不改另一处就该在这里红） */
const POLL_MS = 1500;

function makeCtl(opts: { nativeProbeFails?: boolean }): CtlStub {
  return {
    isNativePipSupported: vi.fn(async () => {
      if (opts.nativeProbeFails) throw new Error('no pip');
      return true;
    }),
    isNativePipActive: vi.fn(async () => false),
    enterNativePip: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
  };
}

function setup(opts: { native?: boolean; nativeProbeFails?: boolean } = {}): Harness {
  const ctl = makeCtl({ nativeProbeFails: opts.nativeProbeFails });
  const cleanup = vi.fn();
  let captured: PipHandlers | null = null;
  stub.listen.mockImplementation((h: PipHandlers) => {
    captured = h;
    return cleanup;
  });
  const controlsVisible = ref(true);
  const backgroundPaused = ref(false);
  const resumeFromBackground = vi.fn();
  const setControlsVisible = vi.fn((v: boolean) => {
    controlsVisible.value = v;
  });
  const pipAutoEnter = ref(false);
  let pip!: PlayerPip;
  const wrapper = mount(
    defineComponent({
      setup() {
        // 引擎在挂载前就位：`initPip` 只在 onMounted 里跑一次，通道判定才不会被 watch 干扰
        usePlayerStore().engineKind = opts.native ? 'native' : 'video';
        pip = usePlayerPip({
          controller: () => ctl as unknown as PlayerController,
          controlsVisible,
          setControlsVisible,
          backgroundPaused,
          resumeFromBackground,
          pipAutoEnter: () => pipAutoEnter.value,
        });
        return () => h('div');
      },
    }),
  );
  mounted.push(wrapper);
  return {
    pip,
    ctl,
    cleanup,
    handlers: () => captured as PipHandlers,
    controlsVisible,
    backgroundPaused,
    resumeFromBackground,
    setControlsVisible,
    pipAutoEnter,
    unmount: () => wrapper.unmount(),
  };
}

/**
 * 起播时 `initPip` 在 `onMounted` 里异步探测，用例必须先让这一轮落定；
 * 引擎切换由 `watch(player.engineKind)` 触发，所以设值也要放在挂载之后。
 */
async function settled(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  stub.info.mockReset();
  stub.isSupported.mockReset();
  stub.isSupported.mockResolvedValue(true);
  stub.enter.mockReset();
  stub.enter.mockResolvedValue(undefined);
  stub.exit.mockReset();
  stub.exit.mockResolvedValue(undefined);
  stub.listen.mockReset();
  stub.appDetach.mockReset();
  stub.appStateCb = null;
  setVisibility('visible');
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.unmount();
  vi.useRealTimers();
});

describe('usePlayerPip · 通道判定', () => {
  it('原生引擎向控制器探测能力，不注册 Web 监听', async () => {
    const h = setup({ native: true });
    await settled();
    expect(h.pip.pipNative.value).toBe(true);
    expect(h.pip.pipSupported.value).toBe(true);
    expect(stub.listen).not.toHaveBeenCalled();
    expect(stub.isSupported).not.toHaveBeenCalled();
  });

  it('原生探测抛错时按「不支持」收口（旧安装包无此能力）', async () => {
    const h = setup({ native: true, nativeProbeFails: true });
    await settled();
    expect(h.pip.pipNative.value).toBe(true);
    expect(h.pip.pipSupported.value).toBe(false);
  });

  it('WebView 引擎向 pipService 探测；不支持或不抛错都不注册监听', async () => {
    stub.isSupported.mockResolvedValueOnce(false);
    const h = setup();
    await settled();
    expect(h.pip.pipNative.value).toBe(false);
    expect(h.pip.pipSupported.value).toBe(false);
    expect(stub.listen).not.toHaveBeenCalled();
    expect(h.pip.pipActive.value).toBe(false);
  });

  it('Web 探测抛错同样按「不支持」收口', async () => {
    stub.isSupported.mockRejectedValueOnce(new Error('no pip'));
    const h = setup();
    await settled();
    expect(h.pip.pipSupported.value).toBe(false);
    expect(stub.listen).not.toHaveBeenCalled();
  });

  it('引擎切换会重入：先拆上一轮监听再按新通道注册', async () => {
    const h = setup();
    await settled();
    expect(stub.listen).toHaveBeenCalledTimes(1);
    const player = usePlayerStore();
    player.engineKind = 'native';
    await settled();
    expect(h.cleanup).toHaveBeenCalledTimes(1);
    expect(h.pip.pipNative.value).toBe(true);
    player.engineKind = 'video';
    await settled();
    expect(h.pip.pipNative.value).toBe(false);
    expect(stub.listen).toHaveBeenCalledTimes(2);
  });
});

describe('usePlayerPip · Web 通道事件', () => {
  it('进入小窗收起控制条，离开时还回来，出错只清激活态', async () => {
    const h = setup();
    await settled();
    h.handlers().onEnter();
    expect(h.pip.pipActive.value).toBe(true);
    expect(h.controlsVisible.value).toBe(false);
    h.handlers().onLeave();
    expect(h.pip.pipActive.value).toBe(false);
    expect(h.controlsVisible.value).toBe(true);
    h.handlers().onEnter();
    h.handlers().onError();
    expect(h.pip.pipActive.value).toBe(false);
  });

  it('togglePip 双向：未激活进小窗，已激活退出', async () => {
    const h = setup();
    await settled();
    await h.pip.togglePip();
    expect(stub.enter).toHaveBeenCalledTimes(1);
    expect(stub.exit).not.toHaveBeenCalled();
    h.handlers().onEnter();
    await h.pip.togglePip();
    expect(stub.exit).toHaveBeenCalledTimes(1);
  });

  it('Web 通道失败只提示并把激活态清掉（不阻断播放）', async () => {
    const h = setup();
    await settled();
    stub.enter.mockRejectedValueOnce(new Error('boom'));
    await h.pip.togglePip();
    expect(stub.info).toHaveBeenCalledWith('该源不支持此操作');
    expect(h.pip.pipActive.value).toBe(false);
  });
});

describe('usePlayerPip · 原生通道', () => {
  it('进入原生小窗：隐藏控制条并起轮询，轮询到退出后还控制条且停止轮询', async () => {
    vi.useFakeTimers();
    const h = setup({ native: true });
    await vi.advanceTimersByTimeAsync(0);
    h.ctl.isNativePipActive.mockResolvedValue(true);
    await h.pip.togglePip();
    expect(h.ctl.enterNativePip).toHaveBeenCalledTimes(1);
    expect(h.pip.pipActive.value).toBe(true);
    expect(h.setControlsVisible).toHaveBeenLastCalledWith(false);
    h.ctl.isNativePipActive.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(POLL_MS + 10);
    expect(h.ctl.isNativePipActive).toHaveBeenCalled();
    expect(h.pip.pipActive.value).toBe(false);
    expect(h.setControlsVisible).toHaveBeenLastCalledWith(true);
    const calls = h.ctl.isNativePipActive.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(h.ctl.isNativePipActive).toHaveBeenCalledTimes(calls);
  });

  it('已在原生小窗里时再按只给指引：Android 没有主动退出 PiP 的 API', async () => {
    const h = setup({ native: true });
    await settled();
    await h.pip.togglePip();
    expect(h.pip.pipActive.value).toBe(true);
    h.ctl.enterNativePip.mockClear();
    await h.pip.togglePip();
    expect(h.ctl.enterNativePip).not.toHaveBeenCalled();
    expect(stub.info).toHaveBeenCalledWith('在画中画窗口里点关闭按钮或返回全屏即可退出', 2200);
  });

  it('原生进入失败只提示，不留一个空转的轮询', async () => {
    vi.useFakeTimers();
    const h = setup({ native: true });
    await vi.advanceTimersByTimeAsync(0);
    h.ctl.enterNativePip.mockRejectedValueOnce(new Error('denied'));
    await h.pip.togglePip();
    expect(stub.info).toHaveBeenCalledWith('该源不支持此操作');
    expect(h.pip.pipActive.value).toBe(false);
    h.ctl.isNativePipActive.mockClear();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(h.ctl.isNativePipActive).not.toHaveBeenCalled();
  });

  it('回前台补一次原生状态（用户在小窗里点回 App 即退出）', async () => {
    const h = setup({ native: true });
    await settled();
    h.ctl.isNativePipActive.mockResolvedValue(true);
    stub.appStateCb?.('background');
    await settled();
    expect(h.ctl.isNativePipActive).not.toHaveBeenCalled();
    stub.appStateCb?.('active');
    await settled();
    expect(h.pip.pipActive.value).toBe(true);
    expect(h.setControlsVisible).toHaveBeenLastCalledWith(false);
  });

  it('小窗里被后台暂停时立刻续播并把控制条继续藏住', async () => {
    const h = setup({ native: true });
    await settled();
    await h.pip.togglePip();
    expect(h.pip.pipActive.value).toBe(true);
    h.setControlsVisible.mockClear();
    h.backgroundPaused.value = true;
    await settled();
    expect(h.resumeFromBackground).toHaveBeenCalledTimes(1);
    expect(h.ctl.play).toHaveBeenCalledTimes(1);
    expect(h.setControlsVisible).toHaveBeenLastCalledWith(false);
  });

  it('不在小窗里时后台暂停不该被这条链接管', async () => {
    const h = setup({ native: true });
    await settled();
    h.backgroundPaused.value = true;
    await settled();
    expect(h.resumeFromBackground).not.toHaveBeenCalled();
    expect(h.ctl.play).not.toHaveBeenCalled();
  });
});

describe('usePlayerPip · 自动进小窗', () => {
  it('设置开启 + 播放中 + 非全屏 + 已隐藏才进，且按通道分流', async () => {
    const h = setup();
    await settled();
    const player = usePlayerStore();
    h.pipAutoEnter.value = true;
    player.playing = true;
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(stub.enter).toHaveBeenCalledTimes(1);
    const native = setup({ native: true });
    await settled();
    native.pipAutoEnter.value = true;
    native.ctl.enterNativePip.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(native.ctl.enterNativePip).toHaveBeenCalledTimes(1);
    expect(native.pip.pipActive.value).toBe(true);
  });

  it('四道闸门任一不过就不进（未开启/未播/全屏/已在小窗）', async () => {
    const h = setup();
    await settled();
    const player = usePlayerStore();
    setVisibility('hidden');
    player.playing = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(stub.enter).not.toHaveBeenCalled();
    h.pipAutoEnter.value = true;
    player.playing = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stub.enter).not.toHaveBeenCalled();
    player.playing = true;
    player.fullscreen = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stub.enter).not.toHaveBeenCalled();
    player.fullscreen = false;
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stub.enter).not.toHaveBeenCalled();
    setVisibility('hidden');
    h.handlers().onEnter();
    stub.enter.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(stub.enter).not.toHaveBeenCalled();
  });

  it('自动进入失败不打扰用户（连 toast 都不给）', async () => {
    const h = setup();
    await settled();
    const player = usePlayerStore();
    h.pipAutoEnter.value = true;
    player.playing = true;
    setVisibility('hidden');
    stub.enter.mockRejectedValueOnce(new Error('boom'));
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(stub.info).not.toHaveBeenCalled();
  });
});

describe('usePlayerPip · 卸载', () => {
  it('断开监听与订阅，Web 通道主动退出而原生不假装退出', async () => {
    const h = setup();
    await settled();
    h.handlers().onEnter();
    h.unmount();
    expect(h.cleanup).toHaveBeenCalledTimes(1);
    expect(stub.appDetach).toHaveBeenCalledTimes(1);
    expect(stub.exit).toHaveBeenCalledTimes(1);
    const native = setup({ native: true });
    await settled();
    await native.pip.togglePip();
    stub.exit.mockClear();
    native.unmount();
    expect(stub.exit).not.toHaveBeenCalled();
  });

  it('卸载后轮询已停、可见性监听已撤（残留会永远改控制条）', async () => {
    vi.useFakeTimers();
    const h = setup({ native: true });
    await vi.advanceTimersByTimeAsync(0);
    await h.pip.togglePip();
    const before = h.ctl.isNativePipActive.mock.calls.length;
    h.unmount();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(h.ctl.isNativePipActive).toHaveBeenCalledTimes(before);
    h.ctl.enterNativePip.mockClear();
    h.pipAutoEnter.value = true;
    usePlayerStore().playing = true;
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.ctl.enterNativePip).not.toHaveBeenCalled();
  });
});
