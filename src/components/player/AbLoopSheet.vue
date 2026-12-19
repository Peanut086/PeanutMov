<script setup lang="ts">
/**
 * A-B 复读面板（X9）
 *
 * 只做两件事：把播放头钉成 A / B 两个点，然后让这一遍遍重放。
 * 判据不在这里——能不能循环、最晚能到哪儿，都由 `@/player/abLoop` 定，面板只念它的结论。
 * 之所以要在面板里说清「B 要收在完播线之前」：越过那条线，每轮循环都会往历史里写一条
 * 「看完这一集」，连播会被触发，本机成品还可能被自动清理删掉。功能本身不该有这种副作用。
 */
import { computed } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { abCeilingSec, abPointOf } from '@/player/abLoop';
import { formatPlayerClock } from '@/shared/time';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    a: number | null;
    b: number | null;
    active: boolean;
    ready: boolean;
    hint: string;
    spanText: string;
    currentTime: number;
    duration: number;
  }>(),
  { a: null, b: null },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'mark-a'): void;
  (e: 'mark-b'): void;
  (e: 'clear'): void;
  (e: 'toggle'): void;
  (e: 'jump', sec: number): void;
}>();

const ceilingText = computed(() => {
  const ceiling = abCeilingSec(props.duration);
  return ceiling > 0 ? formatPlayerClock(ceiling) : '—';
});
const aLabel = computed(() => (props.a === null ? '未定' : formatPlayerClock(props.a)));
const bLabel = computed(() => (props.b === null ? '未定' : formatPlayerClock(props.b)));
/** 打点按钮在时长未知时没意义：没有分母，点出来的数只是播放头的一个快照 */
const canMark = computed(() => props.duration > 0);
/** 把「按下去会钉到哪一秒」写在按钮上：打点取的是播放头，界面上却不显示播放头 */
const markLabel = computed(() =>
  canMark.value ? `此刻 ${formatPlayerClock(abPointOf(props.currentTime))}` : '此刻',
);
const hintIsWarn = computed(() => !props.ready && !props.active);

/** 「听一下」：落点按面板显示的整秒走，别跳到一个界面上看不到的位置 */
function jumpTo(sec: number | null): void {
  if (sec === null) return;
  emit('jump', abPointOf(sec));
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="A-B 复读"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="ab-sheet__desc">
      定 A、定 B，中间这一段会一遍遍重放——跟读、抠发音、剪台词都用得上。
    </p>

    <ul class="ab-sheet__list">
      <li class="ab-sheet__item">
        <div class="ab-sheet__row">
          <div class="ab-sheet__info">
            <span class="ab-sheet__name">A 点（起点）</span>
            <span class="ab-sheet__value">{{ aLabel }}</span>
          </div>
          <div class="ab-sheet__actions">
            <button class="btn btn--primary btn--sm" type="button" :disabled="!canMark" @click="emit('mark-a')">
              {{ markLabel }}
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="a === null"
              aria-label="跳到 A 点"
              @click="jumpTo(a)"
            >
              听这里
            </button>
          </div>
        </div>
      </li>

      <li class="ab-sheet__item">
        <div class="ab-sheet__row">
          <div class="ab-sheet__info">
            <span class="ab-sheet__name">B 点（回到 A 的位置）</span>
            <span class="ab-sheet__value">{{ bLabel }}</span>
          </div>
          <div class="ab-sheet__actions">
            <button class="btn btn--primary btn--sm" type="button" :disabled="!canMark" @click="emit('mark-b')">
              {{ markLabel }}
            </button>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :disabled="b === null"
              aria-label="跳到 B 点"
              @click="jumpTo(b)"
            >
              听这里
            </button>
          </div>
        </div>
      </li>
    </ul>

    <p v-if="active && spanText" class="ab-sheet__span">正在循环 · {{ spanText }}</p>

    <div class="ab-sheet__bulk">
      <button
        class="btn btn--primary btn--md"
        type="button"
        :disabled="!ready && !active"
        @click="emit('toggle')"
      >
        {{ active ? '停止循环' : '开始循环' }}
      </button>
      <button
        class="btn btn--ghost btn--md"
        type="button"
        :disabled="a === null && b === null"
        @click="emit('clear')"
      >
        清除两点
      </button>
    </div>

    <p class="ab-sheet__hint" :class="{ 'ab-sheet__hint--warn': hintIsWarn }">{{ hint }}</p>
    <p class="ab-sheet__hint">本集最晚可定到 {{ ceilingText }}；区间太窄（不足 2 秒）的定位会被丢弃。</p>
  </BottomSheet>
</template>

<style scoped>
.ab-sheet__desc {
  margin-bottom: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.ab-sheet__list {
  display: flex;
  flex-direction: column;
}

.ab-sheet__item {
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-divider);
}

.ab-sheet__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.ab-sheet__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ab-sheet__name {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.ab-sheet__value {
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

.ab-sheet__actions {
  display: flex;
  flex: 0 0 auto;
  gap: var(--space-2);
}

.ab-sheet__span {
  padding-top: var(--space-3);
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-success);
}

.ab-sheet__bulk {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding-top: var(--space-4);
}

.ab-sheet__hint {
  margin-top: var(--space-2);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-tertiary);
}

.ab-sheet__hint--warn {
  color: var(--color-warning);
}
</style>
