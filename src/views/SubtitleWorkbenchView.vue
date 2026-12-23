<script setup lang="ts">
/**
 * 字幕工作台（F03）
 *
 * 一条链：拿到一份字幕 → 修时间轴 → （可选）AI 翻译 → 存下来 / 导出去。
 * 页面只做编排，解码、清洗、身份、落盘、翻译都在服务层，所以这里的每条判断都有出处：
 *
 * 1. **译文按序号贴在源 cue 上，不另存一份时间轴**。平移与缩放是界面态，随时可改；
 *    把 `translateCues` 的结果当成新时间轴存起来，改一次偏移就会把译文钉在旧位置上——
 *    那是错位而不是没对齐，肉眼很难发现。
 * 2. **翻译送的是源字幕而不是修正后的字幕**：缓存键是内容指纹，指纹含时间码，
 *    用修正后的表去译会变成"挪 0.5 秒 = 重译整集"。
 * 3. **没配 provider 不发请求**（红线：不默认抓取未知网站），这一格在服务层已经钉死，
 *    页面只负责把那句话说清楚，不假装"没有字幕"。
 * 4. **Web 端只导出文件、不写本机目录**：`canSaveLocally()` false 时保存按钮给出原因，
 *    而不是点下去什么也没发生。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Ref } from 'vue';
import { useRoute } from 'vue-router';

import AppHeader from '@/components/layout/AppHeader.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import SubtitlePreview from '@/components/subtitle/SubtitlePreview.vue';
import { useSettingsStore } from '@/stores/settingsStore';
import { useToast } from '@/composables/useToast';
import { SUBTITLE_CHARSET_LABELS, SUBTITLE_PREFERENCE_CHARSETS } from '@/services/subtitlePrefsService';
import { SUBTITLE_LANG_NAMES, aiSubtitleService, peekTranslateCache, translateCues } from '@/services/aiSubtitleService';
import { listSidecarsForFile, listSidecarsForVideo } from '@/services/localSubtitleService';
import { searchOnlineSubtitles } from '@/services/subtitleProviderService';
import {
  canSaveLocally,
  deleteSaved,
  exportSubtitle,
  listSaved,
  loadFromLocalFile,
  loadFromOnlineHit,
  loadFromSidecar,
  saveTrack,
} from '@/services/subtitleWorkbenchService';
import { mergeBilingual, scaleCues, shiftCues } from '@/shared/subtitleCues';
import { formatRelativeTime } from '@/shared/time';
import { toErrorShape } from '@/shared/errors';
import type { LocalSubtitleCandidate } from '@/services/localSubtitleService';
import type { WorkbenchSource } from '@/services/subtitleWorkbenchService';
import type { OnlineSubtitleHit, SavedSubtitleTrack, SubtitleCueLike, TranslateProgress, WorkbenchProvider } from '@/types';
import type { SubtitleCharset } from '@/player/subtitleCodec';

const route = useRoute();
const settings = useSettingsStore();
const toast = useToast();

const source = ref<WorkbenchSource | null>(null);
const sourceNote = ref<string | null>(null);
/** 出口那一步（存/导）与"换编码被挡"的回话：是结果说明，不是加载错误，所以不用报错色 */
const notice = ref<string | null>(null);
/** 台账那一行删除的回话：跟着列表走，免得与上面按钮的回话同屏重复 */
const ledgerNote = ref<string | null>(null);
const loading = ref(false);
const searching = ref(false);

/** 台账上那一格的说法：与 `WorkbenchProvider` 同档，界面不自创新口径 */
const PROVIDER_LABELS: Record<WorkbenchProvider, string> = { local: '本机字幕', online: '字幕源', ai: 'AI 翻译' };

/** 时间轴修正（界面态，改了立刻反映到预览与导出） */
const shiftSec = ref(0);
const scale = ref(1);

/** 翻译产物：与 `source.cues` 逐位对位的正文，`null` = 这一份还没译过 */
const translatedTexts = ref<(string | null)[] | null>(null);
const targetLang = ref('en');
const translating = ref(false);
const translateNote = ref<string | null>(null);
const progress = ref<TranslateProgress | null>(null);
const cachedCount = ref(0);

