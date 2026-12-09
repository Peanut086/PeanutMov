/**
 * 本地封面 `blob:` 缓存（MD-03 批次 B）
 *
 * 锁的是这一层的四条纪律，不是图片本身：
 * - **同一身份只读一次**（决策 W7 的键 = `fileId + revision`，不含路径）；
 * - **失败退 null 而不是抛**，且失败进会话级负账——一屏重排不该变成每帧一次 IO；
 * - **有闸有死线**：并发上限、读超时都必须真的放行 slot，否则一张卡住的 MTP 图锁死整页；
 * - **淘汰即撤销**：`blob:` 留着就是内存泄漏，条数与字节两条上限取先到者，LRU 认「用过」。
 *
 * 真机侧（原生 `readImage` / Web 侧 `createImageBitmap`）由 `tests/unit/localFsReadImage.spec.ts`
 * 与装机验收负责；这里只给 provider 桩，故意不测「图解不开怎么办」——那是解码层的结论。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localPosterCache } from '@/services/localPosterCache';
import {
  LOCAL_POSTER_BLOB_MAX_BYTES,
  LOCAL_POSTER_BLOB_MAX_ENTRIES,
  LOCAL_POSTER_MAX_CONCURRENCY,
  LOCAL_POSTER_READ_TIMEOUT_MS,
} from '@/shared/constants';
import type { LocalFileEntry, LocalPosterRef, LocalRootRecord } from '@/types';

const fileGet = vi.fn<(id: string) => Promise<LocalFileEntry | null>>();
const rootGet = vi.fn<(id: string) => Promise<LocalRootRecord | null>>();
const readImage = vi.fn<
  (
    target: { uri: string; handle: unknown },
    file: { documentId: string | null; relativePath: string; size: number | null },
    opts: { maxEdge: number; maxBytes: number },
  ) => Promise<Uint8Array | null>
>();

vi.mock('@/db/repositories/localFileRepo', () => ({
  localFileRepo: { get: (id: string) => fileGet(id) },
}));
vi.mock('@/services/localRootService', () => ({
  localRootService: { get: (id: string) => rootGet(id) },
}));
vi.mock('@/native/localFs', () => ({
  getLocalFsProvider: () => Promise.resolve({ readImage }),
}));
vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

let created: string[];
let revoked: string[];
let seq: number;

/** 一次读取的完整前提：行在库里、根可用。特殊用例只改需要改的那一格 */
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
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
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
    uri: 'content://com.android.externalstorage.documents/tree/primary%3AMovies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1_700_000_000_000,
    lastScanAt: null,
    addedAt: 1_700_000_000_000,
    activeScanId: null,
    scanGeneration: 0,
    updatedAt: 1_700_000_000_000,
    handle: null,
    ...overrides,
  } as LocalRootRecord;
}

function ref(fileId = 'lf-1', revision = 1): LocalPosterRef {
  return { fileId, revision, source: 'dir-image' };
}

const jpeg = (bytes: number): Uint8Array => new Uint8Array(bytes).fill(0xff);

/** 让一切走通：一条行、一个可用根、给定大小的字节 */
function stubHappyPath(payload: Uint8Array | null = jpeg(2_048)): void {
  fileGet.mockImplementation((id: string) => Promise.resolve(file({ id })));
  rootGet.mockImplementation(() => Promise.resolve(root()));
  readImage.mockImplementation(() => Promise.resolve(payload));
}

