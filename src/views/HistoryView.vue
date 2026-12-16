<script setup lang="ts">
/**
 * 观看历史（页面蓝图 §8）
 *
 * HI-01 之后这一页读的是**作品级投影**：一部作品一张卡（决策 W1——跨源、跨季都折成一张，
 * 卡面回答的是用户心里的「这部看到哪了」），各源分别看到哪收在展开层里，展开时按卡上的账本
 * 实时读事实行（决策 W6：不把各源摘要固化进投影）。
 * 今天 / 昨天 / 更早 分组（sticky）；卡内 ⋯ 操作；删除是整组清账，可撤销（决策 W4）。
 * 纯本地数据：不显示离线横幅。源已移除时标出来且不可播放（AC-35）。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import type { HistoryRecord, LoadState, WorkHistoryRecord } from '@/types';
import type { WorkHistorySnapshot } from '@/services/workHistoryService';
import { historyGroupOf } from '@/shared/time';
import { routeOfNav } from '@/shared/workHistoryRoute';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import StateView from '@/components/common/StateView.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import WorkHistoryItem from '@/components/media/WorkHistoryItem.vue';
import { useHistoryStore } from '@/stores/historyStore';
import { historyService } from '@/services/historyService';
import { workHistoryService } from '@/services/workHistoryService';
import { useSourceStore } from '@/stores/sourceStore';
import { useToast } from '@/composables/useToast';
import { beginSharedCover } from '@/composables/useSharedElement';
import { useUiStore } from '@/stores/uiStore';
import { toErrorShape } from '@/shared/errors';

const router = useRouter();
const history = useHistoryStore();
const sources = useSourceStore();
const toast = useToast();
const ui = useUiStore();

const menuWork = ref<WorkHistoryRecord | null>(null);
const menuRecord = ref<HistoryRecord | null>(null);
const menuOpen = ref(false);

/**
 * 展开层：键在 = 展开，值 `null` = 正在按账本点查事实行。
 * 用整体替换而不是原地改，Vue 的响应式才看得见（`ref<Record>` 不做深层代理）。
 */
const expanded = ref<Record<string, HistoryRecord[] | null>>({});

const loading = computed(() => history.state === 'idle' || history.state === 'loading');
const isEmpty = computed(() => history.works.length === 0);

/** 交给 StateView 的四态；优先级与原 v-if/v-else-if 链逐条一致 */
const viewState = computed<LoadState>(() => {
  if (loading.value) return 'loading';
  if (history.error) return 'error';
  if (isEmpty.value) return 'empty';
  return 'success';
});

/** 已移除的源 id：卡与展开层都要标「源已移除」（AC-35） */
const removedSourceIds = computed(() => {
  const alive = new Set(sources.sources.map((source) => source.id));
  const out = new Set<string>();
  for (const rec of history.items) if (!alive.has(rec.sourceId)) out.add(rec.sourceId);
  return out;
});

const groups = computed(() => {
  const sorted = [...history.works].sort((a, b) => b.updatedAt - a.updatedAt);
  const buckets: Record<'今天' | '昨天' | '更早', WorkHistoryRecord[]> = { 今天: [], 昨天: [], 更早: [] };
  for (const card of sorted) {
    buckets[historyGroupOf(card.updatedAt)].push(card);
  }
  return (['今天', '昨天', '更早'] as const)
    .map((label) => ({ label, items: buckets[label] }))
    .filter((g) => g.items.length > 0);
});

onMounted(async () => {
  // `loadWorks` 与 `load` 分开：投影只在历史页要（决策 W5——首页沿用 history，不读投影）
  await Promise.all([sources.load(), history.load(), history.loadWorks()]);
});

function isSourceRemoved(sourceId: string | null): boolean {
  if (!sourceId) return false;
  return !sources.sources.some((source) => source.id === sourceId);
}

/**
 * 卡面起播按重播线索分派三条链路，键的口径见 `routeOfNav`（与片单条目卡共用一份）。
 */
function playWork(card: WorkHistoryRecord, origin?: HTMLElement): void {
  const nav = card.nav;
  if (!nav?.mediaId) {
    // 两条事实表都指不出可播目标（老记录没留身份、本地条目已换根）：卡片照旧显示，起播让路给片库
    toast.info('这条记录指不出播放目标，请到媒体库或详情页重新起播');
    return;
  }
  if (isSourceRemoved(nav.sourceId)) {
    toast.error('无法播放，源已移除');
    return;
  }
  beginSharedCover(origin);
  void router.push(routeOfNav(nav));
}

function playRecord(rec: HistoryRecord, origin?: HTMLElement): void {
  if (isSourceRemoved(rec.sourceId)) {
    toast.error('无法播放，源已移除');
    return;
  }
  beginSharedCover(origin);
  void router.push({
    name: 'player',
    params: { mediaId: rec.mediaId, ...(rec.episodeId ? { episodeId: rec.episodeId } : {}) },
    query: rec.lineId ? { lineId: rec.lineId } : {},
  });
}

