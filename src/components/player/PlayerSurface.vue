<script setup lang="ts">
/**
 * 播放画面层（技术方案 9.2 / 设计规范 6.6）
 *
 * 结构：黑底画布 + 视频容器（由 PlayerController 注入）+ 亮度遮罩 + 字幕叠加层。
 * 字幕由 SubtitleManager 计算文本后传入，**不使用浏览器原生字幕渲染**；
 * ASS / SSA 轨改由 `AssSubtitleLayer` 按帧渲染（MD-04 / 决策 Y4），此时纯文本层收起。
 * 双语（X11）：主轨走上面那条路不变，副轨固定走画面顶部的纯文本条带——上下两个条带
 * 由 CSS 分开，所以「位置不重叠」不依赖量主轨占了多高（spike E4 证明那个数量不到）。
 *
 * 遮罩只是亮度的其中一种落点：原生直接调窗口背光时，遮罩必须保持全透明，
 * 否则两层一起压，HUD 上的百分比就和眼睛看到的对不上了。
 *
 * C-09 氛围光：光晕层画在视频**之下**，视频自身的黑底改为透明后，竖屏上下那两条
 * 16:9 信箱黑边就变成随剧情呼吸的光。取样失败时整层移除，播放链路零影响。
 */
import { computed, useTemplateRef, watch } from 'vue';

import type { SubtitleSettings } from '@/types';
import type { AssDocument } from '@/player/assTypes';

import { brightnessToDimOpacity } from '@/player/brightness';
import { SUBTITLE_SIZE_CLASS } from '@/player/constants';
import { useAmbilight, type AmbilightBlockReason } from '@/composables/useAmbilight';
import AssSubtitleLayer from '@/components/player/AssSubtitleLayer.vue';

const props = withDefaults(
  defineProps<{
    /** 字幕文本（含换行）；ASS 轨下仅作无障碍/取词用途，不再渲染纯文本层 */
    subtitleText: string;
    /** 双语副轨文本（X11）：非空即在画面顶部另起一条纯文本条带，不参与 ASS 结构化渲染 */
    subtitleTextSecondary?: string;
    subtitle: SubtitleSettings;
    /** 当前激活轨道的 ASS 文档（MD-04 / 决策 Y4）；纯文本轨为 `null` */
    assDoc?: AssDocument | null;
    /** 字幕整体偏移（秒） */
    subtitleOffsetSec?: number;
    /** 每帧读当前播放时刻（秒），供 ASS 层做按帧动画 */
    readSubtitleTime?: () => number;
    /** 画面亮度 0~100 */
    brightness: number;
    /** 是否用遮罩表达亮度（Web / 原生能力缺失）；false 时遮罩恒透明 */
    mask: boolean;
    /** 是否横屏/全屏布局 */
    immersive?: boolean;
    /** 氛围光开关（C-09） */
    ambilightEnabled?: boolean;
    /** 氛围光强度 0~100 */
    ambilightIntensity?: number;
    /** 当前是否原生引擎：原生 surface 在 WebView 之下，DOM 里不会有 video */
    nativeEngine?: boolean;
  }>(),
  {
    assDoc: null,
    subtitleTextSecondary: '',
    subtitleOffsetSec: 0,
    readSubtitleTime: undefined,
    immersive: false,
    ambilightEnabled: false,
    ambilightIntensity: 85,
    nativeEngine: false,
  },
);

const emit = defineEmits<{ (e: 'ambilight-blocked', reason: AmbilightBlockReason): void }>();

const subtitleClasses = computed(() => [
  'subtitle-overlay',
  SUBTITLE_SIZE_CLASS[props.subtitle.size],
  {
    'subtitle-overlay--yellow': props.subtitle.color === 'yellow',
    'subtitle-overlay--no-bg': props.subtitle.background === 'none',
  },
]);

/**
 * 副轨与主轨共用字号/颜色/描边（同一份面板设置），只换锚边到画面顶部（X11 / 决策 D2）。
 * 刻意复用 `.subtitle-overlay` 而不是新写一个类：两条轨该长得一样，样式也只该有一处真相。
 */
const secondarySubtitleClasses = computed(() => [
  'subtitle-overlay',
  SUBTITLE_SIZE_CLASS[props.subtitle.size],
  {
    'subtitle-overlay--yellow': props.subtitle.color === 'yellow',
    'subtitle-overlay--no-bg': props.subtitle.background === 'none',
    'subtitle-overlay--top': true,
  },
]);

