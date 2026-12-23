<script setup lang="ts">
/**
 * 观影片段接力包（F06）
 *
 * 一页两件事：把本机读出的「片名 + 集号 + 看到哪 + 片单 + 片源说明」打包外发，
 * 以及把别人给的包匹配到本机作品后按需写入。
 *
 * 三个刻意的界面决定：
 * - **导出前必须先预览**。预览念的是「这次带走了几条、跳过了几条」，用户在按下分享之前
 *   就该看见内容形状——这份文档是要发到别人手机上的，藏到失败再说没意义。
 * - **导入永不自动写**。解析 → 匹配 → 预览（含待匹配清单与逐条勾选）→ 用户点确认。
 *   片单默认新建、位置默认不写、写了默认只补空，每一档都是界面上的一个开关，不是暗规则。
 * - **密码不落盘**（沿用备份加密口径）。加密包只在本次操作内存里用一下，页面切走即清空。
 */
import { computed, onMounted, ref } from 'vue';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import SegmentedControl from '@/components/common/SegmentedControl.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import RelayImportPreview from '@/components/relay/RelayImportPreview.vue';
import { useToast } from '@/composables/useToast';
import { useCollectionStore } from '@/stores/collectionStore';
import {
  applyRelayImport,
  buildRelayCandidatePool,
  collectRelayDraft,
  copyTextToClipboard,
  exportRelayPack,
  planRelayPack,
  readRelayFile,
  relayApplyText,
  resolveRelayText,
  type RelayApplyOptions,
  type RelayPlan,
} from '@/services/relayPackService';
import { RELAY_NOTE_MAX_LENGTH, RELAY_SOURCE_HINTS_MAX } from '@/shared/constants';
import {
  buildRelayShareText,
  relayDropText,
  type RelayDropStat,
  type RelayHintType,
  type RelayPack,
  type RelaySourceHint,
} from '@/shared/relayPack';
import { formatClock } from '@/shared/time';

const toast = useToast();

type Tab = 'export' | 'import';
const tab = ref<Tab>('export');
const TABS = [
  { value: 'export', label: '打包发出' },
  { value: 'import', label: '导入接力' },
];

/* ---------- 导出侧 ---------- */

const HISTORY_OPTIONS = [
  { value: '10', label: '10 部' },
  { value: '20', label: '20 部' },
  { value: '30', label: '30 部' },
  { value: '50', label: '50 部' },
];
const HINT_TYPES: Array<{ value: RelayHintType; label: string }> = [
  { value: 'collect', label: '采集站' },
  { value: 'netdisk', label: '网盘' },
  { value: 'other', label: '其它' },
];

const includeFavorites = ref(true);
const includeHistory = ref(true);
const historyLimit = ref('30');
/** 片单读自 store（HI-02：表现层对片单服务只许类型依赖），本页不直接调服务 */
const collectionStore = useCollectionStore();
const collections = computed(() => collectionStore.items);
const pickedCollections = ref<Set<string>>(new Set());
const hints = ref<RelaySourceHint[]>([]);
const password = ref('');

const draftBusy = ref(false);
const exportBusy = ref(false);
const pack = ref<RelayPack | null>(null);
const dropped = ref<RelayDropStat>({ items: 0, collections: 0, sourceHints: 0 });

const shareText = computed(() => (pack.value ? buildRelayShareText(pack.value) : ''));
const droppedText = computed(() => relayDropText(dropped.value));
const scopeText = computed(() => {
  if (!pack.value) return '';
  const bits = [`${pack.value.items.length} 条作品`];
  if (pack.value.collections.length > 0) bits.push(`${pack.value.collections.length} 张片单`);
  if (pack.value.sourceHints.length > 0) bits.push(`${pack.value.sourceHints.length} 条片源说明`);
  return bits.join(' · ');
});

