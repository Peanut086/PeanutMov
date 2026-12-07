<script setup lang="ts">
/**
 * 本地扫描页（IM-02 批次 D / 决策 V7）
 *
 * 入口散在首页卡和目录面板里，控制面只有这一页：扫描的「到哪了、为什么停、能不能续」是
 * 一整套账（游标 + 代次 + 统计），拆成三处显示必然各说各话。
 *
 * 四条界面口径都是刻意的：
 * - **不画百分比**。枚举没有可靠总数（目录级游标只有已处理量），画进度条就是把不知道的事装成知道；
 *   在跑用转圈 + 三格计数表达。
 * - **状态一律现读 `useScanStore`**（服务层的 shallowRef 快照 + 事件节拍），本页不复制状态机。
 * - **索引条数取库里真实计数**，不是某一轮的 `stats.written`：取消那轮写下的条目同样在库里。
 * - **不出现「本地片库作品数」**。HM-02B 的 `queryLocalLibrary` 属于下一批（决策 V8），
 *   这里翻牌就是把没做的说成做了。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import type { LocalFsCapability, LocalRootRecord, LocalScanRun, LocalScanState } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import { LOCAL_FS_CAPABILITY_HINT } from '@/native/localFs';
import { localRootService } from '@/services/localRootService';
import { localScanService } from '@/services/localScanService';
import { useScanStore } from '@/stores/scanStore';
import { LOCAL_SCAN_MAX_DEPTH, LOCAL_SCAN_MAX_ENTRIES } from '@/shared/constants';
import { formatRelativeTime } from '@/shared/time';

const router = useRouter();
const scan = useScanStore();

const STATE_META: Record<LocalScanState, { label: string; tone: 'ok' | 'warn' | 'bad' | 'busy' | 'idle' }> = {
  queued: { label: '排队中', tone: 'busy' },
  running: { label: '扫描中', tone: 'busy' },
  paused: { label: '已暂停', tone: 'idle' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'bad' },
  canceled: { label: '已取消', tone: 'idle' },
  interrupted: { label: '已中断', tone: 'warn' },
};

const ROOT_STATE_LABEL: Record<LocalRootRecord['state'], string> = {
  granted: '可访问',
  needs_action: '需确认授权',
  revoked: '授权已失效',
  missing: '目录不可访问',
  checking: '核验中',
  unsupported: '该端不支持',
};

const loading = ref(true);
const capability = ref<LocalFsCapability>({ supported: false, mode: 'none', reason: null });
const rootsOpen = ref(false);
const nowTick = ref(Date.now());
/** 每根的索引条数（库里真实计数，不是扫描统计） */
const fileCounts = ref<Record<string, number>>({});
/** 展开的台账：rootId → 该根最近几轮 */
const histories = ref<Record<string, LocalScanRun[]>>({});
const historyLoading = ref<string | null>(null);
/** 点了暂停/取消但还没走到批边界：这段时间按钮写「暂停中」而不是假装已经停了 */
const pendingOp = ref<Record<string, 'pause' | 'cancel'>>({});

const roots = computed(() => localRootService.roots.value);
const rows = computed(() => roots.value.map((root) => ({ root, run: scan.runOf(root.id) })));
const supported = computed(() => capability.value.supported);

function isBusy(run: LocalScanRun | null): boolean {
  return !!run && (run.state === 'queued' || run.state === 'running');
}

/** 有游标可续：暂停/中断，以及「已经扫到东西但没扫完」的失败轮 */
function isResumable(run: LocalScanRun | null): boolean {
  if (!run) return false;
  if (run.state === 'paused' || run.state === 'interrupted') return true;
  return run.state === 'failed' && run.cursor.pendingDirs.length > 0;
}

function stateLabel(run: LocalScanRun | null): string {
  if (!run) return '未扫描';
  const op = pendingOp.value[run.rootId];
  if (op && isBusy(run)) return op === 'pause' ? '正在暂停' : '正在取消';
  return STATE_META[run.state]?.label ?? run.state;
}

function stateTone(run: LocalScanRun | null): string {
  if (!run) return 'idle';
  return STATE_META[run.state]?.tone ?? 'idle';
}

