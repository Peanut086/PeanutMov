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
 * 4. **DOM 监听整站配对**。`addEventListener` 的失衡最贵（页面切走了还在跑），这一族
 *    从 `src/player` 放宽到整个 `src`，豁免逐条点名。**定时器族刻意不放宽**：`src` 另有
 *    20+ 处一次性 `setTimeout`（重试退避、节流尾帧、动画收尾），句柄按设计不落账，
 *    整族扫出来的清单只会把「只减不增」的基线冲淡成噪音。
 * 5. **`appEvents` 订阅要留得下取消的把手**。视图/组件/组合式里裸订一次，组件卸载后
 *    那个闭包就永久挂在总线上，每进一次页面叠一份——`src/player` 之外的失效形态。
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
    // SFC 也要扫：DOM 监听与总线订阅大量落在 `.vue` 的 `<script setup>` 里
    else if (/\.(ts|vue)$/.test(entry)) out.push(full);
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

/**
 * 取用 → 释放的配对口径（同一文件内必须都出现，否则算失衡）。
 *
 * 释放侧只认**词**不认括号：`curtainTimers.forEach(clearTimeout)`、
 * `const cancel = cancelAnimationFrame` 这类把释放函数当值传的写法，以前按 `clearTimeout(`
 * 字面数会漏认，于是把「其实成对」的文件误报成失衡（假红只会教人往下调基线）。
 */
type PairingRule = { readonly label: string; readonly acquire: RegExp; readonly release: RegExp };

