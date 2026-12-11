/**
 * 片单服务的写侧口径（HI-02 批次 E）
 *
 * 这一页钉的是验收标准的前半句「片单可增删改排」在**库里**真的成立，以及五条纪律里最容易退化的三条：
 *
 * 1. **主键即去重**。同一部作品在三个源上被加进同一张单，落库必须是一行——这不是「显示时去重」，
 *    而是验收那句「跨源同作品只出现一个主条目」的写侧兑现。重复添加走并线索（补封面、并源 id），
 *    `addedAt` 与 `sortOrder` 一律不动：从另一个源再进一次不该把半年前攒下的条目顶到列表末尾。
 * 2. **手动序密集且整单重写**。增删移都重打 0..n-1，所以「挪到第 3 位」之后不存在两条同序或空洞；
 *    `reorder` 的序列必须正好覆盖当前所有行，差一条就抛错而不是静默丢条目。
 * 3. **上限是拒绝，不是截断**。片单是用户手工攒的，静默丢掉一条等于让他以为存下了。
 *
 * 撤销（决策 W4 同款）也在这里钉：整单删除与移除条目都返回快照，撤销按原样写回——
 * 条目要插回**原位**而不是追加到末尾，否则「撤销」变成「挪了个位置」。
 *
 * 还有一条只在跨单查询上才露脸的：合并边是**有方向**的（`被并写法 → 保留根`），`holdingsOf`
 * 若只折行侧不折查询侧，按被并掉的那个写法来查「这部片进了哪些单」会一条都不命中——明明进了单，
 * 选择器却勾不上。所以查询键与行键必须过同一个 `effectiveKeyOf`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 建合并边会顺带在后台发起一次作品投影整表重建（HI-01 决策 W1 的副作用）。它不 await，会和
 * 用例之间的 `resetAll()` 抢事务把删库挡到超时；投影本身由 `workHistoryService.spec.ts` 负责，
 * 这里钉成空操作（其余导出保持真实）。
 */
vi.mock('@/services/workHistoryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/workHistoryService')>();
  return {
    ...actual,
    rebuild: vi.fn(async () => ({ scanned: 0, written: 0, skipped: 0 })),
  };
});

import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { mediaMergeService } from '@/services/mediaMerge';
import {
  collectionItemIdOf,
  collectionItemKeyOf,
  collectionService,
} from '@/services/collectionService';
import { COLLECTION_ITEMS_MAX, COLLECTIONS_MAX } from '@/shared/constants';
import type { CollectionItemInput, CollectionItemRecord, MediaItem } from '@/types';

import { resetAll } from './helpers';

const NOW = 1_700_000_000_000;

function navOf(sourceId: string, mediaId: string): CollectionItemInput['nav'] {
  return { origin: 'web', sourceId, mediaId, episodeId: null, lineId: null, taskId: null, fileId: null };
}

function input(title: string, over: Partial<CollectionItemInput> = {}): CollectionItemInput {
  return {
    title,
    posterUrl: null,
    type: 'series',
    year: null,
    nav: navOf('src-a', `media-${title}`),
    sourceIds: ['src-a'],
    ...over,
  };
}

/** 直接造一行条目（跳过 `addItem`，用于测「已有 N 行」这类前置状态） */
function rowOf(collectionId: string, over: Partial<CollectionItemRecord> & { title: string }): CollectionItemRecord {
  const base: CollectionItemRecord = {
    id: '',
    collectionId,
    root: over.title,
    fallbackKey: null,
    title: over.title,
    posterUrl: null,
    type: 'series',
    year: null,
    note: null,
    // 行上的 `nav` 是必填字段，`navOf` 的返回类型带 `undefined`（它服务的是输入侧），这里补齐
    nav: navOf('src-a', `media-${over.title}`) ?? null,
    sourceIds: ['src-a'],
    pendingRelink: false,
    sortOrder: 0,
    addedAt: NOW,
    updatedAt: NOW,
  };
  const row = { ...base, ...over };
  row.id = collectionItemIdOf(collectionId, collectionItemKeyOf(row));
  return row;
}

