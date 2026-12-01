<script setup lang="ts">
/**
 * 片头 / 片尾标记面板（B-06 / P1）
 *
 * 数据来源优先级：手动标记（verified）> 别的版本投影来的。当前源站没有章节载体（TVBox/爬虫
 * 返回体里没有该字段），所以先做手动标记：停在片头最后一帧，点一下「此刻」，整季复用。
 * 标记按剧集存，不按集存——第 3 集标过，第 4 集不用再标一遍。
 *
 * P1 补的是「投影之后怎么办」：每侧写出来源与置信度，给 ±5s/±30s 微调、整季套用与锁定，
 * 让人一分钟之内能把猜歪的边界改对，而不是清掉重标。
 */
import { computed } from 'vue';

import type { SkipBoundary, SkipMarkSource, SkipMarks } from '@/types';

import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { EPISODE_ANY, skipTierOf } from '@/services/skipProjection';
import { formatClock } from '@/shared/time';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    marks: SkipMarks | null;
    currentTime: number;
    duration: number;
    autoSkip?: boolean;
  }>(),
  { autoSkip: true },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'mark', side: 'intro' | 'credits', sec: number): void;
  (e: 'clear', side: 'intro' | 'credits'): void;
  (e: 'nudge', side: 'intro' | 'credits', deltaSec: number): void;
  (e: 'apply-season'): void;
  (e: 'lock', locked: boolean): void;
  (e: 'update:autoSkip', v: boolean): void;
}>();

/** 微调档位（秒）：±5 修台标/前情提要那类小偏差，±30 修整段偏移 */
const NUDGES = [-30, -5, 5, 30] as const;

const introLabel = computed(() => {
  const v = props.marks?.introEndSec;
  return v === null || v === undefined ? '未标记' : formatClock(v);
});
const creditsLabel = computed(() => {
  const v = props.marks?.creditsStartSec;
  return v === null || v === undefined ? '未标记' : formatClock(v);
});

/** 机器量的边界：即便集号就是本集，也不是用户在这儿点出来的，得说清来历 */
const MACHINE_LABELS: Partial<Record<SkipMarkSource, string>> = {
  frame_match: '画面校准',
  imported: '外部导入',
};

/** 这一侧的来历一句话：本集标的就沉默，投影来的写清从哪投来、有多可信 */
function statusOf(side: SkipBoundary | null | undefined): string {
  if (!side) return '';
  if (side.inherited) {
    const from = side.episodeNumber === EPISODE_ANY ? '整季默认' : `第 ${side.episodeNumber} 集`;
    const head = skipTierOf(side.confidence) === 'suspect' ? '疑似沿用' : `沿用自 ${from}`;
    return `${head} · 置信 ${side.confidence.toFixed(2)}`;
  }
  // 同集的机器值只靠进度条虚线提示，用户看不出这个秒数不是自己标的
  const machine = MACHINE_LABELS[side.source];
  return machine ? `${machine} · 置信 ${side.confidence.toFixed(2)}` : '';
}
const introStatus = computed(() => statusOf(props.marks?.intro));
const creditsStatus = computed(() => statusOf(props.marks?.credits));

