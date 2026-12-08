/**
 * 移除根时封面缓存一起清账（MD-03 批次 D，AC-3「根移除后无孤儿文件」）
 *
 * 这条链上三段都是真的：`localScanService.purgeRoot` 清 IDB 台账 → 动态 import 调
 * `localPosterCache.forgetRoot` → `localPosterDisk.purgeRoot` 删私有目录里的文件。
 * 只把最外层的文件系统换成假盘（测试环境没有 `Directory.Data`），所以这里证明的是
 * **「移除根」这个动作确实一路走到了删文件**，而不是某个中间层被桩替掉后自证自话。
 *
 * 为什么必须在 purgeRoot 里清：根记录删了，那些文件的根哈希再也不会被任何缓存键问到，
 * 落盘条目就变成永远命中不到的孤儿——只能等容量上限慢慢挤掉，容量上限是按 300 张设计的。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localScanService } from '@/services/localScanService';
import { localPosterCache } from '@/services/localPosterCache';
import { localPosterDisk } from '@/services/localPosterDisk';
import { __resetLocalRootService } from '@/services/localRootService';
import { LOCAL_POSTER_DISK_DIR } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { resetAll } from './helpers';

/** 假私有目录：路径 → 字节 */
const dataFiles = new Map<string, Uint8Array>();

vi.mock('@/native/fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/native/fs')>();
  return {
    ...real,
    isFsAvailable: () => true,
    ensureDir: () => Promise.resolve(),
    bytesToBase64: ((bytes: Uint8Array) => bytes) as never,
    writeBase64: (path: string, data: Uint8Array) => {
      dataFiles.set(path, data);
      return Promise.resolve();
    },
    readBinary: (path: string) => Promise.resolve(dataFiles.get(path) ?? null),
    listDataFileNames: (dir: string) => {
      const prefix = `${dir}/`;
      return Promise.resolve(
        [...dataFiles.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)),
      );
    },
    deleteFile: (path: string) => {
      dataFiles.delete(path);
      return Promise.resolve();
    },
  };
});

vi.mock('@/native/localFs', () => ({
  getLocalFsProvider: () =>
    Promise.resolve({ readImage: () => Promise.resolve(new Uint8Array(2_048).fill(0xff)) }),
}));

const BASE = 1_700_000_000_000;
let revoked: string[] = [];

function rootOf(uri: string, id: string): LocalRootRecord {
  return {
    id,
    platform: 'android',
    uri,
    displayName: id,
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

function image(rootId: string, id: string, relativePath: string): LocalFileEntry {
  return {
    id,
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: 'jpg',
    kind: 'image',
    mimeType: 'image/jpeg',
    size: 240_000,
    mtimeMs: BASE,
    documentId: `doc:${relativePath}`,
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
  dataFiles.clear();
  revoked = [];
  // 两级缓存的会话内状态都得丢掉：`localRootService` 有根的内存缓存，漏了它，
  // 上一用例「只有 lr-a」的结论会串到本用例，`lr-b` 就被当成不存在的根而静默不落盘。
  localPosterCache.clearMemory();
  localPosterDisk.__reset();
  __resetLocalRootService();
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revoked.push(url);
  });
});

describe('移除根与本地封面缓存', () => {
  it('purgeRoot 之后：盘上一张不剩，内存 blob 也撤销了', async () => {
    await localRootRepo.save(rootOf('local-fs:primary:Movies', 'lr-a'));
    await localFileRepo.putBatch([image('lr-a', 'lf-1', '士兵突击/poster.jpg')]);

    const url = await localPosterCache.urlOf({ fileId: 'lf-1', revision: 1, source: 'dir-image' });
    expect(url).toBeTruthy();
    // 清理动作之前，两级账上确实各有这一条（否则下面的断言是空的）
    const written = [...dataFiles.keys()];
    expect(written).toHaveLength(1);
    expect(written[0]?.startsWith(`${LOCAL_POSTER_DISK_DIR}/`)).toBe(true);
    expect(localPosterCache.cachedCount()).toBe(1);

    await localScanService.purgeRoot('lr-a');

    expect([...dataFiles.keys()]).toEqual([]);
    expect(localPosterCache.cachedCount()).toBe(0);
    expect(revoked).toEqual([url]);
    // `loads` 是累计数、不清零（批次 B 口径），这里要钉的是「内存字节放开了、没多出失败」
    expect(localPosterCache.stats()).toMatchObject({ bytes: 0, failures: 0, missingFile: 0 });
  });

  it('只清被移除那个根的文件，别的根一张不动', async () => {
    await localRootRepo.save(rootOf('local-fs:primary:Movies', 'lr-a'));
    await localRootRepo.save(rootOf('local-fs:primary:TV', 'lr-b'));
    await localFileRepo.putBatch([
      image('lr-a', 'lf-a1', '沙丘/poster.jpg'),
      image('lr-a', 'lf-a2', '沙丘/behind.jpg'),
      image('lr-b', 'lf-b1', '士兵突击/poster.jpg'),
    ]);
    for (const id of ['lf-a1', 'lf-a2', 'lf-b1']) {
      await localPosterCache.urlOf({ fileId: id, revision: 1, source: 'dir-image' });
    }
    expect(dataFiles.size).toBe(3);
    const foreign = [...dataFiles.keys()].find((p) => p.includes('lf-b1') || p.includes('lf%3Ab1'));

    await localScanService.purgeRoot('lr-a');

    expect([...dataFiles.keys()]).toHaveLength(1);
    expect([...dataFiles.keys()][0]).toBe(foreign);
    // 内存里也一样按根隔离：lr-b 那张还该显示着
    expect(localPosterCache.cachedCount()).toBe(1);
    await expect(localPosterCache.urlOf({ fileId: 'lf-b1', revision: 1, source: 'dir-image' })).resolves.toBeTruthy();
  });

  it('读图在飞时移除根：这次显示照给，但盘上不留孤儿（落盘前会复问索引）', async () => {
    await localRootRepo.save(rootOf('local-fs:primary:Movies', 'lr-a'));
    await localFileRepo.putBatch([image('lr-a', 'lf-1', '士兵突击/poster.jpg')]);

    // 先把 IDB 里的行删掉（模拟 purge 抢在写盘之前跑完），再让读图返回字节
    const inflight = localPosterCache.urlOf({ fileId: 'lf-1', revision: 1, source: 'dir-image' });
    await localScanService.purgeRoot('lr-a');
    await inflight;

    expect([...dataFiles.keys()]).toEqual([]);
  });
});
