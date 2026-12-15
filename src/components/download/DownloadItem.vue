<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import type { DownloadTask } from '@/types';

import { burstSparks } from '@/services/sparkField';
import { formatBytes, formatEta, formatSpeed, toPercent } from '@/components/common/format';
import { downloadTaskQuality } from '@/services/downloadBatch';
import { integrityLabelOf, isSuspectTask } from '@/shared/downloadIntegrity';
import { downloadStatusLabel } from '@/shared/downloadLabels';
import IconPlay from '@/components/icons/IconPlay.vue';
import IconPause from '@/components/icons/IconPause.vue';
import IconRefresh from '@/components/icons/IconRefresh.vue';
import IconCheck from '@/components/icons/IconCheck.vue';
import IconDanmaku from '@/components/icons/IconDanmaku.vue';

const props = defineProps<{
  task: DownloadTask;
  offline?: boolean;
  batchMode?: boolean;
  selected?: boolean;
  batchLabel?: string;
  celebrate?: boolean;
  /** D-F：外部（路由参数 / 完成提示的「查看」）把这一行认出来时短暂描边 */
  located?: boolean;
  postprocess?: { stage: 'remux' | 'subtitles'; state: 'start' | 'progress' | 'done' | 'skipped' | 'failed' } | null;
}>();

const emit = defineEmits<{
  (e: 'play', task: DownloadTask): void;
  (e: 'pause', task: DownloadTask): void;
  (e: 'resume', task: DownloadTask): void;
  (e: 'retry', task: DownloadTask): void;
  (e: 'details', task: DownloadTask): void;
  (e: 'toggleSelect', task: DownloadTask): void;
}>();

const percent = computed(() => {
  if (props.task.totalBytes !== null && props.task.totalBytes > 0) {
    return toPercent(props.task.downloadedBytes / props.task.totalBytes);
  }
  return props.task.status === 'completed' ? 100 : 0;
});

const sizeText = computed(() => {
  const { totalBytes, downloadedBytes, format, status } = props.task;
  if (status === 'completed') return formatBytes(totalBytes ?? downloadedBytes);
  if (totalBytes !== null) {
    const approx = format === 'hls' ? '约 ' : '';
    return `${formatBytes(downloadedBytes)} / ${approx}${formatBytes(totalBytes)}`;
  }
  return formatBytes(downloadedBytes);
});

const quality = computed(() => downloadTaskQuality(props.task));
const integrityNote = computed(() => integrityLabelOf(props.task.integrity));
const isSuspect = computed(() => isSuspectTask(props.task));
// D-H：只有「存下过」才亮角标。缺字段（历史数据）与写 null 都归入不显示，不是「预取失败」
const danmakuStored = computed(() => (props.task.danmakuPrefetch?.count ?? 0) > 0);
const remuxing = computed(() => props.postprocess?.stage === 'remux'
  && props.postprocess.state === 'start'
  && (props.task.status === 'downloading' || props.task.status === 'queued'));

const statusLabel = computed(() =>
  downloadStatusLabel(props.task, { offline: props.offline, remuxing: remuxing.value }),
);

const statusTone = computed(() => {
  if (props.task.status === 'completed') return 'success';
  if (props.task.status === 'failed') return 'danger';
  if (props.task.status === 'paused' || props.task.status === 'canceled') return 'warning';
  if (props.task.status === 'downloading' || props.task.status === 'queued') return 'brand';
  return '';
});

const etaText = computed(() => {
  if (props.task.status !== 'downloading' || props.task.speedBps <= 0) return '';
  const remain = (props.task.totalBytes ?? 0) - props.task.downloadedBytes;
  return `剩余 ${formatEta(remain, props.task.speedBps) || '未知'}`;
});

const action = computed(() => {
  switch (props.task.status) {
    case 'completed':
      return 'play';
    case 'downloading':
    case 'queued':
      return 'pause';
    case 'paused':
      return 'resume';
    case 'failed':
      return 'retry';
    default:
      return 'details';
  }
});

const actionLabel = computed(() => {
  switch (action.value) {
    case 'play':
      return '播放';
    case 'pause':
      return '暂停下载';
    case 'resume':
      return '继续下载';
    case 'retry':
      return '重试下载';
    default:
      return '查看详情';
  }
});

const episodeLabel = computed(() => props.task.episodeNumber === null
  ? '正片'
  : `第 ${props.task.episodeNumber} 集`);
