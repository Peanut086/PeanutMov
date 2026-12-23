<script setup lang="ts">
/**
 * F10 版本侦探：一个版本的对比卡（2026-12-22）
 *
 * 这张卡的存在理由只有一个：**把给分依据摊开**。只写「推荐」的界面等于让用户信一个黑箱，
 * 而版本选择真正要看的恰恰是「这次凭什么」——所以五个维度按满分逐项列出分数与一句成因，
 * 每个读数再带上证据档（实测 / 推断 / 没探到）。卡片不做任何判断，也不提供删除：
 * 推荐 ≠ 处置，删哪个版本永远是用户在文件那边的决定。
 */
import { computed } from 'vue';

import { formatBytes } from '@/components/common/format';
import type { DetectiveEvidenceTier, DetectiveRow } from '@/types/versionDetective';

const props = defineProps<{ row: DetectiveRow; best?: boolean; busy?: boolean }>();
const emit = defineEmits<{ (e: 'play', versionId: string): void }>();

const KIND_LABEL: Record<DetectiveRow['profile']['kind'], string> = {
  library: '片库文件',
  download: '已下载',
  online: '在线源',
};

/** 证据档的措辞要短到能塞进角标，但「没探到」不许写成「不行」 */
const TIER_LABEL: Record<DetectiveEvidenceTier, string> = {
  measured: '实测',
  inferred: '推断',
  missing: '未探到',
};

const profile = computed(() => props.row.profile);
const score = computed(() => props.row.score);
const kindLabel = computed(() => KIND_LABEL[profile.value.kind]);
const playable = computed(() => profile.value.availability === 'available');
const sizeText = computed(() =>
  profile.value.sizeBytes === null ? null : formatBytes(profile.value.sizeBytes),
);
const facts = computed(() => profile.value.facts.slice(0, 8));
</script>

<template>
  <li class="vcard" :class="{ 'vcard--best': best }">
    <div class="vcard-head">
      <div class="vcard-title">
        <p class="vcard-name">{{ profile.label }}</p>
        <p class="vcard-sub">
          <span class="vcard-kind">{{ kindLabel }}</span>
          <span v-if="profile.origin" class="vcard-origin">{{ profile.origin }}</span>
          <span v-if="profile.preferred" class="vcard-preferred">你上次选的</span>
          <span v-if="best" class="vcard-best">本轮推荐</span>
        </p>
        <p v-if="profile.headline" class="vcard-headline">{{ profile.headline }}</p>
      </div>
      <div class="vcard-total" :aria-label="`总分 ${score.total}`">
        <strong>{{ score.total }}</strong>
        <span>/ 100</span>
      </div>
    </div>

    <ul class="vcard-dims" data-test="card-dims">
      <li v-for="dim in score.dimensions" :key="dim.key" class="vcard-dim">
        <span class="vcard-dim-label">{{ dim.label }}</span>
        <span class="vcard-dim-bar" :style="{ '--fill': `${Math.round((dim.points / dim.weight) * 100)}%` }">
          <i :style="{ width: `${Math.round((dim.points / dim.weight) * 100)}%` }" />
        </span>
        <span class="vcard-dim-tier" :class="`vcard-dim-tier--${dim.tier}`">{{ TIER_LABEL[dim.tier] }}</span>
        <span class="vcard-dim-points">{{ dim.points }} / {{ dim.weight }}</span>
        <p class="vcard-dim-reason">{{ dim.reason }}</p>
      </li>
    </ul>

    <dl v-if="facts.length" class="vcard-facts" data-test="card-facts">
      <div v-for="fact in facts" :key="fact.key" class="vcard-fact">
        <dt>{{ fact.key }}</dt>
        <dd>
          {{ fact.value }}
          <span class="vcard-fact-tier" :class="`vcard-fact-tier--${fact.tier}`">{{ TIER_LABEL[fact.tier] }}</span>
        </dd>
      </div>
    </dl>

    <div class="vcard-foot">
      <p class="vcard-note">
        <span v-if="sizeText">体积 {{ sizeText }}</span>
        <span v-if="profile.bitrateMbps !== null">· 估算 {{ profile.bitrateMbps }} Mbps</span>
        <span v-if="profile.recentFailRate !== null">· 最近失败率 {{ Math.round(profile.recentFailRate * 100) }}%</span>
      </p>
      <button
        class="vcard-play"
        type="button"
        data-test="card-play"
        :disabled="!playable || busy === true"
        @click="emit('play', profile.versionId)"
      >
        {{ playable ? '播这个版本' : '现在播不了' }}
      </button>
    </div>
  </li>
