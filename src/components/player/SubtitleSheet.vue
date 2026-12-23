<script setup lang="ts">
/**
 * 字幕面板（AC-44 / AC-45 / MD-04 批次 D）
 *
 * - 轨道列表（关闭 / 远程 / 已下载 / 本地 / 侧车），当前项打勾；解析过的轨标出识别到的编码
 * - 加载失败的轨道标「不可用」（disabled 文字色 + 14px，点击给出说明）（AC-46）
 * - 本地字幕文件选择（Android 走系统选择器）：`.srt/.ass/.ssa/.vtt`，`.sub` 位图字幕明说不支持
 * - **当前字幕修正**：编码手选（答得出「自动判定 / 你指定的 / 未能确认」）+ 该轨独立偏移
 * - **双语副轨**（X11）：从已挂载的轨里再选一条钉在画面顶部，候选排除主轨本身；这条不提供修正入口
 * - **字幕工作台存档**（F03）：把工作台存进本机字幕目录的那些条挂上当前播放，走的是与
 *   「选择本地字幕文件」完全同一条通道（同一条 `local-file` 事件 → `SubtitleManager.addLocal`）
 * - 字幕样式：字号（小/中/大）、颜色（白/黄）、背景（半透明黑/无）
 * - 全局时间偏移 −5s ~ +5s（步进 0.5s），单条 −60s ~ +60s（外挂字幕常见整片差几十秒）
 */
import { computed, ref, watch } from 'vue';

import type { SavedSubtitleTrack, SubtitleSettings, SubtitleTrack } from '@/types';
import type { SubtitleCharset } from '@/player/subtitleCodec';
import type { AssDocument } from '@/player/assTypes';

import { toErrorShape } from '@/shared/errors';
import { subtitleWorkbenchService } from '@/services/subtitleWorkbenchService';

import {
  SUBTITLE_CHARSET_LABELS,
  SUBTITLE_OFFSET_LIMIT_SEC,
  availableCharsets,
} from '@/services/subtitlePrefsService';

import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import UiSlider from '@/components/ui/UiSlider.vue';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    tracks: SubtitleTrack[];
    activeId: string | null;
    /** 双语副轨（X11）：`null` = 未启用；副轨只能是与主轨不同的一条 */
    secondaryId?: string | null;
    settings: SubtitleSettings;
    /** 加载失败的轨道 id（AC-46，由 SubtitleManager.failedTrackIds 经 Store 传入） */
    failedIds?: string[];
    /**
     * 激活轨的 ASS 结构化文档（MD-04 / 决策 Y4）；纯文本轨为 `null`。
     * 只用来把「样式未还原」那句话收窄到真正降级挂载的那条——结构化渲染接管后它已不成立。
     */
    assDoc?: AssDocument | null;
    /**
     * 一键挂载之外的另一件事：把「现在放的这部」带进字幕工作台。
     * 只有本地点播（locator 认出了具体文件）才给 `localFileId`，其余入口留空 = 不显示这条链接。
     */
    localFileId?: string | null;
    localWorkKey?: string | null;
    localTitle?: string;
    localEpisode?: number | null;
  }>(),
  { failedIds: () => [], assDoc: null, secondaryId: null, localFileId: null, localWorkKey: null, localTitle: '', localEpisode: null },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'select', id: string | null): void;
  /** 双语副轨（X11）：`null` = 关闭副轨 */
  (e: 'select-secondary', id: string | null): void;
  (e: 'retry', id: string): void;
  (e: 'local-file', file: File, charset: SubtitleCharset | null): void;
  (e: 'update-settings', patch: Partial<SubtitleSettings>): void;
  /** 某条字幕的编码档（`null` = 回到自动探测） */
  (e: 'charset', id: string, charset: SubtitleCharset | null): void;
  /** 其余字幕条也按当前手选编码处理（决策 U3 的批量档） */
  (e: 'charset-others', charset: SubtitleCharset): void;
  /** 某条字幕的独立偏移（`null` = 跟随全局） */
  (e: 'track-offset', id: string, offsetSec: number | null): void;
}>();