/** 遮罩不透明度：0~0.8（设计规范 2.7：最多压到 80%，保留 20% 亮度）；背光模式下恒为 0 */
const dimOpacity = computed(() => (props.mask ? brightnessToDimOpacity(props.brightness) : 0));

const hostEl = useTemplateRef<HTMLElement>('host');
const glowEl = useTemplateRef<HTMLCanvasElement>('glow');
const ambilightOn = computed(() => props.ambilightEnabled);
const ambilightLevel = computed(() => props.ambilightIntensity);
const { blocked } = useAmbilight({
  host: hostEl,
  canvas: glowEl,
  enabled: ambilightOn,
  intensity: ambilightLevel,
  native: computed(() => props.nativeEngine),
});
watch(blocked, (reason) => {
  if (reason) emit('ambilight-blocked', reason);
});
</script>

<template>
  <div
    class="player-surface"
    :class="{
      'player-surface--immersive': immersive,
      'player-surface--ambilight': ambilightEnabled,
    }"
  >
    <!-- 氛围光：画在视频之下，只有信箱区透出来（视频底色由 CSS 改为透明） -->
    <canvas
      v-if="ambilightEnabled"
      ref="glow"
      class="player-surface__ambilight"
      data-ambilight-canvas
      aria-hidden="true"
    />

    <!-- 视频容器：PlayerController.mount 挂到这里 -->
    <div ref="host" class="player-surface__host" data-player-host />

    <!-- 亮度遮罩：仅手势改亮度时可见，不拦截事件 -->
    <div
      class="player-surface__dim"
      data-dim-layer
      :style="{ opacity: String(dimOpacity) }"
      aria-hidden="true"
    />

    <!-- 字幕叠加层：ASS 轨走独立渲染通道（决策 Y4），纯文本层同时收起，
         否则同一条字幕会被拼平文本和结构化层各画一遍 -->
    <AssSubtitleLayer
      v-if="assDoc && readSubtitleTime"
      :doc="assDoc"
      :subtitle="subtitle"
      :offset-sec="subtitleOffsetSec"
      :read-time="readSubtitleTime"
    />
    <div v-else-if="subtitleText" :class="subtitleClasses" aria-live="off">
      <span>{{ subtitleText }}</span>
    </div>

    <!-- 双语副轨（X11）：主轨留在底部，副轨钉在画面顶部，两个条带天然不重叠。
         副轨只走纯文本通道——ASS 副轨的样式、定位与卡拉 OK 不还原，但那条轨存过的
         编码档与独立偏移照常生效（读的都是同一份 cue）。 -->
    <div v-if="subtitleTextSecondary" :class="secondarySubtitleClasses" aria-live="off">
      <span>{{ subtitleTextSecondary }}</span>
    </div>

    <slot />
  </div>
</template>

<style scoped>
.player-surface {
  position: relative;
  width: 100%;
  height: 100%;
  background-color: var(--color-bg-sunken);
  overflow: hidden;
}

.player-surface__host {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

/*
 * 氛围光层：DOM 里排在视频容器之前，靠绘制顺序自然落到画面之下。
 * blur 是合成层里的滤镜，逐帧只改画布内容、不改这个属性。
 */
.player-surface__ambilight {
  position: absolute;
  /* 向外溢出一点：黑边不只是被染色，光要推到屏幕边缘才有"溢出机身"的感觉 */
  inset: -6%;
  filter: blur(34px) saturate(1.45);
  opacity: 0.9;
  pointer-events: none;
  transition: opacity var(--duration-slow) var(--ease-standard);
}

.player-surface__host :deep(video) {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background-color: #000;
}

/* 视频底色透明：光晕只在信箱区透出，画面本体不受影响。
   权重必须高于上面那条 #000：同权重时后写的会赢，光晕会被视频自己的黑底整块遮住 */
.player-surface--ambilight .player-surface__host :deep(video) {
  background-color: transparent;
}

.player-surface__dim {
  position: absolute;
  inset: 0;
  background-color: #000;
  pointer-events: none;
  transition: opacity var(--duration-fast) var(--ease-standard);
}

.player-surface--immersive .subtitle-overlay {
  bottom: calc(var(--space-8) + var(--safe-bottom));
  left: max(12%, var(--safe-left));
  right: max(12%, var(--safe-right));
}

/* 副轨换锚边：`bottom` 必须显式放开，否则上面那条继承下来的底锚会把顶轨拽回画面下方。
   写在同权重之后，靠顺序压过 `.player-surface--immersive .subtitle-overlay`。 */
.player-surface--immersive .subtitle-overlay--top {
  bottom: auto;
  top: calc(var(--space-8) + var(--safe-top));
}
</style>
