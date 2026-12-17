/**
 * LocalProxy 的像素代理出口（C-09 氛围光 B2）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { proxyMock } = vi.hoisted(() => ({ proxyMock: vi.fn() }));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ proxy: proxyMock }),
}));

import { isLocalProxyUrl, pixelProxyUrl } from '@/native/localProxy';

beforeEach(() => {
  proxyMock.mockReset();
});

describe('isLocalProxyUrl 本地代理地址识别', () => {
  it('认得回环代理地址', () => {
    expect(isLocalProxyUrl('http://127.0.0.1:45678/p/abc123')).toBe(true);
    expect(isLocalProxyUrl('http://127.0.0.1:45678/p/abc/encoded')).toBe(true);
  });

  it('远端直链与其它本机地址不算', () => {
    expect(isLocalProxyUrl('https://cdn.example.com/vod/1.mp4')).toBe(false);
    expect(isLocalProxyUrl('http://127.0.0.1:8080/other')).toBe(false);
    expect(isLocalProxyUrl('https://127.0.0.1:45678/p/abc')).toBe(false);
  });
});

describe('pixelProxyUrl 像素代理登记', () => {
  it('无请求头时只交 url，headers 为 undefined', async () => {
    proxyMock.mockResolvedValue({ url: 'http://127.0.0.1:45678/p/abc' });
    await expect(pixelProxyUrl('https://cdn.example.com/1.mp4')).resolves.toBe(
      'http://127.0.0.1:45678/p/abc',
    );
    expect(proxyMock).toHaveBeenCalledWith({
      url: 'https://cdn.example.com/1.mp4',
      headers: undefined,
    });
  });

  it('有请求头时一并登记（代理据此注入防盗链头）', async () => {
    proxyMock.mockResolvedValue({ url: 'http://127.0.0.1:45678/p/abc' });
    await pixelProxyUrl('https://cdn.example.com/1.mp4', { Referer: 'https://example.com/' });
    expect(proxyMock).toHaveBeenCalledWith({
      url: 'https://cdn.example.com/1.mp4',
      headers: { Referer: 'https://example.com/' },
    });
  });

  it('插件失败返回 null（调用方据此退回直连）', async () => {
    proxyMock.mockRejectedValue(new Error('not implemented'));
    await expect(pixelProxyUrl('https://cdn.example.com/1.mp4')).resolves.toBeNull();
  });
});
