/**
 * 播放页键盘映射（设计规范 ⑨，与原型 keydown 分支一一对应）
 *
 * 独立成模块而不是写在 `PlayerView` 里：这张表有 14 档按键 + Shift 组合 +
 * 数字键 + 锁屏闸门四条分支，只有纯函数才能被单测逐档覆盖；`PlayerView` 只负责
 * 把动作落到真实的播放控制上。
 *
 * X4 之后键位不再是硬编码：`DEFAULT_SHORTCUTS` 是出厂表，用户表以稀疏形式叠在上面
 * （`resolveShortcuts`），本模块因此同时是「识别层」和「键位真值所在」。派发链只认这张表，
 * 所以改键不需要动任何界面；`percent`（`0–9`）与 `escape` 刻意留在表外，见 `SHORTCUT_SLOTS`。
 */

import { VOLUME_STEP } from "./constants";

/** 亮度键步进：与音量同档（原型 `Shift+↑/↓` 各 5） */
export const BRIGHTNESS_STEP = 5;

/** 帧步进：24fps 的一帧（原型 `,` / `.`） */
export const FRAME_STEP_SEC = 1 / 24;

/** `J` / `L` 的固定跳距（原型写死 10s）；方向键仍走用户设置的 `seekStepSec` */
export const LONG_SEEK_SEC = 10;

/** 滚轮一格对应的音量增减（原型 `wheel` 分支） */
export const WHEEL_VOLUME_STEP = 4;

export type KeyAction =
  | { kind: "play" }
  | { kind: "seek"; delta: number }
  | { kind: "volume"; delta: number }
  | { kind: "brightness"; delta: number }
  | { kind: "mute" }
  | { kind: "frame"; delta: number }
  | { kind: "percent"; tenths: number }
  | { kind: "fullscreen" }
  | { kind: "subtitle" }
  | { kind: "danmaku" }
  | { kind: "drawer" }
  | { kind: "lock" }
  | { kind: "help" }
  | { kind: "escape" };

/* ---------- 可改键位表（X4） ---------- */

/**
 * 一档可绑定的键位意图。
 *
 * 拆到「方向」而不是 `KeyAction` 那一档：`seek` 在出厂表里由 `← →` 与 `J / L` 四个键位共同承担，
 * 用户要改的是具体某个键，不是「快退快进」这件事。`percent`（`0–9`）与 `escape` 不入表——
 * 前者是「键位即档位」的十格家族（5 就是五成处），后者是锁屏与全屏的唯一逃生口，
 * 可改的逃生口等于没有逃生口。
 */
export const SHORTCUT_SLOTS = [
  "play",
  "seekBack",
  "seekForward",
  "longSeekBack",
  "longSeekForward",
  "volumeUp",
  "volumeDown",
  "brightnessUp",
  "brightnessDown",
  "mute",
  "frameBack",
  "frameForward",
  "fullscreen",
  "subtitle",
  "danmaku",
  "drawer",
  "lock",
  "help",
] as const;

export type ShortcutSlot = (typeof SHORTCUT_SLOTS)[number];
/** 一档一个 token：`"k"` 或 `"shift+arrowup"`（键名一律小写，即 `KeyboardEvent.key` 的小写形） */
export type ShortcutMap = Record<ShortcutSlot, string>;

/** 出厂映射：与拆表前那条 switch 逐档等价，是「重置」的目标，也是界面念键位的底 */
export const DEFAULT_SHORTCUTS: ShortcutMap = {
  play: " ",
  seekBack: "arrowleft",
  seekForward: "arrowright",
  longSeekBack: "j",
  longSeekForward: "l",
  volumeUp: "arrowup",
  volumeDown: "arrowdown",
  brightnessUp: "shift+arrowup",
  brightnessDown: "shift+arrowdown",
  mute: "m",
  frameBack: ",",
  frameForward: ".",
  fullscreen: "f",
  subtitle: "s",
  danmaku: "d",
  drawer: "e",
  lock: "k",
  help: "?",
};

const SHIFT_PREFIX = "shift+";

/**
 * 不许绑的键（X4）。
 *
 * `escape / tab / enter / backspace` 是浏览器与无障碍的既有出口（退全屏、走焦点、激活按钮、后退），
 * 播放器抢过来等于把用户关在页面里；修饰键本身与 `F1–F12` 归浏览器/系统；`0–9` 是百分比家族。
 */
export const RESERVED_SHORTCUT_KEYS: readonly string[] = [
  "escape",
  "tab",
  "enter",
  "backspace",
  "shift",
  "control",
  "alt",
  "meta",
  "capslock",
  ...["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"],
  ..."0123456789",
];

