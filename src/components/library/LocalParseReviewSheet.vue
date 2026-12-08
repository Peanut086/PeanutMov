<script setup lang="ts">
/**
 * 文件名识别的待确认面板（MD-01 批次 C）
 *
 * 一个目录（= 一个作品行）里的视频文件，逐个把「解析原判 + 我上次说过的话」摆出来，
 * 让用户改写他不同意的格子。判定不在这层（`localIdentityService` 的纯函数），这里只做三件事：
 * 读清单、写确认、收起时请投影重算一次——否则卡片上的「N 个待确认」会停在旧数。
 *
 * 四条界面纪律，都是为了让「已确认」这三个字还值钱：
 *
 * 1. **输入框默认留空，占位符才是解析结果**。把解析值预填进去，用户顺手点一次保存就等于
 *    替五格一起背书，`'user'` 那一档立刻贬值成「点过一下」。只有存在旧确认时才预填——
 *    那时框里是**他自己上次写的话**，沿用与改口都看得见来源。
 * 2. **「按原样确认」写的是空 patch**：含义是「这条我看过了，没问题」。它把文件摘出待确认队列，
 *    但不冻结任何格子，将来解析器改进了照样跟着变。
 * 3. **过期确认要念出来**：内容换过以后那条确认描述的就不是这个文件了。面板写「上次确认已失效」，
 *    而不是悄悄按新解析显示——用户有权知道自己上次说的话现在还算不算数。
 * 4. **触顶要说**：清单只读前 `LOCAL_PARSE_REVIEW_MAX_FILES` 条，剩下的不列就得写「可能还有」，
 *    口径同片库查询的 `scanTruncated`。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import { localParseReviewService } from '@/services/localParseReviewService';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import { formatRelativeTime } from '@/shared/time';
import type { LocalIdentityReviewItem } from '@/services/localIdentityService';
import type { LocalParseOverridePatch } from '@/types';
import type { LocalParseReviewTarget } from '@/types/libraryQuery';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    /** 要确认哪个根下的哪个目录；`null` 时面板是空的（调用方不该在这种状态下打开它） */
    target: LocalParseReviewTarget | null;
    /** 归属目录的显示名，只在标题下念一句「哪个目录」；取不到就不念，不用 id 凑数 */
    rootName?: string | null;
  }>(),
  { rootName: null },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
}>();

const REASON_LABEL: Record<LocalIdentityReviewItem['reason'], string | null> = {
  ok: null,
  low: '认不准',
  stale: '上次确认已失效',
  'year-conflict': '年份各执一词',
};

/** 待确认的排前面（面板打开时用户要看的就那几条），同类里按文件名自然序，避免每轮顺序不同 */
const REASON_RANK: Record<LocalIdentityReviewItem['reason'], number> = {
  stale: 0,
  'year-conflict': 1,
  low: 2,
  ok: 3,
};

const FIELDS = [
  { key: 'title', label: '片名', kind: 'text' },
  { key: 'year', label: '年份', kind: 'num' },
  { key: 'season', label: '季号', kind: 'num' },
  { key: 'episode', label: '集号', kind: 'num' },
  { key: 'episodeTitle', label: '分集名', kind: 'text' },
] as const;

type FieldKey = (typeof FIELDS)[number]['key'];

/** 与各输入框的一致性上限：越界当错拦住，不让用户写完才发现被悄悄丢掉（口径同 `normalizeYear`） */
const NUM_BOUNDS: Record<'year' | 'season' | 'episode', [number, number]> = {
  year: [1000, 9999],
  season: [0, 99],
  episode: [0, 9999],
};

const items = ref<LocalIdentityReviewItem[]>([]);
const loading = ref(false);
const truncated = ref(false);
const saving = ref(false);
const notice = ref<string | null>(null);
const expandedId = ref<string | null>(null);
const draft = ref<Record<FieldKey, string>>({
  title: '',
  year: '',
  season: '',
  episode: '',
  episodeTitle: '',
});
/** 只把「动过的格子」写进 patch：没动过的格子和「明确清空」在数据上是两件事 */
const touched = ref<Partial<Record<FieldKey, boolean>>>({});
/** 本轮会话里有没有写过确认——有，收起时才值得请一次整根重建 */
let dirty = false;

