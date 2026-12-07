import { beforeEach, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localRootIdOf } from '@/services/localRootService';
import type { LocalEntry, LocalFsCapability } from '@/types';

import { resetAll } from './helpers';

/**
 * 条目上限闸门（决策 V6）单独成文件。
 *
 * `LOCAL_SCAN_MAX_ENTRIES` 真值是 20 万，主用例文件不可能真跑 20 万条来验证闸门；
 * 而把常量整体替换成小值又会污染同文件里那些"几百条"的正常路径用例（它们会误触闸门）。
 * 所以这里只放一个替身常量的隔离环境：闸门判定读的是运行时常量，替身后行为完全一致。
 *
 * 被替身的两个值走 `vi.hoisted` 而不是静态 import：`vi.mock` 工厂被提升到文件顶部，
 * 工厂里引用本文件的上层导入会撞上"Cannot access before initialization"。
 */
const h = vi.hoisted(() => ({
  batch: 200,
  cap: 400,
  dirs: {} as Record<string, { name: string; isDirectory: boolean }[]>,
  calls: 0,
}));

vi.mock('@/shared/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/shared/constants');
  return { ...actual, LOCAL_SCAN_BATCH_SIZE: h.batch, LOCAL_SCAN_MAX_ENTRIES: h.cap };
});

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  getLocalFsProvider: (): Promise<unknown> =>
    Promise.resolve({
      capability: async (): Promise<LocalFsCapability> => ({ supported: true, mode: 'fs-access', reason: null }),
      listChildren: async (
        _target: unknown,
        dir: { documentId: string | null; path: string },
        opts?: { offset?: number | null; limit?: number },
      ) => {
        h.calls += 1;
        const all = h.dirs[dir.path] ?? [];
        const offset = opts?.offset ?? 0;
        const take = opts?.limit == null ? all.length - offset : opts.limit;
        const slice = all.slice(offset, offset + take);
        const entries: LocalEntry[] = slice.map((e) => ({
          documentId: `doc:${dir.path}/${e.name}`,
          name: e.name,
          isDirectory: e.isDirectory,
          mimeType: null,
          size: 1,
          mtimeMs: null,
        }));
        return { entries, nextOffset: offset + take < all.length ? offset + take : null };
      },
    }),
}));

const { LOCAL_SCAN_MAX_ENTRIES, LOCAL_SCAN_BATCH_SIZE } = await import('@/shared/constants');
const { localScanService, __resetLocalScanService } = await import('@/services/localScanService');

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  h.dirs = {};
  h.calls = 0;
});

it('闸门触顶即落 failed，带可读原因且不再继续枚举', async () => {
  // 先钉住替身生效，否则下面那条"停在 400"的断言测的是空气
  expect(LOCAL_SCAN_BATCH_SIZE).toBe(200);
  expect(LOCAL_SCAN_MAX_ENTRIES).toBe(400);

  const rootId = localRootIdOf('local-fs:primary:Movies');
  await localRootRepo.save({
    id: rootId,
    platform: 'web',
    uri: 'local-fs:primary:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
  });
  // 三批的量：两批就触顶，第三批必须根本不发起
  h.dirs[''] = Array.from({ length: h.batch * 3 }, (_, i) => ({ name: `v${i}.mp4`, isDirectory: false }));

  await localScanService.scan(rootId);
  await localScanService.waitIdle(rootId);

  const run = localScanService.get(rootId);
  expect(run?.state).toBe('failed');
  expect(run?.errorCode).toBe('E_ABORTED');
  expect(run?.errorMessage).toContain('上限');
  expect(run?.stats.written).toBe(h.cap);
  expect(h.calls).toBe(2);
  expect(await localFileRepo.countByRoot(rootId)).toBe(h.cap);
  // 闸门不算"扫完"：既不写上次扫描时间，也不把根一直占着
  const root = await localRootRepo.get(rootId);
  expect(root?.lastScanAt).toBeNull();
  expect(root?.activeScanId ?? null).toBeNull();
}, 20_000);
