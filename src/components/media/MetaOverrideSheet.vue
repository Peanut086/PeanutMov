<script setup lang="ts">
/**
 * 自定义片名 / 海报 / 分集名弹层（B9②，详情页「更多操作」入口）
 *
 * 纯视图：编辑本地草稿，点「保存」才把 patch 抛给父级落库（与 `FilterSheet` 同一节奏），
 * 这样中途关掉弹层不会写脏 kv。
 *
 * 两条口径写在这里，因为它们决定了界面形状：
 * - **空串 = 清除该项**（`mediaOverlayService.save` 的合并语义），所以每行都带「删除」，
 *   不必先把输入框清空再保存；
 * - **分集名按集号存**，同一 `mediaId` 下跨线路共用，所以这里选的是集号而不是某条线路的
 *   分集对象——换线路后名字仍然跟着第 N 集走。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import IconTrash from '@/components/icons/IconTrash.vue';
import type { Episode, MediaOverlay } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  /** 源侧原片名（占位与「原名」提示都靠它，投影后的条目已经拿不到原名） */
  originalTitle: string;
  /** 当前生效的覆盖内容；空 = 没自定义过 */
  overlay?: MediaOverlay | null;
  /** 当前线路的分集（**未投影**，用于集号候选与原名提示） */
  episodes: Episode[];
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'save', patch: MediaOverlay): void;
  (e: 'reset'): void;
}>();

const draftTitle = ref('');
const draftPoster = ref('');
/** 集号 → 名称草稿；被删掉的键直接不出现在这里，保存时另送一份空串映射表示「清除」 */
const draftNames = ref<Record<string, string>>({});
const pickNumber = ref<string>('');
const pickName = ref('');

// 每次打开以库里当前值重建草稿：外部（其它入口/还原）改过 overlay 也不会拿到过期表单
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    const overlay = props.overlay ?? {};
    draftTitle.value = overlay.title ?? '';
    draftPoster.value = overlay.poster ?? '';
    draftNames.value = { ...(overlay.episodeNames ?? {}) };
    pickNumber.value = '';
    pickName.value = '';
  },
);

const nameRows = computed(() =>
  Object.keys(draftNames.value)
    .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    .map((number) => ({
      number,
      name: draftNames.value[number] ?? '',
      original: props.episodes.find((ep) => String(ep.number) === number)?.title ?? '',
    })),
);

/** 集号候选：已有名字的排后面，方便一眼看到还没命名的 */
const pickOptions = computed(() => {
  const seen = new Set<string>();
  const list: Array<{ number: string; title: string }> = [];
  for (const ep of props.episodes) {
    const key = String(ep.number);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ number: key, title: ep.title });
  }
  for (const number of Object.keys(draftNames.value)) {
    if (seen.has(number)) continue;
    seen.add(number);
    list.push({ number, title: '' });
  }
  return list.sort((a, b) => Number(a.number) - Number(b.number) || a.number.localeCompare(b.number));
});

const canAdd = computed(() => Boolean(pickNumber.value) && Boolean(pickName.value.trim()));

function addName(): void {
  if (!canAdd.value) return;
  draftNames.value = { ...draftNames.value, [pickNumber.value]: pickName.value.trim() };
  pickName.value = '';
}

function removeName(number: string): void {
  const next = { ...draftNames.value };
  delete next[number];
  draftNames.value = next;
}

const hasOverlay = computed(() => {
  const overlay = props.overlay;
  return Boolean(overlay && (overlay.title || overlay.poster || overlay.episodeNames));
});

function save(): void {
  // 标题/海报整串提交（空串由服务侧解释为清除）；分集名提交完整快照，而服务侧是合并语义，
  // 所以删掉的键要显式送空串，否则「删掉某集的自定义名」会被合并吞掉。
  const removed: Record<string, string> = {};
  for (const number of Object.keys(props.overlay?.episodeNames ?? {})) {
    if (!(number in draftNames.value)) removed[number] = '';
  }
  emit('save', {
    title: draftTitle.value.trim(),
    poster: draftPoster.value.trim(),
    episodeNames: { ...removed, ...draftNames.value },
  });
  emit('update:modelValue', false);
}