function toggleCollection(id: string): void {
  const next = new Set(pickedCollections.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  pickedCollections.value = next;
}

function addHint(): void {
  if (hints.value.length >= RELAY_SOURCE_HINTS_MAX) {
    toast.info(`一份接力包最多 ${RELAY_SOURCE_HINTS_MAX} 条片源说明`);
    return;
  }
  hints.value = [...hints.value, { name: '', type: 'collect', note: null }];
}

function dropHint(index: number): void {
  hints.value = hints.value.filter((_, i) => i !== index);
}

async function buildDraft(): Promise<void> {
  draftBusy.value = true;
  try {
    const result = await collectRelayDraft({
      includeFavorites: includeFavorites.value,
      includeHistory: includeHistory.value,
      historyLimit: Number(historyLimit.value),
      collectionIds: [...pickedCollections.value],
      sourceHints: hints.value,
    });
    pack.value = result.pack;
    dropped.value = result.dropped;
    if (result.pack.items.length === 0 && result.pack.collections.length === 0) {
      toast.info('这个范围里没攒出内容——收藏、历史、片单至少选一样');
    }
  } catch (e) {
    toast.error(`没能攒出接力包：${(e as Error)?.message ?? '未知错误'}`);
  } finally {
    draftBusy.value = false;
  }
}

async function doExport(withShare: boolean): Promise<void> {
  if (!pack.value) return;
  exportBusy.value = true;
  try {
    const outcome = await exportRelayPack(pack.value, { password: password.value, share: withShare });
    if (outcome.ok) {
      toast.success(withShare ? '接力包已备好，可发到聊天里' : `已写到本机 ${outcome.fileName}`);
    } else if (password.value.trim()) {
      // 设了密码却失败：不给「复制接力码」，那等于把明文递到剪贴板
      toast.error(outcome.message ?? '导出没走通');
    } else {
      // 文件已落盘时分享面板的失败不改写事实，另给一条复制文本的退路
      toast.action(outcome.message ?? '导出没走通', { label: '复制接力码', onClick: () => void copyCode() });
    }
  } finally {
    exportBusy.value = false;
  }
}

async function copyCode(): Promise<void> {
  if (!pack.value) return;
  const result = await copyTextToClipboard(buildRelayShareText(pack.value));
  if (result.ok) toast.success(result.message);
  else toast.info(result.message);
}

/* ---------- 导入侧 ---------- */

const importText = ref('');
const importPassword = ref('');
const needsPassword = ref(false);
const resolving = ref(false);
const applying = ref(false);
const importedPack = ref<RelayPack | null>(null);
const importedDropped = ref<RelayDropStat>({ items: 0, collections: 0, sourceHints: 0 });
const legacy = ref(false);
const plan = ref<RelayPlan | null>(null);
const included = ref<boolean[]>([]);
const poolTruncated = ref(false);
const applyErrors = ref<string[]>([]);
const applyText = ref('');
const fileInput = ref<HTMLInputElement | null>(null);

const defaultOptions = (): RelayApplyOptions => ({
  addFavorites: false,
  itemCollection: { mode: 'new', name: '' },
  recreateCollections: true,
  writeProgress: false,
  overwriteProgress: false,
});
const options = ref<RelayApplyOptions>(defaultOptions());

const importSummary = computed(() => {
  if (!plan.value) return '';
  const matched = plan.value.entries.filter((entry) => entry.candidate).length;
  return `${plan.value.entries.length} 条 · 本机认得 ${matched} 条`;
});

function resetImport(): void {
  importedPack.value = null;
  plan.value = null;
  included.value = [];
  applyErrors.value = [];
  applyText.value = '';
  needsPassword.value = false;
  legacy.value = false;
  options.value = defaultOptions();
}

/** 文本 → 文档 → 匹配计划。密码错误只清预览，不清用户已经粘进去的内容 */
async function resolveImport(source: string): Promise<void> {
  resolving.value = true;
  applyText.value = '';
  applyErrors.value = [];
  try {
    const result = await resolveRelayText(source, importPassword.value);
    if (!result.ok) {
      needsPassword.value = result.reason === 'encrypted';
      toast.error(result.message);
      importedPack.value = null;
      plan.value = null;
      return;
    }
    needsPassword.value = false;
    legacy.value = result.legacy;
    importedPack.value = result.pack;
    importedDropped.value = result.dropped;
    const pool = await buildRelayCandidatePool();
    poolTruncated.value = pool.localScanTruncated;
    const nextPlan = await planRelayPack(result.pack, pool);
    plan.value = nextPlan;
    included.value = nextPlan.entries.map(() => true);
    options.value = {
      ...defaultOptions(),
      recreateCollections: result.pack.collections.length > 0,
    };
    if (nextPlan.entries.length === 0) toast.info('这份接力包里没有可导入的作品条目');
  } finally {
    resolving.value = false;
  }
}

async function onPickFile(event: Event): Promise<void> {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    importText.value = await readRelayFile(file);
    await resolveImport(importText.value);
  } catch (e) {
    toast.error((e as Error)?.message ?? '这个文件读不出来');
  } finally {
    (event.target as HTMLInputElement).value = '';
  }
}

