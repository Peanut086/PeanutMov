/**
 * 「清理缓存」要真的放开封面内存（MD-03 批次 B）
 *
 * D2 那一批的教训写在 `cacheStore` 的注释里：清 `media` 表时漏了 `blob:`，
 * 结果"清理缓存"只清了磁盘那一半。本地封面（批次 B）是同一类显示层产物——
 * 它压根不进 IndexedDB，所以更容易被忘掉。这里用真库 + 真缓存钉住这条接线：
 * 清理动作之后，进程内的 `blob:` 必须一条不剩，且撤销过地址。
 *
 * 只有原生桥是桩（读图要有字节可给），其余全走生产实现。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { useCacheStore } from '@/stores/cacheStore';
import { localPosterCache } from '@/services/localPosterCache';
import { __resetLocalRootService } from '@/services/localRootService';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { resetAll } from './helpers';

vi.mock('@/native/localFs', () => ({
  getLocalFsProvider: () =>
    Promise.resolve({
      readImage: () => Promise.resolve(new Uint8Array(2_048).fill(0xff)),
    }),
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

let revoked: string[];

beforeEach(async () => {
  await resetAll();
  createPiniaTest();
  localPosterCache.clearMemory();
  __resetLocalRootService();
  revoked = [];
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url);
  });
  await localRootRepo.save(grantedRoot());
  await localFileRepo.putBatch([posterFile()]);
});

function createPiniaTest(): void {
  setActivePinia(createPinia());
}

describe('清理缓存与本地封面内存', () => {
  it('清理前封面确实占着内存（否则这条断言是空的）', async () => {
    const url = await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    expect(url).toBeTruthy();
    expect(localPosterCache.cachedCount()).toBe(1);
    expect(localPosterCache.stats().loads).toBe(1);
  });

  it('clearMetadataCache 之后 blob 全部撤销，缓存归零', async () => {
    const url = await localPosterCache.urlOf({ fileId: 'lf:poster', revision: 1, source: 'dir-image' });
    expect(localPosterCache.cachedCount()).toBe(1);

    const store = useCacheStore();
    await expect(store.clearMetadataCache()).resolves.toMatchObject({ total: 0 });

    expect(localPosterCache.cachedCount()).toBe(0);
    expect(localPosterCache.stats()).toEqual({ loads: 0, bytes: 0, failures: 0, missingFile: 0 });
    expect(revoked).toContain(url);
  });

  it('清理后重进列表会重新读一次（内存放了就该能再拿回来，不是永久判死）', async () => {
    const ref = { fileId: 'lf:poster', revision: 1, source: 'dir-image' } as const;
    const first = await localPosterCache.urlOf(ref);
    await useCacheStore().clearMetadataCache();
    const second = await localPosterCache.urlOf(ref);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(localPosterCache.stats().loads).toBe(1);
  });
});
