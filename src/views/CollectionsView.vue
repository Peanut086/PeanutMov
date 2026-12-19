<script setup lang="ts">
/**
 * 片单列表（HI-02 批次 D）
 *
 * 列表而不是海报墙：这一页的主语是「片单」这一堆容器，不是作品——容器说得清的是名字、备注、
 * 里有几个条目、上次动过是什么时候。海报墙会把「周末看」和「补番」糊成一片图，而那正是用户
 * 找回一张单时要念的三句话。
 *
 * 三条口径：
 * 1. **条目数念折叠前的行数**。`itemCounts` 来自一次 `listAll()`，与详情页里卡片数可能不等
 *    （跨源并过的作品在详情页是一张卡）。这里不预先折叠一遍换个数——那要把每张单的合并边都算
 *    一次，而「有几条」在列表语境下本来就是行数的意思。
 * 2. **删除给撤销**。删单会连带清条目（同事务），没有撤销条就是一次误触丢一整批；快照由服务层
 *    返回，撤销是整批原样写回（不重算 id、不重排手动序）。
 * 3. **排序不落库**。`updatedAt` 是唯一的索引键，名称与条目数在内存里排——片单量级 ≤100 张，
 *    为一个排序再建索引等于给写侧添一份要同步的债。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import type { CollectionRecord, LoadState } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import StateView from '@/components/common/StateView.vue';
import { useCollectionStore } from '@/stores/collectionStore';
import { useToast } from '@/composables/useToast';
import { formatRelativeTime } from '@/shared/time';
import { toErrorShape } from '@/shared/errors';
import { COLLECTIONS_MAX, COLLECTION_ITEMS_MAX, COLLECTION_NAME_MAX_LENGTH, COLLECTION_NOTE_MAX_LENGTH, WATCH_LATER_COLLECTION_ID } from '@/shared/constants';

type Order = 'updated' | 'name' | 'count';

const router = useRouter();
const collections = useCollectionStore();
const toast = useToast();

const order = ref<Order>('updated');
const sortOpen = ref(false);
const menuOpen = ref(false);
const createOpen = ref(false);
const editOpen = ref(false);
const active = ref<CollectionRecord | null>(null);
const draftName = ref('');
const draftNote = ref('');
const editField = ref<'name' | 'note'>('name');

const loading = computed(() => collections.state === 'idle' || collections.state === 'loading');

const viewState = computed<LoadState>(() => {
  if (loading.value) return 'loading';
  if (collections.state === 'error') return 'error';
  if (collections.items.length === 0) return 'empty';
  return 'success';
});

const ORDER_LABEL: Record<Order, string> = { updated: '最近更新', name: '名称', count: '条目数' };

const sorted = computed(() => {
  const list = [...collections.items];
  if (order.value === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  else if (order.value === 'count') {
    list.sort((a, b) => (collections.itemCounts[b.id] ?? 0) - (collections.itemCounts[a.id] ?? 0));
  } else list.sort((a, b) => b.updatedAt - a.updatedAt);
  // X3：内置「稍后再看」钉在第一格，三种排序都一样——它不是用户攒出来的单，而是这个功能的门面；
  // 让它跟着 updatedAt 沉浮，等于用户每次改名别的单都要重新找一遍入口在哪。
  const at = list.findIndex((row) => row.id === WATCH_LATER_COLLECTION_ID);
  if (at <= 0) return list;
  const [builtIn] = list.splice(at, 1);
  list.unshift(builtIn!);
  return list;
});

/** 内置单的本体不是用户数据：改名与删除这两个出口对它没有意义（服务层同口径硬拦） */
const activeIsBuiltIn = computed(() => active.value?.id === WATCH_LATER_COLLECTION_ID);

onMounted(async () => {
  await collections.load();
});

function openCollection(row: CollectionRecord): void {
  void router.push({ name: 'collection-detail', params: { id: row.id } });
}

function onLongPress(row: CollectionRecord): void {
  active.value = row;
  menuOpen.value = true;
}

function startCreate(): void {
  draftName.value = '';
  draftNote.value = '';
  createOpen.value = true;
}

function startEdit(row: CollectionRecord, field: 'name' | 'note'): void {
  active.value = row;
  menuOpen.value = false;
  draftName.value = field === 'name' ? row.name : '';
  draftNote.value = field === 'note' ? row.note ?? '' : '';
  editField.value = field;
  editOpen.value = true;
}

