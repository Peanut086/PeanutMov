<script setup lang="ts">
/**
 * B6 · Web 命令面板原语（reka-ui Dialog + Combobox 组合 + 自家令牌样式）
 *
 * 定位：一个「受控的、分组可搜索命令列表」壳子。它不认识路由/片库/设置——数据与
 * 过滤都由消费者（CommandPalette）算好后按 `groups` 交进来，本组件只管呈现与键盘：
 * ↑↓ 在已注册项间移动、Enter 选中、Esc 关闭（后两者分别由 reka Combobox / Dialog 兜）。
 *
 * 平台判断交给消费者，和 UiSelect 一样本组件恒为 reka 形态（触屏端根本不会挂它）。
 *
 * 为什么 Combobox 用 `ignore-filter`：消费者已经把「导航 / 设置 / 本地片库 / 最近」四类
 * 按关键词过滤并排好序，reka 再按 textValue 二次过滤会出现「我算的可见集」和「reka 渲染集」
 * 两套真相。关掉它，reka 只提供高亮/键盘/ARIA，可见项以我给的为准。
 *
 * 层级：Dialog 走 DialogPortal 挂 body、`--z-dialog`（与 ConfirmDialog 同层）。就地渲染
 * 逃不过播放页 chrome 的 overflow:hidden；而 body 浮层在 Web Fullscreen-API 下会脱离
 * `.pl-stage` 子树——这是本仓既有取舍（BottomSheet / UiTooltip / UiSelect 皆如此）。
 */
import { computed } from 'vue';
import {
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxRoot,
  ComboboxViewport,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
} from 'reka-ui';

export interface UiCommandItem {
  /** 面板内全局唯一；消费者据此在 @select 里分派动作 */
  id: string;
  label: string;
  /** 右侧次要信息（路径 / 年份 / 类型），空则不渲染 */
  hint?: string;
  disabled?: boolean;
}

export interface UiCommandGroup {
  label: string;
  items: UiCommandItem[];
}

const props = withDefaults(
  defineProps<{
    /** 受控开合（宿主绑 uiStore.paletteOpen） */
    open: boolean;
    /** 已过滤、已排序的可见分组 */
    groups: UiCommandGroup[];
    /** 受控搜索词 */
    query: string;
    placeholder?: string;
    emptyText?: string;
    /** 对话框的可读名（无可见标题时喂给屏幕阅读器） */
    label?: string;
  }>(),
  {
    placeholder: '搜索页面、设置或片库…',
    emptyText: '没有匹配的命令',
    label: '命令面板',
  },
);

const emit = defineEmits<{
  (e: 'update:open', v: boolean): void;
  (e: 'update:query', v: string): void;
  (e: 'select', id: string): void;
}>();

const hasItems = computed(() => props.groups.some((g) => g.items.length > 0));

function onOpenChange(next: boolean): void {
  emit('update:open', next);
}

function onQueryInput(next: unknown): void {
  emit('update:query', typeof next === 'string' ? next : '');
}

function onPick(next: unknown): void {
  if (typeof next === 'string' && next) emit('select', next);
}
</script>

<template>
  <DialogRoot :open="open" modal @update:open="onOpenChange">
    <DialogPortal>
      <DialogOverlay class="ui-command__overlay" />
      <DialogContent
        class="ui-command"
        :aria-label="label"
        data-test="ui-command"
      >
        <ComboboxRoot
          :model-value="''"
          open
          ignore-filter
          loop
          reset-search-term-on-select
          @update:model-value="onPick"
        >
          <ComboboxInput
            class="ui-command__input"
            :model-value="query"
            :placeholder="placeholder"
            :aria-label="label"
            auto-focus
            data-test="ui-command-input"
            @update:model-value="onQueryInput"
            @keydown.esc.prevent="onOpenChange(false)"
          />
          <ComboboxContent class="ui-command__content" position="inline" force-mount>
            <ComboboxViewport class="ui-command__viewport">
              <template v-for="group in groups" :key="group.label">
                <ComboboxGroup v-if="group.items.length" class="ui-command__group">
                  <ComboboxLabel class="ui-command__group-label">{{ group.label }}</ComboboxLabel>
                  <ComboboxItem
                    v-for="item in group.items"
                    :key="item.id"
                    class="ui-command__item"
                    :value="item.id"
                    :text-value="item.label"
                    :disabled="item.disabled"
                    data-test="ui-command-item"
                  >
                    <span class="ui-command__item-label">{{ item.label }}</span>
                    <span v-if="item.hint" class="ui-command__item-hint">{{ item.hint }}</span>
                  </ComboboxItem>
                </ComboboxGroup>
              </template>
              <ComboboxEmpty v-if="!hasItems" class="ui-command__empty">{{ emptyText }}</ComboboxEmpty>
            </ComboboxViewport>
          </ComboboxContent>
        </ComboboxRoot>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
.ui-command__overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-dialog);
  background-color: var(--color-bg-overlay);
}

.ui-command {
  position: fixed;
  top: 16vh;
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--z-dialog);
  width: min(92vw, 560px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  background-color: var(--color-bg-elevated);
  box-shadow: var(--shadow-4);
  animation: ui-command-in var(--duration-fast) var(--ease-decelerate);
}

.ui-command__input {
  width: 100%;
  min-height: 48px;
  padding: var(--space-3) var(--space-4);
  border: 0;
  border-bottom: 1px solid var(--color-divider);
  background-color: transparent;
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  outline: none;
}

.ui-command__input::placeholder {
  color: var(--color-text-tertiary);
}

.ui-command__content {
  width: 100%;
}

.ui-command__viewport {
  max-height: 360px;
  overflow-y: auto;
  padding: var(--space-1) 0 var(--space-2);
}

.ui-command__group {
  display: flex;
  flex-direction: column;
  padding-top: var(--space-1);
}

.ui-command__group-label {
  padding: var(--space-2) var(--space-4) var(--space-1);
  color: var(--color-text-tertiary);
  font: var(--text-label);
}

.ui-command__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-2) var(--space-4);
  color: var(--color-text-primary);
  font: var(--text-body);
  cursor: pointer;
  outline: none;
  user-select: none;
}

.ui-command__item[data-highlighted] {
  background-color: var(--color-overlay-press);
}

.ui-command__item:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: -2px;
}

.ui-command__item[data-disabled] {
  color: var(--color-text-tertiary);
  opacity: 0.5;
  cursor: not-allowed;
}

.ui-command__item-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ui-command__item-hint {
  flex-shrink: 0;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.ui-command__empty {
  padding: var(--space-5) var(--space-4);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  text-align: center;
}

@keyframes ui-command-in {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(-4px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0) scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ui-command {
    animation: none;
  }
}
</style>
