import { reactive } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '@/db/index';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { LOCAL_WORKS_REBUILD_BATCH } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalWorkRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 本地作品投影仓储（DB v11 / HM-02B 批次 A）。
 *
 * 这张表的能力面是**刻意收窄**的，所以用例有一半在钉「它拒绝做什么」：
 * - 不 `getAll`：投影存在的意义就是「不必把整根读进内存」，提供全表读等于把省下的内存花回去；
 * - 不提供单行改写：一行里全是目录内容的函数值，单独改一格就会和 `localFiles` 分岔，
 *   下一轮重建再无声覆盖——写入口只有 `replaceRoot`；
 * - 不提供跨根清空：一次清全库的按钮迟早会让人在半个片库上按下。
 * 剩下的用例钉真正的契约：整根替换的原子性、游标分批与提前收工、按根隔离。
 */

const ROOT_A = 'lr:a';
const ROOT_B = 'lr:b';

function work(rootId: string, dirPath: string, over: Partial<LocalWorkRecord> = {}): LocalWorkRecord {
  return {
    workId: stableId('lw', rootId, dirPath),
    rootId,
    dirPath,
    title: dirPath ? dirPath.slice(dirPath.lastIndexOf('/') + 1) : 'Movies',
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: 100,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
    ...over,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('localWorksRepo 的能力面（刻意不提供的事）', () => {
  it('没有全表读、没有单行改写、没有跨根清空', () => {
    const surface = localWorksRepo as unknown as Record<string, unknown>;
    // 有人加 `getAll()` 就是给界面开了条"把十万条读进内存"的路；加 `update/patch/save`
    // 就是允许投影与 localFiles 长期不一致。这两类改动的正确姿势是改重建逻辑，不是开新口子。
    for (const forbidden of ['getAll', 'list', 'all', 'save', 'put', 'update', 'patch', 'clear', 'deleteAll', 'deleteMany']) {
      expect(surface[forbidden], forbidden).toBeUndefined();
    }
    expect(typeof surface.replaceRoot).toBe('function');
    expect(typeof surface.scanWorks).toBe('function');
    expect(typeof surface.deleteByRoot).toBe('function');
  });

  it('单行替换没有入口：`replaceRoot` 是唯一的写路径（同根重复写 = 整根重来）', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a', { fileCount: 1 })]);
    // 同一个 workId 再整根写一次：不是"更新那一行"，是"这个根现在长这样"
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a', { fileCount: 9 })]);
    const rows = await readAll(ROOT_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fileCount).toBe(9);
  });
});

/** 只能经游标读全根——顺手把这条纪律用在断言里 */
async function readAll(rootId: string): Promise<LocalWorkRecord[]> {
  const out: LocalWorkRecord[] = [];
  await localWorksRepo.scanWorks(rootId, (batch) => {
    out.push(...batch);
  });
  return out;
}

describe('localWorksRepo 写：整根替换', () => {
  it('replaceRoot 删净该根旧行再写新行，别的根一点不动', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a'), work(ROOT_A, 'b'), work(ROOT_A, 'c/d')]);
    await localWorksRepo.replaceRoot(ROOT_B, [work(ROOT_B, 'x')]);
    expect(await localWorksRepo.countByRoot(ROOT_A)).toBe(3);
    expect(await localWorksRepo.countByRoot(ROOT_B)).toBe(1);

    // 第二轮用户删掉了 b、新增了 e：旧行必须消失，否则界面还在念已经不存在的专辑
    const removed = await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a'), work(ROOT_A, 'e')]);
    expect(removed).toBe(3);
    const dirs = (await readAll(ROOT_A)).map((r) => r.dirPath).sort();
    expect(dirs).toEqual(['a', 'e']);
    expect(await localWorksRepo.countByRoot(ROOT_B)).toBe(1);
    expect(await localWorksRepo.count()).toBe(3);
  });

  it('replaceRoot 空数组 = 把该根清空（不保留上一轮）', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a')]);
    expect(await localWorksRepo.replaceRoot(ROOT_A, [])).toBe(1);
    expect(await localWorksRepo.countByRoot(ROOT_A)).toBe(0);
    expect(await localWorksRepo.hasAnyFor(ROOT_A)).toBe(false);
  });

  it('超过一批的行数全部落库（分批写不该吞尾批）', async () => {
    const rows = Array.from({ length: LOCAL_WORKS_REBUILD_BATCH * 2 + 7 }, (_, i) =>
      work(ROOT_A, `d${i}`),
    );
    await localWorksRepo.replaceRoot(ROOT_A, rows);
    expect(await localWorksRepo.countByRoot(ROOT_A)).toBe(rows.length);
    expect((await readAll(ROOT_A)).length).toBe(rows.length);
  });

  it('给 tx 就并进调用方事务：调用方回滚，投影行一条都不留', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'old')]);
    await expect(
      withTx(['localWorks'], 'readwrite', async (tx) => {
        await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'new')], tx);
        throw new Error('boom');
      }),
    ).rejects.toBeTruthy();
    const dirs = (await readAll(ROOT_A)).map((r) => r.dirPath);
    // 原子性的唯一判据：既看不到新行，也没把旧行删干净
    expect(dirs).toEqual(['old']);
  });

  it('写响应式包过的行不炸结构化克隆（服务层可能从 ref 里取行）', async () => {
    const boxed = reactive([work(ROOT_A, 'a')]);
    await expect(localWorksRepo.replaceRoot(ROOT_A, boxed)).resolves.toBe(0);
    expect(await localWorksRepo.countByRoot(ROOT_A)).toBe(1);
  });
});

