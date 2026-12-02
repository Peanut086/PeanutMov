/**
 * B3 第三批②：`usePlayerKeyWheel` 搬出来的键盘 / 滚轮分发口径
 *
 * 按键→动作的对照表本身在 `player/keyboardActions`（已有逐档单测），这里只测**装配层**
 * 必须站得住的五条：
 * 1. **监听配对加/撤**：`keydown` 在 window、`wheel` 在画面节点，卸载后两者都必须失效——
 *    漏撤的那条会在页面销毁后继续驱动已经不存在的播放器；
 * 2. **未命中的键不还手**：不 `preventDefault`，把键还给浏览器与无障碍；
 * 3. **闸门顺序**：焦点在弹层/输入区整段让位；锁屏只留 Escape 与 `K`；Escape 先于其它动作
 *    返回且**不**接管自动隐藏计时；
 * 4. **落点用 store 现值**：方向键步长跟设置、`J/L` 固定 10s、数字键按百分比且受 `seekable`
 *    约束、音量亮度夹在 [0,100]；`M` 记住静音前音量、本来就没声时还原到稿上的 60；
 * 5. **滚轮非被动**：必须能吃掉页面滚动（`defaultPrevented` 为真才证明 `{ passive: false }` 生效），
 *    锁屏与 PiP 下不接。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, ref, type Ref } from 'vue';

import { usePlayerKeyWheel } from '@/composables/usePlayerKeyWheel';
import { BRIGHTNESS_MAX } from '@/player/brightness';
import { BRIGHTNESS_STEP, FRAME_STEP_SEC, LONG_SEEK_SEC, WHEEL_VOLUME_STEP } from '@/player/keyboardActions';
import { usePlayerStore } from '@/stores/playerStore';

type Fn = ReturnType<typeof vi.fn>;

/** 注入的落点全部是 spy，只有三个状态位是 ref */
interface Deps {
  stageEl: Fn;
  seekStepSec: Fn;
  screenLocked: Ref<boolean>;
  drawerOpen: Ref<boolean>;
  openDrawer: Fn;
  toggleScreenLock: Fn;
  gestureHelpVisible: Ref<boolean>;
  showGestureHelp: Fn;
  closeGestureHelp: Fn;
  nudgeControls: Fn;
  togglePlay: Fn;
  seek: Fn;
  setVolume: Fn;
  setBrightness: Fn;
  toggleFullscreen: Fn;
  exitFullscreen: Fn;
  toggleSubtitle: Fn;
  toggleDanmaku: Fn;
  pipActive: Fn;
}

interface Harness {
  keyNav: Ref<boolean>;
  stage: HTMLElement;
  deps: Deps;
  screenLocked: Ref<boolean>;
  drawerOpen: Ref<boolean>;
  gestureHelpVisible: Ref<boolean>;
  pipActive: Ref<boolean>;
  key: (init: KeyboardEventInit) => boolean;
  wheel: (deltaY: number, target?: EventTarget) => boolean;
  unmount: () => void;
}

const mounted: ReturnType<typeof mount>[] = [];

