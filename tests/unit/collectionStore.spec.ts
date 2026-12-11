/**
 * 片单 Store 的重取纪律与卡面组装（HI-02 批次 E）
 *
 * 服务层那张卡（`collectionService.spec.ts`）钉的是「库里是什么样」，折叠那张卡
 * （`collectionFold.spec.ts`）钉的是「一份输入折出什么」。这个 store 夹在中间，它自己的
 * 四条口径哪条松了都只在界面上看得见，也只有在这里测得到：
 *
 * 1. **写一次只重读一遍**（`awaitPostWriteRefresh` 等订阅发起的那次）。每写一次读两遍不只是浪费，
 *    还让「哪次读算数」变成 races——历史页踩过这个坑。
 * 2. **只认最后一次读取**（`seq` 闸门）。连续拖动会连着发事件，两次全量读的完成顺序不确定，
 *    晚到的旧快照把卡片盖回去 = 「刚拖的顺序又弹回来」。
 * 3. **卡面握两份外部事实**：合并边（不 `ensureLoaded` 就折不动）与「本机见过的源」——后者读失败
 *    只是角标没数，不该让整面报错。
 * 4. **事件里的 `id` 决定重取范围**：别的单变了只重取列表，本单或整域（`null`）才重折卡。
 *
 * 卡面用真库真服务，`seq` 闸门那条改用闸门 Promise 手工控制两次读的落地顺序——不控顺序的话
 * 两次读总是新的后完成，正好把要测的缺陷掩盖掉。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 合并关系一变，`mediaMergeService` 会在后台发起一次作品投影整表重建（HI-01 决策 W1 的副作用）。
 * 那条链路既不 await 也不属于本页要钉的东西，但它会占住事务：用例之间 `resetAll()` 删库正好被它
 * 挡住，表现为后面所有 `beforeEach` 超时。这里把它钉成空操作，重建本身由
 * `workHistoryService.spec.ts` 负责；其余导出保持真实，免得有人静态引用别的名字时拿不到。
 */
vi.mock('@/services/workHistoryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/workHistoryService')>();
  return {
    ...actual,
    rebuild: vi.fn(async () => ({ scanned: 0, written: 0, skipped: 0 })),
  };
});

import { historyRepo } from '@/db/repositories/historyRepo';
import { appEvents } from '@/services/events';
import { collectionService } from '@/services/collectionService';
import { mediaMergeService } from '@/services/mediaMerge';
import { useCollectionStore } from '@/stores/collectionStore';
import type { CollectionItemInput, CollectionRecord } from '@/types';

import { resetAll } from './helpers';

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

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 让已排队的微任务与宏任务跑完，用来断言「不会发生」那类性质 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function idsOf(rows: CollectionRecord[]): string[] {
  return rows.map((row) => row.id);
}

