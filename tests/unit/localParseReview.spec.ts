/**
 * 识别结果确认的读写（MD-01 批次 C）：`localParseOverrideRepo` + `localParseReviewService`。
 *
 * 判定本身在 `localIdentityService.spec.ts`（纯函数）与 `localWorksProjection.spec.ts`（落库）钉，
 * 这里只钉 IO 那一层，四件事：
 * 1. **确认只能钉在真实文件身份上**：条目不在索引里、或 `rootId` 对不上，就丢弃而不是留孤儿行；
 * 2. **非法值不进库**：年份越界、季集非整数当作「这格没写」，而不是存个 NaN 进去让下一轮算不明白；
 *    空串是用户明确说「没有」，与「这格没动」在数据上必须是两回事；
 * 3. **面板只列视频、只列这一层目录**：侧车文件和深一层条目都不该出现（口径同投影 U1）；
 * 4. **读失败不崩整页**：面板是增强入口，读不到就给空清单 + 一句日志。
 *
 * 全用真 IndexedDB（`resetAll` 清库），不 mock 仓储：这张表的价值就在「写进去下一轮读得回来」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localParseReviewService } from '@/services/localParseReviewService';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkProjectionService } from '@/services/localWorkProjectionService';
import { newId } from '@/shared/id';
import type { LocalEntryKind, LocalFileEntry, LocalParseOverride } from '@/types';

import { resetAll } from './helpers';

async function seedRoot(uri = 'local-fs:primary:Movies'): Promise<string> {
  const id = localRootIdOf(uri);
  await localRootRepo.save({
    id,
    platform: 'android',
    uri,
    displayName: uri.slice(uri.lastIndexOf(':') + 1),
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 10,
    lastScanAt: 100,
    addedAt: 10,
    updatedAt: 100,
    handle: null,
    activeScanId: null,
    scanGeneration: 1,
  });
  return id;
}

async function seedFiles(
  rootId: string,
  spec: Array<[path: string, kind?: LocalEntryKind, over?: Partial<LocalFileEntry>]>,
): Promise<LocalFileEntry[]> {
  const rows: LocalFileEntry[] = spec.map(([path, kind = 'video', over = {}]) => ({
    id: newId(),
    rootId,
    relativePath: path,
    name: path.split('/').pop() ?? path,
    ext: (path.split('.').pop() ?? '').toLowerCase(),
    kind,
    documentId: `doc:${path}`,
    mimeType: kind === 'subtitle' ? 'text/plain' : 'video/mp4',
    size: 1_024,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'run-1',
    ...over,
  }));
  await localFileRepo.putBatch(rows);
  return rows;
}

beforeEach(async () => {
  await resetAll();
  vi.restoreAllMocks();
});

describe('确认落库（localParseReviewService.confirm）', () => {
  it('写进去的行带上当时的代次与路径，判定与面板各取所需', async () => {
    const rootId = await seedRoot();
    const [entry] = await seedFiles(rootId, [['沙丘/Dune.2021.mkv']]);

    await expect(
      localParseReviewService.confirm({ rootId, fileId: entry!.id, year: 1994, title: ' 沙丘 ' }),
    ).resolves.toBe(true);

    const row = await localParseOverrideRepo.get(entry!.id);
    expect(row).toMatchObject({
      fileId: entry!.id,
      rootId,
      relativePath: '沙丘/Dune.2021.mkv',
      name: 'Dune.2021.mkv',
      revision: 1,
      patch: { year: 1994, title: '沙丘' },
    });
    expect(typeof row?.confirmedAt).toBe('number');
  });

  it('条目已不在索引里或根对不上时丢弃：确认只能钉在真实文件身份上', async () => {
    const rootId = await seedRoot();
    const otherRoot = await seedRoot('local-fs:primary:TV');
    const [entry] = await seedFiles(rootId, [['沙丘/Dune.2021.mkv']]);

    await expect(
      localParseReviewService.confirm({ rootId: otherRoot, fileId: entry!.id, year: 1994 }),
    ).resolves.toBe(false);
    await expect(
      localParseReviewService.confirm({ rootId, fileId: 'f:不在了', year: 1994 }),
    ).resolves.toBe(false);
    expect(await localParseOverrideRepo.listByRoot(rootId)).toEqual([]);
    expect(await localParseOverrideRepo.listByRoot(otherRoot)).toEqual([]);
  });

  it('非法数字当作「这格没写」，空串才是「用户说没有」', async () => {
    const rootId = await seedRoot();
    const [entry] = await seedFiles(rootId, [['沙丘/Dune.2021.mkv']]);

    await localParseReviewService.confirm({
      rootId,
      fileId: entry!.id,
      year: 30_000,
      season: 1.5,
      episode: -1,
    });
    // 不擅自取整：`1.5` 季不是「第 1 季」，圆成整数等于替用户改他写过的话
    expect((await localParseOverrideRepo.get(entry!.id))?.patch).toEqual({});

    await localParseReviewService.confirm({
      rootId,
      fileId: entry!.id,
      year: Number.NaN,
      episode: Number.POSITIVE_INFINITY,
    });
    expect((await localParseOverrideRepo.get(entry!.id))?.patch).toEqual({});

    await localParseReviewService.confirm({ rootId, fileId: entry!.id, year: null, title: '' });
    expect((await localParseOverrideRepo.get(entry!.id))?.patch).toEqual({ year: null, title: null });
  });

  it('同一文件重复确认是改口（天然幂等），只留一行', async () => {
    const rootId = await seedRoot();
    const [entry] = await seedFiles(rootId, [['沙丘/Dune.2021.mkv']]);

    await localParseReviewService.confirm({ rootId, fileId: entry!.id, year: 1994 });
    await localParseReviewService.confirm({ rootId, fileId: entry!.id, year: 2021 });

    expect(await localParseOverrideRepo.listByRoot(rootId)).toHaveLength(1);
    expect((await localParseOverrideRepo.get(entry!.id))?.patch.year).toBe(2021);

    await localParseReviewService.undo(entry!.id);
    expect(await localParseOverrideRepo.get(entry!.id)).toBeNull();
  });

  it('撤回后重建请求照样发出：否则卡片上的徽标停在旧数', () => {
    const spy = vi.spyOn(localWorkProjectionService, 'requestRebuild').mockImplementation(() => {});
    localParseReviewService.requestRefresh('lr:a');
    expect(spy).toHaveBeenCalledWith('lr:a');
  });
});

describe('待确认清单（面板读的那一层）', () => {
  it('只列视频、只列这一层目录，深一层的条目属于别的作品行', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [
      ['士兵突击/S01E01.mkv'],
      ['士兵突击/S01E02.mkv'],
      ['士兵突击/S01E02.zh.srt', 'subtitle'],
      ['士兵突击/fanart.jpg', 'image'],
      ['士兵突击/特别篇/花絮.mp4'],
    ]);

    const { items, truncated } = await localParseReviewService.listReviewItems(rootId, '士兵突击');

    expect(truncated).toBe(false);
    expect(items.map((i) => i.relativePath)).toEqual([
      '士兵突击/S01E01.mkv',
      '士兵突击/S01E02.mkv',
    ]);
    // 每行都给得出「凭什么这么说」，面板那句 `evidence` 不是事后编的
    expect(items[0]?.parsed.evidence.length).toBeGreaterThan(0);
  });

  it('根目录本身（dirPath 为空串）读的是散在根上的文件，不含任何子目录', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [['顶层.mp4'], ['沙丘/Dune.2021.mkv']]);

    const { items } = await localParseReviewService.listReviewItems(rootId, '');
    expect(items.map((i) => i.relativePath)).toEqual(['顶层.mp4']);
  });

  it('触顶时把 `truncated` 带出去：面板要说「可能还有未列出的文件」', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, Array.from({ length: 5 }, (_, i) => [`沙丘/片${i}.mp4`] as [string]));
    vi.spyOn(localFileRepo, 'listDirEntries').mockResolvedValue({ entries: [], truncated: true });

    await expect(localParseReviewService.listReviewItems(rootId, '沙丘')).resolves.toEqual({
      items: [],
      truncated: true,
    });
  });

  it('读失败给空清单而不抛错：片库页不该因一次索引读失败而崩', async () => {
    const rootId = await seedRoot();
    vi.spyOn(localFileRepo, 'listDirEntries').mockRejectedValue(new Error('桥挂了'));

    await expect(localParseReviewService.listReviewItems(rootId, '沙丘')).resolves.toEqual({
      items: [],
      truncated: false,
    });
  });

  it('确认过的文件在清单里标成 ok，过期确认标 stale 且仍念得出上次确认', async () => {
    const rootId = await seedRoot();
    const [live, stale] = await seedFiles(rootId, [
      ['混装/甲.mp4'],
      ['混装/乙.mp4', 'video', { revision: 4 }],
    ]);
    await localParseReviewService.confirm({ rootId, fileId: live!.id, year: 1994 });
    await localParseOverrideRepo.save({
      fileId: stale!.id,
      rootId,
      relativePath: stale!.relativePath,
      name: stale!.name,
      // 确认时文件还是第 1 代，现在已是第 4 代
      revision: 1,
      patch: { year: 2005 },
      confirmedAt: 1_000,
    });

    const { items } = await localParseReviewService.listReviewItems(rootId, '混装');
    const byId = new Map(items.map((i) => [i.fileId, i]));

    expect(byId.get(live!.id)).toMatchObject({ reason: 'ok', stale: false, effective: { year: 1994 } });
    const row = byId.get(stale!.id);
    expect(row).toMatchObject({ reason: 'stale', stale: true });
    expect(row?.override?.patch.year).toBe(2005);
    // 过期那行的生效值回到解析原判，不是用户那个已经说不准的数
    expect(row?.effective.year).toBeNull();
  });
});

describe('localParseOverrideRepo 的读取边界', () => {
  it('按根取与按目录取各归各，跨根不串', async () => {
    const rootA = await seedRoot();
    const rootB = await seedRoot('local-fs:primary:TV');
    const [a1, a2] = await seedFiles(rootA, [['沙丘/甲.mp4'], ['沙丘/乙.mp4']]);
    const [b1] = await seedFiles(rootB, [['沙丘/甲.mp4']]);
    for (const entry of [a1!, a2!, b1!]) {
      await localParseOverrideRepo.save({
        fileId: entry.id,
        rootId: entry.rootId,
        relativePath: entry.relativePath,
        name: entry.name,
        revision: 1,
        patch: { year: 2000 },
        confirmedAt: 1,
      });
    }

    // 比的是集合，不是写入顺序：`by-root` 索引给的是主键（`fileId`）升序，跟谁先点确认无关
    const idsOf = (rows: LocalParseOverride[]) => rows.map((r) => r.fileId).sort();

    expect(idsOf(await localParseOverrideRepo.listByRoot(rootA))).toEqual([a1!.id, a2!.id].sort());
    expect(idsOf(await localParseOverrideRepo.listByDir(rootA, '沙丘'))).toEqual([a1!.id, a2!.id].sort());
    expect((await localParseOverrideRepo.listByDir(rootA, '别的目录'))).toEqual([]);
    expect((await localParseOverrideRepo.mapByRoot(rootB)).size).toBe(1);
  });

  it('移除根时连带清账，只删自己那份', async () => {
    const rootA = await seedRoot();
    const rootB = await seedRoot('local-fs:primary:TV');
    const [a1] = await seedFiles(rootA, [['沙丘/甲.mp4']]);
    const [b1] = await seedFiles(rootB, [['沙丘/甲.mp4']]);
    for (const entry of [a1!, b1!]) {
      await localParseOverrideRepo.save({
        fileId: entry.id,
        rootId: entry.rootId,
        relativePath: entry.relativePath,
        name: entry.name,
        revision: 1,
        patch: { year: 2000 },
        confirmedAt: 1,
      });
    }

    expect(await localParseOverrideRepo.deleteByRoot(rootA)).toBe(1);
    expect(await localParseOverrideRepo.listByRoot(rootA)).toEqual([]);
    expect(await localParseOverrideRepo.listByRoot(rootB)).toHaveLength(1);
  });

  it('响应式容器里的对象直接写库会 DataCloneError：保存走纯副本（口径同 `localWorksRepo`）', async () => {
    const rootId = await seedRoot();
    const [entry] = await seedFiles(rootId, [['沙丘/甲.mp4']]);
    const { reactive } = await import('vue');
    const patch = reactive({ year: 2000 });

    await expect(
      localParseOverrideRepo.save({
        fileId: entry!.id,
        rootId,
        relativePath: entry!.relativePath,
        name: entry!.name,
        revision: 1,
        patch,
        confirmedAt: 1,
      }),
    ).resolves.toBeUndefined();
    expect((await localParseOverrideRepo.get(entry!.id))?.patch).toEqual({ year: 2000 });
  });

  it('同根同路径的两个目录只取直属：子目录条目由键区间天然排除', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [
      ['a/b/c/deep.mp4'],
      ['a/b/mid.mp4'],
      ['a/top.mp4'],
      ['topmost.mp4'],
    ]);

    expect((await localFileRepo.listDirEntries(rootId, 'a/b')).entries.map((r) => r.relativePath)).toEqual([
      'a/b/mid.mp4',
    ]);
    expect((await localFileRepo.listDirEntries(rootId, 'a')).entries.map((r) => r.relativePath)).toEqual([
      'a/top.mp4',
    ]);
    expect((await localFileRepo.listDirEntries(rootId, '')).entries.map((r) => r.relativePath)).toEqual([
      'topmost.mp4',
    ]);
  });

  it('`limit` 是硬上限：触顶就收工并回报 truncated，不把整目录读进内存', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, Array.from({ length: 10 }, (_, i) => [`沙丘/片${i}.mp4`] as [string]));

    const capped = await localFileRepo.listDirEntries(rootId, '沙丘', 4);
    expect(capped.entries).toHaveLength(4);
    expect(capped.truncated).toBe(true);

    const whole = await localFileRepo.listDirEntries(rootId, '沙丘', 20);
    expect(whole.entries).toHaveLength(10);
    expect(whole.truncated).toBe(false);
  });
});
