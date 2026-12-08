<script setup lang="ts">
/**
 * 本地片库筛选弹层（HM-02B 批次 D + MD-01 批次 D）
 *
 * 只吃 `LibraryQuery`：本批不引入第二套筛选模型，弹层产出的就是查询对象本身，
 * 地址回写、chip、Store 都消费同一份字段（决策 V7）。
 *
 * 两件事必须同时成立：
 * - 有真值的维度（目录 / 字幕 / 可用性 / 类型 / 年代 / 排序）正常可选；
 * - 给不出真值的维度（版本数，以及三种来源都判不出的动漫 / 综艺 / 其他）**摆在面上但禁用**，
 *   并说清等各哪项接入。隐藏它们更省事，但用户会以为「这页不支持筛选」，
 *   也会误以为地址里带的 `?versions=` 生效了。
 *
 * 「类型 / 年代」另有一句必须念出来的口径：这两项**只筛认得出来源的作品**，认不出的直接不在结果里。
 * 不说这句，选中「电影」后片库少一半会被读成「那半边不是电影」。
 *
 * 与 `src/components/media/FilterSheet.vue` 一样只编辑本地副本，点「应用」才向外 emit。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { MEDIA_TYPE_LABELS } from '@/components/common/format';
import { localRootService } from '@/services/localRootService';
import {
  createDefaultLibraryQuery,
  type LibraryAvailabilityFilter,
  type LibraryQuery,
  type LibraryQueryInput,
  type LibrarySortKey,
  type LibraryVersionFilter,
} from '@/types/libraryQuery';
import type { MediaType } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  query: LibraryQuery;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'apply', query: LibraryQueryInput): void;
  (e: 'reset'): void;
}>();

const KIND_OPTIONS: MediaType[] = ['movie', 'series', 'anime', 'variety', 'other'];

/**
 * 目录级 NFO 只分得出电影与剧集（MD-02 决策 U2）：其余三类继续摆在「未生效」区，
 * 不进可选组——省得用户以为筛了动漫就真的只剩动漫。数组顺序即弹层里的展示顺序。
 */
const READY_KINDS: MediaType[] = ['movie', 'series'];
const UNREADY_KINDS: MediaType[] = KIND_OPTIONS.filter((k) => !READY_KINDS.includes(k));

/** 值域与 `libraryRouteQuery` 的地址取值一致，避免「弹层里的 code 写不进地址」 */
const AVAILABILITY_OPTIONS: Array<{ value: LibraryAvailabilityFilter; label: string }> = [
  { value: 'available', label: '可播放' },
  { value: 'missing', label: '有缺失文件' },
  { value: 'permission_required', label: '需补充授权' },
];

const VERSION_OPTIONS: Array<{ value: LibraryVersionFilter; label: string }> = [
  { value: 'single', label: '单版本' },
  { value: 'multi', label: '多版本' },
];

/** 可排的五档；`versionCount` 自 PL-01 起有真值，集号判不齐的行按「未知」处理 */
const SORT_OPTIONS: Array<{ value: LibrarySortKey; label: string; ready: boolean }> = [
  { value: 'lastScannedAt', label: '最近扫描', ready: true },
  { value: 'title', label: '名称', ready: true },
  { value: 'fileCount', label: '文件数', ready: true },
  { value: 'year', label: '年代', ready: true },
  { value: 'versionCount', label: '版本数', ready: true },
];

const UNREADY_NOTE = '动漫 / 综艺 / 其他三种来源都判不出，即使选中也不会参与筛选。';

const VERSION_NOTE =
  '版本数按「同一集有几个文件」算，只认能从文件名认出集号的作品；认不出集号的既不参与筛选，排序时统一落在「版本数未知」那一端。';

const IDENTITY_NOTE = '类型只筛认得出来源的作品（用户确认 / 目录里的 nfo / 文件名）：认不出的不会出现在结果里。';

const YEAR_NOTE =
  '年代只认已识别出的作品（用户确认 / 目录里的 nfo / 文件名）：没标的不会进这一筛的结果，按年代排序时统一落在「年代未知」那一端。';

