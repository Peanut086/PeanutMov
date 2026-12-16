<script setup lang="ts">
/**
 * 作品级历史卡（HI-01 决策 W1/W6，页面蓝图 §8）
 *
 * 一行 = 一部作品，不是「某个源的某条记录」：卡面说的是「这部看到哪了」，各源分别看到哪
 * 收在展开层里，展开时按卡上的账本实时读事实行（不把各源摘要固化进投影）。
 * 视觉沿用 `HistoryListItem` 的那一套（行高、海报槽、进度条、相对时间），只是多了展开臂。
 */
import { computed } from 'vue';
import type { HistoryRecord, WorkHistoryRecord } from '@/types';
import { formatClock, formatProgress, formatRelativeTime } from '@/shared/time';

import PosterImage from '@/components/common/PosterImage.vue';
import HistoryListItem from '@/components/media/HistoryListItem.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import UiContextMenu, { type UiContextMenuItem } from '@/components/ui/UiContextMenu.vue';
import { canHover } from '@/composables/useHoverUi';
import { IMG_W_INLINE } from '@/shared/imageSize';
import { toPercent } from '@/components/common/format';

const props = withDefaults(
  defineProps<{
    record: WorkHistoryRecord;
    /** 是否展开（决定箭头朝向与展开层是否渲染） */
    expanded: boolean;
    /** 展开层的内容；`null` 表示还没读到（首次展开要按账本点查事实行） */
    sources?: HistoryRecord[] | null;
    /** 源已被删除的那些 `sourceId`（卡与行都要标出来，AC-35） */
    removedSourceIds?: Set<string>;
  }>(),
  { sources: null, removedSourceIds: () => new Set<string>() },
);

const emit = defineEmits<{
  /** `origin` 供父级做封面共享元素转场（点击的整行按钮） */
  (e: 'select', record: WorkHistoryRecord, origin?: HTMLElement): void;
  (e: 'menu', record: WorkHistoryRecord): void;
  (e: 'toggle', record: WorkHistoryRecord): void;
  (e: 'play-source', record: HistoryRecord, origin?: HTMLElement): void;
  (e: 'menu-source', record: HistoryRecord): void;
  /** B7 · 作品卡右键菜单的动作（展开/详情/下载/删除整部） */
  (e: 'context', kind: 'toggle' | 'detail' | 'download' | 'delete', record: WorkHistoryRecord): void;
  /** B7 · 展开层里单条源行右键动作，原样上抛给 HistoryView */
  (e: 'context-source', kind: 'detail' | 'download' | 'delete', record: HistoryRecord): void;
}>();

/* B7 · 作品卡右键菜单镜像既有 ⋯ 弹层的四项动作；触屏透传插槽，⋯ 与展开臂的既有行为不动 */
const menuEnabled = canHover();
const CARD_MENU = computed<UiContextMenuItem[]>(() => [
  { id: 'toggle', label: props.expanded ? '收起各源进度' : '展开各源进度' },
  { id: 'detail', label: '查看详情' },
  { id: 'download', label: '下载' },
  { id: 'delete', label: '删除整部作品', danger: true, separatorBefore: true },
]);
function onCardContext(id: string): void {
  emit('context', id as 'toggle' | 'detail' | 'download' | 'delete', props.record);
}
</script>

