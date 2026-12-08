/**
 * 带鉴权源的封面（D2）
 *
 * 真机实测：WebDAV 详情页海报 `GET /TV/poster.jpg` 两次都是 `auth:"absent"` → 401，
 * `img.naturalWidth == 0`。原因是鉴权头只存在于 `PlaybackSource.headers` 与适配器内部，
 * `<img src>` 与原生图片加载都没有注头通道——海报选取口径再对，图也看不见。
 *
 * 通路：`sourceService.list()` 每次读源时登记「这个源的适配器会给静态资源出头」
 * （`SourceAdapter.resourceHeaders`），组件先同步问一句 `needsHeaders` 决定要不要走这条路，
 * 要走才 `带头取字节 → URL.createObjectURL → blob:` 交给 `<img>`。
 *
 * 三条纪律：
 * - **不需要的源一律不动**：站点 / 爬虫 / 豆瓣 / 演示 / 直播没有 `resourceHeaders`，
 *   连 promise 都不产生，渲染时机与改动前逐帧一致。
 * - **按最终 URL 复用 `blob:` 地址**：同一张海报会在详情页、收藏、历史里重复出现；
 *   组件卸载不撤销（别的实例可能还在用），只在 LRU 淘汰时撤销，否则位图会一直占着内存。
 * - **任何失败返回 `null` 而不是抛**：封面取不到不该让页面报错，退回原地址后由 `<img>`
 *   的 error 分支退成片名兜底海报。
 *
 * 本地片库的封面（MD-03）**不走这条路**，走 `@/services/localPosterCache`：这里每一步都要
 * 先问「这个源出头吗」，而本地图片出头与否由授权状态决定、键也不是 URL（本地封面在取到
 * 字节之前根本没有 URL）。挤进同一个缓存会把两套失效规则搅成一套谁也说不清的。
 */
import { isValidHttpUrl } from '@/shared/url';
import { httpClient } from '@/sources/base/httpClient';
import { sourceRegistry } from '@/sources/registry';
import type { Source } from '@/types';

/** 在图的地址数上限：淘汰即撤销，所以只要没超过「同时在屏上的海报数」就不会扯裂图 */
const MAX_BLOB_ENTRIES = 100;
/** 封面是装饰级资源：拿不到就退兜底，不给它慢源那样的 10s 预算 */
const POSTER_TIMEOUT_MS = 6000;

/** url → 已流转出的 `blob:` 地址与它属于哪个源（读挪到末尾 / 满则淘汰队首） */
const blobUrls = new Map<string, { sourceId: string; objectUrl: string }>();
const blobFlights = new Map<string, Promise<string | null>>();
/** 需要鉴权头的源：只有这一小撮会走 blob，登记表同时充当「要不要等」的同步判据 */
const authedSources = new Map<string, Source>();
/** 同一源的换 token / 拼头只做一次：收藏墙 30 张 AList 海报不该发 30 次登录 */
const headerFlights = new Map<string, Promise<Record<string, string>>>();

function canCreateObjectUrl(): boolean {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

function remember(sourceId: string, url: string, objectUrl: string): string {
  if (blobUrls.has(url)) blobUrls.delete(url);
  blobUrls.set(url, { sourceId, objectUrl });
  while (blobUrls.size > MAX_BLOB_ENTRIES) {
    const oldest = blobUrls.keys().next();
    if (oldest.done) break;
    const stale = blobUrls.get(oldest.value);
    blobUrls.delete(oldest.value);
    if (stale) URL.revokeObjectURL(stale.objectUrl);
  }
  return objectUrl;
}

/** 撤销并摘掉一条：先删再 revoke，避免 `clear` 与淘汰路径重复撤销 */
function forget(url: string): void {
  const entry = blobUrls.get(url);
  if (!entry) return;
  blobUrls.delete(url);
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(entry.objectUrl);
  }
}

