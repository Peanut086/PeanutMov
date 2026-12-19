/**
 * 片单 Store（HI-02 批次 B）
 *
 * 两面镜子，不是一个缓存：
 * - **列表面**（`/collections`）：片单本体 + 每张单的条目数。条目数从一次 `listAll()` 里数出来，
 *   不给 `collectionItems` 建 `by-collection` 之外的索引——数量本就要遍历，索引只是多一份写侧债。
 * - **卡面**（`/collections/:id`）：折叠后的 `CollectionCard[]`。折叠是读取侧的事（决策 D3），
 *   所以这里必须同时握住「当前合并边」和「本机见过的源」两份外部事实，缺一样卡就少说一句话。
 *
 * 三条口径：
 * 1. **写一律走 `collectionService`，刷新走事件**。服务的每个写方法都在落库后同步 emit
 *    `collections:changed`，订阅会发起本轮唯一的重取；`awaitPostWriteRefresh()` 等的就是那次，
 *    自己再读一遍等于每写一次读两遍（历史页踩过这个坑）。没订阅过时退回自己读。
 * 2. **只认最后一次读取**（`seq` 闸门）。连续拖动、连续删除会连着发事件，两次全量读的完成顺序
 *    不确定，晚到的旧快照会把卡片盖回去——界面表现为「刚拖的顺序又弹回来」。
 * 3. **卡面只跟当前打开的那张单**。切单是整面重取，不做多单缓存：片单量级（≤100 张）用不上，
 *   而一份会过期的第二张单缓存就是又一处要自己维护同步的真值。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { cardOrderToItemOrder, foldCollectionItems, type CollectionCard } from '@/services/collectionFold';
import { collectionService, type CollectionItemSnapshot, type CollectionSnapshot } from '@/services/collectionService';
import { appEvents } from '@/services/events';
import { mediaMergeService } from '@/services/mediaMerge';
import { WATCH_LATER_COLLECTION_ID } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import type { AppErrorShape, CollectionItemInput, CollectionRecord, LoadState } from '@/types';

export const useCollectionStore = defineStore('collection', () => {
  const items = ref<CollectionRecord[]>([]);
  /** 片单 id → 条目行数（折叠前的行数，界面若按卡数显示会自己再折一次） */
  const itemCounts = ref<Record<string, number>>({});
  const state = ref<LoadState>('idle');
  const error = ref<AppErrorShape | null>(null);

  const activeId = ref<string | null>(null);
  const cards = ref<CollectionCard[]>([]);
  const activeState = ref<LoadState>('idle');
  const activeError = ref<AppErrorShape | null>(null);

  let unsubscribe: (() => void) | null = null;
  let listSeq = 0;
  let cardSeq = 0;
  /** 订阅在 emit 当时发起的那次刷新，供写完的包装方法直接等它 */
  let eventRefresh: Promise<void> | null = null;

  const activeCollection = computed<CollectionRecord | null>(
    () => items.value.find((row) => row.id === activeId.value) ?? null,
  );
  const totalItems = computed(() => Object.values(itemCounts.value).reduce((sum, n) => sum + n, 0));

  async function readList(): Promise<void> {
    const seq = ++listSeq;
    try {
      const [rows, all] = await Promise.all([collectionService.list(), collectionService.allItems()]);
      if (seq !== listSeq) return;
      items.value = rows;
      const counts: Record<string, number> = {};
      for (const row of all) counts[row.collectionId] = (counts[row.collectionId] ?? 0) + 1;
      itemCounts.value = counts;
      state.value = rows.length === 0 ? 'empty' : 'success';
      error.value = null;
    } catch (e) {
      if (seq !== listSeq) return;
      error.value = toErrorShape(e, 'E_DB');
      state.value = 'error';
    }
  }

  /**
   * 重取当前打开那张单的卡面。
   *
   * 合并边要先 `ensureLoaded()`：边表没就位时折叠等于「谁都跟谁没关系」，跨源同作品会裂成
   * 好几张卡，而那正是本页要消除的现象。`sourceCountByRoot()` 读的是历史与收藏两张事实表，
   * 它单独失败只是角标少一个数——卡片本身照样成立，所以失败兜空表而不是整面报错。
   */
  async function readCards(): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    const seq = ++cardSeq;
    activeState.value = 'loading';
    try {
      await mediaMergeService.ensureLoaded();
      const rows = await collectionService.itemsOf(id);
      if (seq !== cardSeq) return;
      const sourceIdsByRoot = await collectionService
        .sourceCountByRoot()
        .catch((): Map<string, Set<string>> => new Map());
      if (seq !== cardSeq) return;
      cards.value = foldCollectionItems({
        items: rows,
        mergeTable: mediaMergeService.table.value,
        sourceIdsByRoot,
      });
      activeState.value = rows.length === 0 ? 'empty' : 'success';
      activeError.value = null;
    } catch (e) {
      if (seq !== cardSeq) return;
      activeError.value = toErrorShape(e, 'E_DB');
      activeState.value = 'error';
    }
  }

  async function refresh(): Promise<void> {
    await readList();
    if (activeId.value) await readCards();
  }

  async function awaitPostWriteRefresh(): Promise<void> {
    const started = eventRefresh;
    eventRefresh = null;
    await (started ?? refresh());
  }

  function subscribeOnce(): void {
    if (unsubscribe) return;
    unsubscribe = appEvents.on('collections:changed', (payload) => {
      // 事件里的 id 只用于判断「要不要连带重取卡面」：别的单变了不影响这张单的条目，
      // 但列表要重取（`updatedAt` 倒序会换位置）。`null` 是整域重取（删单、恢复、清空）。
      eventRefresh = (async () => {
        await readList();
        if (!activeId.value) return;
        if (payload.id === null || payload.id === activeId.value) await readCards();
      })();
    });
  }

  /** 列表页入口 */
  async function load(): Promise<void> {
    state.value = 'loading';
    error.value = null;
    await readList();
    subscribeOnce();
  }

  /** 详情页入口：先保证列表在（页头要念片单名），再折卡 */
  async function open(id: string): Promise<void> {
    activeId.value = id;
    cards.value = [];
    activeState.value = 'loading';
    activeError.value = null;
    // 内置单的行是惰性建的（见 `collectionService.ensureWatchLater`），而「打开」这个动作本身
    // 就说明用户认得它——老备份恢复回来缺那一行时在这里补上，别让页头说「片单不存在」。
    if (id === WATCH_LATER_COLLECTION_ID) await collectionService.ensureWatchLater();
    if (items.value.length === 0) await readList();
    await readCards();
    subscribeOnce();
  }

  /** 离开详情页：卡面整面丢弃，不留在 store 里当下一次的旧值 */
  function close(): void {
    activeId.value = null;
    cards.value = [];
    activeState.value = 'idle';
    activeError.value = null;
    cardSeq += 1;
  }

  /* ---------- 片单本体 ---------- */

  async function create(name: string, note?: string | null): Promise<CollectionRecord> {
    const row = await collectionService.create({ name, note });
    await awaitPostWriteRefresh();
    return row;
  }

  async function rename(id: string, name: string): Promise<CollectionRecord> {
    const row = await collectionService.rename(id, name);
    await awaitPostWriteRefresh();
    return row;
  }

  async function setNote(id: string, note: string | null): Promise<CollectionRecord> {
    const row = await collectionService.setNote(id, note);
    await awaitPostWriteRefresh();
    return row;
  }

  /** 返回快照给撤销条；快照为 `null` 表示这张单本来就不在了（并发删重） */
  async function remove(id: string): Promise<CollectionSnapshot | null> {
    const snapshot = await collectionService.remove(id);
    await awaitPostWriteRefresh();
    if (activeId.value === id) close();
    return snapshot;
  }

  async function restore(snapshot: CollectionSnapshot): Promise<void> {
    await collectionService.restore(snapshot);
    await awaitPostWriteRefresh();
  }

  async function duplicate(id: string, name?: string): Promise<CollectionRecord | null> {
    const copy = await collectionService.duplicate(id, name);
    await awaitPostWriteRefresh();
    return copy;
  }

  /* ---------- 条目 ---------- */

  /** `merged` 为真表示「这张单里已经有它了」，界面据此说「已在片单里」 */
  async function addItem(collectionId: string, input: CollectionItemInput): Promise<boolean> {
    const result = await collectionService.addItem(collectionId, input);
    await awaitPostWriteRefresh();
    return result.merged;
  }

  async function setItemNote(collectionId: string, itemId: string, note: string | null): Promise<void> {
    await collectionService.setItemNote(collectionId, itemId, note);
    await awaitPostWriteRefresh();
  }

  async function removeItem(collectionId: string, itemId: string): Promise<CollectionItemSnapshot | null> {
    const snapshot = await collectionService.removeItem(collectionId, itemId);
    await awaitPostWriteRefresh();
    return snapshot;
  }

  async function restoreItem(collectionId: string, snapshot: CollectionItemSnapshot): Promise<void> {
    await collectionService.restoreItem(collectionId, snapshot);
    await awaitPostWriteRefresh();
  }

  async function moveItemToCollection(
    fromId: string,
    itemId: string,
    toId: string,
  ): Promise<{ moved: boolean; reason?: string }> {
    const result = await collectionService.moveItemToCollection(fromId, itemId, toId);
    await awaitPostWriteRefresh();
    return result;
  }

  /**
   * 拖动一张卡到 `toIndex`：卡序 → 行序 → 整单重排。
   *
   * 折叠成一张的几行是**一起搬**的（它们代表一个作品），搬完剩下的卡按原序补位；
   * 落库用的是行的 id 序列，所以服务层只负责「按这个顺序重打手动序」，不碰折叠语义。
   */
  async function moveCard(cardKey: string, toIndex: number): Promise<void> {
    const id = activeId.value;
    if (!id) return;
    const next = [...cards.value];
    const from = next.findIndex((card) => card.key === cardKey);
    if (from < 0) return;
    const target = Math.max(0, Math.min(next.length - 1, toIndex));
    if (target === from) return;
    const [moved] = next.splice(from, 1);
    next.splice(target, 0, moved);
    await collectionService.reorder(id, cardOrderToItemOrder(next).map((row) => row.id));
    await awaitPostWriteRefresh();
  }

  /** 已在片单里的作品（选择器勾「已加入」）：直接问服务，不落 store 状态 */
  function collectionsHolding(title: string): Promise<CollectionRecord[]> {
    return collectionService.collectionsHolding(title);
  }

  /* ---------- 稍后再看（X3） ---------- */

  /**
   * 加入稍后再看。返回 `true` 表示「本来就在」——内置单的行按需现建，重复加入由条目主键兜住，
   * 不会插第二行（口径同 `addItem` 的并线索）。
   *
   * 移出与「已在」判定不在这里另开一口：内置单就是一张普通单，页面走的是 `removeItem` / `holdingsOf`。
   */
  async function addToWatchLater(input: CollectionItemInput): Promise<boolean> {
    await collectionService.ensureWatchLater();
    const result = await collectionService.addItem(WATCH_LATER_COLLECTION_ID, input);
    await awaitPostWriteRefresh();
    return result.merged;
  }

  /** 选择器要「点一下移出」：得知道那一行的主键，界面自己重算等于把键口径抄第二遍 */
  function holdingsOf(title: string): Promise<Array<{ collectionId: string; itemId: string }>> {
    return collectionService.holdingsOf(title);
  }

  /** 当前卡面里某个作品占的那张卡（选择器要显示「在『周末看』第 3 位」这类话时用） */
  function cardOfKey(key: string): CollectionCard | null {
    return cards.value.find((card) => card.key === key) ?? null;
  }

  function $dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
    eventRefresh = null;
    listSeq += 1;
    cardSeq += 1;
    items.value = [];
    itemCounts.value = {};
    state.value = 'idle';
    error.value = null;
    close();
  }

  return {
    items,
    itemCounts,
    totalItems,
    state,
    error,
    activeId,
    activeCollection,
    cards,
    activeState,
    activeError,
    load,
    open,
    close,
    refresh,
    create,
    rename,
    setNote,
    remove,
    restore,
    duplicate,
    addItem,
    setItemNote,
    removeItem,
    restoreItem,
    moveItemToCollection,
    moveCard,
    addToWatchLater,
    collectionsHolding,
    holdingsOf,
    cardOfKey,
    $dispose,
  };
});

export type CollectionStore = ReturnType<typeof useCollectionStore>;