function toggleEntry(index: number): void {
  const next = [...included.value];
  next[index] = !next[index];
  included.value = next;
}

function setAll(value: boolean): void {
  included.value = included.value.map(() => value);
}

function prunedPlan(): RelayPlan | null {
  if (!plan.value) return null;
  const entries = plan.value.entries.filter((_, index) => included.value[index]);
  return { entries, unmatched: entries.filter((entry) => !entry.candidate).map((entry) => entry.item) };
}

async function confirmImport(): Promise<void> {
  if (!importedPack.value) return;
  const used = prunedPlan();
  if (!used) return;
  applying.value = true;
  try {
    const result = await applyRelayImport(importedPack.value, used, options.value);
    applyText.value = relayApplyText(result);
    applyErrors.value = result.errors;
    if (result.errors.length > 0) toast.info(`${result.errors.length} 条没写进去，明细在下方`);
    else toast.success(applyText.value);
    plan.value = null;
    importedPack.value = null;
    included.value = [];
    await collectionStore.refresh();
  } finally {
    applying.value = false;
  }
}

onMounted(() => collectionStore.load());
</script>

<template>
  <div class="relay">
    <AppHeader title="观影片段接力包" back />

    <SegmentedControl v-model="tab" :options="TABS" label="接力包操作" block />

    <p class="relay__privacy">
      接力包只有片名、集号、看到哪、片单名与你手写的片源说明——对面那份文件可以逐字打开检查。
    </p>
    <ul class="relay__excludes" aria-label="接力包不含的内容">
      <li>播放地址</li>
      <li>Cookie</li>
      <li>订阅地址</li>
      <li>本机路径</li>
    </ul>

    <section v-if="tab === 'export'" class="relay__panel card">
      <h3 class="relay__panel-title">带什么走</h3>
      <div class="relay__option">
        <div>
          <div class="relay__option-title">收藏夹</div>
          <div class="relay__option-desc">{{ includeFavorites ? '带上本机收藏的作品' : '不带收藏' }}</div>
        </div>
        <ToggleSwitch v-model="includeFavorites" label="带收藏夹" />
      </div>
      <div class="relay__option">
        <div>
          <div class="relay__option-title">观看历史</div>
          <div class="relay__option-desc">{{ includeHistory ? '按最近观看取一截' : '不带历史' }}</div>
        </div>
        <ToggleSwitch v-model="includeHistory" label="带观看历史" />
      </div>
      <div v-if="includeHistory" class="relay__field">
        <div class="relay__option-title">带最近几部</div>
        <SegmentedControl v-model="historyLimit" :options="HISTORY_OPTIONS" label="带最近几部" block />
      </div>

      <div class="relay__subsection">
        <div class="relay__option-title">带上这几张片单</div>
        <p v-if="!collections.length" class="relay__option-desc">本机还没有片单，先去「片单」页建一张。</p>
        <ul v-else class="relay__chips">
          <li v-for="collection in collections" :key="collection.id">
            <button
              class="relay__chip"
              :class="{ 'relay__chip--on': pickedCollections.has(collection.id) }"
              type="button"
              :aria-pressed="pickedCollections.has(collection.id) ? 'true' : 'false'"
              @click="toggleCollection(collection.id)"
            >
              {{ collection.name }}
            </button>
          </li>
        </ul>
      </div>

      <div class="relay__subsection">
        <div class="relay__option-title">
          片源说明（{{ hints.length }}/{{ RELAY_SOURCE_HINTS_MAX }}）
          <button class="relay__link" type="button" @click="addHint">加一条</button>
        </div>
        <p class="relay__option-desc">
          写「我用的是某某订阅里的电影源」这种人话就行。这里填的链接、Cookie 与本机路径会在成文时被打掉。
        </p>
        <div v-for="(hint, index) in hints" :key="index" class="relay__hint-row">
          <input
            v-model="hint.name"
            class="relay__input"
            :maxlength="30"
            placeholder="源名，例如「老友记常用的采集站」"
          />
          <select v-model="hint.type" class="relay__input relay__input--narrow" aria-label="片源类别">
            <option v-for="item in HINT_TYPES" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
          <input
            v-model="hint.note"
            class="relay__input relay__hint-note"
            :maxlength="RELAY_NOTE_MAX_LENGTH"
            placeholder="补一句（可空）"
          />
          <button class="relay__link" type="button" :aria-label="`删掉第 ${index + 1} 条说明`" @click="dropHint(index)">
            删
          </button>
        </div>
      </div>

      <div class="relay__subsection">
        <label class="relay__option-title" for="relay-password">加密密码（可空）</label>
        <input
          id="relay-password"
          v-model="password"
          class="relay__input"
          type="password"
          autocomplete="new-password"
          placeholder="留空＝明文 JSON"
        />
        <p class="relay__option-desc">
          设了密码导出的是 <code>.enc</code>：AES-256-GCM，密码不落盘也没法找回，忘了这份包就打不开。
        </p>
      </div>

      <div class="relay__actions">
        <button class="btn btn--secondary btn--md" type="button" :disabled="draftBusy" @click="buildDraft">
          <LoadingSpinner v-if="draftBusy" :size="16" />
          <span v-else>预览接力包</span>
        </button>
        <button class="btn btn--primary btn--md" type="button" :disabled="!pack || exportBusy" @click="doExport(true)">
          导出并分享
        </button>
      </div>

      <div v-if="pack" class="relay__preview">
        <div class="relay__preview-head">
          <span>{{ scopeText }}</span>
          <span v-if="pack.items.length === 0" class="relay__warn">没有一条作品，只带得出片单和说明</span>
        </div>
        <p v-if="droppedText" class="relay__warn">{{ droppedText }}</p>
        <ol class="relay__list">
          <li v-for="(item, index) in pack.items" :key="`${item.title}-${index}`">
            {{ item.title }}
            <span class="relay__dim">
              <template v-if="item.year !== null">（{{ item.year }}）</template>
              <template v-if="item.season !== null"> 第 {{ item.season }} 季</template>
              <template v-if="item.episodeNumber !== null"> · 第 {{ item.episodeNumber }} 集</template>
              <template v-if="item.finished"> · 已看完</template>
              <template v-else-if="item.positionSec !== null"> · 看到 {{ formatClock(item.positionSec) }}</template>
            </span>
          </li>
        </ol>
        <ul v-if="pack.collections.length" class="relay__list">
          <li v-for="collection in pack.collections" :key="collection.name">
            片单「{{ collection.name }}」· {{ collection.items.length }} 条
          </li>
        </ul>
        <div class="relay__actions">
          <button class="btn btn--ghost btn--md" type="button" @click="copyCode">复制接力码</button>
          <button class="btn btn--ghost btn--md" type="button" :disabled="exportBusy" @click="doExport(false)">
            只写文件
          </button>
        </div>
        <textarea
          v-if="shareText"
          class="relay__textarea"
          rows="4"
          readonly
          spellcheck="false"
          :value="shareText"
          aria-label="接力码原文"
        />
      </div>
    </section>

    <section v-else class="relay__panel card">
      <h3 class="relay__panel-title">收到别人的接力包</h3>
      <p class="relay__option-desc">
        粘贴接力码、分享文案，或直接选文件（<code>.json</code> / <code>.enc</code>）。解析与匹配都不会写库，
        只有你按下「确认导入」才会。
      </p>
      <textarea
        v-model="importText"
        class="relay__textarea"
        rows="6"
        spellcheck="false"
        autocomplete="off"
        placeholder="#PeanutRelay1.xxxx…　或整份接力包 JSON"
      />
      <div class="relay__actions">
        <button class="btn btn--ghost btn--md" type="button" @click="fileInput?.click()">选择文件</button>
        <input ref="fileInput" class="relay__file" type="file" accept=".json,.enc,application/json,text/plain" @change="onPickFile" />
        <button class="btn btn--ghost btn--md" type="button" @click="importText = ''; resetImport()">清空</button>
        <button
          class="btn btn--primary btn--md"
          type="button"
          :disabled="resolving || !importText.trim()"
          @click="resolveImport(importText)"
        >
          <LoadingSpinner v-if="resolving" :size="16" />
          <span v-else>解析</span>
        </button>
      </div>
      <div v-if="needsPassword" class="relay__field">
        <label class="relay__option-title" for="relay-import-password">接力包密码</label>
        <input
          id="relay-import-password"
          v-model="importPassword"
          class="relay__input"
          type="password"
          autocomplete="off"
          placeholder="输入后点解析"
        />
      </div>

      <p v-if="importedPack && plan" class="relay__count">{{ importSummary }}</p>

      <RelayImportPreview
        v-if="importedPack && plan"
        :pack="importedPack"
        :plan="plan"
        :dropped="importedDropped"
        v-model:options="options"
        :included="included"
        :collections="collections.map((item) => ({ id: item.id, name: item.name }))"
        :pool-truncated="poolTruncated"
        :legacy="legacy"
        :busy="applying"
        @toggle="toggleEntry"
        @set-all="setAll"
        @confirm="confirmImport"
      />

      <div v-if="applyText" class="relay__result">
        <p class="relay__result-text">{{ applyText }}</p>
        <ul v-if="applyErrors.length" class="relay__list relay__list--errors">
          <li v-for="(error, index) in applyErrors" :key="index">{{ error }}</li>
        </ul>
        <button class="relay__link" type="button" @click="applyText = ''">知道了</button>
      </div>

      <EmptyState
        v-if="!importedPack && !resolving"
        variant="favorite"
        title="还没有解析过接力包"
        description="把朋友发的接力码粘到上面，或选他发来的接力包文件。"
      />
    </section>
  </div>
