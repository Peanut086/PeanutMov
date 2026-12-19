/**
 * 稍后再看（X3）：内置片单的建档、本体保护与「看完不自动移出」
 *
 * X3 不自建一套存储，而是把「稍后再看」做成一张**固定 id 的内置片单**（决策：复用 HI-02 片单域）。
 * 于是这个功能的对错全落在四条口径上，逐条锁住：
 * 1. 建档惰性且幂等——没点过这个功能的用户，库里不该多出他不懂的一行（`collectionStore` 拿
 *    「列表为空」当空态口径，开机塞一张空单会让片单页再也说不出「还没有片单」）；
 * 2. 本体不可改（改名/删除），条目照旧可增删——「移出」就是 X3 语义里的「看完了」；
 * 3. 重复加入由条目主键兜住，界面拿到的是 `merged` 而不是第二行；
 * 4. 看完不自动移出（决策 U3）：写历史、标完播都不许碰这张单的条目，只有显式移出才少一行。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import { collectionRepo } from '@/db/repositories/collectionRepo';
import { historyService } from '@/services/historyService';
import { collectionService } from '@/services/collectionService';
import { WATCH_LATER_COLLECTION_ID, WATCH_LATER_COLLECTION_NAME } from '@/shared/constants';
import { useCollectionStore } from '@/stores/collectionStore';
import type { CollectionItemInput } from '@/types';

import { resetAll } from './helpers';

function target(title = '士兵突击'): CollectionItemInput {
  return {
    title,
    posterUrl: null,
    type: 'series',
    year: 2017,
    nav: {
      origin: 'web',
      sourceId: 'demo',
      mediaId: 'demo:m1',
      episodeId: null,
      lineId: 'demo:m1:0',
      taskId: null,
      fileId: null,
    },
    sourceIds: ['demo'],
  };
}

beforeEach(async () => {
  await resetAll();
  setActivePinia(createPinia());
});

describe('内置「稍后再看」片单（X3）', () => {
  it('建档是惰性的：没点过就没有这一行，点两次也不建第二张', async () => {
    expect(await collectionService.list()).toEqual([]);

    const first = await collectionService.ensureWatchLater();
    expect(first.id).toBe(WATCH_LATER_COLLECTION_ID);
    expect(first.name).toBe(WATCH_LATER_COLLECTION_NAME);

    const second = await collectionService.ensureWatchLater();
    expect(second.createdAt).toBe(first.createdAt);
    expect(await collectionService.count()).toBe(1);
  });

  it('本体不许改名与删除，普通单不受同一条规则牵连（正控制）', async () => {
    await collectionService.ensureWatchLater();

    await expect(collectionService.rename(WATCH_LATER_COLLECTION_ID, '待看清单')).rejects.toThrow(/不能改名/);
    await expect(collectionService.remove(WATCH_LATER_COLLECTION_ID)).rejects.toThrow(/不能删除/);
    expect(await collectionService.get(WATCH_LATER_COLLECTION_ID)).not.toBeNull();

    const normal = await collectionService.create({ name: '周末看' });
    expect((await collectionService.rename(normal.id, '周末刷')).name).toBe('周末刷');
    expect(await collectionService.remove(normal.id)).toMatchObject({ collection: { id: normal.id } });
  });

  it('重复加入幂等：第二次拿到 merged，库里仍是一行，线索照原样落库', async () => {
    const collections = useCollectionStore();

    expect(await collections.addToWatchLater(target())).toBe(false);
    expect(await collections.addToWatchLater(target())).toBe(true);

    const rows = await collectionService.itemsOf(WATCH_LATER_COLLECTION_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      collectionId: WATCH_LATER_COLLECTION_ID,
      title: '士兵突击',
      nav: { origin: 'web', mediaId: 'demo:m1', lineId: 'demo:m1:0' },
      sourceIds: ['demo'],
    });
  });

  it('通用判定覆盖内置单：选择器要「点一下移出」得拿得到那一行的主键', async () => {
    const collections = useCollectionStore();
    expect(await collections.collectionsHolding('士兵突击')).toHaveLength(0);

    await collections.addToWatchLater(target());
    const rows = await collectionService.itemsOf(WATCH_LATER_COLLECTION_ID);
    const hits = await collections.holdingsOf('士兵突击');
    expect(hits).toEqual([{ collectionId: WATCH_LATER_COLLECTION_ID, itemId: rows[0]!.id }]);
    expect(await collections.holdingsOf('完全不同的片名')).toEqual([]);
  });

  it('看完不自动移出：写历史与标完播都不碰这张单，只有显式移出才少一行（决策 U3）', async () => {
    const collections = useCollectionStore();
    await collections.addToWatchLater(target());

    await historyService.saveProgress({
      sourceId: 'demo',
      mediaId: 'demo:m1',
      episodeId: 'demo:m1:e1',
      episodeNumber: 1,
      title: '士兵突击',
      posterUrl: null,
      positionSec: 600,
      durationSec: 600,
      finished: true,
      totalEpisodes: 12,
    });
    expect(await collectionService.itemCount(WATCH_LATER_COLLECTION_ID)).toBe(1);

    const rows = await collectionService.itemsOf(WATCH_LATER_COLLECTION_ID);
    expect(await collections.removeItem(WATCH_LATER_COLLECTION_ID, rows[0]!.id)).not.toBeNull();
    expect(await collectionService.itemCount(WATCH_LATER_COLLECTION_ID)).toBe(0);
  });

  it('打开内置单会补建缺行：老备份恢复后不留「片单不存在」的死链', async () => {
    const collections = useCollectionStore();
    await collections.addToWatchLater(target());
    // 模拟一次整库恢复把这行本体带走（条目还在，本体没了）
    await collectionRepo.remove(WATCH_LATER_COLLECTION_ID);
    expect(await collectionService.get(WATCH_LATER_COLLECTION_ID)).toBeNull();

    await collections.open(WATCH_LATER_COLLECTION_ID);

    expect(await collectionService.get(WATCH_LATER_COLLECTION_ID)).not.toBeNull();
    expect(collections.cards).toHaveLength(1);
  });
});
