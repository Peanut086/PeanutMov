/**
 * 网络封面离线缓存（E6/C3，DB v20）
 *
 * 计划要的是「离线时媒体库不空白」+「省重复流量」，而现状是：封面字节只活在进程里
 * （`authedPosterService` 的 `blob:` LRU 与浏览器 HTTP 缓存），重启即空；下载剧集时
 * `downloadCover` 已经取到字节了，却只按 `${task.id}.cover` 一格存一份——500 集同一部剧
 * 就是 500 份相同的图，且这份账跟媒体库没有关系，列表页用不上。
 *
 * 这一层把「一张网络海报」变成可再生缓存：归一化 URL → 字节落 `posterCache` store，
 * 读图失败时回补、`<img>` 成功后顺带预热、下载封面时直接写入（零额外流量）。
 *
 * 五条纪律：
 * - **键是归一化 URL 原文，不是哈希**（对计划「归一化哈希为键」的偏离，在案）：
 *   `crypto.subtle` 在非安全上下文不可用（Web 侧 http 访问本机预览就是非安全上下文），
 *   而哈希在这张表上的撞车表现是「A 片显示 B 片的封面」并且永久错档——缓存错了不会报错，
 *   只会一直错。键里留 host+path 还能从日志看出哪张图没进缓存。归一化照计划做。
 * - **只洗时效参数，不动尺寸参数**：`?w=320` 与 `?w=540` 是两张不同的图，合到一行会把
 *   详情大海报换成列表小糊图；`?sign=`/`?x-amz-expires=` 是同一张图的两次签名，不洗掉就
 *   永远命中不了。拿不准的参数一律**留着**：多一行缓存的代价是几 KB，判错的代价是错图。
 * - **预热是有成本的，且必须封顶**：`<img>` 能显示不等于 `fetch` 能取字节（第三方 CDN 的
 *   CORS 只管 fetch）。Web 端取不到是常态不是异常，所以按 origin 记账，同一域名两次失败
 *   就把整域拉黑到会话结束——回补最多让一个域名白打两次请求，不会拖慢一屏海报。
 * - **上限是条数与字节两条线，先到者触发淘汰**（对齐 O3 的 cap/trimTo/batch 三件套）：
 *   条数挡不住「一张就是 400KB 的原图」，字节挡不住「600 张小图也有几十 MB」。淘汰走
 *   `by-seen` 索引（最久未见先走），这张表没有需要保护的行：删了下次重看一遍就回来。
 * - **任何失败返回 null / false，绝不抛**：封面是装饰级资源，取不到退占位图，
 *   不该让列表页或下载链路报错（同 `authedPosterService` / `localPosterCache` 的立场）。
 */
import { posterCacheRepo } from '@/db/repositories/posterCacheRepo';
import { requestBytes } from '@/services/danmaku/nativeHttp';
import { logger } from '@/shared/logger';
import {
  LOCAL_POSTER_MAX_SOURCE_BYTES,
  POSTER_CACHE_FETCH_TIMEOUT_MS,
  POSTER_CACHE_MAX_BYTES,
  POSTER_CACHE_MAX_CONCURRENCY,
  POSTER_CACHE_MAX_ENTRIES,
  POSTER_CACHE_MEM_MAX_ENTRIES,
  POSTER_CACHE_TRIM_BATCH,
  POSTER_CACHE_TRIM_TO_BYTES,
  POSTER_CACHE_TRIM_TO_ENTRIES,
} from '@/shared/constants';

/**
 * 会随时效/鉴权变化、但图面不变的查询参数。
 *
 * 只列**有把握**的：单字母参数（`m` / `e` / `k`）一律不列，宁可多存一行也不冒合图的风险。
 * `x-oss-process` 是阿里云的图片处理指令（= 尺寸参数），所以 `x-oss-` 那一族用负向前瞻
 * 精确排掉它，不能整族洗掉。
 */
const VOLATILE_PARAM =
  /^(sign|signature|signword|q-sign-[a-z0-9-]+|token|access[-_]?token|auth[-_]?token|acctoken|xtoken|secret|ak|sk|x-amz-[a-z0-9-]+|x-oss-(?!process)[a-z0-9-]+|expires|expiry|expiration|expires[-_]?at|auth[-_]?key|vkey|wdtoken|wdsign|timestamp|ts|stime|etime|nonce|rand|random|uid|sid|sess|session|sessionid|cookie|ckey|_)$/i;

