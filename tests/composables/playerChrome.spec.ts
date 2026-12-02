/**
 * B3 第二批②：`usePlayerChrome` 搬出来的 HUD 外壳口径
 *
 * 这块拆出来后必须自己站得住的四条：
 * 1. **面板登记是内置的**——九个浮层任一打开就 `pauseAutoHide`，没登记的那两个（定时关闭）
 *    不参与；以前这个数组散在视图里，加面板忘登记就会让控制条在面板还开着时收走；
 * 2. **非常态层只有一个开关**（设计规范 ⑦）：`pageLoading` 期间播放器错误不算错误层，
 *    但详情链路的 `loadError` 算——两条路的口径不同是原样搬过来的，不许在拆的时候顺手统一；
 * 3. **锁屏是一套动作**：吃控制条、关抽屉、关手势帮助、撤焦点、给提示，少一条就是「锁了但还能换集」；
 * 4. **胶片预览的生命周期**：拖动中跟随手指、松手后留到引擎到位（±2s）或 1.2s 兜底才撤，
 *    取不到帧时宁留旧帧也不露黑画面。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, nextTick, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({
  toast: vi.fn(),
  canShow: vi.fn(() => true),
  markShown: vi.fn(),
  prepare: vi.fn(),
  frameAt: vi.fn<(sec: number) => string | null>(),
  thumbsEnabled: null as unknown,
}));

vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ toast: stub.toast }) }));
vi.mock('@/player/gestureHelpPolicy', () => ({
  canShowGestureHelp: stub.canShow,
  markGestureHelpShown: stub.markShown,
}));
vi.mock('@/composables/useSeekThumbnails', async () => {
  const { ref } = await import('vue');
  const enabled = ref(true);
  stub.thumbsEnabled = enabled;
  return {
    useSeekThumbnails: () => ({
      count: 24,
      slots: ref([]),
      enabled,
      prepare: stub.prepare,
      frameAt: (sec: number) => stub.frameAt(sec),
    }),
  };
});

import { usePlayerChrome, type PlayerChrome } from '@/composables/usePlayerChrome';
import { usePlayerStore } from '@/stores/playerStore';

interface Harness {
  chrome: PlayerChrome;
  player: ReturnType<typeof usePlayerStore>;
  source: {
    loadError: Ref<string | null>;
    pageLoading: Ref<boolean>;
    controlsVisible: Ref<boolean>;
  };
  setVisible: ReturnType<typeof vi.fn>;
  pauseAutoHide: ReturnType<typeof vi.fn>;
  seek: ReturnType<typeof vi.fn>;
  unmount: () => void;
}

function setup(): Harness {
  const source = {
    loadError: ref<string | null>(null),
    pageLoading: ref(false),
    controlsVisible: ref(true),
  };
  const setVisible = vi.fn((v: boolean) => {
    source.controlsVisible.value = v;
  });
  const pauseAutoHide = vi.fn();
  const seek = vi.fn();
  let chrome!: PlayerChrome;
  const wrapper = mount(
    defineComponent({
      setup() {
        chrome = usePlayerChrome({
          loadError: () => source.loadError.value,
          pageLoading: () => source.pageLoading.value,
          playback: () => ({
            url: 'file:///a.mp4',
            format: 'mp4',
            headers: {},
            subtitles: [],
            lineId: 'L1',
            quality: null,
            expiresAt: null,
            isLocal: true,
            localPath: 'downloads/a/1.mp4',
          }),
          seek,
          pauseAutoHide,
          controlsVisible: () => source.controlsVisible.value,
          setControlsVisible: setVisible,
        });
        return () => h('div');
      },
    }),
  );
  mounted.push(wrapper);
  return {
    chrome,
    player: usePlayerStore(),
    source,
    setVisible,
    pauseAutoHide,
    seek,
    unmount: () => wrapper.unmount(),
  };
}

/** 每例收尾统一卸载（与 `playerScrubChrome.spec.ts` 同一套 harness 口径） */
const mounted: ReturnType<typeof mount>[] = [];

beforeEach(() => {
  setActivePinia(createPinia());
  stub.toast.mockReset();
  stub.canShow.mockReset();
  stub.canShow.mockReturnValue(true);
  stub.markShown.mockReset();
  stub.prepare.mockReset();
  stub.frameAt.mockReset();
  stub.frameAt.mockReturnValue('file:///thumb-1.jpg');
  (stub.thumbsEnabled as { value: boolean }).value = true;
});

