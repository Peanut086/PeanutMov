/**
 * WebView `<video>` 的像素可读路径（C-09 氛围光 B2）
 *
 * Android 上跨域直链没开 CORS 会污染画布：先经 LocalProxy 回环转发（统一补 ACAO）
 * 并带 `crossOrigin=anonymous` 取样；代理链路失败就退回直连（不设 crossOrigin），
 * 保住播放本身。Web 端不代理、不设 crossOrigin，行为与旧版一致。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { VideoEngine } from '@/player/VideoEngine';
import type { PlaybackSource } from '@/types';

const { proxyMock, platformState } = vi.hoisted(() => ({
  proxyMock: vi.fn(),
  platformState: { android: true },
}));

vi.mock('@/shared/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/platform')>();
  return { ...actual, isAndroid: () => platformState.android };
});

vi.mock('@/native/localProxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/native/localProxy')>();
  return {
    ...actual,
    pixelProxyUrl: async (url: string, headers?: Record<string, string>) => {
      try {
        const result = (await proxyMock({ url, headers })) as { url?: string } | undefined;
        return result?.url ?? null;
      } catch {
        return null;
      }
    },
  };
});

const DIRECT = 'https://cdn.example.com/vod/1.mp4';
const PROXIED = 'http://127.0.0.1:45678/p/abc';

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

function source(overrides: Partial<PlaybackSource> = {}): PlaybackSource {
  return {
    url: DIRECT,
    format: 'mp4',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: null,
    expiresAt: null,
    isLocal: false,
    ...overrides,
  };
}

function stubError(video: HTMLVideoElement, code: number): void {
  Object.defineProperty(video, 'error', { configurable: true, value: { code, message: '' } });
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  proxyMock.mockReset();
  platformState.android = true;
});

describe('VideoEngine 像素代理路径', () => {
  it('Web 端：直连、不设 crossOrigin、不调代理', async () => {
    platformState.android = false;
    const engine = makeEngine();
    const loading = engine.load(source());
    expect(proxyMock).not.toHaveBeenCalled();
    expect(engine.video.src).toBe(DIRECT);
    expect(engine.video.hasAttribute('crossorigin')).toBe(false);

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('Android：经本地代理并设 crossOrigin=anonymous，画布可读像素', async () => {
    proxyMock.mockResolvedValue({ url: PROXIED });
    const engine = makeEngine();
    const loading = engine.load(source());
    await flush();

    expect(proxyMock).toHaveBeenCalledWith({ url: DIRECT, headers: {} });
    expect(engine.video.src).toBe(PROXIED);
    expect(engine.video.getAttribute('crossorigin')).toBe('anonymous');

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('Android：带防盗链头时一并交给代理注入', async () => {
    proxyMock.mockResolvedValue({ url: PROXIED });
    const engine = makeEngine();
    const headers = { Referer: 'https://example.com/' };
    const loading = engine.load(source({ headers }));
    await flush();

    expect(proxyMock).toHaveBeenCalledWith({ url: DIRECT, headers });
    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('Android：代理登记失败 → 退回直连且不设 crossOrigin，不影响播放', async () => {
    proxyMock.mockRejectedValue(new Error('plugin missing'));
    const engine = makeEngine();
    const loading = engine.load(source());
    await flush();

    expect(engine.video.src).toBe(DIRECT);
    expect(engine.video.hasAttribute('crossorigin')).toBe(false);

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('Android：代理地址加载失败 → 自动退回直连重试并成功', async () => {
    proxyMock.mockResolvedValue({ url: PROXIED });
    const engine = makeEngine();
    const loading = engine.load(source());
    await flush();
    expect(engine.video.src).toBe(PROXIED);

    stubError(engine.video, 4);
    engine.video.dispatchEvent(new Event('error'));
    expect(engine.video.src).toBe(DIRECT);
    expect(engine.video.hasAttribute('crossorigin')).toBe(false);

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('Android：直连兜底也失败才报错（按 MediaError 映射）', async () => {
    proxyMock.mockResolvedValue({ url: PROXIED });
    const engine = makeEngine();
    const loading = engine.load(source());
    await flush();

    stubError(engine.video, 4);
    engine.video.dispatchEvent(new Event('error'));
    stubError(engine.video, 4);
    engine.video.dispatchEvent(new Event('error'));

    await expect(loading).rejects.toMatchObject({ code: 'E_UNSUPPORTED_FORMAT' });
    engine.destroy();
  });

  it('已是本地代理地址（调用方按防盗链头代理过）：不重复登记，只补 crossOrigin', async () => {
    const engine = makeEngine();
    const loading = engine.load(source({ url: PROXIED }));
    expect(proxyMock).not.toHaveBeenCalled();
    expect(engine.video.src).toBe(PROXIED);
    expect(engine.video.getAttribute('crossorigin')).toBe('anonymous');

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('原生 HLS（<video> 直接吃 m3u8）不走像素代理：代理改写清单有历史踩坑', async () => {
    const engine = makeEngine();
    const loading = engine.load(source({ url: 'https://cdn.example.com/live/a.m3u8', format: 'hls' }));
    expect(proxyMock).not.toHaveBeenCalled();
    expect(engine.video.src).toBe('https://cdn.example.com/live/a.m3u8');
    expect(engine.video.hasAttribute('crossorigin')).toBe(false);

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });

  it('本地文件不走像素代理：直连原文地址、不设 crossOrigin', async () => {
    const engine = makeEngine();
    const loading = engine.load(
      source({ url: 'https://localhost/_capacitor_file_/a.mp4', isLocal: true }),
    );
    expect(proxyMock).not.toHaveBeenCalled();
    expect(engine.video.hasAttribute('crossorigin')).toBe(false);

    engine.video.dispatchEvent(new Event('loadedmetadata'));
    await loading;
    engine.destroy();
  });
});
