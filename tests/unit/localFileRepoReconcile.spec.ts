import { beforeEach, describe, expect, it } from 'vitest';

import { deleteDatabase, getDb, resetDbConnection, withTx } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import type { LocalFileEntry } from '@/types';

/**
 * IM-03 批次 A：`localFileRepo` 为收尾对账补的两个能力。
 *
 * 这两个方法的存在理由都是**代价边界**，所以用例盯的是它们拒绝做的事：
 * - `scanEntries` 不 `getAll`：整根可达 20 万条，全读进内存只为筛出没见到的那一小撮；
 *   回调同步（await 非 IDB 会让事务自动提交、游标作废），所以要能分批 + 提前收工。
 * - `markAvailability` 不整体重写：只动 `availability` 一格，其余字段必须原样留着，
 *   否则一次缺失标记就把 `firstSeenAt` / `revision` 冲掉了，改名保身份那条链断在这里。
 */

function entry(rootId: string, relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return {
    id: `f-${relativePath}`,
    rootId,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: (relativePath.split('.').pop() ?? '').toLowerCase(),
    kind: 'video',
    documentId: `doc:${relativePath}`,
    mimeType: 'video/mp4',
    size: 4_096,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'scan-1',
    ...over,
  };
}

describe('localFileRepo（IM-03 收尾对账能力）', () => {
  beforeEach(async () => {
    await deleteDatabase();
    resetDbConnection();
    await getDb();
  });

  it('scanEntries 分批覆盖整根、不串别的根，尾批也交出来', async () => {
    const paths = Array.from({ length: 11 }, (_, i) => `movies/S01E${String(i + 1).padStart(2, '0')}.mp4`);
    await localFileRepo.putBatch([
      ...paths.map((p) => entry('root-1', p)),
      entry('root-2', 'other/x.mp4'),
    ]);

    const batches: number[] = [];
    const seen: string[] = [];
    const out = await localFileRepo.scanEntries(
      'root-1',
      (rows) => {
        batches.push(rows.length);
        seen.push(...rows.map((r) => r.relativePath));
      },
      4,
    );

    expect(out).toEqual({ scanned: 11, stoppedEarly: false });
    // 11 条按 4 一批 = 4/4/3：尾批不满也要回调，否则漏标最后三条
    expect(batches).toEqual([4, 4, 3]);
    expect(seen.sort()).toEqual([...paths].sort());
    expect(seen).not.toContain('other/x.mp4');
  });

  it('回调主动收工时 stoppedEarly 为真，且已扫到的条数照实报', async () => {
    await localFileRepo.putBatch(
      Array.from({ length: 9 }, (_, i) => entry('root-1', `a/${i}.mp4`)),
    );
    let called = 0;
    const out = await localFileRepo.scanEntries(
      'root-1',
      () => {
        called += 1;
        return called >= 2 ? false : undefined;
      },
      2,
    );
    expect(called).toBe(2);
    expect(out.stoppedEarly).toBe(true);
    expect(out.scanned).toBeLessThanOrEqual(4);
  });

  it('空根不产生回调', async () => {
    const seen: unknown[] = [];
    const out = await localFileRepo.scanEntries('root-empty', (rows) => {
      seen.push(rows);
    });
    expect(out).toEqual({ scanned: 0, stoppedEarly: false });
    expect(seen).toEqual([]);
  });

  it('markAvailability 只改一格：其余字段原样，已是目标态的跳过并如实报数', async () => {
    const keep = entry('root-1', 'movies/a.mp4', {
      firstSeenAt: 111,
      lastSeenAt: 222,
      revision: 3,
      contentHash: 'deadbeef',
      hashTier: 'sample',
      availability: 'available',
    });
    const already = entry('root-1', 'movies/b.mp4', { availability: 'missing' });
    await localFileRepo.putBatch([keep, already]);

    const touched = await localFileRepo.markAvailability(
      [keep.id, already.id, 'not-there-at-all'],
      'missing',
    );
    // 一条本就要改、一条已是目标态、一条不存在 → 只算 1
    expect(touched).toBe(1);

    const back = await localFileRepo.get(keep.id);
    expect(back?.availability).toBe('missing');
    // 缺失标记不许顺手清内容账：改名/换内容的判定全靠这几格还在
    expect(back?.firstSeenAt).toBe(111);
    expect(back?.lastSeenAt).toBe(222);
    expect(back?.relativePath).toBe('movies/a.mp4');
    expect(back?.revision).toBe(3);
    expect(back?.contentHash).toBe('deadbeef');
    expect(back?.hashTier).toBe('sample');
    expect((await localFileRepo.get(already.id))?.availability).toBe('missing');
  });

  it('v10 老行没有新字段也能标：缺省按 available 读，写回才带上新格', async () => {
    // 刻意按 v10 落库时的形状写入（没有 contentHash / hashTier / revision / availability）
    const legacy = entry('root-1', 'movies/legacy.mp4');
    await localFileRepo.putBatch([legacy]);
    expect((await localFileRepo.get(legacy.id))?.availability).toBeUndefined();

    expect(await localFileRepo.markAvailability([legacy.id], 'permission_required')).toBe(1);
    const back = await localFileRepo.get(legacy.id);
    expect(back?.availability).toBe('permission_required');
    expect(back?.size).toBe(4_096);
    expect(back?.documentId).toBe('doc:movies/legacy.mp4');
  });

  it('给 tx 时并入调用方事务：同一事务里立刻可见，提交后落库', async () => {
    await localFileRepo.putBatch([
      entry('root-1', 'movies/x.mp4'),
      entry('root-1', 'movies/y.mp4'),
    ]);
    const ids = ['f-movies/x.mp4', 'f-movies/y.mp4'];

    const inTx = await withTx(['localFiles'], 'readwrite', async (tx) => {
      const touched = await localFileRepo.markAvailability(ids, 'missing', tx);
      const a = await tx.objectStore('localFiles').get(ids[0]);
      return { touched, seenInside: a?.availability };
    });
    expect(inTx).toEqual({ touched: 2, seenInside: 'missing' });

    const after = await localFileRepo.findByPath('root-1', 'movies/y.mp4');
    expect(after[0]?.availability).toBe('missing');
  });

  it('空 id 列表不碰库（收尾一轮没有缺失项是常态）', async () => {
    await localFileRepo.putBatch([entry('root-1', 'movies/z.mp4')]);
    expect(await localFileRepo.markAvailability([], 'missing')).toBe(0);
    expect((await localFileRepo.get('f-movies/z.mp4'))?.availability).toBeUndefined();
  });
});
