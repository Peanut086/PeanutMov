<script setup lang="ts">
/**
 * 扫描报告页（IM-04 批次 D）
 *
 * 批次 A 把「这一轮扫完有几条要动手」算成了读模型（`localScanReportService`），本页把它
 * 念成可操作的清单。呈现口径与首页 `RepairQueueCard` 同源：标签、出处徽章、建议动作
 * 全部取自 `LOCAL_REPORT_ISSUE_META`，同一份数据在两页必须念出同样的话。
 *
 * 三条本页自己的纪律：
 *
 * 1. **动作与标签表一一对应**。权限受限给「重新授权」（授权真的落定才自动整根重扫）；
 *    文件不存在与目录失败给整根「重新扫描」；目录失败另给逐条「复制路径」帮用户去文件
 *    管理器里看一眼；扩展名给逐条「忽略」；待确认给逐条「核对」打开
 *    `LocalParseReviewSheet`。打开目录（决策 Z3）第一版只给完整路径与复制，不做原生打开。
 * 2. **复制的路径必须拿得回来用**。SAF 的 uri 不是文件路径，念出来没法在文件管理器里
 *    定位，所以复制的是「根名 + 相对路径」这一段用户认识的话。
 * 3. **忽略是台账不是删除**。忽略区逐条列出已忽略的记录并给「恢复」；恢复不需要重扫，
 *    下一轮报告自己念回来（`localScanIgnoreService` 的口径）。
 * 4. **字幕编码是按需校验（批次 E）**。扫描期不读字幕字节，所以这一类在报告里先是
 *    「未知」；按钮点了才读（单次有上限），四档结论分开念——「没读」的两档不说成「判过了」。
 *
 * 刷新不靠定时器：订 `localRoots:changed` / `localScan:changed` / `localWorks:changed` /
 * `localScanIgnore:changed`（同首页就绪卡；进度事件每批一次，刻意不订）。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import LocalParseReviewSheet from '@/components/library/LocalParseReviewSheet.vue';
import { useToast } from '@/composables/useToast';
import { useEventSubscriptions } from '@/composables/useEventSubscriptions';
import {
  ignore as ignorePath,
  listByRoot as listIgnored,
  unignore as restoreIgnored,
  type LocalScanIgnoreEntry,
} from '@/services/localScanIgnoreService';
import { localRootService } from '@/services/localRootService';
import { localScanReportService } from '@/services/localScanReportService';
import {
  probeRootSubtitles,
  type LocalSubtitleProbeOutcome,
  type LocalSubtitleProbeResult,
  type LocalSubtitleProbeState,
} from '@/services/localSubtitleProbeService';
import { useScanStore } from '@/stores/scanStore';
import { LOCAL_REPORT_ITEM_LIMIT } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import {
  LOCAL_REPORT_ISSUE_META,
  LOCAL_REPORT_ISSUE_ORDER,
  scanStateLabel,
  scanStateTone,
} from '@/shared/localScanLabels';
import type { ScanStateTone } from '@/shared/localScanLabels';
import { formatRelativeTime } from '@/shared/time';
import type {
  LocalReportCategory,
  LocalReportItem,
  LocalReportStatus,
  LocalRootRecord,
  LocalRootReport,
} from '@/types';
import type { LocalParseReviewTarget } from '@/types/libraryQuery';

const router = useRouter();
const toast = useToast();
const scan = useScanStore();

const loading = ref(true);
const nowTick = ref(Date.now());
const roots = computed(() => localRootService.roots.value);
const reports = ref<Record<string, LocalRootReport>>({});
/** 忽略区按根念；读失败按空清单处理（忽略区只是台账的摘录，不该挡住报告本体） */
const ignoredLists = ref<Record<string, LocalScanIgnoreEntry[]>>({});
/** 「重新授权」是用户手势里的动作，进行中不允许重复点 */
const authBusy = ref<string | null>(null);

/** 批次 E：字幕编码校验的会话内结论（服务层不落 DB），按根存 */
const probeStates = ref<Record<string, LocalSubtitleProbeState>>({});
const probeBusyRoot = ref<string | null>(null);
const probeProgress = ref({ done: 0, total: 0 });

const reviewOpen = ref(false);
const reviewTarget = ref<LocalParseReviewTarget | null>(null);
const reviewRootName = ref<string | null>(null);

/** `localScanLabels` 的五档色调落到本页的四档 class（与首页卡同一张映射表） */
const TONE_CLASS: Record<ScanStateTone, 'ok' | 'warn' | 'bad' | 'pending'> = {
  ok: 'ok',
  warn: 'warn',
  bad: 'bad',
  busy: 'pending',
  idle: 'pending',
};

