<script setup lang="ts">
/**
 * 首页区块标题（HM-01）
 *
 * 一级标题 + 可选跳转入口，供继续观看、最近内容等区块复用。
 */
withDefaults(
  defineProps<{
    title: string;
    titleId?: string;
    to?: string;
    linkLabel?: string;
  }>(),
  { titleId: undefined, to: undefined, linkLabel: undefined },
);
</script>

<template>
  <div class="home-section__head">
    <h2 class="section-title" :id="titleId">{{ title }}</h2>
    <RouterLink v-if="to && linkLabel" class="home-section__link" :to="to">{{ linkLabel }}</RouterLink>
  </div>
</template>

<style scoped>
.home-section__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.home-section__link {
  font: var(--text-caption);
  color: var(--color-brand-text);
  min-height: 32px;
  display: inline-flex;
  align-items: center;
}
</style>
