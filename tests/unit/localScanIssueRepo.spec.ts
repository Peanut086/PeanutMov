import { beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '@/db/index';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { stableId } from '@/shared/id';
import type { LocalScanIssue } from '@/types';

import { resetAll } from './helpers';

/**
 * IM-04 批次 B：扫描逐条证据仓储（`localScanIssues`，DB v17）。
 *
 * 这个仓储很薄（按根读、批写、按根清、按族清），值得钉的是它的**形状**为什么是这样：
 *
 * - 主键由调用方拼（`stableId('lsi', rootId, kind, relativePath)`），所以「同一路径再撞一次」
 *   天然是覆盖写而不是加行——续扫、重复枚举都不会把样本堆成两倍；
 * - 写入口必须带调用方的事务（没有自开事务的重载），证据才能与它所属那一批的代次闸门同生共死；
 * - 跨根必须隔离：清账与读数都按根走，漏一条就是「A 根的坏目录出现在 B 根的报告里」。
 */

function row(
  rootId: string,
  kind: LocalScanIssue['kind'],
  relativePath: string,
  over: Partial<LocalScanIssue> = {},
): LocalScanIssue {
  return {
    id: stableId('lsi', rootId, kind, relativePath),
    rootId,
    runId: 'run-1',
    kind,
    relativePath,
    code: kind === 'dir_failed' ? 'E_PERMISSION_REQUIRED' : null,
    detail: kind === 'dir_failed' ? 'E_PERMISSION_REQUIRED：cannot read' : 'txt',
    at: 1_000,
    ...over,
  };
}

beforeEach(async () => {
  await resetAll();
});

describe('localScanIssueRepo（DB v17）', () => {
  it('同一路径同族重复写是覆盖：行不翻倍，`runId` / `at` 随最后一次', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch([row('root-a', 'ext_skipped', 'a.txt')], tx),
    );
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch([row('root-a', 'ext_skipped', 'a.txt', { runId: 'run-2', at: 2_000 })], tx),
    );
    const rows = await localScanIssueRepo.listByRoot('root-a');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.runId).toBe('run-2');
    expect(rows[0]?.at).toBe(2_000);
  });

  it('同一路径不同族是两行：目录既可能读不到、里面的文件也可能扩展名不支持', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch(
        [row('root-a', 'ext_skipped', 'Movie/a.txt'), row('root-a', 'dir_failed', 'Movie')],
        tx,
      ),
    );
    const rows = await localScanIssueRepo.listByRoot('root-a');
    expect(rows.map((r) => r.kind).sort()).toEqual(['dir_failed', 'ext_skipped']);
  });

  it('按根读只回本根，按根清只清本根', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch(
        [row('root-a', 'ext_skipped', 'a.txt'), row('root-b', 'ext_skipped', 'b.txt')],
        tx,
      ),
    );
    expect((await localScanIssueRepo.listByRoot('root-a')).map((r) => r.relativePath)).toEqual(['a.txt']);
    expect((await localScanIssueRepo.listByRoot('root-b')).map((r) => r.relativePath)).toEqual(['b.txt']);
    expect(await localScanIssueRepo.deleteByRoot('root-a')).toBe(1);
    expect(await localScanIssueRepo.listByRoot('root-a')).toEqual([]);
    expect(await localScanIssueRepo.listByRoot('root-b')).toHaveLength(1);
  });

  it('按族清账只洗这一族：跨根隔离，且带事务的形参与调用方同生共死', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch(
        [
          row('root-a', 'ext_skipped', 'a.txt'),
          row('root-a', 'dir_failed', 'MovieA'),
          row('root-a', 'rematch_unmatched', 'b.mp4', { code: 'ambiguous' }),
          row('root-b', 'rematch_unmatched', 'c.mp4', { code: 'cap' }),
        ],
        tx,
      ),
    );

    // BUG-04 批次 C 的落点：`rematch_unmatched` 是本轮结论，换轮要先洗掉；另两族不动
    expect(await localScanIssueRepo.deleteByKind('root-a', 'rematch_unmatched')).toBe(1);
    expect(
      (await localScanIssueRepo.listByRoot('root-a'))
        .map((r) => r.kind)
        .sort(),
    ).toEqual(['dir_failed', 'ext_skipped']);
    expect((await localScanIssueRepo.listByRoot('root-b')).map((r) => r.relativePath)).toEqual(['c.mp4']);

    // 事务内重载：外层失败回滚，被洗掉的那一行必须还在（否则本轮的闸门丢弃会变成永久失忆）
    await expect(
      withTx(['localScanIssues', 'sources'], 'readwrite', async (tx) => {
        await localScanIssueRepo.deleteByKind('root-b', 'rematch_unmatched', tx);
        const sources = tx.objectStore('sources');
        await sources.add({ id: 'x', key: 'dup' } as never);
        await sources.add({ id: 'y', key: 'dup' } as never);
      }),
    ).rejects.toThrow();
    expect(await localScanIssueRepo.listByRoot('root-b')).toHaveLength(1);
  });

  it('空批写不碰库（每页都会调，不能为 0 条开一次事务）', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) => localScanIssueRepo.putBatch([], tx));
    expect(await localScanIssueRepo.listByRoot('root-a')).toEqual([]);
  });

  it('写与调用方同事务：外层回滚，证据一行不留', async () => {
    await expect(
      withTx(['localScanIssues', 'sources'], 'readwrite', async (tx) => {
        await localScanIssueRepo.putBatch([row('root-a', 'ext_skipped', 'a.txt')], tx);
        // 撞 `by-key` 唯一索引让整事务失败（口径同 `db.spec.ts` 的回滚用例）
        const sources = tx.objectStore('sources');
        await sources.add({ id: 'x', key: 'dup' } as never);
        await sources.add({ id: 'y', key: 'dup' } as never);
      }),
    ).rejects.toMatchObject({ code: 'E_DB' });
    expect(await localScanIssueRepo.listByRoot('root-a')).toEqual([]);
  });

  it('响应式代理对象能落库（DataCloneError 回归位）', async () => {
    const { reactive } = await import('vue');
    const proxied = reactive(row('root-a', 'dir_failed', 'Movies/私有')) as LocalScanIssue;
    await withTx(['localScanIssues'], 'readwrite', (tx) => localScanIssueRepo.putBatch([proxied], tx));
    const rows = await localScanIssueRepo.listByRoot('root-a');
    expect(rows.map((r) => r.relativePath)).toEqual(['Movies/私有']);
  });

  it('读侧可以脱离调用方事务自开一次（报告层单独读数），写侧不行', async () => {
    await withTx(['localScanIssues'], 'readwrite', (tx) =>
      localScanIssueRepo.putBatch([row('root-a', 'ext_skipped', 'a.txt')], tx),
    );
    // 不传 tx 也要读得到：这条路径是报告每次核对真正走的那条
    expect((await localScanIssueRepo.listByRoot('root-a')).map((r) => r.relativePath)).toEqual(['a.txt']);
    // 写入口要求事务是类型层的约束（证据必须与它那一代的闸门同事务），运行时无 tx 直接抛
    await expect(
      (localScanIssueRepo.putBatch as unknown as (rows: LocalScanIssue[]) => Promise<void>)([
        row('root-a', 'ext_skipped', 'b.txt'),
      ]),
    ).rejects.toBeDefined();
  });
});
