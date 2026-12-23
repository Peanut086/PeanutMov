<script setup lang="ts">
/**
 * 离线片单确认面板（F04）
 *
 * 存在的理由只有一句：**生成不等于下载**。所以面板分两段——先按预算算一份计划，
 * 再把「几集 / 多大 / 空间够不够 / 哪几集估不出来」摊开，用户点「确认入队」才有任务。
 * 服务侧的 `buildDraft` 全程只读，生成阶段唯一的写入是台账那一行 `draft`——不会碰 `downloads`。
 *
 * 三条界面口径：
 * 1. **估不出就说不确定**，不拿 0 或均值冒充：`estimatedBytes` 为 `null` 说「体积待复检」，
 *    `unknownBytesCount > 0` 单列一条，因为「未知」意味着实际可能更大，而 0 意味着不占空间。
 * 2. **时长档与体积档分开设**：集数/小时是「要看多久」，`maxBytes` 是「装得下多少」，
 *    合并成一个控件就没法回答「6 小时装不装得进剩余空间」。
 * 3. **模式只有两种**（接下来几集 / 按时长）。`custom` 的手工选集在详情页现有选集面板里
 *    已经能做（逐集点下载），这里再放一个勾选列表就是第二个入口、第二份选中态。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { formatBytes } from '@/components/common/format';
import { useOfflinePlanStore } from '@/stores/offlinePlanStore';
import { useToast } from '@/composables/useToast';
import { offlinePlanService, type OfflinePlanProgress } from '@/services/offlinePlanService';
import {
  DOWNLOAD_BATCH_MAX,
  OFFLINE_PLAN_DEFAULT_COUNT,
  OFFLINE_PLAN_DEFAULT_HOURS,
  OFFLINE_PLAN_MAX_HOURS,
} from '@/shared/constants';
import { isCanceled, toErrorShape } from '@/shared/errors';
import { formatDuration } from '@/shared/time';
import type { OfflinePlanConfirmResult, OfflinePlanDraft, OfflinePlanMode } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  mediaId: string;
  title: string;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

const plans = useOfflinePlanStore();
const toast = useToast();

const mode = ref<OfflinePlanMode>('next-episodes');
const count = ref(OFFLINE_PLAN_DEFAULT_COUNT);
const hours = ref(OFFLINE_PLAN_DEFAULT_HOURS);
const maxHours = OFFLINE_PLAN_MAX_HOURS;
const maxCount = DOWNLOAD_BATCH_MAX;

const building = ref(false);
const confirming = ref(false);
const draft = ref<OfflinePlanDraft | null>(null);
const progress = ref<OfflinePlanProgress | null>(null);
const failure = ref<string | null>(null);
const receipt = ref<OfflinePlanConfirmResult | null>(null);
let controller: AbortController | null = null;

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      plans.load();
      return;
    }
    // 关面板只掐掉在飞的生成和面板内的读数；已落库那张行留在台账里，入队或删除去台账办
    controller?.abort();
    controller = null;
    building.value = false;
    progress.value = null;
    draft.value = null;
    receipt.value = null;
    failure.value = null;
  },
);

const phase = computed<'form' | 'draft' | 'done'>(() => {
  if (receipt.value) return 'done';
  return draft.value ? 'draft' : 'form';
});

const progressText = computed(() => {
  const p = progress.value;
  if (!p || p.stage === 'done') return '';
  const label = { episodes: '取分集', resolving: '取播放地址', preflight: '估算体积' }[p.stage];
  return p.total > 0 ? `${label}（${p.done}/${p.total}）…` : `${label}…`;
});

/** 时长口径：预算模式说小时，集数模式说集数，两者都以实际选出的集为准 */
const summaryText = computed(() => {
  const d = draft.value;
  if (!d) return '';
  const bytes = d.estimatedBytes === null ? '体积待复检' : `约 ${formatBytes(d.estimatedBytes)}`;
  return `${d.items.length} 集 · 合计 ${formatDuration(d.totalDurationSec)} · ${bytes}`;
});

const storageText = computed(() => {
  const storage = draft.value?.storage ?? null;
  if (!storage) return '';
  return `可用 ${formatBytes(storage.freeBytes)} · 预留 ${formatBytes(storage.reserveBytes)}`;
});

