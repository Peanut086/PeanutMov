<script setup lang="ts">
/**
 * 本地片库准备状态卡（HM-01 壳 → IM-01 批次 C 接上真实目录授权）
 *
 * 三行里只有「目录授权」现在是事实：根的数量、探针结论、能力缺失都直接读
 * `localRootService` 的缓存，界面不另存一份状态。「文件索引」「修复队列」仍写「尚未接入」——
 * 扫描（IM-02）与修复队列（IM-04）还没做，这里给出数字就是把没实现的功能说成实现了。
 *
 * 两个入口的分工是刻意的：主按钮在点击里直接拉起系统选择器（Web 的 `showDirectoryPicker`
 * 与 SAF 都要求用户手势，后台调用必定失败），「目录管理」开面板做核验 / 重新授权 / 移除。
 * 能力缺失时主按钮是禁用态并附一句解释，而不是让用户点出一个红 toast。
 */
import { computed, onMounted, ref } from 'vue';

import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import { LOCAL_FS_CAPABILITY_HINT } from '@/native/localFs';
import { localRootService } from '@/services/localRootService';
import { LOCAL_ROOT_MAX_COUNT } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import type { LocalFsCapability } from '@/types';

const emit = defineEmits<{
  /** 授权状态变化，父级可据此联动其它入口（本批首页无额外消费方，保留给 IM-02） */
  (e: 'changed'): void;
}>();

const loading = ref(true);
const busy = ref(false);
const errorText = ref<string | null>(null);
const sheetOpen = ref(false);
const capability = ref<LocalFsCapability>({ supported: false, mode: 'none', reason: null });

const roots = computed(() => localRootService.roots.value);
const grantedCount = computed(() => roots.value.filter((r) => r.state === 'granted').length);
/** 需要用户动手的根：失效、被撤、目录没了都在内；checking 不算，它在自己那轮里会归位 */
const attentionCount = computed(
  () => roots.value.filter((r) => r.state !== 'granted' && r.state !== 'checking').length,
);
const atLimit = computed(() => roots.value.length >= LOCAL_ROOT_MAX_COUNT);

const authValue = computed(() => {
  if (loading.value) return '核验中';
  if (!capability.value.supported) return '该端不支持';
  if (roots.value.length === 0) return '未添加';
  const base = `${roots.value.length} 个已添加`;
  if (attentionCount.value === 0) return `${base} · 全部可访问`;
  return `${base} · ${grantedCount.value} 个可访问 / ${attentionCount.value} 个需处理`;
});

const authTone = computed<'ok' | 'warn' | 'pending' | 'bad'>(() => {
  if (loading.value) return 'pending';
  if (!capability.value.supported) return 'pending';
  if (roots.value.length === 0) return 'pending';
  return attentionCount.value === 0 ? 'ok' : 'warn';
});

const desc = computed(() => {
  if (!capability.value.supported) {
    return LOCAL_FS_CAPABILITY_HINT[capability.value.reason ?? '']
      ?? '当前运行环境没有可用的目录授权通道，本地片库入口暂不可用。';
  }
  if (roots.value.length === 0) {
    return '选择一个目录，应用只在系统里保留对它的读取授权；不需要把片子挪进应用私有目录。文件扫描与索引将在下一批接入。';
  }
  return '目录授权已可用；文件扫描与索引尚未接入，接入前这里不显示任何本地文件统计。';
});

const ctaNote = computed(() => {
  if (!capability.value.supported) return '这台设备当前没有可用的目录授权通道，添加按钮保持禁用。';
  if (atLimit.value) return `最多添加 ${LOCAL_ROOT_MAX_COUNT} 个目录，移除后可继续添加。`;
  if (attentionCount.value > 0) {
    return `${attentionCount.value} 个目录需要处理，可在「目录管理」里重新授权或重新核验。`;
  }
  return '授权只覆盖所选目录及其子目录，应用不会因此获得整机存储权限。';
});

async function load(): Promise<void> {
  loading.value = true;
  try {
    const [cap] = await Promise.all([localRootService.capability(), localRootService.list()]);
    capability.value = cap;
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    loading.value = false;
  }
}

async function addRoot(): Promise<void> {
  if (busy.value || !capability.value.supported || atLimit.value) return;
  busy.value = true;
  errorText.value = null;
  try {
    const record = await localRootService.add();
    // 用户取消选择器返回 null：不是失败，也不该提示
    if (record) emit('changed');
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <section class="local-card" aria-labelledby="home-local" data-home-section="local">
    <h2 id="home-local" class="local-card__title">本地片库</h2>
    <p class="local-card__desc">{{ desc }}</p>

    <p v-if="errorText" class="local-card__error" role="alert">{{ errorText }}</p>

    <ul class="local-card__list" aria-label="本地片库接入状态">
      <li>
        <span class="local-card__label">目录授权</span>
        <span class="local-card__value" :class="`local-card__value--${authTone}`">
          {{ authValue }}
        </span>
      </li>
      <li>
        <span class="local-card__label">文件索引</span>
        <span class="local-card__value local-card__value--pending">尚未接入</span>
      </li>
      <li>
        <span class="local-card__label">修复队列</span>
        <span class="local-card__value local-card__value--pending">尚未接入</span>
      </li>
    </ul>

    <div class="local-card__footer">
      <div class="local-card__actions">
        <button
          class="btn btn--primary btn--md local-card__cta"
          type="button"
          :disabled="busy || loading || !capability.supported || atLimit"
          @click="addRoot"
        >
          添加本地目录
        </button>
        <button
          v-if="roots.length > 0"
          class="btn btn--ghost btn--md"
          type="button"
          :disabled="busy"
          @click="sheetOpen = true"
        >
          目录管理
        </button>
      </div>
      <p class="local-card__note">{{ ctaNote }}</p>
    </div>

    <LocalRootSheet v-if="roots.length > 0" v-model="sheetOpen" @changed="emit('changed')" />
  </section>
</template>

<style scoped>
.local-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-4);
  padding: var(--space-4);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.local-card__title {
  font: var(--text-title-2);
  color: var(--color-text-primary);
}

.local-card__desc {
  font: var(--text-label);
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.local-card__error {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.local-card__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.local-card__list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 28px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.local-card__label {
  font: var(--text-label);
  color: var(--color-text-primary);
}

.local-card__value {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.local-card__value--pending {
  color: var(--color-text-secondary);
}

.local-card__value--ok {
  color: var(--color-success);
}

.local-card__value--warn {
  color: var(--color-warning);
}

.local-card__value--bad {
  color: var(--color-danger);
}

.local-card__footer {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.local-card__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.local-card__cta {
  min-width: 154px;
}

.local-card__cta:disabled {
  opacity: 0.58;
  cursor: not-allowed;
}

.local-card__note {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.5;
}
</style>
