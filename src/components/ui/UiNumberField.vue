<script setup lang="ts">
/**
 * 通用数字步进器（UiNumberField）
 *
 * reka-ui NumberField 原语 + 设计令牌样式：给「小范围精确取值」的地方一套双端一致的控件——
 * 安卓拿到实体 −/+（原生 `type=number` 在不同 WebView 里表现不一致、也无钳制），
 * Web 拿到键盘 ↑↓ / PageUp·Down / Home·End 步进。非法或越界输入失焦即回退到最近的合法值
 * （reka 内部按 min/max 钳制），空值对外为 `null`。
 *
 * 两处刻意关闭 reka 默认：`focus-on-change=false`（点 −/+ 不该弹手机键盘）、
 * `disable-wheel-change=true`（浮层里滚轮经过输入框不该误改数值，用 `allow-wheel` 显式开启）。
 */
import { computed } from 'vue';
import {
  NumberFieldDecrement,
  NumberFieldIncrement,
  NumberFieldInput,
  NumberFieldRoot,
} from 'reka-ui';

const props = withDefaults(
  defineProps<{
    /** 当前值；`null` 表示空（未填） */
    modelValue: number | null;
    /** 无障碍标签（无可见关联文字时必须给） */
    label: string;
    min?: number;
    max?: number;
    step?: number;
    /** 值后缀单位（如「分钟」「秒」），仅作展示 */
    unit?: string;
    placeholder?: string;
    size?: 'sm' | 'md';
    disabled?: boolean;
    readonly?: boolean;
    /** 允许滚轮改值（默认关闭，避免浮层滚动误触） */
    allowWheel?: boolean;
  }>(),
  {
    min: undefined,
    max: undefined,
    step: 1,
    unit: '',
    placeholder: '',
    size: 'md',
    disabled: false,
    readonly: false,
    allowWheel: false,
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: number | null): void;
}>();

/**
 * 固定 en-US：小数点为 `.`、负号为 ASCII `-`（部分 locale 会用 U+2212），
 * 关千分位分组——年份/分钟/秒都不该被格式化器插分隔符。步进精度按 step 收敛，
 * 避免 `0.1 + 0.1` 那类浮点尾差进显示。
 */
const stepDecimals = computed(() => {
  const text = String(props.step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
});

const formatOptions = computed(() => ({
  maximumFractionDigits: stepDecimals.value,
  minimumFractionDigits: 0,
  useGrouping: false,
}));

function onUpdate(next: number | null | undefined): void {
  emit('update:modelValue', next ?? null);
}
</script>

<template>
  <NumberFieldRoot
    class="ui-number-field"
    :class="[`ui-number-field--${size}`, { 'ui-number-field--disabled': disabled }]"
    :model-value="modelValue"
    :min="min"
    :max="max"
    :step="step"
    locale="en-US"
    :format-options="formatOptions"
    :focus-on-change="false"
    :disable-wheel-change="!allowWheel"
    :disabled="disabled"
    :readonly="readonly"
    @update:model-value="onUpdate"
  >
    <NumberFieldDecrement class="ui-number-field__btn" aria-label="减少" data-test="nf-decrement">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M6 12h12" />
      </svg>
    </NumberFieldDecrement>

    <span class="ui-number-field__value">
      <NumberFieldInput
        class="ui-number-field__input"
        :aria-label="label"
        :placeholder="placeholder"
        data-test="nf-input"
      />
      <span v-if="unit" class="ui-number-field__unit">{{ unit }}</span>
    </span>

    <NumberFieldIncrement class="ui-number-field__btn" aria-label="增加" data-test="nf-increment">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M12 6v12" />
        <path d="M6 12h12" />
      </svg>
    </NumberFieldIncrement>
  </NumberFieldRoot>
</template>

<style scoped>
.ui-number-field {
  display: inline-flex;
  align-items: stretch;
  gap: var(--space-1);
  height: 44px;
  padding: 0 var(--space-1);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background-color: var(--color-bg-pressed);
  color: var(--color-text-primary);
}

.ui-number-field--sm {
  height: 36px;
}

.ui-number-field--disabled {
  opacity: 0.42;
  pointer-events: none;
}

.ui-number-field__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  transition: var(--transition-color);
}

.ui-number-field__btn svg {
  width: 18px;
  height: 18px;
}

.ui-number-field__btn:active:not([data-disabled]) {
  background-color: var(--color-overlay-press);
}

.ui-number-field__btn[data-disabled] {
  opacity: 0.35;
}

.ui-number-field__btn:focus-visible {
  outline: none;
  box-shadow: var(--shadow-focus);
}

.ui-number-field__value {
  display: inline-flex;
  align-items: baseline;
  gap: 2px;
  min-width: 2.5ch;
  padding-inline: var(--space-1);
}

.ui-number-field__input {
  width: 100%;
  min-width: 2ch;
  border: none;
  background: none;
  color: inherit;
  text-align: center;
  font: var(--font-weight-medium) 16px / 1 var(--font-family-number);
  font-variant-numeric: tabular-nums;
  -moz-appearance: textfield;
  appearance: textfield;
}

.ui-number-field--sm .ui-number-field__input {
  font-size: 14px;
}

.ui-number-field__input::-webkit-outer-spin-button,
.ui-number-field__input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.ui-number-field__input:focus {
  outline: none;
}

.ui-number-field__unit {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  white-space: nowrap;
}
</style>
