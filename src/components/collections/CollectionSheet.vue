<script setup lang="ts">
/**
 * 「加入片单」选择器（HI-02 批次 D）
 *
 * 一个决定要把三件事收在一屏里：选哪张单、这张单里有没有它、没有单的时候先建一张。
 *
 * 三条界面口径：
 *
 * 1. **「已在」与「加入」是同一个按钮的两面**。同一片作品在一张单里只会出现一次（条目主键含
 *    作品键，写侧已保证），所以这里不做「重复加入」那种假动作：已在的单子标出来，再点一次是
 *    **移出**并给撤销条——用户在片库看到打勾的单子，最自然的下一句话是「那我再点一下会怎样」。
 * 2. **判定走服务层的折叠键，不在界面重算**。条目主键是 `stableId('colitem', 单 id, 有效键)`，
 *    有效键又跟着手动合并边变；界面自己拼一遍等于把口径抄第二份，边一变这里就先错。
 * 3. **建单和加入是一步**。只建单不加入，用户还得回到这里再点一次；只加入不给建单入口，
 *    空库第一次用就卡住。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { useCollectionStore } from '@/stores/collectionStore';
import { useToast } from '@/composables/useToast';
import { toErrorShape } from '@/shared/errors';
import { COLLECTIONS_MAX, COLLECTION_NAME_MAX_LENGTH } from '@/shared/constants';
import type { CollectionItemSnapshot } from '@/services/collectionService';
import type { CollectionItemInput, CollectionRecord } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  /** 要加入片单的那个作品快照（详情页与片库行都给同一形状）；`null` 时面板是空的 */
  target: CollectionItemInput | null;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

const collections = useCollectionStore();
const toast = useToast();

const busy = ref(false);
const creating = ref(false);
const newName = ref('');
/** 片单 id → 那个作品在这张单里的条目行 id（没有即未加入） */
const holdings = ref<Record<string, string>>({});

const title = computed(() => props.target?.title?.trim() ?? '');
const rows = computed<CollectionRecord[]>(() => collections.items);
const atCap = computed(() => collections.items.length >= COLLECTIONS_MAX);
const holdingCount = computed(() => Object.keys(holdings.value).length);

watch(
  () => props.modelValue,
  async (open) => {
    if (!open) {
      creating.value = false;
      newName.value = '';
      return;
    }
    await collections.load();
    await refreshHoldings();
  },
);

async function refreshHoldings(): Promise<void> {
  if (!title.value) {
    holdings.value = {};
    return;
  }
  try {
    const found = await collections.holdingsOf(title.value);
    const next: Record<string, string> = {};
    for (const row of found) next[row.collectionId] = row.itemId;
    holdings.value = next;
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function restoreItem(collectionId: string, snapshot: CollectionItemSnapshot | null): Promise<void> {
  if (!snapshot) return;
  try {
    await collections.restoreItem(collectionId, snapshot);
    await refreshHoldings();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/** 点一张单 = 加入 / 移出。`busy` 闸门是因为写完要重取判定，连点会拿旧账当新账 */
async function toggle(row: CollectionRecord): Promise<void> {
  const target = props.target;
  if (!target || busy.value) return;
  busy.value = true;
  const itemId = holdings.value[row.id] ?? null;
  try {
    if (itemId) {
      const snapshot = await collections.removeItem(row.id, itemId);
      const next = { ...holdings.value };
      delete next[row.id];
      holdings.value = next;
      toast.action(`已从「${row.name}」移出`, { label: '撤销', onClick: () => void restoreItem(row.id, snapshot) }, 'success');
      return;
    }
    const merged = await collections.addItem(row.id, target);
    if (merged) toast.info(`「${target.title}」本来就在「${row.name}」里`);
    else toast.success(`已加入「${row.name}」`);
    await refreshHoldings();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function createAndAdd(): Promise<void> {
  const name = newName.value.trim();
  if (!name) {
    toast.info('先给片单起个名字');
    return;
  }
  if (busy.value) return;
  busy.value = true;
  try {
    const created = await collections.create(name);
    if (props.target) {
      const merged = await collections.addItem(created.id, props.target);
      toast.success(merged ? `已建「${created.name}」（这条已在里面）` : `已建「${created.name}」并加入`);
    } else {
      toast.success(`已建「${created.name}」`);
    }
    newName.value = '';
    creating.value = false;
    await refreshHoldings();
    emit('update:modelValue', false);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="target ? `加入片单 · ${target.title}` : '加入片单'"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="cs-intro">
      {{
        rows.length === 0
          ? '还没有片单。建一张，这个作品会直接进去。'
          : `已有 ${rows.length} 张片单${holdingCount > 0 ? ` · 这个作品在 ${holdingCount} 张里` : ''}。打勾的再点一次是移出。`
      }}
    </p>

    <ul v-if="rows.length > 0" class="cs-list">
      <li v-for="row in rows" :key="row.id">
        <button
          class="cs-item"
          :class="{ 'cs-item--on': !!holdings[row.id] }"
          type="button"
          :disabled="busy"
          :aria-pressed="!!holdings[row.id]"
          :aria-label="holdings[row.id] ? `将 ${target?.title ?? '该作品'} 从 ${row.name} 移出` : `将 ${target?.title ?? '该作品'} 加入 ${row.name}`"
          @click="toggle(row)"
        >
          <span class="cs-check">{{ holdings[row.id] ? '✓' : '＋' }}</span>
          <span class="cs-name">{{ row.name }}</span>
          <span class="cs-count">{{ collections.itemCounts[row.id] ?? 0 }} 个条目</span>
        </button>
      </li>
    </ul>

    <div v-if="creating" class="cs-form">
      <input
        v-model="newName"
        class="cs-input"
        type="text"
        :maxlength="COLLECTION_NAME_MAX_LENGTH"
        placeholder="片单名，如「周末看」"
        aria-label="新片单名字"
        @keyup.enter="createAndAdd"
      />
      <div class="cs-form-actions">
        <button class="btn btn--secondary btn--sm" type="button" :disabled="busy" @click="creating = false">取消</button>
        <button class="btn btn--primary btn--sm" type="button" :disabled="busy" @click="createAndAdd">建单并加入</button>
      </div>
    </div>

    <p v-else-if="atCap" class="cs-warn">片单最多 {{ COLLECTIONS_MAX }} 张，先删掉不用的再建。</p>

    <button v-else class="cs-new" type="button" :disabled="busy" @click="creating = true">
      ＋ 新建片单{{ rows.length === 0 ? '' : '并加入' }}
    </button>
  </BottomSheet>
</template>

<style scoped>
.cs-intro {
  margin: 0 0 var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.cs-list {
  display: flex;
  flex-direction: column;
}

.cs-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 52px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  text-align: left;
}

.cs-item--on {
  color: var(--color-brand-text);
}

.cs-item:disabled {
  opacity: 0.6;
}

.cs-check {
  flex: none;
  width: 22px;
  font: var(--font-weight-semibold) 14px / 1 var(--font-family-base);
  text-align: center;
}

.cs-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cs-count {
  flex: none;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.cs-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.cs-input {
  min-height: 44px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
}

.cs-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}

.cs-warn {
  margin: var(--space-3) 0 0;
  font: var(--text-caption);
  color: var(--color-warning);
}

.cs-new {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 48px;
  margin-top: var(--space-3);
  border: 1px dashed var(--color-border-strong);
  border-radius: var(--radius-md);
  color: var(--color-brand-text);
  font: var(--text-body-strong);
}

.cs-new:active {
  background-color: var(--color-brand-soft);
}

.cs-new:disabled {
  opacity: 0.6;
}
</style>
