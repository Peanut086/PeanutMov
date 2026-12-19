/**
 * 快捷键 / 手势说明的同源守卫（P-H 对账）
 *
 * 帮助卡（`GestureHelpOverlay`）与引导层（`GestureGuide`）是播放页对用户的**书面承诺**：
 * 卡上写了「长按 = 2x」「拖动上限 90s」，用户按下去不是，这一张卡之后没人再信。
 * 这两份清单此前是手抄的——键盘接线在 `player/keyboardActions.ts`、手势派发在
 * `player/GestureRecognizer.ts`，抄漏、抄旧、抄出一个压根不存在的意图都不会有人发现。
 * 这批把它们钉回同一位主人：
 *
 * 1. **键盘档位逐档有行**：`KeyAction` 的 kind 集合与 `SHORTCUT_SLOTS` 都要被帮助卡的行表覆盖，
 *    新增一档没写说明即红（X4 后卡上的键名由键位表生成，模板里不许再抄字面键帽）；
 * 2. **手势意图不含死档**：`GestureIntent` 里不许留着永不派发的类型（`tap` 已删），
 *    面向用户的每一档在卡上都有落点，纯内部收尾（`seek-cancel` / `long-press-end`）才允许没行；
 * 3. **卡上不写字面数字**：倍速档与拖动上限是设置项（宿主注入实时值），长按阈值、
 *    滚轮步长、J/L 跳距是常量——一律走绑定，引导层念的秒数与帮助卡同一位主人；
 * 4. **锁屏闸门不放宽**：`Escape` 永远先返回，锁屏分支里只认解锁那一档当前绑的键，
 *    多放行一个键即红；
 * 5. **监听配对加/撤**：`keydown` 挂 window、`wheel` 挂画面节点，两边必须是同一组处理函数，
 *    且 `wheel` 仍是非被动监听（否则吃不掉页面滚动）；
 * 6. **`GESTURE_SEEK_MAX_SEC` 真的有人用**：那四处 `seekMaxSec: 90` 字面量收进
 *    `DEFAULT_GESTURE_SETTINGS` 一张表，回流即红。
 *
 * 每条扫描都配正控制，防止锚点字符串失配时把「抓不到」当成「通过」。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SHORTCUT_SLOTS } from '@/player/keyboardActions';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

/** 注释里写满了「90s」「2x」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const keys = stripComments(read('src', 'player', 'keyboardActions.ts'));
const recognizer = stripComments(read('src', 'player', 'GestureRecognizer.ts'));
const wheel = stripComments(read('src', 'composables', 'usePlayerKeyWheel.ts'));
const overlay = stripComments(read('src', 'components', 'player', 'GestureHelpOverlay.vue'));
const guide = stripComments(read('src', 'components', 'player', 'GestureGuide.vue'));
const layer = stripComments(read('src', 'components', 'player', 'GestureLayer.vue'));
const view = stripComments(read('src', 'views', 'PlayerView.vue'));

/**
 * 取 `export type X = ...;` 里被引号包住的名字集合（kind / type 两支联合的枚举面）。
 * 收尾按 `;` + 换行截：成员自己就写着 `{ kind: "seek"; delta: number }`，
 * 裸找第一个 `;` 会在第二档停下，把「漏了十二档」读成通过。
 */
function unionMembers(text: string, typeName: string, field: string): string[] {
  const body = new RegExp(`export type ${typeName} =([\\s\\S]*?);\\n`).exec(text);
  if (!body) return [];
  return [...body[1].matchAll(new RegExp(`${field}: "([^"]+)"`, 'g'))].map((m) => m[1]);
}

/** `GestureIntent` 用的是单引号，与 `KeyAction` 的双引号不同源，分开取 */
function intentTypes(text: string): string[] {
  const start = text.indexOf('export type GestureIntent =');
  const end = text.indexOf('export interface GestureContext', start);
  if (start < 0 || end < 0) return [];
  return [...text.slice(start, end).matchAll(/type: '([^']+)'/g)].map((m) => m[1]);
}

function countOf(haystack: string, needle: string): number {
  let index = 0;
  let total = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) return total;
    total += 1;
    index = found + needle.length;
  }
}

/**
 * 从帮助卡的 `KEYBOARD_ROWS` 表里取某一字段的字符串集合（`kinds` / `slots`）。
 * 只认这张表：卡上的字已经由表生成，扫模板等于扫不到东西就当通过。
 */
