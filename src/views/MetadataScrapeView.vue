<script setup lang="ts">
/**
 * 元数据刮削（F09）
 *
 * 这一页的主语是「本机那些只有目录名的片子」：一列一部，念的是"最像的那条是谁、有多少把握、
 * 生成出来的 NFO 会改哪些字段"。不是海报墙，也不是搜索页——用户要补的是自己库里那批
 * 「一个 MP4 躺在 `沙丘.2021.1080p.mkv` 目录里，元数据什么都没有」的作品。
 *
 * 三条口径：
 * 1. **默认关，且开关与令牌都在本机**。没开开关或没填令牌时一个请求都不发（`gateText`），
 *    界面上直接说出拦在哪一格，而不是让按钮灰着让人猜。
 * 2. **只有高置信自动入账**。中/低置信只列候选，要点一下才算（`metadataScrapeService.gradeOf`）；
 *    写错的元数据比没元数据更麻烦——它会顺着 NFO 一路污染到 Kodi/Emby。
 * 3. **产物是草稿，不是"已写入片库"**。`localFs` 桥没有写面，所以这一版给的是差异预览 +
 *    复制 / 导出到应用私有目录。这句话在界面上说明白，不含糊过去。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import AppHeader from '@/components/layout/AppHeader.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import ScrapeCandidateCard from '@/components/library/ScrapeCandidateCard.vue';
import { metadataScrapeService } from '@/services/metadataScrapeService';
import { readStatus, setToken } from '@/services/tmdbClientService';
import type { TmdbStatus } from '@/services/tmdbClientService';
import { copyTextToClipboard } from '@/services/relayPackService';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToast } from '@/composables/useToast';
import { SCRAPE_MAX_TARGETS_PER_RUN } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import type { NfoDraft, ScrapeCandidate, ScrapeMatch, ScrapeProgress, ScrapeRunSummary, ScrapeTarget } from '@/types';

const settings = useSettingsStore();
const toast = useToast();

const status = ref<TmdbStatus | null>(null);
const tokenDraft = ref('');
const tokenRejected = ref(false);
const targets = ref<ScrapeTarget[]>([]);
const matches = ref<Map<string, ScrapeMatch>>(new Map());
const ledgerCount = ref(0);
const loading = ref(true);

const running = ref(false);
const progress = ref<ScrapeProgress | null>(null);
const summary = ref<ScrapeRunSummary | null>(null);
const busyKey = ref<string | null>(null);
let controller: AbortController | null = null;

const pickOpen = ref(false);
const pickTarget = ref<ScrapeTarget | null>(null);
const candidates = ref<ScrapeCandidate[]>([]);
const pickBusy = ref(false);

const draftOpen = ref(false);
const draft = ref<NfoDraft | null>(null);
const draftMatch = ref<ScrapeMatch | null>(null);

onMounted(() => {
  void boot();
});

onBeforeUnmount(() => {
  controller?.abort();
  controller = null;
});

/** 进页只做本机读取：不探测网络，"能不能跑"由 `gateText` 一句话说清 */
async function boot(): Promise<void> {
  loading.value = true;
  try {
    const [st, rows] = await Promise.all([readStatus(), metadataScrapeService.listMatches()]);
    status.value = st;
    ledgerCount.value = rows.length;
    matches.value = new Map(rows.map((row) => [row.workId, row]));
    targets.value = await metadataScrapeService.listTargets(null, SCRAPE_MAX_TARGETS_PER_RUN);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    loading.value = false;
  }
}

const gateText = computed(() => {
  if (!status.value) return null;
  if (!status.value.enabled) return '自动刮削处于关闭状态，先在下方打开开关';
  if (!status.value.hasToken) return '还没有填写 TMDB 令牌，打开开关也不会发请求';
  return null;
});