const bilingual = ref(false);
const trackLang = ref('');
/** 用户没手动改过语言码时，翻译完成就用目标语言填上（免得导出一份 `und` 的文件） */
const langTouched = ref(false);

const saved = ref<SavedSubtitleTrack[]>([]);
const hits = ref<OnlineSubtitleHit[]>([]);
const searchNote = ref<string | null>(null);
const sidecars = ref<LocalSubtitleCandidate[]>([]);

const providerOpen = ref(false);
const searchOpen = ref(false);
const sidecarOpen = ref(false);
const charsetOpen = ref(false);
const providerUrlDraft = ref('');
const providerLangDraft = ref('');
const queryDraft = ref({ title: '', season: '', episode: '' });

let controller: AbortController | null = null;
let searchController: AbortController | null = null;
/** 手选的 `File` 留着：指定编码重读要它，不该让用户再选一次文件 */
let lastFile: File | null = null;
const fileInputRef = ref<HTMLInputElement | null>(null);

const canSave = computed(() => canSaveLocally());
const isTranslated = computed(() => translatedTexts.value !== null);
/** 修正后的源字幕：时间码与原文都出自这里，译文只能提供正文 */
const baseCues = computed<SubtitleCueLike[]>(() => shiftCues(scaleCues(source.value?.cues ?? [], scale.value), shiftSec.value));
/** 译文表与源表同长同序、时间码照抄源表，所以改完平移缩放译文自然跟着走 */
const translatedTable = computed<SubtitleCueLike[]>(() => {
  const texts = translatedTexts.value;
  if (!texts) return [];
  return baseCues.value.map((cue, index) => ({ startSec: cue.startSec, endSec: cue.endSec, text: texts[index] ?? '' }));
});
const activeCues = computed<SubtitleCueLike[]>(() => {
  if (translatedTable.value.length === 0) return baseCues.value;
  if (bilingual.value) return mergeBilingual(baseCues.value, translatedTable.value);
  /** 没译到的那几条沿用原文：单语视图里宁可看见源语言，也不留一行空白（双语那路交给 mergeBilingual 跳行） */
  return translatedTable.value.map((cue, index) => ({ ...cue, text: cue.text.trim() ? cue.text : baseCues.value[index].text }));
});
/** 与源不一致的条数 = 真正拿到译文的条数（模型没回的照原句，不算译文） */
const translatedCount = computed(() => (translatedTexts.value ?? []).filter((row) => !!row).length);
const dropNote = computed(() => {
  const dropped = source.value?.dropped;
  if (!dropped) return null;
  const parts: string[] = [];
  if (dropped.nonFinite) parts.push(`${dropped.nonFinite} 条时间码不合法`);
  if (dropped.inverted) parts.push(`${dropped.inverted} 条结束早于开始`);
  if (dropped.empty) parts.push(`${dropped.empty} 条正文是空的`);
  return parts.length ? `已丢弃 ${parts.join('、')}` : null;
});
const encodeNote = computed(() => {
  const src = source.value;
  if (!src) return null;
  const label = SUBTITLE_CHARSET_LABELS[src.charset] ?? src.charset;
  const bits = [`${src.format.toUpperCase()} · ${label}`];
  if (!src.confident) bits.push('编码没把握，可指定重试');
  if (src.styleLost) bits.push('ASS 样式还原不了，按纯文本降级');
  return bits.join(' · ');
});
const progressText = computed(() => {
  const p = progress.value;
  if (!p || p.totalChunks === 0) return null;
  return `${p.doneChunks + p.failedChunks}/${p.totalChunks} 块（其中 ${p.cachedChunks} 块来自本机缓存）`;
});
const langChips = computed(() => Object.entries(SUBTITLE_LANG_NAMES).map(([code, label]) => ({ code, label })));

onMounted(() => {
  void settings.load();
  void refreshLedger();
  queryDraft.value.title = String(route.query.title ?? '');
  queryDraft.value.season = String(route.query.season ?? '');
  queryDraft.value.episode = String(route.query.episode ?? '');
  const fileId = String(route.query.fileId ?? '');
  const rootId = String(route.query.rootId ?? '');
  if (fileId) void loadSidecars(fileId, rootId || null);
});

