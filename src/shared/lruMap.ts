/**
 * 会话内存缓存的上限容器（HM-03B）
 *
 * 为什么要有它：`libraryService` 的聚合游标、翻页缓冲、换源候选、播放地址四份缓存都是
 * 模块级 `Map`——键随「源 × 分类 × 筛选组合」只增不减；TTL 又只在**同键被再次读到**时生效，
 * 于是「搜过的每个关键词、翻过的每组合筛选」都留下一份常驻内存，且没有任何销毁入口。
 * 方案 HM-03 第 1 条要的是「限制条目数与总字节估值」，这里做成一件，几处共用同一套淘汰语义，
 * 免得每处手写一遍队列（`localPosterDisk` 为解释淘汰序写了一整段注释，就是重复造的代价）。
 *
 * 语义（与仓内既有 LRU 对齐）：
 * - 淘汰序 = 会话内最近使用，`get` 命中也算「用过」（同 `localPosterCache.touch`）；
 * - 条数与字节两条上限**取先到者**（同 `LOCAL_POSTER_BLOB_MAX_ENTRIES` / `_BYTES`）；
 * - 单条估值就超字节上限时，写进去会被自己立刻挤出去——留着它，上限就只是个装饰；
 * - 不设定时器：淘汰只在 `set` 之后发生，闲置的缓存不会自己动（仓内「无常驻定时器」惯例）；
 * - 淘汰计数（`evictions`）与改水位（`setCaps`）也是同一件容器的事：前者给验收当判据，
 *   后者给设置面调档用，都不引入定时器。
 *
 * TTL 不在这里做：各调用点的过期规则不同（播放地址除了固定 TTL 还要看源侧 `expiresAt`
 * 与「学到的直链寿命」），搬进容器就变成两套过期判据互相打脸。
 */

export interface LruMapOptions<K, V> {
  /** 条数硬上限（小于 1 或非有限值一律钳到 1：允许退化，不允许关掉上限） */
  maxEntries: number;
  /** 字节估值上限；不传即只按条数约束（给了却没配 `sizeOf` 则形同不传） */
  maxBytes?: number;
  /** 单值字节估值 */
  sizeOf?: (value: V, key: K) => number;
}

interface LruEntry<V> {
  value: V;
  bytes: number;
}

/** 上限的钳制口径集中在这里：构造与改水位必须一模一样，否则「改一次上限」就换一套规则 */
function clampEntries(value: number): number {
  const entries = Number.isFinite(value) ? Math.floor(value) : 1;
  return Math.max(1, entries);
}

function clampBytes(value: number): number {
  const bytes = Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(0, bytes);
}

export class LruMap<K, V> {
  /** 插入序 = 淘汰序：末尾是最近使用的，队首是最久没用的 */
  private readonly store = new Map<K, LruEntry<V>>();
  private bytesTotal = 0;
  private entryCap: number;
  private byteCap: number | null;
  private readonly sizeOf: ((value: V, key: K) => number) | null;
  /** 被上限挤出去的条数：验收要区分「没到上限」与「到了但没读数」 */
  private evictedCount = 0;

  constructor(options: LruMapOptions<K, V>) {
    this.entryCap = clampEntries(options.maxEntries);
    this.byteCap = options.maxBytes == null ? null : clampBytes(options.maxBytes);
    this.sizeOf = options.sizeOf ?? null;
  }

  get size(): number {
    return this.store.size;
  }

  get bytes(): number {
    return this.bytesTotal;
  }

  /** 上限本身也要可读：验收要拿「条数 ≤ 上限」当判据，不能只给一个内部数 */
  get entryCapOf(): number {
    return this.entryCap;
  }

  get byteCapOf(): number | null {
    return this.byteCap;
  }

  get evictions(): number {
    return this.evictedCount;
  }

  /**
   * 改水位而不是重建实例：重建等于把在用的聚合缓冲清空，用户翻页会突然回第 1 页；
   * 改水位只让超出新上限的部分先出去，够得着的条目照旧。传 `undefined` 即该项不动。
   */
  setCaps(next: { maxEntries?: number; maxBytes?: number }): void {
    if (next.maxEntries !== undefined) this.entryCap = clampEntries(next.maxEntries);
    if (next.maxBytes !== undefined) this.byteCap = clampBytes(next.maxBytes);
    this.evict();
  }

  /** 存在性判断**不**改变淘汰序：只想看一眼就别把一条老数据顶成新数据 */
  has(key: K): boolean {
    return this.store.has(key);
  }

  get(key: K): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    const prev = this.store.get(key);
    if (prev) {
      this.bytesTotal = Math.max(0, this.bytesTotal - prev.bytes);
      this.store.delete(key);
    }
    const bytes = this.estimate(value, key);
    this.store.set(key, { value, bytes });
    this.bytesTotal += bytes;
    this.evict();
  }

  delete(key: K): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    this.bytesTotal = Math.max(0, this.bytesTotal - entry.bytes);
    this.store.delete(key);
    return true;
  }

  /** 按条件摘除（播放地址缓存要按 `mediaId|` 前缀整片失效）；返回删掉的条数 */
  deleteWhere(predicate: (key: K, value: V) => boolean): number {
    let removed = 0;
    for (const [key, entry] of [...this.store.entries()]) {
      if (!predicate(key, entry.value)) continue;
      this.bytesTotal = Math.max(0, this.bytesTotal - entry.bytes);
      this.store.delete(key);
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    this.store.clear();
    this.bytesTotal = 0;
  }

  private estimate(value: V, key: K): number {
    if (!this.sizeOf) return 0;
    try {
      const bytes = this.sizeOf(value, key);
      return Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    } catch {
      // 估值失败记 0：一个缓存的记账不该把业务读路径带崩
      return 0;
    }
  }

  private evict(): void {
    while (this.store.size > this.entryCap || (this.byteCap !== null && this.bytesTotal > this.byteCap)) {
      const oldest = this.store.keys().next();
      if (oldest.done) return;
      const entry = this.store.get(oldest.value);
      this.store.delete(oldest.value);
      if (entry) this.bytesTotal = Math.max(0, this.bytesTotal - entry.bytes);
      this.evictedCount += 1;
    }
  }
}

/**
 * 字节估值：`JSON.stringify` 的 UTF-16 码元数 ×2。
 *
 * 乘 2 的理由：V8 里纯 ASCII 字符串约 1 字节/字符、中文走 UTF-16 是 2 字节/字符，而片库的
 * `MediaItem` 恰恰以中文为主，按码元统一乘 2 就是把中文的成本算进去、给 ASCII 留一点余量。
 * 往大里估的代价是「多回一次源」，往小里估的代价是上限名不副实。这不是 retained size
 * （对象头、指针、字符串内部化都没算），只用来把缓冲总量压进一个数量级。
 */
export function estimateJsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json == null ? 0 : json.length * 2;
}