const fileInputRef = ref<HTMLInputElement | null>(null);
/** 手动外挂文件的编码档（文件还没挂上，所以是本组件的临时状态，`null` = 自动） */
const pendingCharset = ref<SubtitleCharset | null>(null);

/* ---------------- F03：字幕工作台存档的一键挂载 ---------------- */

/** 面板里最多列几条：台账上限 100 条，全铺开没人看完，剩下的由界面上那句话指向工作台 */
const ARCHIVE_LIMIT = 8;

const archive = ref<SavedSubtitleTrack[]>([]);
const archiveTruncated = ref(false);
const archiveNote = ref<string | null>(null);
const mountingKey = ref<string | null>(null);
/**
 * 这台设备有没有「本机字幕目录」。Web 端台账里的行没有 `fileName`，挂不上，
 * 所以整块不出现——给一个点了只会报错的入口，比没有入口更糟。
 */
const archiveAvailable = computed(() => subtitleWorkbenchService.canSaveLocally());

function rowKey(row: SavedSubtitleTrack): string {
  return `${row.contentHash}-${row.language}`;
}

async function loadArchive(): Promise<void> {
  if (!archiveAvailable.value) return;
  try {
    const rows = await subtitleWorkbenchService.listSaved();
    archive.value = [...rows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ARCHIVE_LIMIT);
    archiveTruncated.value = rows.length > ARCHIVE_LIMIT;
    archiveNote.value = null;
  } catch (e) {
    archive.value = [];
    archiveNote.value = toErrorShape(e).message;
  }
}

/** 每次打开面板重读台账：在别的页面存过或删过，这里不能还停在上一份 */
watch(
  () => props.modelValue,
  (open) => {
    if (open) void loadArchive();
  },
  { immediate: true },
);

/**
 * 挂上台账里的一条。刻意复用「选择本地字幕文件」那一条通道（同一条 `local-file` 事件、
 * 同一个 `SubtitleManager.addLocal`）：不新开挂载口、不碰播放器状态机，面板之外的行为
 * 与用户自己挑文件完全一致——包括那条字幕因此没有稳定 `bindingKey`，修正只活到本次播放。
 */
async function mountSaved(row: SavedSubtitleTrack): Promise<void> {
  if (!row.fileName || mountingKey.value) return;
  mountingKey.value = rowKey(row);
  archiveNote.value = null;
  try {
    const text = await subtitleWorkbenchService.readSavedText(row.fileName);
    const ext = row.fileName.endsWith('.vtt') ? 'vtt' : 'srt';
    const name = `${subtitleWorkbenchService.safeFileName(row.label) || 'subtitle'}.${ext}`;
    emit('local-file', new File([text], name, { type: 'text/plain' }), null);
  } catch (e) {
    archiveNote.value = toErrorShape(e).message;
  } finally {
    mountingKey.value = null;
  }
}

/** 带去工作台的深链参数：只带身份（文件号 / 作品号 / 片名 / 集号），不带地址也不带内容 */
const workbenchQuery = computed(() => ({
  ...(props.localFileId ? { fileId: props.localFileId } : {}),
  ...(props.localWorkKey ? { workKey: props.localWorkKey } : {}),
  ...(props.localTitle ? { title: props.localTitle } : {}),
  ...(props.localEpisode ? { episode: String(props.localEpisode) } : {}),
}));

const hasTracks = computed(() => props.tracks.length > 0);
const activeTrack = computed(
  () => props.tracks.find((t) => t.id === props.activeId) ?? null,
);
/**
 * 副轨候选（X11）：同一条不该占两个条带，所以把主轨自己剔掉——这一格就是「另一条」，
 * 不是「第二条可选任意轨」。选主轨那条的正确操作是把它设为主轨，上面的清单已经给了。
 */
const secondaryOptions = computed(() => props.tracks.filter((t) => t.id !== props.activeId));
/** 只在「有主轨且确实还有别的轨可配」时出现；副轨已启用时即使候选空了也要留着能关掉 */
const showSecondary = computed(
  () => props.activeId !== null && (secondaryOptions.value.length > 0 || props.secondaryId !== null),
);
const charsetOptions = computed(() =>
  availableCharsets().map((charset) => ({ charset, label: SUBTITLE_CHARSET_LABELS[charset] })),
);