async function newCollection(name = '想看'): Promise<string> {
  return (await collectionService.create({ name })).id;
}

/** 造一张已存在片单里的第 n 个作品（只关心条数时用它，别写 500 行字面量） */
function rowsFor(collectionId: string, count: number, prefix = '片'): CollectionItemRecord[] {
  return Array.from({ length: count }, (_, i) => rowOf(collectionId, { title: `${prefix}${i}`, sortOrder: i }));
}

beforeEach(async () => {
  await resetAll();
  vi.restoreAllMocks();
});

describe('片单本体', () => {
  it('建单会 trim 片名，空名与超长一律拒（不是静默改成能存的样子）', async () => {
    const created = await collectionService.create({ name: '  周末看  ' });
    expect(created.name).toBe('周末看');
    await expect(collectionService.create({ name: '   ' })).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    await expect(collectionService.create({ name: '很'.repeat(41) })).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
    });
  });

  it('撞 `COLLECTIONS_MAX` 时拒绝新建，并说明撞的是哪个界', async () => {
    vi.spyOn(collectionRepo, 'count').mockResolvedValue(COLLECTIONS_MAX);
    await expect(collectionService.create({ name: '第一百零一张' })).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
      message: expect.stringContaining(`${COLLECTIONS_MAX}`),
    });
  });

  it('列表按最近使用倒序，条目写入会把父行顶到前面', async () => {
    const a = await newCollection('A');
    const b = await newCollection('B');
    expect((await collectionService.list()).map((row) => row.id)).toEqual([b, a]);

    await collectionService.addItem(b, input('士兵突击'));
    await new Promise((resolve) => setTimeout(resolve, 2));
    await collectionService.addItem(a, input('我的团长我的团'));
    expect((await collectionService.list()).map((row) => row.id)).toEqual([a, b]);
  });

  it('删一张单会级联清掉它的条目，撤销整批原样写回（含位置）', async () => {
    const id = await newCollection('待删');
    const other = await newCollection('别的单');
    await collectionService.addItem(id, input('甲'));
    await collectionService.addItem(id, input('乙'));
    await collectionService.addItem(other, input('丙'));

    const snapshot = await collectionService.remove(id);
    expect(snapshot?.items).toHaveLength(2);
    expect(await collectionService.itemsOf(id)).toEqual([]);
    // 只清这一张单的条目：跨单同作品是两行，删单不该把别的单掏空
    expect(await collectionService.itemsOf(other)).toHaveLength(1);

    await collectionService.restore(snapshot!);
    const back = await collectionService.itemsOf(id);
    expect(back.map((row) => row.title)).toEqual(['甲', '乙']);
    expect(back.map((row) => row.sortOrder)).toEqual([0, 1]);
    expect(back.map((row) => row.id)).toEqual(snapshot?.items.map((row) => row.id));
    expect(await collectionService.remove('不存在的单')).toBeNull();
  });

  it('复制出来的是一张独立的单：条目重算主键，改副本不影响原单', async () => {
    const id = await newCollection('源单');
    await collectionService.addItem(id, input('甲'));
    await collectionService.addItem(id, input('乙'));

    const copy = await collectionService.duplicate(id, '副本单');
    const copyRows = await collectionService.itemsOf(copy!.id);
    const sourceRows = await collectionService.itemsOf(id);
    expect(copyRows).toHaveLength(2);
    // 条目主键含 collectionId，整批照抄会主键冲突——这里验的是逐行重算过
    expect(copyRows.map((row) => row.id)).not.toEqual(sourceRows.map((row) => row.id));
    expect(copyRows.every((row) => row.collectionId === copy!.id)).toBe(true);

    await collectionService.setItemNote(copy!.id, copyRows[0].id, '只写在副本');
    expect((await collectionService.itemsOf(id))[0].note).toBeNull();
    expect(await collectionService.duplicate('没有这张单')).toBeNull();
  });
});

