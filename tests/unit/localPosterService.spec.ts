/**
 * 用户指定封面的读写（MD-03 批次 C）：`localPosterService`。
 *
 * 判定本身在 `localWorksProjection.spec.ts`（落库）钉，这里只钉 IO 那一层，四件事：
 * 1. **候选只列可用图**，且「当前用的是哪张」按 `fileId` 命中当前条目——与投影同口径，
 *    指定落在一张现在取不到的图上时面板不能还写着「正在用它」（那条此刻不生效）；
 * 2. **指定只能钉在真实文件身份上**：条目不在索引里、根对不上、不是图片，一律丢弃；
 * 3. **一个目录只留一条**：换一张就把上一张的账撤掉，别留两条互相矛盾的指定；
 * 4. **写与删都不自己请重建**（重建是整根折叠，只在面板收起时请一次），读失败给空清单不崩页。
 *
 * 全用真 IndexedDB（`resetAll` 清库），不 mock 仓储：这张表的价值就在「写进去下一轮读得回来」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localPosterService } from '@/services/localPosterService';
import { localRootIdOf } from '@/services/localRootService';
import { localWorkProjectionService } from '@/services/localWorkProjectionService';
import { newId } from '@/shared/id';
import type { LocalEntryKind, LocalFileEntry } from '@/types';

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
    mimeType: kind === 'image' ? 'image/jpeg' : 'video/mp4',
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

describe('候选清单（面板读的那一层）', () => {
  it('只列这一层目录的可用图，顺序按路径字典序，取不到的另算一笔', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [
      ['沙丘/Dune.2021.mkv', 'video'],
      ['沙丘/fanart.jpg', 'image'],
      ['沙丘/poster.jpg', 'image'],
      ['沙丘/dead.jpg', 'image', { availability: 'missing' }],
      ['沙丘/深一层/inner.jpg', 'image'],
      ['别的目录/other.jpg', 'image'],
      ['沙丘/Dune.2021.zh.srt', 'subtitle'],
    ]);

    const choices = await localPosterService.listChoices(rootId, '沙丘');
    // 子目录那张属于另一个作品行，视频与字幕不进候选：面板摆的是「这个目录里的图」
    expect(choices.candidates.map((c) => c.name)).toEqual(['fanart.jpg', 'poster.jpg']);
    expect(choices).toMatchObject({ imageCount: 3, unusableCount: 1, truncated: false, currentFileId: null });
    // 身份带实时代次，缓存键才能跟着内容走
    expect(choices.candidates[0]).toMatchObject({ revision: 1 });
  });

  it('候选里的 `fileId` 就是索引里的图片行，面板据此取字节', async () => {
    const rootId = await seedRoot();
    const rows = await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/pic.jpg', 'image', { revision: 5 }],
    ]);
    const img = rows.find((r) => r.kind === 'image') as LocalFileEntry;
    const choices = await localPosterService.listChoices(rootId, '沙丘');
    expect(choices.candidates[0]?.fileId).toBe(img.id);
    expect(choices.candidates[0]?.revision).toBe(5);
    expect(choices.candidates[0]?.relativePath).toBe('沙丘/pic.jpg');
  });

  it('目录里没图 = 空候选、`imageCount` 0，不是报错', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [['沙丘/a.mp4', 'video']]);
    const choices = await localPosterService.listChoices(rootId, '沙丘');
    expect(choices).toMatchObject({ candidates: [], imageCount: 0, unusableCount: 0, currentFileId: null });
  });

  it('读取失败给空清单 + 一句日志：换封面是增强入口，不该让整页片库崩', async () => {
    const rootId = await seedRoot();
    vi.spyOn(localFileRepo, 'listDirEntries').mockRejectedValueOnce(new Error('桥挂了'));
    await expect(localPosterService.listChoices(rootId, '沙丘')).resolves.toMatchObject({
      candidates: [],
      imageCount: 0,
      currentFileId: null,
    });
  });
});

describe('指定与恢复（localPosterService.pick / reset）', () => {
  it('挑中后「当前使用」就是那张，且按 `fileId` 写进库', async () => {
    const rootId = await seedRoot();
    const rows = await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
      ['沙丘/y.jpg', 'image'],
    ]);
    const wanted = rows.find((r) => r.name === 'y.jpg') as LocalFileEntry;

    expect(await localPosterService.pick(rootId, '沙丘', wanted.id)).toBe(true);
    expect(await localPosterOverrideRepo.get(wanted.id)).toMatchObject({
      rootId,
      dirPath: '沙丘',
      name: 'y.jpg',
    });
    expect((await localPosterService.listChoices(rootId, '沙丘')).currentFileId).toBe(wanted.id);
  });

  it('同目录换一张只留一条：上一张的账随之撤掉', async () => {
    const rootId = await seedRoot();
    const rows = await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
      ['沙丘/y.jpg', 'image'],
    ]);
    const first = rows.find((r) => r.name === 'x.jpg') as LocalFileEntry;
    const second = rows.find((r) => r.name === 'y.jpg') as LocalFileEntry;

    await localPosterService.pick(rootId, '沙丘', first.id);
    await localPosterService.pick(rootId, '沙丘', second.id);

    const left = await localPosterOverrideRepo.listByRoot(rootId);
    expect(left.map((r) => r.fileId)).toEqual([second.id]);
    expect(await localPosterOverrideRepo.get(first.id)).toBeNull();
  });

  it('条目已不在索引里就丢弃，不留一条指不到文件的孤儿指定', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [['沙丘/a.mp4', 'video']]);
    expect(await localPosterService.pick(rootId, '沙丘', 'no-such-file')).toBe(false);
    expect(await localPosterOverrideRepo.listByRoot(rootId)).toEqual([]);
  });

  it('跨根不串、视频不能当封面：两种写法都被拦住', async () => {
    const rootA = await seedRoot();
    const rootB = await seedRoot('local-fs:primary:TV');
    const rowsA = await seedFiles(rootA, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
    ]);
    await seedFiles(rootB, [['别的/b.mp4', 'video']]);

    // 拿 A 根的图片往 B 根上指定：条目根对不上，丢弃
    expect(await localPosterService.pick(rootB, '别的', rowsA[1]!.id)).toBe(false);
    // 视频文件不能当封面：候选只来自图片，写进来的也必须是图片
    expect(await localPosterService.pick(rootA, '沙丘', rowsA[0]!.id)).toBe(false);
    expect(await localPosterOverrideRepo.listByRoot(rootA)).toEqual([]);
    expect(await localPosterOverrideRepo.listByRoot(rootB)).toEqual([]);
  });

  it('指定的图现在取不到时，面板不把它说成「当前使用」（与投影同口径）', async () => {
    const rootId = await seedRoot();
    const rows = await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
      ['沙丘/y.jpg', 'image'],
    ]);
    const wanted = rows.find((r) => r.name === 'x.jpg') as LocalFileEntry;
    await localPosterService.pick(rootId, '沙丘', wanted.id);
    await localFileRepo.putBatch([{ ...wanted, availability: 'permission_required' }]);

    const choices = await localPosterService.listChoices(rootId, '沙丘');
    expect(choices.currentFileId).toBeNull();
    expect(choices.candidates.map((c) => c.name)).toEqual(['y.jpg']);
    expect(choices.unusableCount).toBe(1);
  });

  it('图搬进别的目录后，指定跟着文件走：老目录不再显示「当前使用」，新目录显示', async () => {
    const rootId = await seedRoot();
    const rows = await seedFiles(rootId, [
      ['甲/a.mp4', 'video'],
      ['甲/x.jpg', 'image'],
      ['乙/b.mp4', 'video'],
    ]);
    const picked = rows.find((r) => r.kind === 'image') as LocalFileEntry;
    await localPosterService.pick(rootId, '甲', picked.id);
    expect((await localPosterService.listChoices(rootId, '甲')).currentFileId).toBe(picked.id);

    await localFileRepo.putBatch([{ ...picked, relativePath: '乙/x.jpg' }]);
    expect((await localPosterService.listChoices(rootId, '甲')).currentFileId).toBeNull();
    expect((await localPosterService.listChoices(rootId, '乙')).currentFileId).toBe(picked.id);

    // 「恢复自动」删的是当前生效那行（按 `fileId`）：按目录删在搬家后会删空，按钮就成了摆设
    await localPosterService.reset(rootId, '乙');
    expect(await localPosterOverrideRepo.get(picked.id)).toBeNull();
    expect((await localPosterService.listChoices(rootId, '乙')).currentFileId).toBeNull();
  });

  it('恢复自动在没有指定的目录上是空操作，不报错也不留行', async () => {
    const rootId = await seedRoot();
    await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
    ]);
    await expect(localPosterService.reset(rootId, '沙丘')).resolves.toBeUndefined();
    expect(await localPosterOverrideRepo.listByRoot(rootId)).toEqual([]);
  });

  it('写与删都不自己请重建，只有 `requestRefresh` 会（重建是整根折叠，收起时请一次）', async () => {
    const rootId = await seedRoot();
    const spy = vi.spyOn(localWorkProjectionService, 'requestRebuild').mockImplementation(() => undefined);
    const rows = await seedFiles(rootId, [
      ['沙丘/a.mp4', 'video'],
      ['沙丘/x.jpg', 'image'],
    ]);
    const picked = rows.find((r) => r.kind === 'image') as LocalFileEntry;

    await localPosterService.pick(rootId, '沙丘', picked.id);
    await localPosterService.reset(rootId, '沙丘');
    expect(spy).not.toHaveBeenCalled();

    localPosterService.requestRefresh(rootId);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(rootId);
  });
});