<template>
  <UiContextMenu :items="CARD_MENU" :enabled="menuEnabled" label="历史记录操作" @select="onCardContext">
  <div class="work-row" :data-expanded="expanded">
    <button
      class="work-row__main"
      type="button"
      @click="emit('select', record, $event.currentTarget as HTMLElement)"
    >
      <span class="work-row__poster">
        <PosterImage
          :src="record.posterUrl"
          :alt="record.title ?? '未知作品'"
          :fallback-title="record.title ?? '未知'"
          :cover-key="record.nav?.mediaId ?? record.id"
          :source-id="record.nav?.sourceId ?? null"
          :width-px="IMG_W_INLINE"
        />
      </span>

      <span class="work-row__body">
        <span class="work-row__title truncate-1">{{ record.title ?? '未知作品' }}</span>
        <span class="work-row__sub truncate-1">
          <template v-if="record.season !== null">第 {{ record.season }} 季 · </template>
          <template v-if="record.episodeNumber > 0">第 {{ record.episodeNumber }} 集 · </template>
          <template v-if="record.finished">已看完</template>
          <template v-else>看到 {{ formatClock(record.positionSec) }}</template>
          <template v-if="record.nav === null"> · 无法直接起播</template>
          <template v-else-if="record.nav.sourceId && removedSourceIds.has(record.nav.sourceId)">
            · 源已移除
          </template>
        </span>

        <span
          class="work-row__progress"
          role="progressbar"
          :aria-valuenow="toPercent(record.progress)"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-label="`已观看 ${formatProgress(record.progress)}`"
        >
          <span
            class="work-row__progress-fill"
            :style="{ width: `${Math.max(2, toPercent(record.progress))}%` }"
          />
        </span>

        <span class="work-row__time">
          {{ formatRelativeTime(record.updatedAt) }}
          <template v-if="record.historyIds.length > 1"> · {{ record.historyIds.length }} 个源</template>
        </span>
      </span>
    </button>

    <button
      class="work-row__expand"
      type="button"
      :aria-expanded="expanded"
      :aria-label="expanded ? '收起各源进度' : '展开各源进度'"
      @click.stop="emit('toggle', record)"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path :d="sources === null ? 'M8 10l4 4 4-4' : 'M16 14l-4-4-4 4'" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <button
      class="work-row__menu"
      type="button"
      aria-label="更多操作"
      @click.stop="emit('menu', record)"
    >
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5.5" cy="12" r="1.6" />
        <circle cx="12" cy="12" r="1.6" />
        <circle cx="18.5" cy="12" r="1.6" />
      </svg>
    </button>
  </div>
  </UiContextMenu>

  <!-- 展开层：决策 W6——各源进度实时读事实行，卡片只记账不存摘要 -->
  <ul v-if="sources !== null" class="work-row__sources">
    <li v-if="sources.length === 0" class="work-row__sources-empty">
      这些记录已被清理，没有可展示的各源进度
    </li>
    <li v-for="rec in sources" :key="rec.id">
      <HistoryListItem
        :record="rec"
        :source-removed="removedSourceIds.has(rec.sourceId)"
        @select="(row, origin) => emit('play-source', row, origin)"
        @menu="(row) => emit('menu-source', row)"
        @context="(kind, row) => emit('context-source', kind, row)"
      />
    </li>
  </ul>
  <div v-if="expanded && sources === null" class="work-row__sources-loading" role="status">
    <LoadingSpinner :size="16" />
    <span>正在读取各源进度…</span>
  </div>
</template>

<style scoped>
.work-row {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  border-bottom: 1px solid var(--color-divider);
}

.work-row__main {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex: 1 1 auto;
  min-width: 0;
  min-height: 82px;
  padding: var(--space-3) 0;
  text-align: left;
  border-radius: var(--radius-md);
}

.work-row__main:active {
  background-color: var(--color-overlay-subtle);
}

.work-row__poster {
  flex: 0 0 auto;
  width: 46px;
  border-radius: 9px;
  overflow: hidden;
}

.work-row__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  flex: 1 1 auto;
  min-width: 0;
}

.work-row__title {
  font: var(--font-weight-semibold) 14px / 1.35 var(--font-family-base);
  color: var(--color-text-primary);
}

.work-row__sub {
  font: var(--font-weight-regular) 11.5px / 1.4 var(--font-family-base);
  color: var(--color-text-tertiary);
}

.work-row__progress {
  display: block;
  height: 3px;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-track);
  overflow: hidden;
  margin-top: var(--space-1);
}

.work-row__progress-fill {
  display: block;
  height: 100%;
  border-radius: inherit;
  background-color: var(--color-brand);
}

.work-row__time {
  font: var(--font-weight-regular) 11px / 1.4 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.work-row__expand,
.work-row__menu {
  flex: 0 0 auto;
  width: 40px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--color-text-tertiary);
}

.work-row__expand svg,
.work-row__menu svg {
  width: 20px;
  height: 20px;
}

.work-row__sources {
  padding: var(--space-1) 0 var(--space-2) var(--space-6);
  border-bottom: 1px solid var(--color-divider);
}

.work-row__sources :deep(.history-row) {
  border-bottom-color: transparent;
}

.work-row__sources-empty {
  padding: var(--space-2) 0;
  font: var(--font-weight-regular) 11.5px / 1.5 var(--font-family-base);
  color: var(--color-text-tertiary);
}

.work-row__sources-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) 0 var(--space-2) var(--space-6);
  font: var(--font-weight-regular) 11.5px / 1.4 var(--font-family-base);
  color: var(--color-text-tertiary);
}
</style>
