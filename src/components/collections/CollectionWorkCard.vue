<script setup lang="ts">
/**
 * 片单条目卡（HI-02 批次 D）
 *
 * 形状沿用收藏卡（2:3 海报 + 片名 + 一行事实），差别只在**这一张卡替了好几条行**：
 * 折叠后的卡片代表一个作品，所以角标要说的是「几个源」而不是「几条记录」——用户心里的
 * 问题是「这部片我在哪儿能看」，不是「库里给我存了几行」。
 *
 * 两个角标各自只回答一个问题，且都不猜：
 * - `N 个源`：只在真的数出 ≥2 个源时出现。数不出（本机没见过这些源）就不显示，而不是显示「1 个源」
 *   假装知道——`sourceCount` 是读取侧从历史与收藏两张事实表现算的，会随本机数据变。
 * - `起播线索未接上`：只在**整组都没有任何起播线索**且至少一行标了待重关联时出现（折叠层判定）。
 *   一部作品在别的源上能播，就不该在这张卡上挂黄标。
 */
import type { CollectionCard } from '@/services/collectionFold';

import PosterImage from '@/components/common/PosterImage.vue';
import { IMG_W_CARD } from '@/shared/imageSize';
import { mediaTypeLabel } from '@/components/common/format';

const props = defineProps<{ card: CollectionCard }>();

const emit = defineEmits<{
  /** `origin` 供父级做封面共享元素转场（点的是整张卡，转场起点取卡里的海报位） */
  (e: 'select', card: CollectionCard, origin?: HTMLElement): void;
  (e: 'longpress', card: CollectionCard): void;
}>();

let pressTimer: ReturnType<typeof setTimeout> | null = null;

function onPointerDown(): void {
  pressTimer = setTimeout(() => {
    pressTimer = null;
    emit('longpress', props.card);
  }, 500);
}

function cancelPress(): void {
  if (pressTimer !== null) {
    clearTimeout(pressTimer);
    pressTimer = null;
  }
}

function onClick(event: MouseEvent): void {
  if (pressTimer !== null) {
    clearTimeout(pressTimer);
    pressTimer = null;
    return;
  }
  emit('select', props.card, event.currentTarget as HTMLElement);
}
</script>

<template>
  <button
    class="collection-card"
    type="button"
    :aria-label="`${card.title}，${card.year ?? '未知年份'}，${mediaTypeLabel(card.type)}${card.sourceCount > 1 ? `，${card.sourceCount} 个源` : ''}${card.pendingRelink ? '，起播线索未接上' : ''}`"
    @pointerdown="onPointerDown"
    @pointerup="cancelPress"
    @pointerleave="cancelPress"
    @pointercancel="cancelPress"
    @contextmenu.prevent
    @click="onClick"
  >
    <div class="collection-card__frame">
      <PosterImage
        :src="card.posterUrl"
        :alt="card.title"
        :fallback-title="card.title"
        :source-id="card.nav?.sourceId ?? null"
        :width-px="IMG_W_CARD"
      />
      <span v-if="card.sourceCount > 1" class="collection-card__sources">{{ card.sourceCount }} 个源</span>
      <span v-if="card.pendingRelink" class="collection-card__pending">线索未接上</span>
    </div>
    <span class="collection-card__title clamp-2">{{ card.title }}</span>
    <span class="collection-card__meta">
      {{ card.year ?? '未知年份' }} · {{ mediaTypeLabel(card.type) }}
      <template v-if="card.note"> · 有备注</template>
    </span>
  </button>
</template>

<style scoped>
.collection-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: 100%;
  min-width: 0;
  text-align: left;
  transition: transform var(--duration-fast) var(--ease-standard);
}

.collection-card:active {
  transform: scale(0.985);
}

.collection-card__frame {
  position: relative;
  border-radius: var(--radius-card);
  overflow: hidden;
  background-color: var(--color-bg-surface);
}

/* 源数是「好事」，贴右下角：它解释的是这张卡为什么只有一张，而不是卡片出了什么问题 */
.collection-card__sources {
  position: absolute;
  right: var(--space-2);
  bottom: var(--space-2);
  height: 20px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  border-radius: 6px;
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
  font: var(--font-weight-semibold) 10.5px / 1 var(--font-family-number);
}

.collection-card__pending {
  position: absolute;
  top: var(--space-2);
  left: var(--space-2);
  height: 20px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  border-radius: 6px;
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--font-weight-semibold) 10.5px / 1 var(--font-family-base);
}

.collection-card__title {
  font: var(--font-weight-semibold) 13px / 1.35 var(--font-family-base);
  color: var(--color-text-primary);
}

.collection-card__meta {
  font: var(--font-weight-regular) 11px / 1.3 var(--font-family-number);
  color: var(--color-text-tertiary);
}
</style>
