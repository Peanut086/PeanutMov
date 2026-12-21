/**
 * B4｜`workMetadataRepo.loadMap()` 的整表游标备忘。
 *
 * 缓存最容易犯的病是「旧值续命」，所以这里钉的全是失效路径，一条都不指望实现自觉：
 * - 本仓储的三种写（`replaceRoot` / `deleteByRoot` / `removeMany`）必须当场作废；
 * - 绕过仓储的写用一次 `count()` 复核兜住（加行、删行都算）；
 * - 行数一模一样的原地改写只有 TTL 能兜——这条要如实测出来，不能假称「写完立刻可见」；
 * - 同一轮并发只扫一遍；换 `limit` 不复用；`__resetCache()` 是显式出口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withTx } from '@/db/index';
import { STORE_NAMES } from '@/db/schema';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { LOCAL_METADATA_MAP_CACHE_TTL_MS } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkMetadata } from '@/types';

import { resetAll } from './helpers';

const ROOT = 'lr:a';

function meta(workId: string, year?: number): LocalWorkMetadata {
  return {
    workId,
    rootId: ROOT,
    dirPath: `/dir/${workId}`,
    year,
    provenance: {},
    nfoPath: `/dir/${workId}/movie.nfo`,
    nfoFileId: `lf:${ROOT}:${workId}`,
    nfoRevision: 1,
    builtAt: 2_000,
    sourceRunId: 'run-1',
    scanGeneration: 1,
  };
}

/** 绕过仓储直写（模拟备份恢复那一类整表写） */
async function rawPut(row: LocalWorkMetadata): Promise<void> {
  await withTx(['workMetadata'], 'readwrite', (tx) => tx.objectStore(STORE_NAMES.workMetadata).put(row));
}

const idA = stableId('lw', ROOT, 'a');
const idB = stableId('lw', ROOT, 'b');

/** 时钟推进器：只挪 `Date.now`，不动定时器（IndexedDB 的假实现靠定时器跑事务） */
let clockShift = 0;
const realNow = Date.now;

beforeEach(async () => {
  clockShift = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockShift);
  await resetAll();
  await workMetadataRepo.replaceRoot(ROOT, [meta(idA, 1997), meta(idB, 2001)]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('命中与不命中', () => {
  it('同一份数据连续两次取用命中同一个 Map（不再扫第二遍）', async () => {
    const first = await workMetadataRepo.loadMap();
    const second = await workMetadataRepo.loadMap();
    expect(second.byWork).toBe(first.byWork);
    expect(second.byWork.size).toBe(2);
  });

  it('正控制：并发两路共用一次游标', async () => {
    const [x, y] = await Promise.all([workMetadataRepo.loadMap(), workMetadataRepo.loadMap()]);
    expect(x.byWork).toBe(y.byWork);
  });

  it('换 `limit` 不复用别人的结果（触顶口径不能串）', async () => {
    const capped = await workMetadataRepo.loadMap(1);
    expect(capped.truncated).toBe(true);
    const full = await workMetadataRepo.loadMap();
    expect(full.truncated).toBe(false);
    expect(full.byWork.size).toBe(2);
  });
});

describe('失效路径', () => {
  it('`replaceRoot` 之后当场见新值', async () => {
    await workMetadataRepo.loadMap();
    await workMetadataRepo.replaceRoot(ROOT, [meta(idA, 1988)]);
    const after = await workMetadataRepo.loadMap();
    expect(after.byWork.size).toBe(1);
    expect(after.byWork.get(idA)?.year).toBe(1988);
    expect(after.byWork.get(idB)).toBeUndefined();
  });

  it('`deleteByRoot` 与 `removeMany` 同样当场作废', async () => {
    await workMetadataRepo.loadMap();
    await workMetadataRepo.removeMany([idA]);
    expect((await workMetadataRepo.loadMap()).byWork.size).toBe(1);
    await workMetadataRepo.loadMap();
    await workMetadataRepo.deleteByRoot(ROOT);
    const empty = await workMetadataRepo.loadMap();
    expect(empty.byWork.size).toBe(0);
    expect(empty.truncated).toBe(false);
  });

  it('绕过仓储加行：靠行数复核当场重扫，不用等 TTL', async () => {
    const idC = stableId('lw', ROOT, 'c');
    await workMetadataRepo.loadMap();
    await rawPut(meta(idC, 1990));
    const after = await workMetadataRepo.loadMap();
    expect(after.byWork.size).toBe(3);
  });

  it('绕过仓储删行：同样当场重扫', async () => {
    await workMetadataRepo.loadMap();
    await withTx(['workMetadata'], 'readwrite', (tx) => tx.objectStore(STORE_NAMES.workMetadata).delete(idB));
    expect((await workMetadataRepo.loadMap()).byWork.size).toBe(1);
  });

  it('如实记录：行数不变的原地改写只有 TTL 能兜住', async () => {
    await workMetadataRepo.loadMap();
    await rawPut(meta(idA, 1888));
    // TTL 之内命中的仍是旧值——这条不是缺陷清单，是这层缓存说出口的代价
    expect((await workMetadataRepo.loadMap()).byWork.get(idA)?.year).toBe(1997);
    clockShift += LOCAL_METADATA_MAP_CACHE_TTL_MS + 1;
    expect((await workMetadataRepo.loadMap()).byWork.get(idA)?.year).toBe(1888);
  });

  it('正控制：`__resetCache()` 之后一定重扫（测试与整库换数据的调用方都走这道门）', async () => {
    const before = await workMetadataRepo.loadMap();
    workMetadataRepo.__resetCache();
    const after = await workMetadataRepo.loadMap();
    expect(after.byWork).not.toBe(before.byWork);
    expect([...after.byWork.keys()]).toEqual([...before.byWork.keys()]);
  });

  it('扫描期间落下的写不会被结果续命（epoch 守卫）', async () => {
    const scanning = workMetadataRepo.loadMap();
    await workMetadataRepo.replaceRoot(ROOT, [meta(idA, 1970)]);
    await scanning;
    const after = await workMetadataRepo.loadMap();
    expect(after.byWork.size).toBe(1);
    expect(after.byWork.get(idA)?.year).toBe(1970);
  });
});
