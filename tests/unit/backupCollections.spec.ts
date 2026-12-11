/**
 * 片单域的可移植快照（HI-02 批次 C）
 *
 * 片单和 BK-02 那批本地域数据有个关键差别：**条目本体本来就跨机成立**（决策 D2 绑的是作品根
 * 标题，不是 `localWorks.workId`），会失效的只有 `nav` 里那几格本机 id。所以这里要钉死的不是
 * 「结构带没带全」，而是三件更容易悄悄坏掉的事：
 *
 * 1. **本机身份一格都不许进文档**（决策 U1 同口径）。`nav.fileId` 换机后指向的是**另一台机器
 *    的那个文件**，接回去等于给条目挂一个会播错片的起播按钮——比没有按钮坏得多。在线族
 *    （`origin = 'web'`）的 `sourceId / mediaId` 由订阅与源派生、源本身随备份走，才留得下来。
 * 2. **便携锚点的排序口径必须和片库快照同源**。`localRef.rootIndex` 是按 `addedAt` 升序的 1 基
 *    序号；片单侧若自己排一次，`rootIndex = 2` 就会指到片库快照里的**另一个根**，重关联把线索
 *    钉到别的目录上，而且界面看不出来。所以这里拿 `collectLocalLibrary` 的真值做交叉断言。
 * 3. **手改的文档不能带进库**。`fileKey` 一律按 `rootIndex + relativePath` 重算（信了文档那格，
 *    等于允许备份把某条数据钉到任意文件上）；`nav.origin` 不是 web 的一律当没线索；所属片单不
 *    在这份文档里的条目直接跳过，否则库里长出一条无处安放的孤儿行。
 *
 * 「没带片单」与「带了一张空片单」是两回事（覆盖模式下后者要清空本机片单），所以空表返回
 * `null` 而不是空壳，这条也在用例里。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { backupFileKeyOf, collectLocalLibrary } from '@/services/backupLocalLibrary';
import {
  collectCollections,
  normalizeCollections,
  summarizeCollections,
} from '@/services/backupCollections';
import { COLLECTION_ITEMS_MAX, COLLECTIONS_MAX } from '@/shared/constants';
import type {
  CollectionItemRecord,
  CollectionRecord,
  LocalFileEntry,
  LocalRootRecord,
} from '@/types';

import { resetAll } from './helpers';

const T0 = 1_700_000_000_000;
const ROOT_A = 'lr-a';
const ROOT_B = 'lr-b';
const COL_ID = 'col-1';

/** 与 `relinkBackupGuard` 规则 ① 同一张名单：文档里出现且值非空即缺陷 */
const NON_PORTABLE = ['uri', 'handle', 'documentId', 'rootId', 'fileId', 'workId'];

function root(id: string, displayName: string, addedAt: number): LocalRootRecord {
  return {
    id,
    platform: 'android',
    uri: `content://com.android.externalstorage.documents/tree/primary%3A${displayName}`,
    displayName,
    state: 'granted',
    stateReason: null,
    stateCheckedAt: T0,
    lastScanAt: T0,
    addedAt,
    updatedAt: T0,
  };
}

function file(rootId: string, relativePath: string): LocalFileEntry {
  const name = relativePath.split('/').pop() ?? relativePath;
  return {
    id: `${rootId}:${relativePath}`,
    rootId,
    relativePath,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1024,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run1',
  };
}

function collection(over: Partial<CollectionRecord> = {}): CollectionRecord {
  return { id: COL_ID, name: '想看', note: '一句话备注', createdAt: T0 - 9000, updatedAt: T0 - 1000, ...over };
}

function item(over: Partial<CollectionItemRecord> = {}): CollectionItemRecord {
  return {
    id: `ci-${over.title ?? 'x'}`,
    collectionId: COL_ID,
    root: over.title ? String(over.title).trim().toLowerCase() : '',
    fallbackKey: null,
    title: '士兵突击',
    posterUrl: 'https://img/douban/1.jpg',
    type: 'series',
    year: 2006,
    note: '第九集那段',
    nav: null,
    sourceIds: ['src-a', 'src-b'],
    pendingRelink: false,
    sortOrder: 1024,
    addedAt: T0 - 8000,
    updatedAt: T0 - 2000,
    ...over,
  };
}

