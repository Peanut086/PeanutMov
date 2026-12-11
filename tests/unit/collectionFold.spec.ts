/**
 * 片单条目的读取时折叠（HI-02 决策 D3/D8）
 *
 * 验收标准那句「跨源同作品只出现一个主条目」由两半组成：写侧的主键去重（在
 * `collectionService.spec.ts`）与读侧的这张卡。这里钉的是后半句，以及三个更容易坏的性质：
 *
 * 1. **卡片随合并边变**。行里存的是**未折叠**的根，边表一加一撤，折叠结果当场跟着改——
 *    如果写侧把折叠结果钉进行里，「取消合并」就退不回独立成组（那张边是后来才建的）。
 * 2. **代表行的选择是确定性的**（手动序 → 加入时间 → 主键）。拖动重排把卡搬到第 3 位时，
 *    界面拿的是「此刻这张卡」，落库要按 `rep.id` 写备注；主角一抖，备注就写到别的行上。
 * 3. **「线索未接上」不冤枉任何一张卡**。组内只要有一行带得起播线索，这张卡就能播，
 *    就不该挂待关联徽标；反过来全部行都没线索且至少一行标了 pending，才说得出那句话。
 */
import { describe, expect, it } from 'vitest';

import { foldCollectionItems, cardOrderToItemOrder } from '@/services/collectionFold';
import { collectionItemIdOf, collectionItemKeyOf } from '@/services/collectionService';
import type { CollectionItemRecord } from '@/types';

const COL = 'col-1';

function navOf(sourceId: string, mediaId: string): CollectionItemRecord['nav'] {
  return { origin: 'web', sourceId, mediaId, episodeId: null, lineId: null, taskId: null, fileId: null };
}

