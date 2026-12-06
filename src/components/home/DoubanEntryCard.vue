<script setup lang="ts">
/**
 * 豆瓣榜单入口（HM-01）
 *
 * 本地优先首页不再把它放在首屏主位，只作为下移到继续观看之后的可选入口。
 */
const emit = defineEmits<{
  (e: 'open'): void;
}>();
</script>

<template>
  <section class="home-section home-douban-section" aria-labelledby="home-douban">
    <button class="home-douban-banner" type="button" @click="emit('open')">
      <span class="home-douban-banner__icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="currentColor" width="22" height="22">
          <path d="M12 2.4l2.95 6.03 6.6.96-4.78 4.7 1.13 6.6L12 17.77l-5.9 3.02 1.13-6.6L2.45 9.39l6.6-.96L12 2.4z" />
        </svg>
      </span>
      <span class="home-douban-banner__text">
        <span id="home-douban" class="home-douban-banner__title">豆瓣榜单</span>
        <span class="home-douban-banner__desc">热门电影 · 电影榜单 · 热播剧集</span>
      </span>
      <span class="home-douban-banner__arrow" aria-hidden="true">›</span>
    </button>
  </section>
</template>

<style scoped>
.home-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-4);
}

.home-douban-section {
  margin-top: var(--space-6);
}

.home-douban-banner {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  min-height: 68px;
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-card);
  background: linear-gradient(135deg, var(--color-douban-soft) 0%, var(--color-douban-gradient-start) 100%);
  border: 1px solid var(--color-douban-border);
  transition: transform var(--duration-fast) var(--ease-standard), background-color var(--duration-fast);
  text-align: left;
}

.home-douban-banner:active {
  transform: scale(0.985);
  background: linear-gradient(135deg, var(--color-douban-press) 0%, var(--color-douban-soft) 100%);
}

.home-douban-banner__icon {
  flex: 0 0 auto;
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  background-color: var(--color-douban);
  color: #fff;
}

.home-douban-banner__text {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.home-douban-banner__title {
  font: var(--text-title-3);
  color: var(--color-text-primary);
}

.home-douban-banner__desc {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-douban-banner__arrow {
  flex: 0 0 auto;
  font: var(--font-weight-semibold) 24px / 1 var(--font-family-number);
  color: var(--color-douban);
}
</style>
