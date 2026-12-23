<script setup lang="ts">
/**
 * F03：字幕预览列表。
 *
 * 只做"把 cue 画出来"这一件事：时间码用工作台自己的 `formatCueTimestamp`（与导出同一份口径，
 * 预览对不上导出才是更糟的错），双语行按换行分两行画——渲染层用 `{{ }}` 插值，
 * 所以模型或 provider 带回的 `<i>` 之类标记不会执行，只会照原样显示；
 * 标记的剥离在入口层（`stripCueMarkup`）已经做完，这里不再二次清洗。
 *
 * 长列表**只画前 `max` 条并说明还剩多少**：整片字幕几千条时，一次性挂满 DOM 会让这页
 * 在低端设备上先卡住"看一眼"这件事本身。
 */
import { computed } from 'vue';

import { formatCueTimestamp } from '@/shared/subtitleCues';
import type { SubtitleCueLike } from '@/types';

const props = withDefaults(defineProps<{ cues: SubtitleCueLike[]; max?: number }>(), { max: 300 });

const shown = computed(() => props.cues.slice(0, props.max));
const hidden = computed(() => Math.max(0, props.cues.length - props.max));
</script>

<template>
  <div class="wb-preview">
    <p v-if="cues.length === 0" class="wb-preview__empty">这条路上还没有字幕可看。</p>
    <ol v-else class="wb-preview__list">
      <li v-for="(cue, index) in shown" :key="`${cue.startSec}-${index}`" class="wb-preview__item">
        <span class="wb-preview__no">{{ index + 1 }}</span>
        <span class="wb-preview__time">{{ formatCueTimestamp(cue.startSec) }} → {{ formatCueTimestamp(cue.endSec) }}</span>
        <span class="wb-preview__text">{{ cue.text }}</span>
      </li>
    </ol>
    <p v-if="hidden > 0" class="wb-preview__more">仅预览前 {{ max }} 条，还有 {{ hidden }} 条在导出的文件里。</p>
  </div>
</template>

<style scoped>
.wb-preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.wb-preview__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  list-style: none;
}

.wb-preview__item {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0 var(--space-2);
  padding-bottom: var(--space-1);
  border-bottom: 1px solid var(--color-border);
}

.wb-preview__item:last-child {
  border-bottom: none;
  padding-bottom: 0;
}

.wb-preview__no,
.wb-preview__time {
  font-size: var(--font-size-10);
  line-height: 1.4;
  color: var(--color-text-tertiary);
}

.wb-preview__time {
  grid-column: 2;
}

.wb-preview__text {
  grid-column: 2;
  font: var(--text-caption);
  color: var(--color-text-primary);
  /* cue 正文里的换行是有意义的双语分行，不能折成一行 */
  white-space: pre-wrap;
  word-break: break-word;
}

.wb-preview__empty,
.wb-preview__more {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
