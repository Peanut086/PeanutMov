<script setup lang="ts">
/**
 * 历史分组卡列表（B2 虚拟化载体）
 *
 * 从 `HistoryView.vue` 拆出来只为一件事：**每个分组各持一份虚拟窗口**。三组共用一个窗口会让
 * sticky 组标题失效（它们会在同一个容器里互相顶），而「今天」通常只有几行、「更早」能有几百行，
 * 按组窗口化刚好让阈值只作用在真会长的那一组上。
 *
 * 事件一律原样上抛，动作仍住在视图里：删除/撤销/展开层点查这些账不在这一层。
 */
import { computed } from 'vue';
import type { HistoryRecord, WorkHistoryRecord } from '@/types';
import WorkHistoryItem from '@/components/media/WorkHistoryItem.vue';
import { useMeasuredRows } from '@/components/media/useMeasuredRows';

const props = defineProps<{
  items: WorkHistoryRecord[];
  /** `id in expanded` 即展开；值 `null` 表示正在按账本点查事实行 */
  expanded: Record<string, HistoryRecord[] | null>;
  removedSourceIds: Set<string>;
}>();

const emit = defineEmits<{
  (e: 'select', record: WorkHistoryRecord, origin?: HTMLElement): void;
  (e: 'menu', record: WorkHistoryRecord): void;
  (e: 'toggle', record: WorkHistoryRecord): void;
  (e: 'play-source', record: HistoryRecord, origin?: HTMLElement): void;
  (e: 'menu-source', record: HistoryRecord): void;
  (e: 'context', kind: 'toggle' | 'detail' | 'download' | 'delete', record: WorkHistoryRecord): void;
  (e: 'context-source', kind: 'detail' | 'download' | 'delete', record: HistoryRecord): void;
}>();

/** 卡片折叠态约 83px（`min-height: 82` + 1px 分隔线）；展开层那几行由逐行测量补上 */
const { listRef, rows, padTop, padBottom } = useMeasuredRows(
  computed(() => props.items),
  { keyOf: (card) => card.id, estimate: 83 },
);
</script>

<template>
  <ul
    ref="listRef"
    class="history-rows"
    :style="{ paddingTop: padTop + 'px', paddingBottom: padBottom + 'px' }"
  >
    <li v-for="card in rows" :key="card.id" :data-vrow="card.id">
      <WorkHistoryItem
        :record="card"
        :expanded="card.id in expanded"
        :sources="expanded[card.id] ?? null"
        :removed-source-ids="removedSourceIds"
        @select="(rec, origin) => emit('select', rec, origin)"
        @toggle="(rec) => emit('toggle', rec)"
        @menu="(rec) => emit('menu', rec)"
        @play-source="(rec, origin) => emit('play-source', rec, origin)"
        @menu-source="(rec) => emit('menu-source', rec)"
        @context="(kind, rec) => emit('context', kind, rec)"
        @context-source="(kind, rec) => emit('context-source', kind, rec)"
      />
    </li>
  </ul>
</template>
