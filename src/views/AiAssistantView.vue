<script setup lang="ts">
/**
 * AI 观影助手（F02）
 *
 * 一页闭环：问一句 → 本机搜 → 看结果。这个页面**不会自动播放也不会自动下载**，
 * 点海报只进详情页，所以整页没有「确认执行」按钮——AI 递过来的永远只是一个关键词，
 * 剩下的事由用户在既有的详情页里做（F02 的验收里那句「AI 只返回结构化意图」就是这么落的）。
 *
 * 三条口径：
 * 1. **顶部一行永远说真话**：这一轮走的是 AI 还是本地规则、没走的原因是什么，由组件念，
 *    页面不粉饰成「AI 帮你找到了」。
 * 2. **硬条件在本机再过一遍**：`libraryService.search` 的结果按年份/类型档过滤，
 *    AI 报的年份与规则读的年份不一致时，界面上的药丸用的是本机那份。
 * 3. **Key 只在配置弹层里出现一次**：读出来是「已保存 / 未保存」这个布尔，不是明文；
 *    它写进 KV 且不在备份白名单，换机需重填（弹层里如实写着）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import AppHeader from '@/components/layout/AppHeader.vue';
import AssistantResultList from '@/components/ai/AssistantResultList.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUiStore } from '@/stores/uiStore';
import { useToast } from '@/composables/useToast';
import { readStatus, setApiKey } from '@/services/aiClientService';
import { aiAssistantService, matchHardFilters } from '@/services/aiAssistantService';
import { libraryService } from '@/services/libraryService';
import { toErrorShape } from '@/shared/errors';
import { formatRelativeTime } from '@/shared/time';
import { AI_ASSISTANT_PAGE_SIZE } from '@/shared/constants';
import type { AppErrorShape, AssistantAnswer, AssistantTurn, MediaItem } from '@/types';

const router = useRouter();
const settings = useSettingsStore();
const ui = useUiStore();
const toast = useToast();

const question = ref('');
const answering = ref(false);
const searching = ref(false);
const answer = ref<AssistantAnswer | null>(null);
const items = ref<MediaItem[]>([]);
const searchError = ref<AppErrorShape | null>(null);

const configOpen = ref(false);
const baseUrlDraft = ref('');
const modelDraft = ref('');
const keyDraft = ref('');
const hasKey = ref(false);
const saving = ref(false);
const turns = ref<AssistantTurn[]>([]);

/** 同一时刻只允许一轮在飞：换问题先断上一轮，免得旧结果盖到新结果上面 */
let controller: AbortController | null = null;

const canAsk = computed(() => question.value.trim().length > 0 && !answering.value);
const aiEnabled = computed(() => settings.ai.enabled);

onMounted(() => {
  void settings.load();
  void refreshTurns();
  void readStatus().then((status) => {
    hasKey.value = status.hasKey;
  });
});

onBeforeUnmount(() => {
  controller?.abort();
  controller = null;
});

async function refreshTurns(): Promise<void> {
  turns.value = (await aiAssistantService.listTurns()).reverse();
}

function openConfig(): void {
  baseUrlDraft.value = settings.ai.baseUrl;
  modelDraft.value = settings.ai.model;
  keyDraft.value = '';
  configOpen.value = true;
}

/**
 * 保存端点与 Key。
 *
 * Key 输入框留空 = **不动**已存的那一份，清空要显式点「清除已存的 Key」——
 * 否则用户只是改个模型名，就会把密钥悄悄抹掉，下一次问话莫名退回规则路径。
 */
async function saveConfig(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await settings.updateAi({ enabled: aiEnabled.value, baseUrl: baseUrlDraft.value, model: modelDraft.value });
    if (keyDraft.value.trim().length > 0) {
      await setApiKey(keyDraft.value);
      keyDraft.value = '';
    }
    hasKey.value = (await readStatus()).hasKey;
    configOpen.value = false;
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    saving.value = false;
  }
}

async function clearKey(): Promise<void> {
  const ok = await ui.confirm({ title: '清除已保存的 API Key？', message: '清除后助手只走本地规则解析，需要重新填一次 Key 才能用上 AI。', danger: true });
  if (!ok) return;
  await setApiKey('');
  hasKey.value = false;
  keyDraft.value = '';
}

