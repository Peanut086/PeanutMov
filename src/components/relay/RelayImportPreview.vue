<script setup lang="ts">
/**
 * 接力包导入预览（F06）
 *
 * 只负责「把匹配结果念清楚 + 收集用户要写什么」，不碰任何仓储：确认之前一个字节都不写。
 * 待匹配的条目照样列出来（并且默认勾选）——按方案它们不该被丢掉，进片单等用户以后关联。
 */
import { computed } from 'vue';

import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { COLLECTION_NAME_MAX_LENGTH } from '@/shared/constants';
import { relayDropText, type RelayDropStat, type RelayItem, type RelayPack } from '@/shared/relayPack';
import type { RelayApplyOptions, RelayPlan } from '@/services/relayPackService';
import { formatClock } from '@/shared/time';

const props = defineProps<{
  pack: RelayPack;
  plan: RelayPlan;
  options: RelayApplyOptions;
  /** 解析侧算好的丢弃计数，界面只念不重算 */
  dropped: RelayDropStat;
  /** 与 `plan.entries` 等长的勾选态 */
  included: boolean[];
  /** 本机已有片单，供「并入哪张单」选择 */
  collections: Array<{ id: string; name: string }>;
  /** 候选池的本地片库只扫了一截 */
  poolTruncated: boolean;
  /** 旧版观影口令转来的单条接力 */
  legacy: boolean;
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:options', value: RelayApplyOptions): void;
  (e: 'toggle', index: number): void;
  (e: 'set-all', value: boolean): void;
  (e: 'confirm'): void;
}>();

const KIND_LABEL: Record<string, string> = {
  history: '本机看过',
  favorite: '本机已收藏',
  'collection-item': '本机片单里有',
  'local-work': '本地片库里有',
};

const dropText = computed(() => relayDropText(props.dropped));
const keptCount = computed(() => props.included.filter(Boolean).length);
const canConfirm = computed(() => keptCount.value > 0 || props.options.recreateCollections);

function itemLabel(item: RelayItem): string {
  const parts: string[] = [];
  if (item.year !== null) parts.push(`(${item.year})`);
  if (item.season !== null) parts.push(`第 ${item.season} 季`);
  return parts.length > 0 ? `${item.title} ${parts.join(' ')}` : item.title;
}

function positionLabel(item: RelayItem): string {
  if (item.finished) return '已看完';
  if (item.positionSec === null) return '没带进度';
  const episode = item.episodeNumber === null ? '' : `第 ${item.episodeNumber} 集 · `;
  return `${episode}看到 ${formatClock(item.positionSec)}`;
}

function patch(next: Partial<RelayApplyOptions>): void {
  emit('update:options', { ...props.options, ...next });
}

function currentNewName(): string {
  const target = props.options.itemCollection;
  return target?.mode === 'new' ? target.name : '';
}

function onCollectionMode(mode: 'new' | 'existing' | 'none'): void {
  if (mode === 'none') patch({ itemCollection: null });
  else if (mode === 'existing') patch({ itemCollection: { mode: 'existing', id: props.collections[0]?.id ?? '' } });
  else patch({ itemCollection: { mode: 'new', name: currentNewName() } });
}

const collectionMode = computed<'new' | 'existing' | 'none'>(() => props.options.itemCollection?.mode ?? 'new');
</script>

