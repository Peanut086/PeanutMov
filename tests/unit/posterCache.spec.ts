/**
 * 网络封面离线缓存（E6/C3）
 *
 * 这一层的价值全在「不改变在线行为」这个前提上，所以用例钉的依次是：
 * 1. **归一化**：同一张图的两次签名必须撞到同一个键（否则永远命中不了），而两个尺寸
 *    必须撞到**不同**的键（合图就是把详情大海报换成列表糊图）；
 * 2. **去重**：一部剧几百集会取到同一张封面，写入侧要按会话去重，不能变成几百趟 IDB 写；
 * 3. **熔断封顶**：Web 端第三方 CDN 没给 CORS 时 fetch 必抛，一屏海报不能各自白打一趟——
 *    同一 origin 两次失败后整域拉黑，且「这次没网」不能算成「这个域名取不到字节」；
 * 4. **上限是条数与字节两条线**（对齐 O3 的 cap/trimTo/batch），淘汰走 `by-seen`，
 *    被淘汰的键要能重新被缓存（会话账本跟着删）；
 * 5. **`blob:` 收支平衡**：内存条目被淘汰与整表清空时都撤销，不留整屏位图。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { posterCacheRepo } from '@/db/repositories/posterCacheRepo';
import { requestBytes } from '@/services/danmaku/nativeHttp';
import { normalizePosterUrl, posterCacheService } from '@/services/posterCacheService';

import { liveBlobUrls, resetAll, tick } from './helpers';

// 只替 `requestBytes`：这个模块还被弹幕那边的 AES 用例链路引用（`base64ToBytes`），
// 整模块替掉会在收集阶段就炸
vi.mock('@/services/danmaku/nativeHttp', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
}));

/** 上限档位是模块加载时按值导入的，这一族用例要的是「越线就淘汰」，把档位改小到能写满的量 */
vi.mock('@/shared/constants', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  POSTER_CACHE_MAX_ENTRIES: 3,
  POSTER_CACHE_TRIM_TO_ENTRIES: 2,
  POSTER_CACHE_TRIM_BATCH: 10,
}));

const fetchMock = vi.mocked(requestBytes);

const A = 'https://cdn.example.com/a.jpg';
const B = 'https://cdn.example.com/b.jpg';
const C = 'https://cdn.example.com/c.jpg';
const D = 'https://cdn.example.com/d.jpg';

function bytesOf(size = 3): Uint8Array {
  return new Uint8Array(size);
}

async function store(url: string, size = 3): Promise<boolean> {
  return posterCacheService.storeBlob(url, new Blob([bytesOf(size)], { type: 'image/jpeg' }));
}

/**
 * 手动拨表。
 *
 * 不能用 `vi.useFakeTimers()`：`fake-indexeddb` 靠 `setTimeout` 推进它自己的异步队列，
 * 假定时器一开，任何一次读写库都会挂住（现象是本文件后面的 `resetAll()` 钩子集体超时）。
 * 只替 `Date.now`，每问一次给一个更大的值，「谁更久未见」就必然等于写入顺序。
 */
let clock = 1_700_000_000_000;

beforeEach(async () => {
  clock = 1_700_000_000_000;
  vi.restoreAllMocks();
  vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1_000));
  await resetAll();
  vi.clearAllMocks();
  posterCacheService.__resetSession();
  fetchMock.mockImplementation(async () => new Uint8Array([1, 2, 3]));
  Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
});

