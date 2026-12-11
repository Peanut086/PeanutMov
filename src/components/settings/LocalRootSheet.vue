<script setup lang="ts">
/**
 * IM-01：本地目录管理弹层
 *
 * 只做一件事：把「授权过哪些目录、现在每个还能不能读」摊开给用户看，并提供三个动作
 * （重新核验 / 重新授权 / 移除）+ 一个跳转（行内「去扫描」进扫描控制页，决策 V7：
 * 这一层不摆进度，否则就有两份"扫描到哪了"）。
 *
 * MX-02 在这一层加了两件小事，都不新开状态机：按钮文案按端与状态分档（Web 的 `revoked`
 * 只能重新指认目录，写「重新授权」等于骗用户点了没反应），以及把系统侧残留的授权显形
 * 并提供清理（库里删掉但 ROM 拒绝放开的情况，之前没有任何入口能看见）。
 *
 * 三条界面约束来自方案本身：
 * - **能力缺失不是错误**。浏览器没有 File System Access API、或安装包还没接原生桥时，
 *   给的是一段解释 + 可用的替代路径，而不是红色报错（探针也如实标 `unsupported`）。
 * - **「重新授权」必须在点击里调用**。它会在 Web 端弹系统权限框、原生端拉起目录选择器，
 *   任何后台自动调用都注定失败，所以只在 `needs_action` / `revoked` 时出现。
 * - **移除要二次确认**。删掉的是用户自己选的目录，误删后他得重新找一遍路径。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import type { LocalRootPersistedEntry, LocalRootRecord, LocalRootState } from '@/types';

import BottomSheet from '@/components/common/BottomSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import { LOCAL_FS_CAPABILITY_HINT } from '@/native/localFs';
import { isCheckStale, localRootService } from '@/services/localRootService';
import { LOCAL_ROOT_MAX_COUNT } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { formatRelativeTime } from '@/shared/time';

const props = defineProps<{
  modelValue: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  /** 根集合或状态变化，父级据此刷新首页就绪卡等入口 */
  (e: 'changed'): void;
}>();

const STATE_META: Record<LocalRootState, { label: string; tone: 'ok' | 'warn' | 'bad' | 'idle' }> = {
  granted: { label: '可访问', tone: 'ok' },
  needs_action: { label: '需确认授权', tone: 'warn' },
  revoked: { label: '授权已失效', tone: 'bad' },
  missing: { label: '目录不可访问', tone: 'bad' },
  checking: { label: '核验中', tone: 'idle' },
  unsupported: { label: '该端不支持', tone: 'idle' },
};

/** 能力缺失的原因 → 一句说得出下一步的话（不给"未知错误"），与首页就绪卡同源 */
const CAPABILITY_HINT = LOCAL_FS_CAPABILITY_HINT;

const router = useRouter();

/**
 * 决策 V7：这一层只放入口。进度、统计、台账都在 `/settings/local-scan`——
 * 在面板里再摆一套状态就会有两份"扫描到哪了"，而真相只在服务层的快照里。
 */
function openScan(): void {
  emit('update:modelValue', false);
  void router.push('/settings/local-scan');
}

const loading = ref(true);
const busy = ref(false);
const errorText = ref<string | null>(null);
/** 直接读服务的 `shallowRef` 缓存：状态由服务层统一维护，弹层不复制一份状态机 */
const roots = computed<LocalRootRecord[]>(() => localRootService.roots.value);
const supported = ref(true);
const capabilityReason = ref<string | null>(null);
/** 二次确认只针对一行：`null` 表示没有待确认的移除 */
const pendingRemoveId = ref<string | null>(null);
/**
 * MX-02 决策 V2：系统台账里还留着、但库里已经没有记录的授权。
 * 只有原生端会有值（Web 没有「已持久化授权清单」这个概念，桥自己回空表）。
 */
const orphans = ref<LocalRootPersistedEntry[]>([]);

const atLimit = computed(() => roots.value.length >= LOCAL_ROOT_MAX_COUNT);
const nowTick = ref(Date.now());

function stateLabel(record: LocalRootRecord): string {
  return STATE_META[record.state]?.label ?? record.state;
}