const episodeTitle = computed(() => {
  const title = props.task.episodeTitle?.trim();
  if (!title) return '';
  return title.replace(/\s+/g, '') === episodeLabel.value.replace(/\s+/g, '') ? '' : title;
});
const episodeNumber = computed(() => props.task.episodeNumber ?? '正片');
const showProgress = computed(() => props.task.status !== 'completed');
const progressTone = computed(() => {
  if (props.task.status === 'failed') return 'danger';
  if (props.task.status === 'paused' || props.task.status === 'canceled') return 'muted';
  return 'brand';
});

const checkEl = ref<HTMLElement | null>(null);
let burstToken = 0;

watch(
  () => props.celebrate,
  async (on) => {
    if (!on) return;
    const current = ++burstToken;
    await nextTick();
    const el = checkEl.value;
    if (current !== burstToken || !el) return;
    const rect = el.getBoundingClientRect();
    burstSparks(rect.left + rect.width / 2, rect.top + rect.height / 2);
  },
  { immediate: true },
);

function runAction(): void {
  switch (action.value) {
    case 'play':
      emit('play', props.task);
      break;
    case 'pause':
      emit('pause', props.task);
      break;
    case 'resume':
      emit('resume', props.task);
      break;
    case 'retry':
      emit('retry', props.task);
      break;
    default:
      emit('details', props.task);
  }
}
</script>

<template>
  <article
    class="download-item"
    :class="{
      'download-item--batch': batchMode,
      'download-item--selected': selected,
      'download-item--celebrate': celebrate,
      'download-item--located': located,
    }"
    :data-status="task.status"
    :data-task-row="task.id"
  >
    <div class="episode-tile" :class="`episode-tile--${statusTone}`" aria-hidden="true">
      <span>{{ episodeNumber }}</span>
      <small>{{ task.episodeNumber === null ? '' : 'EP' }}</small>
      <span v-if="task.status === 'completed'" ref="checkEl" class="download-item__check">
        <IconCheck :size="12" />
      </span>
    </div>

    <button
      class="download-item__main"
      type="button"
      :aria-label="batchMode ? `${selected ? '取消选择' : '选择'}${episodeLabel}` : `查看${episodeLabel}详情`"
      :aria-pressed="batchMode ? selected : undefined"
      @click="batchMode ? emit('toggleSelect', task) : emit('details', task)"
    >
      <span class="download-item__body">
        <span class="download-item__title-row">
          <span class="download-item__title">{{ episodeLabel }}</span>
          <span v-if="episodeTitle" class="download-item__episode-title truncate-1">{{ episodeTitle }}</span>
        </span>
        <span class="download-item__meta">
          <span class="status-chip" :class="`status-chip--${statusTone}`">{{ statusLabel }}</span>
          <template v-if="isSuspect">
            <span
              class="integrity-chip"
              :title="integrityNote"
              :aria-describedby="`integrity-note-${task.id}`"
              data-test="integrity-chip"
            >疑似不完整</span>
            <!-- X-B：判废原因原先只活在 :title 里，触屏与读屏都取不到。补一条无障碍通道
                 而不是改可见文案（用例钉着徽标只念「疑似不完整」）。 -->
            <span :id="`integrity-note-${task.id}`" class="sr-only">{{ integrityNote }}</span>
          </template>
          <span>{{ sizeText }}</span>
          <span v-if="quality !== '—'" class="download-item__quality">{{ quality }}</span>
          <span v-if="danmakuStored" class="danmaku-chip" data-test="danmaku-chip"><IconDanmaku :size="9" />弹幕已存</span>
          <span class="download-item__batch">{{ batchLabel || '单独下载' }}</span>
        </span>
        <span
          v-if="showProgress"
          class="download-item__progress"
          role="progressbar"
          :aria-valuenow="percent"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-label="`${episodeLabel}下载进度 ${percent}%`"
        >
          <span
            :class="`download-item__progress-fill--${progressTone}`"
            :style="{ '--p': Math.max(2, percent) / 100 }"
          />
        </span>
        <span v-if="task.status === 'downloading'" class="download-item__foot">
          <span class="download-item__speed">{{ formatSpeed(task.speedBps) }}</span>
          <span>{{ etaText }}</span>
        </span>
        <span v-if="task.status === 'failed' && task.errorMessage" class="download-item__error truncate-1">
          {{ task.errorMessage }}
        </span>
        <span v-if="task.status === 'completed' && task.remux?.status === 'failed'" class="download-item__error">
          转封装失败，文件仍为 TS
        </span>
      </span>
    </button>

    <!-- D-D①：批量态整行点击归给「选择」，详情入口只能另给一颗键（现状批量模式下完全进不去详情）。
         视觉 32、命中区靠 ::after 撑到 44，免得两颗圆键把窄屏的正文挤没 -->
    <button
      v-if="batchMode"
      class="download-item__more"
      type="button"
      :aria-label="`查看${episodeLabel}详情`"
      @click.stop="emit('details', task)"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
        <circle cx="5.5" cy="12" r="1.7" />
        <circle cx="12" cy="12" r="1.7" />
        <circle cx="18.5" cy="12" r="1.7" />
      </svg>
    </button>

    <button
      class="download-item__action"
      :class="{
        'download-item__action--play': action === 'play',
        'download-item__action--retry': action === 'retry',
        'download-item__action--selected': batchMode && selected,
      }"
      type="button"
      :aria-label="batchMode ? `${selected ? '取消选择' : '选择'}${episodeLabel}` : `${actionLabel}${episodeLabel}`"
      :aria-pressed="batchMode ? selected : undefined"
      @click.stop="batchMode ? emit('toggleSelect', task) : runAction()"
    >
      <!-- 多选态一律给勾选语义，优先于播放/重试图标：否则已完成任务右侧仍显示 ▶，让人找不到选择入口 -->
      <IconCheck v-if="batchMode && selected" :size="17" />
      <span v-else-if="batchMode" class="download-item__select-dot" aria-hidden="true" />
      <IconPlay v-else-if="action === 'play'" :size="17" />
      <IconPause v-else-if="action === 'pause'" :size="17" />
      <IconPlay v-else-if="action === 'resume'" :size="17" />
      <IconRefresh v-else-if="action === 'retry'" :size="17" />
      <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
        <circle cx="5.5" cy="12" r="1.7" />
        <circle cx="12" cy="12" r="1.7" />
        <circle cx="18.5" cy="12" r="1.7" />
      </svg>
    </button>
  </article>
