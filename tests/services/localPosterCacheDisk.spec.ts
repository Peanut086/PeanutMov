/**
 * 三级读图路径里的落盘那一级（MD-03 批次 D 消费侧）
 *
 * `tests/services/localPosterCache.spec.ts` 把批次 B 的四条纪律钉住了，但它跑在非原生环境，
 * 落盘一级天然是 no-op——所以那份用例证明不了「第二次启动只花一次 readdir」。
 * 这里把 `localPosterDisk` 换成可控假账，专钉批次 D 新增的接缝：
 * - **顺序**：内存 → 盘 → SAF。内存命中连盘都不该问；盘命中绝不碰桥。
 * - **写回的键与批次 B 同一个**（决策 W7 的 `local:<fileId>:r<n>`）：两级共用一把键，
 *   换机/重建投影时不会出现「内存认这套、盘上认那套」。
 * - **写回前再确认行还在**：跨进程读图那几十毫秒里根可能刚被移除，而 `purgeRoot` 只删得掉
 *   它跑之前已存在的文件——不补这一问，移除根就留下一张永远命中不到的孤儿（AC-3）。
 * - **两笔账分开**：`clearMemory` 不碰盘、`clearDisk` 不碰内存，`forgetRoot` 才两边一起收。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localPosterCache } from '@/services/localPosterCache';
import type { LocalFileEntry, LocalPosterRef, LocalRootRecord } from '@/types';

const fileGet = vi.fn<(id: string) => Promise<LocalFileEntry | null>>();
const rootGet = vi.fn<(id: string) => Promise<LocalRootRecord | null>>();
const readImage = vi.fn<() => Promise<Uint8Array | null>>();

const diskH = vi.hoisted(() => ({
  read: vi.fn<(rootId: string, cacheKey: string) => Promise<Uint8Array | null>>(),
  write: vi.fn<(rootId: string, cacheKey: string, bytes: Uint8Array) => Promise<void>>(),
  purgeRoot: vi.fn<(rootId: string) => Promise<number>>(),
  clearAll: vi.fn<() => Promise<number>>(),
  stats: vi.fn<() => Record<string, number>>(),
}));

vi.mock('@/db/repositories/localFileRepo', () => ({
  localFileRepo: { get: (id: string) => fileGet(id) },
}));
vi.mock('@/services/localRootService', () => ({
  localRootService: { get: (id: string) => rootGet(id) },
}));
vi.mock('@/native/localFs', () => ({
  getLocalFsProvider: () => Promise.resolve({ readImage: () => readImage() }),
}));
vi.mock('@/services/localPosterDisk', () => ({ localPosterDisk: diskH }));
vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const BASE = 1_700_000_000_000;
let revoked: string[] = [];

function file(overrides: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return {
    id: 'lf-1',
    rootId: 'lr-1',
    relativePath: '士兵突击/poster.jpg',
    name: 'poster.jpg',
    ext: 'jpg',
    kind: 'image',
    documentId: 'primary:Movies/士兵突击/poster.jpg',
    mimeType: 'image/jpeg',
    size: 240_000,
    mtimeMs: BASE,
    firstSeenAt: BASE,
    lastSeenAt: BASE,
    lastScanId: 'sr-1',
    revision: 1,
    availability: 'available',
    hashTier: 'none',
    contentHash: null,
    ...overrides,
  };
}

function root(overrides: Partial<LocalRootRecord> = {}): LocalRootRecord {
  return {
    id: 'lr-1',
    platform: 'android',
    uri: 'local-fs:primary:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: BASE,
    lastScanAt: null,
    addedAt: BASE,
    activeScanId: null,
    scanGeneration: 0,
    updatedAt: BASE,
    handle: null,
    ...overrides,
  } as LocalRootRecord;
}

function ref(fileId = 'lf-1', revision = 1): LocalPosterRef {
  return { fileId, revision, source: 'dir-image' };
}

const jpeg = (bytes: number): Uint8Array => new Uint8Array(bytes).fill(0xff);

beforeEach(() => {
  localPosterCache.clearMemory();
  fileGet.mockReset();
  rootGet.mockReset();
  readImage.mockReset();
  diskH.read.mockReset();
  diskH.write.mockReset();
  diskH.purgeRoot.mockReset();
  diskH.clearAll.mockReset();
  diskH.stats.mockReset();
  // 默认「盘上没有」：不这样设的话 `read` 返回 undefined，缓存层会把它当成读到了空字节
  diskH.read.mockResolvedValue(null);
  diskH.write.mockResolvedValue(undefined);
  diskH.purgeRoot.mockResolvedValue(0);
  diskH.clearAll.mockResolvedValue(0);
  diskH.stats.mockReturnValue({ hits: 0, misses: 0, writes: 0, writeFailures: 0, files: 0, bytes: 0 });
  revoked = [];
  let seq = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    seq += 1;
    return `blob:test/${seq}`;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url);
  });
  fileGet.mockImplementation((id: string) => Promise.resolve(file({ id })));
  rootGet.mockImplementation(() => Promise.resolve(root()));
  readImage.mockResolvedValue(jpeg(2_048));
});

afterEach(() => {
  vi.restoreAllMocks();
  localPosterCache.clearMemory();
});

describe('本地封面缓存的落盘一级', () => {
  it('盘上有这一张：整趟跨进程读图都不发生', async () => {
    diskH.read.mockResolvedValue(jpeg(512));
    const url = await localPosterCache.urlOf(ref());
    expect(url).toMatch(/^blob:test\//);
    expect(readImage).not.toHaveBeenCalled();
    // 问盘要带上根：文件名的根哈希靠它算，跨根撞键才不会串图
    expect(diskH.read).toHaveBeenCalledWith('lr-1', 'local:lf-1:r1');
    expect(localPosterCache.stats().loads).toBe(1);
  });

  it('实时读图成功就顺手落盘，键与内存层同一个（决策 W7）', async () => {
    await localPosterCache.urlOf(ref());
    expect(diskH.write).toHaveBeenCalledTimes(1);
    const [rootId, key, bytes] = diskH.write.mock.calls[0] ?? [];
    expect(rootId).toBe('lr-1');
    expect(key).toBe('local:lf-1:r1');
    expect(bytes?.byteLength).toBe(2_048);
  });

  it('内存命中优先：既不再问盘也不再读图（一次翻页只付一次钱）', async () => {
    diskH.read.mockResolvedValue(jpeg(512));
    const first = await localPosterCache.urlOf(ref());
    const second = await localPosterCache.urlOf(ref());
    expect(second).toBe(first);
    expect(diskH.read).toHaveBeenCalledTimes(1);
    expect(readImage).not.toHaveBeenCalled();
  });

  it('换了一代内容就换一把键：盘上那份 r1 不该盖住 r2', async () => {
    diskH.read.mockResolvedValue(jpeg(512));
    await localPosterCache.urlOf(ref('lf-1', 1));
    await localPosterCache.urlOf(ref('lf-1', 2));
    expect(diskH.read.mock.calls.map((c) => c[1])).toEqual(['local:lf-1:r1', 'local:lf-1:r2']);
  });

  it('读图期间行被删掉了：这次显示照给，但盘上不落孤儿', async () => {
    // 第一次 `get`（读路径开头）给行，第二次（落盘前的复问）给 null —— 根移除正好落在这个窗口里
    fileGet.mockResolvedValueOnce(file());
    fileGet.mockResolvedValueOnce(null);
    await expect(localPosterCache.urlOf(ref())).resolves.toMatch(/^blob:test\//);
    expect(diskH.write).not.toHaveBeenCalled();
    expect(localPosterCache.cachedCount()).toBe(1);
  });

  it('读不出字节不落盘：盘上只留真能显示的那几张', async () => {
    readImage.mockResolvedValue(null);
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(diskH.write).not.toHaveBeenCalled();
  });

  it('根没授权时连盘都不问：这条的解法是重新授权，不是读缓存', async () => {
    rootGet.mockResolvedValue(root({ state: 'revoked' }));
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(diskH.read).not.toHaveBeenCalled();
    expect(readImage).not.toHaveBeenCalled();
  });

  it('forgetRoot 撤该根的 blob 并交还盘上条目，别的根不动', async () => {
    diskH.purgeRoot.mockResolvedValue(3);
    // lf-a 从盘上拿（512 字节），lf-b 盘上没有 → 走实时读图（2048 字节）：两条账才分得开
    diskH.read.mockImplementation((_: string, key: string) =>
      Promise.resolve(key === 'local:lf-a:r1' ? jpeg(512) : null),
    );
    const mine = await localPosterCache.urlOf(ref('lf-a', 1));
    // 另一根的一张：blob 留在内存里，不该被这次清账顺手撤掉
    fileGet.mockImplementation((id: string) => Promise.resolve(file({ id, rootId: 'lr-2' })));
    const other = await localPosterCache.urlOf(ref('lf-b', 1));
    expect(localPosterCache.cachedCount()).toBe(2);

    const result = await localPosterCache.forgetRoot('lr-1');
    expect(result).toEqual({ blobs: 1, files: 3 });
    expect(revoked).toEqual([mine]);
    expect(diskH.purgeRoot).toHaveBeenCalledWith('lr-1');
    expect(localPosterCache.cachedCount()).toBe(1);
    expect(localPosterCache.stats().bytes).toBe(2_048);

    // 还活着的那张地址仍可用
    await expect(localPosterCache.urlOf(ref('lf-b', 1))).resolves.toBe(other);
  });

  it('clearDisk 只动盘：内存里正显示着的那张不该因此断图', async () => {
    diskH.clearAll.mockResolvedValue(4);
    const url = await localPosterCache.urlOf(ref());
    await expect(localPosterCache.clearDisk()).resolves.toBe(4);
    expect(localPosterCache.cachedCount()).toBe(1);
    await expect(localPosterCache.urlOf(ref())).resolves.toBe(url);
    expect(revoked).toHaveLength(0);
  });

  it('clearMemory 只动内存：盘上那份留着，下次进来不该重跑解码', async () => {
    diskH.read.mockResolvedValue(jpeg(512));
    await localPosterCache.urlOf(ref());
    localPosterCache.clearMemory();
    expect(localPosterCache.cachedCount()).toBe(0);
    expect(diskH.clearAll).not.toHaveBeenCalled();
    expect(diskH.purgeRoot).not.toHaveBeenCalled();

    await expect(localPosterCache.urlOf(ref())).resolves.toBeTruthy();
    expect(readImage).not.toHaveBeenCalled();
    expect(diskH.read).toHaveBeenCalledTimes(2);
  });

  it('diskStats 把盘上那笔账原样带出来（日志与「清理缓存」后的核对靠它）', async () => {
    diskH.stats.mockReturnValue({ hits: 7, misses: 2, writes: 1, files: 1, bytes: 512 });
    expect(localPosterCache.diskStats()).toMatchObject({ hits: 7, files: 1, bytes: 512 });
  });
});