interface YearOption {
  label: string;
  from: number | null;
  to: number | null;
}

/**
 * 年代档位全部由「今年」推出来，不写死 `2020 年代` 这类字面区间：跨年不用改代码，
 * 也不会出现「今年已经 2031 年还让人筛 2020 年代」的过期档位。
 *
 * 档位与下面的手输区间写的是同一个 `yearRange`，所以两条路径都走 `applyYearRange`：
 * 各写各的会出现「点了档位、输入框还留着上一个区间」，下一次输入再把档位冲掉。
 */
const YEAR_OPTIONS = computed<YearOption[]>(() => {
  const now = new Date().getFullYear();
  const decade = Math.floor(now / 10) * 10;
  return [
    { label: '近 5 年', from: now - 4, to: null },
    { label: '近 10 年', from: now - 9, to: null },
    { label: `${decade} 年代`, from: decade, to: decade + 9 },
    { label: `${decade - 10} 年代`, from: decade - 10, to: decade - 1 },
    { label: `${decade - 20} 年代`, from: decade - 20, to: decade - 11 },
    { label: '更早', from: null, to: decade - 31 },
  ];
});

const draft = ref<LibraryQuery>(createDefaultLibraryQuery());
/**
 * 年代输入按字符串收：`type=number` 的空值是 `''`，直接绑 `number | null` 会把「清空」变成 `NaN`。
 * 也正因为这个 `type`，**不能用 `v-model`**——Vue 对 `type="number"` 的输入会自动 `looseToNumber`，
 * 把数字塞进这个字符串镜像，`toYear()` 里的 `.trim()` 当场抛错，年代筛选变成永远不生效。
 * 所以这里跟 `LocalParseReviewSheet` 一样用 `:value` + `@input` 自己收原始字符串。
 */
const yearFromText = ref('');
const yearToText = ref('');
const roots = computed(() => localRootService.roots.value);

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    draft.value = { ...props.query, yearRange: { ...props.query.yearRange }, sort: { ...props.query.sort } };
    yearFromText.value = draft.value.yearRange.from === null ? '' : String(draft.value.yearRange.from);
    yearToText.value = draft.value.yearRange.to === null ? '' : String(draft.value.yearRange.to);
    void localRootService.list().catch(() => undefined);
  },
);

const activeCount = computed(() => {
  let n = 0;
  if (draft.value.rootId !== null) n += 1;
  if (draft.value.hasSubtitle !== null) n += 1;
  if (draft.value.availability !== null) n += 1;
  // 只数「真的会参与这次查询」的维度：地址里带的判不出的类型不算，它走未生效区那条说明
  if (draft.value.mediaKind !== null && READY_KINDS.includes(draft.value.mediaKind)) n += 1;
  if (draft.value.yearRange.from !== null || draft.value.yearRange.to !== null) n += 1;
  return n;
});

/** 地址里带着给不出真值的维度时仍要显示出来：由界面明说「未生效」，而不是弹层里假装没这回事 */
const hasUnreadyFilter = computed(
  () => draft.value.mediaKind !== null && !READY_KINDS.includes(draft.value.mediaKind),
);

/** 年代当前的读法：把已生效的起止念出来，空值说「不限」，与输入框里的原始文本分开 */
const yearText = computed(() => {
  const { from, to } = draft.value.yearRange;
  if (from === null && to === null) return '不限';
  if (from !== null && to !== null) return `${from}–${to}`;
  if (from !== null) return `${from} 年起`;
  return `${to} 年止`;
});

const yearRangeActive = computed(
  () => draft.value.yearRange.from !== null || draft.value.yearRange.to !== null,
);

/**
 * 手改地址可以带来不属于任何档位的区间（`?year=1995-2005`）。这种「自定义档」单独成
 * chip：不显示的话，用户点了应用才发现列表没变，只会以为筛选坏了。
 */
const customYearActive = computed(
  () =>
    yearRangeActive.value &&
    !YEAR_OPTIONS.value.some((o) => o.from === draft.value.yearRange.from && o.to === draft.value.yearRange.to),
);