async function toggleWork(card: WorkHistoryRecord): Promise<void> {
  if (card.id in expanded.value) {
    const next = { ...expanded.value };
    delete next[card.id];
    expanded.value = next;
    return;
  }
  expanded.value = { ...expanded.value, [card.id]: null };
  try {
    // 决策 W6：展开是实时读事实行，读卡里固化的摘要会陈旧
    const rows = await workHistoryService.listSourcesOfWork(card.id);
    expanded.value = { ...expanded.value, [card.id]: rows };
  } catch (e) {
    const next = { ...expanded.value };
    delete next[card.id];
    expanded.value = next;
    toast.error(toErrorShape(e).message);
  }
}

/** 展开层里的事实行变了（删了一条 / 撤销回来）时，把开着的几层重读一遍 */
async function refreshExpanded(): Promise<void> {
  for (const workId of Object.keys(expanded.value)) {
    const rows = await workHistoryService.listSourcesOfWork(workId).catch(() => null);
    if (rows) expanded.value = { ...expanded.value, [workId]: rows };
  }
}

/** 弹层里的「展开/收起各源进度」：关掉弹层再走卡片那条同一入口，避免两处逻辑各写一遍 */
function toggleWorkFromMenu(): void {
  const card = menuWork.value;
  menuOpen.value = false;
  if (card) void toggleWork(card);
}

function openWorkMenu(card: WorkHistoryRecord): void {
  menuWork.value = card;
  menuRecord.value = null;
  menuOpen.value = true;
}

function openRecordMenu(rec: HistoryRecord): void {
  menuRecord.value = rec;
  menuWork.value = null;
  menuOpen.value = true;
}

/*
 * B7 · 桌面右键菜单：不改任何既有动作，只是「把当前目标写进 menu ref → 调那张 ⋯ 弹层用的同一个函数」。
 * 于是「删除这条/整部」继续走原来的删除+撤销 toast（未新造 ConfirmDialog）、「详情/下载」继续走同一跳转，
 * 单一真源、零行为分叉。sheet 里的同名函数开头会 menuOpen=false，这里 sheet 本就关着，无副作用。
 */
function onWorkContext(kind: 'toggle' | 'detail' | 'download' | 'delete', card: WorkHistoryRecord): void {
  menuWork.value = card;
  menuRecord.value = null;
  if (kind === 'toggle') toggleWorkFromMenu();
  else if (kind === 'detail') viewDetail();
  else if (kind === 'download') download();
  else void removeWorkGroup();
}

function onRecordContext(kind: 'detail' | 'download' | 'delete', rec: HistoryRecord): void {
  menuRecord.value = rec;
  menuWork.value = null;
  if (kind === 'detail') viewDetail();
  else if (kind === 'download') download();
  else void removeOne();
}