/**
 * 「跟随全局」勾选态 = 这条有没有独立档。不另存本地状态：修正是否真生效以轨道投影为准，
 * 落库失败或解码失败时勾跟着退回，不会界面说记住了而播放器没有。
 */
const hasOwnOffset = computed(() => activeTrack.value?.trackOffsetSec !== undefined);
/**
 * 结构化渲染仍然画不出来的部分：`\p` 矢量绘制（ASS 特效字幕里的遮罩、水印、图形）。
 * 样式表与标签都还原了不等于整份文件上了屏，这一句只在真含矢量内容时说——
 * 否则每条 ASS 都被扣上「有内容丢失」的帽子，反而是噪音。
 */
const assDrawingsDropped = computed(
  () => !!props.assDoc && props.assDoc.cues.some((cue) => cue.hasDrawing),
);
/** 手选过编码（含撤销后回到自动）才算"有修正"，据此决定「撤销这条的修正」是否可点 */
const hasCorrection = computed(
  () => activeTrack.value?.charsetState?.manual === true || hasOwnOffset.value,
);
/** 没有稳定 `bindingKey` 的轨（远程轨、临时外挂）修正只活到本次播放结束 */
const persistable = computed(() => Boolean(activeTrack.value?.bindingKey));

const offsetLabel = computed(() => {
  const v = props.settings.offsetSec;
  if (v === 0) return '0.0s';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
});

