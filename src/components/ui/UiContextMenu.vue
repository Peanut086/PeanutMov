<script setup lang="ts">
/**
 * B7 · Web 右键菜单原语（reka ContextMenu + 自家令牌样式）
 *
 * 定位：一个「受消费者喂项、点击回抛 id」的浮动右键菜单壳子。它不认识作品/历史/下载——
 * 菜单项由宿主算好后按 `items` 交进来，本组件只管：右键在指针处开合、↑↓ 移动、Enter 选中、
 * Esc / 点外关闭（都交给 reka ContextMenu），选中时 `emit('select', id)`。
 *
 * 平台判断交给消费者：`enabled=false`（触屏/安卓）时这里直接透传默认插槽、一个 reka 节点都不建，
 * 保持「触屏长按走现有行为、桌面才有右键菜单」的红线（与 UiTooltip 的触屏零开销同形）。
 *
 * 层级：Content 走 ContextMenuPortal 挂 body、`--z-tooltip`（与 UiSelect 下拉同层——浮层要盖过
 * 播放页 chrome 的 overflow:hidden）。就地渲染逃不过列表容器的裁切；body 浮层在 Web Fullscreen-API
 * 下会脱离子树，这是本仓既有取舍（BottomSheet / UiCommand 皆如此），安卓只走 CSS 兜底全屏不受影响。
 */
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from 'reka-ui';

export interface UiContextMenuItem {
  /** 宿主据此在 @select 里分派动作 */
  id: string;
  label: string;
  /** 危险动作（删除类）：文字转 danger 色 */
  danger?: boolean;
  disabled?: boolean;
  /** 本项上方插入一条分隔线（用于把「删除」与常规动作隔开） */
  separatorBefore?: boolean;
}

withDefaults(
  defineProps<{
    /** 菜单项（宿主按当前条目可用性算好） */
    items: UiContextMenuItem[];
    /** 关闭时透传插槽、不建 reka 节点（触屏/安卓置 false） */
    enabled?: boolean;
    /** 菜单的可读名（喂给屏幕阅读器） */
    label?: string;
  }>(),
  { enabled: true, label: '操作菜单' },
);

const emit = defineEmits<{
  (e: 'select', id: string): void;
}>();
</script>

<template>
  <ContextMenuRoot v-if="enabled" :modal="false">
    <ContextMenuTrigger as-child>
      <slot />
    </ContextMenuTrigger>
    <ContextMenuPortal>
      <ContextMenuContent
        class="ui-context-menu"
        :aria-label="label"
        :align="'start'"
        :collision-padding="8"
        data-test="ui-context-menu"
      >
        <template v-for="item in items" :key="item.id">
          <ContextMenuSeparator v-if="item.separatorBefore" class="ui-context-menu__sep" />
          <ContextMenuItem
            class="ui-context-menu__item"
            :class="{ 'ui-context-menu__item--danger': item.danger }"
            :disabled="item.disabled"
            :text-value="item.label"
            data-test="ui-context-menu-item"
            @select="emit('select', item.id)"
          >
            {{ item.label }}
          </ContextMenuItem>
        </template>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
  <slot v-else />
</template>

<style scoped>
/* 桌面右键菜单：比触屏目标更紧凑（36px），走 --z-tooltip 保证盖过浮层栈顶 */
.ui-context-menu {
  z-index: var(--z-tooltip);
  min-width: 176px;
  padding: var(--space-1);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  box-shadow: var(--shadow-4);
  animation: ui-context-menu-in var(--duration-fast) var(--ease-decelerate);
}

.ui-context-menu__sep {
  height: 1px;
  margin: var(--space-1) 0;
  background-color: var(--color-divider);
}

.ui-context-menu__item {
  display: flex;
  align-items: center;
  min-height: 36px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-sm);
  color: var(--color-text-primary);
  font: var(--text-body);
  cursor: pointer;
  outline: none;
  user-select: none;
}

.ui-context-menu__item[data-highlighted] {
  background-color: var(--color-overlay-press);
}

.ui-context-menu__item:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: -2px;
}

.ui-context-menu__item[data-disabled] {
  color: var(--color-text-tertiary);
  cursor: not-allowed;
  opacity: 0.5;
}

.ui-context-menu__item--danger {
  color: var(--color-danger);
}

.ui-context-menu__item--danger[data-highlighted] {
  background-color: var(--color-danger-soft);
}

@keyframes ui-context-menu-in {
  from {
    opacity: 0;
    transform: scale(0.97);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ui-context-menu {
    animation: none;
  }
}
</style>
