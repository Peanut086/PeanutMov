import type { Timestamp } from './primitives';
import type { MediaType } from './media';
import type { WorkHistoryNav } from './history';

/* ---------- 片单（HI-02） ---------- */

/**
 * 片单（`collections` store，DB v19）：用户手工维护的一组作品，回答「我想看/值得推荐的这批片子」。
 *
 * 与收藏的区别是**有无意图**：收藏是「这一条我 mark 过」（按源条目 `sourceId:mediaId` 一行，
 * 跨源同一部作品会散成好几条），片单是「这一批是一件事」（按作品根标题一行，跨源天然聚成一条）。
 * 因此片单不与收藏双向同步（决策 D4）——两个方向都建就会有两处真值，谁后写谁赢。
 */
export interface CollectionRecord {
  /** `stableId('col', name, createdAt)` */
  id: string;
  name: string;
  note: string | null;
  createdAt: Timestamp;
  /** 条目增删改与重排都要刷新：片单列表按它倒序（唯一的索引键） */
  updatedAt: Timestamp;
}

/** 建片单/改片单的入参 */
export interface CollectionInput {
  name: string;
  note?: string | null;
}

/**
 * 片单条目（`collectionItems` store，DB v19）：一行 = 一个作品在这一张片单里。
 *
 * **绑的是根标题，不是任何 id**（决策 D3）：`localWorks.workId` 是派生投影键，schema 明令
 * 「不许被用户数据引用」；`mediaId` 跨源不相等，用它做键等于把「跨源同作品只出现一个主条目」
 * 这条验收标准实现不了。根标题（`normalizeMediaRoot` 的产物）与 HI-01 的作品卡、片头片尾标记、
 * 下载归组共用同一把身份，所以并一次合并边在这几处同时生效。
 *
 * `root` 存的是**未折叠合并边**的根：有效作品键在读取时用当前边表折叠出来（`collectionFold`）。
 * 存折叠后的键会让「取消合并」退不回独立成组——边是后来才建的，写侧算的那一次折不回去。
 * 标题快照解析不出根（`m:` 那条兜底路径）时 `root` 为空串，此时以 `fallbackKey` 为准。
 */
export interface CollectionItemRecord {
  /** `stableId('colitem', collectionId, 有效作品键)`：同单同作品天然唯一 */
  id: string;
  collectionId: string;
  /** 归一化根标题（未折叠手动合并边）；解析不出根时为空串 */
  root: string;
  /** `root` 为空时的替代键（`m:<mediaId>` 那类兜底身份，同 `workKeyOf` 的孤儿口径） */
  fallbackKey: string | null;
  /** 加入时的条目快照标题（源侧原名，用于展示「原始名」与回溯年份/季号写法） */
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  /** 用户给这一条写的备注（决策 D2：一句话短评，上限 `COLLECTION_ITEM_NOTE_MAX_LENGTH`） */
  note: string | null;
  /** 起播线索（与 HI-01 的 `WorkHistoryNav` 同一形状）；指不出可播目标时为 null */
  nav: WorkHistoryNav | null;
  /**
   * 加入时见过的源 id 快照。**线索不是外键**：源删了这些 id 就成了历史，
   * 「现在有几个源」由读取侧的 fold 现算，不靠这里计数。
   */
  sourceIds: string[];
  /**
   * 备份恢复后的「还没接上本机内容」标记（决策 D5，语义同 BK-02 的 pending）。
   *
   * 片单条目本体是根标题，跨设备照旧成立；不照旧的是 `nav` 里那些本机 id。
   * 所以整条不丢，只把这条标成未关联，重关联上（或用户自己点开一次）即清。
   */
  pendingRelink: boolean;
  /** 手动序（密集整数，同单内唯一）；重排走整单重写，规模受 `COLLECTION_ITEMS_PER_COLLECTION_MAX` */
  sortOrder: number;
  addedAt: Timestamp;
  updatedAt: Timestamp;
}

/** 往片单里加条目的入参（快照字段可缺，缺则不落该行） */
export interface CollectionItemInput {
  title: string;
  posterUrl?: string | null;
  type?: MediaType;
  year?: number | null;
  note?: string | null;
  nav?: WorkHistoryNav | null;
  sourceIds?: string[];
}