const STATUS_TEXT: Record<LocalReportStatus, string> = {
  ready: '',
  no_run: '这个根还没有扫描记录，先去本地扫描页跑一轮，报告才有可念的内容。',
  running: '扫描进行中，本轮不读数；跑完会自动重算。',
  failed: '这一根的核对没有完成；下一轮扫描结束后会自动重算。',
};

function rootById(id: string): LocalRootRecord | undefined {
  return roots.value.find((root) => root.id === id);
}

/** 类别总量的量词随类变：目录失败数的是目录，其余数的是条目；混加是假精确 */
function countText(c: LocalReportCategory): string {
  if (c.count === null) return '未知';
  return c.kind === 'dir_failed'
    ? `${c.count.toLocaleString()} 个目录`
    : `${c.count.toLocaleString()} 条`;
}

/** 没话说的类不占行：计数 0 且没有忽略；「未知」必须占行——它不是 0 */
function showCategory(c: LocalReportCategory): boolean {
  if (c.evidence === 'unavailable') return true;
  return c.count !== 0 || c.ignored > 0;
}

/** 台账两类的 note 已经念过「另有 N 条没在这里列出」，这里只补其余类漏掉的那句 */
function showTruncated(c: LocalReportCategory): boolean {
  return c.truncated && !(c.note ?? '').includes('列出');
}

function catTone(kind: keyof typeof LOCAL_REPORT_ISSUE_META): 'ok' | 'warn' | 'bad' | 'pending' {
  return TONE_CLASS[LOCAL_REPORT_ISSUE_META[kind].tone] ?? 'pending';
}

/** 完整路径：SAF uri 念出来没法用，复制「根名 + 相对路径」这一段用户认识的话 */
function fullPathOf(rootId: string, relativePath: string): string {
  const name = rootById(rootId)?.displayName ?? '';
  return relativePath ? `${name}/${relativePath}` : name;
}

async function copyPath(rootId: string, relativePath: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(fullPathOf(rootId, relativePath));
    toast.success('路径已复制');
  } catch {
    toast.error('复制失败');
  }
}

/**
 * 权限受限的修复：先重新授权（必须在用户手势里，见 `localRootService.ensureRootAccess`），
 * 授权真的落定才整根重扫——原生端「拿到」与「能用」是两件事，靠探针的结论而不是返回值。
 */
async function reauthorize(rootId: string): Promise<void> {
  if (authBusy.value) return;
  authBusy.value = rootId;
  try {
    const record = await localRootService.ensureRootAccess(rootId);
    if (!record) {
      toast.error('没有找到这个目录的记录');
      return;
    }
    if (record.state !== 'granted') {
      toast.error('授权没有生效，稍后再试');
      return;
    }
    toast.success('授权已更新，开始整根重扫');
    await scan.scan(rootId);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    authBusy.value = null;
  }
}

async function rescan(rootId: string): Promise<void> {
  await scan.scan(rootId);
}