const trackOffsetLabel = computed(() => {
  const v = activeTrack.value?.offsetSec ?? 0;
  if (v === 0) return '0.0s';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}s`;
});

/**
 * 编码那一行的实况。分四档说，因为它们的处置方式不同：手选的就是结论；自动命中的可以只读；
 * **未能确认**要说得出「可手动指定」——把没把握写成"UTF-8"或不写，都会让用户去查自己的文件。
 */
const charsetLine = computed(() => {
  const state = activeTrack.value?.charsetState;
  if (!state) return '读取后才会知道编码';
  if (state.manual) return `已按你指定的 ${SUBTITLE_CHARSET_LABELS[state.charset]} 读取`;
  if (state.confident) return `自动判定为 ${SUBTITLE_CHARSET_LABELS[state.charset]}（可手动改）`;
  return `未能确认，暂按 ${SUBTITLE_CHARSET_LABELS[state.charset]} 读取（可手动指定）`;
});

/** 当前手选档位（未手选 = `null` = 自动档高亮） */
const currentCharset = computed(() =>
  activeTrack.value?.charsetState?.manual ? activeTrack.value.charsetState.charset : null,
);

function isUnavailable(id: string): boolean {
  return props.failedIds.includes(id);
}

/** 轨道行的编码标记：只标结论站得住的（`encoding` 为空就是"没把握"，不猜给用户看） */
function trackTag(track: SubtitleTrack): string {
  if (isUnavailable(track.id)) return '';
  const head =
    track.source === 'local'
      ? '本地'
      : track.source === 'sidecar'
        ? '同目录'
        : track.source === 'ai'
          ? '工作台'
          : track.format.toUpperCase();
  return track.encoding ? `${head} · ${SUBTITLE_CHARSET_LABELS[track.encoding]}` : head;
}

/** 打开字幕时优先选第一条可用轨道（全部失败则退回首条，触发重试） */
function firstAvailableId(): string | null {
  const ok = props.tracks.find((t) => !isUnavailable(t.id));
  return (ok ?? props.tracks[0])?.id ?? null;
}

/** 可用轨道直接切换；失败轨道不切换，改为重试一次并给出说明（AC-46） */
function choose(id: string | null): void {
  if (id !== null && isUnavailable(id)) {
    emit('retry', id);
    return;
  }
  emit('select', id);
}

function openFile(): void {
  fileInputRef.value?.click();
}

function onFileChange(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) emit('local-file', file, pendingCharset.value);
  input.value = '';
}

function choosePendingCharset(charset: SubtitleCharset | null): void {
  pendingCharset.value = charset;
}

function chooseCharset(charset: SubtitleCharset | null): void {
  const track = activeTrack.value;
  if (!track) return;
  emit('charset', track.id, charset);
}

function setTrackOffset(next: number | null): void {
  const track = activeTrack.value;
  if (!track) return;
  if (next === null) {
    emit('track-offset', track.id, null);
    return;
  }
  const clamped =
    Math.min(SUBTITLE_OFFSET_LIMIT_SEC, Math.max(-SUBTITLE_OFFSET_LIMIT_SEC, Math.round(next * 10) / 10));
  emit('track-offset', track.id, clamped);
}

/** 勾选「这条单独偏移」时以当前生效值起算，避免一勾就跳到 0 把全局修正吃掉 */
function toggleOwnOffset(on: boolean): void {
  setTrackOffset(on ? (activeTrack.value?.offsetSec ?? 0) : null);
}

/** 撤销这条的全部修正：编码回自动 + 偏移回跟随全局 */
function resetCorrections(): void {
  const track = activeTrack.value;
  if (!track) return;
  if (track.charsetState?.manual) emit('charset', track.id, null);
  if (track.trackOffsetSec !== undefined) emit('track-offset', track.id, null);
}

function setOffset(next: number): void {
  const clamped = Math.min(5, Math.max(-5, Math.round(next * 10) / 10));
  emit('update-settings', { offsetSec: clamped });
}

function setSize(size: SubtitleSettings['size']): void {
  emit('update-settings', { size });
}

function setColor(color: SubtitleSettings['color']): void {
  emit('update-settings', { color });
}

function setBackground(background: SubtitleSettings['background']): void {
  emit('update-settings', { background });
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="字幕"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="subtitle-block">
      <div class="subtitle-row">
        <span class="subtitle-row__label">显示字幕</span>
        <ToggleSwitch
          :model-value="activeId !== null"
          label="显示字幕"
          @update:model-value="choose($event ? firstAvailableId() : null)"
        />
      </div>
    </div>

    <div class="subtitle-block">
      <h3 class="subtitle-block__title">字幕轨道</h3>
      <ul class="subtitle-list">
        <li>
          <button
            class="subtitle-item"
            :class="{ 'subtitle-item--active': activeId === null }"
            type="button"
            @click="choose(null)"
          >
            <span>关闭字幕</span>
            <span v-if="activeId === null" class="subtitle-item__check">当前</span>
          </button>
        </li>
        <li v-for="track in tracks" :key="track.id">
          <button
            class="subtitle-item"
            :class="{
              'subtitle-item--active': activeId === track.id,
              'subtitle-item--unavailable': isUnavailable(track.id),
            }"
            type="button"
            :aria-disabled="isUnavailable(track.id) ? 'true' : undefined"
            :aria-label="
              isUnavailable(track.id) ? `${track.label}（不可用，点击重试）` : undefined
            "
            @click="choose(track.id)"
          >
            <span class="subtitle-item__label">{{ track.label }}</span>
            <span
              v-if="isUnavailable(track.id)"
              class="subtitle-item__unavailable"
              data-test="subtitle-unavailable"
            >
              不可用
            </span>
            <span v-else class="subtitle-item__meta">{{ trackTag(track) }}</span>
            <span v-if="activeId === track.id" class="subtitle-item__check">当前</span>
          </button>
        </li>
      </ul>

      <p v-if="!hasTracks" class="subtitle-block__empty">
        该片源没有提供字幕。可选择本地 SRT / ASS / VTT 文件外挂。
      </p>
      <p v-else-if="failedIds.length > 0" class="subtitle-block__empty">
        标记「不可用」的字幕加载失败，点击可重试；播放不受影响。
      </p>

      <button class="btn btn--secondary btn--md subtitle-block__file" type="button" @click="openFile">
        选择本地字幕文件
      </button>
      <input
        ref="fileInputRef"
        class="subtitle-block__input"
        type="file"
        accept=".srt,.ass,.ssa,.vtt,text/vtt,application/x-subrip"
        @change="onFileChange"
      />
      <div class="subtitle-file">
        <span class="subtitle-file__label">外挂按</span>
        <div class="subtitle-chips">
          <button
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': pendingCharset === null }"
            type="button"
            data-test="pending-charset-auto"
            @click="choosePendingCharset(null)"
          >
            自动识别
          </button>
          <button
            v-for="opt in charsetOptions"
            :key="opt.charset"
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': pendingCharset === opt.charset }"
            type="button"
            :data-test="`pending-charset-${opt.charset}`"
            @click="choosePendingCharset(opt.charset)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>
      <p class="subtitle-block__empty">
        {{
          pendingCharset
            ? `新选择的文件一律按 ${SUBTITLE_CHARSET_LABELS[pendingCharset]} 读取（已挂载的字幕不受影响）`
            : '这一档只影响接下来手动选择的文件；已挂上的用下面的「编码修正」'
        }}
      </p>
      <p class="subtitle-block__empty">`.sub` 是位图字幕（VobSub），需要配套的 `.idx`，本播放器不能挂载。</p>
    </div>

    <div v-if="archiveAvailable" class="subtitle-block" data-test="workbench-archive">
      <h3 class="subtitle-block__title">字幕工作台存档</h3>
      <p v-if="!archive.length && !archiveNote" class="subtitle-block__empty" data-test="archive-empty">
        这台设备的字幕目录里还没有存好的字幕。
      </p>
      <ul v-else class="subtitle-archive">
        <li v-for="row in archive" :key="rowKey(row)">
          <button
            class="subtitle-archive__btn"
            type="button"
            :disabled="mountingKey !== null"
            :data-test="`archive-mount-${row.contentHash}-${row.language}`"
            @click="mountSaved(row)"
          >
            <span class="subtitle-archive__label">{{ row.label }}</span>
            <span class="subtitle-archive__meta">{{ row.language }} · {{ row.cueCount }} 条</span>
          </button>
        </li>
      </ul>
      <p v-if="archiveTruncated" class="subtitle-block__empty">
        只列出最近 {{ archive.length }} 条，其余的去工作台看。
      </p>
      <p v-if="archiveNote" class="subtitle-block__empty" data-test="archive-note">{{ archiveNote }}</p>
      <p class="subtitle-block__empty">
        挂上后按本地字幕处理：这条没有稳定身份，编码与偏移修正只对本次播放有效；文件留在本机，
        工作台里删掉它也不影响已经挂上的这条。
      </p>
      <div v-if="localFileId" class="subtitle-actions">
        <button
          class="btn btn--secondary btn--sm"
          type="button"
          data-test="archive-goto-workbench"
          @click="$router.push({ name: 'subtitle-workbench', query: workbenchQuery })"
        >
          带着这部片去工作台
        </button>
      </div>
    </div>

    <div v-if="showSecondary" class="subtitle-block">
      <h3 class="subtitle-block__title">双语副轨</h3>
      <div class="subtitle-chips">
        <button
          class="subtitle-chip"
          :class="{ 'subtitle-chip--active': secondaryId === null }"
          type="button"
          data-test="secondary-none"
          @click="emit('select-secondary', null)"
        >
          关闭
        </button>
        <button
          v-for="track in secondaryOptions"
          :key="track.id"
          class="subtitle-chip"
          :class="{ 'subtitle-chip--active': secondaryId === track.id }"
          type="button"
          :data-test="`secondary-${track.id}`"
          @click="emit('select-secondary', track.id)"
        >
          {{ track.label }}
        </button>
      </div>
      <p class="subtitle-block__empty">
        副轨显示在画面顶部，与底部的主轨各占一条；按自动识别的编码以纯文本呈现，ASS
        自带的样式与定位不还原。要给这条改编码或偏移，先把它切为主轨。
      </p>
    </div>

    <div v-if="activeTrack" class="subtitle-block">
      <h3 class="subtitle-block__title">当前字幕修正</h3>
      <p class="subtitle-block__empty">
        {{ activeTrack.label }} · {{ charsetLine }}
        <template v-if="activeTrack.styleLost"> · ASS 样式未还原（只保留对白与粗斜下划线）</template>
        <template v-else-if="assDrawingsDropped"> · 已按原样式渲染，但其中的矢量绘制内容（\p）不显示</template>
      </p>
      <p v-if="!persistable" class="subtitle-block__empty">
        这条字幕没有稳定身份（远程轨或临时外挂），修正只对本次播放有效。
      </p>

      <div class="subtitle-field">
        <span class="subtitle-field__label">编码</span>
        <div class="subtitle-chips">
          <button
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': currentCharset === null }"
            type="button"
            data-test="charset-auto"
            @click="chooseCharset(null)"
          >
            自动
          </button>
          <button
            v-for="opt in charsetOptions"
            :key="opt.charset"
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': currentCharset === opt.charset }"
            type="button"
            :data-test="`charset-${opt.charset}`"
            @click="chooseCharset(opt.charset)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>

      <div class="subtitle-field">
        <span class="subtitle-field__label">这条偏移</span>
        <label class="subtitle-check">
          <input
            type="checkbox"
            class="subtitle-check__box"
            :checked="hasOwnOffset"
            data-test="track-offset-toggle"
            @change="toggleOwnOffset(($event.target as HTMLInputElement).checked)"
          />
          <span>单独偏移（不跟随全局）</span>
        </label>
      </div>
      <template v-if="hasOwnOffset">
        <div class="subtitle-offset">
          <span class="subtitle-field__label">生效值</span>
          <span class="subtitle-offset__value" data-test="track-offset-value">
            {{ trackOffsetLabel }}
          </span>
        </div>
        <UiSlider
          data-test="track-offset-range"
          :min="-SUBTITLE_OFFSET_LIMIT_SEC"
          :max="SUBTITLE_OFFSET_LIMIT_SEC"
          :step="0.5"
          :model-value="activeTrack.offsetSec ?? 0"
          label="这条字幕的独立偏移（秒）"
          @update:model-value="setTrackOffset($event as number)"
        />
        <div class="subtitle-offset__hints">
          <span>-{{ SUBTITLE_OFFSET_LIMIT_SEC }}s</span>
          <span>0</span>
          <span>+{{ SUBTITLE_OFFSET_LIMIT_SEC }}s</span>
        </div>
      </template>

      <div v-if="tracks.length > 1 && currentCharset" class="subtitle-actions">
        <button
          class="btn btn--secondary btn--sm"
          type="button"
          data-test="charset-others"
          @click="emit('charset-others', currentCharset)"
        >
          其余 {{ tracks.length - 1 }} 条也按此编码
        </button>
      </div>
      <div v-if="hasCorrection" class="subtitle-actions">
        <button
          class="btn btn--ghost btn--sm"
          type="button"
          data-test="reset-corrections"
          @click="resetCorrections"
        >
          撤销这条的修正
        </button>
      </div>
    </div>

    <div class="subtitle-block">
      <h3 class="subtitle-block__title">样式</h3>

      <div class="subtitle-field">
        <span class="subtitle-field__label">字号</span>
        <div class="subtitle-chips">
          <button
            v-for="opt in [{ v: 'small', l: '小' }, { v: 'medium', l: '中' }, { v: 'large', l: '大' }] as const"
            :key="opt.v"
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': settings.size === opt.v }"
            type="button"
            @click="setSize(opt.v)"
          >
            {{ opt.l }}
          </button>
        </div>
      </div>

      <div class="subtitle-field">
        <span class="subtitle-field__label">颜色</span>
        <div class="subtitle-chips">
          <button
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': settings.color === 'white' }"
            type="button"
            @click="setColor('white')"
          >
            白色
          </button>
          <button
            class="subtitle-chip subtitle-chip--yellow"
            :class="{ 'subtitle-chip--active': settings.color === 'yellow' }"
            type="button"
            @click="setColor('yellow')"
          >
            黄色
          </button>
        </div>
      </div>

      <div class="subtitle-field">
        <span class="subtitle-field__label">背景</span>
        <div class="subtitle-chips">
          <button
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': settings.background === 'black' }"
            type="button"
            @click="setBackground('black')"
          >
            半透明黑
          </button>
          <button
            class="subtitle-chip"
            :class="{ 'subtitle-chip--active': settings.background === 'none' }"
            type="button"
            @click="setBackground('none')"
          >
            无背景
          </button>
        </div>
      </div>
    </div>

    <div class="subtitle-block">
      <div class="subtitle-offset">
        <span class="subtitle-field__label">全局偏移</span>
        <span class="subtitle-offset__value">{{ offsetLabel }}</span>
      </div>
      <UiSlider
        :min="-5"
        :max="5"
        :step="0.5"
        :model-value="settings.offsetSec"
        label="字幕全局时间偏移（秒）"
        @update:model-value="setOffset($event as number)"
      />
      <div class="subtitle-offset__hints">
        <span>-5s</span>
        <span>0</span>
        <span>+5s</span>
      </div>
      <p class="subtitle-block__empty">
        所有字幕条一起挪；设了「这条偏移」的字幕不受它影响。
      </p>
    </div>
  </BottomSheet>
</template>

<style scoped>
.subtitle-block + .subtitle-block {
  margin-top: var(--space-5);
}

.subtitle-block__title {
  margin-bottom: var(--space-2);
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

.subtitle-block__empty {
  margin: var(--space-3) 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.subtitle-block__file {
  width: 100%;
  margin-top: var(--space-3);
}

.subtitle-block__input {
  display: none;
}

.subtitle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
}

.subtitle-row__label {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.subtitle-list {
  display: flex;
  flex-direction: column;
}

.subtitle-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 48px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
  text-align: left;
}

.subtitle-item--active {
  color: var(--color-brand-text);
}

.subtitle-item__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.subtitle-item__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.subtitle-item--unavailable {
  color: var(--color-text-disabled);
}

.subtitle-item--unavailable .subtitle-item__label {
  color: var(--color-text-disabled);
}

/* 设计规范 §12.2：不可用标记用 disabled 文字色 + 14px */
.subtitle-item__unavailable {
  font-size: var(--font-size-14);
  line-height: var(--line-height-14);
  color: var(--color-text-disabled);
}

.subtitle-item__check {
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.subtitle-field {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 44px;
}

.subtitle-field__label {
  flex: 0 0 64px;
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.subtitle-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.subtitle-chip {
  min-height: 32px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  border: 1px solid transparent;
  color: var(--color-text-secondary);
  font: var(--text-label);
}

.subtitle-chip--active {
  background-color: var(--color-brand-soft);
  border-color: var(--color-brand);
  color: var(--color-brand-text);
}

.subtitle-chip--yellow.subtitle-chip--active {
  color: var(--color-brand-strong);
}

.subtitle-offset {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}

.subtitle-offset__value {
  font: var(--text-label-strong);
  font-family: var(--font-family-number);
  color: var(--color-text-primary);
}

.subtitle-offset__hints {
  display: flex;
  justify-content: space-between;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 外挂文件的编码档：与「当前字幕修正」同一份档位，但作用对象不同（还没挂上的文件） */
.subtitle-file {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-3);
  min-height: 44px;
}

.subtitle-file__label {
  flex: 0 0 auto;
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.subtitle-check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.subtitle-check__box {
  width: var(--font-size-16);
  height: var(--font-size-16);
  accent-color: var(--color-brand);
}

.subtitle-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

/* 工作台存档行：与「字幕轨道」同一行高与分隔，但用独立类名，别混进轨道列表的取数口径 */
.subtitle-archive {
  display: flex;
  flex-direction: column;
}

.subtitle-archive__btn {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 48px;
  padding: 0 var(--space-2);
  border-bottom: 1px solid var(--color-divider);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
  text-align: left;
}

.subtitle-archive__btn:disabled {
  color: var(--color-text-disabled);
}

.subtitle-archive__label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.subtitle-archive__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
