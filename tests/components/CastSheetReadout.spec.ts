/**
 * F08 投屏面板的对外可见面：只念结论，不外流地址
 *
 * 面板是这条链路上唯一会把内部状态显示给用户的地方，所以隐私红线落在渲染结果上：
 * 设备控制地址、带 token 的局域网 URL、上游播放地址（含签名参数）都不许出现在 DOM 里——
 * 用户能截图发群里，日志与备份也能被这些文本带走。可读的只有设备名、秒数、模式说明，
 * 以及「本机局域网地址」这一条排障读数（它不含 token，也不进日志）。
 *
 * 弹层经 Teleport 挂在 body 上，断言一律走 document，不看 wrapper.html()。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const hq = vi.hoisted(() => ({
  scan: vi.fn(),
  start: vi.fn(),
  send: vi.fn(),
  nudge: vi.fn(),
  readPosition: vi.fn(),
  finish: vi.fn(),
  current: vi.fn(),
  isDlnaAvailable: vi.fn(),
  lanAddress: vi.fn(),
  cast: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock('@/services/dlnaService', () => ({
  dlnaService: {
    scan: hq.scan,
    start: hq.start,
    send: hq.send,
    nudge: hq.nudge,
    readPosition: hq.readPosition,
    finish: hq.finish,
    current: hq.current,
  },
}));

vi.mock('@/native/dlnaPlugin', () => ({
  isDlnaAvailable: hq.isDlnaAvailable,
  lanAddress: hq.lanAddress,
}));

vi.mock('@/services/castService', () => ({ castService: { cast: hq.cast } }));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: hq.toastSuccess, info: hq.toastInfo, error: vi.fn() }),
}));

import BottomSheet from '@/components/common/BottomSheet.vue';
import CastSheet from '@/components/player/CastSheet.vue';
import type { DlnaDevice } from '@/native/dlnaPlugin';
import type { CastSession } from '@/services/dlnaService';
import type { PlaybackSource } from '@/types';

const DEVICE: DlnaDevice = {
  udn: 'uuid-renderer-1',
  name: '客厅电视',
  controlUrl: 'http://192.168.77.31:49152/AVTransport/control?secret=CTRL',
  rcControlUrl: '',
  hostLabel: '192.168.77.31',
};

const SESSION: CastSession = {
  device: DEVICE,
  mode: 'upstream',
  uri: 'http://192.168.77.20:45123/m/0f1e2d3c4b5a6789abcdef0112233445',
  token: '0f1e2d3c4b5a6789abcdef0112233445',
  title: '某剧 第 1 集',
  durationSec: 1200,
  startedAt: 0,
};

const PLAYBACK = {
  url: 'https://cdn.example.com/movie.mp4?sign=TOPSECRET',
  format: 'mp4',
  headers: {},
  subtitles: [],
  lineId: 'line-1',
  quality: null,
  expiresAt: null,
  isLocal: false,
} as PlaybackSource;

/** 面板此刻暴露给用户的整份文本（弹层在 body 上），隐私断言只认这份可见面 */
function visibleText(): string {
  return document.body.innerHTML + (document.body.textContent ?? '');
}

function all<T extends Element>(selector: string): T[] {
  return Array.from(document.querySelectorAll<T>(selector));
}

function first<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`缺少节点：${selector}`);
  return el;
}

async function click(selector: string): Promise<void> {
  first<HTMLButtonElement>(selector).click();
  await nextTick();
}

function mounted() {
  return mount(CastSheet, {
    props: {
      playback: () => PLAYBACK,
      title: () => '某剧 第 1 集',
      durationSec: () => 1200,
      pauseLocal: () => undefined,
      resumeLocal: () => undefined,
    },
    global: { plugins: [createPinia()] },
  });
}

async function openAndPick(): Promise<ReturnType<typeof mounted>> {
  const wrapper = mounted();
  (wrapper.vm as unknown as { open(): void }).open();
  await vi.waitFor(() => expect(all('.cast-sheet__device').length).toBeGreaterThan(0));
  await click('.cast-sheet__device');
  return wrapper;
}

