<script setup lang="ts">
/**
 * 睡眠定时面板（B3）
 *
 * 分钟档按真实时间走（暂停也照算），另给一档「播完本集」——
 * 追剧睡前最常用的其实不是掐分钟，而是「这集看完就睡」。
 */
import { computed, ref } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import UiNumberField from '@/components/ui/UiNumberField.vue';
import { SLEEP_TIMER_MAX_MINUTES, SLEEP_TIMER_MINUTES, type SleepTimerChoice } from '@/composables/useSleepTimer';

const props = defineProps<{
  modelValue: boolean;
  choice: SleepTimerChoice | null;
  /** 剩余秒数，用于在分钟档上显示倒计时 */
  remainingSec: number;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'minutes', minutes: number): void;
  (e: 'finishEpisode'): void;
  (e: 'cancel'): void;
}>();

function close(): void {
  emit('update:modelValue', false);
}

function remainingText(minutes: number): string {
  if (props.choice !== minutes || props.remainingSec <= 0) return '';
  const m = Math.floor(props.remainingSec / 60);
  const s = props.remainingSec % 60;
  return `剩余 ${m}:${String(s).padStart(2, '0')}`;
}

/*
 * B3：预设档（15/30/45/60/90）之外给一个自由时长。不新立口径——仍走 emit('minutes')
 * 交给 useSleepTimer.setMinutes，一个参数一个主人；这里只负责取值与钳制。
 */
const customMinutes = ref<number | null>(null);
const customValid = computed(
  () => typeof customMinutes.value === 'number' && customMinutes.value >= 1,
);

function applyCustom(): void {
  if (!customValid.value) return;
  emit('minutes', customMinutes.value as number);
  close();
}
</script>

<template>
  <BottomSheet :model-value="modelValue" title="睡眠定时" @update:model-value="emit('update:modelValue', $event)">
    <p class="sleep-desc">到点自动暂停。分钟档按真实时间计算，暂停中也继续走。</p>

    <div class="sleep-grid">
      <button
        v-for="minutes in SLEEP_TIMER_MINUTES"
        :key="minutes"
        class="sleep-chip"
        :class="{ 'sleep-chip--active': choice === minutes }"
        type="button"
        @click="emit('minutes', minutes); close()"
      >
        <span class="sleep-chip__value">{{ minutes }}</span>
        <span class="sleep-chip__unit">分钟</span>
        <span v-if="remainingText(minutes)" class="sleep-chip__left">{{ remainingText(minutes) }}</span>
      </button>

      <button
        class="sleep-chip sleep-chip--wide"
        :class="{ 'sleep-chip--active': choice === 'episode' }"
        type="button"
        @click="emit('finishEpisode'); close()"
      >
        <span class="sleep-chip__value">播完本集</span>
        <span class="sleep-chip__unit">本集结束后停止，不再连播</span>
      </button>
    </div>

    <div class="sleep-custom">
      <div class="sleep-custom__head">
        <span class="sleep-custom__label">自定义时长</span>
        <span class="sleep-custom__hint">1–{{ SLEEP_TIMER_MAX_MINUTES }} 分钟任意设定</span>
      </div>
      <div class="sleep-custom__row">
        <UiNumberField
          v-model="customMinutes"
          :min="1"
          :max="SLEEP_TIMER_MAX_MINUTES"
          :step="1"
          unit="分钟"
          label="自定义睡眠时长（分钟）"
          data-test="sleep-custom-field"
        />
        <button
          class="btn btn--primary btn--sm sleep-custom__apply"
          type="button"
          :disabled="!customValid"
          data-test="sleep-custom-apply"
          @click="applyCustom"
        >
          定时
        </button>
      </div>
    </div>

    <template #footer>
      <button class="btn btn--ghost btn--md sleep-off" type="button" :disabled="choice === null" @click="emit('cancel'); close()">
        关闭定时
      </button>
    </template>
  </BottomSheet>
</template>

<style scoped>
.sleep-desc {
  padding-bottom: var(--space-4);
  color: var(--color-text-secondary);
  font: var(--text-label);
}

.sleep-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-2);
}

.sleep-chip {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-height: 76px;
  padding: var(--space-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
  transition: border-color var(--duration-base) var(--ease-standard),
    background-color var(--duration-base) var(--ease-standard),
    transform var(--duration-fast) var(--ease-standard);
}

.sleep-chip:active {
  transform: scale(0.96);
}

.sleep-chip--wide {
  grid-column: span 3;
  min-height: 64px;
}

.sleep-chip--active {
  border-color: var(--color-brand);
  background-color: color-mix(in srgb, var(--color-brand) 16%, transparent);
}

.sleep-chip__value {
  font: var(--text-title-3);
}

.sleep-chip--active .sleep-chip__value {
  color: var(--color-brand-text);
}

.sleep-chip__unit {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.sleep-chip__left {
  color: var(--color-brand-text);
  font: var(--text-caption);
  font-variant-numeric: tabular-nums;
}

.sleep-off {
  width: 100%;
}

.sleep-custom {
  margin-top: var(--space-4);
  padding-top: var(--space-4);
  border-top: 1px solid var(--color-border);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sleep-custom__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.sleep-custom__label {
  font: var(--text-body);
  font-weight: var(--font-weight-medium);
  color: var(--color-text-primary);
}

.sleep-custom__hint {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.sleep-custom__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.sleep-custom__apply {
  flex: 0 0 auto;
}

@media (prefers-reduced-motion: reduce) {
  .sleep-chip {
    transition: none;
  }

  .sleep-chip:active {
    transform: none;
  }
}
</style>