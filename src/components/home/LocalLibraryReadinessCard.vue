<script setup lang="ts">
/**
 * 本地片库准备状态卡（HM-01）
 *
 * 只表达本地片库链路尚未接入的状态，不伪造目录、文件、扫描或修复统计。
 */
</script>

<template>
  <section class="local-card" aria-labelledby="home-local" data-home-section="local">
    <h2 id="home-local" class="local-card__title">本地片库</h2>
    <p class="local-card__desc">
      本地目录授权、扫描和文件索引尚未接入。当前首页继续展示已有观看记录与跨源缓存，不会伪造本地片库统计。
    </p>

    <ul class="local-card__list" aria-label="本地片库接入状态">
      <li>
        <span class="local-card__label">目录授权</span>
        <span class="local-card__value local-card__value--pending">待接入</span>
      </li>
      <li>
        <span class="local-card__label">文件索引</span>
        <span class="local-card__value local-card__value--pending">待扫描</span>
      </li>
      <li>
        <span class="local-card__label">修复队列</span>
        <span class="local-card__value local-card__value--pending">待建立</span>
      </li>
    </ul>

    <div class="local-card__footer">
      <button class="btn btn--primary btn--md local-card__cta" type="button" disabled>
        添加本地目录
      </button>
      <p class="local-card__note">入口已保留，待片源导入与扫描能力完成后启用。</p>
    </div>
  </section>
</template>

<style scoped>
.local-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-4);
  padding: var(--space-4);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.local-card__title {
  font: var(--text-title-2);
  color: var(--color-text-primary);
}

.local-card__desc {
  font: var(--text-label);
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.local-card__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.local-card__list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 28px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.local-card__label {
  font: var(--text-label);
  color: var(--color-text-primary);
}

.local-card__value {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.local-card__value--pending {
  color: var(--color-text-secondary);
}

.local-card__footer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.local-card__cta {
  min-width: 154px;
}

.local-card__cta:disabled {
  opacity: 0.58;
  cursor: not-allowed;
}

.local-card__note {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.5;
}
</style>
