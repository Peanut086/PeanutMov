/**
 * 可改键位表（X4）：改映射后的派发、清洗与冲突拦截
 *
 * 出厂行为由 `playerKeyboardActions.spec.ts` 整册钉住（那张表拆完没红，说明重构本身没改语义），
 * 这里只管「改了以后还得对」的四件事：
 * 1. **改了才生效、旧键即失效**——一张表两个读者（派发与说明卡），所以判据是派发结果本身：
 *    新键出动作、旧键返回 `null`（返回 null 才会把键还给浏览器，不是「按了没反应」而已）；
 * 2. **锁屏闸门跟着表走**——解锁档改到哪颗键，锁屏时就只认那颗；否则用户会把解锁键锁死在屏幕里；
 * 3. **落库只存改过的格子**（`sanitizeShortcuts`）——抄一份满表等于把出厂键位冻在抄写那一刻，
 *    将来想改出厂值就永远改不动；
 * 4. **一键两义在提交处拦**（`findShortcutConflict`）——不做后写挤掉先写，也不自动让位。
 *
 * `0–9` 与 `Escape` 刻意留在表外：它们是家族与逃生口，可改的逃生口等于没有逃生口。
 */
import { describe, expect, it } from "vitest";

import { VOLUME_STEP } from "@/player/constants";
import {
  BRIGHTNESS_STEP,
  DEFAULT_SHORTCUTS,
  LONG_SEEK_SEC,
  RESERVED_SHORTCUT_KEYS,
  SHORTCUT_SLOTS,
  findShortcutConflict,
  isBindableToken,
  parseShortcutToken,
  resolveKeyAction,
  resolveShortcuts,
  sanitizeShortcuts,
  shortcutGlyph,
  shortcutKeyLabel,
  shortcutTokenOf,
  type ShortcutMap,
} from "@/player/keyboardActions";

function key(
  k: string,
  opts: { shift?: boolean; locked?: boolean; shortcuts?: Partial<ShortcutMap> } = {},
) {
  return resolveKeyAction({ key: k, shiftKey: opts.shift ?? false }, {
    seekStep: 10,
    locked: opts.locked ?? false,
    shortcuts: opts.shortcuts,
  });
}

describe('改键后的派发（X4）', () => {
  it('不传表 = 出厂映射；空表与满表默认值同样落回出厂', () => {
    expect(key("f")).toEqual({ kind: "fullscreen" });
    expect(key("f", { shortcuts: {} })).toEqual({ kind: "fullscreen" });
    expect(key("f", { shortcuts: { ...DEFAULT_SHORTCUTS } })).toEqual({ kind: "fullscreen" });
  });

  it("全屏改到 G：G 出动作，F 当场失效并把键还给浏览器", () => {
    const shortcuts = { fullscreen: "g" };
    expect(key("g", { shortcuts })).toEqual({ kind: "fullscreen" });
    expect(key("f", { shortcuts })).toBeNull();
  });

  it('大小写与 Shift 不参与改键判定（字母键本来就无视 Shift）', () => {
    const shortcuts = { fullscreen: "g" };
    expect(key("G", { shortcuts, shift: true })).toEqual({ kind: "fullscreen" });
  });

  it('改的是格子不是意图：seek 四档各改各的，互不牵连', () => {
    const shortcuts = { seekBack: "h" };
    expect(key("h", { shortcuts })).toEqual({ kind: "seek", delta: -10 });
    expect(key("ArrowLeft", { shortcuts })).toBeNull();
    // 正控制：没动的三格照旧
    expect(key("ArrowRight", { shortcuts })).toEqual({ kind: "seek", delta: 10 });
    expect(key("j", { shortcuts })).toEqual({ kind: "seek", delta: -LONG_SEEK_SEC });
    expect(key("l", { shortcuts })).toEqual({ kind: "seek", delta: LONG_SEEK_SEC });
  });

  it('方向键改走之后，Shift+↑/↓ 仍是亮度而不是音量（带修饰的先判）', () => {
    const shortcuts = { volumeUp: "pageup", volumeDown: "pagedown" };
    expect(key("ArrowUp", { shortcuts, shift: true })).toEqual({
      kind: "brightness",
      delta: BRIGHTNESS_STEP,
    });
    expect(key("ArrowDown", { shortcuts, shift: true })).toEqual({
      kind: "brightness",
      delta: -BRIGHTNESS_STEP,
    });
    // 正控制：音量档搬去新键，裸按方向键此时什么都不做（键还给浏览器）
    expect(key("PageUp", { shortcuts })).toEqual({ kind: "volume", delta: VOLUME_STEP });
    expect(key("ArrowUp", { shortcuts })).toBeNull();
  });

  it('非法或撞保留键的格子只让自己回落默认，不连累同表其它格子', () => {
    const shortcuts = { fullscreen: "escape", subtitle: "v", danmaku: "shift+d" };
    expect(key("v", { shortcuts })).toEqual({ kind: "subtitle" });
    expect(key("f", { shortcuts })).toEqual({ kind: "fullscreen" });
    expect(key("d", { shortcuts })).toEqual({ kind: "danmaku" });
    expect(key("Escape", { shortcuts })).toEqual({ kind: "escape" });
  });

  it('锁屏闸门跟着表走：解锁档改到 U 后，只有 U 与 Escape 能出锁屏', () => {
    const shortcuts = { lock: "u" };
    expect(key("u", { shortcuts, locked: true })).toEqual({ kind: "lock" });
    expect(key("k", { shortcuts, locked: true })).toBeNull();
    expect(key("f", { shortcuts, locked: true })).toBeNull();
    expect(key("Escape", { shortcuts, locked: true })).toEqual({ kind: "escape" });
  });

  it('数字键与未映射键的口径不因改键而变', () => {
    const shortcuts = { play: "p" };
    expect(key("5", { shortcuts })).toEqual({ kind: "percent", tenths: 5 });
    expect(key(" ", { shortcuts })).toBeNull();
    expect(key("p", { shortcuts })).toEqual({ kind: "play" });
    expect(key("Tab", { shortcuts })).toBeNull();
  });
});

