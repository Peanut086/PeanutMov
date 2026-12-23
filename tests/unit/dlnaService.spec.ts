/**
 * F08 客厅投屏服务的三条口径（单元测试，不连原生）
 *
 * 1. **交出去的东西按稳定性排序**：本机成品 > 可直连远端 > 手机中转；本机中转的分片流
 *    直接拒绝（电视够不着回环地址，硬投得到一个连得上却放不出的电视）。
 * 2. **失败不留尾巴**：电视没接住就立刻作废刚登记的 token，收口时先取位置再发 Stop。
 * 3. **地址不外流**：拒绝文案与日志里都不许出现 controlUrl / token URL / 上游地址，
 *    这条红线在 12-22 的脱敏并表里是硬要求，所以用带暗号的真实形态地址当夹具。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CAST_REFUSAL_TEXT,
  chooseDelivery,
  clockOf,
  createDlnaService,
  isLoopbackUrl,
  type DlnaServiceDeps,
} from '@/services/dlnaService';
import { logger } from '@/shared/logger';
import type { PlaybackSource } from '@/types';

const LAN_URL = 'http://192.168.77.20:45123/m/0f1e2d3c4b5a6789abcdef0112233445';
const TOKEN = '0f1e2d3c4b5a6789abcdef0112233445';
const CONTROL_URL = 'http://192.168.77.31:49152/avtran.xml';
/** 上游地址带签名：出现在任何对外文案或日志里都算越界 */
const UPSTREAM = 'https://cdn.example.com/movie.mp4?sign=TOPSECRET';

function playback(over: Partial<PlaybackSource> = {}): PlaybackSource {
  return {
    url: UPSTREAM,
    format: 'mp4',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: '1080P',
    expiresAt: null,
    isLocal: false,
    ...over,
  };
}

function setNative(on: boolean): void {
  const globalObject = globalThis as { Capacitor?: unknown };
  if (!on) {
    delete globalObject.Capacitor;
    return;
  }
  globalObject.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
}

afterEach(() => {
  setNative(false);
  vi.restoreAllMocks();
});

describe('交付方式的选择（本机成品优先，分片中转拒绝）', () => {
  it('已下载的成品走本机文件，MIME 按产物扩展名给', () => {
    const delivery = chooseDelivery(playback({ isLocal: true, localPath: 'downloads/某剧/01.mkv' }));

    expect(delivery).toEqual({ mode: 'file', target: 'downloads/某剧/01.mkv', mime: 'video/x-matroska' });
  });

  it('认不出容器时保留 video/* 通配，不冒充具体封装', () => {
    const delivery = chooseDelivery(playback({ isLocal: true, localPath: 'downloads/x/no-ext' }));

    expect(delivery && 'mode' in delivery && delivery.mode).toBe('file');
    expect(delivery && 'mime' in delivery && delivery.mime).toBe('video/mp4');
  });

  it('content:// 与 blob 产物都拒绝，各说各的下一步', () => {
    expect(chooseDelivery(playback({ isLocal: false, localScheme: 'content' }))).toEqual({
      refusal: 'content-source',
    });
    expect(chooseDelivery(playback({ url: 'blob:https://app/1234' }))).toEqual({ refusal: 'blob-source' });
  });

  it('没有播放源与没有可用地址是两回事', () => {
    expect(chooseDelivery(null)).toEqual({ refusal: 'no-playback' });
    expect(chooseDelivery(playback({ url: 'rtmp://example.com/live' }))).toEqual({ refusal: 'no-url' });
  });

  it('本机代理出来的分片流拒绝，非分片仍走手机中转', () => {
    expect(
      chooseDelivery(playback({ url: 'http://127.0.0.1:9978/p/abc', format: 'hls' })),
    ).toEqual({ refusal: 'local-loop-hls' });

    const relay = chooseDelivery(playback({ url: 'http://127.0.0.1:9978/p/abc' }));
    expect(relay).toEqual({ mode: 'upstream', target: 'http://127.0.0.1:9978/p/abc', mime: 'video/mp4' });
  });

  it('源站要求带请求头时走中转，并把头一起交给原生', () => {
    setNative(true);
    const withHeaders = playback({ headers: { Referer: 'https://src.example/' } });

    expect(chooseDelivery(withHeaders)).toEqual({
      mode: 'upstream',
      target: UPSTREAM,
      headers: { Referer: 'https://src.example/' },
      mime: 'video/mp4',
    });
  });

  it('裸地址在 Web 上直连：电视自己能取就不要拖累手机', () => {
    setNative(false);

    expect(chooseDelivery(playback())).toEqual({ mode: 'direct', target: UPSTREAM, mime: 'video/mp4' });
  });
});