<template>
  <div class="relay-preview">
    <p v-if="legacy" class="relay-preview__note">
      这是一条旧版观影口令，已按接力条目还原：只有片名、集号与位置，没有片单和片源说明。
    </p>
    <p v-if="dropText" class="relay-preview__warn">{{ dropText }}</p>
    <p v-if="poolTruncated" class="relay-preview__warn">
      本地片库只扫了前一段就没扫完，认不出的条目可能其实在硬盘上——先导入，之后手动关联。
    </p>

    <div class="relay-preview__toolbar">
      <span class="relay-preview__count">
        {{ plan.entries.length }} 条 · 本机认得 {{ plan.entries.filter((entry) => entry.candidate).length }} 条 ·
        已勾 {{ keptCount }}
      </span>
      <div class="relay-preview__toolbar-actions">
        <button class="btn btn--ghost btn--sm" type="button" @click="emit('set-all', true)">全选</button>
        <button class="btn btn--ghost btn--sm" type="button" @click="emit('set-all', false)">全不选</button>
      </div>
    </div>

    <ul class="relay-preview__rows">
      <li v-for="(entry, index) in plan.entries" :key="`${entry.item.title}-${index}`" class="relay-preview__row">
        <button
          class="relay-preview__check"
          :class="{ 'relay-preview__check--on': included[index] }"
          type="button"
          :aria-label="`选择 ${entry.item.title}`"
          :aria-pressed="included[index] ? 'true' : 'false'"
          @click="emit('toggle', index)"
        >
          {{ included[index] ? '✓' : '' }}
        </button>
        <div class="relay-preview__info">
          <div class="relay-preview__title">{{ itemLabel(entry.item) }}</div>
          <div class="relay-preview__meta">{{ positionLabel(entry.item) }}</div>
          <p v-if="entry.item.note" class="relay-preview__hint">对方备注：{{ entry.item.note }}</p>
        </div>
        <div class="relay-preview__match">
          <span v-if="entry.candidate" class="relay-preview__badge relay-preview__badge--hit">
            {{ KIND_LABEL[entry.candidate.kind] ?? '本机有' }}
          </span>
          <span v-else class="relay-preview__badge">待匹配</span>
          <span v-if="entry.alternates > 0" class="relay-preview__dim">另有 {{ entry.alternates }} 处同名</span>
        </div>
      </li>
    </ul>

    <section v-if="plan.unmatched.length" class="relay-preview__panel">
      <h4 class="relay-preview__panel-title">没在本机认出来的 {{ plan.unmatched.length }} 条</h4>
      <p class="relay-preview__panel-desc">
        它们会连同勾选一起进片单，之后你在搜索页找到同一部就能沿用这条位置；不勾选就是不写，不会删对方给的内容。
      </p>
    </section>

    <section v-if="pack.collections.length" class="relay-preview__panel">
      <h4 class="relay-preview__panel-title">对方还带了 {{ pack.collections.length }} 张片单</h4>
      <ul class="relay-preview__mini">
        <li v-for="collection in pack.collections" :key="collection.name">
          {{ collection.name }} · {{ collection.items.length }} 条
          <span v-if="collection.note" class="relay-preview__dim">— {{ collection.note }}</span>
        </li>
      </ul>
    </section>

    <section v-if="pack.sourceHints.length" class="relay-preview__panel">
      <h4 class="relay-preview__panel-title">片源说明</h4>
      <ul class="relay-preview__mini">
        <li v-for="(hint, index) in pack.sourceHints" :key="`${hint.name}-${index}`">
          {{ hint.name }}<span v-if="hint.note" class="relay-preview__dim"> — {{ hint.note }}</span>
        </li>
      </ul>
      <p class="relay-preview__panel-desc">
        说明里不会出现订阅地址：接力包压根不存地址，请照这句话自己去「订阅源」页添加。
      </p>
    </section>

    <section class="relay-preview__options">
      <div class="relay-preview__option">
        <div>
          <div class="relay-preview__option-title">加进收藏</div>
          <div class="relay-preview__option-desc">只有认得出本机在线身份（源 + 条目）的条目才进得了收藏</div>
        </div>
        <ToggleSwitch
          :model-value="options.addFavorites"
          label="加进收藏"
          @update:model-value="patch({ addFavorites: $event })"
        />
      </div>

      <div class="relay-preview__option relay-preview__option--block">
        <div class="relay-preview__option-title">这些条目放哪张片单</div>
        <div class="relay-preview__radio">
          <label><input type="radio" name="relay-collection-mode" :checked="collectionMode === 'new'" @change="onCollectionMode('new')" />新建一张</label>
          <label v-if="collections.length"><input type="radio" name="relay-collection-mode" :checked="collectionMode === 'existing'" @change="onCollectionMode('existing')" />并入已有</label>
          <label><input type="radio" name="relay-collection-mode" :checked="collectionMode === 'none'" @change="onCollectionMode('none')" />不进片单</label>
        </div>
        <input
          v-if="collectionMode === 'new'"
          class="relay-preview__input"
          :value="currentNewName()"
          :maxlength="COLLECTION_NAME_MAX_LENGTH"
          placeholder="新片单名（留空＝接力片单）"
          @input="patch({ itemCollection: { mode: 'new', name: ($event.target as HTMLInputElement).value } })"
        />
        <select
          v-else-if="collectionMode === 'existing'"
          class="relay-preview__input"
          :value="options.itemCollection?.mode === 'existing' ? options.itemCollection.id : ''"
          @change="patch({ itemCollection: { mode: 'existing', id: ($event.target as HTMLSelectElement).value } })"
        >
          <option v-for="collection in collections" :key="collection.id" :value="collection.id">{{ collection.name }}</option>
        </select>
      </div>

      <div v-if="pack.collections.length" class="relay-preview__option">
        <div>
          <div class="relay-preview__option-title">对方的片单另建新单</div>
          <div class="relay-preview__option-desc">只新建、重名自动加后缀，不会改本机已有片单的内容</div>
        </div>
        <ToggleSwitch
          :model-value="options.recreateCollections"
          label="对方的片单另建新单"
          @update:model-value="patch({ recreateCollections: $event })"
        />
      </div>

      <div class="relay-preview__option">
        <div>
          <div class="relay-preview__option-title">写入续播位置</div>
          <div class="relay-preview__option-desc">
            会在观看历史里造出条目，默认不写；写的时候只补本机没记过的位置
          </div>
        </div>
        <ToggleSwitch
          :model-value="options.writeProgress"
          label="写入续播位置"
          @update:model-value="patch({ writeProgress: $event })"
        />
      </div>

      <div v-if="options.writeProgress" class="relay-preview__option">
        <div>
          <div class="relay-preview__option-title">覆盖本机更靠前的位置</div>
          <div class="relay-preview__option-desc">本机已经看得更多时，默认保留本机的</div>
        </div>
        <ToggleSwitch
          :model-value="options.overwriteProgress"
          label="覆盖本机更靠前的位置"
          @update:model-value="patch({ overwriteProgress: $event })"
        />
      </div>
    </section>

    <div class="relay-preview__foot">
      <button class="btn btn--primary btn--md" type="button" :disabled="busy || !canConfirm" @click="emit('confirm')">
        确认导入{{ keptCount > 0 ? `（${keptCount} 条）` : '' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.relay-preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.relay-preview__note,
.relay-preview__warn,
.relay-preview__panel-desc,
.relay-preview__hint,
.relay-preview__dim {
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
  line-height: 1.5;
}
.relay-preview__warn {
  color: var(--color-warning);
}
.relay-preview__toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.relay-preview__count {
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
}
.relay-preview__toolbar-actions {
  display: flex;
  gap: var(--space-2);
}
.relay-preview__rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.relay-preview__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border);
}
.relay-preview__row:last-child {
  border-bottom: none;
}
.relay-preview__check {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 1px solid var(--color-border);
  background: transparent;
  color: transparent;
  font-size: var(--font-size-12);
  line-height: 1;
}
.relay-preview__check--on {
  border-color: var(--color-accent);
  background: var(--color-accent);
  color: var(--color-text-on-brand);
}
.relay-preview__info {
  flex: 1;
  min-width: 0;
}
.relay-preview__title {
  font-size: var(--font-size-14);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.relay-preview__meta {
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
}
.relay-preview__match {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
}
.relay-preview__badge {
  font-size: var(--font-size-11);
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
}
.relay-preview__badge--hit {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
.relay-preview__panel {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.relay-preview__panel-title {
  margin: 0;
  font-size: var(--font-size-14);
  font-weight: 600;
}
.relay-preview__mini {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: var(--font-size-12);
}
.relay-preview__options {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.relay-preview__option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.relay-preview__option--block {
  flex-direction: column;
  align-items: stretch;
}
.relay-preview__option-title {
  font-size: var(--font-size-14);
}
.relay-preview__option-desc {
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
  line-height: 1.5;
}
.relay-preview__radio {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  font-size: var(--font-size-12);
}
.relay-preview__input {
  margin-top: var(--space-2);
  width: 100%;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  background: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font-size: var(--font-size-14);
}
.relay-preview__foot {
  display: flex;
  justify-content: flex-end;
}
</style>
