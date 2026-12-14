<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { DownloadSummary } from '@/types';

import type { DownloadRecordCounts } from '@/services/downloadBatch';

const props = withDefaults(
  defineProps<{
    summary: DownloadSummary;
    /** UI-D-A：与筛选页签同源的四态计数，缺它就无法保证「同名同数」 */
    counts: DownloadRecordCounts;
    mediaCount?: number;
    storageLabel?: string;
    celebrate?: boolean;
  }>(),
  { mediaCount: 0, storageLabel: '—', celebrate: false },
);

const percent = computed(() => props.summary.total > 0
  ? Math.round((props.summary.completed / props.summary.total) * 100)
  : 0);
const pulseKey = ref(0);

watch(percent, () => {
  pulseKey.value++;
});
</script>

<template>
  <section
    class="download-summary"
    :class="{ 'download-summary--celebrate': celebrate }"
    aria-label="下载概览"
  >
    <div class="download-summary__head">
      <div>
        <div class="download-summary__label">总进度 · 按任务数</div>
        <div class="download-summary__value">
          <strong class="download-summary__percent">{{ percent }}%</strong>
        </div>
      </div>
      <div class="download-summary__storage">
        <strong>占 {{ storageLabel }}</strong>
        <span>{{ mediaCount }} 部内容</span>
      </div>
    </div>

    <div
      class="download-summary__bar"
      role="progressbar"
      :aria-valuenow="percent"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-label="总下载进度"
    >
      <span
        :key="`fill-${pulseKey}`"
        :class="{ 'download-summary__fill--pulse': summary.downloading > 0 }"
        :style="{ '--p': percent / 100 }"
      />
    </div>

    <div class="download-summary__foot">
      <span class="download-summary__count download-summary__count--success">
        <i aria-hidden="true" />已完成 <b>{{ counts.completed }}</b>
      </span>
      <span class="download-summary__count download-summary__count--brand">
        <i aria-hidden="true" />进行中 <b>{{ counts.active }}</b>
      </span>
      <span class="download-summary__count download-summary__count--danger">
        <i aria-hidden="true" />需处理 <b>{{ counts.failed }}</b>
      </span>
      <!-- 已暂停原先混在「进行中」里，用户不知道它要手动点继续 → 单列 -->
      <span class="download-summary__paused">已暂停 <b>{{ counts.paused }}</b></span>
    </div>
  </section>
</template>

<style scoped>
.download-summary {
  /* 完成庆祝是一次性编舞，时长不套 --duration-* 响应档；集中命名，动画声明处不再裸写毫秒 */
  --lift-dur: 560ms;
  --percent-dur: 380ms;
  --percent-delay: 110ms;

  position: relative;
  overflow: hidden;
  padding: var(--space-4);
  border: 1px solid var(--color-brand-soft);
  border-radius: var(--radius-lg);
  background:
    radial-gradient(circle at 92% 0%, var(--color-brand-soft), transparent 42%),
    linear-gradient(145deg, var(--color-bg-surface), var(--color-bg-base));
}

.download-summary::after {
  content: '';
  position: absolute;
  top: -36px;
  right: -30px;
  width: 112px;
  height: 112px;
  border: 1px solid var(--color-brand-soft);
  border-radius: var(--radius-full);
  pointer-events: none;
}

.download-summary__head {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
}

.download-summary__label {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-11);
}

.download-summary__value {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.download-summary__percent {
  color: var(--color-text-primary);
  font-family: var(--font-family-number);
  font-size: 28px;
  font-weight: var(--font-weight-bold);
  line-height: 1;
  letter-spacing: -0.04em;
}

.download-summary__paused {
  margin-left: auto;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-11);
}

.download-summary__storage {
  padding-top: var(--space-1);
  text-align: right;
}

.download-summary__storage strong {
  display: block;
  color: var(--color-text-primary);
  font-family: var(--font-family-number);
  font-size: var(--font-size-13);
  font-weight: var(--font-weight-semibold);
}

.download-summary__storage span {
  display: block;
  margin-top: var(--space-1);
  color: var(--color-brand-text);
  font-size: 10.5px;
}

.download-summary__bar {
  position: relative;
  z-index: 1;
  height: 5px;
  margin-top: var(--space-3);
  overflow: hidden;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-track);
}

/* 进度走 scaleX 而非 width：合成层动画，逐 tick 不触发布局（与播放器 HUD 进度条同一口径） */
.download-summary__bar > span {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--color-brand), var(--color-brand-strong));
  transform-origin: 0 50%;
  transform: scaleX(var(--p, 0));
  transition: transform var(--duration-slow) var(--ease-standard);
}

.download-summary__fill--pulse {
  animation: progress-pulse var(--duration-slow) var(--ease-standard);
}

.download-summary__foot {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-3);
  margin-top: var(--space-3);
  color: var(--color-text-tertiary);
  font-size: 10.5px;
}

.download-summary__count {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.download-summary__count i {
  width: 5px;
  height: 5px;
  border-radius: var(--radius-full);
  background: currentColor;
}

.download-summary__count--success {
  color: var(--color-success);
}

.download-summary__count--brand {
  color: var(--color-brand-text);
}

.download-summary__count--danger {
  color: var(--color-danger);
}

.download-summary--celebrate {
  animation: summary-lift var(--lift-dur) var(--ease-decelerate);
}

.download-summary--celebrate .download-summary__percent {
  animation: summary-percent var(--percent-dur) var(--ease-decelerate) var(--percent-delay) both;
}

@keyframes progress-pulse {
  0%, 100% { filter: brightness(1); }
  50% { filter: brightness(1.3); }
}

@keyframes summary-lift {
  0%, 100% { transform: scale(1); }
  35% { transform: scale(1.006); border-color: var(--color-success); }
}

@keyframes summary-percent {
  45% { transform: scale(1.16); color: var(--color-success); }
}

@media (prefers-reduced-motion: reduce) {
  .download-summary__bar > span,
  .download-summary--celebrate,
  .download-summary--celebrate .download-summary__percent {
    animation: none;
    transition: none;
  }
}
</style>
