<script setup lang="ts">
/**
 * F08 客厅投屏面板：选设备、遥控、交回手机。
 *
 * 状态与判定都在 `useCastSheet` 里，这一层只负责念结论——播放器脚本块已到顶格，
 * 而且这些读数只有面板会看。面板关闭**不**收口会话（电视继续放是这条功能的本意），
 * 收口只在「停止投屏」「回到手机看」和离开播放页三处。
 *
 * 界面上出现的只有设备名、秒数和模式说明：控制地址、局域网 token、上游播放地址
 * 一律不渲染也不进日志（同 `dlnaPlugin` 的口径），所以这里没有「复制地址」这种入口。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { useCastSheet, type CastSheetOptions } from '@/composables/useCastSheet';
import { lanAddress } from '@/native/dlnaPlugin';

const props = defineProps<CastSheetOptions>();

const {
  castOpen,
  dlnaSupported,
  devices,
  scanning,
  starting,
  castNotice,
  session,
  remoteLabel,
  remoteState,
  modeLabel,
  open,
  rescan,
  pick,
  togglePlay,
  nudge,
  handBack,
  stopCast,
  shareViaSystem,
} = useCastSheet(props);

/** 手机在家庭网络里的地址：只在面板存续期间留在内存，帮用户判断「电视连不上是不是不同网段」 */
const phoneAddress = ref<string | null>(null);

const STATE_TEXT: Record<string, string> = {
  PLAYING: '正在放',
  PAUSED_PLAYBACK: '已暂停',
  PAUSED: '已暂停',
  TRANSITIONING: '切换中',
  NO_MEDIA: '电视上没内容了',
  STOPPED: '已停下',
};

const stateText = computed(() => STATE_TEXT[remoteState.value] ?? '状态未知');
/** 走局域网时才有「手机地址」可看；直连源站的场景里报这个反而误导 */
const lanText = computed(() => {
  const active = session.value;
  if (!active || active.mode === 'direct' || !phoneAddress.value) return '';
  return `电视要从 ${phoneAddress.value} 取这一集，两边得在同一个 WiFi`;
});
const noticeIsWarn = computed(() => Boolean(castNotice.value) && !session.value);

watch(
  () => session.value?.mode,
  (mode) => {
    if (!mode || mode === 'direct') {
      phoneAddress.value = null;
      return;
    }
    if (phoneAddress.value) return;
    void lanAddress().then((address) => {
      if (session.value) phoneAddress.value = address;
    });
  },
);

onBeforeUnmount(() => {
  phoneAddress.value = null;
});

defineExpose({ open });
</script>

<template>
  <BottomSheet
    :model-value="castOpen"
    title="投到电视"
    @update:model-value="castOpen = $event"
  >
    <p class="cast-sheet__desc">
      把这一集交给客厅电视，手机接着当遥控器。电视自己放片的时候，手机可以锁屏。
    </p>

    <section v-if="session" class="cast-sheet__remote">
      <div class="cast-sheet__row">
        <div class="cast-sheet__info">
          <span class="cast-sheet__name">{{ session.device.name || '客厅电视' }}</span>
          <span class="cast-sheet__value">{{ remoteLabel }} · {{ stateText }}</span>
        </div>
        <button class="btn btn--primary btn--sm" type="button" @click="void togglePlay()">
          {{ remoteState === 'PLAYING' ? '暂停' : '继续' }}
        </button>
      </div>
      <p v-if="modeLabel" class="cast-sheet__mode">{{ modeLabel }}</p>
      <div class="cast-sheet__seek">
        <button class="btn btn--ghost btn--sm" type="button" @click="void nudge(-30)">
          后退 30 秒
        </button>
        <button class="btn btn--ghost btn--sm" type="button" @click="void nudge(30)">
          快进 30 秒
        </button>
      </div>
      <p v-if="lanText" class="cast-sheet__hint">{{ lanText }}</p>
    </section>

    <div class="cast-sheet__head">
      <span class="cast-sheet__section">{{ session ? '换一台设备' : '选择设备' }}</span>
      <button
        class="btn btn--ghost btn--sm"
        type="button"
        :disabled="scanning"
        @click="void rescan()"
      >
        {{ scanning ? '搜索中…' : '重新搜索' }}
      </button>
    </div>

    <ul class="cast-sheet__list">
      <li v-for="device in devices" :key="device.udn" class="cast-sheet__item">
        <button
          class="cast-sheet__device"
          type="button"
          :disabled="starting"
          @click="void pick(device)"
        >
          <span class="cast-sheet__name">{{ device.name || '未命名设备' }}</span>
          <span class="cast-sheet__sub">{{ device.hostLabel }}</span>
        </button>
      </li>
      <li v-if="!devices.length && !scanning" class="cast-sheet__item">
        <p class="cast-sheet__hint">
          {{
            dlnaSupported === false
              ? '当前环境没有 DLNA 投屏通道（仅 Android App 可用）'
              : '还没找到设备。电视需开机并和手机连同一个 WiFi，再点一次重新搜索。'
          }}
        </p>
      </li>
    </ul>

    <p v-if="castNotice" class="cast-sheet__hint" :class="{ 'cast-sheet__hint--warn': noticeIsWarn }">
      {{ castNotice }}
    </p>

    <div class="cast-sheet__bulk">
      <button class="btn btn--primary btn--md" type="button" :disabled="!session" @click="void handBack()">
        回到手机看
      </button>
      <button class="btn btn--ghost btn--md" type="button" :disabled="!session" @click="void stopCast()">
        停止投屏
      </button>
      <button class="btn btn--ghost btn--md" type="button" @click="void shareViaSystem()">
        系统分享
      </button>
    </div>

    <p class="cast-sheet__foot">
      投屏只在这一集播放期间有效：电视能取到的只有当前这一个内容，退出播放页或停止投屏后链接立即作废。
    </p>
  </BottomSheet>
</template>

<style scoped>
.cast-sheet__desc {
  margin-bottom: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.cast-sheet__remote {
  padding: var(--space-2) 0 var(--space-3);
  border-bottom: 1px solid var(--color-divider);
}

.cast-sheet__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.cast-sheet__info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.cast-sheet__name {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.cast-sheet__value {
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

.cast-sheet__sub {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.cast-sheet__mode {
  padding-top: var(--space-2);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-success);
}

.cast-sheet__seek {
  display: flex;
  gap: var(--space-2);
  padding-top: var(--space-3);
}

.cast-sheet__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: var(--space-3);
}

.cast-sheet__section {
  font: var(--text-label-strong);
  color: var(--color-text-tertiary);
}

.cast-sheet__list {
  display: flex;
  flex-direction: column;
}

.cast-sheet__item {
  padding: var(--space-1) 0;
}

.cast-sheet__device {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-divider);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
  text-align: left;
  cursor: pointer;
}

.cast-sheet__device:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cast-sheet__bulk {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-4);
}

.cast-sheet__hint {
  margin-top: var(--space-2);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-tertiary);
}

.cast-sheet__hint--warn {
  color: var(--color-warning);
}

.cast-sheet__foot {
  margin-top: var(--space-3);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-tertiary);
}
</style>
