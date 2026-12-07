import { describe, expect, it } from 'vitest';

import {
  availabilityOf,
  hasContentHash,
  hashTierOf,
  localFileCacheKey,
  revisionOf,
} from '@/services/localFingerprint';
import type { LocalFileEntry } from '@/types';

/**
 * IM-03 批次 C：指纹拼法与读侧归一（决策 W7 的契约 + W1 的「不回填」后果）。
 *
 * 缓存键这一格是跨批次的接口：MD-03 的海报、MD-04 的字幕产物都要按它存。所以这里守的
 * 不是实现而是**字面形状**——键格式一变，已落盘的缓存全体失效，而这种失效在功能测试里
 * 看起来就像"缓存没命中"，没人会想到是键换了拼法。
 */

const row = (over: Partial<LocalFileEntry> = {}): LocalFileEntry =>
  ({
    id: 'file-1',
    rootId: 'root-1',
    relativePath: 'MovieA/a.mp4',
    name: 'a.mp4',
    ext: 'mp4',
    kind: 'video',
    documentId: 'doc:MovieA/a.mp4',
    mimeType: null,
    size: 1024,
    mtimeMs: 1,
    firstSeenAt: 1,
    lastSeenAt: 2,
    lastScanId: 'run-1',
    ...over,
  }) as LocalFileEntry;

describe('localFileCacheKey（决策 W7 的契约）', () => {
  it('字面形状固定为 local:<fileId>:r<revision>', () => {
    expect(localFileCacheKey('file-1', 3)).toBe('local:file-1:r3');
    expect(localFileCacheKey('file-1', revisionOf(row()))).toBe('local:file-1:r1');
  });

  it('不含路径：改名/移动不换键，内容变了才换', () => {
    const moved = row({ relativePath: 'Collections/a.mp4', name: 'a.mp4' });
    expect(localFileCacheKey(moved.id, revisionOf(moved))).toBe(localFileCacheKey('file-1', 1));
    expect(localFileCacheKey('file-1', 2)).not.toBe(localFileCacheKey('file-1', 1));
    expect(localFileCacheKey('file-2', 1)).not.toBe(localFileCacheKey('file-1', 1));
  });

  it('非整数/负数/NaN 都夹成合法代次，不产出 r-1 或 r1.5 这种键', () => {
    expect(localFileCacheKey('f', 2.9)).toBe('local:f:r2');
    expect(localFileCacheKey('f', -5)).toBe('local:f:r0');
    expect(localFileCacheKey('f', Number.NaN)).toBe('local:f:r0');
  });

  it('键里出现 r0 就说明某处漏走了 revisionOf（0 是刻意空出来的哨兵）', () => {
    expect(localFileCacheKey('f', revisionOf(row({ revision: undefined })))).toBe('local:f:r1');
    expect(revisionOf(row({ revision: 0 }))).toBe(1);
    expect(localFileCacheKey('f', 0)).toContain(':r0');
  });
});

describe('读侧归一（决策 W1 不回填的后果）', () => {
  it('v10 存量行四格皆缺，按 available / 1 / none / 无指纹读', () => {
    const legacy = row();
    expect(availabilityOf(legacy)).toBe('available');
    expect(revisionOf(legacy)).toBe(1);
    expect(hashTierOf(legacy)).toBe('none');
    expect(hasContentHash(legacy)).toBe(false);
  });

  it('脏值不当真：非有限代次、空串指纹都退回缺省', () => {
    expect(revisionOf(row({ revision: Number.NaN }))).toBe(1);
    expect(revisionOf(row({ revision: -3 }))).toBe(1);
    expect(revisionOf(row({ revision: 4.7 }))).toBe(4);
    expect(hasContentHash(row({ contentHash: '' }))).toBe(false);
    expect(hasContentHash(row({ contentHash: 'abc' }))).toBe(true);
  });
});
