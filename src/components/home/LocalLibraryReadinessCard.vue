<script setup lang="ts">
/**
 * 本地片库工作台卡（HM-01 壳 → IM-01 批次 C 目录授权 → IM-02 批次 D 文件索引 → HM-01 批次 A/C/D）
 *
 * 每一行念的都是服务层与索引里的事实，各有各的出处：
 * - 「目录授权」读 `localRootService` 缓存的探针结论；
 * - 「文件索引」读库里 `localFiles` 的真实计数（不是某一轮扫描的统计——取消那轮写下的条目同样在库里）；
 * - 「内容构成」读 `localLibraryOverviewService` 的整根核对（一轮跑完才算，读不到就说「暂不可用」，
 *    绝不折算成 0）；
 * - 「最近一轮」读扫描台账的最新一轮；
 * - 「修复队列」读 `localScanReportService`（IM-04 批次 A）：数字与「内容构成」同源，
 *    没核对成功就说「暂不可用」，没有证据的类别说「未知」——这一行不再写「尚未接入」。
 *
 * 刷新时机不靠定时器：订 `localRoots:changed` / `localScan:changed`，再加回到首页
 * （KeepAlive `onActivated`）补一轮——不然「添加完目录回到首页还写着未添加」。
 *
 * 「最近入库」条目刻意不可点：索引里的路径不是可播通道（PL-01 已把播放入口落在片库的版本面板）。
 * 点开一个必然报错的播放器比不给入口更糟。
 *
 * 显示"有索引"不等于首页进入本地模式：`libraryStore.localAvailable` 由 HM-02B 翻牌（决策 V8），
 * 这批刻意不接。
 */