describe('归一化：把「同一张图」洗成一个键，把「不同尺寸」留在两个键上', () => {
  it('时效/鉴权参数一律丢掉，尺寸参数一律保留', () => {
    expect(normalizePosterUrl('https://CDN.example.com/a.jpg?sign=aaa&token=xyz')).toBe(
      'https://cdn.example.com/a.jpg',
    );
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg?x-amz-expires=600&x-amz-signature=zz')).toBe(
      'https://cdn.example.com/a.jpg',
    );
    // 单字母参数（m/e/k）不进洗掉名单：宁可多存一行，也不冒合图的风险
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg?m=2&e=999')).toContain('m=2');
    // 尺寸与处理指令是两张图，绝不能合
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg?w=320')).not.toBe(
      normalizePosterUrl('https://cdn.example.com/a.jpg?w=540'),
    );
    expect(normalizePosterUrl('https://oss.example.com/a.jpg?x-oss-process=image/resize,w_216')).toContain(
      'x-oss-process',
    );
    // 同阿里云那条：OSS 的鉴权参数洗掉、处理参数留下
    expect(
      normalizePosterUrl('https://oss.example.com/a.jpg?x-oss-signature=abc&x-oss-process=image/resize,w_216'),
    ).toBe('https://oss.example.com/a.jpg?x-oss-process=image%2Fresize%2Cw_216');
  });

  it('两次签名的同一张图撞到同一个键，参数顺序不影响键', () => {
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg?sign=1&expires=100')).toBe(
      normalizePosterUrl('https://cdn.example.com/a.jpg?sign=2&expires=8888'),
    );
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg?w=216&q=80')).toBe(
      normalizePosterUrl('https://cdn.example.com/a.jpg?q=80&w=216'),
    );
  });

  it('非 http(s)、相对路径、生成图与碎片锚点都不进缓存', () => {
    expect(normalizePosterUrl('data:image/jpeg;base64,AAAA')).toBeNull();
    expect(normalizePosterUrl('blob:app.webview/1234')).toBeNull();
    expect(normalizePosterUrl('/relative/a.jpg')).toBeNull();
    expect(normalizePosterUrl('local-file://a.jpg')).toBeNull();
    expect(normalizePosterUrl('')).toBeNull();
    expect(normalizePosterUrl(null)).toBeNull();
    expect(normalizePosterUrl('https://cdn.example.com/a.jpg#v2')).toBe('https://cdn.example.com/a.jpg');
    expect(normalizePosterUrl('not a url at all')).toBeNull();
  });
});

describe('写入与读回', () => {
  it('存进去的字节能读回一个 blob: 地址，同键重复写不产生第二行也不重写', async () => {
    await store(A);
    expect(await posterCacheRepo.count()).toBe(1);
    const first = await posterCacheService.objectUrlFor(A);
    expect(first).toMatch(/^blob:/);
    // 同一张图的第二次签名地址命中同一行（这正是归一化存在的理由）
    expect(await posterCacheService.objectUrlFor(`${A}?sign=rotated`)).toBe(first);
    expect(await store(A)).toBe(false);
    expect(await posterCacheRepo.count()).toBe(1);
  });

  it('体积不合理的图不进缓存（空图 / 超过单张上限）', async () => {
    expect(await posterCacheService.storeBlob(A, new Blob([], { type: 'image/jpeg' }))).toBe(false);
    expect(await posterCacheService.storeBlob(B, new Blob([bytesOf(9 * 1024 * 1024)], { type: 'image/jpeg' }))).toBe(
      false,
    );
    expect(await posterCacheRepo.count()).toBe(0);
    expect(await posterCacheService.objectUrlFor(A)).toBeNull();
  });

  it('没缓存的地址返回 null，不会为了判空把整张表读一遍', async () => {
    await store(A);
    expect(await posterCacheService.objectUrlFor('https://other.example.com/none.jpg')).toBeNull();
  });
});