describe('回环判定与时钟写法（Seek 目标必须能被渲染器读懂）', () => {
  it('只认 127./localhost/[::1]，域名尾巴蹭到不算', () => {
    expect(isLoopbackUrl('http://127.0.0.1:9978/p/x')).toBe(true);
    expect(isLoopbackUrl('http://localhost:8080/x')).toBe(true);
    expect(isLoopbackUrl('http://[::1]:8080/x')).toBe(true);
    expect(isLoopbackUrl('http://notlocalhost.com/x')).toBe(false);
    expect(isLoopbackUrl('http://192.168.1.9/x')).toBe(false);
    expect(isLoopbackUrl('https://127.0.0.1.x.example.com/')).toBe(false);
    expect(isLoopbackUrl('blob:app')).toBe(false);
    expect(isLoopbackUrl('')).toBe(false);
  });

  it('负数、NaN、无穷都落到 00:00:00，不猜一个位置', () => {
    expect(clockOf(0)).toBe('00:00:00');
    expect(clockOf(75)).toBe('00:01:15');
    expect(clockOf(3661.9)).toBe('01:01:01');
    expect(clockOf(-30)).toBe('00:00:00');
    expect(clockOf(Number.NaN)).toBe('00:00:00');
    expect(clockOf(Number.POSITIVE_INFINITY)).toBe('00:00:00');
  });

  it('拒绝文案都不含地址，且都给了下一步', () => {
    for (const [reason, text] of Object.entries(CAST_REFUSAL_TEXT)) {
      expect(text, reason).toBeTruthy();
      expect(text, reason).not.toMatch(/https?:|127\.0\.0\.1|TOPSECRET/);
    }
  });
});

interface Recorder {
  deps: DlnaServiceDeps;
  /** 调用序列，用来钉「先取位置再发 Stop」这类时序不变量 */
  trace: string[];
  controlResults: Array<{ ok: boolean; status: number; error?: string }>;
  positionResults: Array<{ state: string; relTimeSec: number; durationSec: number; error?: string }>;
}

function fakeDeps(over: Partial<DlnaServiceDeps> = {}): Recorder {
  const trace: string[] = [];
  const controlResults: Array<{ ok: boolean; status: number; error?: string }> = [];
  const positionResults: Array<{ state: string; relTimeSec: number; durationSec: number; error?: string }> = [];
  const deps: DlnaServiceDeps = {
    isSupported: async () => true,
    discover: async () => ({ devices: [] }),
    stopDiscover: async () => {
      trace.push('stopDiscover');
    },
    openMedia: async () => {
      trace.push('openMedia');
      return { url: LAN_URL, token: TOKEN, port: 45123 };
    },
    revoke: async () => {
      trace.push('revoke');
      return true;
    },
    closeSession: async () => {
      trace.push('closeSession');
    },
    control: async (options) => {
      trace.push(`control:${options.action}:${options.target ?? options.uri ?? ''}`);
      return controlResults.shift() ?? { ok: true, status: 200 };
    },
    position: async () => {
      trace.push('position');
      return (
        positionResults.shift() ?? { state: 'PLAYING', relTimeSec: 120, durationSec: 1200, error: undefined }
      );
    },
    now: () => 1_700_000_000_000,
    ...over,
  };
  return { deps, trace, controlResults, positionResults };
}