import { computed, onActivated, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import type { LocalFsCapability, LocalScanRun } from '@/types';

import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import RepairQueueCard from '@/components/library/RepairQueueCard.vue';
import { formatBytes } from '@/components/common/format';
import { LOCAL_FS_CAPABILITY_HINT } from '@/native/localFs';
import { localRootService } from '@/services/localRootService';
import { localScanService } from '@/services/localScanService';
import { localLibraryOverviewService } from '@/services/localLibraryOverviewService';
import type { LocalRootOverview } from '@/services/localLibraryOverviewService';
import { localScanReportService } from '@/services/localScanReportService';
import type { LocalRootReport } from '@/types';
import { useScanStore } from '@/stores/scanStore';
import { useEventSubscriptions } from '@/composables/useEventSubscriptions';
import { LOCAL_ROOT_MAX_COUNT } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { reportQueueHeadline, reportQueueTone, scanStateLabel, scanStateTone } from '@/shared/localScanLabels';
import { formatRelativeTime } from '@/shared/time';

const emit = defineEmits<{
  /** 授权状态变化，父级可据此联动其它入口 */
  (e: 'changed'): void;
}>();

/** 首页只摆前 6 条；读模型的 TopK（`LOCAL_OVERVIEW_RECENT_LIMIT`）更大，为的是跨根合并后仍够展示 */
const RECENT_DISPLAY_LIMIT = 6;

/** `localScanLabels` 的五档色调映射到本卡的四档 class（busy/idle 都不是「异常」） */
const TONE_CLASS: Record<ReturnType<typeof scanStateTone>, 'ok' | 'warn' | 'bad' | 'pending'> = {
  ok: 'ok',
  warn: 'warn',
  bad: 'bad',
  busy: 'pending',
  idle: 'pending',
};

const router = useRouter();
const scan = useScanStore();

const loading = ref(true);
const busy = ref(false);
const errorText = ref<string | null>(null);
const sheetOpen = ref(false);
const capability = ref<LocalFsCapability>({ supported: false, mode: 'none', reason: null });
/** rootId → 已入库条数；取不到的根留空，不伪装成 0 */
const fileCounts = ref<Record<string, number>>({});
/** rootId → 整根核对结果；没跑过就是空对象，由 `summary` 说「暂不可用」 */
const overviews = ref<Record<string, LocalRootOverview>>({});
/** rootId → 修复队列读数；与概览一起刷新（同一轮台账、同一批索引，数字才对得上） */
const reports = ref<Record<string, LocalRootReport>>({});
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
const summary = computed(() => localLibraryOverviewService.summarize(overviews.value));
const rootAccessible = computed(() => capability.value.supported && roots.value.length > 0);
/** 还没核对完的根数：构成行照报已核对的数字，但要说清还有几个在扫 */
const runningRootCount = computed(
  () => roots.value.filter((r) => scan.isRunning(r.id)).length,
);

/** 全根里最近更新的那一轮——首页只给一行摘要（决策 U5），完整台账在扫描控制页 */
const latestRun = computed<LocalScanRun | null>(() => {
  let best: LocalScanRun | null = null;
  for (const r of roots.value) {
    const run = scan.runOf(r.id);
    if (run && (!best || run.updatedAt > best.updatedAt)) best = run;
  }
  return best;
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
  if (!rootAccessible.value) return '未接入';
  if (scan.anyRunning) return `扫描中 · 已入库 ${indexedTotal.value.toLocaleString()}`;
  if (!everScanned.value) return '未扫描';
  // 计数取不到就说取不到：把失败折算成 0 就是「本地没有内容」这种谎
  if (!allCountsReady.value) return '条数暂不可用';
  if (indexedTotal.value === 0) return '0 条（没有可索引的文件）';
  return `${indexedTotal.value.toLocaleString()} 条`;
});

const indexTone = computed<'ok' | 'warn' | 'pending'>(() => {
  if (loading.value || !rootAccessible.value) return 'pending';
  if (scan.anyRunning || !everScanned.value) return 'pending';
  // 失败/中断的轮次要说得出来：数字照给，但底色标警告
  if (scan.attentionCount > 0) return 'warn';
  return indexedTotal.value > 0 ? 'ok' : 'pending';
});

const makeupValue = computed(() => {
  if (!rootAccessible.value) return '未接入';
  if (!everScanned.value) return '未扫描';
  if (summary.value.ready) {
    const kinds = summary.value.kindCounts;
    const parts = [`视频 ${kinds.video}`, `字幕 ${kinds.subtitle}`];
    const other = kinds.nfo + kinds.image;
    if (other > 0) parts.push(`其他 ${other}`);
    parts.push(`缺失 ${summary.value.missing}`, `待授权 ${summary.value.permissionRequired}`);
    if (runningRootCount.value > 0) parts.push(`${runningRootCount.value} 个目录扫描中`);
    return parts.join(' · ');
  }
  if (summary.value.anyRunning) return '扫描中 · 完成后核对';
  if (loading.value) return '核对中';
  return '暂不可用';
});

const makeupTone = computed<'ok' | 'warn' | 'pending'>(() => {
  if (!summary.value.ready) return 'pending';
  const anomalies = summary.value.missing + summary.value.permissionRequired;
  return anomalies > 0 || summary.value.anyFailed ? 'warn' : 'ok';
});

const lastRunValue = computed(() => {
  if (!rootAccessible.value) return '未接入';
  const run = latestRun.value;
  if (!run) return '未扫描';
  const parts = [scanStateLabel(run.state)];
  const at = formatRelativeTime(run.finishedAt ?? run.updatedAt, nowTick.value);
  if (at) parts.push(at);
  // 失败原因只给机器码：整段 errorMessage 会撑破这行，详情在扫描控制页看
  if (run.state === 'failed' && run.errorCode) parts.push(run.errorCode);
  return parts.join(' · ');
});

const lastRunTone = computed<'ok' | 'warn' | 'bad' | 'pending'>(() => {
  const run = latestRun.value;
  if (!run) return 'pending';
  return TONE_CLASS[scanStateTone(run.state)];
});

const recentFiles = computed(() => summary.value.recent.slice(0, RECENT_DISPLAY_LIMIT));
const recentTotal = computed(() => summary.value.kindCounts.video);
/** 字幕索引触顶或某根核对失败时，「含字幕」这个标记就没有资格出现 */
const subtitleMarked = computed(() => recentFiles.value.some((f) => f.hasSubtitle === true));
/** `hasSubtitle === null` = 字幕条数超过核对上限，这一条到底有没有字幕是「不知道」，不是「没有」 */
const subtitleUnknown = computed(() => recentFiles.value.some((f) => f.hasSubtitle === null));

const queueSummary = computed(() => localScanReportService.summarize(reports.value));
const queueNames = computed<Record<string, string>>(() =>
  Object.fromEntries(roots.value.map((r) => [r.id, r.displayName])),
);

/** 首轮刷新还没回来时不能念「还没有扫描记录」——那是「没扫过」的意思，不是「我还没算」 */
const queueValue = computed(() => {
  if (!rootAccessible.value) return '未接入';
  if (loading.value && Object.keys(reports.value).length === 0) return '正在核对';
  return reportQueueHeadline(queueSummary.value, loading.value);
});

const queueTone = computed<'ok' | 'warn' | 'bad' | 'pending'>(() => {
  if (!rootAccessible.value) return 'pending';
  return TONE_CLASS[reportQueueTone(queueSummary.value)];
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
  return '文件索引已建立；本地内容可在媒体库的「本地片库」里浏览并播放。';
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

async function refreshOverview(): Promise<void> {
  if (!rootAccessible.value) {
    overviews.value = {};
    return;
  }
  try {
    overviews.value = await localLibraryOverviewService.overviewOfAll(
      roots.value.map((r) => r.id),
    );
  } catch (e) {
    // 概览只是几行文字的来源；单根失败已在服务里归一成 failed，这里兜外层异常
    errorText.value = toErrorShape(e).message;
  }
}

/**
 * 修复队列读数。放在概览之后跑：概览已经把整根游标读过一次并缓存住，
 * 报告只补一次投影读（目录粒度，比文件游标小一个量级），不会把首页变成两次整根扫。
 */
async function refreshReport(): Promise<void> {
  if (!rootAccessible.value) {
    reports.value = {};
    return;
  }
  try {
    reports.value = await localScanReportService.reportOfAll(roots.value.map((r) => r.id));
  } catch (e) {
    // 与概览同一处理：读不到就让行内文字说「暂不可用」，不把整卡变成报错
    errorText.value = toErrorShape(e).message;
  }
}

let inFlight: Promise<void> | null = null;
let pendingAgain = false;
/**
 * 拉平一次全部读数。并发调用合成一次，并在收尾补跑一遍：
 * bootstrap 的探针会逐个根发 `localRoots:changed`，那阵风暴不该变成十轮整根读，
 * 但界面也不能停在中间态——所以记一次「还得再跑」。
 */
function refresh(initial = false): Promise<void> {
  if (inFlight) {
    pendingAgain = true;
    return inFlight;
  }
  inFlight = (async () => {
    let first = initial;
    do {
      pendingAgain = false;
      if (first) loading.value = true;
      nowTick.value = Date.now();
      try {
        const [cap] = await Promise.all([localRootService.capability(), localRootService.list()]);
        capability.value = cap;
        await scan.load(roots.value.map((r) => r.id));
        await refreshCounts();
        await refreshOverview();
        await refreshReport();
        errorText.value = null;
      } catch (e) {
        errorText.value = toErrorShape(e).message;
      } finally {
        loading.value = false;
        first = false;
      }
    } while (pendingAgain);
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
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

useEventSubscriptions((on) => {
  // 授权增删与探针落定都会改这张卡的口径；根列表本身是服务层缓存，只需重取派生读数
  on('localRoots:changed', () => {
    localLibraryOverviewService.invalidate();
    localScanReportService.invalidate();
    void refresh();
  });
  // 每一次状态翻转（含 `rootId=null` 的补标与清账）都走这一条：轮次落定后整根核对一次并缓存。
  // 进度事件 `localScan:progress` 刻意不订——每批一次去读 20 万条游标不值当。
  on('localScan:changed', () => {
    void refresh();
  });
  // 「识别待确认」那一类来自作品投影（`localWorks`），投影重建完数字才会变；
  // 概览与文件索引都不看它，所以这里只让报告的缓存失效，整根游标仍走缓存。
  on('localWorks:changed', ({ rootId }) => {
    localScanReportService.invalidate(rootId);
    void refresh();
  });
});

onMounted(() => void refresh(true));
onActivated(() => void refresh());

function fileMeta(file: { relativePath: string; size: number | null; mtimeMs: number | null }): string {
  const dir = file.relativePath.includes('/')
    ? file.relativePath.slice(0, file.relativePath.lastIndexOf('/'))
    : '';
  const size = file.size == null ? '体积未知' : formatBytes(file.size);
  const mtime = file.mtimeMs == null ? '时间未知' : formatRelativeTime(file.mtimeMs, nowTick.value);
  return [dir || '根目录', size, mtime].join(' · ');
}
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
        <span class="local-card__label">内容构成</span>
        <span class="local-card__value" :class="`local-card__value--${makeupTone}`">
          {{ makeupValue }}
        </span>
      </li>
      <li>
        <span class="local-card__label">最近一轮</span>
        <span class="local-card__value" :class="`local-card__value--${lastRunTone}`">
          {{ lastRunValue }}
        </span>
      </li>
      <li>
        <span class="local-card__label">修复队列</span>
        <span class="local-card__value" :class="`local-card__value--${queueTone}`">
          {{ queueValue }}
        </span>
      </li>
    </ul>

    <!-- 分类明细：数字与上面「内容构成」同源，出处标在每行右侧（IM-04 批次 A）。
         一个目录都没加时整块不给——那时「尚未核对」是废话，还会挤掉首页版面 -->
    <RepairQueueCard
      v-if="rootAccessible"
      :summary="queueSummary"
      :reports="reports"
      :names="queueNames"
      :loading="loading"
      @open="router.push('/settings/local-scan/report')"
      @open-ignored="router.push('/settings/local-scan/report')"
    />

    <!-- 只读列表：没有可播通道就不给可点的入口（见文件头注释） -->
    <div v-if="recentFiles.length > 0" class="local-card__recent">
      <div class="local-card__recent-head">
        <span class="local-card__label">最近入库（视频）</span>
        <span class="local-card__recent-count">
          共 {{ recentTotal.toLocaleString() }} 条 · 显示前 {{ recentFiles.length }} 条
        </span>
      </div>
      <ul class="local-card__recent-list">
        <li v-for="file in recentFiles" :key="file.id" class="local-card__recent-item">
          <span class="local-card__recent-name">{{ file.name }}</span>
          <span class="local-card__recent-meta">{{ fileMeta(file) }}</span>
          <span v-if="file.hasSubtitle === true" class="local-card__recent-badge">含字幕</span>
        </li>
      </ul>
      <p v-if="subtitleUnknown" class="local-card__recent-tip">
        字幕条目超过本轮核对上限，这几条是否含字幕未判定。
      </p>
      <p v-else-if="!subtitleMarked" class="local-card__recent-tip">
        本轮核对没有发现字幕侧车文件；字幕缺失的修复入口属后续批次（IM-04）。
      </p>
    </div>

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
  text-align: right;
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

.local-card__recent {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.local-card__recent-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.local-card__recent-count {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.local-card__recent-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.local-card__recent-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding: var(--space-1) 0;
  border-top: 1px solid var(--color-border);
}

.local-card__recent-name {
  flex: 0 1 auto;
  min-width: 0;
  font: var(--text-label);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.local-card__recent-meta {
  flex: 1 0 auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.local-card__recent-badge {
  flex: none;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background-color: var(--color-success-soft);
  color: var(--color-success);
  font: var(--text-caption);
}

.local-card__recent-tip {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.5;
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