const notes = computed<string[]>(() => {
  const d = draft.value;
  if (!d) return [];
  const list: string[] = [];
  if (d.unknownBytesCount > 0) list.push(`${d.unknownBytesCount} 集没能估出体积，实际占用可能更大`);
  if (d.guessedDurationCount > 0) list.push(`${d.guessedDurationCount} 集的源时长缺失，按兜底时长计入预算`);
  if (d.truncatedByQueue > 0) list.push(`下载队列剩余位置不足，少排了 ${d.truncatedByQueue} 集`);
  if (d.wifiOnlyBlocked) list.push('已开启「仅 Wi-Fi 下载」，当前是蜂窝网络，任务会等到 Wi-Fi 才起步');
  if (d.storage && !d.storage.enough) list.push('剩余空间不足以装下这份片单，建议减少集数或改低清晰度');
  return list;
});

const missText = computed(() => {
  const misses = draft.value?.misses ?? [];
  if (misses.length === 0) return '';
  const head = misses.slice(0, 3).map((m) => `第${m.episodeNumber ?? '?'}集：${m.message}`).join('；');
  return misses.length > 3 ? `${head}；另有 ${misses.length - 3} 集未纳入` : head;
});

async function build(): Promise<void> {
  if (building.value) return;
  building.value = true;
  failure.value = null;
  draft.value = null;
  receipt.value = null;
  controller = new AbortController();
  progress.value = { stage: 'episodes', done: 0, total: 0 };
  try {
    const next = await offlinePlanService.buildDraft({
      mediaId: props.mediaId,
      mode: mode.value,
      ...(mode.value === 'hours' ? { targetHours: hours.value } : { requestedCount: count.value }),
      onProgress: (p) => {
        progress.value = p;
      },
      signal: controller.signal,
    });
    // 先落库再确认：用户中途退出面板，这张计划也留在台账里（状态 `draft`，一条任务都没建）
    await plans.save(next);
    draft.value = next;
  } catch (e) {
    if (isCanceled(e)) return;
    failure.value = toErrorShape(e).message;
  } finally {
    building.value = false;
    controller = null;
    progress.value = null;
  }
}

function cancelBuild(): void {
  controller?.abort();
}

async function confirm(): Promise<void> {
  const d = draft.value;
  if (!d || confirming.value) return;
  confirming.value = true;
  try {
    const result = await plans.confirm(d.id);
    receipt.value = result;
    if (result.created + result.skipped === 0) toast.error(result.rejectedMessage ?? '没有集排进下载队列');
    else toast.success(`已排入 ${result.created} 集${result.skipped > 0 ? `，${result.skipped} 集已在队列` : ''}`);
  } catch (e) {
    failure.value = toErrorShape(e).message;
  } finally {
    confirming.value = false;
  }
}

function backToForm(): void {
  draft.value = null;
  receipt.value = null;
  failure.value = null;
}

onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`离线片单 · ${title}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <template v-if="phase === 'form'">
      <p class="ops-intro">
        按观看进度排一份离线计划，摊开体积与空间再入队。生成阶段不下载任何东西，也不留播放地址。
      </p>
      <div class="ops-modes" role="radiogroup" aria-label="生成方式">
        <button
          class="ops-mode"
          :class="{ 'ops-mode--on': mode === 'next-episodes' }"
          type="button"
          role="radio"
          :aria-checked="mode === 'next-episodes'"
          @click="mode = 'next-episodes'"
        >
          接下来几集
        </button>
        <button
          class="ops-mode"
          :class="{ 'ops-mode--on': mode === 'hours' }"
          type="button"
          role="radio"
          :aria-checked="mode === 'hours'"
          @click="mode = 'hours'"
        >
          按时长预算
        </button>
      </div>
      <label class="ops-field">
        <span>{{ mode === 'hours' ? '准备几小时' : '准备几集' }}</span>
        <input
          v-if="mode === 'hours'"
          v-model.number="hours"
          type="number"
          min="1"
          :max="maxHours"
          step="1"
          inputmode="numeric"
          aria-label="目标小时数"
        />
        <input
          v-else
          v-model.number="count"
          type="number"
          min="1"
          :max="maxCount"
          step="1"
          inputmode="numeric"
          aria-label="目标集数"
        />
      </label>
      <p class="ops-hint">
        {{
          mode === 'hours'
            ? `从上次看到的位置往后凑够 ${hours} 小时（上限 ${maxHours} 小时）`
            : `从上次看到的位置往后排 ${count} 集（上限 ${maxCount} 集）`
        }}
      </p>
      <p v-if="building && progressText" class="ops-progress" role="status">{{ progressText }}</p>
      <p v-if="failure" class="ops-error" role="alert">{{ failure }}</p>
      <div class="ops-actions">
        <button class="btn btn--secondary btn--sm" type="button" :disabled="!building" @click="cancelBuild">取消</button>
        <button class="btn btn--primary btn--sm" type="button" :disabled="building" @click="build">
          {{ building ? '生成中…' : '生成片单' }}
        </button>
      </div>
    </template>

    <template v-else-if="phase === 'draft' && draft">
      <p class="ops-summary">{{ summaryText }}</p>
      <p v-if="storageText" class="ops-storage" :class="{ 'ops-storage--tight': !draft.storage?.enough }">
        {{ storageText }}
      </p>
      <ul v-if="notes.length > 0" class="ops-notes">
        <li v-for="note in notes" :key="note">{{ note }}</li>
      </ul>
      <ul class="ops-items">
        <li v-for="item in draft.items" :key="item.episodeId" class="ops-item">
          <span class="ops-item__no">{{ item.episodeNumber ?? '?' }}</span>
          <span class="ops-item__title">{{ item.title }}</span>
          <span class="ops-item__meta">
            {{ formatDuration(item.durationSec ?? 0) }}{{ item.durationGuessed ? '估' : '' }} ·
            {{ item.bytesUnknown ? '体积未知' : item.estimatedBytes === null ? '待复检' : formatBytes(item.estimatedBytes) }}
          </span>
        </li>
      </ul>
      <p v-if="missText" class="ops-miss">未纳入：{{ missText }}</p>
      <p v-if="failure" class="ops-error" role="alert">{{ failure }}</p>
      <div class="ops-actions">
        <button class="btn btn--secondary btn--sm" type="button" :disabled="confirming" @click="backToForm">
          返回调整
        </button>
        <button
          class="btn btn--primary btn--sm"
          type="button"
          :disabled="confirming || draft.items.length === 0"
          @click="confirm"
        >
          {{ confirming ? '入队中…' : '确认入队' }}
        </button>
      </div>
    </template>

    <template v-else-if="receipt">
      <p class="ops-summary">
        已排入 {{ receipt.created }} 集{{ receipt.skipped > 0 ? `，${receipt.skipped} 集已在队列里` : ''
        }}{{ receipt.rejected > 0 ? `，${receipt.rejected} 集被拒` : '' }}
      </p>
      <p v-if="receipt.rejectedMessage" class="ops-error">{{ receipt.rejectedMessage }}</p>
      <p class="ops-hint">进度以下载页为准，片单台账留在下载页「离线片单」一节。</p>
      <div class="ops-actions">
        <button class="btn btn--primary btn--sm" type="button" @click="emit('update:modelValue', false)">完成</button>
      </div>
    </template>
  </BottomSheet>
</template>

<style scoped>
.ops-intro {
  margin: 0 0 var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-modes {
  display: flex;
  gap: var(--space-2);
}

.ops-mode {
  flex: 1;
  min-height: 44px;
  padding: 0 var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font: var(--text-label);
}

.ops-mode--on {
  border-color: var(--color-brand);
  background: var(--color-brand-soft);
  color: var(--color-brand-text);
}

.ops-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-3);
  font: var(--text-body);
}

.ops-field input {
  width: 96px;
  min-height: 44px;
  padding: 0 var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
}

.ops-hint,
.ops-progress {
  margin: var(--space-2) 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-error {
  margin: var(--space-2) 0 0;
  font: var(--text-caption);
  color: var(--color-danger);
}

.ops-summary {
  margin: 0 0 var(--space-2);
  font: var(--text-body);
  color: var(--color-text-primary);
}

.ops-storage {
  margin: 0 0 var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-storage--tight {
  color: var(--color-danger);
}

.ops-notes {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-4);
  font: var(--text-caption);
  color: var(--color-warning);
}

.ops-items {
  max-height: 40vh;
  overflow-y: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.ops-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding: var(--space-2);
  border-bottom: 1px solid var(--color-border);
}

.ops-item:last-child {
  border-bottom: none;
}

.ops-item__no {
  min-width: 24px;
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.ops-item__title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--text-body);
}

.ops-item__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-miss {
  margin: var(--space-2) 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.ops-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
</style>