onBeforeUnmount(() => {
  controller?.abort();
  searchController?.abort();
  controller = null;
  searchController = null;
});

async function refreshLedger(): Promise<void> {
  saved.value = await listSaved().catch(() => []);
}

/** 换一份来源就是一次重来：上一份的译文与修正不能跟过来 */
function resetFor(next: WorkbenchSource): void {
  source.value = next;
  translatedTexts.value = null;
  translateNote.value = null;
  progress.value = null;
  cachedCount.value = 0;
  shiftSec.value = 0;
  scale.value = 1;
  bilingual.value = false;
  void peekCache(next.cues);
}

async function peekCache(cues: SubtitleCueLike[]): Promise<void> {
  const lang = targetLang.value.trim();
  if (!cues.length || !lang) {
    cachedCount.value = 0;
    return;
  }
  cachedCount.value = await peekTranslateCache(cues, lang).catch(() => 0);
}

async function runLoad(task: () => Promise<WorkbenchSource>): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  sourceNote.value = null;
  notice.value = null;
  try {
    const next = await task();
    resetFor(next);
    if (!langTouched.value) trackLang.value = defaultLangOf(next) || 'und';
  } catch (e) {
    sourceNote.value = toErrorShape(e).message;
  } finally {
    loading.value = false;
  }
}

/** 来源自己报的语言优先（侧车后缀、provider 字段），拿不到才留 `und` 让用户填 */
function defaultLangOf(src: WorkbenchSource): string {
  const hit = hits.value.find((row) => row.title === src.label);
  const fromSidecar = sidecars.value.find((row) => `sidecar:${row.fileId}` === src.sourceBindingKey);
  return (fromSidecar?.langHint ?? hit?.language ?? settings.player?.subtitle?.preferredLang ?? '').trim().toLowerCase();
}

async function onPickFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  lastFile = file;
  await runLoad(() => loadFromLocalFile(file));
  input.value = '';
}

/** 隐藏的 file input 不可聚焦，点的是这个按钮（口径同播放面板与接力包那两处） */
function openFile(): void {
  fileInputRef.value?.click();
}

/** 指定编码重读同一份内容：只换解码那一步，清洗与指纹照走 */
async function reloadWithCharset(charset: SubtitleCharset | null): Promise<void> {
  charsetOpen.value = false;
  const src = source.value;
  if (!src) return;
  if (lastFile === null && !src.sourceBindingKey?.startsWith('sidecar:')) {
    notice.value = '在线取回的字幕只按自动判定的编码读一次；要换编码，先把文件存到本机再导入';
    return;
  }
  const candidate = sidecars.value.find((row) => `sidecar:${row.fileId}` === src.sourceBindingKey);
  if (lastFile === null && !candidate) {
    notice.value = '这份侧车字幕已经不在那个目录里了，重新载入一次再改编码';
    return;
  }
  const file = lastFile;
  await runLoad(() => (file ? loadFromLocalFile(file, charset) : loadFromSidecar(candidate as LocalSubtitleCandidate, charset)));
}

function openSidecarPicker(): void {
  sidecarOpen.value = true;
}

/** 这一页有没有拿到片子身份去列过侧车：没有身份与"有身份但目录里没字幕"是两句话，不能合成一句 */
const sidecarScoped = ref(false);

async function loadSidecars(fileId: string, rootId?: string | null): Promise<void> {
  try {
    sidecars.value = rootId
      ? await listSidecarsForVideo(rootId, fileId)
      : await listSidecarsForFile(fileId);
    // 只在真列过一次之后才说"这个目录里没有"，取数失败有上面的报错说话
    sidecarScoped.value = true;
  } catch (e) {
    sourceNote.value = toErrorShape(e).message;
  }
}

async function pickSidecar(candidate: LocalSubtitleCandidate): Promise<void> {
  sidecarOpen.value = false;
  lastFile = null;
  await runLoad(() => loadFromSidecar(candidate));
}