/** 时长未知时不给标：没有分母，标出来的边界毫无意义 */
const canMark = computed(() => props.duration > 0);
const hasAny = computed(
  () => (props.marks?.introEndSec ?? null) !== null || (props.marks?.creditsStartSec ?? null) !== null,
);
/** 两侧都已人工确认过 = 已锁定（置信按人工档给，同素材的自动值压不过它）；没有标记时无所谓 */
const locked = computed(() => {
  const sides = [props.marks?.intro, props.marks?.credits].filter(
    (side): side is SkipBoundary => !!side,
  );
  return sides.length > 0 && sides.every((side) => side.verified);
});
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="片头 / 片尾"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="skip-sheet__desc">
      停在片头结束的画面上点「此刻」即可；标记记在整个剧集上，后续各集自动沿用。
    </p>

    <ul class="skip-sheet__list">
      <li class="skip-sheet__item">
        <div class="skip-sheet__row">
          <div class="skip-sheet__info">
            <span class="skip-sheet__name">片头结束于</span>
            <span class="skip-sheet__value">{{ introLabel }}</span>
            <span v-if="introStatus" class="skip-sheet__status">{{ introStatus }}</span>
          </div>
          <div class="skip-sheet__actions">
            <button
              class="btn btn--primary btn--sm"
              type="button"
              :disabled="!canMark"
              @click="emit('mark', 'intro', Math.round(currentTime))"
            >
              此刻
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="marks?.introEndSec == null"
              @click="emit('clear', 'intro')"
            >
              清除
            </button>
          </div>
        </div>
        <div class="skip-sheet__nudges">
          <span class="skip-sheet__nudges-tip">微调</span>
          <button
            v-for="delta in NUDGES"
            :key="`intro-${delta}`"
            class="btn btn--ghost btn--sm skip-sheet__nudge"
            type="button"
            :disabled="marks?.introEndSec == null"
            @click="emit('nudge', 'intro', delta)"
          >
            {{ delta > 0 ? `+${delta}` : delta }}s
          </button>
        </div>
      </li>

      <li class="skip-sheet__item">
        <div class="skip-sheet__row">
          <div class="skip-sheet__info">
            <span class="skip-sheet__name">片尾开始于</span>
            <span class="skip-sheet__value">{{ creditsLabel }}</span>
            <span v-if="creditsStatus" class="skip-sheet__status">{{ creditsStatus }}</span>
          </div>
          <div class="skip-sheet__actions">
            <button
              class="btn btn--primary btn--sm"
              type="button"
              :disabled="!canMark"
              @click="emit('mark', 'credits', Math.round(currentTime))"
            >
              此刻
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="marks?.creditsStartSec == null"
              @click="emit('clear', 'credits')"
            >
              清除
            </button>
          </div>
        </div>
        <div class="skip-sheet__nudges">
          <span class="skip-sheet__nudges-tip">微调</span>
          <button
            v-for="delta in NUDGES"
            :key="`credits-${delta}`"
            class="btn btn--ghost btn--sm skip-sheet__nudge"
            type="button"
            :disabled="marks?.creditsStartSec == null"
            @click="emit('nudge', 'credits', delta)"
          >
            {{ delta > 0 ? `+${delta}` : delta }}s
          </button>
        </div>
      </li>
    </ul>

    <div class="skip-sheet__bulk">
      <button
        class="btn btn--ghost btn--sm"
        type="button"
        :disabled="!hasAny"
        @click="emit('apply-season')"
      >
        套用整季
      </button>
      <ToggleSwitch
        :model-value="locked"
        label="锁定本集边界"
        @update:model-value="emit('lock', $event)"
      />
    </div>
    <p class="skip-sheet__hint">
      「套用整季」把当前两侧写成整季默认锚，同季其它集按时长各自对齐；「锁定」表示这一集的值我确认过，
      同一份素材上不再被自动值改动，换了版本仍会按画面重新对齐。
    </p>

    <div class="skip-sheet__switch">
      <ToggleSwitch
        :model-value="autoSkip"
        label="倒计时结束自动跳过"
        @update:model-value="emit('update:autoSkip', $event)"
      />
      <p class="skip-sheet__hint">关闭后只出提示胶囊，点了才跳。</p>
    </div>
  </BottomSheet>
</template>

<style scoped>
.skip-sheet__desc {
  margin-bottom: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.skip-sheet__list {
  display: flex;
  flex-direction: column;
}

.skip-sheet__item {
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-divider);
}

.skip-sheet__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.skip-sheet__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.skip-sheet__name {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.skip-sheet__value {
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

/* P1 状态行：只在「沿用别的集/整季」时出现，说清这条边界从哪来、有多可信 */
.skip-sheet__status {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.skip-sheet__nudges {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-top: var(--space-2);
}

.skip-sheet__nudges-tip {
  flex: 0 0 auto;
  margin-right: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.skip-sheet__nudge {
  min-width: 46px;
  font-family: var(--font-family-number);
}

.skip-sheet__bulk {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding-top: var(--space-4);
}

.skip-sheet__actions {
  display: flex;
  flex: 0 0 auto;
  gap: var(--space-2);
}

.skip-sheet__switch {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding-top: var(--space-4);
}

.skip-sheet__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
</style>