const ready = computed(() => gateText.value === null);
const scopeText = computed(() => `本机取前 ${targets.value.length} 部 · 每部 1~2 个 TMDB 请求 · 语言 ${status.value?.language ?? 'zh-CN'}`);
const progressText = computed(() => {
  const p = progress.value;
  if (!p) return null;
  return `${p.done}/${p.total} 部 · 入账 ${p.matched} · 没配上 ${p.unmatched} · 没刮成 ${p.failed}${p.current ? ` · 正在看《${p.current}》` : ''}`;
});

async function toggleEnabled(value: boolean): Promise<void> {
  await settings.updateMetadataScrape({ enabled: value });
  status.value = await readStatus();
  toast.info(value ? '已开启：这一步只会让按钮可用，请求仍在点「开始刮削」时才发' : '已关闭，配置与台账都留着');
}

async function saveToken(): Promise<void> {
  const res = await setToken(tokenDraft.value);
  tokenRejected.value = res.rejected;
  if (res.hasToken) {
    tokenDraft.value = '';
    toast.success('令牌已存到本机（不进备份、不进日志）');
  } else if (!res.rejected) {
    toast.info('已清除本机令牌');
  }
  status.value = await readStatus();
}

async function startBatch(): Promise<void> {
  if (!ready.value || running.value) return;
  running.value = true;
  summary.value = null;
  controller = new AbortController();
  try {
    const res = await metadataScrapeService.runBatch(targets.value, {
      signal: controller.signal,
      onProgress: (p) => {
        progress.value = p;
      },
    });
    summary.value = res;
    await refreshLedger();
    if (res.matched > 0) toast.success(`已入账 ${res.matched} 部`);
    else if (res.message) toast.info(res.message);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    running.value = false;
    controller = null;
    // 收工后不再声称"正在看某部"：进度行留在屏上是历史，当前状态得清空
    if (progress.value) progress.value = { ...progress.value, current: '' };
  }
}

function stopBatch(): void {
  controller?.abort();
  toast.info('已停止，已入账的部分留在台账里');
}

async function refreshLedger(): Promise<void> {
  const rows = await metadataScrapeService.listMatches();
  ledgerCount.value = rows.length;
  matches.value = new Map(rows.map((row) => [row.workId, row]));
}

/** 单部刮削：入账就刷新那一行；有候选但没入账就把候选弹出来让用户挑（这是低置信的唯一出路） */
async function scrapeOne(target: ScrapeTarget): Promise<void> {
  if (!ready.value || busyKey.value) return;
  busyKey.value = target.workId;
  try {
    const res = await metadataScrapeService.scrapeOne(target, {});
    if (res.match) {
      setRow(res.match);
      toast.success(`《${res.match.title}》已入账（${Math.round(res.match.score * 100)}%）`);
      return;
    }
    if (res.candidates.length > 0) {
      candidates.value = res.candidates;
      pickTarget.value = target;
      pickOpen.value = true;
      toast.info(res.message ?? '有几条候选，挑一条');
      return;
    }
    toast.info(res.message ?? '这一部没配上');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyKey.value = null;
  }
}

function setRow(row: ScrapeMatch): void {
  const next = new Map(matches.value);
  next.set(row.workId, row);
  matches.value = next;
  ledgerCount.value = next.size > ledgerCount.value ? next.size : ledgerCount.value;
}

async function openPick(target: ScrapeTarget): Promise<void> {
  if (busyKey.value) return;
  pickTarget.value = target;
  pickOpen.value = true;
  pickBusy.value = true;
  candidates.value = [];
  try {
    candidates.value = await metadataScrapeService.searchCandidates(target);
    if (candidates.value.length === 0) toast.info('TMDB 没有回候选');
  } catch (e) {
    const shape = toErrorShape(e);
    candidates.value = [];
    toast.error(shape.message);
    logger.warn('刮削候选搜索失败', { code: shape.code });
  } finally {
    pickBusy.value = false;
  }
}

