<script setup lang="ts">
/**
 * 追更卡片（F01）
 *
 * 一卡一部剧，只念台账行自己知道的事：读到第几集、上一次检查的结论、下一次什么时候查。
 * 新集不在这里重算——`events` 是服务落库时写死的那几条，卡片只做展示与开关派发。
 *
 * 三个开关就是这一页的全部配置面（`enabled` / `notify` / `autoDownload`），
 * 状态由父级写服务再整表重取，卡片自己不持有副本，避免「界面显示开了、库里没落」的两张脸。
 */
import { computed } from 'vue';

import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import IconTrash from '@/components/icons/IconTrash.vue';
import { formatDuration, formatRelativeTime } from '@/shared/time';
import type { UpdateRadarRecord } from '@/types';

const props = defineProps<{
  record: UpdateRadarRecord;
  /** 整轮检查在飞时置灰：并发只有 2 部，逐条放行只会让后面的排队到超时 */
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: 'flags', patch: Partial<Pick<UpdateRadarRecord, 'enabled' | 'notify' | 'autoDownload'>>): void;
  (e: 'check'): void;
  (e: 'remove'): void;
  (e: 'open', mediaId: string): void;
}>();

const UNREAD_KIND = 'new-episodes';

/**
 * 未读新集：最新那条更新事件晚于 `seenAt`。
 *
 * 红点不依赖通知权限——权限被拒时事件照样落库，页内照样提示（这是验收里那条「拒绝授权仍有红点」）。
 */
const unread = computed(() => {
  const latest = props.record.events.find((event) => event.kind === UNREAD_KIND);
  if (!latest) return false;
  return props.record.seenAt === null || latest.at > props.record.seenAt;
});

const headline = computed(() => {
  const { lastKnownEpisode, season } = props.record;
  const where = lastKnownEpisode === null ? '还没读到集数' : `已更新至第 ${lastKnownEpisode} 集`;
  return season === null ? where : `第 ${season} 季 · ${where}`;
});

const chip = computed<{ label: string; tone: string }>(() => {
  if (!props.record.enabled) return { label: '已暂停', tone: 'muted' };
  if (unread.value) return { label: '有更新', tone: 'info' };
  if (props.record.lastError) return { label: '上次未成', tone: 'danger' };
  if (props.record.lastKnownEpisode === null) return { label: '待首查', tone: 'muted' };
  return { label: '正常追更', tone: 'success' };
});

const metaText = computed(() => {
  const { lastCheckedAt, nextCheckAt } = props.record;
  const last = lastCheckedAt === null ? '还没查过' : `上次检查 ${formatRelativeTime(lastCheckedAt)}`;
  if (!props.record.enabled) return `${last} · 恢复后自动排期`;
  /** `formatRelativeTime` 只量过去，未来的 `nextCheckAt` 恒返回「刚刚」，所以这一格按倒计时念 */
  const waitSec = Math.max(0, Math.round((nextCheckAt - Date.now()) / 1000));
  return `${last} · ${waitSec < 60 ? '马上' : `${formatDuration(waitSec)}后再查`}`;
});

/** 只展开最近三条：一屏里堆满历史就没人看开关了，全量留给后续需要时再开面板 */
const recentEvents = computed(() => props.record.events.slice(0, 3));

function openDetail(): void {
  if (props.record.mediaId) emit('open', props.record.mediaId);
}
</script>

