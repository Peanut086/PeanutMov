/**
 * 本地文件索引仓储（`localFiles` store，DB v10 / IM-02）
 *
 * 主键是**不透明 fileId**（决策 V2）：路径只是索引，改名不换 id 的可能性留给 IM-03。
 * `by-root-path` 非唯一（见 schema.ts），所以按路径查回来的是候选数组，
 * 由调用方按 documentId 收敛——这里不做任何「哪条才是对的」的判断。
 *
 * 相对路径的规范化（`/` 分隔、无前导斜杠、无 `.`/`..`）由 `localScanService` 负责，
 * 仓储只认字面键，避免两处各修一套。
 */
import { withTx } from '@/db/index';
import { STORE_NAMES, type CinemaReadTx, type CinemaTx } from '@/db/schema';
import { LOCAL_PARSE_REVIEW_MAX_FILES, LOCAL_SCAN_RECONCILE_BATCH } from '@/shared/constants';
import { dirOfPath } from '@/shared/localPaths';
import type { LocalFileAvailability, LocalFileEntry } from '@/types';

/** 路径键的闭合上界：U+FFFF 是 BMP 末位码元，合法相对路径都排在它前面 */
const MAX_PATH_BOUND = '￿';

function toStorable(entry: LocalFileEntry): LocalFileEntry {
  return { ...entry };
}

function putBatchVia(tx: CinemaTx, entries: LocalFileEntry[]): Promise<void> {
  const store = tx.objectStore(STORE_NAMES.localFiles);
  return Promise.all(entries.map((e) => store.put(toStorable(e)))).then(() => undefined);
}

async function findByPathVia(
  tx: CinemaReadTx,
  rootId: string,
  relativePath: string,
): Promise<LocalFileEntry[]> {
  return tx.objectStore(STORE_NAMES.localFiles).index('by-root-path').getAll([rootId, relativePath]);
}