/** 起一轮新工作：先断上一轮，返回这一轮的取消信号（同一时刻只允许一轮在飞） */
function beginTurn(): AbortSignal {
  controller?.abort();
  controller = new AbortController();
  return controller.signal;
}

/**
 * 一轮问话：先拿意图，`search` 动作再由本机发搜索。
 * 取消（离开页面 / 新问题盖上来）时不把界面留在转圈上：`answering` 与 `searching` 各自收尾。
 */
async function ask(localOnly = false): Promise<void> {
  if (question.value.trim().length === 0) return;
  const signal = beginTurn();
  answering.value = true;
  searchError.value = null;
  items.value = [];
  try {
    const result = await aiAssistantService.ask(question.value, { signal, localOnly });
    if (signal.aborted) return;
    answer.value = result;
    await refreshTurns();
    if (result.action.type === 'search') await runSearch(result, signal);
  } finally {
    answering.value = false;
  }
}

async function runSearch(result: AssistantAnswer, signal: AbortSignal): Promise<void> {
  if (result.action.type !== 'search') return;
  searching.value = true;
  searchError.value = null;
  try {
    const searched = await libraryService.search({ keyword: result.action.query, pageSize: AI_ASSISTANT_PAGE_SIZE, signal });
    items.value = searched.items.filter((item) => matchHardFilters(item, result.filters));
  } catch (e) {
    if (signal.aborted) items.value = [];
    else searchError.value = toErrorShape(e);
  } finally {
    searching.value = false;
  }
}

/** 空态/错误态的「再来一次」：沿用当前答案的意图与硬条件，换一个新信号 */
async function retrySearch(): Promise<void> {
  if (!answer.value) return;
  await runSearch(answer.value, beginTurn());
}

/** 推荐片名点下去：把片名当新关键词再走一遍本机搜索（仍不自动播放） */
async function searchTitle(title: string): Promise<void> {
  if (title.trim().length === 0) return;
  question.value = title;
  const signal = beginTurn();
  const picked: AssistantAnswer = {
    action: { type: 'search', query: title, reason: null, year: null, yearAfter: null, kind: null },
    via: 'rules',
    note: '直接按这个片名搜本机各源',
    filters: { year: null, yearAfter: null, kind: null },
  };
  answer.value = picked;
  await runSearch(picked, signal);
}

function open(item: MediaItem): void {
  void router.push(`/detail/${encodeURIComponent(item.id)}`);
}

async function clearHistory(): Promise<void> {
  const ok = await ui.confirm({ title: '清空对话记录？', message: '只清本机存的问答摘要，端点与 Key 设置不动。' });
  if (!ok) return;
  await aiAssistantService.clearTurns();
  await refreshTurns();
}
</script>