function reset(): void {
  emit('reset');
  emit('update:modelValue', false);
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="自定义名称与封面"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="meta-group">
      <h3 class="meta-group__title">片名</h3>
      <input
        v-model="draftTitle"
        class="meta-input"
        type="text"
        :placeholder="originalTitle || '片名'"
        maxlength="120"
        aria-label="自定义片名"
      />
      <p class="meta-hint">源侧原名：{{ originalTitle || '未知' }}</p>
    </div>

    <div class="meta-group">
      <h3 class="meta-group__title">封面图片直链</h3>
      <input
        v-model="draftPoster"
        class="meta-input"
        type="url"
        inputmode="url"
        placeholder="https://…/poster.jpg"
        maxlength="4096"
        aria-label="自定义封面地址"
      />
      <p class="meta-hint">粘贴可公开访问的图片地址；留空恢复源侧封面。</p>
    </div>

    <div class="meta-group">
      <h3 class="meta-group__title">分集名</h3>
      <p class="meta-hint">按集号生效，换线路后仍然跟着第 N 集。</p>

      <div v-for="row in nameRows" :key="row.number" class="meta-row">
        <span class="meta-row__label">
          第 {{ row.number }} 集
          <span v-if="row.original" class="meta-row__origin">{{ row.original }}</span>
        </span>
        <span class="meta-row__name truncate-1">{{ row.name }}</span>
        <button
          class="meta-row__del"
          type="button"
          :aria-label="`删除第 ${row.number} 集的自定义名称`"
          @click="removeName(row.number)"
        >
          <IconTrash :size="16" />
        </button>
      </div>

      <div class="meta-add">
        <select v-model="pickNumber" class="meta-select" aria-label="选择集号">
          <option value="" disabled>集号</option>
          <option v-for="opt in pickOptions" :key="opt.number" :value="opt.number">
            第 {{ opt.number }} 集
          </option>
        </select>
        <input
          v-model="pickName"
          class="meta-input meta-input--grow"
          type="text"
          maxlength="120"
          placeholder="名称"
          aria-label="自定义分集名"
          @keyup.enter="addName"
        />
        <button class="btn btn--secondary btn--sm" type="button" :disabled="!canAdd" @click="addName">
          添加
        </button>
      </div>
    </div>

    <template #footer>
      <div class="meta-actions">
        <button class="btn btn--secondary btn--md" type="button" :disabled="!hasOverlay" @click="reset">
          还原
        </button>
        <button class="btn btn--primary btn--md meta-actions__save" type="button" @click="save">保存</button>
      </div>
    </template>
  </BottomSheet>
</template>

<style scoped>
.meta-group + .meta-group {
  margin-top: var(--space-5);
}

.meta-group__title {
  margin-bottom: var(--space-2);
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

.meta-hint {
  margin: var(--space-2) 0 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.meta-input {
  width: 100%;
  min-height: 44px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-divider);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
}

.meta-input--grow {
  flex: 1;
  min-width: 0;
}

.meta-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.meta-row + .meta-row {
  margin-top: var(--space-2);
}

.meta-row__label {
  flex: none;
  display: flex;
  flex-direction: column;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.meta-row__origin {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.meta-row__name {
  flex: 1;
  min-width: 0;
  text-align: right;
  font: var(--text-label);
  color: var(--color-brand-text);
}

.meta-row__del {
  flex: none;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  color: var(--color-text-tertiary);
  transition: var(--transition-color);
}

.meta-add {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.meta-select {
  flex: none;
  min-height: 44px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-divider);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-label);
}

.meta-actions {
  display: grid;
  grid-template-columns: 1fr 2fr;
  gap: var(--space-3);
}

.meta-actions__save {
  width: 100%;
}
</style>
