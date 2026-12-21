/**
 * 应用壳离线缓存守卫（E1/C4）
 *
 * 同 `relinkBackupGuard` / `layerBoundaries` 一类：断言的不是某个函数，而是「以后谁都不许
 * 这样改」。SW 一旦上线就脱离了单测能覆盖的范围——它跑在独立线程、独立缓存里，装错版本的
 * 表现是「用户刷新了但代码没生效」，排查成本极高。所以这里钉的是几条**看不出来就会做错**的
 * 结构性约束，每条正则都配正控制（人造违规必须被抓到），防止退化成永真断言：
 *
 * 1. **SW 只碰同源**：源 API、海报 CDN、HLS 分片、网盘 LocalProxy 都在别的 origin。
 *    一旦越界，我们等于替第三方站缓存流量，还会把配额吃光，而这些都是不可回滚的现场问题。
 * 2. **同源里也不许存媒体与请求类响应**：`destination` 为 media/video/audio/xhr/fetch 的一律
 *    放行。一次本地播放就能塞进几百 MB。
 * 3. **只回收自家前缀的缓存**：将来若出现第二套 SW 侧缓存，本文件不许顺手删掉别人的。
 * 4. **模板里不许出现硬编码外链**：清单是构建期注入的，写死 URL 等于把某张图永久钉进壳。
 * 5. **原生包无 SW 注册**：Android 侧既不注册也不调用 `navigator.serviceWorker`；
 *    Web 侧的注册必须挂在挂载之后且不 `await`（首帧不许等注册）。
 * 6. **CSP 继续放行 manifest**：`manifest-src 'self'` 一旦掉，安装入口静默消失，
 *    界面上没有任何报错。
 * 7. **清单覆盖全部自有代码，读路径同时查两份缓存**：这两条是断网冷开实测出来的白屏根因，
 *    改法看起来都无害，所以单独钉住。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf-8');

/** 摘掉注释：文档里出现的反例（「不要写成 reload」）不该被当违规 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const SW = stripComments(read(join('build', 'sw.template.js')));
const SW_PRECACHE = stripComments(read(join('build', 'swPrecache.ts')));
const HTML = read('index.html');
const MANIFEST = JSON.parse(read(join('public', 'manifest.webmanifest'))) as {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  icons: Array<{ src: string; sizes: string; purpose?: string }>;
};
const MAIN = stripComments(read(join('src', 'main.ts')));
const PWA_SHELL = stripComments(read(join('src', 'shared', 'pwaShell.ts')));
const VITE_CONFIG = stripComments(read('vite.config.ts'));

/** fetch 监听里「跨域直接放行」这一句必须出现在任何 respondWith 之前 */
function crossOriginGuarded(source: string): boolean {
  const handler = source.slice(source.indexOf("addEventListener('fetch'"));
  const gate = handler.search(/url\.origin\s*!==\s*self\.location\.origin\s*\)\s*return/);
  const respond = handler.search(/respondWith/);
  return gate >= 0 && (respond < 0 || gate < respond);
}