describe('localWorksRepo 读：游标流与统计', () => {
  it('scanWorks 按 batchSize 分批，回调收到的是整批且总数不丢', async () => {
    const rows = Array.from({ length: 11 }, (_, i) => work(ROOT_A, `d${i}`));
    await localWorksRepo.replaceRoot(ROOT_A, rows);
    const sizes: number[] = [];
    const out = await localWorksRepo.scanWorks(ROOT_A, (batch) => {
      sizes.push(batch.length);
    }, 4);
    expect(out).toEqual({ scanned: 11, stoppedEarly: false });
    // 4/4/3：尾批也要交出去，否则最后三个目录在界面上不存在
    expect(sizes).toEqual([4, 4, 3]);
  });

  it('onBatch 返回 false 立刻收工，stoppedEarly 与已读条数如实报', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => work(ROOT_A, `d${i}`));
    await localWorksRepo.replaceRoot(ROOT_A, rows);
    let seen = 0;
    const out = await localWorksRepo.scanWorks(ROOT_A, (batch) => {
      seen += batch.length;
      return false;
    }, 5);
    expect(out.stoppedEarly).toBe(true);
    expect(out.scanned).toBe(5);
    expect(seen).toBe(5);
  });

  it('rootId 传 null 走整表；传值只走该根的 by-root 区间', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a'), work(ROOT_A, 'b')]);
    await localWorksRepo.replaceRoot(ROOT_B, [work(ROOT_B, 'x')]);

    const aDirs: string[] = [];
    await localWorksRepo.scanWorks(ROOT_A, (batch) => {
      aDirs.push(...batch.map((r) => r.dirPath));
    });
    expect(aDirs.sort()).toEqual(['a', 'b']);

    const all: Array<[string, string]> = [];
    const out = await localWorksRepo.scanWorks(null, (batch) => {
      all.push(...batch.map((r) => [r.rootId, r.dirPath] as [string, string]));
    });
    expect(out.scanned).toBe(3);
    expect(all.filter(([rootId]) => rootId === ROOT_B)).toEqual([[ROOT_B, 'x']]);
  });

  it('空表：scanWorks 不回调、count 为 0、maxBuiltAt 回 0（"从未重建"不是 1970）', async () => {
    let calls = 0;
    const out = await localWorksRepo.scanWorks(ROOT_A, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    expect(out).toEqual({ scanned: 0, stoppedEarly: false });
    expect(await localWorksRepo.count()).toBe(0);
    expect(await localWorksRepo.maxBuiltAt()).toBe(0);
    expect(await localWorksRepo.get('nope')).toBeNull();
  });

  it('maxBuiltAt 取整表最大值，不看单根', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a', { builtAt: 500 })]);
    await localWorksRepo.replaceRoot(ROOT_B, [work(ROOT_B, 'x', { builtAt: 900 })]);
    expect(await localWorksRepo.maxBuiltAt()).toBe(900);
    await localWorksRepo.deleteByRoot(ROOT_B);
    expect(await localWorksRepo.maxBuiltAt()).toBe(500);
    expect(await localWorksRepo.countByRoot(ROOT_B)).toBe(0);
  });

  it('deleteByRoot 只删自己的根，返回删掉的条数', async () => {
    await localWorksRepo.replaceRoot(ROOT_A, [work(ROOT_A, 'a'), work(ROOT_A, 'b')]);
    await localWorksRepo.replaceRoot(ROOT_B, [work(ROOT_B, 'x')]);
    expect(await localWorksRepo.deleteByRoot(ROOT_A)).toBe(2);
    expect(await localWorksRepo.countByRoot(ROOT_A)).toBe(0);
    expect(await localWorksRepo.countByRoot(ROOT_B)).toBe(1);
    // 不存在的根：0 而不是抛错（清理链路要能重复跑）
    expect(await localWorksRepo.deleteByRoot('lr:none')).toBe(0);
  });
});