async function pick(candidate: ScrapeCandidate): Promise<void> {
  const target = pickTarget.value;
  if (!target || pickBusy.value) return;
  pickBusy.value = true;
  try {
    const row = await metadataScrapeService.applyCandidate(target, candidate);
    setRow(row);
    pickOpen.value = false;
    toast.success(`已按你选的《${row.title}》入账`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    pickBusy.value = false;
  }
}

async function openDraft(target: ScrapeTarget): Promise<void> {
  const row = matches.value.get(target.workId);
  if (!row) return;
  busyKey.value = target.workId;
  try {
    draft.value = await metadataScrapeService.draftForMatch(row);
    draftMatch.value = row;
    draftOpen.value = true;
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyKey.value = null;
  }
}

async function copyDraft(): Promise<void> {
  if (!draft.value) return;
  const res = await copyTextToClipboard(draft.value.xml);
  if (res.ok) toast.success('整份 NFO 已复制');
  else toast.error(res.message);
}

async function exportDraft(): Promise<void> {
  if (!draft.value || !draftMatch.value) return;
  const res = await metadataScrapeService.exportNfo(draft.value, draftMatch.value);
  if (res.ok) toast.success(res.message);
  else toast.error(res.message);
}

async function removeRow(target: ScrapeTarget): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = target.workId;
  try {
    await metadataScrapeService.clearMatch(target.workId);
    const next = new Map(matches.value);
    next.delete(target.workId);
    matches.value = next;
    ledgerCount.value = Math.max(0, ledgerCount.value - 1);
    toast.info('已从台账移除（本机文件没有任何改动）');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyKey.value = null;
  }
}

function confidenceText(row: ScrapeMatch): string {
  if (row.source === 'user') return '你选的';
  return row.confidence === 'high' ? `高把握 ${Math.round(row.score * 100)}%` : `待确认 ${Math.round(row.score * 100)}%`;
}
</script>