/**
 * 「重新授权」这一颗按钮在不同端做的是两件不同的事，文案要照实说（MX-02）：
 * Web 的 `needs_action` 是在原句柄上追问一下，`revoked` 却必须重新指认目录（旧句柄已作废）；
 * 原生两端都是拉起选择器重新指认。之前一律写「重新授权」，用户在 Web 上点了却发现
 * 什么弹窗都没有——因为浏览器认定那句柄已经没有资格再弹框。
 */
function reauthorizeLabel(record: LocalRootRecord): string {
  return record.platform === 'web' && record.state === 'revoked' ? '重新选择该目录' : '重新授权';
}

function checkText(record: LocalRootRecord): string {
  const relative = formatRelativeTime(record.stateCheckedAt, nowTick.value);
  if (!relative) return '尚未核验';
  return isCheckStale(record, nowTick.value)
    ? `核验于 ${relative}（可能已过期）`
    : `核验于 ${relative}`;
}

async function load(): Promise<void> {
  loading.value = true;
  errorText.value = null;
  nowTick.value = Date.now();
  try {
    const cap = await localRootService.capability();
    supported.value = cap.supported;
    capabilityReason.value = cap.reason;
    await localRootService.list();
    orphans.value = await localRootService.listOrphanGrants().catch(() => []);
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    loading.value = false;
  }
}

async function run(task: () => Promise<unknown>): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  errorText.value = null;
  nowTick.value = Date.now();
  try {
    await task();
    emit('changed');
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = false;
  }
}

function addRoot(): void {
  void run(async () => {
    // 用户取消选择器返回 null：不是失败，也不该提示
    await localRootService.add();
  });
}

function recheck(record: LocalRootRecord): void {
  void run(() => localRootService.refresh(record.id));
}

function reauthorize(record: LocalRootRecord): void {
  void run(() => localRootService.ensureRootAccess(record.id));
}

function removeRoot(record: LocalRootRecord): void {
  if (pendingRemoveId.value !== record.id) {
    pendingRemoveId.value = record.id;
    return;
  }
  pendingRemoveId.value = null;
  void run(async () => {
    await localRootService.remove(record.id);
    // 移除时放开授权可能失败（ROM 上真会），当场就把残留显形出来，别等用户自己发现
    orphans.value = await localRootService.listOrphanGrants().catch(() => orphans.value);
  });
}

/** 残留授权只做显形 + 一键清理，绝不在 `load()` 里自动放开：那一步不可逆，且没有确认面 */
function clearOrphans(): void {
  void run(async () => {
    await localRootService.dropOrphanGrants();
    orphans.value = await localRootService.listOrphanGrants();
  });
}

watch(
  () => props.modelValue,
  (open) => {
    pendingRemoveId.value = null;
    if (open) void load();
  },
);

