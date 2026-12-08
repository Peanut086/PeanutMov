<script setup lang="ts">
/**
 * ASS / SSA 字幕渲染层（MD-04 / 决策 Y4）
 *
 * 只做三件事：量自身尺寸当视口、每帧算一次可见事件的样式、把结果绑到 DOM。
 * 换算全在 `assRender.renderActiveAssCues` 里（纯函数，可单测），本组件不重复实现，
 * 否则「设计口径」就有两份，测试绿了界面照样错。
 *
 * 为什么自己起 rAF 而不吃 `player.currentTime`：ASS 的淡入、`\move`、卡拉 OK 要**按帧**
 * 求值，而 store 的时间是 timeupdate 的 4~10Hz，且 `subtitlechange` 只在文本变化时发——
 * 拿它当驱动，字不变的那段动画就停了。所以传进来的是 `readTime()`，每帧现读。
 *
 * 面板的字号/颜色/背景在这里是**叠加**（见 `assRender` 头注释），不是替换 ASS 自带样式。
 */
import { onBeforeUnmount, ref, watch } from 'vue';

import type { SubtitleSettings } from '@/types';
import { activeAssCues } from '@/player/AssConverter';
import { renderActiveAssCues, type AssViewport, type RenderedCue } from '@/player/assRender';
import type { AssDocument } from '@/player/assTypes';

const props = withDefaults(
  defineProps<{
    /** 当前激活轨道的 ASS 文档；`null` 表示纯文本轨（本层不渲染） */
    doc: AssDocument | null;
    subtitle: SubtitleSettings;
    /** 字幕整体偏移（秒），与纯文本通道同一口径 */
    offsetSec?: number;
    /** 每帧读当前播放时刻（秒） */
    readTime: () => number;
  }>(),
  { offsetSec: 0 },
);

const hostEl = ref<HTMLElement | null>(null);
const cues = ref<RenderedCue[]>([]);

let viewport: AssViewport = { width: 0, height: 0 };
let raf = 0;
let lastTime = Number.NaN;
let observer: ResizeObserver | null = null;

function measure(): void {
  const el = hostEl.value;
  if (!el) return;
  const next = { width: el.clientWidth, height: el.clientHeight };
  // 尺寸一变就必须重算：下面那个「时间没走就跳帧」的优化只认时间，暂停时转屏
  // 或首帧还没量到尺寸，会让字幕一直顶着旧视口算出的位置（甚至一帧都不出）。
  if (next.width !== viewport.width || next.height !== viewport.height) lastTime = Number.NaN;
  viewport = next;
}

function frame(): void {
  raf = 0;
  const doc = props.doc;
  if (!doc || !hostEl.value) {
    if (cues.value.length > 0) cues.value = [];
    lastTime = Number.NaN;
    return;
  }
  if (viewport.width <= 0 || viewport.height <= 0) measure();
  const t = props.readTime() + props.offsetSec;
  // 暂停、以及 seek 后停在同一帧：时间没走就不必重建一遍样式对象
  if (t !== lastTime) {
    lastTime = t;
    cues.value = renderActiveAssCues(doc, activeAssCues(doc, t), t, viewport, props.subtitle);
  }
  schedule();
}

function schedule(): void {
  if (raf) return;
  raf = requestAnimationFrame(frame);
}

function stop(): void {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
}

watch(
  () => [props.doc, props.subtitle, props.offsetSec] as const,
  ([doc]) => {
    lastTime = Number.NaN;
    if (!doc) {
      cues.value = [];
      stop();
      return;
    }
    measure();
    schedule();
  },
  { immediate: true },
);

// ResizeObserver 在部分测试环境（happy-dom 旧版）缺失：量不到就退回每帧 measure，
// 反正 `viewport` 尺寸为 0 时 `renderActiveAssCues` 自己会回空表。
if (typeof ResizeObserver !== 'undefined') {
  observer = new ResizeObserver(() => measure());
  watch(hostEl, (el) => {
    if (!el) {
      observer?.disconnect();
      return;
    }
    observer?.observe(el);
    measure();
  });
}

onBeforeUnmount(() => {
  stop();
  observer?.disconnect();
  observer = null;
});
</script>

<template>
  <div v-if="doc" ref="hostEl" class="ass-subtitle-layer" data-ass-layer>
    <div v-for="cue in cues" :key="cue.key" class="ass-subtitle-layer__cue" :style="cue.box">
      <span
        v-for="(span, spanIdx) in cue.spans"
        :key="spanIdx"
        class="ass-subtitle-layer__span"
        :class="{ 'ass-kara': span.karaoke }"
        :style="span.style"
      >
        <template v-if="span.karaoke">
          <span class="ass-kara__base">{{ span.text }}</span>
          <span
            class="ass-kara__fill"
            :style="{ width: `${(span.karaoke.progress * 100).toFixed(2)}%`, color: span.karaoke.fillColor }"
            >{{ span.text }}</span
          >
        </template>
        <template v-else>{{ span.text }}</template>
      </span>
    </div>
  </div>
</template>

<style scoped>
.ass-subtitle-layer {
  position: absolute;
  inset: 0;
  /* 叠加层不吃事件：任何一次点到字幕上都该落到播放器的点按唤出控制条上 */
  pointer-events: none;
  overflow: hidden;
  z-index: var(--z-sub);
  line-height: 1.15;
}

.ass-subtitle-layer__cue {
  /* 定位、对齐、层级全部由 assRender 的 box 给出，这里不写任何会覆盖它的属性 */
  min-width: 0;
}

.ass-kara {
  position: relative;
  display: inline-block;
}

.ass-kara__base {
  display: block;
}

.ass-kara__fill {
  position: absolute;
  left: 0;
  top: 0;
  display: block;
  overflow: hidden;
  white-space: pre;
}
</style>
