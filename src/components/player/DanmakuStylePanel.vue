<script setup lang="ts">
/**
 * 弹幕样式实时调节面板（问题三）
 *
 * 非模态侧 dock 面板，不遮挡视频画面。所有滑块 @input 实时生效，
 * 持久化写入 350ms debounce，避免频繁写存储。
 *
 * P-J：这块板曾经是全站唯一关不掉的浮层（只有置 true 的写入），现在 ✕ / Esc /
 * 点外部三条出口齐备，收起走 `close` 交回宿主改 `danmakuStylePanelOpen`。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { useDebounce } from '@/composables/useDebounce';

import IconClose from '@/components/icons/IconClose.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { useSettingsStore } from '@/stores/settingsStore';
import type { DanmakuContrastBlockReason } from '@/composables/useDanmakuContrast';
import type { DanmakuSettings } from '@/types';

const props = withDefaults(defineProps<{ open: boolean; contrastBlocked?: DanmakuContrastBlockReason | null }>(), {
  contrastBlocked: null,
});

const settings = useSettingsStore();

/** 取不到帧的原因要说清是哪条路不通，笼统一句"不支持"只会让人以为功能坏了 */
const CONTRAST_BLOCK_TEXT: Record<DanmakuContrastBlockReason, string> = {
  tainted: '源站未开放跨域，内置引擎读不到画面像素',
  unsupported: '当前播放引擎取不到画面帧',
  'no-video': '没有找到可取样的画面',
};

const contrastHint = computed(() => {
  const reason = props.contrastBlocked;
  return reason ? CONTRAST_BLOCK_TEXT[reason] ?? '' : '';
});

const danmaku = computed<DanmakuSettings>(
  () =>
    settings.settings?.danmaku ?? {
      enabled: true,
      fontSize: 16,
      opacity: 0.8,
      speed: 1,
      areaPercent: 50,
      merge: true,
      safeBottomPercent: 15,
      bold: false,
      strokeStyle: 'shadow',
      density: 'normal',
      filterTop: false,
      filterBottom: false,
      interactive: true,
      autoContrast: true,
      rhythmBand: true,
    },
);

/** 本地实时值（拖动过程中立即反映到画面） */
const local = ref<DanmakuSettings>({ ...danmaku.value });

watch(danmaku, (next) => {
  local.value = { ...next };
}, { deep: true });

const schedulePersist = useDebounce(() => {
  settings.updateNonBlocking({ danmaku: { ...local.value } });
}, 350);
// 退出播放页时挂起的最后一次不能丢（useDebounce 的卸载钩子只 cancel，不补写）
onBeforeUnmount(() => schedulePersist.flush());

function updateField<K extends keyof DanmakuSettings>(key: K, value: DanmakuSettings[K]): void {
  (local.value as DanmakuSettings)[key] = value;
  schedulePersist();
}

const emit = defineEmits<{ (e: 'close'): void }>();
const rootEl = ref<HTMLElement | null>(null);

/**
 * 三条出口的其中两条（✕ 在模板里）。监听挂 document 而不是面板：面板在 `.pl-picture`
 * 内且父级 `overflow:hidden`，画面外的点击与 Esc 根本走不到它身上。
 * 用捕获阶段，免得 chrome 把事件吃掉后板子留在原地。
 */
function onDocPointerDown(ev: PointerEvent): void {
  if (!props.open) return;
  const target = ev.target as Node | null;
  if (target !== null && rootEl.value?.contains(target)) return;
  emit('close');
}

function onDocKeydown(ev: KeyboardEvent): void {
  if (ev.key !== 'Escape' || !props.open) return;
  emit('close');
  ev.stopPropagation();
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeydown, true);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  document.removeEventListener('keydown', onDocKeydown, true);
});
</script>