describe('片单 store', () => {
  let store: ReturnType<typeof useCollectionStore>;

  beforeEach(async () => {
    await resetAll();
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    // 边表是模块级缓存，删库不会让它失效：每轮从空库重读，别把上一轮的合并边带进来
    await mediaMergeService.refresh();
    store = useCollectionStore();
  });

  describe('列表面', () => {
    it('条目数从一次整表读里数出来，合计另算；空库是 empty 而不是 error', async () => {
      await store.load();
      expect(store.state).toBe('empty');
      expect(store.items).toEqual([]);
      expect(store.totalItems).toBe(0);

      const weekend = await store.create('周末看');
      const commute = await store.create('通勤');
      await store.addItem(weekend.id, input('甲'));
      await store.addItem(weekend.id, input('乙'));
      await store.addItem(commute.id, input('丙'));

      expect(store.itemCounts[weekend.id]).toBe(2);
      expect(store.itemCounts[commute.id]).toBe(1);
      expect(store.totalItems).toBe(3);
      expect(store.state).toBe('success');
      // 最近用过的排前面：往「通勤」加一条就把它顶到第一，而不是按建单先后
      expect(store.items[0].id).toBe(commute.id);
      expect(store.activeCollection).toBeNull();
    });

    it('写完靠订阅重取一遍，自己不额外再读（没开详情页就不折卡）', async () => {
      await store.load();
      const list = vi.spyOn(collectionService, 'list');
      const allItems = vi.spyOn(collectionService, 'allItems');
      const itemsOf = vi.spyOn(collectionService, 'itemsOf');

      const id = (await store.create('周末看')).id;
      expect(list).toHaveBeenCalledTimes(1);
      expect(allItems).toHaveBeenCalledTimes(1);
      expect(itemsOf).not.toHaveBeenCalled();

      await store.addItem(id, input('甲'));
      expect(list).toHaveBeenCalledTimes(2);
      expect(allItems).toHaveBeenCalledTimes(2);
      expect(itemsOf).not.toHaveBeenCalled();
    });

    it('晚到的旧快照不盖新结果（连删两次不会把刚删的那条弹回来）', async () => {
      const a = await store.create('A 单');
      const b = await store.create('B 单');
      await store.load();
      const list = vi.spyOn(collectionService, 'list');
      const first = defer<CollectionRecord[]>();
      const second = defer<CollectionRecord[]>();
      // 真实顺序：读 #1 先发但后完成（stale），读 #2 先发先完成（fresh）
      list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      appEvents.emit('collections:changed', { id: null });
      appEvents.emit('collections:changed', { id: null });
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));

      second.resolve([b]);
      await vi.waitFor(() => expect(idsOf(store.items)).toEqual([b.id]));
      first.resolve([a, b]);
      await settle();
      expect(idsOf(store.items)).toEqual([b.id]);
    });
  });

  describe('卡面', () => {
    it('open 带上合并边与本机源数：有边才折成一张，角标数的是本机见过的源', async () => {
      const id = (await store.create('周末看')).id;
      await store.addItem(id, input('士兵突击'));
      await store.addItem(id, input('我的团长我的团'));
      // 历史事实表只要「标题 + 源」两列参与数源，其余字段与本用例无关，按局部 fixture 喂
      const facts = [
        { title: '士兵突击', sourceId: 'src-a' },
        { title: '士兵突击 2006', sourceId: 'src-b' },
        { title: '士兵突击', sourceId: 'src-a' },
      ] as never;
      vi.spyOn(historyRepo, 'listAllRaw').mockResolvedValue(facts);

      await store.open(id);
      expect(store.activeState).toBe('success');
      expect(store.activeCollection?.name).toBe('周末看');
      // 没并边之前两部作品各是一张卡；源数按归一后的根数，重复写法不重复计
      expect(store.cards.map((card) => card.key)).toEqual(['士兵突击', '我的团长我的团']);
      expect(store.cards[0].sourceCount).toBe(2);
      expect(store.cards[1].sourceCount).toBe(1);

      await mediaMergeService.merge('我的团长我的团', '士兵突击');
      await store.refresh();
      expect(store.cards).toHaveLength(1);
      expect(store.cards[0].items).toHaveLength(2);
      expect(store.cardOfKey('我的团长我的团')).toBeNull();
    });

    it('本机源数读失败只是角标没数，卡面照样成功', async () => {
      const id = (await store.create('周末看')).id;
      await store.addItem(id, input('甲', { sourceIds: ['src-a', 'src-b'] }));
      vi.spyOn(collectionService, 'sourceCountByRoot').mockRejectedValue(new Error('事实表读不到'));

      await store.open(id);
      expect(store.activeState).toBe('success');
      expect(store.activeError).toBeNull();
      expect(store.cards).toHaveLength(1);
      // 事实表读不到时仍说得出行内快照那份源数，不会退化成 1
      expect(store.cards[0].sourceCount).toBe(2);
    });

    it('条目本身读失败才报错，且不牵连列表面', async () => {
      const id = (await store.create('坏单')).id;
      vi.spyOn(collectionService, 'itemsOf').mockRejectedValue({ code: 'E_DB', message: '读不到' });

      await store.open(id);
      expect(store.activeState).toBe('error');
      expect(store.activeError?.code).toBe('E_DB');
      expect(store.cards).toEqual([]);
      expect(store.state).not.toBe('error');
    });

    it('拖动一张卡是把那一组行一起搬且组内相对序不变；close 整面丢弃', async () => {
      const id = (await store.create('排好')).id;
      await store.addItem(id, input('丙'));
      await store.addItem(id, input('甲'));
      await store.addItem(id, input('乙'));
      // 手动并一次：两部作品同一张卡，拖动时这两行必须一起走
      await mediaMergeService.merge('我的团长我的团', '甲');
      await store.addItem(id, input('我的团长我的团', { nav: navOf('src-b', 'media-b') }));
      await store.open(id);
      // 手动序 丙0 甲1 乙2 团长3，折叠后「甲」占一张卡（代表行是甲）
      expect(store.cards.map((card) => card.key)).toEqual(['丙', '甲', '乙']);

      await store.moveCard('甲', 0);
      expect(store.cards.map((card) => card.key)).toEqual(['甲', '丙', '乙']);
      const rows = await collectionService.itemsOf(id);
      expect(rows.map((row) => row.title)).toEqual(['甲', '我的团长我的团', '丙', '乙']);
      expect(rows.map((row) => row.sortOrder)).toEqual([0, 1, 2, 3]);

      store.close();
      expect(store.activeId).toBeNull();
      expect(store.cards).toEqual([]);
      expect(store.activeState).toBe('idle');
    });

    it('事件里的 id 决定重取范围：别的单只刷列表，本单与整域才重折卡', async () => {
      const id = (await store.create('本单')).id;
      const other = (await store.create('别单')).id;
      await store.addItem(id, input('甲'));
      await store.open(id);
      const list = vi.spyOn(collectionService, 'list');
      const itemsOf = vi.spyOn(collectionService, 'itemsOf');

      appEvents.emit('collections:changed', { id: other });
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await settle();
      expect(itemsOf).not.toHaveBeenCalled();

      appEvents.emit('collections:changed', { id });
      await vi.waitFor(() => expect(itemsOf).toHaveBeenCalledTimes(1));

      appEvents.emit('collections:changed', { id: null });
      await vi.waitFor(() => expect(itemsOf).toHaveBeenCalledTimes(2));
    });

    it('删掉正打开的那张单会顺手关面板，删别的单不动卡面', async () => {
      const id = (await store.create('本单')).id;
      const other = (await store.create('别单')).id;
      const keeper = (await store.create('留下的单')).id;
      await store.addItem(id, input('甲'));
      await store.open(id);
      expect(store.cards).toHaveLength(1);

      // 别的单被删：面板还开着，卡面还是这一张单的
      await store.remove(other);
      expect(store.activeId).toBe(id);
      expect(store.cards).toHaveLength(1);

      await store.remove(id);
      expect(store.activeId).toBeNull();
      expect(store.cards).toEqual([]);
      expect(store.activeState).toBe('idle');
      expect(idsOf(store.items)).toEqual([keeper]);
    });

    it('$dispose 之后事件不再重读，状态清干净', async () => {
      await store.load();
      const list = vi.spyOn(collectionService, 'list');
      store.$dispose();
      expect(store.items).toEqual([]);
      expect(store.state).toBe('idle');

      list.mockClear();
      appEvents.emit('collections:changed', { id: null });
      await settle();
      expect(list).not.toHaveBeenCalled();
    });
  });
});
