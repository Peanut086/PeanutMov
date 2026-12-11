<script setup lang="ts">
/**
 * 迁移与重关联向导（BK-02 批次 E）
 *
 * 备份恢复把本地片库的用户数据写进暂存表之后就停了——那些行指向的是「哪个根、哪条相对路径」，
 * 不是这台设备的文件。这一段必须有人带着走完，否则「导入了」与「数据回来了」之间就断着一段
 * 谁都没说的空白，而用户看到的是一个空片库。
 *
 * 五步是**顺序建议**，不是状态机：每一步的读数都直接来自库里现算（暂存表 + 本机根 + 索引），
 * 所以回退去上一步重做不会造成界面与数据不一致。三条硬约束：
 *
 * - **写正式表只发生在第 5 步，且必须用户点确认**。前四步全部只动 `relinkItems`。
 * - **不承诺自动认亲**。备份根与本机根靠用户绑定（决策 U1），界面只做抽检提示，不做「猜一个」。
 * - **报「未核算」而不是 0**（决策 V2）：指纹没算成、预算触顶，都要如实念出来。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import type { BackupFile, BackupImportReport, BackupMode, LocalRootRecord, RelinkItem, RelinkReport } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import RelinkManualSheet from '@/components/relink/RelinkManualSheet.vue';
import { formatBytes } from '@/components/common/format';
import { backupService } from '@/services/backupService';
import {
  applyRelinkRoot,
  bindRoot,
  buildPlan,
  countMissingProgressByRoot,
  currentRelinkSessionId,
  discardRelinkSession,
  estimateRootOverlap,
  getRelinkReport,
  listBindableRoots,
  listRelinkRoots,
  loadApplyJournal,
  loadSessionItems,
  matchRoot,
  undoRelinkApply,
  type RelinkApplyResult,
  type RelinkRootView,
} from '@/services/backupRelinkService';
import { localRootService } from '@/services/localRootService';
import { useUiStore } from '@/stores/uiStore';
import { useToast } from '@/composables/useToast';
import { useEventSubscriptions } from '@/composables/useEventSubscriptions';
import { toErrorShape } from '@/shared/errors';
import { BACKUP_LOCAL_INDEX_MAX_FILES, LOCAL_SCAN_HASH_BUDGET_PER_RUN, RELINK_MAX_ITEMS } from '@/shared/constants';

const router = useRouter();
const ui = useUiStore();
const toast = useToast();

const STEP_LABELS = ['导入备份', '授权目录', '绑定与匹配', '核对报告', '写回与校验'] as const;

const step = ref(1);
const loading = ref(true);
const errorText = ref<string | null>(null);
const busy = ref<string | null>(null);

const sessionId = ref<string | null>(null);
const views = ref<RelinkRootView[]>([]);
const bindable = ref<Array<LocalRootRecord & { entryCount: number }>>([]);
const report = ref<RelinkReport | null>(null);
/** 备份根 → 用户在候选里挑的本机根（还没绑定，只是选择） */
const picks = ref<Record<number, string>>({});
/** 备份根 → 抽检结果（`null` = 没绑，界面上不念） */
const overlaps = ref<Record<number, { sampled: number; hit: number; ratio: number | null } | null>>({});
/** 匹配进行中的根，配合 `abortMatch` 的软中止 */
const matching = ref<Record<number, boolean>>({});
const abortFlags = new Map<number, { aborted: boolean }>();
/** 已写回的根 → 落库结果 */
const applyResults = ref<Record<number, RelinkApplyResult>>({});
/** 本机根 → 仍标着「文件不在」的进度条数（第 5 步的校验读数） */
const keptMissing = ref<Record<string, number>>({});
const journalCount = ref<number | null>(null);

const rootsOpen = ref(false);
const manualOpen = ref(false);
const manualItem = ref<RelinkItem | null>(null);
const activeRootIndex = ref<number | null>(null);

/** 导入用 */
const fileInput = ref<HTMLInputElement | null>(null);
const parsed = ref<BackupFile | null>(null);
const importMode = ref<BackupMode>('merge');
const importReport = ref<BackupImportReport | null>(null);