</template>

<style scoped>
.vcard {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
  list-style: none;
}

.vcard--best {
  border-color: var(--color-accent);
}

.vcard-head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}

.vcard-title {
  flex: 1;
  min-width: 0;
}

.vcard-name {
  margin: 0;
  font: var(--text-body);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.vcard-sub {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 4px 0 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.vcard-kind,
.vcard-preferred {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  color: var(--color-text-secondary);
}

/* 品牌色只留给「本轮推荐」这一格：三枚角标同色等于没有重点 */
.vcard-best {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--color-brand-soft);
  color: var(--color-accent);
  font-weight: var(--font-weight-semibold);
}

.vcard-headline {
  margin: 6px 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.vcard-total {
  flex: none;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.vcard-total strong {
  font: var(--text-title-3);
  color: var(--color-text-primary);
}

.vcard-dims {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 四列各归一位：证据档固定宽度，分数靠右对齐，成因缩到量条下方，整列才扫得动 */
.vcard-dim {
  display: grid;
  grid-template-columns: 5.5em minmax(0, 1fr) 3.6em 4.5em;
  align-items: center;
  gap: 4px var(--space-2);
}

.vcard-dim-label {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.vcard-dim-bar {
  position: relative;
  height: 4px;
  border-radius: var(--radius-pill);
  background: var(--color-divider);
}

.vcard-dim-bar i {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: inherit;
  background: var(--color-accent);
}

.vcard-dim-points {
  justify-self: end;
  font: var(--text-caption);
  font-variant-numeric: tabular-nums;
  color: var(--color-text-primary);
}

.vcard-dim-tier,
.vcard-fact-tier {
  padding: 0 4px;
  border-radius: var(--radius-pill);
  font-size: var(--font-size-11);
  line-height: 16px;
  color: var(--color-text-tertiary);
  background: var(--color-divider);
}

.vcard-dim-tier {
  justify-self: center;
  text-align: center;
}

.vcard-dim-tier--measured,
.vcard-fact-tier--measured {
  color: var(--color-success);
}

/* 「未探到」是没有证据，不是坏消息：用更空的一档，别和警告同色 */
.vcard-dim-tier--missing,
.vcard-fact-tier--missing {
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--color-border-strong);
  color: var(--color-text-disabled);
}

.vcard-dim-reason {
  grid-column: 2 / -1;
  margin: 0 0 4px;
  font: var(--text-caption);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

.vcard-facts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(15em, 1fr));
  gap: 2px var(--space-3);
  margin: 0;
  padding: var(--space-2) 0 0;
  border-top: 1px solid var(--color-divider);
}

.vcard-fact {
  display: flex;
  gap: var(--space-2);
  align-items: baseline;
}

.vcard-fact dt {
  /* 标签等宽，读数才成列：否则每行的值都从不同位置开始 */
  flex: none;
  width: 4.5em;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.vcard-fact dd {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.vcard-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.vcard-note {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.vcard-play {
  flex: none;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-pill);
  background: var(--color-brand-soft);
  font: var(--text-caption);
  color: var(--color-accent);
}

.vcard-play:disabled {
  opacity: 0.6;
}
</style>