/** 已完成轮显示「本次入库 N」；未跑完的轮显示进度计数，避免把半轮数字当成片库规模 */
function statsText(run: LocalScanRun | null): string {
  if (!run) return '';
  const s = run.stats;
  const parts = [`已扫目录 ${s.dirs}`];
  if (run.state === 'completed') parts.push(`本次入库 ${s.written}`);
  else parts.push(`已入库 ${s.written}`);
  if (s.skippedByExt > 0) parts.push(`忽略格式 ${s.skippedByExt}`);
  if (s.failedDirs > 0) parts.push(`失败目录 ${s.failedDirs}`);
  if (s.skippedByDepth > 0) parts.push(`超深目录 ${s.skippedByDepth}`);
  // 决策 W8：卡片只报需要动作的两类账。都是 0（或这一轮没资格核算）时不占行——
  // 一行"缺失 0 · 需权限 0"对用户毫无意义，真要核对细节去台账那几行看。
  if ((s.missing ?? 0) > 0 || (s.permissionMarked ?? 0) > 0) {
    parts.push(`缺失 ${s.missing ?? 0}`);
    parts.push(`需权限 ${s.permissionMarked ?? 0}`);
  }
  return parts.join(' · ');
}

/**
 * 台账行的四类账（决策 W8）。
 *
 * `缺失` 与 `改名配对` 缺省时写「未核算」而不是 0：取消、失败、半轮的台账根本没做对账，
 * 把它们显示成"缺失 0"就是把"没算"说成"一条没缺"——IM-03 要防的正是这种假安心。
 */
function ledgerDiff(run: LocalScanRun): string {
  const s = run.stats;
  const parts = [
    `新增 ${s.added ?? 0}`,
    `变化 ${s.changed ?? 0}`,
    s.missing == null ? '缺失 未核算' : `缺失 ${s.missing}`,
    s.rematched == null ? '改名配对 未核算' : `改名配对 ${s.rematched}`,
  ];
  if ((s.permissionMarked ?? 0) > 0) parts.push(`需权限 ${s.permissionMarked}`);
  if ((s.unmatched ?? 0) > 0) parts.push(`未配对 ${s.unmatched}`);
  if ((s.hashSkipped ?? 0) > 0) parts.push(`指纹待补 ${s.hashSkipped}`);
  return parts.join(' · ');
}

