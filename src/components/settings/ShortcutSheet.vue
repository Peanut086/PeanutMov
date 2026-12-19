<script setup lang="ts">
/**
 * 播放页快捷键编辑（X4）
 *
 * 一键一档，改的是「哪颗键干这件事」，不是「这件事还存在」：18 档都能换键，`0–9` 与 `Esc`
 * 固定在表外（前者是十格家族，后者是锁屏的唯一逃生口），所以这里也拿不到它们。
 *
 * 三条界面上的硬规矩，都源于「这页说的话必须和按下去的结果一致」：
 * 1. **捕获而不是输入**——让用户敲键，而不是打字。文本框里的 `Shift + A` 要不要认、
 *    大小写怎么算、`空格` 怎么打，全是二义；按下就是 `KeyboardEvent.key`，一步到位。
 * 2. **提交时拦冲突与保留键**（一键两义）——不做「后写的挤掉先写的」，那会让用户以为
 *    两档都还在；也不做自动让位，凭空改了他没碰过的档。当场说清撞在哪一档。
 * 3. **念键位用同一套字形**（`shortcutGlyph`）——设置页写 `←`、帮助卡写 `ArrowLeft`
 *    就是两张嘴说同一件事。
 *
 * 只做 Web/桌面：手机与平板没有物理键盘，入口在设置页由 `isWeb()` 闸门收起（不是隐藏后
 * 还能搜到），本组件自己不做平台判断，免得闸门出现两处。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import {
  DEFAULT_SHORTCUTS,
  LONG_SEEK_SEC,
  RESERVED_SHORTCUT_KEYS,
  SHORTCUT_SLOTS,
  findShortcutConflict,
  isBindableToken,
  resolveShortcuts,
  shortcutGlyph,
  shortcutTokenOf,
  type ShortcutMap,
  type ShortcutSlot,
} from '@/player/keyboardActions';

const props = defineProps<{
  modelValue: boolean;
  /** 库里的稀疏表（只存改过的那几格）；整表由 `resolveShortcuts` 现算 */
  custom?: Partial<ShortcutMap> | null;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  /** 一次改动的全表（含未改动的格子）：落库时由 `sanitizeShortcuts` 收成稀疏表 */
  (e: 'save', map: ShortcutMap): void;
}>();

/** 档位的界面名。顺序即 `SHORTCUT_SLOTS`，一档一行，缺一个守卫就红 */
const SLOT_LABELS: Record<ShortcutSlot, string> = {
  play: '播放 / 暂停',
  seekBack: '快退',
  seekForward: '快进',
  longSeekBack: `大步退（${LONG_SEEK_SEC}s）`,
  longSeekForward: `大步进（${LONG_SEEK_SEC}s）`,
  volumeUp: '音量 +',
  volumeDown: '音量 −',
  brightnessUp: '亮度 +',
  brightnessDown: '亮度 −',
  mute: '静音 / 还原',
  frameBack: '上一帧',
  frameForward: '下一帧',
  fullscreen: '全屏',
  subtitle: '字幕',
  danmaku: '弹幕',
  drawer: '选集面板',
  lock: '锁定屏幕',
  help: '手势说明',
};

const map = computed<ShortcutMap>(() => resolveShortcuts(props.custom));
const capturing = ref<ShortcutSlot | null>(null);
const message = ref<string | null>(null);

/** 改过的档数：界面上说「已自定义 N 项」，比让用户逐格对照出厂值便宜 */
const changedCount = computed(
  () => SHORTCUT_SLOTS.filter((slot) => map.value[slot] !== DEFAULT_SHORTCUTS[slot]).length,
);

function startCapture(slot: ShortcutSlot): void {
  message.value = null;
  capturing.value = slot;
}

function stopCapture(): void {
  capturing.value = null;
}

function onCaptureKey(ev: KeyboardEvent): void {
  const slot = capturing.value;
  if (!slot) return;
  // 捕获期间这颗键属于设置页，不属于滚动与焦点导航
  ev.preventDefault();
  ev.stopPropagation();
  if (ev.key === 'Escape') {
    stopCapture();
    return;
  }
  // 捕获只记「按下的那颗键」，Shift 不参与：字母键本来就无视 Shift，
  // 允许 `shift+x` 等于给同一颗键造两种含义，冲突判定也会跟着含糊
  const token = shortcutTokenOf(ev);
  if (token === map.value[slot]) {
    stopCapture();
    return;
  }
  if (RESERVED_SHORTCUT_KEYS.includes(token)) {
    message.value = `「${shortcutGlyph(token)}」由浏览器或系统保留（导航/百分比/逃生口），不能绑定`;
    return;
  }
  if (!isBindableToken(token)) {
    message.value = '这类键（修饰键、媒体键、不可见键）暂不支持，请用字母、符号或方向键';
    return;
  }
  const clash = findShortcutConflict(map.value, slot, token);
  if (clash) {
    message.value = `「${shortcutGlyph(token)}」已经绑在「${SLOT_LABELS[clash]}」上，先改掉那一档`;
    return;
  }
  emit('save', { ...map.value, [slot]: token });
  // 换键成功即撤回上一句报错：那句「撞在静音上」已经不再是要紧话了
  message.value = null;
  stopCapture();
}