</template>

<style scoped>
.download-item {
  /* 庆祝/定位是一次性编舞，时长不套 --duration-* 响应档；集中命名，动画声明处不再裸写毫秒 */
  --pop-dur: 380ms;
  --wave-dur: 520ms;
  --wave-delay: 120ms;
  --locate-dur: 1500ms;

  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-height: 76px;
  padding: var(--space-2) 0;
  border-top: 1px solid var(--color-divider);
  position: relative;
}

.download-item--batch {
  margin: var(--space-1) 0;
  padding: var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.download-item--selected {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
}

.download-item__select-dot {
  width: 15px;
  height: 15px;
  border: 1.5px solid var(--color-text-tertiary);
  border-radius: var(--radius-full);
}

.episode-tile {
  position: relative;
  width: 38px;
  height: 46px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: var(--space-1);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font-family: var(--font-family-number);
}

.episode-tile > span:first-child {
  font-size: var(--font-size-15);
  font-weight: var(--font-weight-bold);
  line-height: 1;
}

.episode-tile small {
  margin-top: var(--space-1);
  color: var(--color-text-tertiary);
  font-size: 8px;
  line-height: 1;
}

.episode-tile--success {
  border-color: var(--color-success);
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.episode-tile--danger {
  border-color: var(--color-danger-border);
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
}

.episode-tile--warning {
  color: var(--color-warning);
}

.download-item__check {
  position: absolute;
  right: -6px;
  bottom: -6px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border: 1px solid var(--color-success);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  color: var(--color-success);
}

.download-item__main {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 56px;
  text-align: left;
}

.download-item__body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
}

.download-item__title-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-1);
  min-width: 0;
}

.download-item__title {
  flex: 0 0 auto;
  color: var(--color-text-primary);
  font-size: 12.5px;
  font-weight: var(--font-weight-semibold);
}

.download-item__episode-title {
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: 10.5px;
}

.download-item__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1) var(--space-2);
  margin-top: var(--space-1);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-10);
}

.status-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-neutral);
  color: var(--color-text-secondary);
  font-size: var(--font-size-10);
  font-weight: var(--font-weight-semibold);
  line-height: 1.55;
}

.status-chip::before {
  content: '';
  width: 4px;
  height: 4px;
  border-radius: var(--radius-full);
  background: currentColor;
}