describe('SW 模板：三条边界一条都不许松', () => {
  it('跨域请求在任何拦截之前就放行', () => {
    expect(crossOriginGuarded(SW)).toBe(true);
    // 正控制：把闸门挪到 respondWith 之后必须被判违规
    const mutated = SW.replace(
      /if \(url\.origin !== self\.location\.origin\) return;/,
      '/* moved */',
    );
    expect(crossOriginGuarded(mutated)).toBe(false);
  });

  it('媒体与请求类响应一律不缓存', () => {
    for (const destination of ['media', 'video', 'audio', 'xhr', 'fetch']) {
      expect(SW).toContain(`destination === '${destination}'`);
    }
    // 正控制：只挡 media 不算数——同源反代的 API 是 xhr/fetch
    expect(/destination === 'xhr'/.test(SW) && /destination === 'fetch'/.test(SW)).toBe(true);
  });

  it('activate 只删自家前缀的缓存', () => {
    expect(SW).toMatch(/\/\^peanutmov-\(shell\|asset\)-\//);
    // 正控制：不许出现「把所有缓存名都删了」的写法
    expect(SW).not.toMatch(/keys\.filter\(\s*\(k\)\s*=>\s*!keep\.has\(k\)\s*\)/);
  });

  it('模板里没有硬编码外链，占位各且只有一处', () => {
    expect(SW).not.toMatch(/https?:\/\//);
    expect(SW.match(/'__CACHE_TAG__'/g)).toHaveLength(1);
    expect(SW.match(/'__PRECACHE__'/g)).toHaveLength(1);
  });

  it('导航是网络优先：先 fetch，失败才回壳', () => {
    const nav = SW.slice(SW.indexOf('async function handleNavigate'), SW.indexOf('async function handleAsset'));
    expect(nav.indexOf('await fetch(req)') < nav.indexOf('cache.match(ENTRY)')).toBe(true);
  });

  // 实测过的坑：install 把整份清单写进壳缓存，读路径却按 `/assets/` 规则只查资产缓存，
  // 于是入口 chunk「缓存里明明有，fetch 仍失败」——离线冷开直接白屏。
  it('读壳必须同时查两份缓存，不许按路径规则只挑一份', () => {
    const matcher = SW.slice(SW.indexOf('async function matchEither'), SW.indexOf('/** 这个同源请求'));
    expect(matcher).toContain('SHELL_CACHE');
    expect(matcher).toContain('ASSET_CACHE');
    const handler = SW.slice(SW.indexOf('async function handleAsset'), SW.indexOf("addEventListener('fetch'"));
    expect(handler).toContain('matchEither(');
    // 正控制：回到「一个三元决定查哪份缓存」的写法必须被判违规
    expect(handler).not.toMatch(/caches\.open\(isImmutable\(/);
  });
});

describe('构建接线：清单从 index.html 的真实引用算出', () => {
  it('vite 配置里挂着 sw-precache 插件（否则产物里没有 sw.js）', () => {
    expect(VITE_CONFIG).toContain('swPrecachePlugin()');
  });

  it('插件只在 build 阶段生效（dev 不写出幽灵壳）', () => {
    expect(SW_PRECACHE).toMatch(/apply:\s*'build'/);
  });

  it('入口 HTML 恒在清单里，且外链被排除', () => {
    expect(SW_PRECACHE).toContain("'/index.html'");
    // 用未摘注释的原文：`'//'` 是被摘成注释的字符串字面量，摘完这条断言就不成立了
    expect(read(join('build', 'swPrecache.ts'))).toContain("raw.startsWith('//')");
  });

  // 只收 index.html 引用的那一小图 = 离线冷开第一个动态 import() 扑空，启动骨架永远在转
  it('清单并上本次产物的全部自有 js/css，而不是只有首屏引用', () => {
    expect(SW_PRECACHE).toMatch(/function firstPartyChunkUrls/);
    expect(SW_PRECACHE).toMatch(/\.\.\.firstPartyChunkUrls\(/);
    // 正控制：只靠 htmlShellUrls 一份来源不算覆盖懒加载路由
    expect(SW_PRECACHE).toMatch(/htmlShellUrls\(html\),\s*\n\s*\.\.\.firstPartyChunkUrls/);
  });
});

describe('可安装面：manifest 与 index.html 必须互相自洽', () => {
  it('index.html 声明了 manifest，且指向存在的文件', () => {
    expect(HTML).toMatch(/<link rel="manifest" href="\/manifest\.webmanifest"\s*\/>/);
    expect(existsSync(join(ROOT, 'public', 'manifest.webmanifest'))).toBe(true);
  });

  it('manifest 必备字段齐全，start_url/scope 都是站点根', () => {
    expect(MANIFEST.name).toBe('PeanutMov');
    expect(MANIFEST.short_name).toBeTruthy();
    expect(MANIFEST.display).toBe('standalone');
    expect(MANIFEST.start_url).toBe('/');
    expect(MANIFEST.scope).toBe('/');
  });

  it('每个图标文件都真实存在，且 sizes 与文件名声明一致', () => {
    expect(MANIFEST.icons.length).toBeGreaterThanOrEqual(2);
    for (const icon of MANIFEST.icons) {
      expect(existsSync(join(ROOT, 'public', icon.src.replace(/^\//, '')))).toBe(true);
      const dims = icon.sizes.split('x').map(Number);
      expect(dims).toHaveLength(2);
      expect(dims[0]).toBe(dims[1]);
      expect(icon.src).toContain(`${dims[0]}`);
    }
    expect(MANIFEST.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);
  });

  it('CSP 继续放行 manifest-src：掉了就没有安装入口，且界面无报错', () => {
    const csp = readFileSync(join(ROOT, 'build', 'csp.ts'), 'utf-8');
    expect(csp).toMatch(/\['manifest-src', "'self'"\]/);
  });
});

describe('原生包无 SW 注册', () => {
  const walk = (dir: string, pattern: RegExp, out: string[] = []): string[] => {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) return out;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const full = join(abs, entry.name);
      if (entry.isDirectory()) walk(full, pattern, out);
      else if (pattern.test(entry.name) && /serviceworker/i.test(readFileSync(full, 'utf-8'))) out.push(full);
    }
    return out;
  };

  it('原生源码树里找不到任何 serviceWorker 字样', () => {
    expect(walk(join('android', 'app', 'src', 'main'), /\.(java|kt|xml)$/)).toEqual([]);
    // 正控制：同一套扫描必须能在 Web 侧抓到引用，否则它只是永真断言
    expect(walk(join('src', 'shared'), /\.ts$/).length).toBeGreaterThan(0);
  });

  it('Web 侧注册只在挂载后发生，且不 await（首帧不等注册）', () => {
    expect(MAIN).toMatch(/app\.mount\("#app"\);/);
    expect(MAIN).toMatch(/void registerAppShell\(\);/);
    expect(MAIN).not.toMatch(/await registerAppShell/);
    expect(MAIN.indexOf('void registerAppShell();') > MAIN.indexOf('app.mount("#app");')).toBe(true);
  });

  it('判定模块把 native 闸门放在第一位', () => {
    const decide = PWA_SHELL.slice(PWA_SHELL.indexOf('export function shellDecision'));
    expect(decide.indexOf('env.native') < decide.indexOf('env.dev')).toBe(true);
    expect(PWA_SHELL).toContain('isNative()');
  });
});
