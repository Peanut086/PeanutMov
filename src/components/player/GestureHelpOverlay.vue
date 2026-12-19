<script setup lang="ts">
/**
 * OPT-10：手势帮助浮层
 *
 * 显示当前真正可用的手势与快捷键，手动关闭。卡片/压暗/显隐都在
 * player-chrome.css 的 ⑦ `.pl-help` 上，由 `.pl-shell[data-help="1"]` 驱动。
 * 触发入口有两个，弹出策略不同（见 `player/gestureHelpPolicy`）：
 * - 暂停时长按帮助阈值自动呼出：同一会话内最多 1 次，之后进入冷却
 * - 「更多 → 手势说明」：用户主动行为，始终可弹
 * 与 GestureGuide 的区别：GestureGuide 首次进入自动显示，5 秒后自动消失。
 * 键盘档只列 PlayerView `onKeydown` 里真实接住的键，其余等键盘统一接线后补。
 *
 * P-H（快捷键/手势对账）：这张卡是**承诺**，写错的数比不写更坏——用户按了发现不是那回事，
 * 整张卡的可信度一起塌。所以卡上每个数都从主人取：长按倍速与拖动上限是设置项（宿主注入实时值，
 * 本卡不另设缺省，免得又造一份会过期的兜底表），长按阈值与滚轮步长、J/L 跳距是常量（直接 import）。
 * 滚轮从「键盘」组挪进「手势」组：它不是键，用 `<kbd>` 标它等于教错一次操作。
 *
 * X4 起键位可改，键盘那一组因此不能再抄字面键名——抄了就成了第二份真值，用户改了键，
 * 卡上还在教旧键。行现在从 `resolveShortcuts(props.shortcuts)` 现算：一行说一件事
 * （`kinds` 对上 `KeyAction` 的档位），一行念哪几个键位（`slots` 对上 `SHORTCUT_SLOTS`），
 * 两个集合都由 `tests/arch/gestureHelpParity.spec.ts` 钉住，漏一行当场红。
 * 只有 `0–9` 与 `Esc` 是写死的：它们不入键位表（前者是十格家族，后者是唯一逃生口）。
 *
 * 卡体是「头 + 可滚行区 + 脚」三段：竖屏 390×844 整卡不滚，横屏 390 高必然要滚，
 * 但滚动只收在 `.pl-help__body` 里，标题与「关闭」始终留在卡上（组件挂在壳层，
 * 不受竖屏 219px 画面带的高度限制）。
 */
import { computed } from "vue";

import {
  LONG_SEEK_SEC,
  WHEEL_VOLUME_STEP,
  parseShortcutToken,
  resolveShortcuts,
  shortcutKeyLabel,
  type KeyAction,
  type ShortcutMap,
  type ShortcutSlot,
} from "@/player/keyboardActions";
import { GESTURE_HELP_LONG_PRESS_MS } from "@/shared/constants";

const props = defineProps<{
  visible: boolean;
  /** 长按画面拿到的临时倍速档（`settings.player.longPressRate`，设置页可改） */
  longPressRate: number;
  /** 水平满屏拖动映射的最长秒数（`settings.gesture.seekMaxSec`，设置页可改） */
  seekMaxSec: number;
  /** G-A09：捏合切画幅是否开着；关着就整行不出现（无数据 = 无入口） */
  pinchEnabled: boolean;
  /** X4 自定义键位（稀疏）；缺格用出厂表，本卡不自己抄一份默认值 */
  shortcuts?: Partial<ShortcutMap> | null;
}>();

const emit = defineEmits<{
  (e: "close"): void;
}>();

/** 帮助阈值以「秒」念：常量是毫秒，卡上写 3000 毫秒没人读得懂 */
const helpHoldSec = GESTURE_HELP_LONG_PRESS_MS / 1000;

type KeyActionKind = KeyAction["kind"];

/**
 * 键盘组的行定义：`kinds` 是这行覆盖的派发动作，`slots` 是这行要念的键位档。
 * 一行两档的（`← →`）都是「同一件事的两个方向」，合成一行才念得顺；
 * `help` 与 `escape` 共用一行是本卡一直以来的写法（`?` 开本卡、`Esc` 关本卡/退全屏）。
 */