function setYear(option: YearOption): void {
  const same = option.from === draft.value.yearRange.from && option.to === draft.value.yearRange.to;
  applyYearRange(same ? null : option.from, same ? null : option.to);
}

function clearYear(): void {
  applyYearRange(null, null);
}

function setRoot(rootId: string | null): void {
  draft.value = { ...draft.value, rootId: draft.value.rootId === rootId ? null : rootId };
}

function setSubtitle(value: boolean | null): void {
  draft.value = { ...draft.value, hasSubtitle: draft.value.hasSubtitle === value ? null : value };
}

function setAvailability(value: LibraryAvailabilityFilter | null): void {
  draft.value = { ...draft.value, availability: draft.value.availability === value ? null : value };
}

function setKind(kind: MediaType): void {
  // 判不出的三类点不动：它们只在未生效区显示，避免用户以为筛了动漫就真的只剩动漫
  if (!READY_KINDS.includes(kind)) return;
  draft.value = { ...draft.value, mediaKind: draft.value.mediaKind === kind ? null : kind };
}

function clearKind(): void {
  draft.value = { ...draft.value, mediaKind: null };
}

/**
 * 年代输入 → 查询字段。非法值（非 1000–9999 的整数、起止反向）不擅自交换也不夹到边界，
 * 而是**当作没填**：地址里手改一个 `year_from=30000` 时，「这条不生效」比「悄悄改成 9999」好解释。
 */
function syncYearRange(): void {
  const from = toYear(yearFromText.value);
  const to = toYear(yearToText.value);
  const reversed = from !== null && to !== null && from > to;
  draft.value = {
    ...draft.value,
    yearRange: reversed ? { from: null, to: null } : { from, to },
  };
}

function toYear(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1000 && n <= 9999 ? n : null;
}

function clearYears(): void {
  applyYearRange(null, null);
}

/** 档位 chip 与手输区间唯一的写入口：两个镜像文本与 `yearRange` 同步，谁点都不会留下半截状态 */
function applyYearRange(from: number | null, to: number | null): void {
  yearFromText.value = from === null ? '' : String(from);
  yearToText.value = to === null ? '' : String(to);
  draft.value = { ...draft.value, yearRange: { from, to } };
}

/** 自己收原始字符串（口径同 `LocalParseReviewSheet` 的 `onInput`）：这里要的是「用户敲了什么」，不是数字 */
function setYearText(side: 'from' | 'to', raw: string): void {
  if (side === 'from') yearFromText.value = raw;
  else yearToText.value = raw;
  syncYearRange();
}

function setSort(by: LibrarySortKey): void {
  draft.value = { ...draft.value, sort: { ...draft.value.sort, by } };
}

function toggleDirection(): void {
  const next = draft.value.sort.direction === 'asc' ? 'desc' : 'asc';
  draft.value = { ...draft.value, sort: { ...draft.value.sort, direction: next } };
}

/** 禁用维度不能变成「关不掉的死条件」：这里给一条明确的清除路径（只动未生效的，不碰年代） */
function clearUnready(): void {
  const kind = draft.value.mediaKind;
  draft.value = {
    ...draft.value,
    // versionCount 自 PL-01 起是生效条件，「清除未生效」不许顺手清掉用户真正筛过的东西
    mediaKind: kind !== null && !READY_KINDS.includes(kind) ? null : kind,
  };
}

function reset(): void {
  draft.value = createDefaultLibraryQuery();
  yearFromText.value = '';
  yearToText.value = '';
  emit('reset');
}

