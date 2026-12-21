<script setup lang="ts">
/**
 * C2 数据一致性巡检面板（E5）
 *
 * 挂在健康中心里，与「确定性坏源账本」「崩溃隔离名单」并列：那两块讲的都是**外部世界**
 * （源装不上、进程怎么死的），这一块讲的是**本机库的账**——条目、历史、下载产物、手动合并边
 * 之间断掉的关系。判据与立场全部在 `dataConsistencyService`，这里只负责念与按。
 *
 * 三条界面口径：
 * - **未知要显式说未知**：台账触顶的判据 `count` 是 `null`，界面写「未判」，不写 0；
 * - **没命中的判据不占屏**：只列有问题的与判不了的，全绿时收成一行结论；
 * - **删除一律先确认再动手**，并当场说明「可撤销 + 保留 7 天」——巡检的修复是整理，
 *   不是清理空间，用户必须知道退路在哪。
 */
import { computed, onMounted, ref } from 'vue';

import { useToast } from '@/composables/useToast';
import {
  dataConsistencyService,
  type ConsistencyFinding,
  type ConsistencyReport,
  type ConsistencyRepairKind,
  type ConsistencyUndoEntry,
} from '@/services/dataConsistencyService';
import { useUiStore } from '@/stores/uiStore';

const REPAIR_LABELS: Record<ConsistencyRepairKind, string> = {
  'orphan-media': '删除无主条目',
  'dangling-history': '删除无法解析的历史',
  'stale-merge-edge': '删除空转合并关系',
  'loop-merge-edge': '删除回环合并关系',
};

const ui = useUiStore();
const toast = useToast();

const report = ref<ConsistencyReport | null>(null);
const undoEntries = ref<ConsistencyUndoEntry[]>([]);
const loaded = ref(false);
const busy = ref<string | null>(null);

/** 有问题的 + 判不了的都要露面；干净的判据不占屏 */
const shown = computed<ConsistencyFinding[]>(() =>
  (report.value?.findings ?? []).filter((item) => (item.count ?? 0) > 0 || item.evidence === 'unavailable'),
);

const hitCount = computed(() => shown.value.filter((item) => (item.count ?? 0) > 0).length);

async function refresh(): Promise<void> {
  try {
    const [next, undo] = await Promise.all([
      dataConsistencyService.inspect(),
      dataConsistencyService.listUndoEntries(),
    ]);
    report.value = next;
    undoEntries.value = undo;
    loaded.value = true;
  } catch (e) {
    toast.error(`巡检失败：${(e as Error).message}`);
  }
}