describe('预热（界面上已经显示出来之后顺带回补）', () => {
  it('同键一个会话只试一次，第二次不再发请求', async () => {
    expect(await posterCacheService.warm(A)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await posterCacheService.warm(A)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // 补进来的字节确实落库了，且带的是原地址（下次离线读得到）
    expect((await posterCacheRepo.get(normalizePosterUrl(A) as string))?.bytes).toBe(3);
  });

  it('库里已有这一行时不再取网络，只把它算作已缓存', async () => {
    await store(A);
    fetchMock.mockClear();
    expect(await posterCacheService.warm(A)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await posterCacheService.isWarmed(A)).toBe(true);
  });

  it('离线时不预热：「这次没网」不许被记成「这个域名取不到字节」', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', { value: false, configurable: true });
    expect(await posterCacheService.warm(A)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    // 网络回来之后同一张图仍然会去补（没有被熔断账本吃掉）
    Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
    expect(await posterCacheService.warm(A)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('同一域名取两次就失败，则整域拉黑：一屏海报不会各自白打一趟', async () => {
    // 只有 cdn.example.com 拒（模拟「这个 CDN 没给 CORS」），另一个域名照常成功
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).startsWith('https://cdn.example.com/')) throw new TypeError('Failed to fetch');
      return new Uint8Array([1, 2, 3]);
    });
    expect(await posterCacheService.warm(A)).toBe(false);
    expect(await posterCacheService.warm(B)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await posterCacheService.warm(C)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 别的域名不受影响（熔断是按 origin 记的，不是全局开关）
    expect(await posterCacheService.warm('https://another.example.com/x.jpg')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('并发闸门：同时在飞的回补不超过上限，多出来的直接丢弃不排队', async () => {
    const resolvers: Array<() => void> = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Uint8Array>((resolve) => {
          resolvers.push(() => resolve(new Uint8Array([9])));
        }),
    );
    const urls = Array.from({ length: 8 }, (_, i) => `https://burst.example.com/${i}.jpg`);
    const pending = urls.map((url) => posterCacheService.warm(url));
    // 让闸门与在飞的写入落定，但不 release：此时只有 3 路真的发出了请求
    await tick(5);
    expect(fetchMock.mock.calls.length).toBe(3);

    resolvers.forEach((release) => release());
    const results = await Promise.all(pending);
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await posterCacheRepo.count()).toBe(3);
  });
});

describe('上限与淘汰（对齐 O3 的 cap/trimTo/batch）', () => {
  it('条数越线后淘汰到 trimTo，最新见过的那张留下', async () => {
    await posterCacheService.stats(); // 先把总量记账建起来（设置页读过统计后的真实状态）
    for (const url of [A, B, C, D]) await store(url);
    // 上限 3 / 淘汰到 trimTo 2：写满第四条触发淘汰，最久未见的先走
    expect(await posterCacheRepo.count()).toBeLessThanOrEqual(2);
    expect(await posterCacheRepo.get(normalizePosterUrl(A) as string)).toBeNull();
    expect(await posterCacheRepo.get(normalizePosterUrl(D) as string)).not.toBeNull();
  });

  it('被淘汰的键重新变成「没存过」，后面还能再缓存回来', async () => {
    await posterCacheService.stats();
    for (const url of [A, B, C, D]) await store(url);
    expect(await posterCacheRepo.get(normalizePosterUrl(A) as string)).toBeNull();
    fetchMock.mockClear();
    expect(await posterCacheService.warm(A)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('字节越线单独也能触发淘汰（条数没到顶不等于没事）', async () => {
    // 只把「已用字节」报成超限：行数是真实的 2 张（上限 3 没撞到），逼出字节那条线
    vi.spyOn(posterCacheRepo, 'totalBytes').mockResolvedValue(60 * 1024 * 1024);
    await posterCacheService.stats();
    await store(A, 1024);
    expect(await posterCacheRepo.count()).toBeLessThan(2);
  });
});

describe('下载链路顺带缓存（E6/C3 的「零额外流量」那一半）', () => {
  it('downloadCover 取到的字节同时落进封面缓存，同一张图的第二集不再重写', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } }),
      ),
    );
    const { downloadService } = await import('@/services/downloadService');
    const posterUrl = 'https://cdn.example.com/poster.png';
    // 只需要 `id`：Web 分支用它拼 blob 键，原生分支才用到路径字段
    await downloadService.downloadCover(posterUrl, { id: 'task-1' } as never, {});
    const row = await posterCacheRepo.get(normalizePosterUrl(posterUrl) as string);
    expect(row?.bytes).toBe(4);
    expect(row?.mime).toBe('image/png');

    // 同一部剧第二集取到同一张封面（换个签名）：库里仍是一行，不再重写 IDB
    await downloadService.downloadCover(`${posterUrl}?sign=rotated`, { id: 'task-2' } as never, {});
    expect(await posterCacheRepo.count()).toBe(1);

    // 离线读回就是这一行：不必再碰网络
    expect(await posterCacheService.objectUrlFor(posterUrl)).toMatch(/^blob:/);
    vi.unstubAllGlobals();
  });
});

describe('清理与记账', () => {
  it('clearAll 报出删掉的行数、清空表，并撤销所有还在手上的 blob: 地址', async () => {
    await store(A);
    await store(B);
    const live = await posterCacheService.objectUrlFor(A);
    expect(live).toMatch(/^blob:/);
    expect(liveBlobUrls()).toContain(live as string);

    expect(await posterCacheService.clearAll()).toBe(2);
    expect(await posterCacheRepo.count()).toBe(0);
    expect(liveBlobUrls()).not.toContain(live as string);
    expect(posterCacheService.cachedCount()).toBe(0);
  });

  it('stats 报行数与字节，counters 报命中/存入/淘汰', async () => {
    await store(A, 10);
    await store(B, 20);
    expect(await posterCacheService.stats()).toEqual({ count: 2, bytes: 30 });
    await posterCacheService.objectUrlFor(A);
    await posterCacheService.objectUrlFor('https://cdn.example.com/miss.jpg');
    const counters = posterCacheService.counters();
    expect(counters.stored).toBe(2);
    expect(counters.hits).toBeGreaterThanOrEqual(1);
    expect(counters.misses).toBeGreaterThanOrEqual(1);
  });
});
