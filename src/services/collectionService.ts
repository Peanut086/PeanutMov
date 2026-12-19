/**
 * 片单服务（HI-02，方案 §5.6）
 *
 * 一句话：**收藏回答「我在某个源上 mark 过这一条」，片单回答「这批作品是一件事」**。
 * 两者的键不同（前者 `sourceId:mediaId`，后者作品根标题），所以本服务不与收藏双向同步
 * （决策 D4）——双向同步等于承认两处真值，谁后写谁赢，最后只能靠对账脚本收尾。
 *
 * 五条纪律，每条都有对应的坑：
 *
 * 1. **条目按根标题绑，不按任何 id**。`localWorks.workId` 是派生投影键（schema 明令不许被用户
 *    数据引用），`mediaId` 跨源不相等。根标题与 HI-01 作品卡、片头标记、下载归组同一把键，
 *    「跨源同作品只出现一个主条目」因此在**写侧**就成立，不靠读取时凑巧去重。
 * 2. **存未折叠的根，读取时才折叠**（`collectionFold`）。存折叠后的键会让「取消合并」退不回
 *    独立成组——边是后来建的，写侧那一次折不回去。
 * 3. **主键即去重**。同单同作品是覆盖写（并线索），不插第二行；跨单的两条同作品是两行，
 *    各自的手动序与备注互不干涉。
 * 4. **`sortOrder` 是密集整数**，任何增删移都在同事务里整单重排（规模受
 *    `COLLECTION_ITEMS_PER_COLLECTION_MAX` 封顶）。分数键省下的是写，赔上的是精度耗尽后的整表重写。
 * 5. **上限是拒绝而不是截断**。片单是用户手工攒的，静默丢掉一条等于让他以为存下了；
 *    超上限抛 `E_INVALID_INPUT` 并说明撞的是哪一个界。
 */
import { toRaw } from 'vue';

import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { withTx } from '@/db/index';
import type { CinemaTx } from '@/db/schema';
import { mediaMergeService } from '@/services/mediaMerge';
import { normalizeMediaRoot, resolveMergeRoot } from '@/services/searchAggregate';
import { appEvents } from '@/services/events';
import {
  COLLECTIONS_MAX,
  COLLECTION_ITEMS_MAX,
  COLLECTION_ITEMS_PER_COLLECTION_MAX,
  COLLECTION_ITEM_NOTE_MAX_LENGTH,
  COLLECTION_NAME_MAX_LENGTH,
  COLLECTION_NOTE_MAX_LENGTH,
  WATCH_LATER_COLLECTION_ID,
  WATCH_LATER_COLLECTION_NAME,
} from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { stableId } from '@/shared/id';
import { logger } from '@/shared/logger';
import type {
  CollectionInput,
  CollectionItemInput,
  CollectionItemRecord,
  CollectionRecord,
  WorkHistoryNav,
} from '@/types';

/** 一次整单删除的可撤销内容：本体与条目各存自己那部分原样（撤销口径同 HI-01 决策 W4） */
export interface CollectionSnapshot {
  collection: CollectionRecord;
  items: CollectionItemRecord[];
}

/** 移除条目的可撤销内容：`index` 是它在手动序里的原位，撤销时按位插回而不是追加到末尾 */
export interface CollectionItemSnapshot {
  item: CollectionItemRecord;
  index: number;
}

/** 条目键（去重用的那一格）：根标题；洗不出根时退回 `~` 孤儿键，与 `workKeyOf` 同一族。
 *  导出给备份侧寻址同一行（导入写库与重关联回写都按它算主键，不重复一遍公式） */
export function collectionItemKeyOf(item: Pick<CollectionItemRecord, 'root' | 'fallbackKey' | 'title'>): string {
  return item.root || item.fallbackKey || `~${item.title.trim().toLowerCase()}`;
}