const ordered = computed(() =>
  [...items.value].sort((a, b) => {
    const rank = REASON_RANK[a.reason] - REASON_RANK[b.reason];
    if (rank !== 0) return rank;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  }),
);

const pendingCount = computed(() => items.value.filter((i) => i.reason !== 'ok').length);
const confirmedCount = computed(() => items.value.filter((i) => !!i.override && !i.stale).length);

function summaryOf(item: LocalIdentityReviewItem): string {
  const p = item.effective;
  const parts: string[] = [];
  if (p.title) parts.push(p.title);
  if (p.episode !== null) {
    parts.push(p.season !== null ? `S${String(p.season).padStart(2, '0')}E${String(p.episode).padStart(2, '0')}` : `第 ${p.episode} 集`);
  }
  if (p.episodeTitle) parts.push(`「${p.episodeTitle}」`);
  if (p.year !== null) parts.push(String(p.year));
  return parts.join(' · ');
}

/** 依据只念命中的原文片段：规则名（`sxx-exx`）是给工程看的，用户要判断的是「那段抓得对不对」 */
function evidenceOf(item: LocalIdentityReviewItem): string {
  const hits = [...new Set(item.parsed.evidence.map((e) => e.matched).filter((s) => s !== ''))];
  return hits.slice(0, 4).join(' / ');
}

function overrideOf(item: LocalIdentityReviewItem): string {
  const patch = item.override?.patch;
  if (!patch) return '';
  const parts: string[] = [];
  if (patch.title) parts.push(`片名 ${patch.title}`);
  if (patch.year !== undefined && patch.year !== null) parts.push(`年份 ${patch.year}`);
  if (patch.season !== undefined && patch.season !== null) parts.push(`季 ${patch.season}`);
  if (patch.episode !== undefined && patch.episode !== null) parts.push(`集 ${patch.episode}`);
  if (patch.episodeTitle) parts.push(`分集名 ${patch.episodeTitle}`);
  return parts.join(' · ');
}

async function load(): Promise<void> {
  if (!props.target) return;
  loading.value = true;
  try {
    const result = await localParseReviewService.listReviewItems(props.target.rootId, props.target.dirPath);
    items.value = result.items;
    truncated.value = result.truncated;
  } finally {
    loading.value = false;
  }
}

function toggle(item: LocalIdentityReviewItem): void {
  if (expandedId.value === item.fileId) {
    expandedId.value = null;
    return;
  }
  expandedId.value = item.fileId;
  notice.value = null;
  // 预填只填**用户自己上次写的**；解析结果留在占位符里，避免一次点击就把推断变成「用户确认过」
  const patch = item.override?.patch ?? {};
  draft.value = {
    title: patch.title ?? '',
    year: patch.year === null || patch.year === undefined ? '' : String(patch.year),
    season: patch.season === null || patch.season === undefined ? '' : String(patch.season),
    episode: patch.episode === null || patch.episode === undefined ? '' : String(patch.episode),
    episodeTitle: patch.episodeTitle ?? '',
  };
  touched.value = {};
}

function onInput(key: FieldKey, value: string): void {
  draft.value = { ...draft.value, [key]: value };
  touched.value = { ...touched.value, [key]: true };
}

/** 空串分两种：格子动过 → 用户明确说「没有」；没动过 → 这格不由他说话（`undefined` 不写进 patch） */
function buildPatch(): { patch: LocalParseOverridePatch } | { error: string } {
  const patch: LocalParseOverridePatch = {};
  for (const f of FIELDS) {
    if (!touched.value[f.key]) continue;
    const raw = (draft.value[f.key] ?? '').trim();
    if (f.kind === 'text') {
      if (f.key === 'title') patch.title = raw === '' ? null : raw;
      else patch.episodeTitle = raw === '' ? null : raw;
      continue;
    }
    if (raw === '') {
      if (f.key === 'year') patch.year = null;
      else if (f.key === 'season') patch.season = null;
      else patch.episode = null;
      continue;
    }
    const n = Number(raw);
    const [min, max] = NUM_BOUNDS[f.key];
    if (!Number.isInteger(n) || n < min || n > max) return { error: `${f.label}要填 ${min}–${max} 之间的整数` };
    if (f.key === 'year') patch.year = n;
    else if (f.key === 'season') patch.season = n;
    else patch.episode = n;
  }
  return { patch };
}

