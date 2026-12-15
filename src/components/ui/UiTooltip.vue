<script setup lang="ts">
/**
 * B2 · Web 悬浮提示（reka-ui Tooltip 原语 + 自家令牌样式）
 *
 * 触屏与安卓端这里是纯壳：canHover() 为 false 时直接渲染插槽内容，一个原语都不挂
 * （设计红线「触屏零开销」）。Web+鼠标场景才出 reka 的 Provider/Root/Trigger/Portal，
 * 延迟 300ms 由 Provider 统一给。Content 走 Portal 挂到 body：播放页 chrome 的祖先链
 * 全是 overflow:hidden，就地渲染必被裁；层级用 --z-tooltip 压过播放层（--z-player）。
 *
 * 消费者若原来带原生 `title`，hover 分支下要把 title 让位（浏览器原生提示与自绘提示
 * 双弹是噪音），判据同样用 canHover()。
 */
import { computed } from 'vue';
import {
  TooltipArrow,
  TooltipContent,
  TooltipPortal,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from 'reka-ui';

import { canHover } from '@/composables/useHoverUi';

const props = withDefaults(
  defineProps<{
    /** 提示文本；空串视为不挂载（连 Provider 都不建） */
    label: string;
    side?: 'top' | 'bottom' | 'left' | 'right';
    align?: 'start' | 'center' | 'end';
    /** 悬停到出现的延迟，与 App 各处口径一致 ≈300ms */
    delayDuration?: number;
  }>(),
  { side: 'top', align: 'center', delayDuration: 300 },
);

const enabled = computed(() => props.label.trim() !== '' && canHover());
</script>

<template>
  <TooltipProvider v-if="enabled" :delay-duration="delayDuration">
    <TooltipRoot>
      <TooltipTrigger as-child>
        <slot />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent class="ui-tooltip" :side="side" :align="align" :side-offset="8">
          {{ label }}
          <TooltipArrow class="ui-tooltip__arrow" :width="10" :height="5" />
        </TooltipContent>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
  <slot v-else />
</template>

<style scoped>
.ui-tooltip {
  z-index: var(--z-tooltip);
  max-width: 260px;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-caption);
  line-height: 1.45;
  box-shadow: var(--shadow-2);
  user-select: none;
  animation: ui-tooltip-in var(--duration-fast) var(--ease-standard);
}

.ui-tooltip__arrow {
  fill: var(--color-bg-elevated);
  stroke: var(--color-border);
}

@keyframes ui-tooltip-in {
  from {
    opacity: 0;
    transform: translateY(2px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ui-tooltip {
    animation: none;
  }
}
</style>