function openProviderConfig(): void {
  providerUrlDraft.value = settings.subtitleProvider.baseUrl;
  providerLangDraft.value = settings.subtitleProvider.language ?? '';
  providerOpen.value = true;
}

/** 打开搜索弹层：没配地址时先把这句话放到界面上，而不是让用户点一次搜索才撞出来 */
function openSearch(): void {
  searchNote.value = settings.subtitleProvider.baseUrl.trim() ? null : '还没配置字幕源，点右上角「字幕源设置」填好地址后这里才会发起搜索';
  searchOpen.value = true;
}

/** 同一时刻只允许一轮搜索在飞：换关键词先断上一轮（口径同 F02 助手页） */
function beginSearch(): AbortSignal {
  searchController?.abort();
  searchController = new AbortController();
  return searchController.signal;
}

async function runSearch(): Promise<void> {
  const signal = beginSearch();
  searching.value = true;
  searchNote.value = null;
  try {
    const out = await searchOnlineSubtitles(
      {
        title: queryDraft.value.title,
        season: numOrNull(queryDraft.value.season),
        episode: numOrNull(queryDraft.value.episode),
      },
      { signal },
    );
    // 只有还在飞的那一轮才配写结果：被上一轮取消盖回来的空命中会把新结果擦掉
    if (searchController?.signal !== signal) return;
    hits.value = out.hits;
    searchNote.value = [out.message, out.dropped ? `另有 ${out.dropped} 条字段不全，没有列出` : null].filter(Boolean).join('；') || null;
  } finally {
    searching.value = false;
  }
}