function apply(): void {
  emit('apply', {
    rootId: draft.value.rootId,
    mediaKind: draft.value.mediaKind,
    yearRange: { ...draft.value.yearRange },
    hasSubtitle: draft.value.hasSubtitle,
    availability: draft.value.availability,
    versionCount: draft.value.versionCount,
    sort: { ...draft.value.sort },
  });
  emit('update:modelValue', false);
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="筛选本地片库"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="filter-group">
      <h3 class="filter-group__title">目录</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.rootId === null }"
          type="button"
          :aria-pressed="draft.rootId === null"
          @click="setRoot(null)"
        >
          全部目录
        </button>
        <button
          v-for="root in roots"
          :key="root.id"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.rootId === root.id }"
          type="button"
          :aria-pressed="draft.rootId === root.id"
          @click="setRoot(root.id)"
        >
          {{ root.displayName }}
        </button>
      </div>
      <p v-if="roots.length === 0" class="filter-hint">还没有授权目录，可在首页「本地片库」卡片里添加。</p>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">字幕</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === null }"
          type="button"
          :aria-pressed="draft.hasSubtitle === null"
          @click="setSubtitle(null)"
        >
          不限
        </button>
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === true }"
          type="button"
          :aria-pressed="draft.hasSubtitle === true"
          @click="setSubtitle(true)"
        >
          有匹配字幕
        </button>
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === false }"
          type="button"
          :aria-pressed="draft.hasSubtitle === false"
          @click="setSubtitle(false)"
        >
          无匹配字幕
        </button>
      </div>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">可用性</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.availability === null }"
          type="button"
          :aria-pressed="draft.availability === null"
          @click="setAvailability(null)"
        >
          不限
        </button>
        <button
          v-for="opt in AVAILABILITY_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.availability === opt.value }"
          type="button"
          :aria-pressed="draft.availability === opt.value"
          @click="setAvailability(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">类型</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.mediaKind === null }"
          type="button"
          :aria-pressed="draft.mediaKind === null"
          @click="clearKind"
        >
          不限
        </button>
        <button
          v-for="kind in READY_KINDS"
          :key="kind"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.mediaKind === kind }"
          type="button"
          :aria-pressed="draft.mediaKind === kind"
          @click="setKind(kind)"
        >
          {{ MEDIA_TYPE_LABELS[kind] }}
        </button>
      </div>
      <p class="filter-hint">{{ IDENTITY_NOTE }}</p>
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">年代</h3>
        <button v-if="yearRangeActive" class="filter-clear" type="button" @click="clearYears">清除</button>
      </div>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': !yearRangeActive }"
          type="button"
          :aria-pressed="!yearRangeActive"
          @click="clearYear"
        >
          不限
        </button>
        <button
          v-for="opt in YEAR_OPTIONS"
          :key="opt.label"
          class="filter-chip"
          :class="{ 'filter-chip--active': !customYearActive && opt.from === draft.yearRange.from && opt.to === draft.yearRange.to }"
          type="button"
          :aria-pressed="opt.from === draft.yearRange.from && opt.to === draft.yearRange.to"
          @click="setYear(opt)"
        >
          {{ opt.label }}
        </button>
        <button
          v-if="customYearActive"
          class="filter-chip filter-chip--active"
          type="button"
          aria-pressed="true"
          @click="clearYear"
        >
          {{ yearText }}（自定义）
        </button>
      </div>
      <div class="filter-years">
        <input
          class="filter-years__input"
          type="number"
          inputmode="numeric"
          min="1000"
          max="9999"
          placeholder="起始年"
          aria-label="起始年份"
          :value="yearFromText"
          @input="setYearText('from', ($event.target as HTMLInputElement).value)"
        />
        <span class="filter-years__sep">—</span>
        <input
          class="filter-years__input"
          type="number"
          inputmode="numeric"
          min="1000"
          max="9999"
          placeholder="结束年"
          aria-label="结束年份"
          :value="yearToText"
          @input="setYearText('to', ($event.target as HTMLInputElement).value)"
        />
        <span class="filter-years__state">{{ yearText }}</span>
      </div>
      <p class="filter-hint">{{ YEAR_NOTE }}</p>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">排序</h3>
      <div class="filter-chips">
        <button
          v-for="opt in SORT_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{
            'filter-chip--active': draft.sort.by === opt.value,
            'filter-chip--unready': !opt.ready,
          }"
          type="button"
          :disabled="!opt.ready"
          :aria-disabled="!opt.ready"
          :aria-pressed="draft.sort.by === opt.value"
          @click="setSort(opt.value)"
        >
          {{ opt.label }}<span v-if="!opt.ready" class="filter-chip__pending">待接入</span>
        </button>
      </div>
      <div class="filter-chips filter-chips--secondary">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.sort.direction === 'asc' }"
          type="button"
          :aria-pressed="draft.sort.direction === 'asc'"
          @click="toggleDirection"
        >
          {{ draft.sort.direction === 'asc' ? '升序' : '降序' }}
        </button>
      </div>
      <p v-if="draft.sort.by === 'year'" class="filter-hint">
        没识别出年份的作品一律排在最后，升序降序都一样——把它夹在两个真年份之间更容易被当成真年份读。
      </p>
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">未生效的条件</h3>
        <button
          v-if="hasUnreadyFilter"
          class="filter-clear filter-clear--unready"
          type="button"
          @click="clearUnready"
        >
          清除
        </button>
      </div>

      <div class="filter-chips">
        <span class="filter-chip__legend">类型</span>
        <button
          v-for="kind in UNREADY_KINDS"
          :key="kind"
          class="filter-chip filter-chip--unready"
          :class="{ 'filter-chip--active': draft.mediaKind === kind }"
          type="button"
          disabled
          aria-disabled="true"
        >
          {{ MEDIA_TYPE_LABELS[kind] }}
        </button>
      </div>

      <div class="filter-chips">
        <span class="filter-chip__legend">版本数</span>
        <button
          v-for="opt in VERSION_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.versionCount === opt.value }"
          type="button"
          :aria-pressed="draft.versionCount === opt.value"
        >
          {{ opt.label }}
        </button>
      </div>

      <p class="filter-hint">{{ VERSION_NOTE }}</p>

      <p class="filter-hint">
        {{ hasUnreadyFilter ? '上面这些条件当前不参与筛选与排序。' : '' }}{{ UNREADY_NOTE }}
      </p>
    </div>

    <template #footer>
      <div class="filter-actions">
        <button class="btn btn--secondary btn--md" type="button" @click="reset">重置</button>
        <button class="btn btn--primary btn--md filter-actions__apply" type="button" @click="apply">
          应用{{ activeCount > 0 ? `（${activeCount}）` : '' }}
        </button>
      </div>
    </template>
  </BottomSheet>