function rowFields(field: 'kinds' | 'slots'): string[] {
  const table = /const KEYBOARD_ROWS[\s\S]*?\n\];/.exec(overlay);
  if (!table) return [];
  return [
    ...table[0].matchAll(new RegExp(`${field}: \\[([^\\]]*)\\]`, 'g')),
  ].flatMap((row) => [...row[1].matchAll(/"([^"]+)"/g)].map((name) => name[1]));
}

describe('键盘档位与帮助卡的行表对上（X4：卡念键位表，不念抄来的键名）', () => {
  it('`KeyAction` 的档位集合 = 行表 `kinds` 的并集，新增一档没写行即红', () => {
    const kinds = unionMembers(keys, 'KeyAction', 'kind');
    const rowKinds = rowFields('kinds');
    expect(kinds).not.toEqual([]);
    expect(rowKinds).not.toEqual([]);
    expect([...new Set(rowKinds)].sort()).toEqual([...kinds].sort());
  });

  it('每个可改槽位在卡上都有落点，`SHORTCUT_SLOTS` 加一档没写行即红', () => {
    const rowSlots = rowFields('slots');
    expect(rowSlots).not.toEqual([]);
    expect([...new Set(rowSlots)].sort()).toEqual([...SHORTCUT_SLOTS].sort());
    // 正控制：槽位 ≠ 动作（`seek` 一档由四格承担），两张集合不许互相顶替
    expect(rowSlots.length).toBeGreaterThan(new Set(rowFields('kinds')).size);
  });

  it('键位一律由表生成：模板里没有一个写死的键帽', () => {
    expect(overlay).toContain('<kbd>{{ row.keys }}</kbd>');
    expect(overlay).toContain('resolveShortcuts(props.shortcuts)');
    expect(overlay).toContain('shortcuts?: Partial<ShortcutMap> | null');
    // 正控制：`<kbd>` 只剩 v-for 那一处，旧 14 处字面键帽已清干净
    expect(countOf(overlay, '<kbd>')).toBe(1);
    for (const stale of ['空格</kbd>', '← →', 'Shift + ↓ ↑', 'J / L', '? Esc']) {
      expect(overlay).not.toContain(stale);
    }
  });

  it('只有不入表的两族允许写字面：`0–9` 与 `Esc`', () => {
    expect(overlay).toContain('fixed: "0 – 9"');
    expect(overlay).toContain('fixed: "Esc"');
    expect(countOf(overlay, 'fixed:')).toBe(2);
    // 正控制：这两族确实不在可改表里，设置页也就没有它们的入口
    expect(SHORTCUT_SLOTS).not.toContain('percent');
    expect(SHORTCUT_SLOTS).not.toContain('escape');
  });

  it('宿主把同一张表递给派发与说明卡（一处真值，两个读者）', () => {
    expect(wheel).toContain('shortcuts: deps.shortcuts?.()');
    expect(view).toContain('shortcuts: () => playerSettings.value.shortcuts');
    expect(view).toMatch(/<GestureHelpOverlay[\s\S]*?:shortcuts="playerSettings\.shortcuts"/);
  });
});

describe('键位编辑面板与键位表对上（X4）', () => {
  const sheet = stripComments(read('src', 'components', 'settings', 'ShortcutSheet.vue'));
  const settingsView = stripComments(read('src', 'views', 'SettingsView.vue'));

  it('每个槽位都念得出名字，且面板只从识别层取表', () => {
    for (const slot of SHORTCUT_SLOTS) expect(sheet, slot).toContain(`${slot}:`);
    expect(sheet).toContain('resolveShortcuts(props.custom)');
    expect(sheet).toContain('shortcutGlyph(map[slot])');
    // 正控制：出厂表是「恢复」的目标，面板不自己另写一份默认键位
    expect(sheet).toContain('emit(\'save\', { ...DEFAULT_SHORTCUTS })');
    expect(sheet).not.toContain('arrowleft:');
  });

  it('保留键、非法键与一键两义都在提交处拦住，不做静默让位', () => {
    expect(sheet).toContain('RESERVED_SHORTCUT_KEYS.includes(token)');
    expect(sheet).toContain('!isBindableToken(token)');
    expect(sheet).toContain('findShortcutConflict(map.value, slot, token)');
  });

  it('入口可达：设置页渲染这一行、按平台闸门、并接上面板', () => {
    expect(settingsView).toContain('v-if="showShortcutRow"');
    expect(settingsView).toContain('const showShortcutRow = computed(() => isWeb());');
    expect(settingsView).toMatch(/<ShortcutSheet[\s\S]*?:custom="playerSettings\.shortcuts"[\s\S]*?@save="setShortcuts"/);
  });
});