describe('条目写入', () => {
  it('跨源同作品在一分钟内也只落一行：重复添加是并线索而不是插第二行', async () => {
    const id = await newCollection('想看');
    const first = await collectionService.addItem(id, input('士兵突击', { posterUrl: null, year: null }));
    expect(first.merged).toBe(false);

    const again = await collectionService.addItem(id, input('士兵突击', {
      posterUrl: 'https://cdn/b.jpg',
      year: 2006,
      sourceIds: ['src-b'],
      nav: navOf('src-b', 'media-b'),
    }));
    expect(again.merged).toBe(true);
    const rows = await collectionService.itemsOf(id);
    // 验收标准的写侧那一半：同单同作品天然唯一，靠的是主键而不是界面去重
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(first.item.id);
    expect(rows[0].posterUrl).toBe('https://cdn/b.jpg');
    expect(rows[0].year).toBe(2006);
    expect(rows[0].sourceIds).toEqual(['src-a', 'src-b']);
    // 补空不覆盖：已有的封面/线索不会被第二次添加换掉
    const third = await collectionService.addItem(id, input('士兵突击', { posterUrl: 'https://cdn/c.jpg' }));
    expect(third.item.posterUrl).toBe('https://cdn/b.jpg');
    expect(third.item.nav?.mediaId).toBe('media-士兵突击');
  });

  it('重复添加不动 `addedAt` 与手动序，但会清掉「待重关联」标记', async () => {
    const id = await newCollection('想看');
    await collectionService.addItem(id, input('甲'));
    await collectionService.addItem(id, input('乙'));
    const pendingRow = rowOf(id, { title: '甲', nav: null, pendingRelink: true, sortOrder: 7, addedAt: NOW - 999_999 });
    await collectionItemRepo.save(pendingRow);

    const { item: merged, merged: wasMerged } = await collectionService.addItem(id, input('甲', {
      nav: navOf('src-z', 'media-z'),
    }));
    expect(wasMerged).toBe(true);
    expect(merged.id).toBe(pendingRow.id);
    expect(merged.addedAt).toBe(NOW - 999_999);
    expect(merged.sortOrder).toBe(7);
    expect(merged.pendingRelink).toBe(false);
  });

  it('根标题的三种形态各自成键：洗成空的用线索兜孤儿键，纯符号保留原串，年份写法并进裸标题', async () => {
    const id = await newCollection('杂项');
    // 归组口径把年份/季号/后缀噪声都剥掉，只剩「整串都是剥除项」的标题才洗得出空根
    const first = await collectionService.addItem(id, input('第1季', { nav: navOf('src-a', 'x9') }));
    expect(first.item.root).toBe('');
    expect(first.item.fallbackKey).toBe('~m:x9');
    const second = await collectionService.addItem(id, input('第1季', { nav: navOf('src-a', 'x9') }));
    expect(second.merged).toBe(true);

    // 纯符号标题：归一化那两档洗成空，最后一档按原串留着，所以它有自己的根而不是孤儿
    const odd = await collectionService.addItem(id, input('!!!', { nav: null, sourceIds: [] }));
    expect(odd.item.root).toBe('!!!');
    expect(odd.item.fallbackKey).toBe(null);

    // 带年份的写法归一到裸标题同一个根：同一张单里加两次是并线索，不插第二行
    const dated = await collectionService.addItem(id, input('士兵突击 2006'));
    expect(dated.merged).toBe(false);
    const plain = await collectionService.addItem(id, input('士兵突击'));
    expect(plain.merged).toBe(true);
    expect(plain.item.id).toBe(dated.item.id);
    expect((await collectionService.itemsOf(id)).map((row) => row.root)).toEqual(['', '!!!', '士兵突击']);
  });

  it('父单不存在时不加条目（不留无处安放的孤儿行）', async () => {
    await expect(collectionService.addItem('没有这张单', input('甲'))).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    expect(await collectionService.allItems()).toEqual([]);
  });

  it('单张上限与合计上限都是拒绝而不是截断', async () => {
    const id = await newCollection('满单');
    const seeded = rowsFor(id, 3);
    await collectionItemRepo.saveMany(seeded);
    vi.spyOn(collectionItemRepo, 'listByCollection').mockResolvedValue(
      rowsFor(id, 500, '挡'),
    );
    await expect(collectionService.addItem(id, input('第 501 条'))).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
      message: expect.stringContaining('500'),
    });

    vi.restoreAllMocks();
    vi.spyOn(collectionItemRepo, 'listByCollection').mockResolvedValue([]);
    vi.spyOn(collectionItemRepo, 'countAll').mockResolvedValue(COLLECTION_ITEMS_MAX);
    await expect(collectionService.addItem(id, input('合计超界'))).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
      message: expect.stringContaining(`${COLLECTION_ITEMS_MAX}`),
    });
  });

  it('新条目落在手动序末尾，并把父行的 `updatedAt` 刷到本次操作', async () => {
    const id = await newCollection('想看');
    const parent = await collectionService.get(id);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const added = await collectionService.addItem(id, input('甲'));
    expect(added.item.sortOrder).toBe(0);
    const after = await collectionService.get(id);
    expect(after!.updatedAt).toBeGreaterThanOrEqual(parent!.updatedAt);
    expect(after!.updatedAt).toBe(added.item.updatedAt);
  });
});