function setup(opts: { seekStep?: number; pipActive?: boolean } = {}): Harness {
  const stageRef = ref<HTMLElement | null>(null);
  const screenLocked = ref(false);
  const drawerOpen = ref(false);
  const gestureHelpVisible = ref(false);
  const pipActive = ref(opts.pipActive ?? false);
  const deps = {
    stageEl: vi.fn(() => stageRef.value),
    seekStepSec: vi.fn(() => opts.seekStep ?? 10),
    screenLocked,
    drawerOpen,
    openDrawer: vi.fn(),
    toggleScreenLock: vi.fn(),
    gestureHelpVisible,
    showGestureHelp: vi.fn(),
    closeGestureHelp: vi.fn(),
    nudgeControls: vi.fn(),
    togglePlay: vi.fn(async () => undefined),
    seek: vi.fn(),
    setVolume: vi.fn(),
    setBrightness: vi.fn(),
    toggleFullscreen: vi.fn(async () => undefined),
    exitFullscreen: vi.fn(async () => undefined),
    toggleSubtitle: vi.fn(async () => undefined),
    toggleDanmaku: vi.fn(async () => undefined),
    pipActive: vi.fn(() => pipActive.value),
  };
  let stage!: HTMLElement;
  let api!: { keyNav: Ref<boolean> };
  const wrapper = mount(
    defineComponent({
      setup() {
        api = usePlayerKeyWheel(deps as unknown as Parameters<typeof usePlayerKeyWheel>[0]);
        return () =>
          h('div', {
            ref: (el: unknown) => {
              stageRef.value = el as HTMLElement | null;
              if (el) stage = el as HTMLElement;
            },
          });
      },
    }),
  );
  mounted.push(wrapper);
  return {
    keyNav: api.keyNav,
    stage,
    deps,
    screenLocked,
    drawerOpen,
    gestureHelpVisible,
    pipActive,
    key: (init) => {
      const ev = new KeyboardEvent('keydown', { cancelable: true, bubbles: true, ...init });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    wheel: (deltaY, target) => {
      const node = (target ?? stage) as EventTarget;
      const ev = new WheelEvent('wheel', { deltaY, cancelable: true, bubbles: true });
      node.dispatchEvent(ev);
      return ev.defaultPrevented;
    },
    unmount: () => wrapper.unmount(),
  };
}

/** 用例之间清掉挂到 body 上的弹层/输入框，避免让位规则互相污染 */
function clearBody(): void {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
}

beforeEach(() => {
  setActivePinia(createPinia());
  clearBody();
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.unmount();
  clearBody();
});

describe('usePlayerKeyWheel · 监听生命周期', () => {
  it('卸载后按键与滚轮都不再驱动播放', () => {
    const h = setup();
    const stage = h.stage;
    expect(h.key({ key: ' ' })).toBe(true);
    expect(h.deps.togglePlay).toHaveBeenCalledTimes(1);
    h.unmount();
    h.key({ key: ' ' });
    stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true }));
    expect(h.deps.togglePlay).toHaveBeenCalledTimes(1);
    expect(h.deps.setVolume).not.toHaveBeenCalled();
  });

  it('未命中的键不吃掉（还给浏览器与无障碍）', () => {
    const h = setup();
    expect(h.key({ key: 'q' })).toBe(false);
    expect(h.deps.nudgeControls).not.toHaveBeenCalled();
    expect(h.keyNav.value).toBe(false);
  });

  it('焦点落在输入区时整段让位', () => {
    const h = setup();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true, bubbles: true }));
    expect(h.deps.togglePlay).not.toHaveBeenCalled();
  });

  it('页面里有打开的模态弹层时按键让位（焦点还没进弹层的兜底）', () => {
    const h = setup();
    h.key({ key: ' ' });
    expect(h.deps.togglePlay).toHaveBeenCalledTimes(1);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    expect(h.key({ key: ' ' })).toBe(false);
    expect(h.deps.togglePlay).toHaveBeenCalledTimes(1);
  });

  /**
   * 真机 12-02 翻出的缺陷：`PlayerDrawer` 是常驻 DOM 的非模态面板（`aria-modal="false"`），
   * 打开时焦点被移进它自己的关闭按钮，于是旧口径把 Escape 一起吞了——抽屉关不掉、全屏也退不出。
   */
  it('非模态抽屉内：空格让位给面板，Escape 仍能关抽屉', () => {
    const h = setup();
    h.drawerOpen.value = true;
    const drawer = document.createElement('aside');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'false');
    const closeBtn = document.createElement('button');
    drawer.append(closeBtn);
    document.body.append(drawer);

    const press = (key: string): void => {
      closeBtn.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true }));
    };
    press(' ');
    expect(h.deps.togglePlay).not.toHaveBeenCalled();

    press('Escape');
    expect(h.drawerOpen.value).toBe(false);
  });

  it('模态弹层内的 Escape 仍让位（弹层自带捕获层，不该顺手把抽屉也关掉）', () => {
    const h = setup();
    h.drawerOpen.value = true;
    const sheet = document.createElement('section');
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    document.body.append(sheet);

    sheet.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true }));
    expect(h.drawerOpen.value).toBe(true);
    expect(h.deps.exitFullscreen).not.toHaveBeenCalled();
    expect(h.deps.nudgeControls).not.toHaveBeenCalled();
  });
});