const boundRoots = computed(() => bindable.value);
const unmatchedFiles = ref<RelinkItem[]>([]);
const hasSession = computed(() => !!sessionId.value);
const allBound = computed(() => views.value.length > 0 && views.value.every((row) => !!row.boundRootId));
const anyApplied = computed(() => Object.keys(applyResults.value).length > 0);

/** 暂存行的载荷是便携节点，模板里不做类型断言（会被插值解析吃掉），统一从这两个口读 */
function itemPath(item: RelinkItem): string {
  const payload = item.payload as { relativePath?: string } | null;
  return payload?.relativePath ?? item.portableKey;
}

function itemSize(item: RelinkItem): number | null {
  const payload = item.payload as { size?: number | null } | null;
  return payload?.size ?? null;
}

function matchedText(row: RelinkRootView): string {
  return `${row.matched}/${row.total}`;
}

function overlapText(rootIndex: number): string {
  const hit = overlaps.value[rootIndex];
  if (!hit) return '';
  if (hit.ratio === null) return '备份没带文件索引，无法抽检重合度';
  const percent = Math.round(hit.ratio * 100);
  return `抽检 ${hit.sampled} 条命中 ${hit.hit} 条（${percent}%）`;
}

function isLowOverlap(rootIndex: number): boolean {
  const hit = overlaps.value[rootIndex];
  return !!hit && hit.ratio !== null && hit.ratio < 0.3;
}

async function refresh(): Promise<void> {
  if (!sessionId.value) {
    views.value = [];
    report.value = null;
    unmatchedFiles.value = [];
    return;
  }
  const sid = sessionId.value;
  views.value = await listRelinkRoots(sid);
  report.value = await getRelinkReport(sid);
  bindable.value = await listBindableRoots();
}

async function refreshUnmatched(rootIndex: number | null): Promise<void> {
  if (!sessionId.value) {
    unmatchedFiles.value = [];
    return;
  }
  const items = await loadSessionItems(sessionId.value);
  unmatchedFiles.value = items
    .filter((item) => item.kind === 'file' && item.rootIndex === rootIndex
      && (item.match === 'missing' || item.match === 'conflict'))
    .slice(0, 200);
}

async function load(): Promise<void> {
  loading.value = true;
  errorText.value = null;
  try {
    sessionId.value = await currentRelinkSessionId();
    await refresh();
    if (sessionId.value && views.value.length > 0) step.value = 3;
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
});

// 别处（备份页）导入完成时，这一页要自己把新会话捡起来，不依赖跳转顺序。
// 走 `useEventSubscriptions` 而不是裸 `appEvents.on`：这个页面是路由级组件，
// 离开时不销毁订阅等于每进一次就多留一个 `load`，切回来还会并发跑两份。
useEventSubscriptions((on) => {
  on('relink:pending', () => {
    void load();
  });
});

/* ---------- 第 1 步：导入 ---------- */

function openFilePicker(): void {
  fileInput.value?.click();
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  busy.value = 'parse';
  errorText.value = null;
  try {
    parsed.value = await backupService.parseBackup(file);
    importReport.value = null;
  } catch (e) {
    parsed.value = null;
    errorText.value = `这份文件读不了：${toErrorShape(e).message}`;
  } finally {
    busy.value = null;
    if (input) input.value = '';
  }
}

async function runImport(): Promise<void> {
  if (!parsed.value || busy.value) return;
  if (importMode.value === 'overwrite') {
    const ok = await ui.confirm({
      title: '覆盖导入？',
      message: '源、收藏、历史等会被备份内容替换。本地片库的正式表不动，只清掉上一批待重关联的暂存行。',
      confirmText: '仍然覆盖',
      danger: true,
    });
    if (!ok) return;
  }
  busy.value = 'import';
  errorText.value = null;
  try {
    const report = await backupService.importData(parsed.value, importMode.value, {
      snapshotReason: '迁移向导导入',
    });
    importReport.value = report;
    if (report.relinkItems === 0) {
      toast.success('这份备份没有带本地片库数据，无需重关联');
      parsed.value = null;
      return;
    }
    sessionId.value = await currentRelinkSessionId();
    await refresh();
    parsed.value = null;
    step.value = 2;
  } catch (e) {
    errorText.value = `导入失败：${toErrorShape(e).message}`;
  } finally {
    busy.value = null;
  }
}

