<script setup lang="ts">
/**
 * 离线片单台账（F04）
 *
 * 下载页的一节，不是第二份进度表：每行只念片单自己知道的事（几集、多大、什么时候生成的、
 * 上一次入队的结论），完成度一律取 `offlinePlanService.listPlans()` 按 `downloads` 现算的状态。
 *
 * 「入队」按钮直接对已落库的 `draft` 行调用 `confirmPlan`：那条路径每次重新取址，
 * 所以隔几天再点也不会造出地址过期的死任务。删除只删片单行，不碰已建的任务——
 * 用户删的是这张计划，不是他正在下的东西。
 */
import { computed, onMounted, ref } from 'vue';

import IconTrash from '@/components/icons/IconTrash.vue';
import { formatBytes } from '@/components/common/format';
import { useOfflinePlanStore } from '@/stores/offlinePlanStore';
import { useToast } from '@/composables/useToast';
import { toErrorShape } from '@/shared/errors';
import type { OfflinePlanRecord, OfflinePlanStatus } from '@/types';

const plans = useOfflinePlanStore();
const toast = useToast();

/** 一次只放一行进出队：入队是整批取址，两行并发会各自按同一份余数算预算（按钮全置灰就是这条闸门的样子） */
const busyId = ref<string | null>(null);
const rows = computed<OfflinePlanRecord[]>(() => plans.plans);

// 自取自重：台账只有这一处读者，让 DownloadsView 再订一遍 store 就多一个刷新口子。
// 失败不弹 toast——`state === 'error'` 时整节隐身，读不到就等于没用过这个功能。
onMounted(() => void plans.load());

const STATUS_LABEL: Record<OfflinePlanStatus, string> = {
  draft: '未入队',
  queued: '下载中',
  completed: '已下完',
  partial: '部分完成',
  failed: '未排进',
};

function labelOf(row: OfflinePlanRecord): string {
  const mode = row.mode === 'hours' ? `${row.targetHours ?? 0} 小时` : `${row.requestedCount ?? 0} 集`;
  const bytes = row.estimatedBytes === null ? '体积待复检' : `约 ${formatBytes(row.estimatedBytes)}`;
  return `${row.episodeIds.length} 集 · ${mode}预算 · ${bytes}`;
}

function timeOf(value: number): string {
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function enqueue(row: OfflinePlanRecord): Promise<void> {
  if (busyId.value) return;
  busyId.value = row.id;
  try {
    const result = await plans.confirm(row.id);
    if (result.created + result.skipped === 0) {
      toast.error(result.rejectedMessage ?? '没有集排进下载队列');
    } else {
      toast.success(`已排入 ${result.created} 集${result.rejected > 0 ? `，${result.rejected} 集被拒` : ''}`);
    }
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyId.value = null;
  }
}

async function remove(row: OfflinePlanRecord): Promise<void> {
  if (busyId.value) return;
  busyId.value = row.id;
  try {
    await plans.remove(row.id);
    toast.success(`已删除片单「${row.title}」，下载任务不受影响`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyId.value = null;
  }
}
</script>

<template>
  <!-- 没有片单时整节隐身：这节是「用过的东西的回执」，常驻一张空表只会让下载页多一块死 UI -->
  <section v-if="rows.length" class="ops-ledger" aria-label="离线片单">
    <div class="ops-ledger__head">
      <span class="ops-ledger__title">离线片单</span>
      <span class="ops-ledger__count">{{ rows.length }} 张 · 进度以下载任务为准</span>
    </div>
    <ul class="ops-ledger__list">
      <li v-for="row in rows" :key="row.id" class="ops-row">
        <div class="ops-row__main">
          <p class="ops-row__title">{{ row.title }}</p>
          <p class="ops-row__meta">
            <span :class="`ops-row__status ops-row__status--${row.status}`">{{ STATUS_LABEL[row.status] }}</span>
            {{ labelOf(row) }} · {{ timeOf(row.createdAt) }}
          </p>
          <p v-if="row.lastError" class="ops-row__error">{{ row.lastError }}</p>
        </div>
        <div class="ops-row__actions">
          <button
            v-if="row.status === 'draft' || row.status === 'failed'"
            class="btn btn--secondary btn--sm"
            type="button"
            :disabled="busyId !== null"
            @click="enqueue(row)"
          >
            入队
          </button>
          <button
            class="ops-row__delete"
            type="button"
            :disabled="busyId !== null"
            :aria-label="`删除片单 ${row.title}`"
            @click="remove(row)"
          >
            <IconTrash :size="16" />
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.ops-ledger {
  margin-top: var(--space-4);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-elevated);
}

.ops-ledger__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.ops-ledger__title {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.ops-ledger__count {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-ledger__list {
  display: flex;
  flex-direction: column;
}

.ops-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-top: 1px solid var(--color-divider);
}

.ops-row__main {
  flex: 1;
  min-width: 0;
}

.ops-row__title {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--text-body);
  color: var(--color-text-primary);
}

.ops-row__meta {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-row__error {
  margin: 2px 0 0;
  font: var(--text-caption);
  color: var(--color-danger);
}

.ops-row__status {
  padding: 1px var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  color: var(--color-text-secondary);
}

.ops-row__status--queued {
  background: var(--color-info-soft);
  color: var(--color-info);
}

.ops-row__status--completed {
  background: var(--color-success-soft);
  color: var(--color-success);
}

.ops-row__status--partial {
  background: var(--color-warning-soft);
  color: var(--color-warning);
}

.ops-row__status--failed {
  background: var(--color-danger-soft);
  color: var(--color-danger);
}

.ops-row__actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}

.ops-row__delete {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--color-text-tertiary);
}
</style>
