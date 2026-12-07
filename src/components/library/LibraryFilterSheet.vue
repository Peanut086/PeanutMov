<script setup lang="ts">
/**
 * 本地片库筛选弹层（HM-02B 批次 D）
 *
 * 只吃 `LibraryQuery`：本批不引入第二套筛选模型，弹层产出的就是查询对象本身，
 * 地址回写、chip、Store 都消费同一份字段（决策 V7）。
 *
 * 两件事必须同时成立：
 * - 本批给得出真值的维度（目录 / 字幕 / 可用性 / 排序）正常可选；
 * - 给不出真值的维度（类型 / 年代 / 版本数）**摆在面上但禁用**，并说清等各哪项接入。
 *   隐藏它们更省事，但用户会以为「这页不支持筛选」，也会误以为地址里带的 `?kind=` 生效了。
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

/** 本批可排的三档 + 两档「等接入」：排序键与 `LOCAL_SORTABLE_KEYS` 的差集就是禁用集 */
const SORT_OPTIONS: Array<{ value: LibrarySortKey; label: string; ready: boolean }> = [
  { value: 'lastScannedAt', label: '最近扫描', ready: true },
  { value: 'title', label: '名称', ready: true },
  { value: 'fileCount', label: '文件数', ready: true },
  { value: 'year', label: '年代', ready: false },
  { value: 'versionCount', label: '版本数', ready: false },
];

const UNREADY_NOTE =
  '类型、年代、版本数这三项要等文件名解析（MD-01）、集数与年份识别（MD-02）、多版本合并（PL-01）接入；本批即使选中也不会参与筛选与排序。';

const draft = ref<LibraryQuery>(createDefaultLibraryQuery());
const roots = computed(() => localRootService.roots.value);

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    draft.value = { ...props.query, yearRange: { ...props.query.yearRange }, sort: { ...props.query.sort } };
    void localRootService.list().catch(() => undefined);
  },
);

const activeCount = computed(() => {
  let n = 0;
  if (draft.value.rootId !== null) n += 1;
  if (draft.value.hasSubtitle !== null) n += 1;
  if (draft.value.availability !== null) n += 1;
  return n;
});

/** 地址里带着本批给不出真值的维度时仍要显示出来：由界面明说「未生效」，而不是弹层里假装没这回事 */
const hasUnreadyFilter = computed(
  () =>
    draft.value.mediaKind !== null ||
    draft.value.versionCount !== null ||
    draft.value.yearRange.from !== null ||
    draft.value.yearRange.to !== null,
);

/** 年代在禁用区里的读法：把地址里带的起止原样念出来，不折算成「不限」 */
const yearText = computed(() => {
  const { from, to } = draft.value.yearRange;
  if (from === null && to === null) return '自选起止';
  if (from !== null && to !== null) return `${from}–${to}`;
  if (from !== null) return `${from} 年后`;
  return `${to} 年前`;
});

function setRoot(rootId: string | null): void {
  draft.value = { ...draft.value, rootId: draft.value.rootId === rootId ? null : rootId };
}

function setSubtitle(value: boolean | null): void {
  draft.value = { ...draft.value, hasSubtitle: draft.value.hasSubtitle === value ? null : value };
}

function setAvailability(value: LibraryAvailabilityFilter | null): void {
  draft.value = { ...draft.value, availability: draft.value.availability === value ? null : value };
}

function setSort(by: LibrarySortKey): void {
  draft.value = { ...draft.value, sort: { ...draft.value.sort, by } };
}

function toggleDirection(): void {
  const next = draft.value.sort.direction === 'asc' ? 'desc' : 'asc';
  draft.value = { ...draft.value, sort: { ...draft.value.sort, direction: next } };
}

/** 禁用维度不能变成「关不掉的死条件」：这里给一条明确的清除路径 */
function clearUnready(): void {
  draft.value = {
    ...draft.value,
    mediaKind: null,
    versionCount: null,
    yearRange: { from: null, to: null },
  };
}

function reset(): void {
  draft.value = createDefaultLibraryQuery();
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
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">未生效的条件</h3>
        <button
          v-if="hasUnreadyFilter"
          class="filter-clear"
          type="button"
          @click="clearUnready"
        >
          清除
        </button>
      </div>

      <div class="filter-chips">
        <span class="filter-chip__legend">类型</span>
        <button
          v-for="kind in KIND_OPTIONS"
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
        <span class="filter-chip__legend">年代</span>
        <button
          class="filter-chip filter-chip--unready"
          :class="{ 'filter-chip--active': draft.yearRange.from !== null || draft.yearRange.to !== null }"
          type="button"
          disabled
          aria-disabled="true"
        >
          {{ yearText }}
        </button>
      </div>

      <div class="filter-chips">
        <span class="filter-chip__legend">版本数</span>
        <button
          v-for="opt in VERSION_OPTIONS"
          :key="opt.value"
          class="filter-chip filter-chip--unready"
          :class="{ 'filter-chip--active': draft.versionCount === opt.value }"
          type="button"
          disabled
          aria-disabled="true"
        >
          {{ opt.label }}
        </button>
      </div>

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

.filter-actions {
  display: grid;
  grid-template-columns: 1fr 2fr;
  gap: var(--space-3);
}

.filter-actions__apply {
  width: 100%;
}
</style>