function durationText(run: LocalScanRun | null): string {
  if (!run || !run.finishedAt) return '';
  const sec = Math.max(0, Math.round((run.finishedAt - run.startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function countText(rootId: string): string {
  const n = fileCounts.value[rootId];
  return n == null ? '—' : `${n.toLocaleString()} 条`;
}

async function refreshCounts(): Promise<void> {
  const next: Record<string, number> = {};
  for (const root of roots.value) {
    try {
      next[root.id] = await localScanService.countFiles(root.id);
    } catch {
      // 计数只影响一行说明文字，取不到就留空位，不把整页变成报错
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
  } finally {
    loading.value = false;
  }
}

/** 台账刷新：保持展开态重取，不经历「收起再展开」的闪烁 */
async function reloadHistory(rootId: string): Promise<void> {
  try {
    histories.value = { ...histories.value, [rootId]: await scan.history(rootId, 5) };
  } catch {
    // 展开着的台账取不到就留上一份，页面已有错误行兜住主要失败
  }
}

async function toggleHistory(rootId: string): Promise<void> {
  if (histories.value[rootId]) {
    const next = { ...histories.value };
    delete next[rootId];
    histories.value = next;
    return;
  }
  historyLoading.value = rootId;
  try {
    await reloadHistory(rootId);
  } finally {
    historyLoading.value = null;
  }
}

/** 暂停/取消在批边界才生效：这段过渡时间里保留「…中」措辞，等状态真变了再摘掉 */
async function runOp(rootId: string, op: 'pause' | 'cancel', action: () => Promise<unknown>): Promise<void> {
  pendingOp.value = { ...pendingOp.value, [rootId]: op };
  try {
    await action();
  } finally {
    if (!scan.isRunning(rootId)) {
      const next = { ...pendingOp.value };
      delete next[rootId];
      pendingOp.value = next;
    }
  }
}

function startScan(rootId: string): void {
  void scan.scan(rootId);
}

function resumeScan(rootId: string): void {
  void scan.resume(rootId);
}

function pauseScan(rootId: string): void {
  void runOp(rootId, 'pause', () => scan.pause(rootId));
}

function cancelScan(rootId: string): void {
  void runOp(rootId, 'cancel', () => scan.cancel(rootId));
}

let wasRunning = false;
watch(
  () => scan.tick,
  () => {
    const running = scan.anyRunning;
    if (wasRunning && !running) {
      // 一轮落定：计数与展开着的台账都要重新对一遍，否则显示的是开跑前的数
      void refreshCounts();
      for (const rootId of Object.keys(histories.value)) void reloadHistory(rootId);
    }
    for (const rootId of Object.keys(pendingOp.value)) {
      if (!scan.isRunning(rootId)) {
        const next = { ...pendingOp.value };
        delete next[rootId];
        pendingOp.value = next;
      }
    }
    wasRunning = running;
  },
);

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="scan-view">
    <AppHeader title="本地扫描" back>
      <template #actions>
        <button class="scan-view__head-btn" type="button" @click="rootsOpen = true">目录管理</button>
      </template>
    </AppHeader>

    <div v-if="loading" class="scan-view__loading" role="status">
      <LoadingSpinner :size="24" />
      <span>正在读取扫描台账…</span>
    </div>

    <EmptyState
      v-else-if="!supported"
      variant="aperture"
      title="这台设备暂时不能扫描"
      :description="LOCAL_FS_CAPABILITY_HINT[capability.reason ?? '']
        ?? '当前运行环境没有可用的目录读取通道，扫描入口保持不可用。'"
      action-text="查看本地目录"
      @action="rootsOpen = true"
    />

    <EmptyState
      v-else-if="roots.length === 0"
      variant="aperture"
      title="还没有可扫描的目录"
      description="先在「本地目录」里授权一个目录，再回到这一页开始扫描。"
      action-text="添加本地目录"
      @action="rootsOpen = true"
    />

    <template v-else>
      <div class="scan-view__notes">
        <p class="scan-view__note">
          只索引视频、字幕、NFO 与图片扩展名，其余文件计数不入库；单根最多
          {{ LOCAL_SCAN_MAX_ENTRIES.toLocaleString() }} 条、最深 {{ LOCAL_SCAN_MAX_DEPTH }} 层，触顶即停并给出原因。
        </p>
        <p class="scan-view__note">
          回到后台会自动停在批次边界，回前台自动继续；异常退出后重启会标为「已中断」，点「继续」从断点接着扫。
        </p>
        <p v-if="scan.error" class="scan-view__error" role="alert">{{ scan.error }}</p>
      </div>

      <article v-for="row in rows" :key="row.root.id" class="scan-view__card card">
        <header class="scan-view__head">
          <div class="scan-view__title">
            <span class="scan-view__name truncate-1">{{ row.root.displayName }}</span>
            <span class="scan-view__root-state">{{ ROOT_STATE_LABEL[row.root.state] ?? row.root.state }}</span>
          </div>
          <span class="scan-view__badge" :class="`scan-view__badge--${stateTone(row.run)}`">
            {{ stateLabel(row.run) }}
          </span>
        </header>

        <p class="scan-view__line">
          索引 {{ countText(row.root.id) }} ·
          {{ row.root.lastScanAt ? `上次完成 ${formatRelativeTime(row.root.lastScanAt, nowTick)}` : '尚无完成的扫描' }}
        </p>

        <p v-if="row.run && isBusy(row.run) && row.run.currentDir" class="scan-view__current truncate-1">
          正在读取：{{ row.run.currentDir }}
        </p>
        <p v-if="row.run" class="scan-view__line">{{ statsText(row.run) }}</p>
        <p v-if="row.run && isResumable(row.run)" class="scan-view__line scan-view__line--muted">
          游标还在：{{ row.run.cursor.pendingDirs.length }} 个目录待处理{{
            row.run.cursor.offset != null ? `，当前目录已取到第 ${row.run.cursor.offset} 条` : ''
          }}
        </p>
        <p v-if="row.run?.errorMessage" class="scan-view__reason">{{ row.run.errorMessage }}</p>
        <p v-if="row.run" class="scan-view__line scan-view__line--muted">
          {{ formatRelativeTime(row.run.updatedAt, nowTick) }}更新
          <template v-if="durationText(row.run)"> · 用时 {{ durationText(row.run) }}</template>
          · 第 {{ row.run.generation }} 轮
        </p>

        <div class="scan-view__actions">
          <button
            v-if="isBusy(row.run)"
            class="btn btn--ghost btn--sm"
            type="button"
            :disabled="!!pendingOp[row.root.id]"
            @click="pauseScan(row.root.id)"
          >
            {{ pendingOp[row.root.id] === 'pause' ? '暂停中…' : '暂停' }}
          </button>
          <button
            v-else-if="isResumable(row.run)"
            class="btn btn--primary btn--sm"
            type="button"
            :disabled="scan.busyRoot === row.root.id"
            @click="resumeScan(row.root.id)"
          >
            继续
          </button>
          <button
            v-else
            class="btn btn--primary btn--sm"
            type="button"
            :disabled="!supported || row.root.state !== 'granted' || scan.busyRoot === row.root.id"
            @click="startScan(row.root.id)"
          >
            {{ row.run ? '重新扫描' : '开始扫描' }}
          </button>
          <button
            v-if="isBusy(row.run) || isResumable(row.run)"
            class="btn btn--ghost btn--sm scan-view__danger"
            type="button"
            :disabled="pendingOp[row.root.id] === 'cancel'"
            @click="cancelScan(row.root.id)"
          >
            {{ pendingOp[row.root.id] === 'cancel' ? '取消中…' : '取消' }}
          </button>
          <button class="btn btn--ghost btn--sm" type="button" @click="toggleHistory(row.root.id)">
            {{ histories[row.root.id] ? '收起台账' : '扫描台账' }}
          </button>
        </div>

        <div v-if="row.root.state !== 'granted'" class="scan-view__hint">
          这个目录当前不能扫描，先在「目录管理」里重新授权或重新核验。
          <button class="scan-view__link" type="button" @click="rootsOpen = true">打开目录管理</button>
        </div>

        <div v-if="histories[row.root.id]" class="scan-view__ledger">
          <p v-if="historyLoading === row.root.id" class="scan-view__line scan-view__line--muted">读取中…</p>
          <ul v-else class="scan-view__ledger-list">
            <li v-for="item in histories[row.root.id]" :key="item.id" class="scan-view__ledger-row">
              <span class="scan-view__ledger-state">{{ STATE_META[item.state]?.label ?? item.state }}</span>
              <span class="scan-view__ledger-meta">
                <span class="truncate-1">
                  第 {{ item.generation }} 轮 · 入库 {{ item.stats.written }} ·
                  {{ formatRelativeTime(item.updatedAt, nowTick) }}
                  <template v-if="durationText(item)"> · 用时 {{ durationText(item) }}</template>
                </span>
                <span class="scan-view__ledger-diff truncate-1">{{ ledgerDiff(item) }}</span>
              </span>
            </li>
          </ul>
        </div>
      </article>

      <p class="scan-view__foot">
        扫描结果目前只用于索引与后续批次的整理，本页不提供播放入口；
        <button class="scan-view__link" type="button" @click="router.push('/settings')">返回设置</button>
      </p>
    </template>

    <LocalRootSheet v-model="rootsOpen" @changed="load" />
  </div>
</template>

<style scoped>
.scan-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4) var(--space-6);
}

.scan-view__head-btn {
  padding: var(--space-1) var(--space-2);
  border: none;
  border-radius: var(--radius-md);
  background-color: transparent;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.scan-view__loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-height: 160px;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.scan-view__notes {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.scan-view__note {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.6;
}

.scan-view__error {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.scan-view__card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.scan-view__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.scan-view__title {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex: 1 1 auto;
  min-width: 0;
}

.scan-view__name {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.scan-view__root-state {
  flex: 0 0 auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.scan-view__badge {
  flex: 0 0 auto;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.scan-view__badge--ok {
  background-color: var(--color-success-soft);
  color: var(--color-text-primary);
}

.scan-view__badge--warn {
  background-color: var(--color-warning-soft);
  color: var(--color-text-primary);
}

.scan-view__badge--bad {
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
}

.scan-view__badge--busy {
  background-color: var(--color-brand-soft);
  color: var(--color-text-primary);
}

.scan-view__badge--idle {
  background-color: var(--color-bg-base);
  color: var(--color-text-tertiary);
}

.scan-view__line {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.scan-view__line--muted {
  color: var(--color-text-tertiary);
}

.scan-view__current {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  font-family: var(--font-family-number);
}

.scan-view__reason {
  font: var(--text-caption);
  color: var(--color-warning);
  line-height: 1.5;
}

.scan-view__actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
}

.scan-view__danger {
  color: var(--color-danger);
}

.scan-view__hint {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.scan-view__link {
  border: none;
  padding: 0;
  background-color: transparent;
  color: var(--color-accent);
  font: var(--text-caption);
  text-decoration: underline;
}

.scan-view__ledger {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-2);
  border-top: var(--border-default);
}

.scan-view__ledger-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  list-style: none;
  margin: 0;
  padding: 0;
}

.scan-view__ledger-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.scan-view__ledger-state {
  flex: 0 0 auto;
  min-width: 56px;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.scan-view__ledger-meta {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 四类账单独一行。flex 列里的子项默认 min-width:auto 不肯收缩，不补这条窄屏会把整行撑出去 */
.scan-view__ledger-diff {
  min-width: 0;
}

.scan-view__foot {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.6;
}
</style>
