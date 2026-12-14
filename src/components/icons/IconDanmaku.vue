<script setup lang="ts">
/** 弹幕图标：带尾巴的气泡框（D-H「弹幕已存」角标）。 */
withDefaults(defineProps<{ size?: number }>(), { size: 16 });
</script>

<template>
  <svg
    class="icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.9"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M4 6h16v9.5H9.5L5.5 19.5V15.5H4z" />
  </svg>
</template>