<template>
  <Transition name="danmaku-panel">
    <div v-if="open" ref="rootEl" class="danmaku-style-panel" role="group" aria-label="弹幕样式调节">
      <div class="panel-header">
        <span class="panel-title">弹幕样式</span>
        <button class="panel-close" type="button" aria-label="关闭弹幕样式" @click="emit('close')">
          <IconClose :size="18" />
        </button>
      </div>

      <div class="panel-body">
        <label class="panel-field">
          <span>字号 {{ local.fontSize }}px</span>
          <input
            type="range" min="10" max="36" step="1"
            :value="local.fontSize"
            @input="updateField('fontSize', Number(($event.target as HTMLInputElement).value))"
          />
        </label>

        <label class="panel-field">
          <span>透明度 {{ Math.round(local.opacity * 100) }}%</span>
          <input
            type="range" min="10" max="100" step="5"
            :value="Math.round(local.opacity * 100)"
            @input="updateField('opacity', Number(($event.target as HTMLInputElement).value) / 100)"
          />
        </label>

        <label class="panel-field">
          <span>速度 {{ local.speed.toFixed(1) }}x（越大越慢）</span>
          <input
            type="range" min="0.5" max="3" step="0.1"
            :value="local.speed"
            @input="updateField('speed', Number(($event.target as HTMLInputElement).value))"
          />
        </label>

        <label class="panel-field">
          <span>显示区域 {{ local.areaPercent }}%</span>
          <input
            type="range" min="10" max="100" step="5"
            :value="local.areaPercent"
            @input="updateField('areaPercent', Number(($event.target as HTMLInputElement).value))"
          />
        </label>

        <label class="panel-field">
          <span>底部安全区 {{ local.safeBottomPercent }}%</span>
          <input
            type="range" min="0" max="50" step="5"
            :value="local.safeBottomPercent"
            @input="updateField('safeBottomPercent', Number(($event.target as HTMLInputElement).value))"
          />
        </label>

        <div class="panel-divider" />

        <div class="panel-row">
          <span>加粗</span>
          <ToggleSwitch :model-value="local.bold" @update:model-value="updateField('bold', $event)" />
        </div>

        <div class="panel-row">
          <span>描边风格</span>
          <select
            class="panel-select"
            :value="local.strokeStyle"
            @change="updateField('strokeStyle', ($event.target as HTMLSelectElement).value as 'none' | 'shadow' | 'outline')"
          >
            <option value="none">无</option>
            <option value="shadow">阴影</option>
            <option value="outline">描边</option>
          </select>
        </div>

        <div class="panel-row">
          <span>智能配色</span>
          <ToggleSwitch
            :model-value="local.autoContrast !== false"
            @update:model-value="updateField('autoContrast', $event)"
          />
        </div>
        <p v-if="contrastHint && local.autoContrast !== false" class="panel-hint">
          {{ contrastHint }}，本轮仍按原色显示
        </p>

        <!-- G-C05：节奏带的原料就是智能配色那张亮度场，取样一关就没有数据可画，所以只在取样开着时给这一行 -->
        <template v-if="local.autoContrast !== false">
          <div class="panel-row">
            <span>镜头节奏带</span>
            <ToggleSwitch
              :model-value="local.rhythmBand !== false"
              @update:model-value="updateField('rhythmBand', $event)"
            />
          </div>
          <p class="panel-hint">
            进度条上铺一格一格的换镜密度，亮起的尖峰是这一集剪得最碎的段落，落在它上面的点击就是跳到那一秒
          </p>
        </template>

        <div class="panel-row">
          <span>密度</span>
          <select
            class="panel-select"
            :value="local.density"
            @change="updateField('density', ($event.target as HTMLSelectElement).value as 'sparse' | 'normal' | 'dense')"
          >
            <option value="sparse">稀疏</option>
            <option value="normal">正常</option>
            <option value="dense">密集</option>
          </select>
        </div>

        <div class="panel-divider" />

        <div class="panel-row">
          <span>合并重复弹幕</span>
          <ToggleSwitch :model-value="local.merge" @update:model-value="updateField('merge', $event)" />
        </div>

        <div class="panel-row">
          <span>过滤顶部弹幕</span>
          <ToggleSwitch :model-value="local.filterTop" @update:model-value="updateField('filterTop', $event)" />
        </div>

        <div class="panel-row">
          <span>过滤底部弹幕</span>
          <ToggleSwitch :model-value="local.filterBottom" @update:model-value="updateField('filterBottom', $event)" />
        </div>

        <div class="panel-divider" />

        <div class="panel-row">
          <span>点击弹幕互动</span>
          <ToggleSwitch :model-value="local.interactive" @update:model-value="updateField('interactive', $event)" />
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.danmaku-style-panel {
  position: absolute;
  top: 60px;
  right: 12px;
  z-index: 20;
  width: 260px;
  max-height: calc(100% - 120px);
  overflow-y: auto;
  border-radius: 12px;
  background: rgba(20, 20, 20, 0.88);
  backdrop-filter: blur(12px);
  color: #fff;
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.4);
  pointer-events: auto;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.panel-title {
  font-size: 14px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.92);
}

/* 视觉只有 26px，命中区按设计稿扩到 44px：这块板曾完全没有出口，补的按钮不能又小又难点 */
.panel-close {
  position: relative;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: rgba(255, 255, 255, 0.72);
  cursor: pointer;
}

.panel-close::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 50%;
  width: var(--touch-min);
  height: var(--touch-min);
  transform: translate(-50%, -50%);
}

.panel-close:hover {
  color: #fff;
  background: rgba(255, 255, 255, 0.1);
}

.panel-close:focus-visible {
  outline: 2px solid rgba(240, 168, 46, 0.78);
  outline-offset: 2px;
}

.panel-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 14px 14px;
}

.panel-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.7);
}

.panel-field input[type="range"] {
  width: 100%;
  height: 4px;
  -webkit-appearance: none;
  appearance: none;
  background: rgba(255, 255, 255, 0.15);
  border-radius: 2px;
  outline: none;
}

.panel-field input[type="range"]::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--color-brand, #4fc3f7);
  cursor: pointer;
}

.panel-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: rgba(255, 255, 255, 0.85);
  min-height: 28px;
}

.panel-hint {
  margin: -4px 0 0;
  font-size: 11px;
  line-height: 1.4;
  color: rgba(255, 255, 255, 0.5);
}

.panel-select {
  padding: 2px 6px;
  font-size: 12px;
  color: #fff;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 4px;
  outline: none;
}

.panel-select option {
  background: #222;
  color: #fff;
}

.panel-divider {
  height: 1px;
  background: rgba(255, 255, 255, 0.08);
  margin: 2px 0;
}

.danmaku-panel-enter-active,
.danmaku-panel-leave-active {
  /* X-B：字面 200ms 收进 --duration-base（同值 200ms）；缓动 ease → --ease-standard。
     这里刻意用全局令牌而非岛内 --d-base/--ease：本组件的 scoped 样式不保证一定落在
     .pl-frame 内渲染，别名缺失会让整条 transition 落空（同 SeekBar 记过的坑）。 */
  transition:
    opacity var(--duration-base) var(--ease-standard),
    transform var(--duration-base) var(--ease-standard);
}
.danmaku-panel-enter-from,
.danmaku-panel-leave-to {
  opacity: 0;
  transform: translateX(16px);
}

@media (max-width: 640px) {
  .danmaku-style-panel {
    top: auto;
    right: 8px;
    bottom: 80px;
    left: 8px;
    width: auto;
    max-height: 45vh;
  }
}
</style>