async function headersOf(sourceId: string): Promise<Record<string, string> | null> {
  const source = authedSources.get(sourceId);
  if (!source) return null;
  const running = headerFlights.get(sourceId);
  if (running) return running;
  const flight = (async (): Promise<Record<string, string>> => {
    const adapter = sourceRegistry.forSource(source);
    return adapter.resourceHeaders ? adapter.resourceHeaders(source) : {};
  })().finally(() => headerFlights.delete(sourceId));
  headerFlights.set(sourceId, flight);
  try {
    const headers = await flight;
    return Object.keys(headers).length > 0 ? headers : null;
  } catch {
    // 源被禁用 / 换 token 失败：退回「用原地址」，封面不值得报错
    return null;
  }
}

async function loadBlobUrl(sourceId: string, url: string): Promise<string | null> {
  try {
    const headers = await headersOf(sourceId);
    if (!headers) return null;
    const data = await httpClient.request<Blob>(url, {
      method: 'GET',
      headers,
      responseType: 'blob',
      timeoutMs: POSTER_TIMEOUT_MS,
      retries: 0,
    });
    if (!data || data.size === 0) return null;
    return remember(sourceId, url, URL.createObjectURL(data));
  } catch {
    return null;
  }
}

export const authedPosterService = {
  /**
   * 登记全量源（`sourceService.list()` 每次读源后调用）：能力按适配器判定，不按类型写死。
   *
   * 顺带回收：源被删 / 停用 / 换了类型后，它名下已流转的 `blob:` 再没人会命中，
   * 留着的代价正好是「整屏海报的位图」，所以在这里撤销，不等 LRU 挤掉。
   */
  trackSources(sources: Source[]): void {
    authedSources.clear();
    headerFlights.clear();
    for (const source of sources) {
      if (!source.enabled) continue;
      const adapter = sourceRegistry.has(source.type) ? sourceRegistry.get(source.type) : null;
      if (adapter?.resourceHeaders) authedSources.set(source.id, source);
    }
    for (const [url, entry] of [...blobUrls]) {
      if (!authedSources.has(entry.sourceId)) forget(url);
    }
  },

  /** 同步判定：这个源的封面是否必须带头取。假 ⇒ 组件保持既有渲染时机 */
  needsHeaders(sourceId: string | null | undefined): boolean {
    return Boolean(sourceId) && authedSources.has(sourceId as string);
  },

  /**
   * @param sourceId 条目所属源；未登记为「需要鉴权头」的源直接返回 null
   * @param url 已协商过尺寸的最终地址
   * @returns 可直接塞进 `<img src>` 的 `blob:` 地址；`null` = 用 `url` 本身
   */
  async objectUrlOf(sourceId: string | null | undefined, url: string | null): Promise<string | null> {
    if (!this.needsHeaders(sourceId) || !url || !isValidHttpUrl(url) || !canCreateObjectUrl()) return null;
    const key = url as string;
    const cached = blobUrls.get(key);
    if (cached) {
      blobUrls.delete(key);
      blobUrls.set(key, cached);
      return cached.objectUrl;
    }
    const running = blobFlights.get(key);
    if (running) return running;
    const flight = loadBlobUrl(sourceId as string, key).finally(() => blobFlights.delete(key));
    blobFlights.set(key, flight);
    return flight;
  },

  /**
   * 取该源给静态资源出头（D2 的取色半边要的是**字节**，不是能塞进 `<img>` 的 `blob:`）。
   *
   * 未登记为鉴权源、或换 token 失败都返回 `null`，调用方保持「不带出头」的既有行为——
   * 封面与取色都不值得为一次鉴权失败报错。
   */
  async headersFor(sourceId: string | null | undefined): Promise<Record<string, string> | null> {
    if (!this.needsHeaders(sourceId)) return null;
    return headersOf(sourceId as string);
  },

  /** 已流转成 `blob:` 的地址数（测试与「清理缓存」用） */
  cachedCount(): number {
    return blobUrls.size;
  },

  /** 撤销并清空全部 `blob:` 地址：设置页「清理缓存」与测试隔离用 */
  clear(): void {
    for (const url of [...blobUrls.keys()]) forget(url);
    blobFlights.clear();
    headerFlights.clear();
  },
};