/** 一次按键该记成哪个 token：捕获新绑定时用（Shift 不参与，按下的就是这个键） */
export function shortcutTokenOf(ev: Pick<KeyboardEvent, "key">): string {
  return ev.key.toLowerCase();
}

/** 解析 token；非法形状（空、带多余 `+`、含空白、超长）返回 `null`，调用方按「不认」处理 */
export function parseShortcutToken(token: unknown): { key: string; shift: boolean } | null {
  if (typeof token !== "string") return null;
  // 空格本身就是一档键位（出厂的播放键），可它一 `trim` 就没了，得在裁剪前先认下来
  if (token === " ") return { key: " ", shift: false };
  const raw = token.trim().toLowerCase();
  const shift = raw.startsWith(SHIFT_PREFIX);
  const key = shift ? raw.slice(SHIFT_PREFIX.length) : raw;
  if (key === "" || key.includes("+") || /\s/.test(key) || key.length > 14) return null;
  return { key, shift };
}

/** 这个 token 能不能拿来绑（合法形状 + 不撞保留键） */
export function isBindableToken(token: unknown): boolean {
  const parsed = parseShortcutToken(token);
  return parsed !== null && !parsed.shift && !RESERVED_SHORTCUT_KEYS.includes(parsed.key);
}

/** 少数键有公认字形，界面上念「arrowleft」没人认得 */
const SHORTCUT_GLYPHS: Record<string, string> = {
  " ": "空格",
  arrowleft: "←",
  arrowright: "→",
  arrowup: "↑",
  arrowdown: "↓",
};

/** 键名那一截的读法（不含 Shift）：整行同修饰符时由调用方自己提到前面 */
export function shortcutKeyLabel(token: string): string {
  const parsed = parseShortcutToken(token);
  if (!parsed) return token;
  return SHORTCUT_GLYPHS[parsed.key] ?? parsed.key.toUpperCase();
}

/** 一个 token 的完整读法，如 `Shift + ↑`：帮助卡与设置页都从这一处念键名 */
export function shortcutGlyph(token: string): string {
  const parsed = parseShortcutToken(token);
  if (!parsed) return token;
  const glyph = shortcutKeyLabel(token);
  return parsed.shift ? `Shift + ${glyph}` : glyph;
}

/**
 * 键位表里与 `token` 撞车的另一档（一键两义）。
 *
 * 只认「同一个 token」这一种冲突：`shift+arrowup` 与 `arrowup` 不算撞车——出厂表本来就这么摆
 * （不按 Shift 是音量、按住 Shift 是亮度），判定靠的是「要求 Shift 的先判」这条顺序。
 */
export function findShortcutConflict(
  map: Partial<ShortcutMap>,
  slot: ShortcutSlot,
  token: string,
): ShortcutSlot | null {
  const normalized = token.trim().toLowerCase();
  for (const other of SHORTCUT_SLOTS) {
    if (other === slot) continue;
    if (map[other] !== undefined && map[other] === normalized) return other;
  }
  return null;
}

/** 稀疏自定义表 → 完整表：非法或撞保留键的格子回落默认，绝不带进派发链 */
export function resolveShortcuts(custom?: Partial<ShortcutMap> | null): ShortcutMap {
  const map: ShortcutMap = { ...DEFAULT_SHORTCUTS };
  if (!custom) return map;
  for (const slot of SHORTCUT_SLOTS) {
    const token = custom[slot];
    if (typeof token === "string" && isBindableToken(token)) map[slot] = token.toLowerCase();
  }
  return map;
}

/**
 * 落库前的清洗（X4）：只留「合法、非保留、且与默认不同」的那些格。
 *
 * 与默认不同这一刀让设置库里绝大多数用户是「没有这一格」，而不是抄了一份出厂表的副本——
 * 将来改出厂值时不会被旧副本冻住。整表回到默认即返回空对象，调用方据此删键。
 */
export function sanitizeShortcuts(input: unknown): Partial<ShortcutMap> {
  if (typeof input !== "object" || input === null) return {};
  const source = input as Record<string, unknown>;
  const out: Partial<ShortcutMap> = {};
  for (const slot of SHORTCUT_SLOTS) {
    const token = source[slot];
    if (typeof token !== "string") continue;
    const normalized = token.trim().toLowerCase();
    if (!isBindableToken(normalized) || DEFAULT_SHORTCUTS[slot] === normalized) continue;
    out[slot] = normalized;
  }
  return out;
}