function numOrNull(raw: string): number | null {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

async function pickHit(hit: OnlineSubtitleHit): Promise<void> {
  searchOpen.value = false;
  lastFile = null;
  await runLoad(() => loadFromOnlineHit(hit));
}

async function saveProviderConfig(): Promise<void> {
  try {
    await settings.updateSubtitleProvider({ baseUrl: providerUrlDraft.value, language: providerLangDraft.value.trim() || null });
    providerOpen.value = false;
    toast.success('已保存字幕源');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

function beginTurn(): AbortSignal {
  controller?.abort();
  controller = new AbortController();
  return controller.signal;
}

/**
 * 翻一份字幕。送的是**源 cue**（不含平移/缩放），回来按序号贴回修正后的表。
 * 取消不整轮作废：`translateCues` 已把成形的块写进本机缓存，再点一次从断点接上。
 */
async function runTranslate(): Promise<void> {
  const src = source.value;
  if (!src || translating.value) return;
  const signal = beginTurn();
  translating.value = true;
  translateNote.value = null;
  try {
    const out = await translateCues(src.cues, {
      targetLang: targetLang.value,
      signal,
      onProgress: (p) => {
        progress.value = { ...p };
      },
    });
    translatedTexts.value = out.cues.map((cue, index) => (cue.text === src.cues[index].text ? null : cue.text));
    translateNote.value = out.message;
    if (!langTouched.value) trackLang.value = out.targetLang;
    await peekCache(src.cues);
  } catch (e) {
    translateNote.value = toErrorShape(e).message;
  } finally {
    translating.value = false;
  }
}

function cancelTranslate(): void {
  controller?.abort();
  controller = null;
  translating.value = false;
}

/** 重译 = 只清这一份这一语言的缓存，别的作品不受影响 */
async function retranslate(): Promise<void> {
  const src = source.value;
  if (!src || translating.value) return;
  await aiSubtitleService.clearTranslationCache(src.cues, targetLang.value).catch(() => undefined);
  translatedTexts.value = null;
  progress.value = null;
  cachedCount.value = 0;
  await runTranslate();
}

/**
 * 出口那三条（存 / 导 / 删）共用的收口：把结果说在界面上，异常也变成一句话而不是静默。
 * `into` 决定这句话落在哪一块——删除的回话要跟着台账走，不能出现在上面那卡的按钮旁。
 */
async function exitStep(task: () => Promise<{ message: string }>, into: Ref<string | null>): Promise<void> {
  into.value = null;
  try {
    const out = await task();
    into.value = out.message;
  } catch (e) {
    into.value = toErrorShape(e).message;
  }
}

async function doSave(): Promise<void> {
  const src = source.value;
  if (!src) return;
  await exitStep(
    () =>
      saveTrack({
        cues: activeCues.value,
        language: trackLang.value,
        targetLang: isTranslated.value ? targetLang.value : null,
        label: src.label,
        workKey: String(route.query.workKey ?? ''),
        episodeNumber: numOrNull(String(route.query.episode ?? '')),
        provider: isTranslated.value ? 'ai' : src.provider,
        revision: src.revision ?? 1,
      }),
    notice,
  );
  translateNote.value = null;
  await refreshLedger();
}

async function doExport(format: 'srt' | 'vtt'): Promise<void> {
  const src = source.value;
  if (!src) return;
  await exitStep(() => exportSubtitle(activeCues.value, { language: trackLang.value, label: src.label, format }), notice);
}

async function removeSaved(row: SavedSubtitleTrack): Promise<void> {
  await exitStep(() => deleteSaved(row.contentHash, row.language), ledgerNote);
  await refreshLedger();
}

function setLang(code: string): void {
  targetLang.value = code;
  langTouched.value = false;
  void peekCache(source.value?.cues ?? []);
}
</script>

<template>
  <main class="wb-page" data-route="subtitle-workbench">
    <AppHeader title="字幕工作台" back>
      <template #actions>
        <button class="wb-head-btn" type="button" data-test="open-provider" @click="openProviderConfig">字幕源设置</button>
      </template>
    </AppHeader>

    <div class="wb-body" data-scroll="page">
      <section class="wb-card">
        <h2 class="wb-card__title"><span class="wb-card__no">1</span>先有一份字幕</h2>
        <div class="wb-row wb-row--entry">
          <button class="btn btn--primary btn--md" type="button" data-test="open-search" @click="openSearch">搜在线字幕</button>
          <button class="btn btn--secondary btn--md" type="button" data-test="open-sidecars" @click="openSidecarPicker">同目录字幕</button>
          <button class="btn btn--secondary btn--md" type="button" data-test="pick-file-btn" @click="openFile">选本机文件</button>
          <input ref="fileInputRef" class="wb-file-input" type="file" accept=".srt,.ass,.ssa,.vtt" data-test="pick-file" @change="onPickFile" />
        </div>
        <p v-if="sourceNote" class="wb-note wb-note--danger" data-test="source-note">{{ sourceNote }}</p>
        <p v-if="loading" class="wb-note">读取中…</p>
        <p v-if="!source && !loading" class="wb-flow">
          有字幕之后，下面四步会依次展开：修时间轴 → AI 翻译 → 看内容 → 存盘导出。
        </p>
      </section>

      <section v-if="source" class="wb-card">
        <h2 class="wb-card__title"><span class="wb-card__no">2</span>修时间轴</h2>
        <div class="wb-row">
          <button class="wb-step" type="button" data-test="shift-minus-1" @click="shiftSec -= 1">−1s</button>
          <button class="wb-step" type="button" data-test="shift-minus-01" @click="shiftSec -= 0.1">−0.1s</button>
          <input v-model.number="shiftSec" class="wb-input wb-input--narrow" type="number" step="0.1" data-test="shift-input" />
          <button class="wb-step" type="button" data-test="shift-plus-01" @click="shiftSec += 0.1">+0.1s</button>
          <button class="wb-step" type="button" data-test="shift-plus-1" @click="shiftSec += 1">+1s</button>
          <span class="wb-note" data-test="shift-readout">平移 {{ shiftSec.toFixed(1) }}s</span>
        </div>
        <div class="wb-row">
          <span class="wb-note">帧率换算</span>
          <button class="wb-step" type="button" data-test="scale-raw" :class="{ 'wb-step--on': scale === 1 }" @click="scale = 1">原样</button>
          <button class="wb-step" type="button" data-test="scale-23976" :class="{ 'wb-step--on': scale === 0.959 }" @click="scale = 0.959">23.976→25</button>
          <button class="wb-step" type="button" data-test="scale-25" :class="{ 'wb-step--on': scale === 1.0427 }" @click="scale = 1.0427">25→23.976</button>
          <button class="wb-step" type="button" data-test="charset-open" @click="charsetOpen = true">指定编码</button>
        </div>
        <p class="wb-note" data-test="cue-count">
          共 {{ activeCues.length }} 条<span v-if="dropNote"> · {{ dropNote }}</span>
        </p>
        <p v-if="encodeNote" class="wb-note" data-test="encode-note">{{ encodeNote }}</p>
      </section>

      <section v-if="source" class="wb-card">
        <h2 class="wb-card__title"><span class="wb-card__no">3</span>AI 翻译成目标语言</h2>
        <div class="wb-row">
          <button
            v-for="chip in langChips"
            :key="chip.code"
            class="wb-chip"
            :class="{ 'wb-chip--on': targetLang === chip.code }"
            type="button"
            @click="setLang(chip.code)"
          >
            {{ chip.label }}
          </button>
          <input v-model="targetLang" class="wb-input wb-input--narrow" type="text" autocomplete="off" placeholder="语言码" />
        </div>
        <div class="wb-row">
          <button class="btn btn--primary btn--md" type="button" data-test="translate" :disabled="translating" @click="runTranslate">
            {{ translating ? '翻译中…' : cachedCount > 0 ? '继续翻译' : '开始翻译' }}
          </button>
          <button v-if="translating" class="btn btn--secondary btn--md" type="button" data-test="cancel-translate" @click="cancelTranslate">取消</button>
          <button class="btn btn--secondary btn--md" type="button" data-test="retranslate" :disabled="translating" @click="retranslate">重译</button>
        </div>
        <p v-if="progressText" class="wb-note">{{ progressText }}</p>
        <p v-if="cachedCount > 0 && !translating" class="wb-note">本机已有 {{ cachedCount }} 条译文，这次只补没译的。</p>
        <p v-if="translateNote" class="wb-note" data-test="translate-note">{{ translateNote }}</p>
        <div v-if="isTranslated" class="wb-row" data-test="bilingual-row">
          <span class="wb-note">已译出 {{ translatedCount }} 条，其余沿用原文</span>
          <ToggleSwitch
            :model-value="bilingual"
            label="双语并列"
            data-test="bilingual"
            @update:model-value="bilingual = $event"
          />
        </div>
      </section>

      <section v-if="source" class="wb-card">
        <h2 class="wb-card__title"><span class="wb-card__no">4</span>看内容</h2>
        <SubtitlePreview :cues="activeCues" />
      </section>

      <section v-if="source" class="wb-card">
        <h2 class="wb-card__title"><span class="wb-card__no">5</span>存下来 / 导出去</h2>
        <label class="wb-row">
          <span class="wb-note">语言码（写进文件名与台账）</span>
          <input v-model="trackLang" class="wb-input wb-input--narrow" type="text" autocomplete="off" data-test="track-lang" @input="langTouched = true" />
        </label>
        <div class="wb-row">
          <button class="btn btn--primary btn--md" type="button" data-test="save" :disabled="!canSave" @click="doSave">存到本机</button>
          <button class="btn btn--secondary btn--md" type="button" data-test="export-srt" @click="doExport('srt')">导出 .srt</button>
          <button class="btn btn--secondary btn--md" type="button" data-test="export-vtt" @click="doExport('vtt')">导出 .vtt</button>
        </div>
        <p v-if="notice" class="wb-note" data-test="notice">{{ notice }}</p>
        <p class="wb-note">
          {{
            canSave
              ? '存下来的是修正与翻译之后的成品，放在应用私有目录，不进备份也不上传。'
              : '这台机器没有可写的本机字幕目录（Web 端只能导出文件），导出那两条照常可用。'
          }}
        </p>
        <p v-if="isTranslated" class="wb-note">
          要挂在播放器上看：播放面板「导入本地字幕」选这个文件即可（工作台不直接改播放器的轨列表）。
        </p>
      </section>

      <section v-if="saved.length" class="wb-card">
        <h2 class="wb-card__title">本机存过的字幕</h2>
        <p v-if="ledgerNote" class="wb-note" data-test="ledger-notice">{{ ledgerNote }}</p>
        <ul class="wb-list">
          <li v-for="row in saved" :key="`${row.contentHash}-${row.language}`" class="wb-list__item" data-test="ledger-row">
            <span class="wb-list__label">{{ row.label }}</span>
            <span class="wb-list__meta">
              {{ row.language }}<template v-if="row.targetLang">→{{ row.targetLang }}</template> · {{ row.cueCount }} 条 ·
              {{ PROVIDER_LABELS[row.provider] }} · {{ formatRelativeTime(row.updatedAt) }}
            </span>
            <button class="wb-list__del" type="button" data-test="ledger-delete" @click="removeSaved(row)">删除</button>
          </li>
        </ul>
      </section>
    </div>

    <BottomSheet v-model="providerOpen" title="在线字幕源">
      <div class="wb-sheet">
        <label class="wb-sheet__row">
          <ToggleSwitch
            :model-value="settings.subtitleProvider.enabled"
            label="启用字幕源"
            @update:model-value="settings.updateSubtitleProvider({ enabled: $event })"
          />
          <span>关掉后搜索那一步一个请求都不发，配置留着</span>
        </label>
        <label class="wb-sheet__field">
          <span>接口地址</span>
          <input v-model="providerUrlDraft" class="wb-input" type="url" autocomplete="off" data-test="provider-url" placeholder="https://subs.example.com/api" />
          <small>GET，查询串用 <code>t</code>／<code>s</code>／<code>e</code>／<code>lang</code>；返回字幕条目数组。只用 http(s)，这里不存任何凭据</small>
        </label>
        <label class="wb-sheet__field">
          <span>默认语言码</span>
          <input v-model="providerLangDraft" class="wb-input" type="text" autocomplete="off" placeholder="zh" />
          <small>留空则用播放器字幕首选语言</small>
        </label>
        <button class="btn btn--primary btn--md" type="button" data-test="provider-save" @click="saveProviderConfig">保存</button>
      </div>
    </BottomSheet>

    <BottomSheet v-model="searchOpen" title="搜在线字幕">
      <div class="wb-sheet">
        <label class="wb-sheet__field">
          <span>片名</span>
          <input v-model="queryDraft.title" class="wb-input" type="text" autocomplete="off" data-test="query-title" />
        </label>
        <div class="wb-row">
          <label class="wb-sheet__field">
            <span>季</span>
            <input v-model="queryDraft.season" class="wb-input wb-input--narrow" type="number" data-test="query-season" />
          </label>
          <label class="wb-sheet__field">
            <span>集</span>
            <input v-model="queryDraft.episode" class="wb-input wb-input--narrow" type="number" data-test="query-episode" />
          </label>
        </div>
        <button class="btn btn--primary btn--md" type="button" data-test="run-search" :disabled="searching" @click="runSearch">
          {{ searching ? '搜索中…' : '搜索' }}
        </button>
        <p v-if="searchNote" class="wb-note" data-test="search-note">{{ searchNote }}</p>
        <ul class="wb-list">
          <li v-for="hit in hits" :key="hit.refId" class="wb-list__item">
            <span class="wb-list__label">{{ hit.title }}</span>
            <span class="wb-list__meta">
              <template v-if="hit.season !== null">S{{ hit.season }}</template>
              <template v-if="hit.episode !== null">E{{ hit.episode }}</template> · {{ hit.language }} · {{ hit.format.toUpperCase() }}
              <template v-if="hit.note"> · {{ hit.note }}</template>
            </span>
            <button class="wb-list__del" type="button" data-test="hit-load" @click="pickHit(hit)">取回</button>
          </li>
        </ul>
      </div>
    </BottomSheet>

    <BottomSheet v-model="sidecarOpen" title="同目录字幕">
      <div class="wb-sheet">
        <p v-if="!sidecars.length && !sidecarScoped" class="wb-note" data-test="sidecar-empty">
          这一页没有从片库带片子进来（带 <code>?fileId=</code> 即可，归属目录由本机索引反查），所以列不出同目录字幕。手边有字幕文件用「选本机文件」即可。
        </p>
        <p v-else-if="!sidecars.length" class="wb-note" data-test="sidecar-scoped-empty">
          这部片所在的目录里没有配得上的字幕（只认与视频同名或带语言后缀的 <code>.srt</code> / <code>.ass</code> / <code>.ssa</code> / <code>.vtt</code>）。
        </p>
        <ul class="wb-list">
          <li v-for="row in sidecars" :key="row.fileId" class="wb-list__item">
            <span class="wb-list__label">{{ row.name }}</span>
            <span class="wb-list__meta">{{ row.format.toUpperCase() }}<template v-if="row.langHint"> · {{ row.langHint }}</template></span>
            <button class="wb-list__del" type="button" data-test="sidecar-load" @click="pickSidecar(row)">载入</button>
          </li>
        </ul>
      </div>
    </BottomSheet>

    <BottomSheet v-model="charsetOpen" title="指定编码重读">
      <div class="wb-sheet">
        <p class="wb-note">同一份内容按指定编码再解一次，清洗与条数照旧。</p>
        <button v-for="code in SUBTITLE_PREFERENCE_CHARSETS" :key="code" class="wb-sheet__option" type="button" data-test="charset-option" @click="reloadWithCharset(code)">
          {{ SUBTITLE_CHARSET_LABELS[code] }}
        </button>
        <button class="wb-sheet__option" type="button" @click="reloadWithCharset(null)">按自动判定</button>
      </div>
    </BottomSheet>
  </main>
</template>

<style scoped>
.wb-page {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--color-bg-base);
}

.wb-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
}

.wb-head-btn {
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-elevated);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.wb-head-btn:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.wb-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
}

