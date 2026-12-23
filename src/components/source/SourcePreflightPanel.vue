<script setup lang="ts">
/**
 * 源体检结论面板（F05）
 *
 * 展示型组件：报告由 `SourceManageSection` 从 `sourcePreflightService` 取来注入，
 * 本组件不发请求、不碰数据层。
 *
 * 一屏要说清三件事：这个源卡在哪一层、这一层的实测读数、结论是「不通过」还是「只是没探出来」。
 * 后者刻意用不同颜色与措辞（待复检 / 可能瞬时拥塞），避免把网络抖动念成死源——
 * 这是 `lineProbeService` P1-4 定过的口径。
 */
import { computed } from 'vue';

import {
  PREFLIGHT_LEVEL_META,
  PREFLIGHT_STATUS_META,
  PREFLIGHT_VERDICT_META,
  type PreflightStep,
  type SourcePreflightReport,
} from '@/services/sourcePreflightService';
import { formatRelativeTime } from '@/shared/time';

const props = defineProps<{
  reports: SourcePreflightReport[];
  running: boolean;
  progress: { done: number; total: number } | null;
}>();

const emit = defineEmits<{ (e: 'retest', sourceId: string): void }>();

const isEmpty = computed(() => props.reports.length === 0);

const progressText = computed(() => {
  if (!props.progress || props.progress.total === 0) return '体检中…';
  return `体检中 ${props.progress.done}/${props.progress.total}`;
});

const usableCount = computed(() => props.reports.filter((row) => row.verdict === 'usable').length);

function stepKey(step: PreflightStep): string {
  return `${step.level}`;
}
</script>

<template>
  <section class="preflight" aria-labelledby="preflight-title">
    <div class="preflight__head">
      <h2 id="preflight-title" class="section-title">源体检</h2>
      <span v-if="running" class="preflight__meta">{{ progressText }}</span>
      <span v-else-if="!isEmpty" class="preflight__meta">
        {{ reports.length }} 个源有结论 · {{ usableCount }} 个可用
      </span>
    </div>

    <p v-if="isEmpty && !running" class="preflight__empty" data-state="empty">
      还没有体检结论。体检会连着走五层：接口连通 → 片库列表 → 详情选集 → 线路取字节 → 格式合规。
    </p>

    <ul v-else-if="!isEmpty" class="preflight__list" data-state="default">
      <li v-for="report in reports" :key="report.sourceId" class="preflight__card">
        <div class="preflight__card-head">
          <span class="preflight__name">{{ report.sourceName || '未命名源' }}</span>
          <span
            class="preflight__verdict"
            :class="`preflight__verdict--${PREFLIGHT_VERDICT_META[report.verdict].tone}`"
          >
            {{ PREFLIGHT_VERDICT_META[report.verdict].label }}
          </span>
          <button
            class="btn btn--ghost btn--sm preflight__retest"
            type="button"
            :disabled="running"
            @click="emit('retest', report.sourceId)"
          >
            重测
          </button>
        </div>
        <p class="preflight__summary">{{ report.summary }}</p>
        <p class="preflight__meta">
          取样「{{ report.sampleTitle ?? '无' }}」 · 用时 {{ (report.totalMs / 1000).toFixed(1) }}s ·
          {{ formatRelativeTime(report.checkedAt) }}
        </p>

        <ol class="preflight__steps">
          <li
            v-for="step in report.steps"
            :key="stepKey(step)"
            class="preflight__step"
            :class="`preflight__step--${step.status}`"
          >
            <span class="preflight__mark" aria-hidden="true">{{ PREFLIGHT_STATUS_META[step.status].mark }}</span>
            <span class="preflight__level">{{ PREFLIGHT_LEVEL_META[step.level].label }}</span>
            <span class="preflight__message">{{ step.message }}</span>
            <span v-if="step.latencyMs > 0" class="preflight__latency">{{ step.latencyMs }}ms</span>
          </li>
        </ol>
        <p class="preflight__hint">
          超时与探不出只算「待复检」，不会把源判死；结论 10 分钟内有效，过期后重跑。
        </p>
      </li>
    </ul>

    <p v-else class="preflight__empty" data-state="loading">{{ progressText }}</p>
  </section>
</template>

<style scoped>
.preflight {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.preflight__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.preflight__meta {
  flex: 0 0 auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.preflight__empty {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.preflight__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.preflight__card {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border-radius: var(--radius-sm);
  background-color: var(--color-overlay-subtle);
  border: var(--border-default);
}

.preflight__card-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.preflight__name {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preflight__verdict {
  flex: 0 0 auto;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.preflight__verdict--ok {
  color: var(--color-success);
  background-color: var(--color-success-soft);
}

.preflight__verdict--warn {
  color: var(--color-warning);
  background-color: var(--color-warning-soft);
}

.preflight__verdict--bad {
  color: var(--color-danger);
  background-color: var(--color-danger-soft);
}

.preflight__verdict--idle {
  color: var(--color-text-tertiary);
  background-color: var(--color-bg-pressed);
}

.preflight__retest {
  flex: 0 0 auto;
}

.preflight__summary {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.preflight__steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: var(--space-1) 0 0;
  padding: 0;
  list-style: none;
}

.preflight__step {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.preflight__mark {
  flex: 0 0 var(--space-4);
  text-align: center;
  color: var(--color-text-tertiary);
}

.preflight__step--pass .preflight__mark {
  color: var(--color-success);
}

.preflight__step--warn .preflight__mark {
  color: var(--color-warning);
}

.preflight__step--fail .preflight__mark {
  color: var(--color-danger);
}

.preflight__level {
  flex: 0 0 auto;
  color: var(--color-text-primary);
}

.preflight__message {
  flex: 1 1 auto;
  min-width: 0;
}

.preflight__latency {
  flex: 0 0 auto;
  font: var(--font-weight-regular) var(--font-size-12) / var(--line-height-12) var(--font-family-number);
  color: var(--color-text-tertiary);
}

.preflight__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