.status-chip--brand {
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
}

.status-chip--success {
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.status-chip--danger {
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
}

.status-chip--warning {
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
}

.integrity-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font-size: var(--font-size-10);
  font-weight: var(--font-weight-semibold);
  line-height: 1.55;
}

.integrity-chip::before {
  content: '';
  width: 4px;
  height: 4px;
  border-radius: var(--radius-full);
  background: currentColor;
}

.download-item__quality {
  color: var(--color-text-secondary);
}

/* D-H：设计稿的「弹幕已存」是中性角标（无状态色、无圆点），与同排的「疑似不完整」同尺寸 */
.danmaku-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-neutral);
  color: var(--color-text-secondary);
  font-size: var(--font-size-10);
  font-weight: var(--font-weight-semibold);
  line-height: 1.55;
  white-space: nowrap;
}

.download-item__batch {
  padding-left: var(--space-2);
  border-left: 1px solid var(--color-border-strong);
}

.download-item__progress {
  height: 3px;
  margin-top: var(--space-2);
  overflow: hidden;
  border-radius: var(--radius-full);
  background-color: var(--color-overlay-track);
}

/* 进度走 scaleX 而非 width：合成层动画，逐 tick 不触发布局（与播放器 HUD 进度条同一口径） */
.download-item__progress > span {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  background-color: var(--color-brand);
  transform-origin: 0 50%;
  transform: scaleX(var(--p, 0));
  transition: transform var(--duration-base) var(--ease-standard);
}

.download-item__progress-fill--danger {
  background-color: var(--color-danger);
}

.download-item__progress-fill--muted {
  background-color: var(--color-text-tertiary);
}

.download-item__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-1);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-10);
}

.download-item__speed {
  color: var(--color-brand-text);
  font-family: var(--font-family-number);
}

.download-item__error {
  margin-top: var(--space-1);
  overflow: hidden;
  color: var(--color-danger);
  font-size: var(--font-size-10);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.download-item__more {
  position: relative;
  width: 32px;
  height: var(--touch-min);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: var(--space-1);
  border: none;
  border-radius: var(--radius-full);
  color: var(--color-text-tertiary);
  transition: transform var(--duration-fast) var(--ease-standard);
}

.download-item__more::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: var(--touch-min);
  height: var(--touch-min);
  transform: translate(-50%, -50%);
}

.download-item__more:active {
  transform: scale(0.92);
  color: var(--color-text-primary);
}

.download-item__action {
  width: var(--touch-min);
  height: var(--touch-min);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: var(--space-1);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  transition: var(--transition-color), transform var(--duration-fast) var(--ease-standard);
}

.download-item__action:active {
  transform: scale(0.92);
  background-color: var(--color-bg-pressed);
}

.download-item__action--play {
  border-color: var(--color-success);
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.download-item__action--retry {
  border-color: var(--color-danger-border);
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
}

.download-item__action--selected {
  border-color: var(--color-brand);
  background-color: var(--color-brand-soft);
  color: var(--color-brand-text);
}

.download-item--celebrate .download-item__check {
  animation: check-pop var(--pop-dur) var(--ease-decelerate);
}

.download-item--celebrate .download-item__check::after {
  content: '';
  position: absolute;
  inset: -1px;
  border: 1px solid var(--color-success);
  border-radius: var(--radius-full);
  animation: check-wave var(--wave-dur) var(--ease-decelerate) var(--wave-delay) both;
}

.download-item--located {
  animation: locate-flash var(--locate-dur) var(--ease-decelerate);
}

@keyframes locate-flash {
  0%,
  55% {
    box-shadow: 0 0 0 2px var(--color-brand);
  }
  100% {
    box-shadow: 0 0 0 2px transparent;
  }
}

@keyframes check-pop {
  0% { transform: scale(0.6); }
  70% { transform: scale(1.12); }
  100% { transform: scale(1); }
}

@keyframes check-wave {
  from { opacity: 0.7; transform: scale(1); }
  to { opacity: 0; transform: scale(2.4); }
}

@media (prefers-reduced-motion: reduce) {
  .download-item__progress > span {
    transition: none;
  }

  .download-item--celebrate .download-item__check,
  .download-item--celebrate .download-item__check::after {
    animation: none;
  }

  .download-item--located {
    animation: none;
    box-shadow: 0 0 0 2px var(--color-brand);
  }
}
</style>