const DEVICE = {
  udn: 'uuid-renderer-1',
  name: '客厅电视',
  controlUrl: CONTROL_URL,
  rcControlUrl: '',
  hostLabel: '192.168.77.31',
};

describe('会话机：登记、失败回收、收口时序', () => {
  it('本机成品投出去要登记局域网地址，并把 token 记进会话', async () => {
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);

    const result = await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'downloads/x/01.mp4' }),
      title: '某剧 第 1 集',
      durationSec: 1200,
    });

    expect(result).toEqual({ ok: true, mode: 'file' });
    expect(trace).toEqual(['openMedia', `control:SetAVTransportURI:${LAN_URL}`, 'control:Play:']);
    const session = service.current();
    expect(session?.uri).toBe(LAN_URL);
    expect(session?.token).toBe(TOKEN);
    expect(session?.startedAt).toBe(1_700_000_000_000);
  });

  it('直连模式不起局域网服务：电视自己能取就不占手机上行', async () => {
    setNative(false);
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);

    expect(await service.start({ device: DEVICE, playback: playback(), title: 't' })).toEqual({
      ok: true,
      mode: 'direct',
    });
    expect(trace).toEqual([`control:SetAVTransportURI:${UPSTREAM}`, 'control:Play:']);
    expect(service.current()?.token).toBeNull();
  });

  it('电视没接住地址就作废 token，并把原生给的原因原样递回去', async () => {
    const { deps, trace, controlResults } = fakeDeps();
    controlResults.push({ ok: false, status: 500, error: '渲染器返回 500' });
    const service = createDlnaService(deps);

    const result = await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'downloads/x/01.mp4' }),
      title: 't',
    });

    expect(result).toEqual({ ok: false, reason: 'bridge-failed', message: '渲染器返回 500' });
    expect(trace).toEqual(['openMedia', `control:SetAVTransportURI:${LAN_URL}`, 'revoke']);
    expect(service.current()).toBeNull();
  });

  it('接住了却没开始放，同样要回收 token', async () => {
    const { deps, trace, controlResults } = fakeDeps();
    controlResults.push({ ok: true, status: 200 }, { ok: false, status: 0 });
    const service = createDlnaService(deps);

    const result = await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'downloads/x/01.mp4' }),
      title: 't',
    });

    expect(result.ok).toBe(false);
    expect(trace[trace.length - 1]).toBe('revoke');
  });

  it('登记失败时不再发 SOAP：局域网地址都没拿到，控制它也没意义', async () => {
    const { deps, trace, controlResults } = fakeDeps();
    controlResults.push({ ok: true, status: 200 });
    const service = createDlnaService({
      ...deps,
      openMedia: async () => ({ error: '没找到可用的局域网地址' }),
    });

    const result = await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'a.mp4' }),
      title: 't',
    });

    expect(result).toEqual({ ok: false, reason: 'bridge-failed', message: '没找到可用的局域网地址' });
    expect(trace).toEqual([]);
  });

  it('没有控制地址的设备当作未选中，报「还没选中电视」', async () => {
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);

    expect(
      await service.start({ device: { ...DEVICE, controlUrl: '' }, playback: playback(), title: 't' }),
    ).toEqual({ ok: false, reason: 'no-device', message: CAST_REFUSAL_TEXT['no-device'] });
    expect(trace).toEqual([]);
  });

  it('收口要先读位置再发 Stop，停完就读不到续播点了', async () => {
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);
    await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'a.mp4' }),
      title: 't',
      durationSec: 1200,
    });
    trace.length = 0;

    expect(await service.finish()).toEqual({ handedBackSec: 120 });
    expect(trace).toEqual(['position', 'control:Stop:', 'revoke', 'closeSession']);
    expect(service.current()).toBeNull();
    // 二次收口是幂等的空操作，不该再给电视发一条 Stop
    expect(await service.finish()).toEqual({ handedBackSec: 0 });
    expect(trace).toHaveLength(4);
  });

  it('渲染器把位置报成 0 时不假装能续播', async () => {
    const { deps, positionResults } = fakeDeps();
    const service = createDlnaService(deps);
    await service.start({ device: DEVICE, playback: playback({ isLocal: true, localPath: 'a.mp4' }), title: 't' });
    positionResults.push({ state: 'PLAYING', relTimeSec: 0, durationSec: 0 });

    expect(await service.finish()).toEqual({ handedBackSec: 0 });
  });

  it('没有会话时遥控只说「还没选中电视」，一条 SOAP 都不发', async () => {
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);

    expect(await service.send('Pause')).toEqual({ ok: false, error: CAST_REFUSAL_TEXT['no-device'] });
    expect(await service.seekTo(10)).toEqual({ ok: false, error: CAST_REFUSAL_TEXT['no-device'] });
    expect(await service.nudge(30)).toEqual({ ok: false, error: CAST_REFUSAL_TEXT['no-device'] });
    expect(await service.readPosition()).toBeNull();
    expect(trace).toEqual([]);
  });
});

