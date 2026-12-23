<script setup lang="ts">
/**
 * 助手结果区（F02）
 *
 * 纯展示组件：拿到什么念什么，不自己发搜索、不自己跳转。三件事必须说清楚，所以都摆在脸上——
 * 1. **这一轮是怎么来的**：`via` + `note`。走了规则路径就写「本地规则」，不许顶着「AI 推荐」的名头；
 * 2. **本机又过滤了一遍什么**：年份/类型档是硬条件，界面上明写，用户才知道为什么少了几条；
 * 3. **推荐不等于本机有**：`hittable` 三态（已有 / 没有 / 没查）各自一个字，不含糊。
 */
import { computed } from 'vue';

import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import PosterGrid from '@/components/media/PosterGrid.vue';
import { MEDIA_TYPE_LABELS } from '@/components/common/format';
import type { AppErrorShape, AssistantAnswer, AssistantRecommendItem, MediaItem } from '@/types';

const props = defineProps<{
  answer: AssistantAnswer | null;
  /** `search` 动作下本机搜到的条目（已按硬条件过滤） */
  items: MediaItem[];
  searching: boolean;
  searchError: AppErrorShape | null;
}>();

const emit = defineEmits<{
  (e: 'open', item: MediaItem): void;
  (e: 'search-title', title: string): void;
  (e: 'retry'): void;
}>();

const HIT_LABELS: Record<'yes' | 'no' | 'unknown', string> = {
  yes: '片库已有',
  no: '片库没有',
  unknown: '没查',
};

const action = computed(() => props.answer?.action ?? null);
const isSearch = computed(() => action.value?.type === 'search');
const isRecommend = computed(() => action.value?.type === 'recommend');

/** 硬条件药丸：只念本机真正用来过滤的那几格，AI 说了但规则没读出来的也算（合并后进 action） */
const chips = computed<string[]>(() => {
  const filters = props.answer?.filters;
  if (!filters) return [];
  const out: string[] = [];
  if (filters.year !== null) out.push(`${filters.year} 年`);
  if (filters.yearAfter !== null) out.push(`${filters.yearAfter} 年以后`);
  if (filters.kind !== null) out.push(MEDIA_TYPE_LABELS[filters.kind]);
  return out;
});

const searchEmpty = computed(() => isSearch.value && !props.searching && !props.searchError && props.items.length === 0);

/** `clarify` / `unsupported` 两种都只有一句话可念；分开取字段而不是 `action.reason` 兜底，联合类型才守得住 */
const speech = computed(() => {
  const current = action.value;
  if (!current || current.type === 'search' || current.type === 'recommend') return '';
  return current.type === 'clarify' ? current.question : current.reason;
});

function hitTone(item: AssistantRecommendItem): 'yes' | 'no' | 'unknown' {
  if (item.hittable === true) return 'yes';
  return item.hittable === false ? 'no' : 'unknown';
}
</script>

<template>
  <section class="assistant-result" aria-live="polite">
    <p v-if="!answer" class="assistant-result__idle">
      比如：「找一部像《漫长的季节》的悬疑剧，2020 年以后，优先 4K」
    </p>

    <template v-else>
      <p class="assistant-result__via" :class="{ 'assistant-result__via--rules': answer.via === 'rules' }">
        {{ answer.via === 'ai' ? 'AI 解析' : '本地规则解析' }}
        <span v-if="answer.note">· {{ answer.note }}</span>
      </p>

      <!-- search：念出真正投进搜索的词，再列本机结果 -->
      <template v-if="isSearch && action?.type === 'search'">
        <div class="assistant-result__intent">
          <span class="assistant-result__label">搜索词</span>
          <strong class="assistant-result__query">{{ action.query }}</strong>
          <span v-for="chip in chips" :key="chip" class="assistant-chip">{{ chip }}</span>
        </div>
        <p v-if="action.reason" class="assistant-result__reason">{{ action.reason }}</p>

        <div v-if="searching" class="assistant-result__loading" role="status">
          <LoadingSpinner :size="20" />
          <span>正在本机各源搜索…</span>
        </div>
        <ErrorState v-else-if="searchError" :error="searchError" @retry="emit('retry')" />
        <EmptyState
          v-else-if="searchEmpty"
          variant="search"
          title="这个关键词没搜到条目"
          :description="chips.length ? '去掉硬条件再搜一次试试（当前还按这些条件过滤了结果）' : '换一个片名或说法试试'"
          action-text="去搜索页看看"
          @action="emit('search-title', action?.type === 'search' ? action.query : '')"
        />
        <PosterGrid
          v-else
          :items="items"
          :virtual="false"
          :enter-animation="false"
          show-meta
          @select="emit('open', $event)"
        />
      </template>

      <!-- recommend：一条条片名 + 本机片库的对账 -->
      <ul v-else-if="isRecommend && action?.type === 'recommend'" class="assistant-recommends">
        <li v-for="item in action.items" :key="item.title" class="assistant-recommend">
          <div class="assistant-recommend__head">
            <button class="assistant-recommend__title" type="button" @click="emit('search-title', item.title)">
              {{ item.title }}
            </button>
            <span class="assistant-chip" :class="`assistant-chip--${hitTone(item)}`">{{ HIT_LABELS[hitTone(item)] }}</span>
          </div>
          <p v-if="item.year" class="assistant-recommend__year">{{ item.year }}</p>
          <p v-if="item.reason" class="assistant-recommend__reason">{{ item.reason }}</p>
        </li>
      </ul>

      <!-- clarify / unsupported：把话念完，不留半个悬念 -->
      <p v-else-if="speech" class="assistant-result__speech">{{ speech }}</p>
    </template>
  </section>
</template>

<style scoped>
.assistant-result {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.assistant-result__idle {
  margin: 0;
  padding: 0 var(--space-1);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-tertiary);
}

.assistant-result__via {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-info);
}

.assistant-result__via--rules {
  color: var(--color-text-tertiary);
}

.assistant-result__intent {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.assistant-result__label {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.assistant-result__query {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.assistant-result__reason {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.assistant-result__loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-4) 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.assistant-result__speech {
  margin: 0;
  padding: var(--space-3);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-body);
  color: var(--color-text-primary);
}

.assistant-chip {
  /* 浅色主题下 pressed 与 base 同色：靠描边保住药丸形状 */
  display: inline-flex;
  align-items: center;
  padding: 3px var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  font-size: var(--font-size-11);
  line-height: 1.3;
  color: var(--color-text-secondary);
}

.assistant-chip--yes {
  background: var(--color-success-soft);
  color: var(--color-success);
}

.assistant-chip--no {
  background: var(--color-bg-pressed);
  color: var(--color-text-tertiary);
}

.assistant-chip--unknown {
  background: var(--color-warning-soft);
  color: var(--color-warning);
}

.assistant-recommends {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.assistant-recommend {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-elevated);
}

.assistant-recommend__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.assistant-recommend__title {
  min-width: 0;
  padding: 0;
  border: none;
  background: none;
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  text-align: left;
}

.assistant-recommend__title:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.assistant-recommend__title:active {
  opacity: 0.7;
}

.assistant-recommend__year,
.assistant-recommend__reason {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.assistant-recommend__reason {
  color: var(--color-text-secondary);
}
</style>