/** 一条片单条目行。默认带可播线索，因为「不能播」是要刻意构造的状态 */
function item(over: Partial<CollectionItemRecord> & { title: string }): CollectionItemRecord {
  const base: CollectionItemRecord = {
    id: '',
    collectionId: COL,
    root: over.title,
    fallbackKey: null,
    title: over.title,
    posterUrl: null,
    type: 'series',
    year: null,
    note: null,
    nav: navOf('src-a', `media-${over.title}`),
    sourceIds: ['src-a'],
    pendingRelink: false,
    sortOrder: 0,
    addedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
  const row = { ...base, ...over };
  // id 与真实写侧同源：由 collectionId + 条目键算出，不在测试里另编一套
  row.id = collectionItemIdOf(row.collectionId, collectionItemKeyOf(row));
  return row;
}

describe('foldCollectionItems', () => {
  it('跨源同作品并成一张卡，源数按行内快照与事实表并集现数', () => {
    const cards = foldCollectionItems({
      items: [
        item({ title: '士兵突击', sourceIds: ['src-a'], nav: navOf('src-a', 'm1') }),
        item({ title: '士兵突击', sourceIds: ['src-b'], nav: navOf('src-b', 'm9') }),
      ],
      mergeTable: {},
    });
    expect(cards).toHaveLength(1);
    expect(cards[0].items).toHaveLength(2);
    expect(cards[0].sourceIds).toEqual(['src-a', 'src-b']);
    expect(cards[0].sourceCount).toBe(2);
    // 卡上的线索取「组内第一条带线索的」，两张源都能起播就不该报未接上
    expect(cards[0].nav?.mediaId).toBe('m1');
    expect(cards[0].pendingRelink).toBe(false);
  });

  it('手动合并边一加，两张卡立刻成一张；边一撤又拆回两张（行里存的是未折叠的根）', () => {
    const rows = [
      item({ title: '大明王朝1566', sortOrder: 0 }),
      item({ title: '大明王朝 1566', sortOrder: 1 }),
    ];
    expect(foldCollectionItems({ items: rows, mergeTable: {} })).toHaveLength(2);

    const merged = foldCollectionItems({ items: rows, mergeTable: { '大明王朝 1566': '大明王朝1566' } });
    expect(merged).toHaveLength(1);
    expect(merged[0].key).toBe('大明王朝1566');
    // 组内按手动序排：并进来的那条排在它自己在单里的位置上，不会被顶到末尾
    expect(merged[0].items.map((row) => row.title)).toEqual(['大明王朝1566', '大明王朝 1566']);

    // 「取消合并」就是把边删掉：折叠层没有自己的记忆，所以这一步不需要重建任何东西
    expect(foldCollectionItems({ items: rows, mergeTable: {} })).toHaveLength(2);
  });

  it('标题洗不出根时用 fallbackKey 成键，孤儿条目不参与合并', () => {
    const orphan = item({ title: '123', root: '', fallbackKey: 'm:x9', sourceIds: [] });
    const cards = foldCollectionItems({
      items: [orphan],
      mergeTable: { '123': '别的片' },
    });
    expect(cards).toHaveLength(1);
    // 有效键走 `fallbackKey`；`~` 前缀被 `effectiveKeyOf` 明确排除在合并折叠之外
    expect(cards[0].key).toBe('m:x9');
    expect(cards[0].title).toBe('123');
  });

  it('代表行按手动序 → 加入时间 → 主键确定，卡片位置与备注都跟着它', () => {
    const first = item({ title: 'A', note: '先看这个', sortOrder: 10, addedAt: 500 });
    const second = item({ title: 'A', note: null, sortOrder: 10, addedAt: 400 });
    const cards = foldCollectionItems({ items: [first, second], mergeTable: {} });
    expect(cards).toHaveLength(1);
    expect(cards[0].rep.id).toBe(second.id);
    expect(cards[0].sortOrder).toBe(10);
    // 代表行没写备注时退回组内第一条写了的：合并出来的卡不该看着像没短评
    expect(cards[0].note).toBe('先看这个');
    expect(cards[0].addedAt).toBe(400);
  });

  it('同批行折两次得到同一张列表（拖动重排不会因主角抖动而错位）', () => {
    const rows = [
      item({ title: '甲', sortOrder: 3 }),
      item({ title: '乙', sortOrder: 1 }),
      item({ title: '甲', sortOrder: 2 }),
      item({ title: '丙', sortOrder: 0 }),
    ];
    const once = foldCollectionItems({ items: rows, mergeTable: {} });
    const twice = foldCollectionItems({ items: [...rows].reverse(), mergeTable: {} });
    expect(twice.map((card) => card.key)).toEqual(once.map((card) => card.key));
    expect(once.map((card) => card.rep.id)).toEqual(twice.map((card) => card.rep.id));
  });

  it('全部行都没有起播线索且至少一行标了待关联，才挂「线索未接上」', () => {
    const pending = item({ title: '甲', nav: null, pendingRelink: true, sortOrder: 0 });
    const plain = item({ title: '乙', nav: null, pendingRelink: false, sortOrder: 1 });
    const cards = foldCollectionItems({ items: [pending, plain], mergeTable: {} });
    expect(cards.map((card) => card.pendingRelink)).toEqual([true, false]);

    // 同作品在别的源上能播（另一行带了线索），就不该在这张卡上报未关联
    const mixed = foldCollectionItems({
      items: [pending, item({ title: '甲', nav: navOf('src-c', 'm3'), sortOrder: 5 })],
      mergeTable: {},
    });
    expect(mixed).toHaveLength(1);
    expect(mixed[0].pendingRelink).toBe(false);
    expect(mixed[0].nav?.mediaId).toBe('m3');
  });

  it('封面取组内第一条有值的，类型与年份跟代表行', () => {
    const cards = foldCollectionItems({
      items: [
        item({ title: '甲', posterUrl: null, type: 'series', year: null, sortOrder: 0 }),
        item({ title: '甲', posterUrl: 'https://cdn/p.jpg', type: 'movie', year: 2006, sortOrder: 9 }),
      ],
      mergeTable: {},
    });
    expect(cards[0].posterUrl).toBe('https://cdn/p.jpg');
    expect(cards[0].type).toBe('series');
    expect(cards[0].year).toBeNull();
  });

  it('事实表数出来的源并进 `sourceIds`，行内快照里没有的也认', () => {
    const sourceIdsByRoot = new Map([['甲', new Set(['src-z'])]]);
    const cards = foldCollectionItems({
      items: [item({ title: '甲', sourceIds: ['src-a'] })],
      mergeTable: {},
      sourceIdsByRoot,
    });
    expect(cards[0].sourceIds).toEqual(['src-a', 'src-z']);
    expect(cards[0].sourceCount).toBe(2);
  });
});

describe('cardOrderToItemOrder', () => {
  it('卡序展开成行序时组内保持原相对序（把作品挪到第 3 位不该拆散它那几条源）', () => {
    const rows = [
      item({ title: '丙', sortOrder: 0 }),
      item({ title: '甲', sortOrder: 1 }),
      item({ title: '乙', sortOrder: 2 }),
      item({ title: '甲', sortOrder: 3 }),
    ];
    const cards = foldCollectionItems({ items: rows, mergeTable: {} });
    expect(cards.map((card) => card.key)).toEqual(['丙', '甲', '乙']);

    // 把「甲」挪到最前：这一组两行一起搬，组内仍是 sortOrder 1 在前
    const moved = [cards[1], cards[0], cards[2]];
    expect(cardOrderToItemOrder(moved).map((row) => row.sortOrder)).toEqual([1, 3, 0, 2]);
  });
});