describe('进度微调与发现结果的隐私口径', () => {
  it('按电视当前位置加减，并夹在片长以内', async () => {
    const { deps, trace } = fakeDeps();
    const service = createDlnaService(deps);
    await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'a.mp4' }),
      title: 't',
      durationSec: 1200,
    });
    trace.length = 0;

    expect(await service.nudge(30)).toEqual({ ok: true });
    expect(trace[0]).toBe('position');
    expect(trace[1]).toBe('control:Seek:00:02:30');

    await service.nudge(5_000);
    expect(trace[3]).toBe('control:Seek:00:20:00');
  });

  it('读不到位置就按 0 起算：宁可少跳也不把进度推到片尾', async () => {
    const { deps, trace, positionResults } = fakeDeps();
    positionResults.push({ state: 'unknown', relTimeSec: 900, durationSec: 1200, error: '超时' });
    const service = createDlnaService(deps);
    await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'a.mp4' }),
      title: 't',
      durationSec: 1200,
    });
    trace.length = 0;

    await service.nudge(30);
    expect(trace[1]).toBe('control:Seek:00:00:30');
  });

  it('只回位置不回传输态的电视，快进仍按真实位置起算', async () => {
    // 真机实测：规范把传输态放在 GetTransportInfo 里，合规电视的 GetPositionInfo 不带它。
    // 旧口径把「态读不到」当成「位置读不到」，70 秒处点快进 30 秒会把电视倒回 00:00:30。
    const { deps, trace, positionResults } = fakeDeps();
    const service = createDlnaService(deps);
    await service.start({
      device: DEVICE,
      playback: playback({ isLocal: true, localPath: 'a.mp4' }),
      title: 't',
      durationSec: 1200,
    });
    positionResults.push({ state: 'unknown', relTimeSec: 70, durationSec: 1200 });
    trace.length = 0;

    await service.nudge(30);
    expect(trace[1]).toBe('control:Seek:00:01:40');
  });

  it('发现结果只留有控制地址的设备，日志里既不出现地址也不出现 token', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const { deps } = fakeDeps({
      discover: async () => ({
        devices: [
          { ...DEVICE, controlUrl: CONTROL_URL },
          { ...DEVICE, udn: 'uuid-no-av', name: '音响', controlUrl: '' },
        ],
        notice: '部分设备未响应',
      }),
    });
    const service = createDlnaService(deps);

    const result = await service.scan(2000);

    expect(result.devices.map((d) => d.udn)).toEqual(['uuid-renderer-1']);
    expect(result.notice).toBe('部分设备未响应');
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/192\.168|http|TOPSECRET|0f1e2d3c/);
  });

  it('桥不支持时报「通道没起来」，不去发组播', async () => {
    const discover = vi.fn(async () => ({ devices: [DEVICE] }));
    const { deps } = fakeDeps({ isSupported: async () => false, discover });
    const service = createDlnaService(deps);

    expect(await service.scan()).toEqual({ devices: [], error: CAST_REFUSAL_TEXT['bridge-failed'] });
    expect(discover).not.toHaveBeenCalled();
  });
});
