/**
 * 生命周期守卫（PL-04 批次 F）
 *
 * 与 `layerBoundaries.spec.ts` 同一类测试：断言不落在某个函数上，而落在
 * 「以后谁都不许这样写」上。三条规则各自钉住一个本次批次修掉的失效形态：
 *
 * 1. **store 的 `$dispose` 必须登记并被根部调用**。7 个 store 都写了 `$dispose`，
 *    应用根部以前只调 `library` 那一份——契约写完没履行，等于没有。新增 store 忘了进
 *    `storeDisposal` 的登记表，这里直接红。HM-03B 复验又补一条：根部还要订阅
 *    「应用正在退场」，只挂 `onUnmounted` 在 Android 上照样是不执行的接线。
 * 2. **`src/player/**` 的取用与释放必须成对**。rAF / 定时器 / 事件监听只要在一个文件里
 *    出现取用而全文件找不到对应的释放函数名，就是「销毁链上没人负责这一步」。
 *    存量豁免走 `PAIRING_BASELINE`，口径**只减不增**。
 * 3. **播放页离开各条链路时的回收点必须留在原位**。`releaseLocalBlobs()` 与字幕回收
 *    分别只有装配点/卸载钩子该有；两条「离开下载任务链路」的起播路径必须同时调用
 *    句柄回收与字幕回收，否则换集留下的 Blob 又要等退出页面才放。
 *
 * 和分层守卫一样，每条规则都配一条**正控制**：同一套扫描函数必须能在人造代码里抓到违规，
 * 防止正则退化成永真断言。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DISPOSED_STORE_IDS } from '@/stores/storeDisposal';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

function rel(path: string): string {
  return relative(ROOT, path).split(sep).join('/');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

/** 注释会写「这里 clearTimeout 兜底」这类散文，扫描前先摘掉，免得假绿 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function countOf(text: string, needle: string): number {
  let index = 0;
  let total = 0;
  for (;;) {
    const found = text.indexOf(needle, index);
    if (found < 0) return total;
    total += 1;
    index = found + needle.length;
  }
}

/** `defineStore('cache', ...)` 的 id 与「本文件是否自己实现了 `$dispose`」 */
function storeIdsImplementingDispose(text: string): string[] {
  const body = stripComments(text);
  if (!/function \$dispose\s*\(/.test(body)) return [];
  const id = /defineStore\(\s*['"]([^'"]+)['"]/.exec(body)?.[1];
  return id ? [id] : [];
}

function disposedStoreIdsIn(dir: string): string[] {
  const ids: string[] = [];
  for (const file of walk(dir)) ids.push(...storeIdsImplementingDispose(readFileSync(file, 'utf8')));
  return ids.sort();
}

/** 取用 → 释放的配对口径（同一文件内必须都出现，否则算失衡） */
const ACQUIRE_RELEASE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['addEventListener(', 'removeEventListener('],
  ['setInterval(', 'clearInterval('],
  ['setTimeout(', 'clearTimeout('],
  ['requestAnimationFrame(', 'cancelAnimationFrame('],
  ['new AbortController(', '.abort('],
];

/**
 * 存量豁免：`waitForEngineHandoff`（`PlayerController.ts` 的引擎交接）是有意的单次取用——
 * rAF 回调只跑一次 `finish()`，`done` 闸门保证重复触发无害；页面不可见那一支根本不会排帧。
 * 为它补 `cancelAnimationFrame` 反而要在 Promise 执行体里再造一条链，收益为零。
 * 口径**只减不增**：新增一条即红；这条不再命中时也红，逼着把清单同步缩回去。
 */
const PAIRING_BASELINE = ['src/player/PlayerController.ts :: requestAnimationFrame('];

function unpairedAcquires(dir: string): string[] {
  const hits: string[] = [];
  for (const file of walk(dir)) {
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const [acquire, release] of ACQUIRE_RELEASE_PAIRS) {
      if (countOf(text, acquire) > 0 && countOf(text, release) === 0) {
        hits.push(`${rel(file)} :: ${acquire}`);
      }
    }
  }
  return hits.sort();
}

/**
 * 从 SFC/TS 文本里按大括号配对截出函数体。
 * 只用于 `src/views/PlayerView.vue` 里那几个「起播路径」函数——按行号区间取会随改动漂移，
 * 按名字取体才能既跟着改动又不误伤同名片段。
 */
function functionBodyOf(text: string, name: string): string {
  const signature = new RegExp(`function ${name}\\s*\\(`);
  const matched = signature.exec(text);
  if (!matched) throw new Error(`找不到函数 ${name}`);
  const open = text.indexOf('{', matched.index);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`函数 ${name} 括号未闭合`);
}