describe('usePlayerChrome · 面板登记', () => {
  it('登记的九个浮层任一打开就停止自动隐藏', async () => {
    const { chrome, pauseAutoHide } = setup();
    const opened: Array<keyof PlayerChrome> = [
      'speedOpen',
      'subtitleOpen',
      'subtitleTrackOpen',
      'audioTrackOpen',
      'qualityOpen',
      'displayModeOpen',
      'drawerOpen',
      'pickerOpen',
      'gestureHelpVisible',
    ];
    for (const key of opened) {
      pauseAutoHide.mockClear();
      const panel = chrome[key] as unknown as { value: boolean };
      panel.value = false;
      await nextTick();
      panel.value = true;
      await nextTick();
      expect(pauseAutoHide, String(key)).toHaveBeenCalledTimes(1);
      panel.value = false;
      await nextTick();
      expect(pauseAutoHide, String(key)).toHaveBeenCalledTimes(1);
    }
  });

  it('定时关闭面板不在登记表里（原口径），打开它不会让控制条常驻', async () => {
    const { chrome, pauseAutoHide } = setup();
    chrome.sleepOpen.value = true;
    await nextTick();
    expect(pauseAutoHide).not.toHaveBeenCalled();
  });

  it('退出全屏收起内嵌轨道菜单，不让沉浸态的面板残留到竖屏', async () => {
    const { chrome, player } = setup();
    player.fullscreen = true;
    chrome.audioTrackOpen.value = true;
    chrome.subtitleTrackOpen.value = true;
    await nextTick();

    player.fullscreen = false;
    await nextTick();
    expect(chrome.audioTrackOpen.value).toBe(false);
    expect(chrome.subtitleTrackOpen.value).toBe(false);
  });
});

describe('usePlayerChrome · 非常态层的单一开关', () => {
  it('判定顺序：播放器错误在加载期间不算错误层，详情链路的失败算', async () => {
    const { chrome, player, source } = setup();
    expect(chrome.chromeState.value).toBe('paused');

    player.error = { code: 'E_NETWORK', message: 'x', detail: null, retryable: true, httpStatus: null };
    expect(chrome.chromeState.value).toBe('error');

    source.pageLoading.value = true;
    expect(chrome.chromeState.value).toBe('loading');

    source.loadError.value = '这一集解析失败了';
    expect(chrome.chromeState.value).toBe('error');
  });

  it('缓冲优先于在播：waiting 时不能报「正在播」', () => {
    const { chrome, player } = setup();
    player.playing = true;
    expect(chrome.chromeState.value).toBe('playing');
    player.waiting = true;
    expect(chrome.chromeState.value).toBe('buffering');
  });

  it('进错误态自动收掉抽屉，且错误态下 openDrawer 直接不吃', async () => {
    const { chrome, player, source } = setup();
    chrome.openDrawer('ep');
    expect(chrome.drawerOpen.value).toBe(true);

    source.loadError.value = '解析失败';
    player.error = null;
    await nextTick();
    expect(chrome.chromeState.value).toBe('error');
    expect(chrome.drawerOpen.value).toBe(false);

    chrome.openDrawer('line');
    expect(chrome.drawerOpen.value).toBe(false);
    expect(chrome.drawerTab.value).toBe('ep');
  });

  it('同一页签再点一次收起，换页签是切页不是叠加', () => {
    const { chrome } = setup();
    chrome.openDrawer('ep');
    chrome.openDrawer('ep');
    expect(chrome.drawerOpen.value).toBe(false);

    chrome.openDrawer('line');
    expect(chrome.drawerOpen.value).toBe(true);
    expect(chrome.drawerTab.value).toBe('line');

    chrome.openDrawer('ep');
    expect(chrome.drawerOpen.value).toBe(true);
    expect(chrome.drawerTab.value).toBe('ep');
  });
});

describe('usePlayerChrome · 横屏屏幕锁', () => {
  it('锁屏是一套动作：关浮层、关抽屉、吃控制条、给提示', async () => {
    const { chrome, setVisible } = setup();
    chrome.showGestureHelp();
    chrome.openDrawer('ep');
    setVisible.mockClear();
    stub.toast.mockClear();

    chrome.toggleScreenLock();
    expect(chrome.screenLocked.value).toBe(true);
    expect(chrome.gestureHelpVisible.value).toBe(false);
    expect(chrome.drawerOpen.value).toBe(false);
    expect(setVisible).toHaveBeenCalledWith(false);
    expect(stub.toast).toHaveBeenCalledWith('已锁定屏幕，轻点画面显示解锁键', 'info', 2600);
  });

  it('锁屏要撤掉落在信息区里的焦点（inert 只挡后续聚焦）', () => {
    const holder = document.createElement('div');
    holder.className = 'pl-fold';
    const target = document.createElement('button');
    holder.appendChild(target);
    document.body.appendChild(holder);
    target.focus();
    expect(document.activeElement).toBe(target);

    const { chrome } = setup();
    chrome.toggleScreenLock();
    expect(document.activeElement).not.toBe(target);
    holder.remove();
  });

  it('解锁把控制条还给用户，退出全屏则自动解锁', async () => {
    const { chrome, player, setVisible } = setup();
    player.fullscreen = true;
    await nextTick();
    chrome.toggleScreenLock();
    setVisible.mockClear();

    chrome.toggleScreenLock();
    expect(chrome.screenLocked.value).toBe(false);
    expect(setVisible).toHaveBeenCalledWith(true);

    setVisible.mockClear();
    chrome.toggleScreenLock();
    player.fullscreen = false;
    await nextTick();
    expect(chrome.screenLocked.value).toBe(false);
    expect(setVisible).toHaveBeenCalledWith(true);
  });

  it('控制条的唯一可见口径是 controlsVisible 且未锁屏', async () => {
    const { chrome, source } = setup();
    expect(chrome.chromeVisible.value).toBe(true);

    source.controlsVisible.value = false;
    expect(chrome.chromeVisible.value).toBe(false);

    source.controlsVisible.value = true;
    chrome.toggleScreenLock();
    expect(chrome.chromeVisible.value).toBe(false);

    // 锁屏期间用户轻点画面把 controlsVisible 抬回 true（自动隐藏那条链就是这么走的）：
    // 只看 controlsVisible 的话控制条会在锁着的状态下冒出来，这一跳才真正用到 `!screenLocked`
    source.controlsVisible.value = true;
    expect(chrome.chromeVisible.value).toBe(false);

    chrome.toggleScreenLock();
    expect(chrome.chromeVisible.value).toBe(true);
  });
});

