/**
 * F08 投屏面板的状态层（`useCastSheet`）：三条收口路径与远端读数
 *
 * 值得钉住的是那些「看不出来坏」的部分：
 * 1. **弹层关闭不收口会话**——电视继续放才是这条功能的本意，只有「停止投屏」「回到手机看」
 *    和离开播放页三处才 Stop；漏一条就留下一个还在给电视放片的局域网端口。
 * 2. **轮询只在面板打开时跑**——GetPositionInfo 是 SOAP HTTP 请求，关着面板白问也烧电。
 * 3. **读数不被 0 抹掉**——渲染器暂停时偶尔回 0，界面直接跟着写就会显示 00:00，
 *    用户以为片头重放。
 * 4. **失败不改本地状态**：投不出去就不要暂停手机播放，别让用户对着一个暂停的画面发呆。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';

const hq = vi.hoisted(() => ({
  scan: vi.fn(),
  start: vi.fn(),
  send: vi.fn(),
  nudge: vi.fn(),
  readPosition: vi.fn(),
  finish: vi.fn(),
  current: vi.fn(),
  isDlnaAvailable: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  loggerInfo: vi.fn(),
  cast: vi.fn(),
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

vi.mock('@/native/dlnaPlugin', () => ({ isDlnaAvailable: hq.isDlnaAvailable }));

vi.mock('@/services/castService', () => ({ castService: { cast: hq.cast } }));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: hq.toastSuccess, info: hq.toastInfo, error: vi.fn() }),
}));

vi.mock('@/shared/logger', () => ({
  logger: { info: hq.loggerInfo, warn: vi.fn(), error: vi.fn() },
}));

import { mount } from '@vue/test-utils';

import { useCastSheet, type CastSheet, type CastSheetOptions } from '@/composables/useCastSheet';
import type { DlnaDevice } from '@/native/dlnaPlugin';
import type { CastSession } from '@/services/dlnaService';
import type { PlaybackSource } from '@/types';

const DEVICE: DlnaDevice = {
  udn: 'uuid-renderer-1',
  name: '客厅电视',
  controlUrl: 'http://192.168.77.31:49152/av',
  rcControlUrl: '',
  hostLabel: '192.168.77.31',
};

function sessionOf(over: Partial<CastSession> = {}): CastSession {
  return {
    device: DEVICE,
    mode: 'file',
    uri: 'http://192.168.77.20:45123/m/token',
    token: 'token',
    title: '某剧 第 1 集',
    durationSec: 1200,
    startedAt: 0,
    ...over,
  };
}

let sheet: CastSheet | null = null;
let pauseLocal = vi.fn();
let resumeLocal = vi.fn();
let playbackValue: PlaybackSource | null = {
  url: 'https://cdn.example.com/a.mp4',
  format: 'mp4',
  headers: {},
  subtitles: [],
  lineId: 'line-1',
  quality: null,
  expiresAt: null,
  isLocal: false,
};

function mounted(over: Partial<CastSheetOptions> = {}): ReturnType<typeof mount> {
  return mount(
    defineComponent({
      setup() {
        sheet = useCastSheet({
          playback: over.playback ?? (() => playbackValue),
          title: over.title ?? (() => '某剧 第 1 集'),
          durationSec: over.durationSec ?? (() => 1200),
          pauseLocal: over.pauseLocal ?? (() => pauseLocal()),
          resumeLocal: over.resumeLocal ?? ((sec: number) => resumeLocal(sec)),
        });
        return () => h('div');
      },
    }),
    { attachTo: document.body },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  pauseLocal = vi.fn();
  resumeLocal = vi.fn();
  playbackValue = {
    url: 'https://cdn.example.com/a.mp4',
    format: 'mp4',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: null,
    expiresAt: null,
    isLocal: false,
  };
  Object.values(hq).forEach((fn) => fn.mockReset?.());
  hq.isDlnaAvailable.mockResolvedValue(true);
  hq.scan.mockResolvedValue({ devices: [DEVICE] });
  hq.start.mockResolvedValue({ ok: true, mode: 'file' });
  hq.current.mockReturnValue(sessionOf());
  hq.readPosition.mockResolvedValue({ state: 'PLAYING', relTimeSec: 100, durationSec: 1200 });
  hq.send.mockResolvedValue({ ok: true });
  hq.nudge.mockResolvedValue({ ok: true });
  hq.finish.mockResolvedValue({ handedBackSec: 100 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('打开面板：先探通道再搜设备', () => {
  it('通道探测只问一次，但每次打开都重扫设备', async () => {
    const wrapper = mounted();
    sheet!.open();
    await vi.waitFor(() => expect(hq.scan).toHaveBeenCalledTimes(1));
    expect(sheet!.castOpen.value).toBe(true);
    expect(sheet!.dlnaSupported.value).toBe(true);
    expect(sheet!.devices.value.map((d) => d.name)).toEqual(['客厅电视']);
    expect(sheet!.castNotice.value).toBeNull();

    sheet!.open();
    await vi.waitFor(() => expect(hq.scan).toHaveBeenCalledTimes(2));
    expect(hq.isDlnaAvailable).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('Web 上没有 DLNA 通道：说明原因且不发组播', async () => {
    hq.isDlnaAvailable.mockResolvedValue(false);
    const wrapper = mounted();

    sheet!.open();
    await vi.waitFor(() => expect(sheet!.castNotice.value).toContain('仅 Android App 可用'));

    expect(hq.scan).not.toHaveBeenCalled();
    expect(sheet!.dlnaSupported.value).toBe(false);
    wrapper.unmount();
  });

  it('一台设备都没有时给出可操作的下一步，服务层报错优先于兜底文案', async () => {
    hq.scan.mockResolvedValue({ devices: [] });
    const wrapper = mounted();
    sheet!.open();
    await vi.waitFor(() => expect(sheet!.castNotice.value).toContain('同一个 WiFi'));
    expect(sheet!.castNotice.value).toContain('没找到可投的设备');

    hq.scan.mockResolvedValue({ devices: [], error: '组播权限没拿到' });
    await sheet!.rescan();
    expect(sheet!.castNotice.value).toBe('组播权限没拿到');
    wrapper.unmount();
  });

  it('搜索期间重复点按不再发一次发现', async () => {
    let release: (value: { devices: DlnaDevice[] }) => void = () => undefined;
    hq.scan.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const wrapper = mounted();

    void sheet!.rescan();
    void sheet!.rescan();
    expect(sheet!.scanning.value).toBe(true);
    release({ devices: [DEVICE] });
    await vi.waitFor(() => expect(sheet!.scanning.value).toBe(false));

    expect(hq.scan).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
});

describe('投出去与交回手机', () => {
  it('成功才暂停本机播放，并把读数切成「正在放」后开始轮询', async () => {
    const wrapper = mounted();
    hq.current.mockReturnValue(sessionOf());

    await sheet!.pick(DEVICE);

    expect(pauseLocal).toHaveBeenCalledTimes(1);
    expect(sheet!.starting.value).toBe(false);
    expect(sheet!.session.value?.mode).toBe('file');
    expect(sheet!.remoteState.value).toBe('PLAYING');
    expect(hq.toastSuccess).toHaveBeenCalledWith('已投到 客厅电视');
    expect(hq.readPosition).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(hq.readPosition).toHaveBeenCalledTimes(2);
    expect(sheet!.remoteLabel.value).toBe('01:40 / 20:00');
    wrapper.unmount();
  });

  it('投不出去就不暂停：手机继续放，面板里说明原因', async () => {
    const wrapper = mounted();
    hq.start.mockResolvedValue({ ok: false, reason: 'local-loop-hls', message: '这条线路要经手机本机中转' });

    await sheet!.pick(DEVICE);

    expect(pauseLocal).not.toHaveBeenCalled();
    expect(sheet!.session.value).toBeNull();
    expect(sheet!.castNotice.value).toBe('这条线路要经手机本机中转');
    expect(hq.readPosition).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('投屏中重复点按不会起第二个会话', async () => {
    const wrapper = mounted();
    hq.start.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ ok: true, mode: 'file' as const }), 10),
        ),
    );

    void sheet!.pick(DEVICE);
    void sheet!.pick(DEVICE);
    await vi.advanceTimersByTimeAsync(20);

    expect(hq.start).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('电视报的 0 秒不覆盖已有读数，时长未知时用本集时长兜底', async () => {
    const wrapper = mounted({ durationSec: () => 900 });
    hq.readPosition
      .mockResolvedValueOnce({ state: 'PLAYING', relTimeSec: 0, durationSec: 0 })
      .mockResolvedValueOnce({ state: 'PLAYING', relTimeSec: 0, durationSec: 0 });

    await sheet!.pick(DEVICE);
    expect(sheet!.remoteLabel.value).toBe('00:00 / 15:00');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sheet!.remoteLabel.value).toBe('00:00 / 15:00');
    wrapper.unmount();
  });

  it('电视不回传输态时保留已知态：按钮不许从「暂停」翻成「继续」', async () => {
    const wrapper = mounted();
    hq.readPosition
      .mockResolvedValueOnce({ state: 'unknown', relTimeSec: 100, durationSec: 1200 })
      .mockResolvedValueOnce({ state: 'unknown', relTimeSec: 130, durationSec: 1200 });

    await sheet!.pick(DEVICE);
    expect(sheet!.remoteState.value).toBe('PLAYING');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sheet!.remoteState.value).toBe('PLAYING');
    expect(sheet!.remoteLabel.value).toBe('02:10 / 20:00');
    wrapper.unmount();
  });

  it('回到手机看按电视位置续播，并关掉面板', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);
    await vi.advanceTimersByTimeAsync(5_000);
    hq.finish.mockResolvedValueOnce({ handedBackSec: 205 });

    await sheet!.handBack();

    expect(hq.finish).toHaveBeenCalledTimes(1);
    expect(resumeLocal).toHaveBeenCalledWith(205);
    expect(sheet!.castOpen.value).toBe(false);
    expect(sheet!.session.value).toBeNull();
    expect(hq.toastSuccess).toHaveBeenCalledWith('已回到手机，接着 03:25 这里放');
    wrapper.unmount();
  });

  it('读不到电视位置就从头放，只给一条中性提示', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);
    hq.finish.mockResolvedValueOnce({ handedBackSec: 0 });

    await sheet!.handBack();

    expect(resumeLocal).toHaveBeenCalledWith(0);
    expect(hq.toastInfo).toHaveBeenCalledWith('已回到手机播放');
    wrapper.unmount();
  });

  it('停止投屏不接回本机播放', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);

    await sheet!.stopCast();

    expect(resumeLocal).not.toHaveBeenCalled();
    expect(sheet!.session.value).toBeNull();
    expect(hq.toastInfo).toHaveBeenCalledWith('已停止投屏');
    wrapper.unmount();
  });
});

describe('遥控与三条收口路径', () => {
  it('播放/暂停按当前状态反向发指令，失败时留下原因', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);

    await sheet!.togglePlay();
    expect(hq.send).toHaveBeenCalledWith('Pause');
    expect(sheet!.remoteState.value).toBe('PAUSED_PLAYBACK');

    await sheet!.togglePlay();
    expect(hq.send).toHaveBeenCalledWith('Play');
    expect(sheet!.remoteState.value).toBe('PLAYING');

    hq.send.mockResolvedValueOnce({ ok: false, error: '这台电视不支持这条指令' });
    await sheet!.togglePlay();
    expect(sheet!.castNotice.value).toBe('这台电视不支持这条指令');
    expect(sheet!.remoteState.value).toBe('PLAYING');
    wrapper.unmount();
  });

  it('快进只在自己加过的读数上走，失败不动读数', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);
    expect(sheet!.remoteLabel.value).toBe('01:40 / 20:00');

    await sheet!.nudge(30);
    expect(sheet!.remoteLabel.value).toBe('02:10 / 20:00');

    hq.nudge.mockResolvedValueOnce({ ok: false, error: '这台电视不支持拖动进度' });
    await sheet!.nudge(-30);
    expect(sheet!.remoteLabel.value).toBe('02:10 / 20:00');
    expect(sheet!.castNotice.value).toBe('这台电视不支持拖动进度');
    wrapper.unmount();
  });

  it('关面板只停轮询，电视继续放', async () => {
    const wrapper = mounted();
    sheet!.open();
    await vi.waitFor(() => expect(hq.scan).toHaveBeenCalledTimes(1));
    await sheet!.pick(DEVICE);
    hq.readPosition.mockClear();

    sheet!.castOpen.value = false;
    await nextTick();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(hq.readPosition).not.toHaveBeenCalled();
    expect(hq.finish).not.toHaveBeenCalled();
    expect(sheet!.session.value).not.toBeNull();

    sheet!.castOpen.value = true;
    await vi.waitFor(() => expect(hq.readPosition).toHaveBeenCalledTimes(1));
    wrapper.unmount();
  });

  it('离开播放页静默收口，不等用户点停止', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);
    hq.finish.mockClear();

    wrapper.unmount();
    await vi.waitFor(() => expect(hq.finish).toHaveBeenCalledTimes(1));
    expect(hq.loggerInfo).toHaveBeenCalledWith('离开播放页，投屏会话已收口', {});
  });

  it('没有会话时卸载不去发 Stop', async () => {
    const wrapper = mounted();
    hq.current.mockReturnValue(null);

    wrapper.unmount();
    await nextTick();

    expect(hq.finish).not.toHaveBeenCalled();
  });

  it('收口失败也不把异常抛给路由', async () => {
    const wrapper = mounted();
    await sheet!.pick(DEVICE);
    hq.finish.mockRejectedValueOnce(new Error('桥断了'));

    wrapper.unmount();
    await vi.waitFor(() => expect(hq.finish).toHaveBeenCalled());
    expect(hq.loggerInfo).not.toHaveBeenCalled();
  });
});

describe('系统分享作为第二选择', () => {
  it('没有地址时只提示，不唤起系统面板', async () => {
    playbackValue = null;
    const wrapper = mounted();

    await sheet!.shareViaSystem();

    expect(hq.cast).not.toHaveBeenCalled();
    expect(hq.toastInfo).toHaveBeenCalledWith('暂无可投屏的内容');
    wrapper.unmount();
  });

  it('分片流报 x-mpegURL，其余按视频通配；被取消与没目标各有各的说法', async () => {
    const wrapper = mounted();
    hq.cast.mockResolvedValue({ started: true });

    await sheet!.shareViaSystem();
    expect(hq.cast).toHaveBeenCalledWith({
      kind: 'url',
      url: 'https://cdn.example.com/a.mp4',
      mime: 'video/*',
      title: '某剧 第 1 集',
      linkedUrl: 'https://cdn.example.com/a.mp4',
    });

    playbackValue = { ...playbackValue!, url: 'https://cdn.example.com/a.m3u8', format: 'hls' };
    await sheet!.shareViaSystem();
    expect(hq.cast.mock.calls[1][0].mime).toBe('application/x-mpegURL');

    hq.cast.mockResolvedValueOnce({ started: false, reason: 'canceled' });
    await sheet!.shareViaSystem();
    expect(hq.toastInfo).toHaveBeenLastCalledWith('已取消投屏');

    hq.cast.mockResolvedValueOnce({ started: false, reason: 'unsupported-platform' });
    await sheet!.shareViaSystem();
    expect(hq.toastInfo).toHaveBeenLastCalledWith('未找到可用的投屏目标');

    hq.cast.mockRejectedValueOnce(new Error('分享通道炸了'));
    await sheet!.shareViaSystem();
    expect(hq.toastInfo).toHaveBeenLastCalledWith('分享通道炸了');
    wrapper.unmount();
  });
});
