/**
 * SE-01 批次 B：本地搜索索引的**独立派生库**。
 *
 * 不进主库、不占 `DB_VERSION` 版位，理由见方案决策 U2：这份数据整库可丢、重建即可，
 * 而主库一旦升版，装过新版的设备装回旧包就走 `E_VERSION_UNSUPPORTED`、要清应用数据才能降级。
 * 为一份派生索引付这个代价不值。
 *
 * 连接口径照抄 `@/db/index`：单连接复用、升级被堵时置位、被其它窗口升级时主动关闭、
 * 异常统一映射。测试用 `deleteSearchIndexDb()` 清库（主库 `resetAll` 会一并调用）。
 */
import { deleteDB, openDB, type IDBPDatabase } from 'idb';

import { mapDbError } from '@/db/index';
import { logger } from '@/shared/logger';
import type { LocalSearchIndexRow } from '@/types';

export const LOCAL_SEARCH_INDEX_DB_NAME = 'peanutmov-search-index';
const LOCAL_SEARCH_INDEX_DB_VERSION = 1;

export interface SearchIndexDBSchema {
  tokens: {
    key: [string, string];
    value: LocalSearchIndexRow;
    indexes: {
      /** 字符串键的前缀游标：复合主键按首元素整体比较，`[token, '']..[token, '\uffff']` 查不到更长的 token */
      'by-token': string;
      'by-work': string;
      'by-root': string;
    };
  };
}

let dbPromise: Promise<IDBPDatabase<SearchIndexDBSchema>> | null = null;
/** 没打开过的库不必在 resetAll 里删一遍：全量套件每个用例都调 resetAll，多余一次 deleteDB 是纯开销 */
let opened = false;

export function getSearchIndexDb(): Promise<IDBPDatabase<SearchIndexDBSchema>> {
  if (dbPromise) return dbPromise;
  dbPromise = openDB<SearchIndexDBSchema>(LOCAL_SEARCH_INDEX_DB_NAME, LOCAL_SEARCH_INDEX_DB_VERSION, {
    upgrade(db) {
      const store = db.createObjectStore('tokens', { keyPath: ['token', 'workId'] });
      store.createIndex('by-token', 'token');
      store.createIndex('by-work', 'workId');
      store.createIndex('by-root', 'rootId');
    },
    blocked() {
      logger.warn('搜索索引库升级被其它窗口阻塞');
    },
    blocking() {
      void dbPromise?.then((db) => db.close()).catch(() => undefined);
      dbPromise = null;
    },
    terminated() {
      dbPromise = null;
    },
  }).then((db) => {
    opened = true;
    return db;
  }).catch((error: unknown) => {
    dbPromise = null;
    throw mapDbError(error);
  });
  return dbPromise;
}

export async function closeSearchIndexDb(): Promise<void> {
  const current = dbPromise;
  dbPromise = null;
  if (!current) return;
  try {
    (await current).close();
  } catch {
    // 连接本身失败时无需处理
  }
}

export async function deleteSearchIndexDb(): Promise<void> {
  if (!opened && !dbPromise) return;
  await closeSearchIndexDb();
  opened = false;
  await deleteDB(LOCAL_SEARCH_INDEX_DB_NAME);
}
