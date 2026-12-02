<script setup lang="ts">
/**
 * 继续观看横滑区（页面蓝图 §2，设计规范 6.5）
 *
 * 两种模式：
 * - 默认：卡片宽 112（海报 112×168），竖排海报 + 标题 + 剩余时间
 * - compact：水平条 72px 高，缩略图 + 标题 + 进度条，更紧凑
 *
 * 右上角移除按钮（命中区 ≥44）；整卡点击进播放页续播。
 *
 * `frames`（G-B08，仅 compact 生效）：`rec.id → 停在哪儿的那一帧`。
 * 有帧就把它当缩略图（16:9，看得出没看完），没有就还是竖排海报——
 * 竖排卡片模式没有 16:9 的位置，所以不接这个入口。
 */
import type { HistoryRecord } from '@/types';
import { formatRemaining } from '@/shared/time';

import PosterImage from '@/components/common/PosterImage.vue';
import { IMG_W_COMPACT } from '@/shared/imageSize';

withDefaults(
  defineProps<{ items: HistoryRecord[]; compact?: boolean; frames?: Record<string, string> }>(),
  { compact: false, frames: () => ({}) },
);

const emit = defineEmits<{
  /** `origin` 供父级做封面共享元素转场（点击的整卡按钮） */
  (e: 'select', record: HistoryRecord, origin?: HTMLElement): void;
  (e: 'remove', record: HistoryRecord): void;
}>();
</script>

<template>
  <!-- compact 模式：水平条列表 -->
  <div v-if="compact" class="continue-compact" role="list">
    <div
      v-for="(rec, idx) in items"
      :key="rec.id"
      class="continue-compact__item"
      :style="{ '--i': idx }"
      role="listitem"
    >
      <button
        class="continue-compact__main"
        type="button"
        :aria-label="`继续观看 ${rec.title}${rec.episodeNumber ? ` 第 ${rec.episodeNumber} 集` : ''}`"
        @click="emit('select', rec, $event.currentTarget as HTMLElement)"
      >
        <div class="continue-compact__thumb" :class="{ 'continue-compact__thumb--frame': !!frames[rec.id] }">
          <!-- 有"停在哪儿"的那一帧就画那一帧；没有（在线源/没下载/抽不出）退回海报，不冒充 -->
          <img v-if="frames[rec.id]" class="continue-compact__frame" :src="frames[rec.id]" alt="" decoding="async" />
          <PosterImage
            v-else
            :src="rec.posterUrl"
            :alt="rec.title"
            :fallback-title="rec.title"
            :cover-key="rec.mediaId"
            :source-id="rec.sourceId"
            :width-px="IMG_W_COMPACT"
          />
        </div>
        <div class="continue-compact__info">
          <span class="continue-compact__title truncate-1">
            {{ rec.episodeNumber !== null ? `第 ${rec.episodeNumber} 集` : rec.title }}
          </span>
          <span class="continue-compact__meta">{{ formatRemaining(rec.positionSec, rec.durationSec) }}</span>
          <div
            class="continue-compact__progress"
            role="progressbar"
            :aria-valuenow="Math.round(rec.progress * 100)"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span
              class="continue-compact__progress-fill"
              :style="{ width: `${Math.max(2, Math.round(rec.progress * 100))}%` }"
            />
          </div>
        </div>
      </button>
      <button
        class="continue-compact__remove"
        type="button"
        :aria-label="`从继续观看移除 ${rec.title}`"
        @click.stop="emit('remove', rec)"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
  </div>

  <!-- 默认模式：竖排卡片横滑 -->
  <div v-else class="continue-row" role="list">
    <div
      v-for="(rec, idx) in items"
      :key="rec.id"
      class="continue-card"
      :style="{ '--i': idx }"
      role="listitem"
    >
      <button
        class="continue-card__main"
        type="button"
        :aria-label="`继续观看 ${rec.title}${rec.episodeNumber ? ` 第 ${rec.episodeNumber} 集` : ''}`"
        @click="emit('select', rec, $event.currentTarget as HTMLElement)"
      >
        <div class="continue-card__poster">
          <PosterImage
            :src="rec.posterUrl"
            :alt="rec.title"
            :fallback-title="rec.title"
            :cover-key="rec.mediaId"
            :source-id="rec.sourceId"
            :width-px="IMG_W_COMPACT"
          />
          <span class="continue-card__scrim" aria-hidden="true" />
          <div
            class="continue-card__progress"
            role="progressbar"
            :aria-valuenow="Math.round(rec.progress * 100)"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span
              class="continue-card__progress-fill"
              :style="{ width: `${Math.max(2, Math.round(rec.progress * 100))}%` }"
            />
          </div>
        </div>
        <span class="continue-card__title truncate-1">
          {{ rec.episodeNumber !== null ? `第 ${rec.episodeNumber} 集` : rec.title }}
        </span>
        <span class="continue-card__meta">{{ formatRemaining(rec.positionSec, rec.durationSec) }}</span>
      </button>

      <button
        class="continue-card__remove"
        type="button"
        :aria-label="`从继续观看移除 ${rec.title}`"
        @click.stop="emit('remove', rec)"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6 6 18" />
        </svg>
      </button>
    </div>
  </div>