/* ---------- 第 2 步：授权 ---------- */

async function authorize(): Promise<void> {
  busy.value = 'authorize';
  errorText.value = null;
  try {
    const added = await localRootService.add();
    if (added) toast.success(`已添加目录「${added.displayName}」，去扫描页建索引`);
    bindable.value = await listBindableRoots();
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = null;
  }
}

/* ---------- 第 3 步：绑定与匹配 ---------- */

async function doBind(rootIndex: number, rootId: string | null): Promise<void> {
  busy.value = `bind:${rootIndex}`;
  errorText.value = null;
  try {
    await bindRoot(sessionId.value ?? '', rootIndex, rootId);
    overlaps.value = { ...overlaps.value, [rootIndex]: rootId ? await estimateRootOverlap(sessionId.value ?? '', rootIndex, rootId) : null };
    await refresh();
    if (activeRootIndex.value === rootIndex) await refreshUnmatched(rootIndex);
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = null;
  }
}

async function doMatch(rootIndex: number): Promise<void> {
  if (!sessionId.value || matching.value[rootIndex]) return;
  const flag = { aborted: false };
  abortFlags.set(rootIndex, flag);
  matching.value = { ...matching.value, [rootIndex]: true };
  errorText.value = null;
  try {
    report.value = await matchRoot(sessionId.value, rootIndex, { signal: flag });
    await refresh();
    await refreshUnmatched(rootIndex);
    activeRootIndex.value = rootIndex;
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    abortFlags.delete(rootIndex);
    const next = { ...matching.value };
    delete next[rootIndex];
    matching.value = next;
  }
}

function abortMatch(rootIndex: number): void {
  const flag = abortFlags.get(rootIndex);
  if (flag) flag.aborted = true;
}

/* ---------- 第 4 步：报告与手工指认 ---------- */

function openManual(rootIndex: number, item: RelinkItem | null): void {
  activeRootIndex.value = rootIndex;
  manualItem.value = item;
  manualOpen.value = true;
}

async function onManualAssigned(): Promise<void> {
  if (activeRootIndex.value === null) return;
  await refresh();
  await refreshUnmatched(activeRootIndex.value);
}

/* ---------- 第 5 步：写回与校验 ---------- */

async function applyRoot(rootIndex: number): Promise<void> {
  if (!sessionId.value || busy.value) return;
  const plan = await buildPlan(sessionId.value);
  const bound = views.value.find((row) => row.rootIndex === rootIndex)?.boundRootId ?? '';
  const mine = plan.items.filter((item) => item.rootId === bound).length;
  const ok = await ui.confirm({
    title: '把这些记录写回本机片库？',
    message:
      `当前共 ${plan.items.length} 条已配上的记录（其中该目录 ${mine} 条）。`
      + '写入只动进度、解析确认、封面、元数据与片单起播线索，不会移动或删除任何文件。',
    confirmText: '写回',
  });
  if (!ok) return;
  busy.value = `apply:${rootIndex}`;
  errorText.value = null;
  try {
    const result = await applyRelinkRoot(sessionId.value, rootIndex);
    applyResults.value = { ...applyResults.value, [rootIndex]: result };
    await refresh();
    if (result.fenced) {
      toast.error('该目录在你匹配后又扫过一轮，本次没有写入任何数据。请重新匹配后再写回。');
      return;
    }
    const bound = views.value.find((row) => row.rootIndex === rootIndex)?.boundRootId;
    if (bound) keptMissing.value = { ...keptMissing.value, [bound]: await countMissingProgressByRoot(bound) };
    journalCount.value = (await loadApplyJournal(sessionId.value))?.progress.length ?? 0;
    toast.success(`该目录已写回 进度${result.progress} / 确认${result.parseOverrides} / 封面${result.posterOverrides} / 元数据${result.workMetadata} / 记录${result.kv}${result.collectionItems > 0 ? ` / 片单线索${result.collectionItems}` : ''}`);
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = null;
  }
}