onMounted(() => {
  if (props.modelValue) void load();
});
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="本地目录"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="local-root">
      <p class="local-root__meta">已添加 {{ roots.length }} / {{ LOCAL_ROOT_MAX_COUNT }}</p>

      <p v-if="errorText" class="local-root__error" role="alert">{{ errorText }}</p>

      <div v-if="loading" class="local-root__state" role="status">
        <LoadingSpinner :size="20" />
        <span>正在读取本地目录…</span>
      </div>

      <!-- 能力缺失：说明 + 替代路径，不伪装成故障 -->
      <div v-else-if="!supported" class="local-root__unsupported">
        <p class="local-root__unsupported-title">这台设备暂时不能添加本地目录</p>
        <p class="local-root__hint">
          {{ CAPABILITY_HINT[capabilityReason ?? ''] ?? '当前运行环境没有可用的目录授权通道。' }}
        </p>
      </div>

      <div v-else-if="roots.length === 0" class="local-root__state">
        <p>还没有添加本地目录</p>
        <p class="local-root__hint">
          选择一次目录后，应用会在系统里保留这条授权；不需要把片子挪进应用私有目录。
        </p>
      </div>

      <ul v-else class="local-root__list">
        <li v-for="record in roots" :key="record.id" class="local-root__row">
          <div class="local-root__head">
            <span class="local-root__name truncate-1">{{ record.displayName }}</span>
            <span
              class="local-root__badge"
              :class="`local-root__badge--${STATE_META[record.state]?.tone ?? 'idle'}`"
            >
              {{ stateLabel(record) }}
            </span>
          </div>
          <p class="local-root__uri truncate-1">{{ record.uri }}</p>
          <p class="local-root__meta-line">
            {{ checkText(record) }} · 上次扫描：{{ record.lastScanAt ? formatRelativeTime(record.lastScanAt, nowTick) : '未扫描' }}
          </p>
          <p v-if="record.stateReason && record.state !== 'granted'" class="local-root__reason">
            原因：{{ record.stateReason }}
          </p>
          <!-- MX-02：Web 端换绑只换句柄，索引与进度跟着根 id 走，不会因为这一下重选而清空 -->
          <p v-if="record.state === 'revoked' && record.platform === 'web'" class="local-root__hint">
            重新选择同一个目录即可接回来，已扫描出的索引、播放进度与作品归组都会保留。
          </p>

          <div class="local-root__actions">
            <button
              v-if="record.state === 'needs_action' || record.state === 'revoked'"
              class="btn btn--primary btn--sm"
              type="button"
              :disabled="busy"
              @click="reauthorize(record)"
            >
              {{ reauthorizeLabel(record) }}
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="busy || record.state === 'checking'"
              @click="recheck(record)"
            >
              重新核验
            </button>
            <!-- IM-02 批次 D：扫描入口（控制面在 ScanView，这里不带进度） -->
            <button class="btn btn--ghost btn--sm" type="button" :disabled="busy" @click="openScan">
              去扫描
            </button>
            <button
              class="btn btn--ghost btn--sm local-root__remove"
              type="button"
              :disabled="busy"
              @click="removeRoot(record)"
            >
              {{ pendingRemoveId === record.id ? '确认移除' : '移除' }}
            </button>
          </div>
        </li>
      </ul>

      <!-- MX-02：库里删掉了、系统里还挂着的授权。只显形与一键清理，不自动动手 -->
      <div v-if="orphans.length > 0" class="local-root__orphans">
        <p class="local-root__unsupported-title">
          系统里还留着 {{ orphans.length }} 条已移除目录的授权
        </p>
        <p class="local-root__hint">
          这些目录不在下面的列表里，但当初「移除」时系统没有接受放开授权，于是留在了系统侧。
          清理只会收回这条授权，不会改动任何还在用的目录与它们的索引。
        </p>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="busy" @click="clearOrphans">
          清理残留授权
        </button>
      </div>

      <button
        class="btn btn--secondary btn--md local-root__add"
        type="button"
        :disabled="busy || !supported || atLimit"
        @click="addRoot"
      >
        {{ atLimit ? `已达上限（${LOCAL_ROOT_MAX_COUNT} 个）` : '添加本地目录' }}
      </button>
      <p v-if="supported" class="local-root__hint">
        授权只覆盖这一个目录及其子目录；应用不会因此获得整机存储权限。
      </p>
    </div>
  </BottomSheet>
</template>

<style scoped>
.local-root {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-top: var(--space-2);
}

.local-root__meta {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.local-root__error {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.local-root__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  min-height: 120px;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.local-root__unsupported {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.local-root__unsupported-title {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.local-root__orphans {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
  align-items: flex-start;
}

.local-root__hint {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.6;
}

.local-root__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  margin: 0;
  padding: 0;
}

.local-root__row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.local-root__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.local-root__name {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.local-root__badge {
  flex: 0 0 auto;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.local-root__badge--ok {
  background-color: var(--color-success-soft);
  color: var(--color-text-primary);
}

.local-root__badge--warn {
  background-color: var(--color-warning-soft);
  color: var(--color-text-primary);
}

.local-root__badge--bad {
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
}

.local-root__badge--idle {
  background-color: var(--color-bg-base);
  color: var(--color-text-tertiary);
}

.local-root__uri,
.local-root__meta-line,
.local-root__reason {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.local-root__uri {
  font-family: var(--font-family-number);
}

.local-root__reason {
  color: var(--color-warning);
}

.local-root__actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-top: var(--space-1);
  flex-wrap: wrap;
}

.local-root__remove {
  color: var(--color-danger);
}

.local-root__add {
  width: 100%;
  margin-top: var(--space-2);
}
</style>
