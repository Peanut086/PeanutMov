/**
 * 片单条目的读取时折叠（HI-02 决策 D3 的后半句）
 *
 * **纯函数**：只吃「条目行 + 当前合并边表 + 事实表数出来的源」，不碰库、不碰响应式。
 * 之所以要把折叠放在读取侧而不是写侧，是这两件事决定的：
 *
 * - 手动合并边（`media.merge.`）随时会变。写侧一旦把折叠结果钉进行里，「取消合并」就退不回去
 *   ——那条边是后来建的，行里已经没有原始根了。存未折叠的根、读的时候现折，边一变卡片立刻跟着变。
 * - 同单同作品的去重靠主键（`collectionService.addItem`）已经成立，但**并过之后**两张单里各自
 *   攒下的同作品行会同时落到一个有效键上。这一层不是「防重复写」，是「把历史写成的一张正确列表
 *   显示成用户心里的一个条目」，正是验收标准那句「跨源同作品只出现一个主条目」。
 *
 * 折叠出来的 `CollectionCard` 是**视图模型**，不落库（决策 D8）：它随时可由行 + 边表重算，
 * 落库就是第三处真值。片库那边已经有 `localWorks` / `workHistory` 两张投影表要维护同步，
 * 这里不再加第三张。
 */
import { effectiveKeyOf } from '@/services/collectionService';
import type { CollectionItemRecord, MediaType, WorkHistoryNav } from '@/types';

/** 一张片单里的一个作品卡（跨源折叠后的主条目） */
export interface CollectionCard {
  /** 有效作品键（折叠当前合并边后的根标题，孤儿条目是 `~...`） */
  key: string;
  /** 折叠进来的原始行，按手动序；长度 >1 说明「并过之后才合成一张」 */
  items: CollectionItemRecord[];
  /** 代表行：手动序最小的那条，标题/位置/加入时间都跟着它 */
  rep: CollectionItemRecord;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  /** 代表行的备注；代表行没有时退回组内第一条写了备注的行（合并出来的卡不该看着像没备注） */
  note: string | null;
  /** 起播线索：代表行优先，代表行没有就用组内第一条带线索的 */
  nav: WorkHistoryNav | null;
  /** 本机见过的源（行内快照 ∪ 事实表现数），排序后给出 */
  sourceIds: string[];
  /** 就是 `sourceIds.length`，单独留一格是给界面少算一次 */
  sourceCount: number;
  /**
   * 「本机还没接上可播内容」。组内**没有任何一行**带起播线索且至少一行标了待重关联才为真——
   * 一部作品在别的源上能播，就不该在卡片上挂「未关联」。
   */
  pendingRelink: boolean;
  /** 展示用的手动序 = 代表行的 `sortOrder` */
  sortOrder: number;
  /** 组内最早的 `addedAt` */
  addedAt: number;
}

export interface FoldInput {
  items: CollectionItemRecord[];
  mergeTable: Record<string, string>;
  /** 根标题 → 本机见过的源 id 集合（`collectionService.sourceCountByRoot()` 的产物） */
  sourceIdsByRoot?: Map<string, Set<string>>;
}

/**
 * 折叠一张片单的条目。
 *
 * 组内代表行的选择是确定性的（手动序 → 加入时间 → 主键字典序），所以同批行进两次
 * 得到同一张列表：拖动重排时不会出现「刷新一下卡片换了主角」的抖动。
 */
export function foldCollectionItems(input: FoldInput): CollectionCard[] {
  const buckets = new Map<string, CollectionItemRecord[]>();
  for (const item of input.items) {
    const key = effectiveKeyOf(item, input.mergeTable);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }

  const cards: CollectionCard[] = [];
  for (const [key, rows] of buckets) {
    const sorted = [...rows].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.addedAt - b.addedAt || (a.id < b.id ? -1 : 1),
    );
    const rep = sorted[0];
    const sourceIds = new Set<string>(rep.sourceIds);
    for (const row of sorted) {
      for (const id of row.sourceIds) sourceIds.add(id);
      const seen = input.sourceIdsByRoot?.get(row.root);
      if (seen) for (const id of seen) sourceIds.add(id);
    }
    const navRow = sorted.find((row) => row.nav !== null);
    const noteRow = sorted.find((row) => row.note !== null);
    cards.push({
      key,
      items: sorted,
      rep,
      title: rep.title,
      posterUrl: sorted.find((row) => row.posterUrl)?.posterUrl ?? null,
      type: rep.type,
      year: rep.year,
      note: noteRow?.note ?? null,
      nav: navRow?.nav ?? null,
      sourceIds: [...sourceIds].filter(Boolean).sort(),
      sourceCount: new Set([...sourceIds].filter(Boolean)).size,
      pendingRelink: !navRow && sorted.some((row) => row.pendingRelink),
      sortOrder: rep.sortOrder,
      addedAt: Math.min(...sorted.map((row) => row.addedAt)),
    });
  }
  return cards.sort((a, b) => a.sortOrder - b.sortOrder);
}

/**
 * 条目行序 → 卡片序的映射（拖动重排用）。
 *
 * 界面拖的是一张卡，卡背后可能是多行；落库时要把「卡移到第 i 位」翻成「这一批行移到第 i 位」，
 * 其余卡按原序补位。抽出来是为了让服务层只搬行、不重排语义。
 */
export function cardOrderToItemOrder(cards: CollectionCard[]): CollectionItemRecord[] {
  return cards.flatMap((card) => card.items);
}