async function undoApply(): Promise<void> {
  if (!sessionId.value || busy.value) return;
  const journal = await loadApplyJournal(sessionId.value);
  if (!journal) {
    toast.error('没有可撤销的写回记录');
    return;
  }
  const ok = await ui.confirm({
    title: '撤销本批写回？',
    message:
      `按写回留痕逐条恢复：进度 ${journal.progress.length} 条（本机原有的放回原值，这批新建的才删）、`
      + `识别确认 ${journal.parseOverrides.length} 条、封面 ${journal.posterDirs.length} 个目录、`
      + `元数据 ${journal.workMetadata.length} 条、记录 ${journal.kv.length} 格`
      // 撤销只把条目退回「待接回本机文件」那一样，不会把片单里的条目删掉
      + (journal.collectionItems.length > 0 ? `、片单起播线索 ${journal.collectionItems.length} 条` : '') + '。'
      + `这次写回用掉的 ${journal.staged.length} 条待接记录会回到报告里，可以重新匹配再写；`
      + `文件已配上，「文件不在」的标记不会翻回去。`,
    confirmText: '撤销',
    danger: true,
  });
  if (!ok) return;
  busy.value = 'undo';
  try {
    await undoRelinkApply(sessionId.value);
    applyResults.value = {};
    keptMissing.value = {};
    journalCount.value = null;
    toast.success('已撤销本批写回');
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = null;
  }
}

async function discard(): Promise<void> {
  if (!sessionId.value || busy.value) return;
  const ok = await ui.confirm({
    title: '放弃这批待重关联记录？',
    message: '只清暂存表，本机片库与已写回的数据都不动。以后想再接，重新导入一次备份即可。',
    confirmText: '放弃',
    danger: true,
  });
  if (!ok) return;
  busy.value = 'discard';
  try {
    const removed = await discardRelinkSession(sessionId.value);
    sessionId.value = null;
    views.value = [];
    report.value = null;
    unmatchedFiles.value = [];
    applyResults.value = {};
    step.value = 1;
    toast.success(`已清掉 ${removed} 条暂存记录`);
  } catch (e) {
    errorText.value = toErrorShape(e).message;
  } finally {
    busy.value = null;
  }
}

function gotoScan(): void {
  void router.push('/settings/local-scan');
}

function gotoBackup(): void {
  void router.push('/settings/backup');
}

const reportCells = computed(() => {
  const r = report.value;
  if (!r) return [];
  const uncounted = r.unhashed > 0 ? `（另有 ${r.unhashed} 条未核算）` : '';
  return [
    { key: 'matched', label: '按原位置命中', value: String(r.matched), tone: 'ok' },
    { key: 'relocated', label: '位置变了但内容对得上', value: String(r.relocated), tone: 'ok' },
    { key: 'changed', label: '内容有变', value: String(r.changed), tone: 'warn' },
    { key: 'manual', label: '手工指认', value: String(r.manual), tone: 'ok' },
    { key: 'conflict', label: '冲突（需手工）', value: `${r.conflict}${uncounted}`, tone: 'warn' },
    { key: 'missing', label: '没找到', value: String(r.missing), tone: 'bad' },
    { key: 'pending', label: '还没匹配', value: String(r.pending), tone: 'idle' },
  ];
});
</script>