async function runWrite(
  item: LocalIdentityReviewItem,
  patch: LocalParseOverridePatch,
  doneText: string,
): Promise<void> {
  if (!props.target || saving.value) return;
  saving.value = true;
  notice.value = null;
  try {
    const ok = await localParseReviewService.confirm({
      rootId: props.target.rootId,
      fileId: item.fileId,
      ...patch,
    });
    // 条目已经不在了（根被移除 / 下轮扫描前被清账）：确认钉不到任何文件上，照实说，不报「已保存」
    if (!ok) {
      notice.value = '这个文件已经不在索引里了，确认没有保存';
      return;
    }
    dirty = true;
    notice.value = doneText;
    expandedId.value = null;
    await load();
  } catch (e) {
    notice.value = '确认没有保存，可以再试一次';
    logger.warn('识别结果确认写入失败', { fileId: item.fileId, error: toErrorShape(e).message });
  } finally {
    saving.value = false;
  }
}

async function confirmAsParsed(item: LocalIdentityReviewItem): Promise<void> {
  await runWrite(item, {}, '已确认：这条按解析结果，后续解析器改进了会跟着变');
}

async function saveCorrection(item: LocalIdentityReviewItem): Promise<void> {
  const built = buildPatch();
  if ('error' in built) {
    notice.value = built.error;
    return;
  }
  await runWrite(item, built.patch, '已记下你的修正');
}

async function undoConfirm(item: LocalIdentityReviewItem): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  notice.value = null;
  try {
    await localParseReviewService.undo(item.fileId);
    dirty = true;
    expandedId.value = null;
    notice.value = '已撤销这条确认，它回到「按文件名推断」的口径';
    await load();
  } catch (e) {
    notice.value = '撤销没有生效，可以再试一次';
    logger.warn('识别结果确认撤销失败', { fileId: item.fileId, error: toErrorShape(e).message });
  } finally {
    saving.value = false;
  }
}