describe('usePlayerKeyWheel · 闸门顺序', () => {
  it('Escape 的落点顺序：手势帮助 → 抽屉 → 退出全屏，且都不接管自动隐藏', () => {
    const h = setup();
    const player = usePlayerStore();
    h.gestureHelpVisible.value = true;
    h.drawerOpen.value = true;
    player.fullscreen = true;
    expect(h.key({ key: 'Escape' })).toBe(true);
    expect(h.deps.closeGestureHelp).toHaveBeenCalledTimes(1);
    expect(h.deps.exitFullscreen).not.toHaveBeenCalled();
    h.gestureHelpVisible.value = false;
    h.key({ key: 'Escape' });
    expect(h.drawerOpen.value).toBe(false);
    h.key({ key: 'Escape' });
    expect(h.deps.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(h.deps.nudgeControls).not.toHaveBeenCalled();
  });

  it('锁屏只留两个出口：Escape 与 K，其余按键原样还给系统', () => {
    const h = setup();
    h.screenLocked.value = true;
    expect(h.key({ key: ' ' })).toBe(false);
    expect(h.key({ key: 'f' })).toBe(false);
    expect(h.key({ key: 'ArrowRight' })).toBe(false);
    expect(h.deps.togglePlay).not.toHaveBeenCalled();
    expect(h.deps.nudgeControls).not.toHaveBeenCalled();
    expect(h.key({ key: 'k' })).toBe(true);
    expect(h.deps.toggleScreenLock).toHaveBeenCalledTimes(1);
    expect(h.key({ key: 'Escape' })).toBe(true);
  });

  it('锁屏下滚轮不接（画面不该被轮子偷偷改音量）', () => {
    const h = setup();
    h.screenLocked.value = true;
    expect(h.wheel(-100)).toBe(false);
    expect(h.deps.setVolume).not.toHaveBeenCalled();
  });

  it('PiP 中滚轮不接：小窗里没有页面可滚，音量该归系统', () => {
    const h = setup({ pipActive: true });
    expect(h.wheel(-100)).toBe(false);
    expect(h.deps.setVolume).not.toHaveBeenCalled();
  });
});

describe('usePlayerKeyWheel · 动作落点', () => {
  it('方向键用设置步长，J/L 固定 10s，逗号句号一帧', () => {
    const h = setup({ seekStep: 7 });
    const player = usePlayerStore();
    player.currentTime = 100;
    h.key({ key: 'ArrowRight' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(107);
    h.key({ key: 'ArrowLeft' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(93);
    h.key({ key: 'l' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(100 + LONG_SEEK_SEC);
    h.key({ key: '.' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(100 + FRAME_STEP_SEC);
  });

  it('音量上下夹在 [0,100]，亮度按 Shift+方向且夹在 [0,BRIGHTNESS_MAX]', () => {
    const h = setup();
    const player = usePlayerStore();
    player.volume = 99;
    h.key({ key: 'ArrowUp' });
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(100);
    player.volume = 1;
    h.key({ key: 'ArrowDown' });
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(0);
    player.brightness = BRIGHTNESS_MAX - 1;
    h.key({ key: 'ArrowUp', shiftKey: true });
    expect(h.deps.setBrightness).toHaveBeenLastCalledWith(BRIGHTNESS_MAX);
    player.brightness = 1;
    h.key({ key: 'ArrowDown', shiftKey: true });
    expect(h.deps.setBrightness).toHaveBeenLastCalledWith(Math.max(0, 1 - BRIGHTNESS_STEP));
    // 亮度档不吃普通方向键
    expect(h.deps.setVolume).toHaveBeenCalledTimes(2);
  });

  it('M 记住静音前音量再还原；本来就没声时给稿上的 60', () => {
    const h = setup();
    const player = usePlayerStore();
    player.volume = 72;
    h.key({ key: 'm' });
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(0);
    player.volume = 0;
    h.key({ key: 'm' });
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(72);
    const fresh = setup();
    usePlayerStore().volume = 0;
    fresh.key({ key: 'm' });
    expect(fresh.deps.setVolume).toHaveBeenCalledWith(60);
  });

  it('数字键按百分比定位，但时间轴不可信时不下发', () => {
    const h = setup();
    const player = usePlayerStore();
    player.duration = 200;
    player.seekable = false;
    h.key({ key: '5' });
    expect(h.deps.seek).not.toHaveBeenCalled();
    player.seekable = true;
    h.key({ key: '5' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(100);
    h.key({ key: '0' });
    expect(h.deps.seek).toHaveBeenLastCalledWith(0);
  });

  it('字幕/弹幕/全屏/抽屉各有入口，且都会让控制条回来', () => {
    const h = setup();
    h.key({ key: 's' });
    expect(h.deps.toggleSubtitle).toHaveBeenCalledTimes(1);
    h.key({ key: 'd' });
    expect(h.deps.toggleDanmaku).toHaveBeenCalledTimes(1);
    h.key({ key: 'f' });
    expect(h.deps.toggleFullscreen).toHaveBeenCalledTimes(1);
    h.key({ key: 'e' });
    expect(h.deps.openDrawer).toHaveBeenCalledWith('ep');
    h.drawerOpen.value = true;
    h.key({ key: 'e' });
    expect(h.drawerOpen.value).toBe(false);
    expect(h.deps.nudgeControls).toHaveBeenCalledTimes(5);
  });

  it('? 没开帮助时开、已开时关', () => {
    const h = setup();
    h.key({ key: '?' });
    expect(h.deps.showGestureHelp).toHaveBeenCalledTimes(1);
    h.gestureHelpVisible.value = true;
    h.key({ key: '?' });
    expect(h.deps.closeGestureHelp).toHaveBeenCalledTimes(1);
  });

  it('键盘操作会点亮进度条焦点环', () => {
    const h = setup();
    expect(h.keyNav.value).toBe(false);
    h.key({ key: ' ' });
    expect(h.keyNav.value).toBe(true);
  });
});

describe('usePlayerKeyWheel · 滚轮', () => {
  it('一格 ±4 且吃掉页面滚动（被动监听做不到这件事）', () => {
    const h = setup();
    const player = usePlayerStore();
    player.volume = 50;
    expect(h.wheel(-120)).toBe(true);
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(50 + WHEEL_VOLUME_STEP);
    expect(h.deps.nudgeControls).toHaveBeenCalledTimes(1);
    player.volume = 50 + WHEEL_VOLUME_STEP; // 真实链路里 setVolume 会把新值落回 store
    expect(h.wheel(120)).toBe(true);
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(50);
  });

  it('滚到顶/底停住，不会溢出成负数或超 100', () => {
    const h = setup();
    const player = usePlayerStore();
    player.volume = 2;
    h.wheel(-100);
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(2 + WHEEL_VOLUME_STEP);
    player.volume = 100;
    h.wheel(-100);
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(100);
    player.volume = 1;
    h.wheel(100);
    expect(h.deps.setVolume).toHaveBeenLastCalledWith(0);
  });
});
