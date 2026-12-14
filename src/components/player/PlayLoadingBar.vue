<script setup lang="ts">
import type { BootLane } from "@/player/types";

/**
 * 播放加载进度（问题一 + P-D 起播分级卡）
 *
 * 只渲染「环 + 进度 + 阶段文案 + 已耗时 + 三段进度 + 说明行」六件事；压暗底、层级与
 * 显隐都在 player-chrome.css 的 ⑦ `.pl-buf` 上，由 `.pl-shell[data-state]` 统一驱动。
 * 进度由父组件按阶段权重驱动，本组件不负责起停。
 *
 * `lanes` 是旁路读数：一个阶段戳都没有时父组件给空数组，卡片就退回升级前的
 * 「单串文案 + 总耗时」——分级卡不许为没打到的点编出数字，宁可整块不出现。
 */
defineProps<{
  progress: number;
  stageText: string;
  elapsed: number;
  lanes?: BootLane[];
  note?: string;
}>();

function formatElapsed(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s.toString().padStart(2, "0")}s`;
}
</script>

<template>
  <span class="pl-buf__ring" aria-hidden="true" />
  <span class="pl-buf__track" aria-hidden="true">
    <span
      class="pl-buf__fill"
      :style="{ width: `${Math.min(100, Math.max(0, progress)).toFixed(1)}%` }"
    />
  </span>
  <p class="pl-buf__text">{{ stageText }}</p>
  <p class="pl-buf__meta">{{ formatElapsed(elapsed) }}</p>
  <ol v-if="lanes?.length" class="pl-buf__steps" data-test="boot-lanes">
    <li
      v-for="lane in lanes"
      :key="lane.key"
      class="pl-buf__lane"
      :class="`pl-buf__lane--${lane.state}`"
      :data-lane="lane.key"
    >
      <i class="pl-buf__dot" aria-hidden="true" />
      <span>{{ lane.name }}</span>
      <b class="pl-buf__num">{{ lane.value }}</b>
    </li>
  </ol>
  <p v-if="note" class="pl-buf__hint">{{ note }}</p>
</template>