/** 递归收集一个对象里所有**值非空**的机器身份键（`fileId: null` 是刻意留空，不算泄露） */
function leakedKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const child of value) leakedKeys(child, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (NON_PORTABLE.includes(key) && child !== null && child !== undefined) out.push(key);
      leakedKeys(child, out);
    }
  }
  return out;
}

async function seedLocalRoots(): Promise<void> {
  // B 先加（addedAt 更早）→ 便携序号是 1，A 是 2。刻意与「参数顺序」相反，排序口径写错就会露出来
  await localRootRepo.save(root(ROOT_B, 'MovieB', T0 - 7000));
  await localRootRepo.save(root(ROOT_A, 'MovieA', T0 - 6000));
  await localFileRepo.putBatch([
    file(ROOT_A, '士兵突击/ep01.mkv'),
    file(ROOT_B, '别的片/ep01.mkv'),
  ]);
}

beforeEach(async () => {
  await resetAll();
});

describe('片单域导出（HI-02 批次 C）', () => {
  it('两张表都空 → null（没带片单 ≠ 带一张空片单）', async () => {
    expect(await collectCollections()).toBeNull();
  });

  it('只剩孤儿条目 → 返回空文档并丢弃该行，不把脏状态固化进备份', async () => {
    await collectionItemRepo.save(item({ collectionId: 'col-gone' }));
    const doc = await collectCollections();
    expect(doc).not.toBeNull();
    expect(doc?.collections).toEqual([]);
    expect(doc?.items).toEqual([]);
  });

  it('① 文档里一格本机身份都没有', async () => {
    await seedLocalRoots();
    await collectionRepo.save(collection());
    await collectionItemRepo.saveMany([
      item({
        id: 'ci-local',
        title: '士兵突击',
        nav: {
          origin: 'local',
          sourceId: null,
          mediaId: 'work-1',
          episodeId: '1-1',
          lineId: 'local',
          taskId: null,
          fileId: file(ROOT_A, '士兵突击/ep01.mkv').id,
        },
      }),
      item({
        id: 'ci-web',
        title: '凡人修仙传',
        nav: {
          origin: 'web',
          sourceId: 'src-a',
          mediaId: 'm-9527',
          episodeId: 'e-3',
          lineId: 'line-1',
          taskId: null,
          fileId: null,
        },
      }),
      item({
        id: 'ci-dl',
        title: '流浪地球',
        nav: {
          origin: 'download',
          sourceId: null,
          mediaId: 'm-1',
          episodeId: 'e-1',
          lineId: null,
          taskId: 'task-777',
          fileId: null,
        },
      }),
    ]);

    const doc = await collectCollections();
    const roundTripped = JSON.parse(JSON.stringify(doc));
    expect(leakedKeys(roundTripped)).toEqual([]);

    const byId = new Map(doc?.items.map((node) => [node.title, node]) ?? []);
    // 本地族：线索剥掉，换成便携锚点（`rootIndex` 取的是 addedAt 口径里的那个根）
    const local = byId.get('士兵突击');
    expect(local?.nav).toBeNull();
    expect(local?.localRef).not.toBeNull();
    expect(local?.localRef?.rootIndex).toBe(2);
    expect(local?.localRef?.relativePath).toBe('士兵突击/ep01.mkv');
    // 在线族：源侧 id 随订阅走，照搬有效
    expect(byId.get('凡人修仙传')?.nav).toMatchObject({ origin: 'web', sourceId: 'src-a', mediaId: 'm-9527' });
    expect(byId.get('凡人修仙传')?.localRef).toBeNull();
    // 下载族：任务不随备份恢复，既没有线索也没有锚点
    expect(byId.get('流浪地球')?.nav).toBeNull();
    expect(byId.get('流浪地球')?.localRef).toBeNull();
  });

  it('② 锚点与片库快照同口径：rootIndex 与 fileKey 都能对上导出侧的真值', async () => {
    await seedLocalRoots();
    await collectionRepo.save(collection());
    await collectionItemRepo.save(item({
      id: 'ci-local',
      nav: {
        origin: 'local',
        sourceId: null,
        mediaId: 'work-1',
        episodeId: '1-1',
        lineId: 'local',
        taskId: null,
        fileId: file(ROOT_B, '别的片/ep01.mkv').id,
      },
    }));

    const doc = await collectCollections();
    const lib = await collectLocalLibrary({ fullIndex: true });
    const ref = doc?.items[0].localRef;
    expect(ref).not.toBeNull();

    // 根号要对上片库快照里**同一个根**（`displayName` 是唯一能对外的身份）
    const rootNode = lib?.roots.find((node) => node.rootIndex === ref?.rootIndex);
    expect(rootNode?.displayName).toBe('MovieB');
    // 便携键要对上片库快照里那条文件的键——重关联就是拿它去接本机扫出来的行
    const fileNode = lib?.files.find((node) => node.fileKey === ref?.fileKey);
    expect(fileNode).toMatchObject({ rootIndex: ref?.rootIndex, relativePath: '别的片/ep01.mkv' });
    expect(ref?.fileKey).toBe(backupFileKeyOf(ref?.rootIndex as number, '别的片/ep01.mkv'));
  });

  it('线索指向的文件已不在库里 → 只丢线索，条目本体照走', async () => {
    await seedLocalRoots();
    await collectionRepo.save(collection());
    await collectionItemRepo.save(item({
      id: 'ci-broken',
      title: '已删的片',
      nav: {
        origin: 'local',
        sourceId: null,
        mediaId: 'work-1',
        episodeId: '1-1',
        lineId: 'local',
        taskId: null,
        fileId: 'f-gone',
      },
    }));

    const doc = await collectCollections();
    expect(doc?.items).toHaveLength(1);
    expect(doc?.items[0]).toMatchObject({ title: '已删的片', nav: null, localRef: null });
  });

  it('结构字段原样过一遍（「片单可增删改排」的数据得活到恢复之后）', async () => {
    await collectionRepo.save(collection());
    await collectionItemRepo.save(item({ id: 'ci-1', pendingRelink: true }));
    const doc = await collectCollections();
    expect(doc?.collections[0]).toEqual(collection());
    expect(doc?.items[0]).toMatchObject({
      root: item().root,
      title: '士兵突击',
      posterUrl: 'https://img/douban/1.jpg',
      type: 'series',
      year: 2006,
      note: '第九集那段',
      sourceIds: ['src-a', 'src-b'],
      sortOrder: 1024,
      addedAt: T0 - 8000,
      updatedAt: T0 - 2000,
    });
  });
});