/** 有效作品键：正常条目按当前合并边折叠，孤儿条目原样（`~` 前缀不参与合并） */
export function effectiveKeyOf(
  item: Pick<CollectionItemRecord, 'root' | 'fallbackKey' | 'title'>,
  mergeTable: Record<string, string>,
): string {
  const key = collectionItemKeyOf(item);
  return key.startsWith('~') ? key : resolveMergeRoot(key, mergeTable);
}

export function collectionItemIdOf(collectionId: string, key: string): string {
  return stableId('colitem', collectionId, key);
}

function assertText(value: string, label: string, max: number): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) throw new AppError('E_INVALID_INPUT', `${label}不能为空`);
  if (trimmed.length > max) {
    throw new AppError('E_INVALID_INPUT', `${label}最长 ${max} 个字（当前 ${trimmed.length}）`);
  }
  return trimmed;
}

function clampNote(value: string | null | undefined, max: number, label: string): string | null {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return null;
  if (trimmed.length > max) {
    throw new AppError('E_INVALID_INPUT', `${label}最长 ${max} 个字（当前 ${trimmed.length}）`);
  }
  return trimmed;
}

/** 标题 → 根标题；洗不出根（空白/纯符号）时用起播线索里的 id 兜一个孤儿键 */
function rootOf(title: string, nav: WorkHistoryNav | null): { root: string; fallbackKey: string | null } {
  const root = normalizeMediaRoot(title).trim();
  if (root) return { root, fallbackKey: null };
  const anchor = nav?.mediaId ?? nav?.taskId ?? nav?.fileId ?? title.trim();
  return { root: '', fallbackKey: anchor ? `~m:${anchor}` : null };
}

/** 手动序密集化：重打 0..n-1，并把 `updatedAt` 刷到本次操作 */
function reindex(rows: CollectionItemRecord[], now: number): CollectionItemRecord[] {
  return rows.map((row, index) => ({ ...row, sortOrder: index, updatedAt: now }));
}

/**
 * 刷新父行的 `updatedAt`（片单列表按它倒序）。
 *
 * 不刷的话，「刚往某张单里加了十条」在列表上仍排在半年没动过的那张后面——
 * 用户眼里的「最近在用」就是「我刚动过的那张」。必须在调用方的事务内做。
 */
async function touchParent(collectionId: string, tx: CinemaTx): Promise<void> {
  const row = await collectionRepo.get(collectionId, tx);
  if (row) await collectionRepo.save({ ...row, updatedAt: Date.now() }, tx);
}

/**
 * 并线索：同单同作品的重复添加走这里，而不是插第二行。
 *
 * 快照字段只「补空」不「覆盖」：从另一个源再进一次是为了把封面带上，不是把已有的换掉。
 * `addedAt` 与 `sortOrder` 一律不动——重复添加不该把一条半年前攒下的条目顶到列表末尾。
 */
function mergeInto(existing: CollectionItemRecord, input: CollectionItemInput, now: number): CollectionItemRecord {
  const nav = input.nav ?? null;
  return {
    ...existing,
    posterUrl: existing.posterUrl ?? input.posterUrl ?? null,
    year: existing.year ?? input.year ?? null,
    type: existing.type ?? input.type ?? 'other',
    note: existing.note ?? clampNote(input.note, COLLECTION_ITEM_NOTE_MAX_LENGTH, '条目备注'),
    nav: existing.nav ?? nav,
    sourceIds: [...new Set([...existing.sourceIds, ...(input.sourceIds ?? [])])].sort(),
    // 这次带上了可播线索，就不该再挂着「本机还没接上」的标记
    pendingRelink: nav ? false : existing.pendingRelink,
    updatedAt: now,
  };
}

/** 当前的手动合并边表：边属于 `media.merge.`，片单不自存一份，读一次即折叠 */
function mergeTable(): Record<string, string> {
  return mediaMergeService.table.value;
}

/**
 * 内置片单的本体是产品口径，不是用户攒出来的东西（X3）。
 *
 * 只管本体：条目照旧可增删（「移出」就是 X3 语义里的「看完了」）。界面本来就不该给这两个入口，
 * 这道断言是兜住绕过界面的写法——备份恢复、脚本、后续改动都可能顺手删一行。
 */