const PAIRING_RULES: ReadonlyArray<PairingRule> = [
  { label: 'addEventListener(', acquire: /\baddEventListener\s*\(/, release: /\bremoveEventListener\b/ },
  { label: 'setInterval(', acquire: /\bsetInterval\s*\(/, release: /\bclearInterval\b/ },
  { label: 'setTimeout(', acquire: /\bsetTimeout\s*\(/, release: /\bclearTimeout\b/ },
  {
    label: 'requestAnimationFrame(',
    acquire: /\brequestAnimationFrame\s*\(/,
    release: /\bcancelAnimationFrame\b/,
  },
  { label: 'new AbortController(', acquire: /\bnew AbortController\s*\(/, release: /\babort\s*\(/ },
];

const DOM_LISTENER_RULES = PAIRING_RULES.filter((r) => r.label === 'addEventListener(');
const PLAYER_RULES = PAIRING_RULES.filter((r) => r.label !== 'addEventListener(');

/**
 * 存量豁免：`waitForEngineHandoff`（`PlayerController.ts` 的引擎交接）是有意的单次取用——
 * rAF 回调只跑一次 `finish()`，`done` 闸门保证重复触发无害；页面不可见那一支根本不会排帧。
 * 为它补 `cancelAnimationFrame` 反而要在 Promise 执行体里再造一条链，收益为零。
 * 口径**只减不增**：新增一条即红；这条不再命中时也红，逼着把清单同步缩回去。
 */
const PAIRING_BASELINE = ['src/player/PlayerController.ts :: requestAnimationFrame('];

/**
 * `addEventListener` 整站扫下来的全部存量豁免（BUG-02）。每条都是「生命周期与宿主同寿」
 * 或「自带解除」，不是漏账：
 *
 * - `downloadService.ts` / `logBus.ts` / `appLifecycle.ts` / `network.ts`：模块单例的一次性接线
 *   （AbortSignal 上的 abort 回调随 signal 一起弃；全局错误、可见性、在线状态要在整个进程期间在场）
 * - `useTheme.ts`：`bindMedia()` 有 `mediaBound` 闩，全局至多绑一次 `matchMedia`
 * - `DetailView.vue`：`{ once: true }` 且回调自己 `p.remove()`，元素离场即无引用
 *
 * 口径同样**只减不增**：新写一处不成对的 `addEventListener` 就红。
 */
const DOM_LISTENER_BASELINE = [
  'src/composables/useTheme.ts :: addEventListener(',
  'src/native/appLifecycle.ts :: addEventListener(',
  'src/native/network.ts :: addEventListener(',
  'src/services/downloadService.ts :: addEventListener(',
  'src/shared/logBus.ts :: addEventListener(',
  'src/views/DetailView.vue :: addEventListener(',
];

function unpairedAcquires(dir: string, rules: ReadonlyArray<PairingRule>): string[] {
  const hits: string[] = [];
  for (const file of walk(dir)) {
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const rule of rules) {
      if (rule.acquire.test(text) && !rule.release.test(text)) {
        hits.push(`${rel(file)} :: ${rule.label}`);
      }
    }
  }
  return hits.sort();
}

/** 同一套判据直接作用在人造文本上，供正控制使用 */
function unpairedLabels(text: string, rules: ReadonlyArray<PairingRule> = PAIRING_RULES): string[] {
  return rules.filter((r) => r.acquire.test(text) && !r.release.test(text)).map((r) => r.label);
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

describe('取用/释放配对（PL-04 批次 A/B/F + BUG-02）', () => {
  it('src/player 只剩基线里那一处有意豁免', () => {
    expect(unpairedAcquires(join(SRC, 'player'), PLAYER_RULES)).toEqual(PAIRING_BASELINE);
  });

  /**
   * BUG-02：`addEventListener` 的失衡在播放层之外也一样致命（页面切走还在跑回调），
   * 所以这一族看整个 `src`，SFC 也在面内。清单里六条各有同寿/自解的理由，见 `DOM_LISTENER_BASELINE`。
   */
  it('src 全站的 addEventListener 只剩清单里那六处', () => {
    expect(unpairedAcquires(SRC, DOM_LISTENER_RULES)).toEqual(DOM_LISTENER_BASELINE);
  });

  it('正控制：只取用不释放的样本人工制造即命中', () => {
    const sample = [
      'el.addEventListener("resize", onResize);',
      'const timer = setTimeout(fire, 1000);',
      'const raf = requestAnimationFrame(tick);',
    ].join('\n');
    expect(unpairedLabels(sample)).toEqual(['addEventListener(', 'setTimeout(', 'requestAnimationFrame(']);
  });

  it('正控制：释放函数当值传过去也算释放，注释里的散文不算', () => {
    // 旧口径按 `clearTimeout(` 字面数，会把这一条误报成失衡
    const passedAsValue = 'const t = setTimeout(f, 1);\nfunction stop() { timers.forEach(clearTimeout); }';
    expect(unpairedLabels(passedAsValue)).toEqual([]);
    const onlyInComment = 'const t = setTimeout(f, 1);\n// 卸载时记得 clearTimeout\n';
    expect(unpairedLabels(stripComments(onlyInComment))).toEqual(['setTimeout(']);
  });
});

/**
 * 规则 ⑤（BUG-01）：`appEvents.on()` 返回的就是取消函数，接不住等于这条订阅再也拆不掉。
 *
 * 三种合格写法：句柄存进变量后在别处用到（卸载钩子里调）、当场 `push` 进清理清单、
 * 同文件另有 `appEvents.off()`。惯用做法是直接走 `useEventSubscriptions`——它把这三步收成一处。
 * 服务/仓储那些模块级订阅不在面内：它们与进程同寿，且靠同一个函数引用被 `Set` 去重
 * （`localScanReportService.ts:635` 那段注释就是这个口径），不构成累积型泄漏。
 */
const BUS_ON = /appEvents\.on\s*\(/g;
const BUS_HANDLE = /([A-Za-z_$][\w$]*)\s*=\s*appEvents\.on\s*\(/g;
const BUS_PASSED = /\.\w+\s*\(\s*appEvents\.on\s*\(/g;

function countIdent(text: string, name: string): number {
  const wordish = (ch: string | undefined): boolean => !!ch && /[\w$]/.test(ch);
  let index = 0;
  let total = 0;
  for (;;) {
    const found = text.indexOf(name, index);
    if (found < 0) return total;
    if (!wordish(text[found - 1]) && !wordish(text[found + name.length])) total += 1;
    index = found + name.length;
  }
}

function busLeaksIn(text: string): string[] {
  const total = (text.match(BUS_ON) || []).length;
  if (!total) return [];
  if (/appEvents\.off\s*\(/.test(text)) return [];
  const handles = [...text.matchAll(BUS_HANDLE)].map((m) => m[1]);
  const pushed = (text.match(BUS_PASSED) || []).length;
  const dropped = Math.max(0, total - handles.length - pushed);
  const dead = handles.filter((h) => countIdent(text, h) < 2).length;
  const notes: string[] = [];
  if (dropped) notes.push(`裸订 ${dropped} 处`);
  if (dead) notes.push(`句柄无人调用 ${dead} 处`);
  return notes;
}

function busLeaksInDir(dir: string): string[] {
  const hits: string[] = [];
  for (const file of walk(dir)) {
    const leaks = busLeaksIn(stripComments(readFileSync(file, 'utf8')));
    if (leaks.length) hits.push(`${rel(file)} :: ${leaks.join('，')}`);
  }
  return hits.sort();
}

describe('应用事件总线的订阅要留得下取消的把手（BUG-01）', () => {
  for (const scope of ['views', 'components', 'composables'] as const) {
    it(`src/${scope} 没有留不下把手的订阅`, () => {
      expect(busLeaksInDir(join(SRC, scope))).toEqual([]);
    });
  }

  it('正控制：句柄接住与当场入清单都合格，扔掉返回值判红', () => {
    expect(busLeaksIn('appEvents.on("favorites:changed", () => reload());')).toEqual(['裸订 1 处']);
    expect(busLeaksIn('const off = appEvents.on("a", h);\nonBeforeUnmount(off);')).toEqual([]);
    expect(busLeaksIn('cleanups.push(appEvents.on("a", h));')).toEqual([]);
    expect(busLeaksIn('off = appEvents.on("a", h);')).toEqual(['句柄无人调用 1 处']);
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