describe('片单域校验（HI-02 批次 C）', () => {
  function rawItem(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      collectionId: COL_ID,
      root: '士兵突击',
      fallbackKey: null,
      title: '士兵突击',
      posterUrl: null,
      type: 'series',
      year: 2006,
      note: null,
      sourceIds: [],
      sortOrder: 1024,
      addedAt: T0,
      updatedAt: T0,
      nav: null,
      localRef: null,
      ...over,
    };
  }

  it('没带片单 → null；带了但形状不对 → 空文档（不抛错）', () => {
    expect(normalizeCollections(undefined)).toBeNull();
    expect(normalizeCollections(null)).toBeNull();
    expect(normalizeCollections('x')).toMatchObject({ collections: [], items: [] });
    expect(normalizeCollections([])).toMatchObject({ collections: [], items: [] });
  });

  it('空文档要如实返回空数组：覆盖模式下这就是「清空本机片单」', () => {
    const doc = normalizeCollections({ collections: [], items: [] });
    expect(doc).not.toBeNull();
    expect(doc?.collections).toEqual([]);
    expect(doc?.items).toEqual([]);
  });

  it('③ 手改的 fileKey 一律重算，非在线族的线索一律不认', () => {
    const doc = normalizeCollections({
      exportedAt: T0,
      collections: [collection()],
      items: [rawItem({
        id: 'whatever',
        nav: { origin: 'local', sourceId: null, mediaId: 'work-1', fileId: 'other-machine-file' },
        localRef: { rootIndex: 2, fileKey: 'forged-key', relativePath: '士兵突击/ep01.mkv' },
      })],
    });
    const node = doc?.items[0];
    expect(node?.nav).toBeNull();
    expect(node?.localRef).toEqual({
      rootIndex: 2,
      fileKey: backupFileKeyOf(2, '士兵突击/ep01.mkv'),
      relativePath: '士兵突击/ep01.mkv',
    });
    expect(leakedKeys(doc)).toEqual([]);
  });

  it('web 线索里塞 fileId 也会被强制清空（归一化侧不给本机身份开门）', () => {
    const doc = normalizeCollections({
      exportedAt: T0,
      collections: [collection()],
      items: [rawItem({ nav: { origin: 'web', sourceId: 'src-a', mediaId: 'm-1', fileId: 'x' } })],
    });
    expect(doc?.items[0].nav).toEqual({
      origin: 'web',
      sourceId: 'src-a',
      mediaId: 'm-1',
      episodeId: null,
      lineId: null,
      taskId: null,
      fileId: null,
    });
  });

  it('rootIndex 非法（0 / 负数 / 非数字）的锚点当没有锚点', () => {
    for (const bad of [0, -3, 'two']) {
      const doc = normalizeCollections({
        exportedAt: T0,
        collections: [collection()],
        items: [rawItem({ localRef: { rootIndex: bad, fileKey: 'k', relativePath: 'a/b.mkv' } })],
      });
      expect(doc?.items[0].localRef).toBeNull();
    }
  });

  it('孤儿条目 / 重复片单 / 重复条目都挡住', () => {
    const doc = normalizeCollections({
      exportedAt: T0,
      collections: [
        collection(),
        collection({ id: COL_ID, name: '同 id 的第二张' }),
        collection({ id: 'col-2', name: '另一张' }),
      ],
      items: [
        rawItem({ collectionId: 'col-gone', title: '无处安放' }),
        rawItem({ title: '士兵突击' }),
        rawItem({ title: '  士兵突击 ' }),
        rawItem({ collectionId: 'col-2', title: '士兵突击' }),
        rawItem({ collectionId: '', title: '没有片单 id' }),
        rawItem({ collectionId: COL_ID, title: '' }),
      ],
    });
    expect(doc?.collections.map((node) => node.name)).toEqual(['想看', '另一张']);
    // 同单同作品只留第一条；换一张单同名的照留（跨单不去重）
    expect(doc?.items.map((node) => `${node.collectionId}/${node.title}`)).toEqual([
      `${COL_ID}/士兵突击`,
      'col-2/士兵突击',
    ]);
  });

  it('上限截断有账可查：输入条数 − 落库条数就是「丢了多少」', () => {
    const collections = Array.from({ length: COLLECTIONS_MAX + 3 }, (_, i) => collection({
      id: `col-${i}`,
      name: `片单${i}`,
    }));
    const items = Array.from({ length: COLLECTION_ITEMS_MAX + 5 }, (_, i) => rawItem({
      collectionId: 'col-0',
      root: `r-${i}`,
      title: `条目${i}`,
    }));
    const doc = normalizeCollections({ exportedAt: T0, collections, items });
    expect(doc?.collections).toHaveLength(COLLECTIONS_MAX);
    expect(doc?.items).toHaveLength(COLLECTION_ITEMS_MAX);
  });

  it('认不出的类型退成 other，而不是丢掉整条', () => {
    const doc = normalizeCollections({
      exportedAt: T0,
      collections: [collection()],
      items: [rawItem({ type: 'tokusatsu', year: '2006', sortOrder: null })],
    });
    expect(doc?.items[0]).toMatchObject({ type: 'other', year: null, sortOrder: 0 });
  });

  it('summarizeCollections 的 pendingRelink 只数带锚点的条目', () => {
    const doc = normalizeCollections({
      exportedAt: T0,
      collections: [collection()],
      items: [
        rawItem({ root: 'r-a', title: 'A', localRef: { rootIndex: 1, fileKey: 'k', relativePath: 'a.mkv' } }),
        rawItem({ root: 'r-b', title: 'B', localRef: { rootIndex: 0, fileKey: 'k', relativePath: 'b.mkv' } }),
        rawItem({ root: 'r-c', title: 'C' }),
      ],
    });
    expect(summarizeCollections(doc)).toEqual({ collections: 1, items: 3, pendingRelink: 1 });
    expect(summarizeCollections(null)).toEqual({ collections: 0, items: 0, pendingRelink: 0 });
  });
});