async function ignoreItem(rootId: string, relativePath: string): Promise<void> {
  try {
    await ignorePath(rootId, relativePath);
    toast.success('已忽略，之后的核对不再列出');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function restoreItem(rootId: string, relativePath: string): Promise<void> {
  try {
    await restoreIgnored(rootId, relativePath);
    toast.success('已恢复提醒');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/** 待确认的明细是目录粒度：面板按 rootId + dirPath 取该目录的逐条清单 */
function openReview(root: LocalRootRecord, item: LocalReportItem): void {
  reviewTarget.value = { rootId: root.id, dirPath: item.path, title: item.name };
  reviewRootName.value = root.displayName;
  reviewOpen.value = true;
}

/* ---------------- 字幕编码按需校验（批次 E） ---------------- */

const PROBE_OUTCOME_TEXT: Record<LocalSubtitleProbeOutcome, string> = {
  ok: '编码已确认',
  uncertain: '编码未能确认；播放时可在字幕面板手动指定',
  too_large: '超过 4 MB 上限，没有读取',
  read_failed: '读不到；授权或路径可能有问题',
};

function probeStateOf(rootId: string): LocalSubtitleProbeState | null {
  return probeStates.value[rootId] ?? null;
}

/** 计数行只念非零档：为零的档念出来是噪声，「已校验 N 条」本身已经交代了其余的没问题 */
function probeSummaryOf(rootId: string): string {
  const state = probeStateOf(rootId);
  if (!state) return '';
  if (state.total === 0) return '索引里没有可校验的字幕（位图字幕 .sub 不算）';
  const counts: Record<LocalSubtitleProbeOutcome, number> = {
    ok: 0,
    uncertain: 0,
    too_large: 0,
    read_failed: 0,
  };
  for (const r of state.results) counts[r.outcome] += 1;
  const segs: string[] = [];
  if (counts.ok > 0) segs.push(`编码已确认 ${counts.ok}`);
  if (counts.uncertain > 0) segs.push(`未能确认 ${counts.uncertain}`);
  if (counts.too_large > 0) segs.push(`超限未读 ${counts.too_large}`);
  if (counts.read_failed > 0) segs.push(`读不到 ${counts.read_failed}`);
  const tail = segs.length > 0 ? `：${segs.join('、')}` : '';
  return `已校验 ${state.results.length} / ${state.total} 条${tail}`;
}

/** 可疑明细 = 没判成 ok 的（含两档没读成的），展示时套用与类别明细同一条上限 */
function suspiciousOf(state: LocalSubtitleProbeState): LocalSubtitleProbeResult[] {
  return state.results.filter((r) => r.outcome !== 'ok');
}

async function probeSubtitles(rootId: string): Promise<void> {
  if (probeBusyRoot.value) return;
  probeBusyRoot.value = rootId;
  probeProgress.value = { done: 0, total: 0 };
  try {
    probeStates.value[rootId] = await probeRootSubtitles(rootId, {
      onProgress: (done, total) => {
        probeProgress.value = { done, total };
      },
    });
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    probeBusyRoot.value = null;
  }
}

let inFlight: Promise<void> | null = null;
let pendingAgain = false;

/** 拉平一次全部读数（口径同首页就绪卡：并发合成一次，收尾补跑一遍） */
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
        await localRootService.list();
        const ids = roots.value.map((root) => root.id);
        await scan.load(ids);
        const nextIgnores: Record<string, LocalScanIgnoreEntry[]> = {};
        for (const id of ids) {
          try {
            nextIgnores[id] = await listIgnored(id);
          } catch {
            nextIgnores[id] = [];
          }
        }
        ignoredLists.value = nextIgnores;
        reports.value = await localScanReportService.reportOfAll(ids);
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

useEventSubscriptions((on) => {
  on('localRoots:changed', () => {
    localScanReportService.invalidate();
    probeStates.value = {};
    void refresh();
  });
  on('localScan:changed', ({ rootId }) => {
    // 校验结论只对当时的 revision 成立：扫描落定就清掉，不给界面留对不上索引的旧答案
    if (rootId) delete probeStates.value[rootId];
    void refresh();
  });
  // 待确认那一类来自作品投影：投影重建完数字才会变，缓存戳里带 builtAt，重取即新
  on('localWorks:changed', ({ rootId }) => {
    localScanReportService.invalidate(rootId);
    void refresh();
  });
  // 忽略/恢复不在缓存戳里，服务层自己会丢缓存；这里补一次页面快照重取
  on('localScanIgnore:changed', ({ rootId }) => {
    localScanReportService.invalidate(rootId);
    void refresh();
  });
});

onMounted(() => {
  void refresh(true);
});
</script>

<template>
  <div class="report-view">
    <AppHeader title="扫描报告" back />

    <div v-if="loading" class="report-view__loading" role="status">
      <LoadingSpinner :size="24" />
      <span>正在核对扫描结果…</span>
    </div>

    <EmptyState
      v-else-if="roots.length === 0"
      variant="aperture"
      title="还没有可核对的目录"
      description="先在本地扫描页授权并扫描一个目录，报告才有可念的内容。"
      action-text="去本地扫描"
      @action="router.push('/settings/local-scan')"
    />

    <template v-else>
      <p class="report-view__note">
        报告念的是最近一轮的台账与索引；「忽略」只是不再提醒，证据仍在台账里，随时可恢复。
      </p>
      <p v-if="scan.error" class="report-view__error" role="alert">{{ scan.error }}</p>

      <article v-for="root in roots" :key="root.id" class="report-view__card card">
        <header class="report-view__head">
          <span class="report-view__name truncate-1">{{ root.displayName }}</span>
          <span
            v-if="reports[root.id]?.status === 'ready' && reports[root.id]?.runState"
            class="report-view__badge"
            :class="
              `report-view__badge--${
                TONE_CLASS[scanStateTone(reports[root.id]!.runState!)]
              }`
            "
          >
            {{ scanStateLabel(reports[root.id]!.runState!) }}
          </span>
        </header>

        <template v-if="reports[root.id]?.status === 'ready'">
          <p class="report-view__line">
            <template v-if="reports[root.id]?.finishedAt">
              完成于 {{ formatRelativeTime(reports[root.id]!.finishedAt!, nowTick) }}
            </template>
            <template v-else>尚无完成时刻</template>
          </p>

          <!-- 归并读数只在真合并过重复行的那一轮出现（BUG-03 批次 B），null 时整句不渲染 -->
          <p v-if="reports[root.id]?.mergeNote" class="report-view__line">
            {{ reports[root.id]!.mergeNote }}
          </p>

          <template v-for="kind in LOCAL_REPORT_ISSUE_ORDER" :key="kind">
            <section
              v-if="showCategory(reports[root.id]!.categories[kind])"
              class="report-view__cat"
              :data-cat="kind"
            >
            <div class="report-view__cat-line">
              <span class="report-view__cat-label">{{ LOCAL_REPORT_ISSUE_META[kind].label }}</span>
              <span
                class="report-view__cat-count"
                :class="`report-view__count--${catTone(kind)}`"
              >
                {{ countText(reports[root.id]!.categories[kind]) }}
              </span>
              <span class="report-view__cat-source">{{ LOCAL_REPORT_ISSUE_META[kind].source }}</span>
            </div>
            <p class="report-view__cat-repair">{{ LOCAL_REPORT_ISSUE_META[kind].repair }}</p>
            <p v-if="reports[root.id]!.categories[kind].note" class="report-view__cat-note">
              {{ reports[root.id]!.categories[kind].note }}
            </p>

            <ul v-if="reports[root.id]!.categories[kind].items.length > 0" class="report-view__items">
              <li
                v-for="item in reports[root.id]!.categories[kind].items"
                :key="item.path"
                class="report-view__item"
              >
                <div class="report-view__item-line">
                  <span class="report-view__item-path truncate-1">{{ item.path || '（根目录）' }}</span>
                  <span v-if="item.count != null" class="report-view__item-count">
                    {{ item.count }} {{ LOCAL_REPORT_ISSUE_META[kind].countLabel }}
                  </span>
                </div>
                <p v-if="item.note" class="report-view__item-note">{{ item.note }}</p>
                <div class="report-view__item-actions">
                  <button
                    v-if="kind === 'unparsed'"
                    class="btn btn--ghost btn--sm"
                    type="button"
                    @click="openReview(root, item)"
                  >
                    核对
                  </button>
                  <button
                    v-else-if="kind === 'ext_skipped' || kind === 'rematch_unmatched'"
                    class="btn btn--ghost btn--sm"
                    type="button"
                    @click="ignoreItem(root.id, item.path)"
                  >
                    忽略
                  </button>
                  <button
                    v-else-if="kind === 'dir_failed'"
                    class="btn btn--ghost btn--sm"
                    type="button"
                    @click="copyPath(root.id, item.path)"
                  >
                    复制路径
                  </button>
                </div>
              </li>
            </ul>
            <p v-if="showTruncated(reports[root.id]!.categories[kind])" class="report-view__cat-note">
              明细没有列全，可能还有未列出的（每类最多列 {{ LOCAL_REPORT_ITEM_LIMIT }} 条）。
            </p>

            <div v-if="kind === 'permission' || kind === 'missing' || kind === 'dir_failed'" class="report-view__cat-actions">
              <button
                v-if="kind === 'permission'"
                class="btn btn--primary btn--sm"
                type="button"
                :disabled="authBusy === root.id"
                @click="reauthorize(root.id)"
              >
                {{ authBusy === root.id ? '授权中…' : '重新授权' }}
              </button>
              <button
                v-else
                class="btn btn--primary btn--sm"
                type="button"
                :disabled="scan.busyRoot === root.id"
                @click="rescan(root.id)"
              >
                重新扫描
              </button>
            </div>
            <div v-else-if="kind === 'subtitle_codec'" class="report-view__cat-actions">
              <button
                class="btn btn--primary btn--sm"
                type="button"
                data-action="probe-subtitles"
                :disabled="probeBusyRoot !== null"
                @click="probeSubtitles(root.id)"
              >
                {{
                  probeBusyRoot === root.id
                    ? `校验中 ${probeProgress.done}/${probeProgress.total}…`
                    : '校验字幕编码'
                }}
              </button>
            </div>

            <div v-if="kind === 'subtitle_codec' && probeStateOf(root.id)" class="report-view__probe" data-probe>
              <p class="report-view__probe-line">{{ probeSummaryOf(root.id) }}</p>
              <ul v-if="suspiciousOf(probeStateOf(root.id)!).length > 0" class="report-view__items">
                <li
                  v-for="r in suspiciousOf(probeStateOf(root.id)!).slice(0, LOCAL_REPORT_ITEM_LIMIT)"
                  :key="r.fileId"
                  class="report-view__item"
                >
                  <span class="report-view__item-path truncate-1">{{ r.relativePath }}</span>
                  <p class="report-view__item-note">{{ PROBE_OUTCOME_TEXT[r.outcome] }}</p>
                </li>
              </ul>
              <p
                v-if="suspiciousOf(probeStateOf(root.id)!).length > LOCAL_REPORT_ITEM_LIMIT"
                class="report-view__cat-note"
              >
                存疑明细没有列全，可能还有未列出的（最多列 {{ LOCAL_REPORT_ITEM_LIMIT }} 条）。
              </p>
              <p v-if="probeStateOf(root.id)!.remaining > 0" class="report-view__cat-note">
                还有 {{ probeStateOf(root.id)!.remaining }} 条没校验；再点一次接着读，已判过的不会重复读。
              </p>
            </div>
            </section>
          </template>
        </template>

        <p v-else class="report-view__line">{{ STATUS_TEXT[reports[root.id]?.status ?? 'failed'] }}</p>

        <div v-if="(ignoredLists[root.id] ?? []).length > 0" class="report-view__ignored">
          <p class="report-view__ignored-title">
            已忽略 {{ (ignoredLists[root.id] ?? []).length }} 条记录（不再提醒，可恢复）
          </p>
          <ul class="report-view__ignored-list">
            <li
              v-for="entry in ignoredLists[root.id]"
              :key="entry.relativePath"
              class="report-view__ignored-row"
            >
              <span class="report-view__item-path truncate-1">{{ entry.relativePath || '（根目录）' }}</span>
              <button
                class="btn btn--ghost btn--sm"
                type="button"
                @click="restoreItem(root.id, entry.relativePath)"
              >
                恢复
              </button>
            </li>
          </ul>
        </div>
      </article>

      <p class="report-view__foot">
        扫描的开始 / 暂停 / 台账在
        <button class="report-view__link" type="button" @click="router.push('/settings/local-scan')">
          本地扫描页
        </button>。
      </p>
    </template>

    <LocalParseReviewSheet v-model="reviewOpen" :target="reviewTarget" :root-name="reviewRootName" />
  </div>
</template>

<style scoped>
.report-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4) var(--space-6);
}

.report-view__loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-height: 160px;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.report-view__note {
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.6;
}

.report-view__error {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
}

.report-view__card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.report-view__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.report-view__name {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.report-view__badge {
  flex: 0 0 auto;
  padding: 0 var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.report-view__badge--ok {
  background-color: var(--color-success-soft);
  color: var(--color-text-primary);
}

.report-view__badge--warn {
  background-color: var(--color-warning-soft);
  color: var(--color-text-primary);
}

.report-view__badge--bad {
  background-color: var(--color-danger-soft);
  color: var(--color-text-primary);
}

.report-view__badge--pending {
  background-color: var(--color-bg-base);
  color: var(--color-text-tertiary);
}

.report-view__line {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.report-view__cat {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border);
}

.report-view__cat-line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.report-view__cat-label {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.report-view__cat-count {
  flex: none;
  font: var(--text-label);
}

.report-view__count--ok {
  color: var(--color-success);
}

.report-view__count--warn {
  color: var(--color-warning);
}

.report-view__count--bad {
  color: var(--color-danger);
}

.report-view__count--pending {
  color: var(--color-text-secondary);
}

.report-view__cat-source {
  flex: none;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.report-view__cat-repair,
.report-view__cat-note,
.report-view__item-note {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.5;
}

.report-view__items {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.report-view__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.report-view__item-line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.report-view__item-path {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
  font-family: var(--font-family-number);
}

.report-view__item-count {
  flex: none;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.report-view__item-actions {
  display: flex;
  gap: var(--space-1);
}

.report-view__cat-actions {
  display: flex;
  gap: var(--space-1);
  align-self: flex-start;
}

.report-view__probe {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.report-view__probe-line {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.report-view__ignored {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.report-view__ignored-title {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.report-view__ignored-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.report-view__ignored-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.report-view__ignored-row .report-view__item-path {
  flex: 1 1 auto;
}

.report-view__foot {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
  color: var(--color-text-tertiary);
  font: var(--text-caption);
  line-height: 1.6;
}

.report-view__link {
  border: none;
  padding: 0;
  background-color: transparent;
  color: var(--color-accent);
  font: var(--text-caption);
  text-decoration: underline;
}
</style>