describe('手势意图里没有死档，活档都有落点', () => {
  it('`tap` 这个永不派发的意图已删，其余十档仍在', () => {
    const types = intentTypes(recognizer);
    expect(types).not.toEqual([]);
    expect(types).not.toContain('tap');
    expect(types.sort()).toEqual(
      [
        'brightness',
        'double-tap',
        'long-press-end',
        'long-press-help',
        'long-press-start',
        'seek-cancel',
        'seek-commit',
        'seek-preview',
        'single-tap',
        'volume',
      ].sort(),
    );
    // 正控制：派发点确实没有 'tap'（只有 single-tap 那一种点按派发）
    expect(countOf(recognizer, "type: 'tap'")).toBe(0);
    expect(recognizer).toContain("type: 'single-tap'");
  });

  it('面向用户的每一档在卡上都说得出，内部收尾两档才允许没有行', () => {
    for (const row of [
      '单击画面',
      '双击画面',
      '水平拖动',
      '垂直拖动',
      '长按画面',
      '呼出本帮助',
    ]) {
      expect(overlay).toContain(row);
    }
    expect(overlay).not.toContain('seek-cancel');
    expect(overlay).not.toContain('long-press-end');
  });

  it('捏合不是 GestureIntent，但它是真手势：卡上有行、且受开关闸门', () => {
    expect(overlay).toContain('双指张合');
    expect(overlay).toContain('v-if="pinchEnabled"');
    expect(guide).toContain('双指张合');
    expect(guide).toContain('v-if="pinchEnabled"');
    // 正控制：两处都从宿主拿同一个开关，不在组件里自己猜
    expect(view).toContain(':pinch-enabled="pinchResizeEnabled"');
    expect(view).toMatch(/<GestureHelpOverlay[\s\S]*?:pinch-enabled="pinchResizeEnabled"/);
  });
});

describe('卡上的数字一律取主人，不写字面量', () => {
  it('倍速档与拖动上限来自设置（宿主注入），阈值/滚轮/J-L 来自常量', () => {
    expect(overlay).toContain('{{ longPressRate }}x 临时倍速');
    expect(overlay).toContain('最长 {{ seekMaxSec }}s');
    expect(overlay).toContain('{{ WHEEL_VOLUME_STEP }}');
    expect(overlay).toContain('{{ helpHoldSec }} 秒');
    expect(overlay).toContain('${LONG_SEEK_SEC}');
    expect(overlay).toContain('GESTURE_HELP_LONG_PRESS_MS / 1000');
    // 正控制：旧的四枚字面量不许回流
    for (const stale of ['2x 临时倍速', '最长 90s', '按 3 秒', '（10s）']) {
      expect(overlay).not.toContain(stale);
    }
  });

  it('帮助卡不设本地缺省值——再写一份 2 / 90 就是第二个口径', () => {
    expect(overlay).not.toContain('withDefaults');
    expect(view).toMatch(
      /<GestureHelpOverlay[\s\S]*?:long-press-rate="longPressRate"[\s\S]*?:seek-max-sec="gestureSettings\.seekMaxSec"/,
    );
  });

  it('引导层念的秒数与帮助卡同一位主人，措辞不再承诺「再次」', () => {
    expect(guide).toContain('GESTURE_HELP_LONG_PRESS_MS');
    expect(guide).toContain('{{ HELP_HOLD_SEC }}');
    expect(guide).not.toMatch(/按 3 秒/);
    expect(guide).not.toContain('再次呼出');
  });

  it('滚轮归到手势组，不再用 `<kbd>` 冒充键', () => {
    const wheelRow = /双指张合[\s\S]*?画面上的滚轮[\s\S]*?<b>音量/.exec(overlay);
    expect(wheelRow).not.toBeNull();
    expect(overlay).toContain('锁屏与小窗不接');
    expect(overlay).not.toContain('悬停画面滚动');
  });
});