<template>
  <main class="ai-page" data-route="ai-assistant">
    <AppHeader title="AI 观影助手" back>
      <template #actions>
        <button class="ai-config-btn" type="button" @click="openConfig">端点设置</button>
      </template>
    </AppHeader>

    <div class="ai-body" data-scroll="page">
      <div class="ai-ask card">
        <textarea
          v-model="question"
          class="ai-input"
          rows="3"
          placeholder="用大白话说想找什么"
          @keydown.ctrl.enter.prevent="ask()"
          @keydown.meta.enter.prevent="ask()"
        />
        <div class="ai-ask__foot">
          <span class="ai-ask__tip">Ctrl + Enter 直接问</span>
          <div class="ai-ask__actions">
            <button class="btn btn--secondary btn--md" type="button" :disabled="!canAsk" @click="ask(true)">
              只用本地规则
            </button>
            <button class="btn btn--primary btn--md" type="button" :disabled="!canAsk" @click="ask()">
              {{ answering ? '解析中…' : '问一问' }}
            </button>
          </div>
        </div>
      </div>

      <AssistantResultList
        :answer="answer"
        :items="items"
        :searching="searching"
        :search-error="searchError"
        @open="open"
        @search-title="searchTitle"
        @retry="retrySearch"
      />

      <section v-if="turns.length" class="ai-turns">
        <div class="ai-turns__head">
          <h2 class="ai-turns__title">最近的问答</h2>
          <button class="ai-turns__clear" type="button" @click="clearHistory">清空</button>
        </div>
        <ul class="ai-turns__list">
          <li v-for="(turn, index) in turns" :key="`${turn.at}-${index}`" class="ai-turns__item">
            <span class="ai-turns__time">{{ formatRelativeTime(turn.at) }}</span>
            <span class="ai-turns__q">{{ turn.question }}</span>
            <span class="ai-turns__s">{{ turn.summary }}</span>
          </li>
        </ul>
      </section>
    </div>

    <BottomSheet v-model="configOpen" title="AI 端点">
      <div class="ai-config">
        <label class="ai-config__row">
          <ToggleSwitch :model-value="aiEnabled" label="启用 AI 解析" @update:model-value="settings.updateAi({ enabled: $event })" />
          <span>关掉后一个请求都不发，助手只做本地规则解析</span>
        </label>

        <label class="ai-config__field">
          <span>接口基址</span>
          <input v-model="baseUrlDraft" class="ai-config__input" type="url" inputmode="url" autocomplete="off" placeholder="https://api.example.com/v1" />
          <small>填到 <code>/v1</code> 即可，OpenAI 兼容格式；只用 http(s)</small>
        </label>

        <label class="ai-config__field">
          <span>模型名</span>
          <input v-model="modelDraft" class="ai-config__input" type="text" autocomplete="off" placeholder="gpt-4o-mini" />
        </label>

        <label class="ai-config__field">
          <span>API Key</span>
          <input
            v-model="keyDraft"
            class="ai-config__input"
            type="password"
            autocomplete="off"
            :placeholder="hasKey ? '已保存（留空即不改动）' : '粘贴你的 Key'"
          />
          <small>
            {{ hasKey ? '已在本机保存。' : '尚未保存。' }}
            只写进本机安全存储：不进备份、不进日志、不进请求 URL；换机需要重新填一次。
          </small>
          <button v-if="hasKey" class="ai-config__clear" type="button" @click="clearKey">清除已存的 Key</button>
        </label>

        <button class="btn btn--primary btn--md" type="button" :disabled="saving" @click="saveConfig">
          {{ saving ? '保存中…' : '保存' }}
        </button>
      </div>
    </BottomSheet>
  </main>
</template>

<style scoped>
.ai-page {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--color-bg-base);
}

.ai-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
}

.ai-config-btn {
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-elevated);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.ai-config-btn:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.ai-ask {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
}

.ai-input {
  width: 100%;
  min-height: 84px;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-body);
  line-height: 1.55;
  color: var(--color-text-primary);
  resize: vertical;
}

.ai-input::placeholder {
  color: var(--color-text-tertiary);
}

.ai-input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.ai-ask__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.ai-ask__tip {
  font-size: var(--font-size-11);
  color: var(--color-text-tertiary);
}

.ai-ask__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.ai-turns {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.ai-turns__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.ai-turns__title {
  margin: 0;
  font: var(--text-label-strong);
  letter-spacing: 0.02em;
  text-transform: none;
  color: var(--color-text-secondary);
}

.ai-turns__clear {
  min-height: 36px;
  padding: 0 var(--space-2);
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  font-size: var(--font-size-12);
  color: var(--color-text-tertiary);
}

.ai-turns__clear:hover {
  color: var(--color-danger);
}

.ai-turns__clear:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.ai-turns__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
  list-style: none;
}

.ai-turns__item {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px var(--space-2);
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
}

.ai-turns__time {
  grid-row: 1 / span 2;
  align-self: start;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-tertiary);
}

.ai-turns__q {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--font-weight-medium);
  color: var(--color-text-primary);
}

.ai-turns__s {
  grid-column: 2;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-tertiary);
}

.ai-config {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: var(--space-4);
}

.ai-config__row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-12);
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.ai-config__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.ai-config__input {
  min-height: 44px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-body);
  color: var(--color-text-primary);
}

.ai-config__input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.ai-config__field small {
  font-size: var(--font-size-10);
  line-height: 1.4;
  color: var(--color-text-tertiary);
}

.ai-config__clear {
  align-self: flex-start;
  min-height: 36px;
  padding: 0 var(--space-2);
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  font-size: var(--font-size-12);
  color: var(--color-danger);
}

.ai-config__clear:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}
</style>
