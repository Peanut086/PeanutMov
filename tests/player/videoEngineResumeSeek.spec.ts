/**
 * VideoEngine 续播定位测试（P0-1 遗留③）
 *
 * 真机读数（12-07 华为 DCO-AL00）：原生引擎 `prepare startPositionMs=1265411` 超时回退
 * WebView 后，界面从 `00:00` 起播——续播位置整轮丢失。根因不在回退链，而在
 * `VideoEngine.seek()` 拿 `getDuration()` 的 0 当上界：HLS 在 `loadedmetadata` 时时长常常
 * 还是 NaN，`Math.min(1265, 0)` 把目标压成 0。
 *
 * 断言的是「位置不丢」，不是措辞：时长未到先记账，等 `durationchange` 落地；时长已知就地定位。
 */
import { describe, expect, it, vi } from 'vitest';

import { VideoEngine } from '@/player/VideoEngine';
import type { PlaybackSource } from '@/types';

function makeEngine(): VideoEngine {
  return new VideoEngine({
    onLoadedMetadata: vi.fn(),
    onTimeUpdate: vi.fn(),
    onPlay: vi.fn(),
    onPause: vi.fn(),
    onWaiting: vi.fn(),
    onPlaying: vi.fn(),
    onEnded: vi.fn(),
    onError: vi.fn(),
  });
}

/**
 * 复刻 WebView 的行为：时长没到之前，对 `currentTime` 的写入被元素丢掉。
 * 直接写 happy-dom 的默认实现测不出「静默丢弃」这条真实失效路径。
 */
function stubMedia(video: HTMLVideoElement, initialDuration: number) {
  let duration = initialDuration;
  let currentTime = 0;
  Object.defineProperty(video, 'duration', {
    configurable: true,
    get: () => duration,
    set: (value: number) => {
      duration = value;
    },
  });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      if (Number.isFinite(duration) && duration > 0) currentTime = value;
    },
  });
  Object.defineProperty(video, 'readyState', {
    configurable: true,
    get: () => 1,
  });
  return {
    get time() {
      return currentTime;
    },
    setDuration(value: number) {
      duration = value;
    },
  };
}

function source(): PlaybackSource {
  return {
    url: 'https://a.com/vod/10.m3u8',
    format: 'hls',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: null,
    expiresAt: null,
    isLocal: false,
  };
}

describe('VideoEngine 续播定位', () => {
  it('时长未知时 seek 不被夹成 0，durationchange 到来后补上目标位置', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, NaN);

    engine.seek(1265);
    // 元素此刻接不住定位（写进去会被丢），但目标必须还记着
    expect(media.time).toBe(0);

    media.setDuration(2817);
    engine.video.dispatchEvent(new Event('durationchange'));

    expect(engine.video.currentTime).toBe(1265);
    engine.destroy();
  });

  it('loadedmetadata 也补一次：Android WebView 不一定再发 durationchange', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, NaN);

    engine.seek(1265);
    media.setDuration(2817);
    engine.video.dispatchEvent(new Event('loadedmetadata'));

    expect(engine.video.currentTime).toBe(1265);
    engine.destroy();
  });

  it('时长已知时立即定位，不等后续事件', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, 2817);

    engine.seek(1265);

    expect(media.time).toBe(1265);
    engine.destroy();
  });

  it('越界目标仍被时长夹住', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, 100);

    engine.seek(500);

    expect(media.time).toBe(100);
    engine.destroy();
  });

  it('挂起的定位只补一次：用户已经走过去就不再拽回来', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, NaN);

    engine.seek(1265);
    media.setDuration(2817);
    engine.video.dispatchEvent(new Event('durationchange'));
    const first = engine.video.currentTime;

    // 播放推进后再次触发事件（换清晰度、缓冲恢复都会发）
    Object.defineProperty(engine.video, 'currentTime', {
      configurable: true,
      get: () => 2000,
      set: () => {
        throw new Error('不应再被补写');
      },
    });
    engine.video.dispatchEvent(new Event('durationchange'));

    expect(first).toBe(1265);
    engine.destroy();
  });

  it('换源作废挂起的定位：新流的时长不该继承上一条的目标位置', () => {
    const engine = makeEngine();
    const media = stubMedia(engine.video, NaN);

    engine.seek(1265);
    void engine.load(source()).catch(() => undefined);
    media.setDuration(2817);
    engine.video.dispatchEvent(new Event('durationchange'));

    expect(media.time).toBe(0);
    engine.destroy();
  });
});