function close(): void {
  emit('update:modelValue', false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      items.value = [];
      expandedId.value = null;
      notice.value = null;
      truncated.value = false;
      void load();
      return;
    }
    if (expandedId.value !== null) expandedId.value = null;
    // 只在收起时请重建：一次会话点十条不该变成十次整根折叠（排队会合流，但没必要排十次）
    if (dirty && props.target) localParseReviewService.requestRefresh(props.target.rootId);
    dirty = false;
  },
);
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`识别确认 · ${target?.title ?? '本地作品'}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="rv-intro">
      {{
        rootName
          ? `这里列的是「${rootName}」下这个目录里的视频文件。改哪格由你定，没动的格子仍按文件名推断。`
          : '这里列的是这个目录里的视频文件。改哪格由你定，没动的格子仍按文件名推断。'
      }}
    </p>
    <p v-if="truncated" class="rv-warn">文件较多，这里只列了前面一部分——没列出的文件也可能还需要确认。</p>

    <div v-if="loading" class="rv-loading" role="status">
      <LoadingSpinner :size="20" label="正在读取待确认清单" />
      <span>正在读取…</span>
    </div>

    <template v-else>
      <p class="rv-counts">
        共 {{ items.length }} 个视频 · 待过目 {{ pendingCount }} 个 · 你确认过 {{ confirmedCount }} 个
      </p>

      <p v-if="notice" class="rv-notice" role="status">{{ notice }}</p>

      <p v-if="items.length === 0" class="rv-empty">
        这个目录里没有可确认的视频文件——可能索引还没建到这一层，回片库重新查询试试。
      </p>

      <ul v-else class="rv-list">
        <li v-for="item in ordered" :key="item.fileId" class="rv-item">
          <button class="rv-head" type="button" :aria-expanded="expandedId === item.fileId" @click="toggle(item)">
            <span class="rv-name">{{ item.name }}</span>
            <span
              v-if="REASON_LABEL[item.reason]"
              class="rv-tag"
              :class="item.reason === 'stale' ? 'rv-tag--bad' : 'rv-tag--warn'"
            >
              {{ REASON_LABEL[item.reason] }}
            </span>
            <span v-else class="rv-tag rv-tag--ok">{{ item.override ? '已确认' : '没问题' }}</span>
            <span class="rv-caret">{{ expandedId === item.fileId ? '收起' : '修改' }}</span>
          </button>

          <p v-if="summaryOf(item)" class="rv-parse">现在显示为：{{ summaryOf(item) }}</p>
          <p v-else class="rv-parse rv-parse--none">现在什么都没认出来（只用目录名）</p>
          <p v-if="evidenceOf(item)" class="rv-evidence">凭什么：{{ evidenceOf(item) }}</p>
          <p v-if="item.override" class="rv-override">
            上次确认：{{ overrideOf(item) || '（按原样确认，没写具体格子）' }}
            · {{ formatRelativeTime(item.override.confirmedAt) || '时间未知' }}
            <span v-if="item.stale" class="rv-override--stale">（文件内容已变，这次不生效）</span>
          </p>

          <div v-if="expandedId === item.fileId" class="rv-form">
            <label v-for="f in FIELDS" :key="f.key" class="rv-field">
              <span class="rv-field__label">{{ f.label }}</span>
              <input
                class="rv-field__input"
                :type="f.kind === 'num' ? 'number' : 'text'"
                :inputmode="f.kind === 'num' ? 'numeric' : 'text'"
                :placeholder="String(item.effective[f.key] ?? '') || '留空 = 这格不由我说话'"
                :value="draft[f.key]"
                :aria-label="`${item.name} 的${f.label}`"
                @input="onInput(f.key, ($event.target as HTMLInputElement).value)"
              />
            </label>

            <div class="rv-actions">
              <button class="btn btn--secondary btn--sm" type="button" :disabled="saving" @click="confirmAsParsed(item)">
                按原样确认
              </button>
              <button class="btn btn--primary btn--sm" type="button" :disabled="saving" @click="saveCorrection(item)">
                保存修正
              </button>
              <button
                v-if="item.override"
                class="btn btn--ghost btn--sm"
                type="button"
                :disabled="saving"
                @click="undoConfirm(item)"
              >
                撤销我的确认
              </button>
            </div>
          </div>
        </li>
      </ul>
    </template>

    <template #footer>
      <button class="btn btn--secondary btn--md rv-close" type="button" @click="close">关闭</button>
    </template>
  </BottomSheet>
</template>

<style scoped>
.rv-intro {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  line-height: var(--line-height-relaxed);
}

.rv-warn {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--text-caption);
}

.rv-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-5) 0;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.rv-counts {
  margin-top: var(--space-3);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.rv-notice {
  margin-top: var(--space-2);
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.rv-empty {
  margin-top: var(--space-4);
  font: var(--text-body);
  color: var(--color-text-secondary);
}

.rv-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.rv-item {
  padding: var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
}

.rv-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  text-align: left;
  min-height: 36px;
}

.rv-name {
  flex: 1;
  min-width: 0;
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.rv-tag {
  flex: none;
  padding: 2px var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.rv-tag--ok {
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.rv-tag--warn {
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
}

.rv-tag--bad {
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
}

.rv-caret {
  flex: none;
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.rv-parse,
.rv-evidence,
.rv-override {
  margin-top: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}

.rv-evidence,
.rv-override {
  color: var(--color-text-tertiary);
}

.rv-parse--none {
  color: var(--color-text-disabled);
}

.rv-override--stale {
  color: var(--color-danger);
}

.rv-form {
  margin-top: var(--space-3);
  padding-top: var(--space-3);
  border-top: var(--border-default);
}

.rv-field {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.rv-field + .rv-field {
  margin-top: var(--space-2);
}

.rv-field__label {
  flex: none;
  width: 3.5em;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.rv-field__input {
  flex: 1;
  min-width: 0;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
}

.rv-field__input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.rv-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.rv-close {
  width: 100%;
}
</style>