function assertNotBuiltIn(row: CollectionRecord, action: string): void {
  if (row.id === WATCH_LATER_COLLECTION_ID) {
    throw new AppError('E_INVALID_INPUT', `内置片单「${WATCH_LATER_COLLECTION_NAME}」不能${action}`);
  }
}

export const collectionService = {
  /* ---------- 片单本体 ---------- */

  async list(): Promise<CollectionRecord[]> {
    return collectionRepo.list();
  },

  async get(id: string): Promise<CollectionRecord | null> {
    return collectionRepo.get(id);
  },

  async count(): Promise<number> {
    return collectionRepo.count();
  },

  /** 新建片单（撞 `COLLECTIONS_MAX` 直接拒，不静默替换老的） */
  async create(input: CollectionInput): Promise<CollectionRecord> {
    const name = assertText(input.name, '片单名', COLLECTION_NAME_MAX_LENGTH);
    const note = clampNote(input.note, COLLECTION_NOTE_MAX_LENGTH, '片单备注');
    if ((await collectionRepo.count()) >= COLLECTIONS_MAX) {
      throw new AppError('E_INVALID_INPUT', `片单最多 ${COLLECTIONS_MAX} 张，请先删掉不用的`);
    }
    const now = Date.now();
    const record: CollectionRecord = { id: stableId('col', name, now), name, note, createdAt: now, updatedAt: now };
    await collectionRepo.save(record);
    appEvents.emit('collections:changed', { id: record.id });
    return record;
  },

  /**
   * 内置「稍后再看」建档（X3）：那一行不存在才写，存在就原样返回（幂等，不刷 `updatedAt`）。
   *
   * 惰性建档而不是开机建：`collectionStore` 拿「列表为空」当空态口径，开机塞一张空单等于让片单页
   * 再也说不出「还没有片单」；没点过这个功能的用户，库里就不该多出他不懂的一行。
   * 建它时不查 `COLLECTIONS_MAX`——那是给用户自己攒的单设的界，为一个内置入口把人挡在功能外面
   * 是本末倒置，代价只是这一行。
   */
  async ensureWatchLater(): Promise<CollectionRecord> {
    const existing = await collectionRepo.get(WATCH_LATER_COLLECTION_ID);
    if (existing) return existing;
    const now = Date.now();
    const record: CollectionRecord = {
      id: WATCH_LATER_COLLECTION_ID,
      name: WATCH_LATER_COLLECTION_NAME,
      note: null,
      createdAt: now,
      updatedAt: now,
    };
    await collectionRepo.save(record);
    appEvents.emit('collections:changed', { id: record.id });
    return record;
  },

  async rename(id: string, name: string): Promise<CollectionRecord> {
    const row = await collectionRepo.get(id);
    if (!row) throw new AppError('E_NOT_FOUND', '片单不存在，改不了名');
    assertNotBuiltIn(row, '改名');
    const next: CollectionRecord = { ...row, name: assertText(name, '片单名', COLLECTION_NAME_MAX_LENGTH), updatedAt: Date.now() };
    await collectionRepo.save(next);
    appEvents.emit('collections:changed', { id });
    return next;
  },

  async setNote(id: string, note: string | null): Promise<CollectionRecord> {
    const row = await collectionRepo.get(id);
    if (!row) throw new AppError('E_NOT_FOUND', '片单不存在，改不了备注');
    const next: CollectionRecord = { ...row, note: clampNote(note, COLLECTION_NOTE_MAX_LENGTH, '片单备注'), updatedAt: Date.now() };
    await collectionRepo.save(next);
    appEvents.emit('collections:changed', { id });
    return next;
  },

  /** 删一张片单并级联清条目（同事务，REV-01）；返回快照供撤销 */
  async remove(id: string): Promise<CollectionSnapshot | null> {
    const row = await collectionRepo.get(id);
    if (!row) return null;
    assertNotBuiltIn(row, '删除');
    const items = await collectionItemRepo.listByCollection(id);
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionRepo.remove(id, tx);
      await collectionItemRepo.deleteByCollection(id, tx);
    });
    appEvents.emit('collections:changed', { id: null });
    logger.scope('collection').info('片单已删除', { id, name: row.name, items: items.length });
    return { collection: row, items };
  },

  /** 撤销删除：本体与条目整批原样写回（不重算 id、不重排手动序，撤销回来位置照旧） */
  async restore(snapshot: CollectionSnapshot): Promise<void> {
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionRepo.save(toRaw(snapshot.collection), tx);
      await collectionItemRepo.saveMany(snapshot.items.map((row) => toRaw(row)), tx);
    });
    appEvents.emit('collections:changed', { id: snapshot.collection.id });
  },

  /**
   * 复制一张片单（决策 D7：复制出的是一张**独立**的单，之后互不影响）。
   *
   * 条目主键含 collectionId，所以必须逐行重算 id，不能整批改个字段就写回。
   * 超出合计上限时拒绝而不是截断：用户要的是「这一批」，给半张单是骗人。
   */
  async duplicate(id: string, name?: string): Promise<CollectionRecord | null> {
    const source = await collectionRepo.get(id);
    if (!source) return null;
    const items = await collectionItemRepo.listByCollection(id);
    const targetName = assertText(name ?? `${source.name} 副本`, '片单名', COLLECTION_NAME_MAX_LENGTH);
    const total = await collectionItemRepo.countAll();
    if ((await collectionRepo.count()) >= COLLECTIONS_MAX) {
      throw new AppError('E_INVALID_INPUT', `片单最多 ${COLLECTIONS_MAX} 张，复制不出来`);
    }
    if (total + items.length > COLLECTION_ITEMS_MAX) {
      throw new AppError('E_INVALID_INPUT', `片单条目合计最多 ${COLLECTION_ITEMS_MAX} 条（当前 ${total} 条，这张单 ${items.length} 条）`);
    }
    const now = Date.now();
    const copy: CollectionRecord = { id: stableId('col', targetName, now), name: targetName, note: source.note, createdAt: now, updatedAt: now };
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionRepo.save(copy, tx);
      await collectionItemRepo.saveMany(
        items.map((row) => ({ ...toRaw(row), id: collectionItemIdOf(copy.id, collectionItemKeyOf(row)), collectionId: copy.id })),
        tx,
      );
    });
    appEvents.emit('collections:changed', { id: copy.id });
    return copy;
  },

  /* ---------- 条目 ---------- */

  async itemsOf(collectionId: string): Promise<CollectionItemRecord[]> {
    return collectionItemRepo.listByCollection(collectionId);
  },

  /**
   * 全部条目行（一次读）。列表页「每张单几部」要的就是这份，逐单点查会变成 N+1；
   * 合计条数受 `COLLECTION_ITEMS_MAX` 封顶，所以整表读有界。
   */
  async allItems(): Promise<CollectionItemRecord[]> {
    return collectionItemRepo.listAll();
  },

  /**
   * 往片单里加一个作品。
   *
   * 返回 `merged: true` 表示「这张单里已经有它了」——做的是并线索（补封面/补源），
   * 不是插第二行。UI 据此说「已在片单里」，而不是报「添加成功」的假话。
   */
  async addItem(collectionId: string, input: CollectionItemInput): Promise<{ item: CollectionItemRecord; merged: boolean }> {
    const parent = await collectionRepo.get(collectionId);
    if (!parent) throw new AppError('E_NOT_FOUND', '片单不存在，加不了条目');
    const title = assertText(input.title, '片名', COLLECTION_NAME_MAX_LENGTH * 2);
    // 起播线索按字段重建一份纯对象再落库。调用方给的是界面里那份 `CollectionItemInput`，
    // 它常存在 `ref()` 中、嵌套的 `nav` 因此是 Vue 的响应式代理；代理带内部槽位，
    // IndexedDB 的结构化克隆不认，会在 `put` 那一刻抛 DataCloneError —— 表现为「加入片单」
    // 报「本地数据读写失败」，而库里其实什么都没写坏。
    const nav = input.nav ? { ...input.nav } : null;
    const shape = rootOf(title, nav);
    const key = collectionItemKeyOf({ ...shape, title });
    const now = Date.now();
    const id = collectionItemIdOf(collectionId, key);
    const existing = await collectionItemRepo.get(id);
    if (existing) {
      const mergedRow = mergeInto(existing, { ...input, title, nav }, now);
      await collectionItemRepo.save(mergedRow);
      appEvents.emit('collections:changed', { id: collectionId });
      return { item: mergedRow, merged: true };
    }
    const rows = await collectionItemRepo.listByCollection(collectionId);
    if (rows.length >= COLLECTION_ITEMS_PER_COLLECTION_MAX) {
      throw new AppError('E_INVALID_INPUT', `一张片单最多 ${COLLECTION_ITEMS_PER_COLLECTION_MAX} 条，「${parent.name}」已经满了`);
    }
    if ((await collectionItemRepo.countAll()) >= COLLECTION_ITEMS_MAX) {
      throw new AppError('E_INVALID_INPUT', `片单条目合计最多 ${COLLECTION_ITEMS_MAX} 条，先删掉一些再添加`);
    }
    const item: CollectionItemRecord = {
      id,
      collectionId,
      root: shape.root,
      fallbackKey: shape.fallbackKey,
      title,
      posterUrl: input.posterUrl ?? null,
      type: input.type ?? 'other',
      year: input.year ?? null,
      note: clampNote(input.note, COLLECTION_ITEM_NOTE_MAX_LENGTH, '条目备注'),
      nav,
      sourceIds: [...new Set(input.sourceIds ?? [])].sort(),
      // 新加的条目不谈「待重关联」：那是备份恢复才有的状态，本机写进去的一定是当前的线索
      pendingRelink: false,
      addedAt: now,
      updatedAt: now,
      sortOrder: rows.length,
    };
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.save(item, tx);
      await collectionRepo.save({ ...parent, updatedAt: now }, tx);
    });
    appEvents.emit('collections:changed', { id: collectionId });
    return { item, merged: false };
  },

  async setItemNote(collectionId: string, itemId: string, note: string | null): Promise<void> {
    const row = await collectionItemRepo.get(itemId);
    if (!row || row.collectionId !== collectionId) throw new AppError('E_NOT_FOUND', '条目不存在，改不了备注');
    await collectionItemRepo.save({ ...row, note: clampNote(note, COLLECTION_ITEM_NOTE_MAX_LENGTH, '条目备注'), updatedAt: Date.now() });
    appEvents.emit('collections:changed', { id: collectionId });
  },

  /** 单内重排：取出序列、搬到 `toIndex`、整单重写（一次事务，不留「两条同序」的中间态） */
  async moveItem(collectionId: string, itemId: string, toIndex: number): Promise<void> {
    const rows = await collectionItemRepo.listByCollection(collectionId);
    const from = rows.findIndex((row) => row.id === itemId);
    if (from < 0) return;
    const target = Math.max(0, Math.min(rows.length - 1, toIndex));
    if (target === from) return;
    const next = [...rows];
    const [moved] = next.splice(from, 1);
    next.splice(target, 0, moved);
    const now = Date.now();
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.saveMany(reindex(next, now), tx);
      await touchParent(collectionId, tx);
    });
    appEvents.emit('collections:changed', { id: collectionId });
  },

  /**
   * 按给定 id 序列重排整单（拖**卡片**落库走这条路）。
   *
   * 一张卡背后可能是多行（并过之后才合成的），所以界面给的序列是「卡序展开成行序」的结果，
   * 而不是单行的前后搬运。序列必须正好覆盖当前所有行：少一条或多一条都说明界面拿的是过期快照，
   * 那种情况下写下去会静默丢条目，宁可抛错让调用方重取。
   */
  async reorder(collectionId: string, orderedIds: string[]): Promise<void> {
    const rows = await collectionItemRepo.listByCollection(collectionId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const next = orderedIds.map((id) => byId.get(id));
    if (next.length !== rows.length || next.some((row) => !row)) {
      throw new AppError('E_INVALID_STATE', '片单内容已经变了，请刷新后再调整顺序');
    }
    const now = Date.now();
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.saveMany(reindex(next as CollectionItemRecord[], now), tx);
      await touchParent(collectionId, tx);
    });
    appEvents.emit('collections:changed', { id: collectionId });
  },

  /** 移除条目（返回快照供撤销：整行加原位置都在） */
  async removeItem(collectionId: string, itemId: string): Promise<CollectionItemSnapshot | null> {
    const rows = await collectionItemRepo.listByCollection(collectionId);
    const index = rows.findIndex((row) => row.id === itemId);
    if (index < 0) return null;
    const removed = rows[index];
    const rest = rows.filter((_, i) => i !== index);
    const now = Date.now();
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.remove(itemId, tx);
      await collectionItemRepo.saveMany(reindex(rest, now), tx);
      await touchParent(collectionId, tx);
    });
    appEvents.emit('collections:changed', { id: collectionId });
    return { item: removed, index };
  },

  /** 撤销移除：按原位置插回，整单重排 */
  async restoreItem(collectionId: string, snapshot: CollectionItemSnapshot): Promise<void> {
    const rows = await collectionItemRepo.listByCollection(collectionId);
    const next = [...rows];
    next.splice(Math.max(0, Math.min(rows.length, snapshot.index)), 0, toRaw(snapshot.item));
    const now = Date.now();
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.saveMany(reindex(next, now), tx);
      await touchParent(collectionId, tx);
    });
    appEvents.emit('collections:changed', { id: collectionId });
  },

  /**
   * 跨单移动。目标单里已有同作品时并成一条（保留目标那行的位置），不做「两边都写」——
   * 那会让一部作品在同一张单里占两个手动位，界面上出现两张一样的卡。
   */
  async moveItemToCollection(
    fromId: string,
    itemId: string,
    toId: string,
    toIndex?: number,
  ): Promise<{ moved: boolean; reason?: string }> {
    if (fromId === toId) return { moved: false, reason: 'same' };
    const [from, target] = await Promise.all([collectionRepo.get(fromId), collectionRepo.get(toId)]);
    if (!from || !target) return { moved: false, reason: 'not-found' };
    const rows = await collectionItemRepo.listByCollection(fromId);
    const index = rows.findIndex((row) => row.id === itemId);
    if (index < 0) return { moved: false, reason: 'not-found' };
    const carried = rows[index];
    const toRows = await collectionItemRepo.listByCollection(toId);
    if (toRows.length >= COLLECTION_ITEMS_PER_COLLECTION_MAX) {
      throw new AppError('E_INVALID_INPUT', `「${target.name}」已满（单张上限 ${COLLECTION_ITEMS_PER_COLLECTION_MAX} 条）`);
    }
    const now = Date.now();
    // 目标键用行里的根现算（合并边变了会自动落在新键上），孤儿条目沿用 fallbackKey
    const targetKey = collectionItemKeyOf(carried);
    const targetId = collectionItemIdOf(toId, targetKey);
    const clashIndex = toRows.findIndex((row) => row.id === targetId);
    const inserted = [...toRows];
    if (clashIndex >= 0) {
      inserted[clashIndex] = mergeInto(inserted[clashIndex], {
        title: carried.title,
        posterUrl: carried.posterUrl,
        type: carried.type,
        year: carried.year,
        note: carried.note,
        nav: carried.nav,
        sourceIds: carried.sourceIds,
      }, now);
    } else {
      const moved: CollectionItemRecord = { ...carried, id: targetId, collectionId: toId, updatedAt: now };
      inserted.splice(Math.max(0, Math.min(inserted.length, toIndex ?? inserted.length)), 0, moved);
    }
    const rest = rows.filter((_, i) => i !== index);
    await withTx(['collections', 'collectionItems'], 'readwrite', async (tx) => {
      await collectionItemRepo.remove(itemId, tx);
      await collectionItemRepo.saveMany(reindex(rest, now), tx);
      await collectionItemRepo.saveMany(reindex(inserted, now), tx);
      await touchParent(fromId, tx);
      await touchParent(toId, tx);
    });
    appEvents.emit('collections:changed', { id: null });
    return { moved: true };
  },

  /**
   * 某个作品（按标题）已经进了哪几张单，连带**那一行的 id**。
   *
   * 选择器要能「点一下移出」，只有片单 id 不够——移条目按行主键走，而主键是
   * `stableId('colitem', collectionId, 有效键)`，让界面自己重算等于把口径抄第二遍。
   *
   * 查询键与行键必须过同一个折叠函数：合并边是有方向的（`被并写法 → 保留根`），只解行侧
   * 的话，按被并掉的那个写法来查会一条都不命中——明明进了单，选择器却勾不上。
   */
  async holdingsOf(title: string): Promise<Array<{ collectionId: string; itemId: string }>> {
    await mediaMergeService.ensureLoaded();
    const table = mergeTable();
    const key = effectiveKeyOf({ ...rootOf(title, null), title }, table);
    if (!key) return [];
    return (await collectionItemRepo.listAll())
      .filter((row) => effectiveKeyOf(row, table) === key)
      .map((row) => ({ collectionId: row.collectionId, itemId: row.id }));
  },

  /**
   * 某个作品（按标题）已经进了哪几张单——片单选择器勾「已加入」用。
   *
   * 先 `ensureLoaded()` 再读边表：没加载完就折叠会把「已并入别的单」的作品判成没并过，
   * 于是选择器少勾一张。
   */
  async collectionsHolding(title: string): Promise<CollectionRecord[]> {
    const holdings = await collectionService.holdingsOf(title);
    const ids = new Set(holdings.map((row) => row.collectionId));
    if (ids.size === 0) return [];
    return (await collectionRepo.list()).filter((row) => ids.has(row.id));
  },

  /** 合计条数（设置页与空态文案用；给 collectionId 就是这一张单的条数） */
  async itemCount(collectionId?: string): Promise<number> {
    if (collectionId) return (await collectionItemRepo.listByCollection(collectionId)).length;
    return collectionItemRepo.countAll();
  },

  /* ---------- 跨源的「有几个源」 ---------- */

  /**
   * 每个根标题在**本机见过**的几个源：取 `history` 与 `favorites` 两张事实表现数。
   *
   * 这不是「全网有几个源」——那要跨源实时搜索，片单页不该为一枚角标打全网。
   * 两张表都有界（`HISTORY_MAX` 500 条、收藏是点出来的量级），整表读一次比逐条点查便宜；
   * 而且刻意不读 HI-01 的投影表：投影还没建好的那一刻，角标也该说真话。
   */
  async sourceCountByRoot(): Promise<Map<string, Set<string>>> {
    const [history, favorites] = await Promise.all([historyRepo.listAllRaw(), favoriteRepo.listAll()]);
    const out = new Map<string, Set<string>>();
    const push = (title: string | null | undefined, sourceId: string | null | undefined): void => {
      if (!title || !sourceId) return;
      const root = normalizeMediaRoot(title).trim();
      if (!root) return;
      const set = out.get(root) ?? new Set<string>();
      set.add(sourceId);
      out.set(root, set);
    };
    for (const row of history) push(row.title, row.sourceId);
    for (const row of favorites) push(row.title, row.sourceId);
    return out;
  },
};

export type CollectionService = typeof collectionService;