export const localFileRepo = {
  async get(id: string, tx?: CinemaReadTx): Promise<LocalFileEntry | null> {
    if (tx) return (await tx.objectStore(STORE_NAMES.localFiles).get(id)) ?? null;
    return withTx(['localFiles'], 'readonly', async (inner) =>
      (await inner.objectStore(STORE_NAMES.localFiles).get(id)) ?? null,
    );
  },

  /**
   * 一次事务点查一批 id（BK-02 导出用）。
   *
   * 存在的唯一理由：备份的默认口径要「被用户数据引用到的那些文件」，逐条 `get` 会把几十上百次
   * 点查摊成几十上百个事务。返回 Map 而不是数组——调用方要的是「按 id 找」，缺 id 就是缺行，
   * 不需要在数组里翻。
   */
  async getMany(ids: string[]): Promise<Map<string, LocalFileEntry>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await withTx(['localFiles'], 'readonly', (tx) => {
      const store = tx.objectStore(STORE_NAMES.localFiles);
      return Promise.all(unique.map((id) => store.get(id)));
    });
    const out = new Map<string, LocalFileEntry>();
    for (const row of rows) if (row) out.set(row.id, row);
    return out;
  },

  /** 同根同相对路径的全部候选（非唯一索引，正常应为 1 条，重名/大小写场景可能多条） */
  async findByPath(rootId: string, relativePath: string, tx?: CinemaReadTx): Promise<LocalFileEntry[]> {
    if (tx) return findByPathVia(tx, rootId, relativePath);
    return withTx(['localFiles'], 'readonly', (inner) => findByPathVia(inner, rootId, relativePath));
  },

  /** 批量写入：调用方给一个事务就并进那个事务（扫描的批写必须与 generation 校验同事务） */
  async putBatch(entries: LocalFileEntry[], tx?: CinemaTx): Promise<void> {
    if (entries.length === 0) return;
    if (tx) {
      await putBatchVia(tx, entries);
      return;
    }
    await withTx(['localFiles'], 'readwrite', (inner) => putBatchVia(inner, entries));
  },

  async deleteMany(ids: string[], tx?: CinemaTx): Promise<void> {
    if (ids.length === 0) return;
    if (tx) {
      const store = tx.objectStore(STORE_NAMES.localFiles);
      await Promise.all(ids.map((id) => store.delete(id)));
      return;
    }
    await withTx(['localFiles'], 'readwrite', async (inner) => {
      const store = inner.objectStore(STORE_NAMES.localFiles);
      await Promise.all(ids.map((id) => store.delete(id)));
    });
  },

  async countByRoot(rootId: string, tx?: CinemaReadTx): Promise<number> {
    if (tx) return tx.objectStore(STORE_NAMES.localFiles).index('by-root').count(rootId);
    return withTx(['localFiles'], 'readonly', (inner) =>
      inner.objectStore(STORE_NAMES.localFiles).index('by-root').count(rootId),
    );
  },

  /**
   * 某根下按主键序取前 `limit` 条（只给界面做「有没有内容/抽样展示」用）。
   * 用游标提前停，不 `getAll`：一条根的索引可达数万条，全表读进内存只为显示 20 条不值得。
   */
  async listByRoot(rootId: string, limit = 50): Promise<LocalFileEntry[]> {
    return withTx(['localFiles'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.localFiles).index('by-root');
      const out: LocalFileEntry[] = [];
      let cursor = await index.openCursor(rootId);
      while (cursor && out.length < limit) {
        out.push(cursor.value);
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  /** 游标扫某根前缀下的全部路径（IM-03 的缺失判定/目录级重扫会用到，本批只提供能力） */
  async listPathsUnder(rootId: string, dirPrefix: string, limit = 5000): Promise<string[]> {
    return withTx(['localFiles'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.localFiles).index('by-root-path');
      const lower = [rootId, dirPrefix];
      // 复合键前缀区间：上界取「把 prefix 末位码点 +1」并设为排它（IndexedDB 按 UTF-16 码元序比较）；
      // 空前缀退化为整根范围。不用 getAll + filter，避免把整根路径读进内存再丢掉。
      const range = dirPrefix
        ? IDBKeyRange.bound(
            lower,
            [rootId, dirPrefix.slice(0, -1) + String.fromCharCode(dirPrefix.charCodeAt(dirPrefix.length - 1) + 1)],
            false,
            true,
          )
        : IDBKeyRange.bound(lower, [rootId, MAX_PATH_BOUND]);
      const out: string[] = [];
      let cursor = await index.openCursor(range);
      while (cursor && out.length < limit) {
        out.push(cursor.value.relativePath);
        cursor = await cursor.continue();
      }
      return out;
    });
  },

  /**
   * 某目录**直属**条目（MD-01 的待确认面板用）。
   *
   * 走 `by-root-path` 的区间，只取该目录那一层：深一层的条目属于别的作品行（决策 U1），
   * 混进来会让面板念出「这个作品有 40 个文件」而卡片上是 12。
   * `limit` 是硬上限（解析按条计费，无界读不值当），触顶时 `truncated` 为真，
   * 由界面照实说「可能还有未列出的文件」——口径同投影查询的 `scanTruncated`。
   */
  async listDirEntries(
    rootId: string,
    dirPath: string,
    limit = LOCAL_PARSE_REVIEW_MAX_FILES,
  ): Promise<{ entries: LocalFileEntry[]; truncated: boolean }> {
    return withTx(['localFiles'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.localFiles).index('by-root-path');
      const prefix = dirPath ? `${dirPath}/` : '';
      // 空前缀退化为整根；非空时上界取「前缀末位码点 +1」并排它（同 listPathsUnder 的键区间写法）
      const upper = prefix
        ? [rootId, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)]
        : [rootId, MAX_PATH_BOUND];
      const range = IDBKeyRange.bound([rootId, prefix], upper, false, !!prefix);
      const out: LocalFileEntry[] = [];
      let cursor = await index.openCursor(range);
      while (cursor) {
        // 根目录那一层要排除子目录条目，靠父段判定，与投影用同一份 `dirOfPath`
        if (dirOfPath(cursor.value.relativePath) === dirPath) out.push(cursor.value);
        if (out.length >= limit) return { entries: out.slice(0, limit), truncated: true };
        cursor = await cursor.continue();
      }
      return { entries: out, truncated: false };
    });
  },

  /**
   * 整根流式遍历（IM-03 收尾对账用）。
   *
   * 不用 `getAll`：整根可达 `LOCAL_SCAN_MAX_ENTRIES`（20 万），全读进内存只为筛出没见到的
   * 那一小撮，代价与收益不成比例。也不提供异步回调：`onBatch` 一旦 await 非 IDB 的 promise，
   * 事务会自动提交，游标就废了——所以回调是同步的，分类逻辑由调用方在自己的缓冲里做。
   * 返回 `{ scanned, stoppedEarly }`，`stoppedEarly` 表示回调主动收的工。
   */
  async scanEntries(
    rootId: string,
    onBatch: (entries: LocalFileEntry[]) => boolean | void,
    batchSize = LOCAL_SCAN_RECONCILE_BATCH,
  ): Promise<{ scanned: number; stoppedEarly: boolean }> {
    return withTx(['localFiles'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.localFiles).index('by-root');
      const buffer: LocalFileEntry[] = [];
      let scanned = 0;
      let cursor = await index.openCursor(rootId);
      while (cursor) {
        buffer.push(cursor.value);
        scanned += 1;
        if (buffer.length >= batchSize) {
          if (onBatch(buffer.splice(0, buffer.length)) === false) {
            return { scanned, stoppedEarly: true };
          }
        }
        cursor = await cursor.continue();
      }
      if (buffer.length > 0 && onBatch(buffer) === false) return { scanned, stoppedEarly: true };
      return { scanned, stoppedEarly: false };
    });
  },

  /**
   * 整根**按路径序**流式遍历（HM-02B 的作品投影用）。
   *
   * 为什么不能复用 `scanEntries`：那条走 `by-root`，同根内是**主键序**（`fileId` 随机），
   * 同一目录的条目散落全表，要按目录结算就得先把整根路径索引全握在手里。
   * `by-root-path` 是 `[rootId, relativePath]` 的字典序，**同一目录前缀必然连续**
   * （前缀在字典序里就是一个连续区间），于是可以「读完一个目录 → 立刻结算这个目录 → 释放」，
   * 内存只占当前那一个目录。不新建索引、不升版本——这个复合索引 v10 就建好了。
   *
   * 回调同步、`return false` 提前收工，纪律同 `scanEntries`（事务里 await 非 IDB 会作废游标）。
   */
  async scanPathsInOrder(
    rootId: string,
    onBatch: (entries: LocalFileEntry[]) => boolean | void,
    batchSize = LOCAL_SCAN_RECONCILE_BATCH,
  ): Promise<{ scanned: number; stoppedEarly: boolean }> {
    return withTx(['localFiles'], 'readonly', async (tx) => {
      const index = tx.objectStore(STORE_NAMES.localFiles).index('by-root-path');
      // 空前缀的整根区间，与 listPathsUnder 的 dirPrefix='' 分支同一口径
      const range = IDBKeyRange.bound([rootId, ''], [rootId, MAX_PATH_BOUND]);
      const buffer: LocalFileEntry[] = [];
      let scanned = 0;
      let cursor = await index.openCursor(range);
      while (cursor) {
        buffer.push(cursor.value);
        scanned += 1;
        if (buffer.length >= batchSize) {
          if (onBatch(buffer.splice(0, buffer.length)) === false) {
            return { scanned, stoppedEarly: true };
          }
        }
        cursor = await cursor.continue();
      }
      if (buffer.length > 0 && onBatch(buffer) === false) return { scanned, stoppedEarly: true };
      return { scanned, stoppedEarly: false };
    });
  },

  /**
   * 批量改可用性（决策 W3/W4）：只动 `availability` 一格，其余字段原样写回。
   *
   * 刻意不 `getAll` 再整体 `putBatch`：一条根的条目可能远多于这批要改的数；
   * 逐条 `get → patch → put` 让事务里只经过真正要写的行。给 `tx` 就并进调用方事务
   * （收尾对账要与代次复校同事务），返回实际改动的条数（已是要写的态就跳过）。
   */
  async markAvailability(
    ids: string[],
    availability: LocalFileAvailability,
    tx?: CinemaTx,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const apply = async (inner: CinemaTx): Promise<number> => {
      const store = inner.objectStore(STORE_NAMES.localFiles);
      let touched = 0;
      for (const id of ids) {
        const entry = (await store.get(id)) as LocalFileEntry | undefined;
        if (!entry) continue;
        if ((entry.availability ?? 'available') === availability) continue;
        await store.put({ ...entry, availability });
        touched += 1;
      }
      return touched;
    };
    if (tx) return apply(tx);
    return withTx(['localFiles'], 'readwrite', (inner) => apply(inner));
  },

  async clearByRoot(rootId: string, tx?: CinemaTx): Promise<void> {
    if (tx) {
      const store = tx.objectStore(STORE_NAMES.localFiles);
      const keys = await store.index('by-root').getAllKeys(rootId);
      await Promise.all(keys.map((k) => store.delete(k)));
      return;
    }
    await withTx(['localFiles'], 'readwrite', async (inner) => {
      const store = inner.objectStore(STORE_NAMES.localFiles);
      const keys = await store.index('by-root').getAllKeys(rootId);
      await Promise.all(keys.map((k) => store.delete(k)));
    });
  },
};

export type LocalFileRepo = typeof localFileRepo;
