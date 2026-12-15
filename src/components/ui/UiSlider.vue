<script setup lang="ts">
/**
 * 通用滑条（UiSlider）
 *
 * reka-ui Slider 原语 + 设计令牌样式：补齐原生 input[type=range] 缺的键盘无障碍、
 * 双滑块与统一按压态。modelValue 传 number 为单滑块、传 number[] 为多滑块（不交叉）。
 * tone='player' 走播放器暗色孤岛叠色令牌，tone='app' 走应用语义令牌。
 */
import { computed } from 'vue';
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui';

import { useHaptic } from '@/composables/useHaptic';

type UiSliderValue = number | number[];

const props = withDefaults(
  defineProps<{
    modelValue: UiSliderValue;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    orientation?: 'horizontal' | 'vertical';
    /** 无障碍标签（无可见文字时必须提供；多滑块时给第 i 个用 labels[i]，缺省回落 label） */
    label?: string;
    labels?: string[];
    /** 配色档：应用主题 / 播放器暗色孤岛 */
    tone?: 'app' | 'player';
  }>(),
  { min: 0, max: 100, step: 1, disabled: false, orientation: 'horizontal', label: '', labels: undefined, tone: 'app' },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: UiSliderValue): void;
  (e: 'change', value: UiSliderValue): void;
}>();

const isRange = computed(() => Array.isArray(props.modelValue));
const normalized = computed<number[]>(() =>
  isRange.value ? [...(props.modelValue as number[])] : [props.modelValue as number],
);

/** reka-ui 对小数 step 可能带浮点尾差（如 1.2000000000000002），按 step 精度收敛后再外发 */
const stepPrecision = computed(() => {
  const text = String(props.step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
});

function tidy(values: number[]): UiSliderValue {
  const rounded = values.map((v) => Number(v.toFixed(stepPrecision.value)));
  return isRange.value ? rounded : rounded[0];
}

function onValueChange(next?: number[]): void {
  if (!Array.isArray(next) || next.length === 0) return;
  emit('update:modelValue', tidy(next));
}

function onValueCommit(next: number[]): void {
  haptic('light');
  emit('change', tidy(next));
}

const { haptic } = useHaptic();
</script>

<template>
  <SliderRoot
    class="ui-slider"
    :class="[
      `ui-slider--${orientation}`,
      `ui-slider--tone-${tone}`,
      { 'ui-slider--disabled': disabled },
    ]"
    :model-value="normalized"
    :min="min"
    :max="max"
    :step="step"
    :disabled="disabled"
    :orientation="orientation"
    @update:model-value="onValueChange"
    @value-commit="onValueCommit"
  >
    <SliderTrack class="ui-slider__track">
      <SliderRange class="ui-slider__range" />
    </SliderTrack>
    <SliderThumb
      v-for="(_, index) in normalized"
      :key="index"
      class="ui-slider__thumb"
      :aria-label="labels?.[index] || label || undefined"
    />
  </SliderRoot>
</template>

<style scoped>
.ui-slider {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  /* 滑条命中带：轨道视觉 4px，padding 撑满 44px 触控区（20×2 + 4）；
     整带拦截纵向手势（touch-action），避免拖动时页面跟着滚 */
  padding-block: 20px;
  touch-action: none;
}

.ui-slider--vertical {
  flex-direction: column;
  justify-content: center;
  height: 100%;
  width: auto;
  padding-block: 0;
  padding-inline: 20px;
}

.ui-slider__track {
  flex: 1;
  position: relative;
  height: 4px;
  border-radius: var(--radius-full);
  background: var(--ui-track);
}

.ui-slider--vertical .ui-slider__track {
  flex: 1;
  width: 4px;
  height: auto;
}

.ui-slider__range {
  position: absolute;
  background: var(--ui-fill);
  border-radius: inherit;
}

.ui-slider--horizontal .ui-slider__range {
  height: 100%;
}

.ui-slider--vertical .ui-slider__range {
  width: 100%;
}

.ui-slider__thumb {
  display: block;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-full);
  background: var(--ui-thumb);
  border: 2px solid var(--ui-thumb-border);
  box-shadow: var(--ui-thumb-shadow);
  transition: transform var(--duration-fast) var(--ease-standard);
}

/* 伪元素扩命中区（不影响 18px 视觉大小） */
.ui-slider__thumb::before {
  content: '';
  position: absolute;
  inset: -10px;
}

.ui-slider__thumb:active {
  transform: var(--slider-thumb-transform, none) scale(1.15);
}

.ui-slider__thumb:focus-visible {
  outline: none;
  box-shadow: var(--ui-thumb-shadow), var(--shadow-focus);
}

.ui-slider--disabled {
  opacity: 0.42;
  pointer-events: none;
}

/* tone=app：语义叠色轨 + 品牌渐变填充 + 浮层底滑块（深色浅深两主题均在轨上有 ≥3:1 反差） */
.ui-slider--tone-app {
  --ui-track: var(--color-overlay-track);
  --ui-fill: var(--gradient-brand);
  --ui-thumb: var(--color-bg-elevated);
  --ui-thumb-border: var(--color-border-strong);
  --ui-thumb-shadow: var(--shadow-1);
}

/* tone=player：播放器暗色孤岛叠色（tokens.css 2.5 节，恒定暗色不随主题反转） */
.ui-slider--tone-player {
  --ui-track: var(--player-ov-track);
  --ui-fill: var(--color-brand);
  --ui-thumb: var(--player-ov-fill);
  --ui-thumb-border: var(--player-chip-scrim);
  --ui-thumb-shadow: var(--player-sh-2);
}
</style>