async function removeOne(): Promise<void> {
  const rec = menuRecord.value;
  if (!rec) return;
  menuOpen.value = false;
  try {
    await history.remove(rec.id);
    await refreshExpanded();
    toast.action('已删除该条记录', { label: '撤销', onClick: () => void restoreRecord(rec) }, 'success');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/** 撤销：按原 id 写回，播放进度与 `updatedAt`（分组归属）都不重算 */
async function restoreRecord(rec: HistoryRecord): Promise<void> {
  try {
    await historyService.restore(rec);
    await refreshExpanded();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/**
 * 整组删除（决策 W4）：卡 + `history` 行 + `playbackProgress` 行同轮清账，撤销按快照原样写回。
 * 只删卡不删事实行是「卡没了、记录还在」的反面——这里三张表一起动，界面才不会再长回同一张卡。
 */
async function removeWorkGroup(): Promise<void> {
  const card = menuWork.value;
  if (!card) return;
  menuOpen.value = false;
  try {
    const snapshots = await workHistoryService.removeWorks([card.id]);
    const next = { ...expanded.value };
    delete next[card.id];
    expanded.value = next;
    await Promise.all([history.load(), history.refreshWorks()]);
    toast.action(
      `已删除《${card.title || '该作品'}》的全部记录`,
      { label: '撤销', onClick: () => void undoWorkRemoval(snapshots) },
      'success',
    );
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function undoWorkRemoval(snapshots: WorkHistorySnapshot[]): Promise<void> {
  try {
    await workHistoryService.restoreWorks(snapshots);
    await Promise.all([history.load(), history.refreshWorks(), refreshExpanded()]);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function viewDetail(): void {
  const card = menuWork.value;
  const rec = menuRecord.value;
  menuOpen.value = false;
  const sourceId = rec?.sourceId ?? card?.nav?.sourceId ?? '';
  const mediaId = rec?.mediaId ?? card?.nav?.mediaId ?? '';
  if (!sourceId || !mediaId) {
    toast.info('这条记录没有可跳转的条目，请到媒体库或详情页查找');
    return;
  }
  void router.push({ name: 'detail', params: { mediaId }, query: { sourceId } });
}

function download(): void {
  const card = menuWork.value;
  const rec = menuRecord.value;
  menuOpen.value = false;
  const sourceId = rec?.sourceId ?? card?.nav?.sourceId ?? '';
  const mediaId = rec?.mediaId ?? card?.nav?.mediaId ?? '';
  if (!sourceId || !mediaId) {
    toast.info('这条记录指不出条目，请先到详情页选择');
    return;
  }
  void router.push({ name: 'detail', params: { mediaId }, query: { sourceId } });
  toast.info('请在详情页选择要下载的集数');
}

async function clearAll(): Promise<void> {
  const ok = await ui.confirm({
    title: '清空观看历史？',
    message: '清空后不可恢复，收藏与下载不受影响。',
    confirmText: '清空',
    danger: true,
  });
  if (!ok) return;
  try {
    await history.clear();
    expanded.value = {};
    toast.success('已清空观看历史');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function goBack(): void {
  if (globalThis.history.length > 1) router.back();
  else void router.replace('/');
}

function goLibrary(): void {
  void router.push('/library');
}

function goReport(): void {
  void router.push('/report');
}

async function retry(): Promise<void> {
  await Promise.all([history.load(), history.loadWorks()]);
}
</script>

<template>
  <main class="history-page" data-route="history">
    <AppHeader title="观看历史" back>
      <template #actions>
        <button
          class="history-report"
          type="button"
          :disabled="history.items.length === 0"
          @click="goReport"
        >
          报告
        </button>
        <button
          class="history-clear"
          type="button"
          :disabled="history.items.length === 0"
          @click="clearAll"
        >
          清空
        </button>
      </template>
    </AppHeader>

    <div class="history-body" data-scroll="page">
      <StateView :state="viewState">
        <template #loading>
          <div class="history-loading" role="status">
            <LoadingSpinner :size="24" />
            <span>正在读取历史…</span>
          </div>
        </template>

        <template #error>
          <ErrorState :error="history.error" back-text="返回" @retry="retry" @back="goBack" />
        </template>

        <template #empty>
          <EmptyState
            variant="history"
            title="还没有观看记录"
            description="看过的内容会出现在这里"
            action-text="去媒体库"
            @action="goLibrary"
          />
        </template>

        <section v-for="group in groups" :key="group.label" class="history-group">
          <h2 class="history-group__title">{{ group.label }}</h2>
          <ul>
            <li v-for="card in group.items" :key="card.id">
              <WorkHistoryItem
                :record="card"
                :expanded="card.id in expanded"
                :sources="expanded[card.id] ?? null"
                :removed-source-ids="removedSourceIds"
                @select="playWork"
                @toggle="toggleWork"
                @menu="openWorkMenu"
                @play-source="playRecord"
                @menu-source="openRecordMenu"
                @context="onWorkContext"
                @context-source="onRecordContext"
              />
            </li>
          </ul>
        </section>
      </StateView>
    </div>

    <!-- 卡的操作（`menuWork`）与展开层里某条源记录的操作（`menuRecord`）共用这一张弹层 -->
    <BottomSheet v-model="menuOpen" :title="menuWork?.title ?? menuRecord?.title ?? '操作'">
      <ul class="sheet-list">
        <li v-if="menuWork">
          <button class="sheet-list__item" type="button" @click="toggleWorkFromMenu">
            {{ menuWork.id in expanded ? '收起各源进度' : '展开各源进度' }}
          </button>
        </li>
        <li><button class="sheet-list__item" type="button" @click="download">下载</button></li>
        <li><button class="sheet-list__item" type="button" @click="viewDetail">查看详情</button></li>
        <li v-if="menuRecord">
          <button class="sheet-list__item sheet-list__item--danger" type="button" @click="removeOne">
            删除这条记录
          </button>
        </li>
        <li v-if="menuWork">
          <button class="sheet-list__item sheet-list__item--danger" type="button" @click="removeWorkGroup">
            删除整部作品的记录
          </button>
        </li>
      </ul>
    </BottomSheet>
  </main>
</template>

<style scoped>
.history-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background-color: var(--color-bg-base);
}

.history-clear {
  min-width: 44px;
  height: 44px;
  padding: 0 var(--space-2);
  font: var(--text-label);
  color: var(--color-brand-text);
}

.history-report {
  min-width: 44px;
  height: 44px;
  padding: 0 var(--space-2);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.history-report:disabled {
  color: var(--color-text-disabled);
}

.history-clear:disabled {
  color: var(--color-text-disabled);
}

.history-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--layout-page-padding-x) calc(var(--space-6) + var(--safe-bottom));
}

.history-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-8);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.history-group + .history-group {
  margin-top: var(--space-4);
}

.history-group__title {
  position: sticky;
  top: var(--layout-header-height);
  z-index: 2;
  padding: var(--space-2) 0;
  background-color: var(--color-bg-base);
  font: var(--text-title-3);
  color: var(--color-text-primary);
}

.sheet-list {
  display: flex;
  flex-direction: column;
}

.sheet-list__item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 52px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  text-align: left;
}

.sheet-list__item--danger {
  color: var(--color-danger);
}
</style>
