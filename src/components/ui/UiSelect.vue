<script setup lang="ts">
/**
 * B5 · Web 锚定下拉（reka-ui Select 原语 + 自家令牌样式）
 *
 * 面向"桌面 Web 的单选取值"。平台判断交给消费者：本组件恒为 reka 形态，触屏端
 * 该走的 Sheet 不在这里代理（否则就得把一个 App 专有的 BottomSheet 塞进通用原语）。
 *
 * Content 走 Portal 挂 body + --z-tooltip 层，和 UiTooltip 同因同策：播放页 chrome
 * 的祖先链满是 overflow:hidden，就地渲染必被裁；而 Portal 到 body 又必然脱离 Web
 * Fullscreen-API 的 stage 子树——这是本仓既有取舍（BottomSheet / UiTooltip 亦如此），
 * 非本轮新增。层级复用 --z-tooltip（同为"最上层瞬时浮层"），不另立新令牌。
 *
 * 富内容：#trigger 覆写收起态、#item 覆写每一行；两者的 vnode 都在消费者的 scoped
 * 作用域里编译，所以样式随消费者走。缺省收起态用 SelectValue、缺省行用
 * SelectItemText + 选中标记，简单枚举直接可用。
 */
import { computed } from 'vue';
import {
  SelectContent,
  SelectIcon,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectViewport,
} from 'reka-ui';

export interface UiSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: string | null;
    options: UiSelectOption[];
    /** 无选中值时的占位文案 */
    placeholder?: string;
    /** 触发器的可读名（无可见 label 时喂给屏幕阅读器） */
    label?: string;
    disabled?: boolean;
    /** 初始是否展开（受控/测试用） */
    defaultOpen?: boolean;
    align?: 'start' | 'center' | 'end';
    side?: 'top' | 'bottom';
  }>(),
  {
    placeholder: '',
    label: '',
    disabled: false,
    defaultOpen: false,
    align: 'start',
    side: 'bottom',
  },
);

const emit = defineEmits<{ (e: 'update:modelValue', v: string): void }>();

const selectedLabel = computed(
  () => props.options.find((o) => o.value === props.modelValue)?.label ?? '',
);

function onPick(next: unknown): void {
  if (typeof next === 'string') emit('update:modelValue', next);
}
</script>

<template>
  <SelectRoot
    :model-value="modelValue ?? ''"
    :default-open="defaultOpen"
    :disabled="disabled"
    @update:model-value="onPick"
  >
    <SelectTrigger
      class="ui-select__trigger"
      :aria-label="label || undefined"
      data-test="ui-select-trigger"
    >
      <slot name="trigger" :selected-label="selectedLabel">
        <span class="ui-select__value">{{ selectedLabel || placeholder }}</span>
        <SelectIcon class="ui-select__icon">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="m6 9.5 6 6 6-6" />
          </svg>
        </SelectIcon>
      </slot>
    </SelectTrigger>

    <SelectPortal>
      <SelectContent
        class="ui-select__content"
        position="popper"
        :side="side"
        :align="align"
        :side-offset="6"
        data-test="ui-select-content"
      >
        <SelectScrollUpButton class="ui-select__scroll" aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          >
            <path d="m6 14.5 6-6 6 6" />
          </svg>
        </SelectScrollUpButton>
        <SelectViewport class="ui-select__viewport">
          <SelectItem
            v-for="opt in options"
            :key="opt.value"
            class="ui-select__item"
            :value="opt.value"
            :disabled="opt.disabled"
            data-test="ui-select-item"
          >
            <slot name="item" :option="opt" :active="opt.value === modelValue">
              <SelectItemText>{{ opt.label }}</SelectItemText>
              <SelectItemIndicator class="ui-select__check" as-child>
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="m5 12.5 4.5 4.5L19 7.5" />
                </svg>
              </SelectItemIndicator>
            </slot>
          </SelectItem>
        </SelectViewport>
        <SelectScrollDownButton class="ui-select__scroll" aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          >
            <path d="m6 9.5 6 6 6-6" />
          </svg>
        </SelectScrollDownButton>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>

<style scoped>
.ui-select__trigger {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-elevated);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  font: var(--font-weight-medium) 12px / 1 var(--font-family-base);
  cursor: pointer;
  transition: border-color var(--duration-fast) var(--ease-standard);
}

.ui-select__trigger:hover {
  border-color: var(--color-border-strong, var(--color-border));
}

.ui-select__trigger[data-state='open'] {
  border-color: var(--color-brand);
}

.ui-select__trigger:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.ui-select__value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
}

.ui-select__icon {
  display: inline-flex;
  width: 16px;
  height: 16px;
  color: var(--color-text-tertiary);
}.ui-select__icon svg {
  width: 100%;
  height: 100%;
}

.ui-select__content {
  z-index: var(--z-tooltip);
  min-width: 200px;
  max-height: var(--reka-select-content-max-height, 360px);
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  box-shadow: var(--shadow-2);
  animation: ui-select-in var(--duration-fast) var(--ease-standard);
}

.ui-select__viewport {
  display: flex;
  flex-direction: column;
  padding: var(--space-1) 0;
}

.ui-select__scroll {
  display: flex;
  align-items: center;
  justify-content: center;
  height: var(--space-6);
  color: var(--color-text-tertiary);
  background-color: var(--color-bg-elevated);
  cursor: pointer;
}

.ui-select__scroll svg {
  width: 16px;
  height: 16px;
}

.ui-select__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  color: var(--color-text-primary);
  font: var(--text-body);
  cursor: pointer;
  outline: none;
  user-select: none;
}

.ui-select__item[data-highlighted] {
  background-color: var(--color-overlay-press);
}

.ui-select__item[data-state='checked'] {
  color: var(--color-brand-text);
}

.ui-select__item[data-disabled] {
  color: var(--color-text-tertiary);
  opacity: 0.5;
  cursor: not-allowed;
}

.ui-select__check {
  display: inline-flex;
  width: 16px;
  height: 16px;
  margin-left: auto;
  color: var(--color-brand-text);
}

.ui-select__check svg {
  width: 100%;
  height: 100%;
}

@keyframes ui-select-in {
  from {
    opacity: 0;
    transform: translateY(-2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ui-select__trigger {
    transition: none;
  }

  .ui-select__content {
    animation: none;
  }
}
</style>