/** 键位表 → 匹配用的绑定序列：要求 Shift 的排在前面（派发时的第一趟） */
function shortcutBindings(map: ShortcutMap): ShortcutBinding[] {
  const bindings: ShortcutBinding[] = [];
  for (const slot of SHORTCUT_SLOTS) {
    const parsed = parseShortcutToken(map[slot]);
    if (parsed) bindings.push({ slot, key: parsed.key, shift: parsed.shift });
  }
  return bindings;
}

type ShortcutBinding = { slot: ShortcutSlot; key: string; shift: boolean };

function matches(binding: { key: string; shift: boolean }, pressed: string, shiftKey: boolean): boolean {
  return binding.key === pressed && (!binding.shift || shiftKey);
}

const SLOT_ACTION: Record<ShortcutSlot, (o: { seekStep: number }) => KeyAction> = {
  play: () => ({ kind: "play" }),
  seekBack: (o) => ({ kind: "seek", delta: -o.seekStep }),
  seekForward: (o) => ({ kind: "seek", delta: o.seekStep }),
  longSeekBack: () => ({ kind: "seek", delta: -LONG_SEEK_SEC }),
  longSeekForward: () => ({ kind: "seek", delta: LONG_SEEK_SEC }),
  volumeUp: () => ({ kind: "volume", delta: VOLUME_STEP }),
  volumeDown: () => ({ kind: "volume", delta: -VOLUME_STEP }),
  brightnessUp: () => ({ kind: "brightness", delta: BRIGHTNESS_STEP }),
  brightnessDown: () => ({ kind: "brightness", delta: -BRIGHTNESS_STEP }),
  mute: () => ({ kind: "mute" }),
  frameBack: () => ({ kind: "frame", delta: -FRAME_STEP_SEC }),
  frameForward: () => ({ kind: "frame", delta: FRAME_STEP_SEC }),
  fullscreen: () => ({ kind: "fullscreen" }),
  subtitle: () => ({ kind: "subtitle" }),
  danmaku: () => ({ kind: "danmaku" }),
  drawer: () => ({ kind: "drawer" }),
  lock: () => ({ kind: "lock" }),
  help: () => ({ kind: "help" }),
};

/**
 * 把一次 keydown 解析成播放动作。
 *
 * 闸门顺序即契约：`Escape` 永远先返回（锁屏时它是逃生口）→ 锁屏只放行「解锁那一档」当前绑的键，
 * 其余按键全部让位 → 要求 Shift 的绑定先判 → 数字键 → 余下按不区分 Shift 匹配。
 * 未命中返回 `null`，调用方不应 `preventDefault`，把键还给浏览器与无障碍。
 *
 * @param opts.seekStep 方向键步长（秒），来自用户设置
 * @param opts.locked   屏幕锁是否生效
 * @param opts.shortcuts X4 自定义键位（稀疏，缺格取默认表）；不传即出厂映射
 */
export function resolveKeyAction(
  ev: Pick<KeyboardEvent, "key" | "shiftKey">,
  opts: { seekStep: number; locked: boolean; shortcuts?: Partial<ShortcutMap> | null },
): KeyAction | null {
  if (ev.key === "Escape") return { kind: "escape" };
  const map = resolveShortcuts(opts.shortcuts);
  const pressed = ev.key.toLowerCase();
  if (opts.locked) {
    // 锁屏时键盘只留两个出口：Escape（上面已返回）与解锁那一档（默认 `K`）。
    // 控制条此时已收起，画面上那枚解锁键是鼠标/触屏的唯一出路，键盘不该无路可走；
    // 改过键位后「旧键能不能解锁」必须跟着表走，否则用户会把解锁键锁死在屏幕里。
    const lock = parseShortcutToken(map.lock);
    return lock !== null && matches(lock, pressed, ev.shiftKey) ? { kind: "lock" } : null;
  }

  const bindings = shortcutBindings(map);
  // 第一趟只认「要求 Shift」的绑定（出厂表里是亮度两档）：默认 `Shift+↑` 是亮度而不是音量，
  // 这一趟挪到数字键之后，改键前后的行为就变了
  for (const binding of bindings) {
    if (binding.shift && matches(binding, pressed, ev.shiftKey)) return SLOT_ACTION[binding.slot](opts);
  }

  if (/^[0-9]$/.test(ev.key)) {
    return { kind: "percent", tenths: Number(ev.key) };
  }

  // 第二趟是不带修饰的绑定：字母键历史上就忽略 Shift（`Shift+F` 仍是全屏），这里不改口径
  for (const binding of bindings) {
    if (!binding.shift && binding.key === pressed) return SLOT_ACTION[binding.slot](opts);
  }

  return null;
}