.wb-card__title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  font: var(--text-title-3);
  letter-spacing: var(--letter-spacing-tight);
  color: var(--color-text-primary);
}

.wb-card__no {
  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-full);
  background: var(--color-brand-soft);
  font: var(--font-weight-semibold) var(--font-size-11) / 1 var(--font-family-number);
  color: var(--color-accent);
}

.wb-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
}

/* 三条入口等宽一排：宽度不够时 `btn--md` 的默认内边距会把第三条挤到下一行落单 */
.wb-row--entry {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-2);
}

.wb-row--entry .btn {
  padding: 0 var(--space-2);
  font-size: var(--font-size-14);
}

.wb-note {
  margin: 0;
  font-size: var(--font-size-12);
  line-height: 1.55;
  color: var(--color-text-tertiary);
}

.wb-note--danger {
  padding: var(--space-3);
  border-left: 3px solid var(--color-danger);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: var(--color-danger-soft);
  color: var(--color-danger);
}

.wb-flow {
  margin: 0;
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-divider);
  font-size: var(--font-size-12);
  line-height: 1.6;
  color: var(--color-text-tertiary);
}

.wb-input {
  min-height: 44px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-body);
  color: var(--color-text-primary);
}

.wb-input--narrow {
  width: 88px;
}

.wb-input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.wb-step,
.wb-chip {
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.wb-step:active,
.wb-chip:active {
  transform: scale(0.97);
}

.wb-step:focus-visible,
.wb-chip:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.wb-step--on,
.wb-chip--on {
  border-color: var(--color-accent);
  background: var(--color-brand-soft);
  color: var(--color-accent);
  font-weight: var(--font-weight-medium);
}

.wb-file-input {
  display: none;
}

.wb-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}

.wb-list__item {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px var(--space-3);
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--color-divider);
}

.wb-list__item:last-child {
  padding-bottom: 0;
  border-bottom: none;
}

.wb-list__label {
  font: var(--text-label);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wb-list__meta {
  grid-column: 1;
  font-size: var(--font-size-11);
  line-height: 1.45;
  color: var(--color-text-tertiary);
}

.wb-list__del {
  grid-column: 2;
  grid-row: 1 / span 2;
  align-self: center;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: transparent;
  font-size: var(--font-size-12);
  color: var(--color-text-secondary);
}

.wb-list__del:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.wb-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: var(--space-4);
}

.wb-sheet__row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-12);
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.wb-sheet__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.wb-sheet__field small {
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

.wb-sheet__option {
  min-height: 44px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  font: var(--text-label);
  color: var(--color-text-primary);
  text-align: left;
}

.wb-sheet__option:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}
</style>