beforeEach(() => {
  localPosterCache.clearMemory();
  fileGet.mockReset();
  rootGet.mockReset();
  readImage.mockReset();
  created = [];
  revoked = [];
  seq = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:test/${(seq += 1)}`;
    created.push(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localPosterCache.clearMemory();
});

describe('localPosterCache.urlOf', () => {
  it('没有身份就是 null：零 IO', async () => {
    stubHappyPath();
    await expect(localPosterCache.urlOf(null)).resolves.toBeNull();
    expect(fileGet).not.toHaveBeenCalled();
    expect(readImage).not.toHaveBeenCalled();
  });

  it('同一 fileId + revision 第二次命中缓存：只读一次、同一个地址', async () => {
    stubHappyPath();
    const first = await localPosterCache.urlOf(ref());
    const second = await localPosterCache.urlOf(ref());
    expect(first).toBe('blob:test/1');
    expect(second).toBe(first);
    expect(readImage).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
    expect(localPosterCache.cachedCount()).toBe(1);
    expect(localPosterCache.stats()).toMatchObject({ loads: 1, failures: 0, missingFile: 0 });
  });

  it('键含代次：内容换了一代（r1→r2）就是另一次读取', async () => {
    stubHappyPath();
    const old = await localPosterCache.urlOf(ref('lf-1', 1));
    const fresh = await localPosterCache.urlOf(ref('lf-1', 2));
    expect(readImage).toHaveBeenCalledTimes(2);
    expect(fresh).not.toBe(old);
    expect(localPosterCache.cachedCount()).toBe(2);
  });

  it('读字节用的是当前行的路径与大小，不是投影里冻住的那份', async () => {
    stubHappyPath();
    fileGet.mockImplementation(() =>
      Promise.resolve(file({ relativePath: '士兵突击/cover.jpg', size: 99, documentId: 'doc-99' })),
    );
    await localPosterCache.urlOf(ref());
    const [target, query] = readImage.mock.calls[0] ?? [];
    expect(target?.uri).toBe(root().uri);
    expect(query.relativePath).toBe('士兵突击/cover.jpg');
    expect(query.size).toBe(99);
    expect(query.documentId).toBe('doc-99');
  });

  it('行已不在索引里：null + missingFile 计数（投影与索引脱节的唯一线索）', async () => {
    stubHappyPath();
    fileGet.mockImplementation(() => Promise.resolve(null));
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(readImage).not.toHaveBeenCalled();
    expect(localPosterCache.stats().missingFile).toBe(1);
    expect(localPosterCache.stats().failures).toBe(0);
  });

  it('根记录不存在：null 且不读字节', async () => {
    stubHappyPath();
    fileGet.mockImplementation(() => Promise.resolve(file({ rootId: 'lr-gone' })));
    rootGet.mockImplementation(() => Promise.resolve(null));
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(readImage).not.toHaveBeenCalled();
    expect(localPosterCache.stats().failures).toBe(0);
  });

  it('根没授权（revoked / needs_action / missing）：不试读，退占位', async () => {
    stubHappyPath();
    for (const state of ['revoked', 'needs_action', 'missing', 'unsupported', 'checking'] as const) {
      localPosterCache.clearMemory();
      readImage.mockClear();
      rootGet.mockImplementation(() => Promise.resolve(root({ state })));
      await expect(localPosterCache.urlOf(ref('lf-state', 1))).resolves.toBeNull();
      expect(readImage, state).not.toHaveBeenCalled();
    }
  });

  it('provider 回 null（这一张解不开）：null，不算失败也不建地址', async () => {
    stubHappyPath(null);
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(created).toHaveLength(0);
    expect(localPosterCache.stats()).toMatchObject({ loads: 0, failures: 0 });
  });

  it('provider 抛错：null 且进负账，同一张不再重试', async () => {
    stubHappyPath();
    readImage.mockImplementation(() => Promise.reject(new Error('E_PERMISSION_REQUIRED:tree_gone')));
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(localPosterCache.stats().failures).toBe(1);
    expect(created).toHaveLength(0);
    // 第二次的结论必须是「上次就不行」，而不是把桥再撞一遍
    await expect(localPosterCache.urlOf(ref())).resolves.toBeNull();
    expect(readImage).toHaveBeenCalledTimes(1);
    expect(localPosterCache.stats().failures).toBe(1);
  });

  it('并发同一张只读一次（列表重排不会重复发 IO）', async () => {
    stubHappyPath();
    readImage.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(jpeg(2_048)), 5)),
    );
    const results = await Promise.all(Array.from({ length: 6 }, () => localPosterCache.urlOf(ref())));
    expect(new Set(results).size).toBe(1);
    expect(readImage).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
  });

  it('并发不同张受闸门约束：在途读取不超上限', async () => {
    stubHappyPath();
    let active = 0;
    let peak = 0;
    readImage.mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          setTimeout(() => {
            active -= 1;
            resolve(jpeg(128));
          }, 3);
        }),
    );
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => localPosterCache.urlOf(ref(`lf-${i}`, 1))),
    );
    expect(peak).toBe(LOCAL_POSTER_MAX_CONCURRENCY);
    expect(readImage).toHaveBeenCalledTimes(12);
  });

  it('读超时：退 null 并立刻放行闸门，迟到的读取照常进缓存', async () => {
    vi.useFakeTimers();
    stubHappyPath();
    fileGet.mockImplementation((id: string) => Promise.resolve(file({ id, relativePath: `${id}.jpg` })));
    /** 手动可控的那一次读取：留在「在途」这一态，直到死线把它判掉 */
    const holder: { settle: ((v: Uint8Array | null) => void) | null } = { settle: null };
    readImage.mockImplementation((_target: unknown, query: { relativePath: string }) => {
      if (!query.relativePath.startsWith('lf-stuck')) return Promise.resolve(jpeg(128));
      return new Promise<Uint8Array | null>((resolve) => {
        holder.settle = resolve;
      });
    });
    // 卡住那一张占住一个位子，直到死线把它放行
    const stuck = localPosterCache.urlOf(ref('lf-stuck', 1));
    await vi.advanceTimersByTimeAsync(LOCAL_POSTER_READ_TIMEOUT_MS);
    await expect(stuck).resolves.toBeNull();
    expect(localPosterCache.stats().failures).toBe(1);

    // 死线必须真的把 slot 还回来：正好到上限的张数能立刻跑完，不用等第 5 个位子
    const rest = Promise.all(
      Array.from({ length: LOCAL_POSTER_MAX_CONCURRENCY }, (_, i) => localPosterCache.urlOf(ref(`lf-ok-${i}`, 1))),
    );
    await vi.advanceTimersByTimeAsync(0);
    await expect(rest).resolves.toHaveLength(LOCAL_POSTER_MAX_CONCURRENCY);

    // 迟到的那次刻意不取消：回来照常进缓存，下次同一张直接命中，不必再撞一次桥
    holder.settle?.(jpeg(256));
    await vi.advanceTimersByTimeAsync(10);
    expect(localPosterCache.cachedCount()).toBe(LOCAL_POSTER_MAX_CONCURRENCY + 1);
    const reads = readImage.mock.calls.length;
    await expect(localPosterCache.urlOf(ref('lf-stuck', 1))).resolves.toMatch(/^blob:test\//);
    expect(readImage).toHaveBeenCalledTimes(reads);
  });

  it('clearMemory 撤销全部地址并允许重读（「这次读不到」不等于「永远读不到」）', async () => {
    stubHappyPath();
    await localPosterCache.urlOf(ref('lf-1', 1));
    await localPosterCache.urlOf(ref('lf-2', 1));
    readImage.mockImplementation(() => Promise.reject(new Error('boom')));
    await expect(localPosterCache.urlOf(ref('lf-3', 1))).resolves.toBeNull();
    const before = created.slice();

    readImage.mockImplementation(() => Promise.resolve(jpeg(2_048)));
    localPosterCache.clearMemory();
    expect(revoked).toEqual(expect.arrayContaining(before));
    expect(localPosterCache.cachedCount()).toBe(0);
    expect(localPosterCache.stats()).toEqual({ loads: 0, bytes: 0, failures: 0, missingFile: 0 });

    // 失败负账也清了：授权恢复后这一张还能试
    await expect(localPosterCache.urlOf(ref('lf-3', 1))).resolves.toBe('blob:test/3');
    expect(localPosterCache.stats().loads).toBe(1);
  });

  it('字节上限先到就淘汰最老的并撤销，命中过的算新的', async () => {
    stubHappyPath();
    readImage.mockImplementation(() => Promise.resolve(jpeg(2 * 1024 * 1024)));
    await localPosterCache.urlOf(ref('lf-a', 1));
    await localPosterCache.urlOf(ref('lf-b', 1));
    const urlA = created[0];
    // lf-a 刚被用过，淘汰该轮到 lf-b
    await localPosterCache.urlOf(ref('lf-a', 1));
    readImage.mockImplementation(() => Promise.resolve(jpeg(9 * 1024 * 1024)));
    await localPosterCache.urlOf(ref('lf-c', 1));
    expect(localPosterCache.cachedCount()).toBe(2);
    expect(revoked).toContain(created[1]);
    expect(revoked).not.toContain(urlA);
    expect(localPosterCache.stats().bytes).toBeLessThanOrEqual(LOCAL_POSTER_BLOB_MAX_BYTES);

    const reads = readImage.mock.calls.length;
    await expect(localPosterCache.urlOf(ref('lf-a', 1))).resolves.toBe(urlA);
    expect(readImage).toHaveBeenCalledTimes(reads);
  });

  it('条数上限是硬闸：超出即淘汰，被挤掉的一律撤销（PL-04 批次 D 的上限断言）', async () => {
    stubHappyPath();
    readImage.mockImplementation(() => Promise.resolve(jpeg(1_024)));
    const urls: string[] = [];
    for (let i = 0; i < LOCAL_POSTER_BLOB_MAX_ENTRIES + 5; i += 1) {
      const url = await localPosterCache.urlOf(ref(`lf-cap-${i}`, 1));
      if (url) urls.push(url);
    }

    // 每张字节都很小，触发淘汰的只能是条数这一栏
    expect(urls).toHaveLength(LOCAL_POSTER_BLOB_MAX_ENTRIES + 5);
    expect(localPosterCache.cachedCount()).toBe(LOCAL_POSTER_BLOB_MAX_ENTRIES);
    expect(localPosterCache.stats().bytes).toBeLessThanOrEqual(LOCAL_POSTER_BLOB_MAX_BYTES);
    // 淘汰不是「从 Map 里删掉」而已：地址必须真的被撤销，否则位图还挂在进程上
    expect(revoked).toEqual(expect.arrayContaining(urls.slice(0, 5)));
  });
});