async function repair(item: ConsistencyFinding): Promise<void> {
  if (busy.value !== null) return;
  const kind = item.kind as ConsistencyRepairKind;
  const ok = await ui.confirm({
    title: `${REPAIR_LABELS[kind]}（${item.count ?? 0} 条）？`,
    message: '删除后可在本卡「撤销」里原样放回，记录保留 7 天。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  busy.value = kind;
  try {
    const result = await dataConsistencyService.repair(kind);
    if (result.removed > 0) toast.success(result.message);
    else toast.info(result.message);
    await refresh();
  } catch (e) {
    toast.error(`修复失败：${(e as Error).message}`);
  } finally {
    busy.value = null;
  }
}

async function runSelfCheck(): Promise<void> {
  if (busy.value !== null) return;
  busy.value = 'artifact';
  try {
    const result = await dataConsistencyService.runArtifactSelfCheck();
    toast.success(`自检完成：扫 ${result.scanned} 条，新判疑 ${result.detected} 条，解除 ${result.cleared} 条`);
    await refresh();
  } catch (e) {
    toast.error(`自检失败：${(e as Error).message}`);
  } finally {
    busy.value = null;
  }
}

async function undo(entry: ConsistencyUndoEntry): Promise<void> {
  if (busy.value !== null) return;
  busy.value = entry.id;
  try {
    const result = await dataConsistencyService.restoreUndo(entry.id);
    if (result.restored > 0) toast.success(result.message);
    else toast.info(result.message);
    await refresh();
  } catch (e) {
    toast.error(`撤销失败：${(e as Error).message}`);
  } finally {
    busy.value = null;
  }
}

function countOf(item: ConsistencyFinding): string {
  if (item.evidence === 'unavailable') return '未判';
  return `${item.count} 条`;
}

onMounted(() => {
  void refresh();
});

defineExpose({ refresh });
</script>

<template>
  <section v-if="loaded && report" class="consistency" aria-labelledby="consistency-title">
    <div class="consistency__head">
      <h2 id="consistency-title" class="section-title">数据一致性巡检</h2>
      <span class="consistency__meta">{{ report.elapsedMs }}ms · {{ hitCount }} 项待处理</span>
    </div>

    <p class="consistency__note">
      台账：条目 {{ report.census.media }} · 历史 {{ report.census.history }} · 下载
      {{ report.census.downloads }} · 本地作品 {{ report.census.localWorks }} · 合并边
      {{ report.census.mergeEdges }}。任一份超过 20000 行时该判据本轮不判（宁可说没扫，不说没有）。
      <template v-if="report.overCap.length > 0"> 本轮未扫：{{ report.overCap.join('、') }}。</template>
    </p>

    <p v-if="shown.length === 0" class="consistency__clean">六条判据均未命中，库内引用关系自洽。</p>

    <ul v-else class="consistency__list">
      <li v-for="item in shown" :key="item.kind" class="consistency__finding">
        <div class="consistency__finding-head">
          <span class="consistency__label">{{ item.label }}</span>
          <span class="consistency__count">{{ countOf(item) }}</span>
        </div>
        <p class="consistency__detail">{{ item.detail }}</p>
        <ul v-if="item.items.length > 0" class="consistency__items">
          <li v-for="row in item.items" :key="row.id" class="consistency__item">
            <span class="consistency__item-name">{{ row.label }}</span>
            <span v-if="row.note" class="consistency__item-note">{{ row.note }}</span>
          </li>
          <li v-if="item.truncated" class="consistency__item-more">明细仅列前 {{ item.items.length }} 条</li>
        </ul>
        <div class="consistency__actions">
          <button
            v-if="item.repairable"
            class="btn btn--secondary btn--sm"
            type="button"
            :disabled="busy !== null"
            @click="repair(item)"
          >
            {{ busy === item.kind ? '处理中…' : REPAIR_LABELS[item.kind as ConsistencyRepairKind] }}
          </button>
          <button
            v-if="item.kind === 'suspect-artifact'"
            class="btn btn--secondary btn--sm"
            type="button"
            :disabled="busy !== null"
            @click="runSelfCheck"
          >
            {{ busy === 'artifact' ? '自检中…' : '跑一轮字节自检' }}
          </button>
          <span v-if="!item.repairable && item.kind !== 'suspect-artifact'" class="consistency__readonly">
            仅报告，不提供修复
          </span>
        </div>
      </li>
    </ul>

    <div v-if="undoEntries.length > 0" class="consistency__undo">
      <span class="consistency__undo-title">可撤销的修复（保留 7 天）</span>
      <div v-for="entry in undoEntries" :key="entry.id" class="consistency__undo-row">
        <span class="consistency__item-name">
          {{ REPAIR_LABELS[entry.kind] }} ·
          {{ entry.media.length || entry.history.length || entry.edges.length }} 条 ·
          {{ new Date(entry.at).toLocaleString() }}
        </span>
        <button
          class="btn btn--secondary btn--sm"
          type="button"
          :disabled="busy !== null"
          @click="undo(entry)"
        >
          {{ busy === entry.id ? '放回中…' : '放回' }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.consistency {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.consistency__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.consistency__meta {
  flex: 0 0 auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.consistency__note,
.consistency__clean,
.consistency__detail {
  font: var(--text-caption);
  line-height: 1.65;
  color: var(--color-text-tertiary);
  margin: 0;
}

.consistency__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.consistency__finding {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-base);
}

.consistency__finding-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.consistency__label {
  font: var(--text-label);
  color: var(--color-text-primary);
}

.consistency__count {
  flex: 0 0 auto;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.consistency__items {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.consistency__item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.consistency__item-name {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  min-width: 0;
  overflow-wrap: anywhere;
}

.consistency__item-note,
.consistency__item-more {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  flex: 0 0 auto;
}

.consistency__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.consistency__readonly {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.consistency__undo {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: var(--border-default);
}

.consistency__undo-title {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.consistency__undo-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
</style>
