/* eslint-env serviceworker */

/**
 * PeanutMov 应用壳离线缓存（E1/C4）—— 模板。
 *
 * `build/swPrecache.ts` 在构建末尾把下面两个占位换成本次构建的真实清单与由它算出的
 * 缓存标签，所以**改这里等于改所有已发布版本的淘汰语义**，先看三条硬边界：
 *
 * 1. **只碰同源 GET**：源 API、海报 CDN、HLS 分片、字幕、网盘 LocalProxy 都在别的
 *    origin，一律直接放行交给浏览器——替第三方缓存流量不在本项范围内，且会把配额吃掉。
 * 2. **同源里只存壳**：`/assets/**` 的内容寻址 js/css/字体 + `index.html` 引用的引导脚本、
 *    图标、manifest。`destination` 为 `media` / `video` / `audio` / `xhr` / `fetch` 的一律
 *    不存：一次本地播放就能塞进几百 MB，而播放链路本来就该走它自己的缓存与断点续传。
 * 3. **导航走网络优先**：在线时永远先拿最新 `index.html`，只有网络失败（离线、DNS 挂、
 *    服务没起）才回落到壳。否则发版后用户会被锁在旧入口 chunk 上，而旧 chunk 一旦
 *    被淘汰就是白屏——这条是本项最容易做反的地方。
 *
 * 淘汰靠「标签跟着清单变」：换一次构建 ⇒ 新 SW ⇒ `activate` 把上一代的整份缓存删掉。
 * 手写常量做不到这件事，而壳缓存是唯一会随发版单调增长的量。
 */

/** 构建期注入：本次壳清单的摘要，用作缓存名后缀 */
const CACHE_TAG = '__CACHE_TAG__';
/** 构建期注入：预缓存的应用壳 URL 列表（同源绝对路径） */
const PRECACHE = '__PRECACHE__';

const SHELL_CACHE = `peanutmov-shell-${CACHE_TAG}`;
const ASSET_CACHE = `peanutmov-asset-${CACHE_TAG}`;
/** 离线导航的回落目标：任何路径的导航都回这份入口 HTML（应用是哈希路由，壳只需一份） */
const ENTRY = '/index.html';
const SHELL_URLS = new Set(PRECACHE);

/** 本次构建的自有代码块（`/assets/**` 全部带 hash，可当不可变资源直接回缓存） */
function isImmutable(pathname) {
  return pathname.startsWith('/assets/');
}

/**
 * 按 URL 找命中：先壳后运行期。
 *
 * `install` 把整份清单写进壳缓存，而运行期补录写在资产缓存里——只查其中一个会导致
 * 「缓存里明明有，页面却说取不到」：入口 chunk 在壳里，读路径按 `/assets/` 规则去了资产缓存。
 */
async function matchEither(pathname) {
  return (
    (await (await caches.open(SHELL_CACHE)).match(pathname)) ??
    (await (await caches.open(ASSET_CACHE)).match(pathname))
  );
}

/** 这个同源请求属不属于「壳」范畴——不在名单里的同源路径（同源反代的 API 等）一概不管 */
function isShellAsset(url, destination) {
  if (destination === 'media' || destination === 'video' || destination === 'audio') return false;
  if (destination === 'xhr' || destination === 'fetch' || destination === 'eventsource') return false;
  if (url.pathname.startsWith('/assets/')) return /\.(?:js|css|map|woff2?|ttf)$/.test(url.pathname);
  return SHELL_URLS.has(url.pathname);
}

/** 只在可缓存时写：非 2xx（含 304/206）与带 range 的请求都不能进 Cache API */
async function store(cache, url, res) {
  if (!res || !res.ok) return;
  try {
    await cache.put(url, res.clone());
  } catch {
    // 配额不足 / 响应体已被读走 / opaque：装饰级失败，静默
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await Promise.all(
        PRECACHE.map(async (url) => {
          try {
            // 默认模式：首次访问时这些 URL 刚被页面下载过，这一趟通常直接命中 HTTP 缓存，
            // 预缓存因此不额外花流量。写成 `reload` 会把整个壳在首屏重下一遍，移动网络下
            // 这个代价是实打实的（壳 ≈ 入口 chunk + 预加载 chunk + 样式，约 1MB 量级）。
            const res = await fetch(url);
            await store(cache, url, res);
          } catch {
            // 单个文件取不到不该让整个安装失败：导航仍能离线可用，缺的 chunk 由运行期补
          }
        }),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE]);
      const keys = await caches.keys();
      // 只删自家前缀：将来若有别的 SW 侧缓存（如离线弹幕预取）不归本文件回收
      await Promise.all(
        keys.filter((k) => /^peanutmov-(shell|asset)-/.test(k) && !keep.has(k)).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

async function handleNavigate(req) {
  try {
    const res = await fetch(req);
    const cache = await caches.open(SHELL_CACHE);
    await store(cache, ENTRY, res);
    return res;
  } catch {
    const cache = await caches.open(SHELL_CACHE);
    return (
      (await cache.match(ENTRY)) ||
      (await cache.match(new URL(req.url).pathname)) ||
      Response.error()
    );
  }
}

async function handleAsset(req, url) {
  const hit = await matchEither(url.pathname);
  if (hit) {
    // 非内容寻址的壳文件（引导脚本 / 图标 / manifest）后台补一份新的，本次仍用旧的：
    // 首屏不为此多等一个 RTT。带 hash 的永远不需要。
    if (!isImmutable(url.pathname)) {
      void (async () => {
        try {
          store(await caches.open(SHELL_CACHE), url.pathname, await fetch(req));
        } catch {
          // 回补失败就用旧的，本次渲染已经成立
        }
      })();
    }
    return hit;
  }
  try {
    const res = await fetch(req);
    await store(await caches.open(ASSET_CACHE), url.pathname, res);
    return res;
  } catch {
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    event.respondWith(handleNavigate(req));
    return;
  }
  if (!isShellAsset(url, req.destination)) return;
  event.respondWith(handleAsset(req, url));
});