describe('条目改排与跨单移动', () => {
  async function seeded(): Promise<{ id: string; ids: string[] }> {
    const id = await newCollection('排好');
    for (const title of ['甲', '乙', '丙', '丁']) await collectionService.addItem(id, input(title));
    const rows = await collectionService.itemsOf(id);
    return { id, ids: rows.map((row) => row.id) };
  }

  it('moveItem 重打密集序，越界目标钳到首尾', async () => {
    const { id, ids } = await seeded();
    await collectionService.moveItem(id, ids[3], 0);
    expect((await collectionService.itemsOf(id)).map((row) => row.title)).toEqual(['丁', '甲', '乙', '丙']);
    // 此刻「甲」在第 2 位：把它丢到 99 只能落在末位，序仍然密集无空洞
    await collectionService.moveItem(id, ids[0], 99);
    expect((await collectionService.itemsOf(id)).map((row) => row.title)).toEqual(['丁', '乙', '丙', '甲']);
    expect((await collectionService.itemsOf(id)).map((row) => row.sortOrder)).toEqual([0, 1, 2, 3]);
    // 原位与不存在的行都是空操作，不该把整单重写一遍
    await collectionService.moveItem(id, ids[1], 1);
    await collectionService.moveItem(id, '没有这行', 2);
    const still = await collectionService.itemsOf(id);
    expect(still.map((row) => row.title)).toEqual(['丁', '乙', '丙', '甲']);
    expect(still.map((row) => row.sortOrder)).toEqual([0, 1, 2, 3]);
  });

  it('reorder 按卡片序整单重写；序列对不上就抛错，不静默丢条目', async () => {
    const { id, ids } = await seeded();
    await collectionService.reorder(id, [ids[2], ids[0], ids[3], ids[1]]);
    const rows = await collectionService.itemsOf(id);
    expect(rows.map((row) => row.id)).toEqual([ids[2], ids[0], ids[3], ids[1]]);
    expect(rows.map((row) => row.sortOrder)).toEqual([0, 1, 2, 3]);

    await expect(collectionService.reorder(id, [ids[0], ids[1]])).rejects.toMatchObject({
      code: 'E_INVALID_STATE',
    });
    await expect(collectionService.reorder(id, [ids[0], ids[1], ids[2], '没有这行'])).rejects.toMatchObject({
      code: 'E_INVALID_STATE',
    });
    // 抛错发生在任何写之前：拒绝之后顺序还是上一次的样子
    expect((await collectionService.itemsOf(id)).map((row) => row.id)).toEqual([ids[2], ids[0], ids[3], ids[1]]);
  });

  it('移除条目会重排剩余行，撤销按原位插回而不是追加到末尾', async () => {
    const { id, ids } = await seeded();
    const snapshot = await collectionService.removeItem(id, ids[1]);
    expect(snapshot?.index).toBe(1);
    expect((await collectionService.itemsOf(id)).map((row) => row.title)).toEqual(['甲', '丙', '丁']);
    expect((await collectionService.itemsOf(id)).map((row) => row.sortOrder)).toEqual([0, 1, 2]);

    await collectionService.restoreItem(id, snapshot!);
    const back = await collectionService.itemsOf(id);
    expect(back.map((row) => row.title)).toEqual(['甲', '乙', '丙', '丁']);
    expect(back.map((row) => row.id)).toEqual(ids);
    expect(await collectionService.removeItem(id, '没有这行')).toBeNull();
  });

  it('跨单移动：目标单已有同作品时并成一条，保留目标那行的位置', async () => {
    const from = await newCollection('A 单');
    const to = await newCollection('B 单');
    await collectionService.addItem(from, input('士兵突击', { note: '从 A 带过来的短评' }));
    await collectionService.addItem(to, input('士兵突击', { posterUrl: 'https://cdn/b.jpg' }));
    const toBefore = await collectionService.itemsOf(to);
    await collectionService.addItem(to, input('别的片'));

    const movedRow = (await collectionService.itemsOf(from))[0];
    const result = await collectionService.moveItemToCollection(from, movedRow.id, to);
    expect(result).toEqual({ moved: true });
    expect(await collectionService.itemsOf(from)).toEqual([]);

    const toAfter = await collectionService.itemsOf(to);
    expect(toAfter).toHaveLength(2);
    // 保留目标行的位置与主键：不是「两边都写」，否则同一张单出现两张一样的卡
    expect(toAfter[0].id).toBe(toBefore[0].id);
    expect(toAfter[0].sortOrder).toBe(0);
    expect(toAfter[0].posterUrl).toBe('https://cdn/b.jpg');
    expect(toAfter[0].note).toBe('从 A 带过来的短评');
    expect(toAfter[0].sourceIds).toEqual(['src-a']);
  });

  it('跨单移动的三种不搬：同一张单、单不存在、条目不在那张单里', async () => {
    const id = await newCollection('只有一张');
    const other = await newCollection('另一张');
    await collectionService.addItem(id, input('甲'));
    const row = (await collectionService.itemsOf(id))[0];
    // 同单短路在查行之前：挪来挪去还是那张单，没必要动任何一行
    expect(await collectionService.moveItemToCollection(id, row.id, id)).toEqual({ moved: false, reason: 'same' });
    expect(await collectionService.moveItemToCollection(id, row.id, '没有这张单')).toEqual({
      moved: false,
      reason: 'not-found',
    });
    expect(await collectionService.moveItemToCollection(id, '没有这行', other)).toEqual({
      moved: false,
      reason: 'not-found',
    });
    expect(await collectionService.itemsOf(id)).toHaveLength(1);
    expect(await collectionService.itemsOf(other)).toEqual([]);
  });

  it('目标单满时拒绝搬运，两边条目都保持原样', async () => {
    const from = await newCollection('A 单');
    const to = await newCollection('B 单');
    await collectionService.addItem(from, input('甲'));
    // 先把真实现捞出来再包一层：直接调 `collectionItemRepo.listByCollection` 会打回 spy 自己
    const listByCollection = collectionItemRepo.listByCollection.bind(collectionItemRepo);
    vi.spyOn(collectionItemRepo, 'listByCollection').mockImplementation(async (id: string) =>
      id === to ? rowsFor(to, 500, '挡') : listByCollection(id));
    const row = (await collectionService.itemsOf(from));
    await expect(collectionService.moveItemToCollection(from, row[0].id, to)).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
    });
    vi.restoreAllMocks();
    expect(await collectionService.itemsOf(from)).toHaveLength(1);
    expect(await collectionService.itemsOf(to)).toEqual([]);
  });
});

