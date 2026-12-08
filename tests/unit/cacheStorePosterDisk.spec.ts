/**
 * 「清理缓存」要真的删掉落盘那一级（MD-03 批次 D）
 *
 * `cacheStorePosterMemory.spec.ts` 钉的是内存那半；这一份钉接线本身：设置页按一次「清理缓存」，
 * 私有目录里的封面文件必须一起没了，且**报得出删了几张**。为什么必须报数而不是只删——
 * `navigator.storage.estimate()` 量不到应用私有目录（它只算 WebView 自己的配额），
 * 所以 `freedBytes` 对这批文件永远是哑的；不另开一格 `posterFiles`，界面就只能说「释放约 0 字节」。
 *
 * 另一个方向也要守住：这一端没有落盘一级时（Web）`posterFiles` 是 0，
 * 「没有可清理的缓存」这句结论不能因为加了封面缓存就变成假话。
 *
 * 只有 `localPosterDisk` 是桩（测试环境没有私有目录），其余走生产实现。
 */
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localPosterCache } from '@/services/localPosterCache';
import { useCacheStore } from '@/stores/cacheStore';
import { __resetLocalRootService } from '@/services/localRootService';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { resetAll } from './helpers';

const diskH = vi.hoisted(() => ({
  available: true,
  files: new Map<string, Uint8Array>(),
  read: vi.fn<(rootId: string, cacheKey: string) => Promise<Uint8Array | null>>(),
  write: vi.fn<(rootId: string, cacheKey: string, bytes: Uint8Array) => Promise<void>>(),
  purgeRoot: vi.fn<(rootId: string) => Promise<number>>(),
  clearAll: vi.fn<() => Promise<number>>(),
  stats: vi.fn<() => Record<string, number>>(),
}));

vi.mock('@/services/localPosterDisk', () => ({
  localPosterDisk: {
    available: () => diskH.available,
    read: diskH.read,
    write: diskH.write,
    purgeRoot: diskH.purgeRoot,
    clearAll: diskH.clearAll,
    stats: diskH.stats,
    __reset: () => undefined,
  },
}));

vi.mock('@/native/localFs', () => ({
  getLocalFsProvider: () =>
    Promise.resolve({ readImage: () => Promise.resolve(new Uint8Array(2_048).fill(0xff)) }),
}));

const BASE = 1_700_000_000_000;

function grantedRoot(): LocalRootRecord {
  return {
    id: 'lr:a',
    platform: 'android',
    uri: 'local-fs:primary:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: BASE,
    lastScanAt: BASE,
    addedAt: BASE,
    activeScanId: null,
    scanGeneration: 0,
    updatedAt: BASE,
    handle: null,
  };
}

function posterFile(): LocalFileEntry {
  return {
    id: 'lf:poster',
    rootId: 'lr:a',
    relativePath: '士兵突击/poster.jpg',
    name: 'poster.jpg',
    ext: 'jpg',
    kind: 'image',
    mimeType: 'image/jpeg',
    size: 240_000,
    mtimeMs: BASE,
    documentId: 'primary:Movies/士兵突击/poster.jpg',
    revision: 1,
    availability: 'available',
    hashTier: 'none',
    contentHash: null,
    firstSeenAt: BASE,
    lastSeenAt: BASE,
    lastScanId: 'sr-1',
  };
}

beforeEach(async () => {
  await resetAll();
  setActivePinia(createPinia());
  diskH.available = true;
  diskH.files.clear();
  diskH.read.mockReset();
  diskH.write.mockReset();
  diskH.purgeRoot.mockReset();
  diskH.clearAll.mockReset();
  diskH.stats.mockReset();
  // 假盘：写进去就算有，读按同一把键取回——批次 D 的三级顺序靠它复现。
  // 与真实现同一条闸门：这一端没有私有目录时整套退场，不然「Web 端 posterFiles 归 0」是桩在演。
  diskH.read.mockImplementation((_rootId: string, key: string) =>
    Promise.resolve(diskH.available ? diskH.files.get(key) ?? null : null),
  );
  diskH.write.mockImplementation((_rootId: string, key: string, bytes: Uint8Array) => {
    if (diskH.available) diskH.files.set(key, bytes);
    return Promise.resolve();
  });
  diskH.purgeRoot.mockImplementation(() => Promise.resolve(0));
  diskH.clearAll.mockImplementation(() => {
    const n = diskH.available ? diskH.files.size : 0;
    diskH.files.clear();
    return Promise.resolve(n);
  });
  diskH.stats.mockReturnValue({ hits: 0, misses: 0, writes: 0, writeFailures: 0, files: 0, bytes: 0 });
  localPosterCache.clearMemory();
  __resetLocalRootService();
  await localRootRepo.save(grantedRoot());
  await localFileRepo.putBatch([posterFile()]);
});

afterEach(() => {
  vi.restoreAllMocks();
  localPosterCache.clearMemory();
});

describe('清理缓存与本地封面落盘', () => {
  it('清理前盘上确实攒了这一张（否则下面的断言是空的）', async () => {
    await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    expect(diskH.files.size).toBe(1);
  });

  it('clearMetadataCache 之后落盘文件删净，并把张数报出来', async () => {
    await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    expect(diskH.files.size).toBe(1);

    const result = await useCacheStore().clearMetadataCache();
    expect(result.posterFiles).toBe(1);
    expect(diskH.files.size).toBe(0);
    expect(localPosterCache.cachedCount()).toBe(0);
  });

  it('元数据表本来就空时 total 仍 > 0：界面不会把删了封面说成「没有可清理的缓存」', async () => {
    await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    const result = await useCacheStore().clearMetadataCache();
    // 本用例没往 media/lines/episodes/categories 写东西，四项全是 0
    expect(result.media + result.lines + result.episodes + result.categories).toBe(0);
    expect(result.total).toBe(result.posterFiles);
    expect(result.total).toBeGreaterThan(0);
  });

  it('这一端没有落盘一级时 posterFiles 归 0，行为与批次 B 一致', async () => {
    diskH.available = false;
    await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    expect(diskH.files.size).toBe(0);

    const result = await useCacheStore().clearMetadataCache();
    expect(result.posterFiles).toBe(0);
    expect(result.total).toBe(0);
  });
});