describe('锁屏闸门原样：Escape 先返回，锁屏只认解锁那一档（红线 3）', () => {
  it('闸门顺序不变，锁屏分支只放行 `map.lock`，且键名不再写死', () => {
    const escapeLine = 'if (ev.key === "Escape") return { kind: "escape" };';
    const lockedStart = keys.indexOf('if (opts.locked) {');
    expect(escapeLine.length).toBeGreaterThan(0);
    expect(keys.indexOf(escapeLine)).toBeLessThan(lockedStart);
    const lockedBranch = keys.slice(
      lockedStart,
      keys.indexOf('const bindings = shortcutBindings(map);', lockedStart),
    );
    expect(lockedBranch.length).toBeGreaterThan(0);
    // 放行的是「那一档当前绑的键」，不是字面 `k`：改了键位还能解锁，且只有这一颗能解锁
    expect(lockedBranch).toContain('parseShortcutToken(map.lock)');
    expect(lockedBranch).not.toContain('"k"');
    // 放宽一寸即红：分支里只许出现一次放行，且不带 || 之类的顺路开口
    expect(countOf(lockedBranch, '{ kind: "lock" }')).toBe(1);
    expect(lockedBranch).not.toContain('||');
    // 正控制：`map` 是用户表与出厂表合出来的那张，分支之前就已经算好
    expect(keys.indexOf('const map = resolveShortcuts(opts.shortcuts);')).toBeLessThan(lockedStart);
  });

  it('滚轮同样受锁屏闸门（说明卡念的与代码做的是同一件事）', () => {
    expect(wheel).toContain('if (deps.screenLocked.value || deps.pipActive()) return;');
  });
});

describe('keydown 与 wheel 配对加/撤（离开播放页不许留全局按键）', () => {
  it('两种监听各一次挂、一次撤，且用的是同一组处理函数', () => {
    const added = [...wheel.matchAll(/addEventListener\('(\w+)', (\w+)/g)].map((m) =>
      m.slice(1, 3).join('/'),
    );
    const removed = [...wheel.matchAll(/removeEventListener\('(\w+)', (\w+)/g)].map((m) =>
      m.slice(1, 3).join('/'),
    );
    expect(added).toEqual(['keydown/onKeydown', 'wheel/onWheel']);
    expect(removed.sort()).toEqual(added.sort());
  });

  it('挂载在 `onMounted`、卸载在 `onBeforeUnmount`，滚轮仍是非被动监听', () => {
    const mount = wheel.slice(wheel.indexOf('onMounted('), wheel.indexOf('onBeforeUnmount('));
    const unmount = wheel.slice(wheel.indexOf('onBeforeUnmount('));
    expect(mount).toContain("window.addEventListener('keydown', onKeydown)");
    expect(mount).toContain("deps.stageEl()?.addEventListener('wheel', onWheel");
    expect(mount).toContain('{ passive: false }');
    expect(unmount).toContain("window.removeEventListener('keydown', onKeydown)");
    expect(unmount).toContain("deps.stageEl()?.removeEventListener('wheel', onWheel)");
    // 正控制：卸载段里没有 add，挂载段里没有 remove
    expect(unmount).not.toContain('addEventListener');
    expect(mount).not.toContain('removeEventListener');
  });
});

describe('拖动上限回到一位主人（R1：一个数一个口径）', () => {
  it('四处兜底表都用 `DEFAULT_GESTURE_SETTINGS`，字面 90 不再回流', () => {
    const constants = read('src', 'shared', 'constants.ts');
    expect(constants).toContain('export const DEFAULT_GESTURE_SETTINGS: GestureSettings = {');
    expect(constants).toContain('seekMaxSec: GESTURE_SEEK_MAX_SEC');
    for (const text of [
      stripComments(read('src', 'services', 'settingsService.ts')),
      stripComments(read('src', 'views', 'SettingsView.vue')),
      view,
      layer,
    ]) {
      expect(text).toContain('DEFAULT_GESTURE_SETTINGS');
      expect(text).not.toContain('seekMaxSec: 90');
    }
    expect(layer).toContain('seekMaxSec: DEFAULT_GESTURE_SETTINGS.seekMaxSec');
    // 正控制：识别器仍按 ctx 取上限，没有偷偷写死第二个 90
    expect(recognizer).toContain('ctx.seekMaxSec');
    expect(recognizer).not.toMatch(/\*\s*90\b/);
  });
});