beforeEach(() => {
  Object.values(hq).forEach((fn) => fn.mockReset?.());
  hq.isDlnaAvailable.mockResolvedValue(true);
  hq.scan.mockResolvedValue({ devices: [DEVICE] });
  hq.start.mockResolvedValue({ ok: true, mode: 'upstream' });
  hq.current.mockReturnValue(SESSION);
  hq.readPosition.mockResolvedValue({ state: 'PLAYING', relTimeSec: 100, durationSec: 1200 });
  hq.send.mockResolvedValue({ ok: true });
  hq.nudge.mockResolvedValue({ ok: true });
  hq.finish.mockResolvedValue({ handedBackSec: 100 });
  hq.lanAddress.mockResolvedValue('192.168.77.20');
  hq.cast.mockResolvedValue({ started: true });
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('可见面只有名字与秒数', () => {
  it('控制地址、token 地址、上游签名地址都不渲染', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(visibleText()).toContain('01:40 / 20:00'));

    const html = visibleText();
    expect(html).not.toContain('CTRL');
    expect(html).not.toContain('AVTransport');
    expect(html).not.toContain('45123');
    expect(html).not.toContain('0f1e2d3c4b5a6789abcdef0112233445');
    expect(html).not.toContain('TOPSECRET');
    expect(html).not.toContain('cdn.example.com');
    // 设备在网络里的可读标识留着：它是用户辨认「有没有投错电视」的唯一线索
    expect(html).toContain('192.168.77.31');
    wrapper.unmount();
  });

  it('中转模式说明「别关应用或断网」并给出本机地址，直连模式不报', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(visibleText()).toContain('这条线路要经手机中转'));
    await vi.waitFor(() => expect(visibleText()).toContain('192.168.77.20'));

    hq.current.mockReturnValue({ ...SESSION, mode: 'direct' });
    await click('.cast-sheet__device');
    await vi.waitFor(() => expect(visibleText()).toContain('电视直接连源站'));
    await vi.waitFor(() => expect(visibleText()).not.toContain('192.168.77.20'));
    wrapper.unmount();
  });
});

describe('状态与按钮的对应关系', () => {
  it('没投出去时遥控区不出现，收口两颗按钮不可点', async () => {
    hq.current.mockReturnValue(null);
    hq.start.mockResolvedValue({
      ok: false,
      reason: 'no-url',
      message: '这条线路没有可用地址，换一条线路再试',
    });
    const wrapper = mounted();
    (wrapper.vm as unknown as { open(): void }).open();
    await vi.waitFor(() => expect(all('.cast-sheet__device').length).toBeGreaterThan(0));

    await click('.cast-sheet__device');
    await vi.waitFor(() => expect(visibleText()).toContain('换一条线路再试'));

    expect(document.querySelector('.cast-sheet__remote')).toBeNull();
    const bulk = all<HTMLButtonElement>('.cast-sheet__bulk .btn');
    expect(bulk).toHaveLength(3);
    expect(bulk[0]!.disabled).toBe(true);
    expect(bulk[1]!.disabled).toBe(true);
    expect(bulk[2]!.disabled).toBe(false);
    wrapper.unmount();
  });

  it('播放中给「暂停」，暂停后给「继续」，指令按反向发', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(visibleText()).toContain('正在放'));

    await click('.cast-sheet__row .btn');
    await vi.waitFor(() => expect(hq.send).toHaveBeenCalledWith('Pause'));
    await vi.waitFor(() => expect(first('.cast-sheet__row .btn').textContent).toContain('继续'));
    wrapper.unmount();
  });

  it('快进走 30 秒，读数跟着变', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(visibleText()).toContain('01:40 / 20:00'));

    await click('.cast-sheet__seek .btn:nth-child(2)');
    await vi.waitFor(() => expect(hq.nudge).toHaveBeenCalledWith(30));
    await vi.waitFor(() => expect(visibleText()).toContain('02:10 / 20:00'));
    wrapper.unmount();
  });

  it('设备名缺失时给占位名，不把空串渲染成一颗空按钮', async () => {
    hq.scan.mockResolvedValue({ devices: [{ ...DEVICE, name: '', hostLabel: '' }] });
    const wrapper = mounted();
    (wrapper.vm as unknown as { open(): void }).open();

    await vi.waitFor(() => expect(visibleText()).toContain('未命名设备'));
    wrapper.unmount();
  });

  it('Web 上通道不可用时只说这一句，不假装在搜索', async () => {
    hq.isDlnaAvailable.mockResolvedValue(false);
    const wrapper = mounted();
    (wrapper.vm as unknown as { open(): void }).open();
    await vi.waitFor(() => expect(visibleText()).toContain('仅 Android App 可用'));

    expect(hq.scan).not.toHaveBeenCalled();
    expect(document.querySelector('.cast-sheet__device')).toBeNull();
    wrapper.unmount();
  });
});

describe('面板自身也是收口点', () => {
  it('卸载后只收口一次', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(hq.readPosition).toHaveBeenCalled());
    hq.finish.mockClear();

    wrapper.unmount();
    await vi.waitFor(() => expect(hq.finish).toHaveBeenCalledTimes(1));
    wrapper.unmount();
    expect(hq.finish).toHaveBeenCalledTimes(1);
  });

  it('遮罩关闭只收起面板：电视继续放，会话不收口', async () => {
    const wrapper = await openAndPick();
    await vi.waitFor(() => expect(visibleText()).toContain('正在放'));
    hq.finish.mockClear();
    hq.send.mockClear();

    wrapper.findComponent(BottomSheet).vm.$emit('update:modelValue', false);
    await nextTick();

    expect(hq.finish).not.toHaveBeenCalled();
    expect(hq.send).not.toHaveBeenCalledWith('Stop');
    expect(document.querySelector('.cast-sheet__remote')).toBeNull();
    wrapper.unmount();
  });
});