<template>
  <main class="scrape-page" data-route="metadata-scrape">
    <AppHeader title="元数据刮削" back>
      <template #actions>
        <button v-if="!running" class="scrape-run" type="button" data-test="scrape-run" :disabled="!ready || loading" @click="startBatch">
          开始刮削
        </button>
        <button v-else class="scrape-run scrape-run--stop" type="button" data-test="scrape-stop" @click="stopBatch">停止</button>
      </template>
    </AppHeader>

    <div class="scrape-body" data-scroll="page">
      <p v-if="gateText" class="scrape-gate" role="status" data-test="gate-line">{{ gateText }}</p>
      <p v-if="progressText" class="scrape-progress" data-test="progress-line">{{ progressText }}</p>
      <p v-if="summary" class="scrape-summary" data-test="summary-line">
        这一轮看了 {{ summary.scanned }} 部：入账 {{ summary.matched }}（高把握 {{ summary.highConfidence }}）、没配上 {{ summary.unmatched }}、没刮成 {{ summary.failed }}<template v-if="summary.stoppedEarly">，提前收工</template>
      </p>

      <section class="scrape-card">
        <p class="scrape-note" data-test="notice-line">
          这一步会把目录名里的片名与年份发给 TMDB 换回元数据，<strong>不会发播放地址、文件路径、订阅地址或任何凭据</strong>。
          结果先留在本机台账，NFO 由你复制或导出后再放回片库目录——本版本不会自动改写影片目录里的文件。
        </p>
        <label class="scrape-row">
          <ToggleSwitch
            :model-value="status?.enabled === true"
            label="启用自动刮削"
            data-test="scrape-toggle"
            @update:model-value="toggleEnabled($event)"
          />
          <span>关掉后一个外部请求都不发，已入账的台账留着</span>
        </label>
        <div class="scrape-row scrape-row--token">
          <span class="scrape-token-state" data-test="token-state">{{ status?.hasToken ? '本机已存有令牌' : '本机还没有令牌' }}</span>
          <input
            v-model="tokenDraft"
            class="scrape-input"
            type="password"
            autocomplete="off"
            placeholder="TMDB v4 Read Access Token"
            data-test="token-input"
          />
          <button class="scrape-btn" type="button" data-test="token-save" @click="saveToken">{{ tokenDraft.trim() ? '保存' : '清除' }}</button>
        </div>
        <p v-if="tokenRejected" class="scrape-reject" data-test="token-reject">
          这个值不像 v4 Read Access Token（三段式）。v3 的 API Key 只能拼进请求地址，会被写进本机日志，本功能不接受它。
        </p>
      </section>

      <div class="scrape-meta">
        <p class="scrape-scope" data-test="scope-line">{{ scopeText }}</p>
        <p class="scrape-ledger" data-test="ledger-count">台账里共 {{ ledgerCount }} 部</p>
      </div>

      <ul class="scrape-list">
        <li v-for="target in targets" :key="target.workId" class="scrape-item" data-test="target-row">
          <div class="scrape-item__main">
            <p class="scrape-item__title">{{ target.parsedTitle || target.dirTitle }}</p>
            <p class="scrape-item__sub">
              {{ target.dirPath || '/' }} · {{ target.mediaKind === 'movie' ? '电影' : target.mediaKind === 'series' ? '剧集' : '类型未定' }}
              · {{ target.year ?? '年份未知' }} · {{ target.fileCount }} 个文件<template v-if="target.hasNfo"> · 已有 nfo</template>
            </p>
            <p v-if="matches.get(target.workId)" class="scrape-item__hit" data-test="row-hit">
              → 《{{ matches.get(target.workId)!.title }}》{{ confidenceText(matches.get(target.workId)!) }}
            </p>
          </div>
          <div class="scrape-item__acts">
            <button class="scrape-btn" type="button" data-test="row-scrape" :disabled="!ready || running || busyKey !== null" @click="scrapeOne(target)">刮这部</button>
            <button class="scrape-btn" type="button" data-test="row-pick" :disabled="!ready || busyKey !== null" @click="openPick(target)">挑候选</button>
            <button
              v-if="matches.get(target.workId)"
              class="scrape-btn"
              type="button"
              data-test="row-draft"
              :disabled="busyKey !== null"
              @click="openDraft(target)"
            >
              看 NFO
            </button>
            <button
              v-if="matches.get(target.workId)"
              class="scrape-btn scrape-btn--ghost"
              type="button"
              data-test="row-clear"
              :disabled="busyKey !== null"
              @click="removeRow(target)"
            >
              移除
            </button>
          </div>
        </li>
      </ul>
      <p v-if="!loading && targets.length === 0" class="scrape-empty" data-test="empty-line">
        片库里还没有可刮削的作品——先扫一次本地媒体库。
      </p>

      <BottomSheet v-model="pickOpen" title="挑一条候选">
        <div class="scrape-sheet">
          <p class="scrape-note">{{ pickBusy ? '正在问 TMDB…' : '按相似度排的。挑一条，它会带着演职员与类型入账；不选就关掉，什么都不写。' }}</p>
          <ul class="scrape-pick-list" data-test="pick-list">
            <ScrapeCandidateCard
              v-for="row in candidates"
              :key="`${row.mediaKind}-${row.tmdbId}`"
              :candidate="row"
              :busy="pickBusy"
              @pick="pick"
            />
          </ul>
        </div>
      </BottomSheet>

      <BottomSheet v-model="draftOpen" title="NFO 草稿">
        <div class="scrape-sheet" v-if="draft">
          <p class="scrape-note">
            文件名 <code>{{ draft.fileName }}</code>
            <template v-if="draft.existingState === 'ok'">· 本机已有一份，下面是对照</template>
            <template v-else-if="draft.existingState === 'absent'">· 本机这一目录还没有 nfo</template>
            <template v-else>· 本机有一份但读不动（编码认不出或体积超限），无法比对</template>
          </p>
          <ul class="scrape-diff">
            <li v-for="row in draft.diffs" :key="row.tag" class="scrape-diff__row" :class="{ 'is-changed': row.changed }" data-test="draft-diff-row">
              <span class="scrape-diff__tag">{{ row.label }}</span>
              <span class="scrape-diff__before">{{ row.before.length ? row.before.join('、') : '（无）' }}</span>
              <span class="scrape-diff__arrow">→</span>
              <span class="scrape-diff__after">{{ row.after.length ? row.after.join('、') : '（不写）' }}</span>
            </li>
          </ul>
          <pre class="scrape-xml" data-test="draft-xml">{{ draft.xml }}</pre>
          <div class="scrape-sheet__acts">
            <button class="scrape-btn" type="button" data-test="draft-copy" @click="copyDraft">复制全文</button>
            <button class="scrape-btn" type="button" data-test="draft-export" @click="exportDraft">导出到本机</button>
          </div>
          <p class="scrape-note">导出落点是应用私有目录，Kodi 看不见它——要生效得把文件放到影片目录里同名位置。</p>
        </div>
      </BottomSheet>
    </div>
  </main>
