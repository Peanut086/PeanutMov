import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { requestBytes } from '@/services/danmaku/nativeHttp';
import { authedPosterService } from '@/services/authedPosterService';
import { __resetPaletteCache, loadPosterImage, paletteForPoster, peekPalette } from '@/services/paletteService';

/**
 * 取色通路的鉴权出头（B4 封面 401 的第二条旁路径）
 *
 * 真机 12-03 读到：WebDAV 详情页海报在取色通路上的请求是 Dalvik UA 且 `auth:"absent"` → 401，
 * 于是取色永远拿到 null。修法是**只给「取字节」这一步出头**，缓存键继续用原地址——
 * 把 `blob:` 当键的话每条记录都是会话级随机，落库等于写垃圾，色相墙的负记录也会失效。
 *
 * 钉的三条：带 sourceId 时请求真出了头；不带（或未登记源）时与改动前逐字节一致；
 * 结论仍按原地址读写。
 */
vi.mock('@/db/repositories/kvRepo', () => ({
  kvRepo: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
}));

vi.mock('@/services/danmaku/nativeHttp', () => ({
  requestBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
}));

vi.mock('@/services/authedPosterService', () => ({
  authedPosterService: { headersFor: vi.fn(async () => null) },
}));

const SAMPLE_PIXELS = 36 * 54;
const AUTHED_URL = 'https://dav.example.com/TV/poster.jpg';
const DAV_HEADERS = { Authorization: 'Basic ZGF2OnRlc3QxMjM0' };
/** 真实语义：只有登记过且备得出头的源才有头，未登记的源（含省略）一律 null */
function stubAuthedSources(ids: string[]): void {
  vi.mocked(authedPosterService.headersFor).mockImplementation(async (id) =>
    id && ids.includes(id) ? DAV_HEADERS : null);
}

/** 假画布：整张都是同一个颜色，主色可预期（与 `paletteCache.spec` 同一套桩） */
function stubFlatColor(rgb: [number, number, number]): void {
  const data = new Uint8ClampedArray(SAMPLE_PIXELS * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgb[0];
    data[i + 1] = rgb[1];
    data[i + 2] = rgb[2];
    data[i + 3] = 255;
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        drawImage: vi.fn(),
        getImageData: () => ({ data, width: 36, height: 54 }),
      }) as unknown as CanvasRenderingContext2D,
  );
}

function bytesOptions(): { timeoutMs: number; retries: number; headers?: Record<string, string> } {
  const call = vi.mocked(requestBytes).mock.calls[0];
  return (call?.[1] ?? {}) as ReturnType<typeof bytesOptions>;
}

beforeEach(() => {
  __resetPaletteCache();
  stubFlatColor([255, 0, 0]);
  vi.mocked(kvRepo.get).mockReset();
  vi.mocked(kvRepo.get).mockResolvedValue(null);
  vi.mocked(kvRepo.set).mockReset();
  vi.mocked(kvRepo.set).mockResolvedValue(undefined);
  vi.mocked(requestBytes).mockReset();
  vi.mocked(requestBytes).mockResolvedValue(new Uint8Array([1, 2, 3]));
  vi.mocked(authedPosterService.headersFor).mockReset();
  vi.mocked(authedPosterService.headersFor).mockResolvedValue(null);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 36, height: 54 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('paletteForPoster 的鉴权出头', () => {
  it('登记为鉴权源的海报：取字节带头，源身份按原样传下去', async () => {
    stubAuthedSources(['dav-1']);

    await expect(paletteForPoster(AUTHED_URL, 'dav-1')).resolves.toMatchObject({ h: 0 });

    expect(authedPosterService.headersFor).toHaveBeenCalledWith('dav-1');
    expect(bytesOptions().headers).toEqual(DAV_HEADERS);
  });

  it('省略 sourceId（未登记源 / 站点源）：请求里没有 headers 字段，与改动前逐字节一致', async () => {
    await expect(paletteForPoster('https://cdn.example.com/a.jpg')).resolves.toMatchObject({ h: 0 });

    expect(authedPosterService.headersFor).toHaveBeenCalledWith(undefined);
    expect('headers' in bytesOptions()).toBe(false);
  });

  it('源没有凭据（出头为 null）：同样裸取，不留 `headers: undefined` 这种空壳', async () => {
    await expect(paletteForPoster(AUTHED_URL, 'dav-3')).resolves.toMatchObject({ h: 0 });
    expect('headers' in bytesOptions()).toBe(false);
  });

  it('缓存键仍是原地址：换源身份不会换键，负记录与主色都按原地址读写', async () => {
    stubAuthedSources(['dav-1', 'alist-1']);
    await paletteForPoster(AUTHED_URL, 'dav-1');

    const key = vi.mocked(kvRepo.set).mock.calls[0]?.[0] as string;
    expect(key).not.toContain('blob:');
    // 缓存里已有的结论，按原地址再问一次就能命中（与是否鉴权无关）
    vi.mocked(kvRepo.get).mockImplementation(async (k: string) =>
      k === key ? { h: 0, s: 1, l: 0.5 } : null);

    __resetPaletteCache();
    await expect(peekPalette(AUTHED_URL)).resolves.toEqual({ known: true, seed: { h: 0, s: 1, l: 0.5 } });
    expect(requestBytes).toHaveBeenCalledTimes(1);

    __resetPaletteCache();
    await expect(paletteForPoster(AUTHED_URL, 'alist-1')).resolves.toEqual({ h: 0, s: 1, l: 0.5 });
    expect(requestBytes).toHaveBeenCalledTimes(1);
  });

  it('401 抛错时不落负记录：出头补齐后下次进来还会再试', async () => {
    vi.mocked(requestBytes).mockRejectedValueOnce(new Error('HTTP 401'));
    await expect(paletteForPoster(AUTHED_URL, 'dav-1')).resolves.toBeNull();
    expect(kvRepo.set).not.toHaveBeenCalled();
  });
});

describe('loadPosterImage 的边界', () => {
  it('明信片取图暂未接源身份：仍然裸取（改动前后一致，不是漏改的静默失败）', async () => {
    stubAuthedSources(['dav-1']);

    await expect(loadPosterImage(AUTHED_URL)).resolves.toBeTruthy();

    expect(authedPosterService.headersFor).toHaveBeenCalledWith(undefined);
    expect('headers' in bytesOptions()).toBe(false);
  });
});