<template>
  <li class="radar-card" :class="{ 'radar-card--unread': unread }">
    <div class="radar-card__head">
      <button
        class="radar-card__title"
        type="button"
        :disabled="!record.mediaId"
        @click="openDetail"
      >
        {{ record.title }}
        <span v-if="record.year" class="radar-card__year">{{ record.year }}</span>
      </button>
      <span class="radar-chip" :class="`radar-chip--${chip.tone}`">
        <i v-if="unread" class="radar-dot" aria-hidden="true" />{{ chip.label }}
      </span>
    </div>

    <p class="radar-card__headline">{{ headline }}</p>
    <p class="radar-card__meta">{{ metaText }}</p>
    <p v-if="record.lastError" class="radar-card__error">{{ record.lastError }}</p>

    <ul v-if="recentEvents.length" class="radar-events">
      <li v-for="event in recentEvents" :key="`${event.at}-${event.kind}`" class="radar-events__item">
        <span class="radar-events__time">{{ formatRelativeTime(event.at) }}</span>
        <span class="radar-events__text">{{ event.text }}</span>
      </li>
    </ul>
    <p v-else class="radar-events__empty">还没有检查记录{{ record.enabled ? '' : '（已暂停，恢复后才会发起）' }}</p>

    <div class="radar-card__toggles">
      <label class="radar-toggle">
        <ToggleSwitch
          :model-value="record.enabled"
          :disabled="busy"
          label="自动检查"
          @update:model-value="emit('flags', { enabled: $event })"
        />
        <span>自动检查</span>
      </label>
      <label class="radar-toggle">
        <ToggleSwitch
          :model-value="record.notify"
          :disabled="busy"
          label="系统通知"
          @update:model-value="emit('flags', { notify: $event })"
        />
        <span>通知</span>
      </label>
      <label class="radar-toggle">
        <ToggleSwitch
          :model-value="record.autoDownload"
          :disabled="busy"
          label="自动下载新集"
          @update:model-value="emit('flags', { autoDownload: $event })"
        />
        <span>自动下载</span>
      </label>
    </div>

    <div class="radar-card__actions">
      <button class="btn btn--secondary btn--sm" type="button" :disabled="busy" @click="emit('check')">
        立即检查
      </button>
      <button class="radar-card__remove" type="button" :disabled="busy" :aria-label="`取消追更 ${record.title}`" @click="emit('remove')">
        <IconTrash :size="16" />
        <span>取消追更</span>
      </button>
    </div>
  </li>
</template>

<style scoped>
.radar-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-elevated);
}

.radar-card--unread {
  border-color: var(--color-info);
}

.radar-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.radar-card__title {
  display: flex;
  align-items: baseline;
  gap: var(--space-1);
  min-width: 0;
  padding: 0;
  border: none;
  background: none;
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  text-align: left;
}

.radar-card__title:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.radar-card__title:not(:disabled):active {
  opacity: 0.7;
}

.radar-card__title:disabled {
  color: var(--color-text-secondary);
}

.radar-card__year {
  font-size: var(--font-size-11);
  font-weight: var(--font-weight-regular);
  color: var(--color-text-tertiary);
}

.radar-chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px var(--space-2);
  border-radius: var(--radius-pill);
  background: var(--color-bg-pressed);
  font-size: var(--font-size-11);
  line-height: 1.3;
  font-weight: var(--font-weight-medium);
  color: var(--color-text-secondary);
}

.radar-chip--info {
  background: var(--color-info-soft);
  color: var(--color-info);
}

.radar-chip--success {
  background: var(--color-success-soft);
  color: var(--color-success);
}

.radar-chip--danger {
  background: var(--color-danger-soft);
  color: var(--color-danger);
}

.radar-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.radar-card__headline {
  margin: 0;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.radar-card__meta {
  margin: 0;
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
}

.radar-card__error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-left: 3px solid var(--color-danger);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: var(--color-danger-soft);
  font-size: var(--font-size-12);
  line-height: 1.5;
  color: var(--color-danger);
}

.radar-events {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-bg-pressed);
  list-style: none;
}

.radar-events__item {
  display: flex;
  gap: var(--space-2);
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-secondary);
}

.radar-events__time {
  flex: none;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-tertiary);
}

.radar-events__text {
  min-width: 0;
}

.radar-events__empty {
  margin: 0;
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

.radar-card__toggles {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  overflow: hidden;
  border-radius: var(--radius-md);
  background: var(--color-divider);
}

.radar-toggle {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  padding: var(--space-2) 4px;
  background: var(--color-bg-pressed);
  font-size: var(--font-size-11);
  line-height: 1.3;
  color: var(--color-text-tertiary);
  text-align: center;
}

.radar-card__actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  border-top: 1px solid var(--color-divider);
  padding-top: var(--space-2);
}

.radar-card__remove {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 36px;
  padding: 0 var(--space-2);
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  font-size: var(--font-size-12);
  color: var(--color-text-tertiary);
}

.radar-card__remove:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.radar-card__remove:active {
  color: var(--color-danger);
}
</style>
