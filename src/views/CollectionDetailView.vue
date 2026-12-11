<script setup lang="ts">
/**
 * 片单详情（HI-02 批次 D）
 *
 * 这一页要同时兑现验收里的两句：「片单可增删改排」和「跨源同作品只出现一个主条目」。
 * 前者是卡片的四个动作（起播 / 备注 / 排序 / 移出），后者不由界面实现——折叠在读取侧
 * （`collectionFold`），界面只是**按折叠后的卡**给用户排：拖动、上移下移都以卡为单位，
 * 一张卡背后那几条行一起搬。按行排会立刻露馅：同一部片在卡上出现两次。
 *
 * 三条口径：
 * 1. **位置跟着代表行**。卡序换成行序时组内保持原相对序，所以「把这部片挪到第 3 位」不会
 *    把它自己那几条源拆散。
 * 2. **移出是整组移**（含跨单移动）。用户眼里的对象是一部作品，留几条孤儿行在下面等于没移走。
 * 3. **「起播线索未接上」不给假按钮**。卡上没有线索时点卡片只说清原因并把路指向重关联页，
 *    而不是猜一个源去起播。
 */
import { computed, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';

import type { CollectionCard } from '@/services/collectionFold';
import type { CollectionItemSnapshot } from '@/services/collectionService';
import type { LoadState } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import StateView from '@/components/common/StateView.vue';
import CollectionWorkCard from '@/components/collections/CollectionWorkCard.vue';
import { useCollectionStore } from '@/stores/collectionStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useToast } from '@/composables/useToast';
import { beginSharedCover } from '@/composables/useSharedElement';
import { navBlocker, routeOfNav } from '@/shared/workHistoryRoute';
import { toErrorShape } from '@/shared/errors';
import { COLLECTION_ITEM_NOTE_MAX_LENGTH } from '@/shared/constants';

const route = useRoute();
const router = useRouter();
const collections = useCollectionStore();
const sources = useSourceStore();
const toast = useToast();

const menuOpen = ref(false);
const noteOpen = ref(false);
const moveToOpen = ref(false);
const activeCard = ref<CollectionCard | null>(null);
const draftNote = ref('');
const busy = ref(false);

const collectionId = computed(() => String(route.params.id ?? ''));

const viewState = computed<LoadState>(() => {
  if (collections.activeState === 'idle' || collections.activeState === 'loading') return 'loading';
  if (collections.activeState === 'error') return 'error';
  if (collections.cards.length === 0) return 'empty';
  return 'success';
});

const pendingCount = computed(() => collections.cards.filter((card) => card.pendingRelink).length);
const rowCount = computed(() => collections.cards.reduce((sum, card) => sum + card.items.length, 0));

/** 卡片索引：上移/下移要写「挪到第几位」，而那是卡的序号，不是行的序号 */
function indexOfCard(card: CollectionCard): number {
  return collections.cards.findIndex((row) => row.key === card.key);
}

const otherCollections = computed(() => collections.items.filter((row) => row.id !== collectionId.value));

async function open_(): Promise<void> {
  if (!collectionId.value) return;
  await collections.open(collectionId.value);
}

onMounted(open_);
watch(collectionId, open_);
onBeforeRouteLeave(() => {
  collections.close();
  return true;
});

function backToCollections(): void {
  void router.push({ name: 'collections' });
}

function sourceAlive(sourceId: string | null): boolean {
  if (!sourceId) return true;
  return sources.sources.some((source) => source.id === sourceId);
}

function onCardSelect(card: CollectionCard, origin?: HTMLElement): void {
  const blocked = navBlocker(card.nav, sourceAlive);
  if (blocked) {
    // 卡片照旧显示（这部片确实在单里），只是这一步不起播；起播让路给片库/详情页
    toast.info(card.pendingRelink ? `${blocked}（这条的起播线索还没接上本机文件）` : blocked);
    return;
  }
  beginSharedCover(origin);
  void router.push(routeOfNav(card.nav!));
}

function onCardLongPress(card: CollectionCard): void {
  activeCard.value = card;
  menuOpen.value = true;
}

function startNote(): Promise<void> {
  const card = activeCard.value;
  menuOpen.value = false;
  if (!card) return Promise.resolve();
  // 预填的是**卡片此刻说的话**（含折叠退回的那条备注），留空即清空
  draftNote.value = card.note ?? '';
  noteOpen.value = true;
  return Promise.resolve();
}

async function saveNote(): Promise<void> {
  const card = activeCard.value;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    await collections.setItemNote(collectionId.value, card.rep.id, draftNote.value.trim() || null);
    noteOpen.value = false;
    toast.success('已写备注');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function moveCardTo(direction: -1 | 1 | 'top'): Promise<void> {
  const card = activeCard.value;
  menuOpen.value = false;
  if (!card) return;
  const from = indexOfCard(card);
  if (from < 0) return;
  const target = direction === 'top' ? 0 : from + direction;
  if (target === from || target < 0 || target >= collections.cards.length) return;
  try {
    await collections.moveCard(card.key, target);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function moveTo(targetId: string, name: string): Promise<void> {
  const card = activeCard.value;
  moveToOpen.value = false;
  menuOpen.value = false;
  if (!card || busy.value) return;
  busy.value = true;
  try {
    // 整组一起搬：用户眼里的对象是一部作品，留几条孤儿行等于没移走
    for (const row of card.items) {
      await collections.moveItemToCollection(collectionId.value, row.id, targetId);
    }
    toast.success(`已移到「${name}」`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function removeCard(): Promise<void> {
  const card = activeCard.value;
  menuOpen.value = false;
  if (!card || busy.value) return;
  busy.value = true;
  const snapshots: CollectionItemSnapshot[] = [];
  try {
    for (const row of card.items) {
      const snapshot = await collections.removeItem(collectionId.value, row.id);
      if (snapshot) snapshots.push(snapshot);
    }
    if (snapshots.length === 0) return;
    toast.action(`已从片单移出「${card.title}」`, {
      label: '撤销',
      onClick: () => void restoreCard(snapshots),
    }, 'success');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function restoreCard(snapshots: CollectionItemSnapshot[]): Promise<void> {
  try {
    for (const snapshot of snapshots) {
      await collections.restoreItem(collectionId.value, snapshot);
    }
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}
</script>

<template>
  <main class="collection-page" data-route="collection-detail">
    <AppHeader :title="collections.activeCollection?.name ?? '片单'" back>
      <template #actions>
        <button class="collection-manage" type="button" @click="backToCollections">全部片单</button>
      </template>
    </AppHeader>

    <div class="collection-body" data-scroll="page">
      <StateView :state="viewState">
        <template #loading>
          <div class="collection-loading" role="status">
            <LoadingSpinner :size="24" />
            <span>正在整理片单…</span>
          </div>
        </template>

        <template #error>
          <ErrorState
            :error="collections.activeError ?? { code: 'E_DB', message: '片单读取失败', detail: null, retryable: true, httpStatus: null }"
            @retry="open_"
          />
        </template>

        <template #empty>
          <EmptyState
            variant="favorite"
            title="这张单还是空的"
            description="在详情页的「更多」里选「加入片单」，或在媒体库的本地作品行上点「收进片单」"
            action-text="去媒体库找片"
            @action="() => router.push('/library')"
          />
        </template>

        <p class="collection-note-top">
          共 {{ collections.cards.length }} 部作品 · {{ rowCount }} 条记录{{
            rowCount !== collections.cards.length ? '（跨源同作品已并成一张卡）' : ''
          }}
        </p>

        <p v-if="collections.activeCollection?.note" class="collection-note">
          {{ collections.activeCollection.note }}
        </p>

        <p v-if="pendingCount > 0" class="collection-pending">
          {{ pendingCount }} 部的起播线索还没接上本机文件
          <button type="button" class="collection-pending__link" @click="router.push('/settings/migration')">
            去重关联
          </button>
        </p>

        <div class="collection-grid">
          <CollectionWorkCard
            v-for="card in collections.cards"
            :key="card.key"
            :card="card"
            @select="onCardSelect"
            @longpress="onCardLongPress"
          />
        </div>

        <p class="collection-tip">长按一张卡可以改备注、调位置、换单或移出。</p>
      </StateView>
    </div>

    <BottomSheet v-model="menuOpen" :title="activeCard?.title ?? '操作'">
      <ul class="sheet-list">
        <li><button class="sheet-list__item" type="button" @click="onCardSelect(activeCard!); menuOpen = false">起播</button></li>
        <li><button class="sheet-list__item" type="button" @click="startNote">写备注</button></li>
        <li>
          <button
            class="sheet-list__item"
            type="button"
            :disabled="indexOfCard(activeCard!) <= 0"
            @click="moveCardTo(-1)"
          >
            上移
          </button>
        </li>
        <li>
          <button
            class="sheet-list__item"
            type="button"
            :disabled="indexOfCard(activeCard!) >= collections.cards.length - 1"
            @click="moveCardTo(1)"
          >
            下移
          </button>
        </li>
        <li><button class="sheet-list__item" type="button" @click="moveCardTo('top')">移到最前</button></li>
        <li>
          <button
            class="sheet-list__item"
            type="button"
            :disabled="otherCollections.length === 0"
            @click="menuOpen = false; moveToOpen = true"
          >
            移到其它片单
          </button>
        </li>
        <li>
          <button class="sheet-list__item sheet-list__item--danger" type="button" @click="removeCard">
            移出片单
          </button>
        </li>
      </ul>
    </BottomSheet>

    <BottomSheet v-model="noteOpen" :title="`备注 · ${activeCard?.title ?? ''}`">
      <textarea
        v-model="draftNote"
        class="collection-note-input"
        :maxlength="COLLECTION_ITEM_NOTE_MAX_LENGTH"
        placeholder="留空即清空"
        aria-label="条目备注"
      />
      <div class="collection-actions">
        <button class="btn btn--secondary btn--sm" type="button" @click="noteOpen = false">取消</button>
        <button class="btn btn--primary btn--sm" type="button" :disabled="busy" @click="saveNote">保存</button>
      </div>
    </BottomSheet>

    <BottomSheet v-model="moveToOpen" title="移到其它片单">
      <ul class="sheet-list">
        <li v-for="row in otherCollections" :key="row.id">
          <button class="sheet-list__item" type="button" :disabled="busy" @click="moveTo(row.id, row.name)">
            {{ row.name }}
            <span class="sheet-list__count">{{ collections.itemCounts[row.id] ?? 0 }} 个条目</span>
          </button>
        </li>
      </ul>
    </BottomSheet>
  </main>
</template>

<style scoped>
.collection-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background-color: var(--color-bg-base);
}

.collection-manage {
  min-width: 44px;
  height: 44px;
  padding: 0 var(--space-2);
  font: var(--text-label);
  color: var(--color-brand-text);
}

.collection-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 var(--layout-page-padding-x) calc(var(--space-6) + var(--safe-bottom));
}

.collection-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-8);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.collection-note-top {
  padding: var(--space-3) 0 var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.collection-note {
  margin: 0 0 var(--space-2);
  font: var(--text-body);
  color: var(--color-text-secondary);
}

.collection-pending {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--text-caption);
}

.collection-pending__link {
  min-height: 28px;
  padding: 0 var(--space-1);
  color: var(--color-brand-text);
  font: var(--text-caption);
  text-decoration: underline;
}

.collection-grid {
  display: grid;
  grid-template-columns: repeat(var(--layout-grid-columns), minmax(0, 1fr));
  column-gap: var(--layout-grid-gap);
  row-gap: var(--space-4);
}

.collection-tip {
  margin: var(--space-4) 0 0;
  font: var(--text-caption);
  color: var(--color-text-disabled);
}

.collection-note-input {
  min-height: 88px;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
  resize: vertical;
}

.collection-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.sheet-list {
  display: flex;
  flex-direction: column;
}

.sheet-list__item {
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

.sheet-list__item:disabled {
  color: var(--color-text-disabled);
}

.sheet-list__item--danger {
  color: var(--color-danger);
}

.sheet-list__count {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