</template>

<style scoped>
.filter-group + .filter-group {
  margin-top: var(--space-5);
}

.filter-group__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.filter-group__title {
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

/* 标题下方留白由 .filter-group 统一管，head 里不再叠一层 */
.filter-group > .filter-group__title {
  margin-bottom: var(--space-3);
}

.filter-clear {
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.filter-chip__legend {
  align-self: center;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.filter-chips--secondary {
  margin-top: var(--space-2);
}

/* 禁用区里「类型 / 年代 / 版本数」各占一行，行与行之间要能分开 */
.filter-chips + .filter-chips {
  margin-top: var(--space-2);
}

.filter-chip {
  position: relative;
  min-height: 36px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  border: 1px solid transparent;
  color: var(--color-text-secondary);
  font: var(--text-label-strong);
  transition: var(--transition-color);
}

/* 视觉 36，命中区补到 44（规范 §12.1） */
.filter-chip::after {
  content: '';
  position: absolute;
  inset: -4px 0;
}

.filter-chip--active {
  background-color: var(--color-brand-soft);
  border-color: var(--color-brand);
  color: var(--color-brand-text);
}

/* 禁用态保持可读：低对比但不消失，用户要能认出「这里本该有个条件」 */
.filter-chip--unready {
  opacity: 0.55;
  cursor: not-allowed;
}

.filter-chip__pending {
  margin-left: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.filter-hint {
  margin-top: var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 年代起止两个输入 + 当前生效值的读法：填错（非 1000–9999 的整数）时这里会回显「不限」，用户看得见 */
.filter-years {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.filter-years__input {
  flex: 1 1 0;
  min-width: 0;
  max-width: 120px;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
}

.filter-years__input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.filter-years__sep {
  color: var(--color-text-tertiary);
}

.filter-years__state {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.filter-actions {
  display: grid;
  grid-template-columns: 1fr 2fr;
  gap: var(--space-3);
}

.filter-actions__apply {
  width: 100%;
}
</style>