function reset(): void {
  emit('save', { ...DEFAULT_SHORTCUTS });
  message.value = null;
  stopCapture();
}

function onClose(v: boolean): void {
  emit('update:modelValue', v);
  if (!v) stopCapture();
}

// 监听与捕获状态成对：开着捕获不撤窗口监听，离开这页后随便按颗键就会改设置
watch(
  () => capturing.value !== null,
  (active) => {
    if (active) window.addEventListener('keydown', onCaptureKey, true);
    else window.removeEventListener('keydown', onCaptureKey, true);
  },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onCaptureKey, true);
  capturing.value = null;
});
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="播放页快捷键"
    @update:model-value="onClose"
  >
    <p v-if="message" class="shortcut-msg" role="alert">{{ message }}</p>
    <p v-else class="shortcut-summary">
      {{ changedCount === 0 ? '当前全部为出厂键位' : `已自定义 ${changedCount} 项` }}
    </p>

    <ul class="shortcut-list">
      <li v-for="slot in SHORTCUT_SLOTS" :key="slot">
        <button
          class="shortcut-item"
          :class="{ 'shortcut-item--capturing': capturing === slot }"
          type="button"
          :aria-label="`${SLOT_LABELS[slot]}，当前 ${shortcutGlyph(map[slot])}，点按后敲新键`"
          @click="startCapture(slot)"
        >
          <span class="shortcut-item__label">{{ SLOT_LABELS[slot] }}</span>
          <span class="shortcut-item__key">
            <template v-if="capturing === slot">按下新键…（Esc 取消）</template>
            <template v-else>{{ shortcutGlyph(map[slot]) }}</template>
          </span>
        </button>
      </li>
    </ul>

    <p class="shortcut-hint">
      数字键 <b>0–9</b> 跳百分比、<b>Esc</b> 退出全屏与解锁，这两类固定不可改。
      改完立即生效，播放页的「手势说明」会跟着念新键位。
    </p>
    <div class="shortcut-acts">
      <button class="btn btn--sm btn--ghost" type="button" :disabled="changedCount === 0" @click="reset">
        恢复出厂键位
      </button>
    </div>
  </BottomSheet>
</template>

<style scoped>
.shortcut-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.shortcut-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  text-align: left;
  background-color: transparent;
  border-bottom: 1px solid var(--color-divider);
  transition: var(--transition-color);
}

.shortcut-item:last-child {
  border-bottom: none;
}

.shortcut-item:active {
  background-color: var(--color-bg-pressed);
}

.shortcut-item--capturing {
  background-color: var(--color-brand-soft);
}

.shortcut-item__label {
  font: var(--font-weight-medium) 13.5px / 1.4 var(--font-family-base);
  color: var(--color-text-primary);
}

.shortcut-item__key {
  flex: 0 0 auto;
  font: var(--font-weight-medium) 12.5px / 1.4 var(--font-family-mono);
  color: var(--color-text-secondary);
}

.shortcut-item--capturing .shortcut-item__key {
  color: var(--color-brand-text);
}

.shortcut-msg {
  margin: 0 0 var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-danger-border);
  border-radius: var(--radius-sm);
  background-color: var(--color-danger-soft);
  font: var(--font-weight-regular) 12px / 1.5 var(--font-family-base);
  color: var(--color-danger);
}

.shortcut-summary {
  margin: 0 0 var(--space-2);
  font: var(--font-weight-regular) 12px / 1.5 var(--font-family-base);
  color: var(--color-text-tertiary);
}

.shortcut-hint {
  margin: var(--space-3) 0 0;
  font: var(--font-weight-regular) 11.5px / 1.6 var(--font-family-base);
  color: var(--color-text-tertiary);
}

.shortcut-hint b {
  font-family: var(--font-family-mono);
  color: var(--color-text-secondary);
}

.shortcut-acts {
  display: flex;
  justify-content: flex-end;
  margin-top: var(--space-3);
}
</style>
