<script setup lang="ts">
/**
 * 手工指认面板（BK-02 批次 E / 决策 V3）
 *
 * 机器四级依据都走完仍未配上（`missing`）或配到多个同尺寸同改期候选（`conflict`）的文件行，
 * 由用户点一台上的那一个。三条纪律：
 *
 * 1. **只开给 `missing` / `conflict`**。已自动配上的行不允许改成手工——那等于用一次点击
 *    覆盖掉有证据的结论，报告里的「按路径 / 按指纹 / 按大小改期」也就跟着失真了。
 * 2. **必须二次确认**。指认之后 `apply` 会把备份里的续播位置、解析确认、封面直接钉到这个
 *    文件上，配错就是给 B 写了 A 的观看记录，而这条数据没有第二条证据可以对账。
 * 3. **候选只列本机索引里的视频文件，且要说列了几条、有没有触顶**。没列出来的也可能才是
 *    那一个，把「前 500 条」说成「全部」就是让用户白挑。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import { applyManualAssignment, listManualCandidates } from '@/services/backupRelinkService';
import { useUiStore } from '@/stores/uiStore';
import { useToast } from '@/composables/useToast';
import { formatBytes } from '@/components/common/format';
import { toErrorShape } from '@/shared/errors';
import type { LocalFileEntry, RelinkItem } from '@/types';

/** 一次最多摊给用户挑的候选数：再多列表就只是在考验滚动 */
const PICK_LIMIT = 500;

const props = defineProps<{
  modelValue: boolean;
  sessionId: string | null;
  /** 待指认的暂存行（只接受文件类）；`null` 时面板是空的 */
  item: RelinkItem | null;
  /** 该备份根已绑定的本机根；没绑定就挑不了候选 */
  rootId: string | null;
  rootName?: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'assigned', item: RelinkItem): void;
}>();

const ui = useUiStore();
const toast = useToast();

const entries = ref<LocalFileEntry[]>([]);
const loading = ref(false);
const saving = ref(false);
const keyword = ref('');
const truncated = ref(false);

const backupPath = computed(() => {
  const payload = props.item?.payload as { relativePath?: string; size?: number | null } | null;
  return payload?.relativePath ?? props.item?.portableKey ?? '';
});

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase();
  if (!kw) return entries.value;
  return entries.value.filter(
    (entry) => entry.name.toLowerCase().includes(kw) || entry.relativePath.toLowerCase().includes(kw),
  );
});

async function load(): Promise<void> {
  if (!props.rootId) {
    entries.value = [];
    return;
  }
  loading.value = true;
  try {
    const { entries: videos, truncated: over } = await listManualCandidates(props.rootId, PICK_LIMIT);
    truncated.value = over;
    entries.value = videos;
  } catch (e) {
    entries.value = [];
    toast.error(`读取本机文件失败：${toErrorShape(e).message}`);
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.modelValue, props.rootId, props.item?.id] as const,
  ([open]) => {
    if (!open) return;
    keyword.value = '';
    void load();
  },
  { immediate: true },
);

function close(): void {
  emit('update:modelValue', false);
}

async function pick(entry: LocalFileEntry): Promise<void> {
  if (!props.sessionId || !props.item || saving.value) return;
  const ok = await ui.confirm({
    title: '确认这个就是备份里的那个文件？',
    message:
      `备份路径：${backupPath.value}\n本机文件：${entry.relativePath}\n\n`
      + '确认后，这条记录携带的续播位置与整理结果都会写到这个文件上。指认错了不会自动检出——'
      + '它没有可比对的证据。',
    confirmText: '就是它',
    danger: true,
  });
  if (!ok) return;
  saving.value = true;
  try {
    const next = await applyManualAssignment(props.sessionId, {
      portableKey: props.item.portableKey,
      kind: props.item.kind,
      fileId: entry.id,
    });
    toast.success('已手工指认，依赖它的记录也一并接上');
    emit('assigned', next);
    close();
  } catch (e) {
    toast.error(`指认失败：${toErrorShape(e).message}`);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`手工指认 · ${rootName || '本机目录'}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="relink-manual">
      <p class="relink-manual__target truncate-1">备份里找不到的那条：{{ backupPath }}</p>

      <p v-if="!rootId" class="relink-manual__hint">这个目录还没绑到本机片库，先回到上一步绑定再指认。</p>

      <template v-else>
        <input
          v-model="keyword"
          class="relink-manual__search"
          type="search"
          placeholder="按文件名或路径缩小候选"
          aria-label="搜索本机文件"
        />
        <p v-if="loading" class="relink-manual__hint"><LoadingSpinner :size="14" /> 正在读本目录的索引…</p>
        <p v-else-if="entries.length === 0" class="relink-manual__hint">
          这个目录的索引里还没有视频文件。先在本地扫描页扫一轮，再来指认。
        </p>
        <p v-else-if="filtered.length === 0" class="relink-manual__hint">
          关键词没命中任何一条（共 {{ entries.length }} 条候选）。
        </p>

        <ul v-else class="relink-manual__list">
          <li v-for="entry in filtered" :key="entry.id">
            <button class="relink-manual__row" type="button" :disabled="saving" @click="pick(entry)">
              <span class="relink-manual__name truncate-1">{{ entry.relativePath }}</span>
              <span class="relink-manual__facts">
                <span>{{ entry.size != null ? formatBytes(entry.size) : '大小未知' }}</span>
                <span>{{ entry.availability === 'available' ? '可读' : '当前不可读' }}</span>
              </span>
            </button>
          </li>
        </ul>

        <p v-if="truncated && !loading" class="relink-manual__hint">
          候选只列了前 {{ PICK_LIMIT }} 条，没列出的也可能才是那一个——用关键词缩小后再看。
        </p>
      </template>

      <button class="btn btn--secondary relink-manual__close" type="button" @click="close">返回</button>
    </div>
  </BottomSheet>
</template>

<style scoped>
.relink-manual {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-bottom: var(--space-2);
}

.relink-manual__target {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  min-width: 0;
}

.relink-manual__hint {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.relink-manual__search {
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-body);
}

.relink-manual__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  max-height: 46vh;
  overflow-y: auto;
  list-style: none;
  margin: 0;
  padding: 0;
}

.relink-manual__row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: var(--space-2);
  border: var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  text-align: left;
}

.relink-manual__name {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  min-width: 0;
}

.relink-manual__facts {
  display: flex;
  gap: var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.relink-manual__close {
  align-self: flex-end;
}
</style>