describe('usePlayerChrome · 手势帮助', () => {
  it('播放中的长按归倍速，只有非播放态才有资格呼出帮助', () => {
    const { chrome, player } = setup();
    expect(chrome.gestureHelpEnabled.value).toBe(true);
    player.playing = true;
    expect(chrome.gestureHelpEnabled.value).toBe(false);
  });

  it('自动触发受策略约束并登记一次；主动触发不设门槛', () => {
    const { chrome } = setup();
    stub.canShow.mockReturnValue(false);
    chrome.maybeShowGestureHelp();
    expect(chrome.gestureHelpVisible.value).toBe(false);
    expect(stub.markShown).not.toHaveBeenCalled();

    chrome.showGestureHelp();
    expect(chrome.gestureHelpVisible.value).toBe(true);

    stub.canShow.mockReturnValue(true);
    chrome.closeGestureHelp();
    chrome.maybeShowGestureHelp();
    expect(chrome.gestureHelpVisible.value).toBe(true);
    expect(stub.markShown).toHaveBeenCalledTimes(1);
  });
});

describe('usePlayerChrome · 进度条胶片预览', () => {
  it('格数只在能出图时给，在线源不画假刻度', () => {
    const { chrome } = setup();
    expect(chrome.seekCells.value).toBe(24);
    (stub.thumbsEnabled as { value: boolean }).value = false;
    expect(chrome.seekCells.value).toBe(0);
  });

  it('拖动中铺胶片、把进度跟到手指，取到帧才换主画面', () => {
    const { chrome, player } = setup();
    chrome.onSeekPreview(120);
    expect(stub.prepare).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(120);
    expect(chrome.seekPreviewUrl.value).toBe('file:///thumb-1.jpg');

    chrome.clearSeekPreview();
    stub.frameAt.mockReturnValue(null);
    chrome.onSeekPreview(180);
    // 取不到帧就不动图层：撤掉会直接露出正在定位的黑画面
    expect(chrome.seekPreviewUrl.value).toBeNull();
  });

  it('松手后预览留到引擎到位（±2s）才撤，避免闪一下黑', async () => {
    const { chrome, player, seek } = setup();
    chrome.onSeekPreview(300);
    chrome.onSeekCommit(300);
    expect(seek).toHaveBeenCalledWith(300);
    expect(chrome.seekPreviewUrl.value).toBe('file:///thumb-1.jpg');

    player.currentTime = 40;
    await nextTick();
    expect(chrome.seekPreviewUrl.value).toBe('file:///thumb-1.jpg');

    player.currentTime = 301;
    await nextTick();
    expect(chrome.seekPreviewUrl.value).toBeNull();
  });

  it('引擎一直不报位也有兜底上限，不会让一张静帧永远盖着画面', () => {
    vi.useFakeTimers();
    try {
      const { chrome } = setup();
      chrome.onSeekPreview(300);
      chrome.onSeekCommit(300);
      expect(chrome.seekPreviewUrl.value).not.toBeNull();
      vi.advanceTimersByTime(1200);
      expect(chrome.seekPreviewUrl.value).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('没预览层时松手只 seek，不留一个空转的定时器', () => {
    vi.useFakeTimers();
    try {
      const { chrome, seek } = setup();
      stub.frameAt.mockReturnValue(null);
      chrome.onSeekCommit(60);
      expect(seek).toHaveBeenCalledWith(60);
      expect(chrome.seekPreviewUrl.value).toBeNull();
      vi.advanceTimersByTime(5000);
      expect(chrome.seekPreviewUrl.value).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.useRealTimers();
});