</template>

<style scoped>
/* ========== 默认模式（竖排卡片横滑） ========== */
.continue-row {
  display: flex;
  gap: var(--space-3);
  overflow-x: auto;
  scrollbar-width: none;
  padding-right: calc(var(--layout-page-padding-x) - var(--space-3));
  scroll-snap-type: x proximity;
  -webkit-overflow-scrolling: touch;
}

.continue-row::-webkit-scrollbar {
  display: none;
}

.continue-card {
  position: relative;
  flex: 0 0 auto;
  width: 112px;
  scroll-snap-align: start;
  animation: cw-card-enter 250ms var(--ease-decelerate) both;
  animation-delay: calc(var(--i, 0) * 50ms);
}

@keyframes cw-card-enter {
  from {
    opacity: 0;
    transform: translateX(-12px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.continue-card__main {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 100%;
  text-align: left;
  transition: transform var(--duration-fast) var(--ease-standard);
}

.continue-card__main:active {
  transform: scale(0.98);
}

.continue-card__poster {
  position: relative;
  border-radius: var(--radius-card);
  overflow: hidden;
}

.continue-card__scrim {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 40%;
  background: var(--gradient-bottom-fade);
  opacity: 0.4;
  pointer-events: none;
}

.continue-card__progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background-color: rgba(255, 255, 255, 0.24);
}

.continue-card__progress-fill {
  display: block;
  height: 100%;
  background-color: var(--color-brand);
}

.continue-card__title {
  font: var(--font-weight-semibold) 13px / 1.35 var(--font-family-base);
  color: var(--color-text-primary);
}

.continue-card__meta {
  font: var(--font-weight-regular) 11px / 1.3 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.continue-card__remove {
  position: absolute;
  top: var(--space-1);
  right: var(--space-1);
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  background-color: rgba(0, 0, 0, 0.68);
  color: #ffffff;
  /* OPT-22: 去 backdrop-filter（低端 WebView 合成开销大），底色加深补偿 */
}

.continue-card__remove::after {
  content: '';
  position: absolute;
  inset: -8px;
}

.continue-card__remove svg {
  width: 14px;
  height: 14px;
}

/* ========== Compact 模式（水平条） ========== */
.continue-compact {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.continue-compact__item {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 72px;
  padding: var(--space-2);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
  animation: cw-item-enter 200ms var(--ease-decelerate) both;
  animation-delay: calc(var(--i, 0) * 50ms);
}

@keyframes cw-item-enter {
  from {
    opacity: 0;
    transform: translateX(-12px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.continue-compact__main {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex: 1 1 auto;
  min-width: 0;
  text-align: left;
  transition: transform var(--duration-fast) var(--ease-standard);
}

.continue-compact__main:active {
  transform: scale(0.985);
}

.continue-compact__thumb {
  flex: 0 0 auto;
  width: 48px;
  height: 68px;
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.continue-compact__thumb :deep(.poster-image) {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 停在哪儿的那一帧（G-B08）：竖海报换成 16:9 画面，条目高度不变 */
.continue-compact__thumb--frame {
  width: 96px;
  height: 54px;
}

.continue-compact__frame {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 海报 → 画面的替换发生在一次重渲染里；画面先淡入 120ms，避免逐条"啪"地跳 */
.continue-compact__thumb--frame .continue-compact__frame {
  animation: cw-frame-in 140ms var(--ease-decelerate);
}

@keyframes cw-frame-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

.continue-compact__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.continue-compact__title {
  font: var(--font-weight-semibold) 13px / 1.35 var(--font-family-base);
  color: var(--color-text-primary);
}

.continue-compact__meta {
  font: var(--font-weight-regular) 11px / 1.3 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.continue-compact__progress {
  margin-top: var(--space-1);
  height: 3px;
  border-radius: 2px;
  background-color: var(--color-overlay-track);
}

.continue-compact__progress-fill {
  display: block;
  height: 100%;
  border-radius: 2px;
  background-color: var(--color-brand);
}

.continue-compact__remove {
  position: relative;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-hover);
  color: var(--color-text-tertiary);
  transition: background-color var(--duration-fast) var(--ease-standard);
}

.continue-compact__remove:active {
  background-color: var(--color-overlay-press);
}

.continue-compact__remove::after {
  content: '';
  position: absolute;
  inset: -6px;
}

.continue-compact__remove svg {
  width: 14px;
  height: 14px;
}

@media (prefers-reduced-motion: reduce) {
  .continue-card,
  .continue-compact__item {
    animation: none;
  }

  /* 帧替换海报的淡入同样收掉：直接换成画面，不演 */
  .continue-compact__thumb--frame .continue-compact__frame {
    animation: none;
  }
}
</style>
