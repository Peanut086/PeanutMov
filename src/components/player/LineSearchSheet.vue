<script setup lang="ts">
/**
 * 台词搜索面板（X6）
 *
 * 在能拿到文本的字幕轨里找一句话，点一下就跳过去；顺手把命中的那句导出台词卡，
 * 或者拿去当 A-B 复读的两个点（X9）——「找到台词 → 回听这句」是一条链，不该让用户自己串。
 *
 * 边界写在界面上：原生引擎选的内嵌轨由 ExoPlayer 渲染，页面只拿到轨道元数据，没有 cue，
 * 这时候不装能搜，直接说换哪种轨才行。
 */
import { computed, ref } from 'vue';

import type { LineCardContent } from '@/services/lineCardService';
import { LINE_SEARCH_LIMIT, searchSubtitleLines, type LineHit } from '@/player/subtitleSearch';
import type { ParsedCue } from '@/player/SrtConverter';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { formatPlayerClock } from '@/shared/time';

const props = defineProps<{
  modelValue: boolean;
  /** 当前轨的台词；空数组 = 这条轨没有可读文本（原生内嵌轨 / 还没解析完） */
  cues: ParsedCue[];
  trackLabel: string | null;
  title: string;
  meta: string | null;
  episodeLabel: string | null;
  duration: number;
  currentTime: number;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'jump', sec: number): void;
  (e: 'set-point', kind: 'a' | 'b', sec: number): void;
  (e: 'export', content: LineCardContent): void;
}>();

const query = ref('');

const result = computed(() => searchSubtitleLines(props.cues, query.value, LINE_SEARCH_LIMIT));
const canSearch = computed(() => props.cues.length > 0);
const emptyReason = computed(() => {
  if (canSearch.value) return '';
  const track = props.trackLabel ? `「${props.trackLabel}」` : '当前轨';
  return `${track}的文本没有到页面这边（原生引擎的内嵌轨由系统播放器渲染）。换成侧车字幕或网络字幕轨就能搜。`;
});
const noHit = computed(
  () => canSearch.value && result.value.hits.length === 0 && result.value.total === 0 && query.value.trim() !== '',
);

/** 命中的词高亮：区间是在原始小写文本上量的，与 `text` 等长，切片即所得 */
function segments(hit: LineHit): Array<{ text: string; on: boolean }> {
  const out: Array<{ text: string; on: boolean }> = [];
  let cursor = 0;
  for (const [from, to] of hit.ranges) {
    if (from > cursor) out.push({ text: hit.text.slice(cursor, from), on: false });
    out.push({ text: hit.text.slice(from, to), on: true });
    cursor = Math.max(cursor, to);
  }
  if (cursor < hit.text.length) out.push({ text: hit.text.slice(cursor), on: false });
  return out;
}

function payloadOf(hit: LineHit): LineCardContent {
  return {
    title: props.title,
    meta: props.meta,
    episodeLabel: props.episodeLabel,
    line: hit.text,
    positionSec: hit.startSec,
    durationSec: props.duration,
  };
}

/** 正在播的那一条：列表长的时候，先看到自己在哪儿 */
function isCurrent(hit: LineHit): boolean {
  return props.currentTime >= hit.startSec && props.currentTime < hit.endSec;
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="台词搜索"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="line-sheet__desc">
      输入记得的半句话，点结果跳到那句的开头；长句记不全就分几个词，词与词之间用空格。
    </p>

    <input
      v-model="query"
      class="input line-sheet__input"
      type="search"
      inputmode="search"
      placeholder="搜台词，如：不疯魔不成活"
      :disabled="!canSearch"
      aria-label="台词关键词"
    />

    <p v-if="!canSearch" class="line-sheet__reason">{{ emptyReason }}</p>

    <template v-else>
      <p v-if="result.truncated" class="line-sheet__count">
        共 {{ result.total }} 处，先显示前 {{ result.hits.length }} 处
      </p>
      <p v-else-if="result.hits.length" class="line-sheet__count">共 {{ result.total }} 处</p>
      <p v-else-if="noHit" class="line-sheet__count">没有匹配的台词</p>

      <ul class="line-sheet__list">
        <li v-for="hit in result.hits" :key="hit.index" class="line-sheet__item">
          <button
            class="line-sheet__main"
            type="button"
            :class="{ 'line-sheet__main--now': isCurrent(hit) }"
            :aria-label="`跳到 ${formatPlayerClock(hit.startSec)}`"
            @click="emit('jump', hit.startSec)"
          >
            <span class="line-sheet__time">{{ formatPlayerClock(hit.startSec) }}</span>
            <span class="line-sheet__text">
              <span v-for="(seg, i) in segments(hit)" :key="i" :class="seg.on ? 'line-sheet__on' : ''">
                {{ seg.text }}
              </span>
            </span>
          </button>
          <div class="line-sheet__acts">
            <button class="btn btn--ghost btn--sm" type="button" @click="emit('set-point', 'a', hit.startSec)">
              设为 A
            </button>
            <button class="btn btn--ghost btn--sm" type="button" @click="emit('set-point', 'b', hit.startSec)">
              设为 B
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :aria-label="`导出 ${formatPlayerClock(hit.startSec)} 这句台词的卡片`"
              @click="emit('export', payloadOf(hit))"
            >
              导卡片
            </button>
          </div>
        </li>
      </ul>
    </template>
  </BottomSheet>
</template>

<style scoped>
.line-sheet__desc {
  margin-bottom: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.line-sheet__input {
  width: 100%;
}

.line-sheet__reason {
  margin-top: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-warning);
}

.line-sheet__count {
  margin-top: var(--space-3);
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-text-tertiary);
}

.line-sheet__list {
  display: flex;
  flex-direction: column;
  margin-top: var(--space-2);
}

.line-sheet__item {
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-divider);
}

.line-sheet__main {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
  color: var(--color-text-primary);
}

.line-sheet__main--now .line-sheet__time {
  color: var(--color-success);
}

.line-sheet__time {
  flex: 0 0 auto;
  min-width: 74px;
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

.line-sheet__text {
  min-width: 0;
  font: var(--text-body);
  line-height: 1.5;
}

.line-sheet__on {
  color: var(--color-brand-text);
  font-weight: 600;
  background: var(--color-brand-soft);
  border-radius: var(--radius-sm);
}

.line-sheet__acts {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
</style>