/** 常见图片扩展名 → MIME。取不到字节头里的 `Content-Type`（`requestBytes` 只给字节），按地址猜 */
const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

/** 归一化 URL → 缓存键；非 http(s)（`blob:` / `data:` 生成图 / 本地文件地址）返回 null */
export function normalizePosterUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  parsed.username = '';
  parsed.password = '';
  const kept = [...parsed.searchParams.entries()]
    .filter(([name]) => !VOLATILE_PARAM.test(name))
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  parsed.search = kept.length ? new URLSearchParams(kept).toString() : '';
  const key = parsed.toString();
  // 归一化后仍是个没信息量的地址（例如只有主机名）就别占缓存位
  return key.length > 12 ? key : null;
}

function mimeOf(url: string): string {
  const ext = (url.split('?')[0].split('#')[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  return MIME_BY_EXT[ext] ?? 'image/jpeg';
}

/** 归一化键 → 已流转出的 `blob:` 地址（读挪到末尾 / 满则淘汰队首并撤销，同 `authedPosterService`） */
const memUrls = new Map<string, { objectUrl: string; bytes: number }>();
/** 同键并发只开一路 IDB 读 */
const flights = new Map<string, Promise<string | null>>();
/** 本会话已试过预热的键（含失败的）：一张图最多白打一次 */
const warmed = new Set<string>();
/**
 * 本会话已确保「库里有这一行」的键。
 *
 * 下载链路是主要用户：一部 500 集的剧每集都会取一次同一张封面，逐集重写同一个键就是
 * 500 趟 IDB 写。注意它和 `warmed` 分开——预热失败不该让后面「手上已有字节」那次写入被跳过。
 */
const stored = new Set<string>();
/** 本会话已判定「这个域名的 fetch 取不到字节」的 origin（CORS 或连不上） */
const bannedOrigins = new Set<string>();
const originFailures = new Map<string, number>();

let active = 0;
let writesSinceTrim = 0;
let tally: { count: number; bytes: number } | null = null;
let stats = { hits: 0, misses: 0, stored: 0, skipped: 0, fetchFailed: 0, evicted: 0 };

function canCreateObjectUrl(): boolean {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

/** 撤销并摘掉一条内存条目：先删再 revoke，避免 `clear` 与淘汰路径重复撤销 */
function forgetMem(key: string): void {
  const entry = memUrls.get(key);
  if (!entry) return;
  memUrls.delete(key);
  if (canCreateObjectUrl()) URL.revokeObjectURL(entry.objectUrl);
}

function rememberMem(key: string, blob: Blob): string | null {
  if (!canCreateObjectUrl()) return null;
  const existing = memUrls.get(key);
  if (existing) memUrls.delete(key);
  const objectUrl = existing?.objectUrl ?? URL.createObjectURL(blob);
  memUrls.set(key, { objectUrl, bytes: blob.size });
  while (memUrls.size > POSTER_CACHE_MEM_MAX_ENTRIES) {
    const oldest = memUrls.keys().next();
    if (oldest.done) break;
    forgetMem(oldest.value);
  }
  return objectUrl;
}

/**
 * 超线就淘汰。每 24 次写查一遍总量（写一张就全表读一次的代价落在海报墙上，不值），
 * 或者内存记账显示已经越线时立刻查。
 *
 * 自己吞掉异常：淘汰失败不该让「这张图存进去了」这次写入报错，更不该在预热通路上被算成
 * 取字节失败而把整个 origin 拉黑。
 */
async function maybeTrim(): Promise<void> {
  try {
    await trimIfNeeded();
  } catch (e) {
    logger.debug('posterCache trim failed', { message: (e as Error)?.message });
  }
}

async function trimIfNeeded(): Promise<void> {
  writesSinceTrim += 1;
  if (writesSinceTrim < 24 && (!tally || (tally.count <= POSTER_CACHE_MAX_ENTRIES && tally.bytes <= POSTER_CACHE_MAX_BYTES))) {
    return;
  }
  writesSinceTrim = 0;
  const [count, bytes] = await Promise.all([posterCacheRepo.count(), posterCacheRepo.totalBytes()]);
  tally = { count, bytes };
  let guard = 0;
  while (guard < 8 && (tally.count > POSTER_CACHE_MAX_ENTRIES || tally.bytes > POSTER_CACHE_MAX_BYTES)) {
    guard += 1;
    const byCount = tally.count - POSTER_CACHE_TRIM_TO_ENTRIES;
    // 字节那条线要淘汰到 trimTo 以下：按平均单张体积折算需要几张，再和条数需求取大
    const avg = tally.count > 0 ? Math.max(1, Math.round(tally.bytes / tally.count)) : 1;
    const byBytes = Math.ceil((tally.bytes - POSTER_CACHE_TRIM_TO_BYTES) / avg);
    const want = Math.min(POSTER_CACHE_TRIM_BATCH, Math.max(1, Math.max(byCount, byBytes)));
    const victims = await posterCacheRepo.oldest(want);
    if (victims.length === 0) break;
    await posterCacheRepo.removeMany(victims.map((row) => row.url));
    for (const victim of victims) {
      forgetMem(victim.url);
      // 被淘汰的键要重新变成「没存过」也「没试过」：留着任一本就等于这张图永远不会再被缓存
      stored.delete(victim.url);
      warmed.delete(victim.url);
      tally.count -= 1;
      tally.bytes -= victim.bytes;
      stats.evicted += 1;
    }
  }
}

async function fetchAndStore(key: string, headers: Record<string, string> | undefined): Promise<boolean> {
  const origin = (() => {
    try {
      return new URL(key).origin;
    } catch {
      return key;
    }
  })();
  if (bannedOrigins.has(origin)) return false;
  if (active >= POSTER_CACHE_MAX_CONCURRENCY) return false;
  active += 1;
  try {
    const data = await requestBytes(key, { headers, timeoutMs: POSTER_CACHE_FETCH_TIMEOUT_MS, retries: 0 });
    if (!data || data.byteLength === 0 || data.byteLength > LOCAL_POSTER_MAX_SOURCE_BYTES) {
      stats.skipped += 1;
      return false;
    }
    const blob = new Blob([data], { type: mimeOf(key) });
    await posterCacheRepo.put({ url: key, blob, bytes: blob.size, mime: blob.type, savedAt: Date.now(), lastSeenAt: Date.now() });
    stats.stored += 1;
    stored.add(key);
    if (tally) {
      tally.count += 1;
      tally.bytes += blob.size;
    }
    await maybeTrim();
    return true;
  } catch (e) {
    // `<img>` 能显示不代表 fetch 能取到：第三方 CDN 没给 CORS 时这里必然抛 TypeError。
    // 按 origin 记两次就拉黑，避免一屏海报各自白打一趟。
    stats.fetchFailed += 1;
    const failed = (originFailures.get(origin) ?? 0) + 1;
    originFailures.set(origin, failed);
    if (failed >= 2) bannedOrigins.add(origin);
    logger.debug('posterCache warm failed', { key, message: (e as Error)?.message });
    return false;
  } finally {
    active -= 1;
  }
}

export const posterCacheService = {
  normalizePosterUrl,

  /**
   * 取该地址的缓存字节并流转成 `<img>` 能用的 `blob:` 地址。
   *
   * 命中即把 `lastSeenAt` 挪到当下（淘汰判据），同键并发只开一路读。
   * `null` = 没缓存 / 不是可缓存地址 / 这个环境造不出 `blob:`。
   */
  async objectUrlFor(rawUrl: string | null | undefined): Promise<string | null> {
    const key = normalizePosterUrl(rawUrl);
    if (!key || !canCreateObjectUrl()) return null;
    const cached = memUrls.get(key);
    if (cached) {
      memUrls.delete(key);
      memUrls.set(key, cached);
      stats.hits += 1;
      void posterCacheRepo.touch(key, Date.now());
      return cached.objectUrl;
    }
    const running = flights.get(key);
    if (running) return running;
    const flight = (async (): Promise<string | null> => {
      const row = await posterCacheRepo.get(key);
      if (!row) {
        stats.misses += 1;
        return null;
      }
      stats.hits += 1;
      void posterCacheRepo.touch(key, Date.now());
      return rememberMem(key, row.blob);
    })().finally(() => flights.delete(key));
    flights.set(key, flight);
    try {
      return await flight;
    } catch (e) {
      logger.debug('posterCache read failed', { key, message: (e as Error)?.message });
      return null;
    }
  },

  /** 同步判一问：这个地址此刻有没有可能在缓存里（避免为非缓存图多开一次异步读） */
  isWarmed(rawUrl: string | null | undefined): boolean {
    const key = normalizePosterUrl(rawUrl);
    return Boolean(key) && (memUrls.has(key as string) || warmed.has(key as string));
  },

  /**
   * 手上已经有字节了，顺手记进缓存（下载封面、鉴权源取字节这两条路用）。
   *
   * 这两条路本来就把整张图读进过内存，再发一次请求纯属浪费，所以直接写。返回 `false` =
   * 不是可缓存地址 / 体积不合理。
   */
  async storeBlob(rawUrl: string, blob: Blob): Promise<boolean> {
    const key = normalizePosterUrl(rawUrl);
    if (!key || !blob || blob.size === 0) return false;
    if (stored.has(key)) return false;
    if (blob.size > LOCAL_POSTER_MAX_SOURCE_BYTES) {
      stats.skipped += 1;
      return false;
    }
    const now = Date.now();
    await posterCacheRepo.put({ url: key, blob, bytes: blob.size, mime: blob.type || mimeOf(key), savedAt: now, lastSeenAt: now });
    stats.stored += 1;
    stored.add(key);
    warmed.add(key);
    if (tally) {
      tally.count += 1;
      tally.bytes += blob.size;
    }
    await maybeTrim();
    return true;
  },

  /**
   * 界面上这张图**已经显示出来了**（`<img>` 成功）时顺带回补一份字节。
   *
   * 默认 `cache` 模式下这次 fetch 通常直接命中浏览器自己的 HTTP 缓存，不走网络；
   * 同键本会话只试一次，失败两次的那个 origin 整域拉黑。给了 `headers` 才带头
   * （WebDAV / AList 那类不带头恒 401 的源由调用方取头）。
   */
  async warm(rawUrl: string | null | undefined, headers?: Record<string, string>): Promise<boolean> {
    const key = normalizePosterUrl(rawUrl);
    if (!key || warmed.has(key) || memUrls.has(key)) return false;
    // 离线时不预热：这一趟必然失败，而失败会计进 origin 熔断——把「这次没网」记成
    // 「这个域名取不到字节」，等网络回来后就再也不会缓存了。
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    warmed.add(key);
    const row = await posterCacheRepo.get(key);
    if (row) {
      stored.add(key);
      void posterCacheRepo.touch(key, Date.now());
      if (canCreateObjectUrl()) void rememberMem(key, row.blob);
      return false;
    }
    return fetchAndStore(key, headers);
  },

  /** 缓存账（设置页存储统计用）：行数与字节 */
  async stats(): Promise<{ count: number; bytes: number }> {
    const [count, bytes] = await Promise.all([posterCacheRepo.count(), posterCacheRepo.totalBytes()]);
    tally = { count, bytes };
    return { count, bytes };
  },

  /** 内存里已流转出的 `blob:` 地址数（测试与「清理缓存」用） */
  cachedCount(): number {
    return memUrls.size;
  },

  /** 会话级观察值（日志与验收用，不落库） */
  counters(): typeof stats {
    return { ...stats };
  },

  /** 整表清空 + 撤销内存里的 `blob:`：设置页「清理缓存」（元数据那一档）调用 */
  async clearAll(): Promise<number> {
    const removed = await posterCacheRepo.count();
    await posterCacheRepo.clear();
    for (const key of [...memUrls.keys()]) forgetMem(key);
    flights.clear();
    // 会话级账本要跟着清：库里都空了，「这行我已经存过」的结论不能再沿用
    stored.clear();
    tally = { count: 0, bytes: 0 };
    return removed;
  },

  /** 测试辅助：清掉会话级的去重/熔断/内存账（库里的行由 `resetAll()` 负责） */
  __resetSession(): void {
    for (const key of [...memUrls.keys()]) forgetMem(key);
    flights.clear();
    warmed.clear();
    stored.clear();
    bannedOrigins.clear();
    originFailures.clear();
    tally = null;
    writesSinceTrim = 0;
    active = 0;
    stats = { hits: 0, misses: 0, stored: 0, skipped: 0, fetchFailed: 0, evicted: 0 };
  },
};