<template>
  <div class="migration">
    <AppHeader title="迁移与重关联" back>
      <template #actions>
        <button class="migration__head-btn" type="button" @click="gotoBackup">备份页</button>
      </template>
    </AppHeader>

    <div v-if="loading" class="migration__loading" role="status">
      <LoadingSpinner :size="24" />
      <span>正在读取待重关联记录…</span>
    </div>

    <EmptyState
      v-else-if="!hasSession && step === 1"
      variant="aperture"
      title="现在没有待接回的记录"
      description="导入一份带本地片库的备份后，这里会列出每个目录的匹配情况，并把用户数据接回这台设备的文件上。"
      action-text="去备份页导入"
      @action="gotoBackup"
    />

    <template v-else>
      <ol class="migration__steps">
        <li
          v-for="(label, index) in STEP_LABELS"
          :key="label"
          class="migration__step"
          :class="{ 'migration__step--active': step === index + 1, 'migration__step--done': step > index + 1 }"
        >
          <button type="button" :disabled="index === 0 && !hasSession" @click="step = index + 1">
            {{ index + 1 }} · {{ label }}
          </button>
        </li>
      </ol>

      <p v-if="errorText" class="migration__error" role="alert">{{ errorText }}</p>

      <!-- 1 导入 -->
      <section v-if="step === 1" class="migration__card card">
        <h2 class="migration__title">导入一份带本地片库的备份</h2>
        <p class="migration__desc">
          这一步只把源、收藏、历史等写进正式表，并把本地片库的用户数据（续播位置、解析确认、
          封面、NFO 结论）写进一张暂存表；正式表里的本地域一行都不动——那些 id 是这台设备扫出来的。
        </p>
        <button class="btn btn--secondary" type="button" :disabled="busy === 'parse'" @click="openFilePicker">
          {{ busy === 'parse' ? '正在读取…' : '选择备份 JSON 文件' }}
        </button>
        <input
          ref="fileInput"
          class="migration__file"
          type="file"
          accept=".json,application/json"
          @change="onFileChange"
        />
        <p v-if="parsed" class="migration__line">
          已读取：本地片库 {{ parsed.localLibrary?.roots.length ?? 0 }} 个目录 /
          {{ parsed.localLibrary?.files.length ?? 0 }} 条文件索引 /
          {{ parsed.localLibrary?.progress.length ?? 0 }} 条逐版本进度
          <span v-if="parsed.localLibrary?.truncated">（该备份导出时已触顶 {{ BACKUP_LOCAL_INDEX_MAX_FILES.toLocaleString() }} 条上限）</span>
        </p>
        <div v-if="parsed" class="migration__mode">
          <button
            class="migration__chip"
            :class="{ 'migration__chip--active': importMode === 'merge' }"
            type="button"
            @click="importMode = 'merge'"
          >
            合并（本机更新的留下）
          </button>
          <button
            class="migration__chip"
            :class="{ 'migration__chip--active': importMode === 'overwrite' }"
            type="button"
            @click="importMode = 'overwrite'"
          >
            覆盖（备份即事实）
          </button>
        </div>
        <button
          v-if="parsed"
          class="btn btn--primary btn--lg"
          type="button"
          :disabled="busy === 'import'"
          @click="runImport"
        >
          {{ busy === 'import' ? '正在导入…' : '开始导入' }}
        </button>
        <p v-if="importReport" class="migration__line">
          已导入：源 {{ importReport.sources }} / 收藏 {{ importReport.favorites }} / 历史 {{ importReport.history }} ·
          待重关联 {{ importReport.relinkItems }} 条
        </p>
        <p v-if="hasSession" class="migration__hint">
          这台设备上已经有一批待接回的记录（上限 {{ RELINK_MAX_ITEMS.toLocaleString() }} 条），
          直接跳到第 3 步即可；再次导入会把上一批暂存行换掉。
        </p>
      </section>

      <!-- 2 授权 -->
      <section v-else-if="step === 2" class="migration__card card">
        <h2 class="migration__title">先让这台设备能读到那些目录</h2>
        <p class="migration__desc">
          备份里记的是相对路径，接回哪台设备、挂在哪个盘都由这里的授权决定。
          已授权 {{ bindable.length }} 个目录；没索引过的目录请先扫一轮，否则候选是空的。
        </p>
        <ul class="migration__list">
          <li v-for="root in bindable" :key="root.id" class="migration__row">
            <span class="migration__row-name truncate-1">{{ root.displayName }}</span>
            <span class="migration__row-facts">
              索引 {{ root.entryCount.toLocaleString() }} 条 · {{ root.state === 'granted' ? '可访问' : '需要处理' }}
            </span>
          </li>
        </ul>
        <p v-if="bindable.length === 0" class="migration__hint">还没有授权任何目录。</p>
        <div class="migration__actions">
          <button class="btn btn--primary" type="button" :disabled="busy === 'authorize'" @click="authorize">
            {{ busy === 'authorize' ? '等待授权…' : '授权一个新目录' }}
          </button>
          <button class="btn btn--ghost" type="button" @click="rootsOpen = true">目录管理</button>
          <button class="btn btn--ghost" type="button" @click="gotoScan">去扫描页</button>
          <button class="btn btn--secondary" type="button" :disabled="!hasSession" @click="step = 3">下一步</button>
        </div>
      </section>

      <!-- 3 绑定与匹配 -->
      <section v-else-if="step === 3" class="migration__card card">
        <h2 class="migration__title">把备份里的目录指到本机目录</h2>
        <p class="migration__desc">
          同名目录在两块盘上太常见，因此不自动猜。选好后会抽检相对路径重合度，偏低时给提示，
          但仍以你的确认为准。匹配按四级依据走：原路径 → 内容指纹 → 大小+修改时间 → 手工。
        </p>
        <article v-for="row in views" :key="row.rootIndex" class="migration__root">
          <header class="migration__root-head">
            <span class="migration__root-name truncate-1">{{ row.displayName }}</span>
            <span class="migration__row-facts">
              备份内 {{ row.fileCount }} 条 · 已配 {{ matchedText(row) }}
            </span>
          </header>
          <div class="migration__bind">
            <select
              class="migration__select"
              :value="row.boundRootId ?? picks[row.rootIndex] ?? ''"
              @change="doBind(row.rootIndex, ($event.target as HTMLSelectElement).value || null)"
            >
              <option value="">未绑定</option>
              <option v-for="cand in boundRoots" :key="cand.id" :value="cand.id">
                {{ cand.displayName }}（索引 {{ cand.entryCount }} 条）
              </option>
            </select>
            <button
              class="btn btn--primary btn--sm"
              type="button"
              :disabled="!row.boundRootId || !!matching[row.rootIndex]"
              @click="doMatch(row.rootIndex)"
            >
              {{ matching[row.rootIndex] ? '匹配中…' : '开始匹配' }}
            </button>
            <button
              v-if="matching[row.rootIndex]"
              class="btn btn--ghost btn--sm"
              type="button"
              @click="abortMatch(row.rootIndex)"
            >
              中止
            </button>
          </div>
          <p v-if="overlaps[row.rootIndex]" class="migration__hint" :class="{ 'migration__hint--warn': isLowOverlap(row.rootIndex) }">
            {{ overlapText(row.rootIndex) }}
            <template v-if="isLowOverlap(row.rootIndex)">——这不太像备份里的那个目录，确认一下再匹配。</template>
          </p>
          <p v-if="row.boundRootId && row.state !== 'granted'" class="migration__hint migration__hint--warn">
            本机这个目录当前不是「可访问」状态，匹配可能大面积落空；先在目录管理里重新授权。
          </p>
        </article>
        <p v-if="views.length === 0" class="migration__hint">这份备份没有带目录清单。</p>
        <div class="migration__actions">
          <button class="btn btn--secondary" type="button" :disabled="!allBound" @click="step = 4">
            下一步（核对报告）
          </button>
        </div>
        <p v-if="!allBound" class="migration__hint">每个目录都绑上才能进下一步。</p>
      </section>

      <!-- 4 报告 -->
      <section v-else-if="step === 4" class="migration__card card">
        <h2 class="migration__title">匹配报告</h2>
        <dl class="migration__report">
          <template v-for="cell in reportCells" :key="cell.key">
            <dt class="migration__report-label" :class="`migration__report-label--${cell.tone}`">{{ cell.label }}</dt>
            <dd class="migration__report-value">{{ cell.value }}</dd>
          </template>
        </dl>
        <p v-if="report && report.hashUsed > 0" class="migration__hint">
          本次现采了 {{ report.hashUsed }} 次内容指纹（单轮预算 {{ LOCAL_SCAN_HASH_BUDGET_PER_RUN }}）{{
            report.unmatched > 0 ? `，另有 ${report.unmatched} 组候选因工作量触顶未判定` : ''
          }}。
        </p>
        <p v-if="report && report.total >= RELINK_MAX_ITEMS" class="migration__hint migration__hint--warn">
          待接列表已触顶 {{ RELINK_MAX_ITEMS.toLocaleString() }} 条：备份里超出的部分没有写进来，
          这部分数据要接回请分批（先把无关目录从片库授权里去掉再重新导入）。
        </p>

        <div class="migration__sub">
          <span class="migration__sub-title">逐目录未配上清单</span>
          <select class="migration__select" :value="activeRootIndex ?? ''" @change="activeRootIndex = Number(($event.target as HTMLSelectElement).value) || null; refreshUnmatched(activeRootIndex)">
            <option value="">选择目录</option>
            <option v-for="row in views" :key="row.rootIndex" :value="row.rootIndex">{{ row.displayName }}</option>
          </select>
        </div>
        <p v-if="activeRootIndex === null" class="migration__hint">选一个目录，把没配上的文件列出来。</p>
        <ul v-else-if="unmatchedFiles.length === 0" class="migration__hint">这个目录没有需要手工处理的文件行。</ul>
        <ul v-else class="migration__list">
          <li v-for="item in unmatchedFiles" :key="item.id" class="migration__row">
            <span class="migration__row-name truncate-1">{{ itemPath(item) }}</span>
            <span class="migration__row-facts">
              {{ item.match === 'conflict' ? (item.note ?? '多个候选') : (item.note ?? '没找到') }} ·
              {{ formatBytes(itemSize(item)) }}
            </span>
            <button class="btn btn--ghost btn--sm" type="button" @click="openManual(item.rootIndex, item)">手工指认</button>
          </li>
        </ul>
        <p v-if="unmatchedFiles.length >= 200" class="migration__hint">清单只列前 200 条，其余同样按上述状态计入报告。</p>
        <div class="migration__actions">
          <button class="btn btn--secondary" type="button" @click="step = 5">下一步（写回）</button>
        </div>
      </section>

      <!-- 5 写回 -->
      <section v-else class="migration__card card">
        <h2 class="migration__title">写回本机片库</h2>
        <p class="migration__desc">
          只有这一步会动正式表，且逐个目录确认。写入不产生文件事实（不移动、不删除、不复制视频字节），
          只把用户数据钉到已经扫出来的条目上；本机已有的更新数据按「新者胜」保留，报告里会念条数。
        </p>
        <article v-for="row in views" :key="row.rootIndex" class="migration__root">
          <header class="migration__root-head">
            <span class="migration__root-name truncate-1">{{ row.displayName }}</span>
            <span class="migration__row-facts">已配 {{ matchedText(row) }}</span>
          </header>
          <div class="migration__actions">
            <button
              class="btn btn--primary btn--sm"
              type="button"
              :disabled="!row.boundRootId || busy === `apply:${row.rootIndex}` || row.matched === 0"
              @click="applyRoot(row.rootIndex)"
            >
              {{ busy === `apply:${row.rootIndex}` ? '写入中…' : '写回这个目录' }}
            </button>
          </div>
          <p v-if="applyResults[row.rootIndex]" class="migration__line">
            进度 {{ applyResults[row.rootIndex].progress }} · 确认 {{ applyResults[row.rootIndex].parseOverrides }} ·
            封面 {{ applyResults[row.rootIndex].posterOverrides }} · 元数据 {{ applyResults[row.rootIndex].workMetadata }} ·
            记录 {{ applyResults[row.rootIndex].kv }} ·
            <!-- 片单线索只在真补了的时候念：0 是常态（多数备份没带片单），挂着「片单线索 0」只会让人找这是哪件事 -->
            <template v-if="applyResults[row.rootIndex].collectionItems > 0">
              片单线索 {{ applyResults[row.rootIndex].collectionItems }} ·
            </template>
            本机更新保留 {{ applyResults[row.rootIndex].keptNewer }}
            <template v-if="applyResults[row.rootIndex].fenced">（被扫描代次闸门拦下，未写入）</template>
          </p>
          <p
            v-if="applyResults[row.rootIndex] && !applyResults[row.rootIndex].fenced && row.boundRootId && keptMissing[row.boundRootId] != null"
            class="migration__hint"
          >
            校验：该目录仍有 {{ keptMissing[row.boundRootId] }} 条进度标着「文件不在」——
            它们的位置还在，接上文件即可续播。
          </p>
        </article>

        <div class="migration__actions migration__actions--tail">
          <button class="btn btn--secondary" type="button" :disabled="busy === 'undo' || !anyApplied" @click="undoApply">
            撤销本批写回
          </button>
          <button class="btn btn--ghost" type="button" :disabled="busy === 'discard'" @click="discard">
            放弃这批待接记录
          </button>
          <button class="btn btn--ghost" type="button" @click="gotoBackup">回退到导入前快照</button>
        </div>
        <p v-if="journalCount !== null" class="migration__hint">
          写回留痕：本批可撤销进度 {{ journalCount }} 条，本机原有的会放回原值而不是删掉
          （备份页的导入前快照是另一条退路）。
        </p>
      </section>
    </template>

    <LocalRootSheet v-model="rootsOpen" @changed="refresh" />
    <RelinkManualSheet
      v-model="manualOpen"
      :session-id="sessionId"
      :item="manualItem"
      :root-id="views.find((row) => row.rootIndex === activeRootIndex)?.boundRootId ?? null"
      :root-name="views.find((row) => row.rootIndex === activeRootIndex)?.displayName ?? null"
      @assigned="onManualAssigned"
    />
  </div>