describe('条目查询', () => {
  it('「这部片进了哪些单」随手动合并边折叠：并一次，两张单都算命中', async () => {
    const a = await newCollection('A 单');
    const b = await newCollection('B 单');
    await collectionService.addItem(a, input('士兵突击'));
    await collectionService.addItem(b, input('我的团长我的团'));

    // 不同作品各归各的：并边之前「士兵突击」只在 A 单
    expect((await collectionService.holdingsOf('士兵突击')).map((row) => row.collectionId)).toEqual([a]);
    expect(await collectionService.collectionsHolding('士兵突击')).toHaveLength(1);

    await mediaMergeService.merge('我的团长我的团', '士兵突击');
    const holdings = await collectionService.holdingsOf('士兵突击');
    expect(holdings.map((row) => row.collectionId).sort()).toEqual([a, b].sort());
    expect((await collectionService.collectionsHolding('士兵突击')).map((row) => row.id).sort()).toEqual(
      [a, b].sort(),
    );
    // 反向查被并掉的那个写法也认：合并键是无向的入口，选择器不该漏勾
    expect((await collectionService.holdingsOf('我的团长我的团')).map((row) => row.collectionId).sort()).toEqual(
      [a, b].sort(),
    );

    await mediaMergeService.splitClass('士兵突击');
    expect((await collectionService.holdingsOf('士兵突击')).map((row) => row.collectionId)).toEqual([a]);
  });

  it('合计条数与单张条数分别有数（设置页那一行读的是合计）', async () => {
    const a = await newCollection('A 单');
    const b = await newCollection('B 单');
    await collectionService.addItem(a, input('甲'));
    await collectionService.addItem(a, input('乙'));
    await collectionService.addItem(b, input('甲'));
    expect(await collectionService.itemCount()).toBe(3);
    expect(await collectionService.itemCount(a)).toBe(2);
    expect(await collectionService.itemCount(b)).toBe(1);
  });

  it('「有几个源」只数本机见过的：历史与收藏两张事实表现数，且不读投影表', async () => {
    const history = [
      { title: '士兵突击', sourceId: 'src-a' },
      { title: '士兵突击（2006）', sourceId: 'src-b' },
      { title: '士兵突击', sourceId: 'src-a' },
      { title: '大明王朝1566', sourceId: 'src-d' },
      { title: null, sourceId: 'src-x' },
      { title: '无名', sourceId: null },
    ] as unknown as MediaItem[];
    const favorites = [{ title: '士兵突击 2006', sourceId: 'src-c' }] as never;
    vi.spyOn(historyRepo, 'listAllRaw').mockResolvedValue(history as never);
    vi.spyOn(favoriteRepo, 'listAll').mockResolvedValue(favorites);

    const map = await collectionService.sourceCountByRoot();
    // 标题写法先归一到根再数：年份/括号写法不另立一格，同一写法重复出现也不重复计数
    expect(map.size).toBe(2);
    expect(map.has('士兵突击')).toBe(true);
    expect(map.has('大明王朝1566')).toBe(true);
    expect([...(map.get('士兵突击') ?? [])].sort()).toEqual(['src-a', 'src-b', 'src-c']);
    expect([...(map.get('大明王朝1566') ?? [])]).toEqual(['src-d']);
    // 没标题的行数不出源；有标题但没 sourceId（本地作品）的行也不该凭空多出一个「源」
    expect(map.has('无名')).toBe(false);
    expect(map.has('')).toBe(false);
  });
});