async function submitCreate(): Promise<void> {
  const name = draftName.value.trim();
  if (!name) {
    toast.info('片单要有名字');
    return;
  }
  try {
    await collections.create(name, draftNote.value.trim() || null);
    createOpen.value = false;
    toast.success(`已建「${name}」`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function submitEdit(): Promise<void> {
  const row = active.value;
  if (!row) return;
  try {
    if (editField.value === 'name') {
      const name = draftName.value.trim();
      if (!name) {
        toast.info('片单名不能为空');
        return;
      }
      await collections.rename(row.id, name);
    } else {
      await collections.setNote(row.id, draftNote.value.trim() || null);
    }
    editOpen.value = false;
    toast.success(editField.value === 'name' ? '已改名' : '已写备注');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function duplicate(): Promise<void> {
  const row = active.value;
  if (!row) return;
  menuOpen.value = false;
  try {
    const copy = await collections.duplicate(row.id);
    toast.success(copy ? `已复制为「${copy.name}」` : '复制失败');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function removeCollection(): Promise<void> {
  const row = active.value;
  if (!row) return;
  menuOpen.value = false;
  try {
    const snapshot = await collections.remove(row.id);
    if (!snapshot) return;
    toast.action(`已删除「${row.name}」及其 ${snapshot.items.length} 个条目`, {
      label: '撤销',
      onClick: () => void restoreCollection(snapshot),
    }, 'success');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function restoreCollection(snapshot: NonNullable<Awaited<ReturnType<typeof collections.remove>>>): Promise<void> {
  try {
    await collections.restore(snapshot);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function goLibrary(): void {
  void router.push('/library');
}
</script>

<template>
  <main class="collections-page" data-route="collections">
    <AppHeader title="片单" back>
      <template #actions>
        <button class="collections-sort" type="button" @click="sortOpen = true">排序</button>
        <button class="collections-new" type="button" @click="startCreate">新建</button>
      </template>
    </AppHeader>

    <div class="collections-body" data-scroll="page">
      <StateView :state="viewState">
        <template #loading>
          <div class="collections-loading" role="status">
            <LoadingSpinner :size="24" />
            <span>正在读取片单…</span>
          </div>
        </template>

        <template #error>
          <ErrorState
            :error="collections.error ?? { code: 'E_DB', message: '片单读取失败', detail: null, retryable: true, httpStatus: null }"
            @retry="collections.load()"
          />
        </template>

        <template #empty>
          <EmptyState
            variant="favorite"
            title="还没有片单"
            description="片单是把想看的、在看的、看完的各自归一堆；收藏与历史仍照旧各自记账"
            action-text="建第一张"
            @action="startCreate"
          />
          <button class="collections-to-library" type="button" @click="goLibrary">去媒体库找片</button>
        </template>

        <p class="collections-count">
          共 {{ sorted.length }} 张 · {{ collections.totalItems }} 个条目 · 按{{ ORDER_LABEL[order] }}
        </p>

        <ul class="collections-list">
          <li v-for="row in sorted" :key="row.id">
            <button
              class="collection-row"
              type="button"
              :aria-label="`${row.name}，${collections.itemCounts[row.id] ?? 0} 个条目`"
              @click="openCollection(row)"
              @contextmenu.prevent="onLongPress(row)"
            >
              <span class="collection-row__name">
                {{ row.name }}
                <span v-if="row.id === WATCH_LATER_COLLECTION_ID" class="collection-row__builtin">内置</span>
              </span>
              <span v-if="row.note" class="collection-row__note clamp-1">{{ row.note }}</span>
              <span class="collection-row__facts">
                {{ collections.itemCounts[row.id] ?? 0 }} 个条目 · 更新于 {{ formatRelativeTime(row.updatedAt) || '未知时间' }}
              </span>
            </button>
          </li>
        </ul>

        <p class="collections-cap">片单最多 {{ COLLECTIONS_MAX }} 张，条目合计上限 {{ COLLECTION_ITEMS_MAX }} 个。</p>
      </StateView>
    </div>

    <BottomSheet v-model="sortOpen" title="排序方式">
      <ul class="sheet-list">
        <li v-for="(label, key) in ORDER_LABEL" :key="key">
          <button
            class="sheet-list__item"
            :class="{ 'sheet-list__item--active': order === key }"
            type="button"
            @click="order = key as Order; sortOpen = false"
          >
            {{ label }}
          </button>
        </li>
      </ul>
    </BottomSheet>

    <BottomSheet v-model="menuOpen" :title="active?.name ?? '片单操作'">
      <ul class="sheet-list">
        <li v-if="active"><button class="sheet-list__item" type="button" @click="openCollection(active!)">打开</button></li>
        <li v-if="active && !activeIsBuiltIn">
          <button class="sheet-list__item" type="button" @click="startEdit(active, 'name')">改名</button>
        </li>
        <li v-if="active"><button class="sheet-list__item" type="button" @click="startEdit(active, 'note')">写备注</button></li>
        <li v-if="active"><button class="sheet-list__item" type="button" @click="duplicate">复制为新的单</button></li>
        <li v-if="!activeIsBuiltIn">
          <button class="sheet-list__item sheet-list__item--danger" type="button" @click="removeCollection">
            删除这张单
          </button>
        </li>
      </ul>
    </BottomSheet>

    <BottomSheet
      v-model="createOpen"
      title="新建片单"
      @update:model-value="createOpen = $event"
    >
      <label class="cs-field">
        <span class="cs-field__label">名字</span>
        <input
          v-model="draftName"
          class="cs-field__input"
          type="text"
          :maxlength="COLLECTION_NAME_MAX_LENGTH"
          placeholder="如「周末看」"
          aria-label="片单名字"
        />
      </label>
      <label class="cs-field">
        <span class="cs-field__label">备注（可留空）</span>
        <textarea
          v-model="draftNote"
          class="cs-field__input cs-field__input--area"
          :maxlength="COLLECTION_NOTE_MAX_LENGTH"
          placeholder="这张单是为了什么"
          aria-label="片单备注"
        />
      </label>
      <div class="cs-actions">
        <button class="btn btn--secondary btn--sm" type="button" @click="createOpen = false">取消</button>
        <button class="btn btn--primary btn--sm" type="button" @click="submitCreate">建单</button>
      </div>
    </BottomSheet>

    <BottomSheet v-model="editOpen" :title="editField === 'name' ? '改名' : '写备注'">
      <label v-if="editField === 'name'" class="cs-field">
        <span class="cs-field__label">名字</span>
        <input
          v-model="draftName"
          class="cs-field__input"
          type="text"
          :maxlength="COLLECTION_NAME_MAX_LENGTH"
          aria-label="片单名字"
        />
      </label>
      <label v-else class="cs-field">
        <span class="cs-field__label">备注</span>
        <textarea
          v-model="draftNote"
          class="cs-field__input cs-field__input--area"
          :maxlength="COLLECTION_NOTE_MAX_LENGTH"
          placeholder="留空即清空"
          aria-label="片单备注"
        />
      </label>
      <div class="cs-actions">
        <button class="btn btn--secondary btn--sm" type="button" @click="editOpen = false">取消</button>
        <button class="btn btn--primary btn--sm" type="button" @click="submitEdit">保存</button>
      </div>
    </BottomSheet>
  </main>
</template>

<style scoped>
.collections-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background-color: var(--color-bg-base);
}

.collections-sort,
.collections-new {
  min-width: 44px;
  height: 44px;
  padding: 0 var(--space-2);
  font: var(--text-label);
  color: var(--color-brand-text);
}

.collections-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--layout-page-padding-x) calc(var(--space-6) + var(--safe-bottom));
}

.collections-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-8);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.collections-to-library {
  display: block;
  margin: var(--space-3) auto 0;
  min-height: 44px;
  padding: 0 var(--space-3);
  font: var(--text-label);
  color: var(--color-brand-text);
}

.collections-count {
  padding: var(--space-3) 0 var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.collections-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.collection-row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  width: 100%;
  min-height: 64px;
  padding: var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
  text-align: left;
  transition: var(--transition-color);
}

.collection-row:active {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
}

.collection-row__name {
  font: var(--font-weight-semibold) 15px / 1.3 var(--font-family-base);
  color: var(--color-text-primary);
}

/* 内置标记：只说明「这张单不是攒出来的」，颜色取次级文本，别跟片单名抢视线 */
.collection-row__builtin {
  margin-left: 6px;
  padding: 1px 6px;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-pill);
  font: var(--font-weight-medium) 11px / 1.4 var(--font-family-base);
  color: var(--color-text-tertiary);
  vertical-align: 2px;
}

.collection-row__note {
  display: block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.collection-row__facts {
  font: var(--font-weight-regular) 11px / 1.3 var(--font-family-number);
  color: var(--color-text-tertiary);
}

.collections-cap {
  margin: var(--space-4) 0 0;
  font: var(--text-caption);
  color: var(--color-text-disabled);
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

.sheet-list__item--active {
  color: var(--color-brand-text);
}

.sheet-list__item--danger {
  color: var(--color-danger);
}

.cs-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
}

.cs-field__label {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.cs-field__input {
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
}

.cs-field__input--area {
  min-height: 72px;
  resize: vertical;
}

.cs-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
</style>