</template>

<style scoped>
.migration {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4) var(--space-6);
}

.migration__head-btn {
  padding: var(--space-1) var(--space-2);
  border: none;
  border-radius: var(--radius-md);
  background-color: transparent;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.migration__loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  min-height: 160px;
  justify-content: center;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.migration__steps {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
  list-style: none;
  margin: 0;
  padding: 0;
}

.migration__step button {
  padding: var(--space-1) var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.migration__step--active button {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
  color: var(--color-text-primary);
}

.migration__step--done button {
  color: var(--color-success);
}

.migration__error {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.migration__card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.migration__title {
  margin: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.migration__desc,
.migration__hint {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.6;
}

.migration__hint--warn {
  color: var(--color-warning);
}

.migration__line {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.migration__file {
  display: none;
}

.migration__mode,
.migration__actions {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
  align-items: center;
}

.migration__actions--tail {
  padding-top: var(--space-2);
  border-top: var(--border-default);
}

.migration__chip {
  padding: var(--space-1) var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-full);
  background-color: transparent;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.migration__chip--active {
  border-color: var(--color-brand);
  color: var(--color-text-primary);
  background-color: var(--color-brand-soft);
}

.migration__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  list-style: none;
  margin: 0;
  padding: 0;
}

.migration__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.migration__row-name {
  flex: 1 1 200px;
  min-width: 0;
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.migration__row-facts {
  display: flex;
  gap: var(--space-1);
  flex-wrap: wrap;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.migration__root {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-base);
}

.migration__root-head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.migration__root-name {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  min-width: 0;
}

.migration__bind {
  display: flex;
  gap: var(--space-1);
  align-items: center;
  flex-wrap: wrap;
}

.migration__select {
  flex: 1 1 180px;
  min-width: 0;
  padding: var(--space-1) var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.migration__report {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-1) var(--space-2);
  margin: 0;
}

.migration__report-label {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.migration__report-label--ok {
  color: var(--color-success);
}

.migration__report-label--warn {
  color: var(--color-warning);
}

.migration__report-label--bad {
  color: var(--color-danger);
}

.migration__report-value {
  margin: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.migration__sub {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: var(--border-default);
}

.migration__sub-title {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

/* 全局只有 `btn--lg`，向导里按钮密集，需要一档更矮的 */
.btn--sm {
  padding: var(--space-1) var(--space-2);
  font: var(--text-caption);
}
</style>