describe('token 形状与读法', () => {
  it('捕获到的按键就是它本身的 token（Shift 不参与）', () => {
    expect(shortcutTokenOf({ key: "F" })).toBe("f");
    expect(shortcutTokenOf({ key: "ArrowLeft" })).toBe("arrowleft");
    expect(shortcutTokenOf({ key: " " })).toBe(" ");
  });

  it('Shift 前缀只认一次，多余空白与残缺形状判为不合法', () => {
    expect(parseShortcutToken("shift+arrowup")).toEqual({ key: "arrowup", shift: true });
    expect(parseShortcutToken(" Shift+ArrowUp ")).toEqual({ key: "arrowup", shift: true });
    expect(parseShortcutToken("shift+shift+a")).toBeNull();
    expect(parseShortcutToken("shift+")).toBeNull();
    expect(parseShortcutToken("")).toBeNull();
    expect(parseShortcutToken("a b")).toBeNull();
    expect(parseShortcutToken(42)).toBeNull();
    // 空格是一档合法键位（出厂的播放键），裁剪前就得认下来
    expect(parseShortcutToken(" ")).toEqual({ key: " ", shift: false });
  });

  it('界面读法只在一处：方向键成字形，字母成大写，Shift 提到前面', () => {
    expect(shortcutKeyLabel("arrowleft")).toBe("←");
    expect(shortcutKeyLabel(" ")).toBe("空格");
    expect(shortcutKeyLabel("j")).toBe("J");
    expect(shortcutGlyph("shift+arrowup")).toBe("Shift + ↑");
    expect(shortcutGlyph("shift+arrowup")).toContain(shortcutKeyLabel("arrowup"));
  });

  it('保留键清单覆盖逃生口与数字家族，带 Shift 的自定义一律不收', () => {
    expect(RESERVED_SHORTCUT_KEYS).toEqual(expect.arrayContaining(["escape", "tab", "enter", "f11", "9"]));
    for (const token of RESERVED_SHORTCUT_KEYS) expect(isBindableToken(token)).toBe(false);
    expect(isBindableToken("g")).toBe(true);
    expect(isBindableToken("shift+g")).toBe(false);
  });
});

describe('一键两义的拦截', () => {
  it('撞别的槽位即报出那一档，撞自己不报', () => {
    const map = resolveShortcuts();
    expect(findShortcutConflict(map, "fullscreen", "m")).toBe("mute");
    expect(findShortcutConflict(map, "fullscreen", "f")).toBeNull();
    expect(findShortcutConflict(map, "fullscreen", "z")).toBeNull();
  });

  it('带修饰与不带修饰是两个键位，不互相报撞', () => {
    const map = resolveShortcuts();
    // 出厂表本来就靠这条把音量与亮度分给同一个方向键
    expect(findShortcutConflict(map, "volumeUp", "shift+arrowleft")).toBeNull();
    // 正控制：形状完全相同才算撞车（裸 ↑ 已经在音量档上）
    expect(findShortcutConflict(map, "brightnessUp", "arrowup")).toBe("volumeUp");
    expect(findShortcutConflict(map, "volumeUp", " ArrowUp ")).toBeNull();
    expect(findShortcutConflict(map, "volumeDown", "ARROWUP")).toBe("volumeUp");
    expect(findShortcutConflict(map, "volumeUp", "shift+arrowup")).toBe("brightnessUp");
  });
});

describe('落库清洗（稀疏表）', () => {
  it('只留合法、非保留、且与出厂不同的格子', () => {
    expect(sanitizeShortcuts({ fullscreen: "g", subtitle: "s", lock: "escape", nope: "y" })).toEqual({
      fullscreen: "g",
    });
  });

  it('整表回到出厂 = 空对象（调用方据此删键，库里不留满表副本）', () => {
    expect(sanitizeShortcuts({ ...DEFAULT_SHORTCUTS })).toEqual({});
  });

  it('脏形状一律丢掉，不带进派发链', () => {
    for (const junk of [null, undefined, "nope", 7, [], {}]) {
      expect(sanitizeShortcuts(junk)).toEqual({});
    }
    expect(sanitizeShortcuts({ play: 1, mute: "shift+m" })).toEqual({});
  });

  it('满表槽位清洗后仍是满表反向：每一格改一颗都能单独留下来', () => {
    const rebound = Object.fromEntries(
      SHORTCUT_SLOTS.map((slot) => [slot, slot === "fullscreen" ? "g" : DEFAULT_SHORTCUTS[slot]]),
    ) as ShortcutMap;
    expect(sanitizeShortcuts(rebound)).toEqual({ fullscreen: "g" });
  });
});