describe('store 退出收口的登记与履行（PL-04 批次 E/F）', () => {
  it('实现了 $dispose 的 store 与登记表严格同集', () => {
    expect(disposedStoreIdsIn(join(SRC, 'stores'))).toEqual(
      [...DISPOSED_STORE_IDS].sort(),
    );
  });

  it('应用根部真的调用 runExitDisposal（写在 onUnmounted 里）', () => {
    const app = stripComments(readFileSync(join(SRC, 'App.vue'), 'utf8'));
    const unmount = app.slice(app.indexOf('onUnmounted('));
    expect(unmount.slice(0, 1_200)).toContain('runExitDisposal()');
  });

  /**
   * HM-03B 复验（2026-12-10 真机）：光有 `onUnmounted` 在 Android 上是死接线——退出走
   * `App.exitApp()`（activity finish），根组件从不卸载，整轮 logcat 里 `已收口` 命中 0 条。
   * 这条守卫把「另一个触发点必须存在」钉成字面口径，顺手钉住两件事：接线只能用幂等出口，
   * 以及不许改用 Capacitor 的 `terminate`（Android 不发，等于换个名字再写一条死线）。
   */
  it('收口另接「应用正在退场」，且原生侧接在真的退出前', () => {
    const app = stripComments(readFileSync(join(SRC, 'App.vue'), 'utf8'));
    const mounted = app.slice(app.indexOf('onMounted('), app.indexOf('onUnmounted('));
    const atExit = mounted.slice(mounted.indexOf('onAppExit('), mounted.indexOf('onAppExit(') + 200);
    expect(atExit).toContain('runExitDisposal()');

    const bridge = stripComments(readFileSync(join(SRC, 'native', 'appLifecycle.ts'), 'utf8'));
    expect(bridge).not.toContain("addListener('terminate'");
    const exitFn = functionBodyOf(bridge, 'exitApp');
    expect(exitFn.indexOf('emitExit()')).toBeGreaterThan(-1);
    expect(exitFn.indexOf('emitExit()')).toBeLessThan(exitFn.indexOf('App.exitApp()'));
  });

  it('正控制：口径能认出「定义了 $dispose 的 store」，也不会把散文当契约', () => {
    const withDispose = [
      "export const useFixtureStore = defineStore('fixtureDisposable', () => {",
      '  // 这里的 $dispose 只是注释，不该被当成实现',
      '  function $dispose(): void { unsubscribe?.(); }',
      '  return { $dispose };',
      '});',
    ].join('\n');
    const withoutDispose = [
      "export const usePlainStore = defineStore('fixturePlain', () => {",
      '  const items = ref([]);',
      '  return { items };',
      '});',
    ].join('\n');

    expect(storeIdsImplementingDispose(withDispose)).toEqual(['fixtureDisposable']);
    expect(storeIdsImplementingDispose(withoutDispose)).toEqual([]);
  });
});

describe('播放层的取用/释放配对（PL-04 批次 A/B/F）', () => {
  it('src/player 只剩基线里那一处有意豁免', () => {
    expect(unpairedAcquires(join(SRC, 'player'))).toEqual(PAIRING_BASELINE);
  });

  it('正控制：只取用不释放的样本人工制造即命中', () => {
    const sample = [
      'el.addEventListener("resize", onResize);',
      'const timer = setTimeout(fire, 1000);',
      'const raf = requestAnimationFrame(tick);',
    ].join('\n');
    const flagged = ACQUIRE_RELEASE_PAIRS
      .filter(([acquire, release]) => countOf(sample, acquire) > 0 && countOf(sample, release) === 0)
      .map(([acquire]) => acquire);
    expect(flagged).toEqual([
      'addEventListener(',
      'setTimeout(',
      'requestAnimationFrame(',
    ]);
  });

  it('正控制：注释里的散文不算释放（stripComments 真的在摘注释）', () => {
    const text = 'el.addEventListener("x", h);\n// 卸载时 removeEventListener(h) 由调用方负责\n';
    expect(countOf(stripComments(text), 'removeEventListener(')).toBe(0);
  });
});

describe('播放页离开各链路时的回收点（PL-04 批次 C/D/F）', () => {
  const view = stripComments(readFileSync(join(SRC, 'views', 'PlayerView.vue'), 'utf8'));

  it('两条「离开下载任务链路」的起播路径同时回收句柄与字幕地址', () => {
    for (const name of ['resolveAndLoad', 'loadLocatorPlay']) {
      const body = functionBodyOf(view, name);
      expect(body, `${name} 漏了 blob 句柄回收`).toContain('releaseLocalBlobs()');
      expect(body, `${name} 漏了已下载字幕回收`).toContain('downloadService.releaseLocalSubtitles()');
    }
  });

  it('下载任务那一路由 service 自己按任务回收，视图不重复清账', () => {
    const body = functionBodyOf(view, 'loadLocalPlay');
    expect(body).toContain('releaseLocalBlobs()');
    // 视图在这里全清会让 `localSubtitlesOf` 的缓存复用失效；跨集回收归 downloadService
    expect(body).not.toContain('downloadService.releaseLocalSubtitles()');
  });

  it('本地句柄只有一个登记点，卸载走终态 dispose', () => {
    expect(countOf(view, 'localResources.adopt(')).toBe(1);
    expect(countOf(view, 'localResources.dispose();')).toBe(1);
    expect(view).toContain('localResources.releaseAll()');
  });

  it('正控制：函数体截取得准，不会把同名片段算进来', () => {
    const sample = [
      'function alpha(): void { callIt(); }',
      'function beta(): void { other(); }',
      '// alpha 的说明里也写着 callIt()',
    ].join('\n');
    expect(functionBodyOf(sample, 'alpha')).toBe('{ callIt(); }');
    expect(functionBodyOf(sample, 'beta')).toContain('other()');
    expect(() => functionBodyOf(sample, 'alphaalpha')).toThrow('找不到函数');
  });
});
