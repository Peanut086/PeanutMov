<script setup lang="ts">
/**
 * F09：一条 TMDB 候选（"这部不对，我自己挑"那条路里的一个选项）。
 *
 * 只做展示与一次上抛，不带任何判断：选谁由用户在界面上定，落账与取详情都在
 * `metadataScrapeService.applyCandidate`。三格信息是挑片真正要看的——片名、年份、
 * 与本机目录名的相似度；TMDB 编号放在次要位置，供用户对账官网。
 *
 * 刻意**不加载海报**：`poster_path` 是 TMDB 的图片地址，取它就要在刮削之外再开一条
 * 外发图片请求，而这一页刚问过用户"愿不愿意把片名发给 TMDB"。
 */
import { computed } from 'vue';
import type { ScrapeCandidate } from '@/types';

const props = defineProps<{ candidate: ScrapeCandidate; busy?: boolean }>();
const emit = defineEmits<{ (e: 'pick', candidate: ScrapeCandidate): void }>();

const kindText = computed(() => (props.candidate.mediaKind === 'movie' ? '电影' : '剧集'));
/** 相似度是本机片名算出来的，不是 TMDB 给的相关度——界面上要说成"像多少" */
const scoreText = computed(() => `像 ${Math.round(Math.max(0, props.candidate.score) * 100)}%`);
const subText = computed(() => {
  const year = props.candidate.year ?? '年份未知';
  const original = props.candidate.originalTitle && props.candidate.originalTitle !== props.candidate.title
    ? ` · ${props.candidate.originalTitle}`
    : '';
  return `${kindText.value} · ${year}${original}`;
});
</script>

<template>
  <li class="cand">
    <div class="cand-main">
      <p class="cand-title">{{ candidate.title }}</p>
      <p class="cand-sub">{{ subText }}</p>
      <p class="cand-meta">{{ scoreText }} · TMDB {{ candidate.tmdbId }}</p>
    </div>
    <button
      class="cand-pick"
      type="button"
      data-test="candidate-pick"
      :disabled="busy === true"
      @click="emit('pick', candidate)"
    >
      就这条
    </button>
  </li>
</template>

<style scoped>
.cand {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
  list-style: none;
}

.cand-main {
  flex: 1;
  min-width: 0;
}

.cand-title {
  margin: 0;
  font: var(--text-body);
  font-weight: 600;
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.cand-sub {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.cand-meta {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.cand-pick {
  flex: none;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-pill);
  background: var(--color-brand-soft);
  font: var(--text-caption);
  color: var(--color-accent);
}

.cand-pick:disabled {
  opacity: 0.6;
}
</style>
