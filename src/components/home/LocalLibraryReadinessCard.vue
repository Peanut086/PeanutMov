<script setup lang="ts">
/**
 * 本地片库准备状态卡（HM-01 壳 → IM-01 批次 C 接上目录授权 → IM-02 批次 D 接上文件索引）
 *
 * 「目录授权」「文件索引」两行都是事实：根的数量与探针结论读 `localRootService` 缓存，
 * 索引条数读库里 `localFiles` 的真实计数（不是某一轮扫描的统计——取消那轮写下的条目同样在库里），
 * 扫描状态读 `useScanStore`（服务层快照 + 事件节拍）。「修复队列」仍写「尚未接入」：那是 IM-04，
 * 这里给出数字就是把没实现的功能说成实现了。
 *
 * 三个入口的分工是刻意的：主按钮在点击里直接拉起系统选择器（Web 的 `showDirectoryPicker`
 * 与 SAF 都要求用户手势，后台调用必定失败），「目录管理」开面板做核验 / 重新授权 / 移除，
 * 「本地扫描」跳去控制页看进度与台账。能力缺失时主按钮是禁用态并附一句解释，
 * 而不是让用户点出一个红 toast。
 *
 * 显示"有索引"不等于首页进入本地模式：`libraryStore.localAvailable` 由 HM-02B 翻牌（决策 V8），
 * 这批刻意不接。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import type { LocalFsCapability } from '@/types';

import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import { LOCAL_FS_CAPABILITY_HINT } from '@/native/localFs';
import { localRootService } from '@/services/localRootService';
import { localScanService } from '@/services/localScanService';
import { useScanStore } from '@/stores/scanStore';
import { LOCAL_ROOT_MAX_COUNT } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { formatRelativeTime } from '@/shared/time';

const emit = defineEmits<{
  /** 授权状态变化，父级可据此联动其它入口 */
  (e: 'changed'): void;
}>();

const router = useRouter();
const scan = useScanStore();

const loading = ref(true);
const busy = ref(false);
const errorText = ref<string | null>(null);
const sheetOpen = ref(false);
const capability = ref<LocalFsCapability>({ supported: false, mode: 'none', reason: null });
/** rootId → 已入库条数；取不到的根留空，不伪装成 0 */
const fileCounts = ref<Record<string, number>>({});
const nowTick = ref(Date.now());

const roots = computed(() => localRootService.roots.value);
const grantedCount = computed(() => roots.value.filter((r) => r.state === 'granted').length);
/** 需要用户动手的根：失效、被撤、目录没了都在内；checking 不算，它在自己那轮里会归位 */
const attentionCount = computed(
  () => roots.value.filter((r) => r.state !== 'granted' && r.state !== 'checking').length,
);
const atLimit = computed(() => roots.value.length >= LOCAL_ROOT_MAX_COUNT);

const allCountsReady = computed(() => roots.value.every((r) => r.id in fileCounts.value));
const indexedTotal = computed(() =>
  roots.value.reduce((sum, r) => sum + (fileCounts.value[r.id] ?? 0), 0),
);
/** 有没有扫过：以台账里存在任何一轮为准（含被取消的那轮，它确实写了条目） */
const everScanned = computed(() => roots.value.some((r) => !!scan.runOf(r.id)));
const lastScanAt = computed(() => {
  let max = 0;
  for (const r of roots.value) max = Math.max(max, r.lastScanAt ?? 0);
  return max;
});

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

const indexValue = computed(() => {
  if (loading.value) return '核验中';
  if (!capability.value.supported || roots.value.length === 0) return '未接入';
  if (scan.anyRunning) return `扫描中 · 已入库 ${indexedTotal.value.toLocaleString()}`;
  if (!everScanned.value) return '未扫描';
  // 计数取不到就说取不到：把失败折算成 0 就是「本地没有内容」这种谎
  if (!allCountsReady.value) return '条数暂不可用';
  if (indexedTotal.value === 0) return '0 条（没有可索引的文件）';
  return `${indexedTotal.value.toLocaleString()} 条`;
});

const indexTone = computed<'ok' | 'warn' | 'pending'>(() => {
  if (loading.value || !capability.value.supported || roots.value.length === 0) return 'pending';
  if (scan.anyRunning || !everScanned.value) return 'pending';
  // 失败/中断的轮次要说得出来：数字照给，但底色标警告
  if (scan.attentionCount > 0) return 'warn';
  return indexedTotal.value > 0 ? 'ok' : 'pending';
});

const desc = computed(() => {
  if (!capability.value.supported) {
    return LOCAL_FS_CAPABILITY_HINT[capability.value.reason ?? '']
      ?? '当前运行环境没有可用的目录授权通道，本地片库入口暂不可用。';
  }
  if (roots.value.length === 0) {
    return '选择一个目录，应用只在系统里保留对它的读取授权；不需要把片子挪进应用私有目录。';
  }
  if (!everScanned.value) {
    return '目录授权已可用；点「本地扫描」建立文件索引。扫描按批提交，可暂停、可续、可取消。';
  }
  return '文件索引已建立；本地片库进入首页与搜索在下一批（IM-03 起）接入。';
});

const ctaNote = computed(() => {
  if (!capability.value.supported) return '这台设备当前没有可用的目录授权通道，添加按钮保持禁用。';
  if (atLimit.value) return `最多添加 ${LOCAL_ROOT_MAX_COUNT} 个目录，移除后可继续添加。`;
  if (attentionCount.value > 0) {
    return `${attentionCount.value} 个目录需要处理，可在「目录管理」里重新授权或重新核验。`;
  }
  if (scan.attentionCount > 0) {
    return `${scan.attentionCount} 轮扫描失败或已中断，可在「本地扫描」里继续或查看原因。`;
  }
  if (everScanned.value && lastScanAt.value > 0) {
    return `上次完成的扫描在 ${formatRelativeTime(lastScanAt.value, nowTick.value)}；新增文件后重新扫一轮即可。`;
  }
  return '授权只覆盖所选目录及其子目录，应用不会因此获得整机存储权限。';
});

async function refreshCounts(): Promise<void> {
  const next: Record<string, number> = {};
  for (const root of roots.value) {
    try {
      next[root.id] = await localScanService.countFiles(root.id);
    } catch {
      // 计数只是这一行文字的来源，取不到就留空位，不把整卡变成报错
    }
  }
  fileCounts.value = next;
}

async function load(): Promise<void> {
  loading.value = true;
  nowTick.value = Date.now();
  try {
    const [cap] = await Promise.all([localRootService.capability(), localRootService.list()]);
    capability.value = cap;
    await scan.load(roots.value.map((r) => r.id));
    await refreshCounts();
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

let wasRunning = false;
watch(
  () => scan.tick,
  () => {
    const running = scan.anyRunning;
    // 一轮落定才重取计数：跑动中每批数一遍整根索引不值得
    if (wasRunning && !running) void refreshCounts();
    wasRunning = running;
  },
);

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
        <span class="local-card__value" :class="`local-card__value--${indexTone}`">
          {{ indexValue }}
        </span>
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
          class="btn btn--secondary btn--md"
          type="button"
          :disabled="busy"
          @click="router.push('/settings/local-scan')"
        >
          本地扫描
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