</template>

<style scoped>
.scrape-page {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--color-bg-base);
}

.scrape-run {
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-accent);
  border-radius: var(--radius-pill);
  background: var(--color-brand-soft);
  font: var(--text-label);
  font-weight: var(--font-weight-medium);
  color: var(--color-accent);
}

.scrape-run:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.scrape-run--stop {
  border-color: var(--color-danger);
  background: var(--color-danger-soft);
  color: var(--color-danger);
}

.scrape-run:disabled {
  opacity: 0.55;
}

.scrape-body {
  flex: 1;
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.scrape-gate {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-left: 3px solid var(--color-warning);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  /* 浅色主题下 pressed 与 base 同色，页面级提示带会整条消失 */
  background: var(--color-warning-soft);
  font-size: var(--font-size-12);
  line-height: 1.55;
  color: var(--color-text-secondary);
}

.scrape-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
}

.scrape-progress,
.scrape-summary,
.scrape-scope,
.scrape-ledger {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.scrape-summary {
  color: var(--color-text-secondary);
}

.scrape-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
}

.scrape-note {
  margin: 0;
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.scrape-note strong {
  color: var(--color-text-primary);
  font-weight: var(--font-weight-medium);
}

.scrape-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-12);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

.scrape-row--token {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2) var(--space-3);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-divider);
}

.scrape-token-state {
  grid-column: 1 / -1;
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.scrape-input {
  grid-column: 1;
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-label);
  color: var(--color-text-primary);
}

.scrape-input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.scrape-btn {
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-pill);
  background: transparent;
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.scrape-btn:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.scrape-btn--ghost {
  border-color: transparent;
  color: var(--color-text-tertiary);
}

.scrape-btn:disabled {
  opacity: 0.5;
}

.scrape-reject {
  margin: 0;
  padding: var(--space-3);
  border-left: 3px solid var(--color-danger);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: var(--color-danger-soft);
  font-size: var(--font-size-12);
  line-height: 1.55;
  color: var(--color-danger);
}

.scrape-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.scrape-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
}

.scrape-item__main {
  flex: 1 1 240px;
  min-width: 0;
}

.scrape-item__title {
  margin: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.scrape-item__sub,
.scrape-item__hit {
  margin: 2px 0 0;
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-tertiary);
  overflow-wrap: anywhere;
}

.scrape-item__hit {
  color: var(--color-success);
}

.scrape-item__acts {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
}

.scrape-empty {
  margin: 0;
  padding: var(--space-6) 0;
  text-align: center;
  font-size: var(--font-size-12);
  line-height: 1.55;
  color: var(--color-text-tertiary);
}

.scrape-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: var(--space-4);
}

.scrape-pick-list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.scrape-diff {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
  font: var(--text-caption);
}

.scrape-diff__row {
  display: grid;
  grid-template-columns: 88px 1fr auto 1fr;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
  color: var(--color-text-secondary);
}

.scrape-diff__row.is-changed .scrape-diff__after {
  color: var(--color-success);
}

.scrape-diff__tag {
  color: var(--color-text-tertiary);
}

.scrape-diff__before,
.scrape-diff__after {
  overflow-wrap: anywhere;
}

.scrape-xml {
  max-height: 240px;
  overflow: auto;
  margin: 0;
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font-family: var(--font-family-mono);
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
  white-space: pre;
}

.scrape-sheet__acts {
  display: flex;
  gap: var(--space-2);
}
</style>
