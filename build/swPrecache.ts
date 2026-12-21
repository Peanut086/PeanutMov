import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin, ResolvedConfig } from 'vite';

/**
 * E1/C4：把应用壳离线缓存所需的清单注入 Service Worker。
 *
 * 只做一件事——构建结束后写出 `dist/sw.js`，清单由三部分并成：
 * ① `dist/index.html` 真实引用的静态资源（入口 chunk + `modulepreload` 的兄弟 chunk + 样式 +
 *    引导脚本 + 图标 + manifest）；② `dist/assets` 下的**全部自有 js/css**；③ `/index.html`
 *    本身，作为离线导航的回落目标。缓存名后缀取清单摘要，所以换一次构建必换一组缓存，
 *    SW 的 `activate` 会把上一代整份删掉。
 *
 * 为什么把懒加载 chunk 也算进「壳」而不是只预缓存入口那几块——这是实测出来的：只预缓存
 * 入口图时，离线冷开的第一个动态 `import()` 就取不到块，`bootstrap()` 停在
 * `router.isReady()`，用户看到的是永远转动的启动骨架。Web 端「离线可用」的最小单位是
 * **整个应用的代码**（本轮构建 213 个文件 / 3.9MB），不是首屏那一块；媒体、字幕、海报、
 * 源 API 一律不在清单内。
 *
 * 为什么不写死清单：chunk 名带 hash，写死等于每次发版手改，漏一次就是「离线打开是上上个
 * 版本」；而摘要变 → 缓存名变 → 自动淘汰，壳缓存不会随发版单调增长。
 *
 * 只在 `build` 阶段生效（`apply: 'build'`），dev 服务器既不写文件也不注册，
 * 因此 `npm run dev` 不会出现「改了代码刷不出来的幽灵壳」。
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, 'sw.template.js');

/** 离线导航的回落目标：不在 index.html 的引用里，但必须在壳清单里 */
const ENTRY_HTML = '/index.html';
const STATIC_ASSET = /\.(?:js|css|webmanifest|png|svg|ico|woff2?|ttf)$/i;

/** 从 HTML 里取同源绝对路径的 src/href（不猜 hash、不假设只有一个 script/link） */
export function htmlShellUrls(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/gi)) {
    const raw = m[1];
    if (!raw.startsWith('/') || raw.startsWith('//')) continue;
    const path = raw.split('?')[0].split('#')[0];
    if (STATIC_ASSET.test(path)) out.add(path);
  }
  return [...out];
}

/** manifest 里的图标不在 HTML 引用链上（Android 图标只有 apple-touch 那一路被引用），单独收 */
export function manifestIconUrls(manifestJson: string): string[] {
  let parsed: { icons?: Array<{ src?: string }> };
  try {
    parsed = JSON.parse(manifestJson) as typeof parsed;
  } catch {
    return [];
  }
  return (parsed.icons ?? [])
    .map((icon) => icon.src ?? '')
    .filter((src) => src.startsWith('/') && !src.startsWith('//'))
    .map((src) => src.split('?')[0]);
}

/** 清单排序后取摘要当缓存标签：同一份产物恒等，换一次构建必变 */
export function shellTagOf(urls: string[]): string {
  const joined = [...urls].sort().join('\n');
  return createHash('sha256').update(joined).digest('hex').slice(0, 12);
}

/** 本次构建的全量自有代码块：懒加载路由在离线冷开时也要能起来 */
export function firstPartyChunkUrls(assetsDir: string): string[] {
  if (!existsSync(assetsDir)) return [];
  return readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:js|css)$/i.test(entry.name))
    .map((entry) => `/assets/${entry.name}`);
}

export function renderSw(templateSource: string, urls: string[]): string {
  const sorted = [...urls].sort();
  return templateSource
    .replace("'__CACHE_TAG__'", `'${shellTagOf(sorted)}'`)
    .replace("'__PRECACHE__'", JSON.stringify(sorted));
}

export function swPrecachePlugin(): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'peanutmov:sw-precache',
    apply: 'build',
    configResolved(resolved) {
      config = resolved;
    },
    closeBundle: {
      order: 'post',
      handler() {
        const outDir = resolve(config?.root ?? process.cwd(), config?.build?.outDir ?? 'dist');
        const htmlPath = join(outDir, 'index.html');
        if (!existsSync(htmlPath)) return;
        const html = readFileSync(htmlPath, 'utf-8');
        const urls = new Set<string>([
          ENTRY_HTML,
          ...htmlShellUrls(html),
          ...firstPartyChunkUrls(join(outDir, 'assets')),
        ]);
        const manifestPath = join(outDir, 'manifest.webmanifest');
        if (existsSync(manifestPath)) {
          for (const icon of manifestIconUrls(readFileSync(manifestPath, 'utf-8'))) urls.add(icon);
        }
        let template: string;
        try {
          template = readFileSync(TEMPLATE, 'utf-8');
        } catch {
          this.warn(`找不到 SW 模板 ${TEMPLATE}，跳过 sw.js 生成（Web 端将没有离线壳）`);
          return;
        }
        writeFileSync(join(outDir, 'sw.js'), renderSw(template, [...urls]), 'utf-8');
      },
    },
  };
}