const KEYBOARD_ROWS: ReadonlyArray<{
  label: string;
  kinds: KeyActionKind[];
  slots?: ShortcutSlot[];
  fixed?: string;
}> = [
  { label: "播放 / 暂停", kinds: ["play"], slots: ["play"] },
  { label: "快退 / 快进", kinds: ["seek"], slots: ["seekBack", "seekForward"] },
  { label: `大步进退（${LONG_SEEK_SEC}s）`, kinds: ["seek"], slots: ["longSeekBack", "longSeekForward"] },
  { label: "音量 − / +", kinds: ["volume"], slots: ["volumeDown", "volumeUp"] },
  { label: "亮度 − / +", kinds: ["brightness"], slots: ["brightnessDown", "brightnessUp"] },
  { label: "静音 / 还原", kinds: ["mute"], slots: ["mute"] },
  { label: "逐帧", kinds: ["frame"], slots: ["frameBack", "frameForward"] },
  { label: "跳到百分比", kinds: ["percent"], fixed: "0 – 9" },
  { label: "全屏", kinds: ["fullscreen"], slots: ["fullscreen"] },
  { label: "字幕", kinds: ["subtitle"], slots: ["subtitle"] },
  { label: "弹幕", kinds: ["danmaku"], slots: ["danmaku"] },
  { label: "选集面板", kinds: ["drawer"], slots: ["drawer"] },
  { label: "锁定屏幕", kinds: ["lock"], slots: ["lock"] },
  { label: "本帮助 / 关闭", kinds: ["help", "escape"], slots: ["help"], fixed: "Esc" },
];

/**
 * 一行的键位文案。整行都带 Shift 时把修饰符提到前面只念一次——出厂的亮度行
 * 就是 `Shift + ↓ ↑`，逐格念会变成 `Shift + ↓ Shift + ↑`；改键后一行里只有部分带
 * Shift 时逐格标，不然「按 ↓ 是亮度」这种假话就上了卡。
 */
function keysOf(row: (typeof KEYBOARD_ROWS)[number], map: ShortcutMap): string {
  const parts = (row.slots ?? []).map((slot) => ({
    token: map[slot],
    shift: parseShortcutToken(map[slot])?.shift === true,
  }));
  const allShift = parts.length > 0 && parts.every((part) => part.shift);
  const body = parts
    .map((part) => (part.shift && !allShift ? `Shift + ${shortcutKeyLabel(part.token)}` : shortcutKeyLabel(part.token)))
    .join(" ");
  return [allShift ? `Shift + ${body}` : body, row.fixed].filter(Boolean).join(" ");
}

const keyboardRows = computed(() => {
  const map = resolveShortcuts(props.shortcuts);
  return KEYBOARD_ROWS.map((row) => ({ label: row.label, keys: keysOf(row, map) }));
});

function onClose(): void {
  emit("close");
}
</script>

<template>
  <Transition name="pl-help">
    <div
      v-if="visible"
      class="pl-help"
      role="dialog"
      aria-label="手势帮助"
      @click.stop="onClose"
    >
      <div class="pl-help__card" @click.stop>
        <div class="pl-help__head">
          <h2>手势与快捷键</h2>
          <button
            class="pl-help__close"
            type="button"
            aria-label="关闭"
            @click="onClose"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div class="pl-help__body">
          <div class="pl-help__group">
            <p class="pl-help__group-title">手势</p>
            <div class="pl-help__list">
              <div>
                <span>单击画面</span>
                <b>显示 / 隐藏控制条</b>
              </div>
              <div>
                <span>双击画面</span>
                <b>播放 / 暂停</b>
              </div>
              <div>
                <span>水平拖动</span>
                <b>快退 / 快进（最长 {{ seekMaxSec }}s）</b>
              </div>
              <div>
                <span>垂直拖动</span>
                <b>左亮度 · 右音量</b>
              </div>
              <div v-if="pinchEnabled">
                <span>双指张合</span>
                <b>切换画幅</b>
              </div>
              <div>
                <span>长按画面</span>
                <b>{{ longPressRate }}x 临时倍速</b>
              </div>
              <div>
                <span>画面上的滚轮</span>
                <b>音量 ±{{ WHEEL_VOLUME_STEP }}（锁屏与小窗不接）</b>
              </div>
              <div>
                <span>暂停时长按 {{ helpHoldSec }} 秒</span>
                <b>呼出本帮助</b>
              </div>
            </div>
          </div>

          <div class="pl-help__group">
            <p class="pl-help__group-title">键盘</p>
            <div class="pl-help__list">
              <div v-for="row in keyboardRows" :key="row.label">
                <span>{{ row.label }}</span>
                <kbd>{{ row.keys }}</kbd>
              </div>
            </div>
          </div>
        </div>

        <div class="pl-err__acts">
          <button class="pl-cta pl-cta--ghost" type="button" @click="onClose">
            关闭
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