</template>

<style scoped>
.relay {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
}
.relay__privacy,
.relay__option-desc,
.relay__count,
.relay__dim {
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
  line-height: 1.5;
}
.relay__privacy {
  margin: 0;
}
.relay__excludes {
  list-style: none;
  margin: calc(var(--space-1) * -1) 0 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.relay__excludes li {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: var(--border-default);
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-11);
}
.relay__excludes li::before {
  content: '✕';
  font-size: var(--font-size-10);
}
.relay__panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-4);
}
.relay__panel-title {
  margin: 0;
  font: var(--text-title-3);
  letter-spacing: var(--letter-spacing-tight);
}
.relay__option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.relay__option-title {
  font: var(--text-label-strong);
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.relay__subsection {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border-top: 1px solid var(--color-divider);
  padding-top: var(--space-4);
}
.relay__chips {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.relay__chip {
  min-height: 36px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-pill);
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text-secondary);
  font: var(--text-label);
}
.relay__chip:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}
.relay__chip--on {
  border-color: var(--color-accent);
  background: var(--color-brand-soft);
  color: var(--color-accent);
  font-weight: var(--font-weight-medium);
}
.relay__hint-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 92px auto;
  align-items: center;
  gap: var(--space-2);
}
.relay__hint-note {
  grid-column: 1 / -1;
}
.relay__input {
  min-width: 0;
  min-height: 40px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-label);
}
.relay__input--narrow {
  width: 92px;
}
.relay__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-items: center;
}
.relay__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.relay__textarea {
  width: 100%;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  background: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font-family: var(--font-family-mono);
  font-size: var(--font-size-12);
  line-height: 1.5;
  resize: vertical;
}
.relay__file {
  display: none;
}
.relay__preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border-top: 1px solid var(--color-divider);
  padding-top: var(--space-4);
}
.relay__preview-head {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: var(--font-size-14);
}
.relay__warn {
  font-size: var(--font-size-12);
  color: var(--color-warning);
}
.relay__list {
  list-style: decimal inside;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--font-size-12);
  line-height: 1.5;
  color: var(--color-text-secondary);
  font-variant-numeric: tabular-nums;
  max-height: 320px;
  overflow-y: auto;
}
.relay__list--errors {
  list-style: none;
  color: var(--color-danger);
}
/* 行内动作不抢品牌色：这一页的琥珀已经给了开关，链接只靠细下划线区分 */
.relay__link {
  border: none;
  background: none;
  color: var(--color-text-secondary);
  font-size: var(--font-size-12);
  padding: 0;
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-color: var(--color-border-strong);
}
.relay__link:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.relay__result {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
}
.relay__result-text {
  margin: 0;
  font-size: var(--font-size-14);
  line-height: 1.5;
}
</style>
