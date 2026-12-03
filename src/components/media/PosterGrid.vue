<script setup lang="ts">
/**
 * 海报墙网格（设计规范 6.4）
 *
 * - 列数走 `--layout-grid-columns`（2/3/4 响应式），不写死列宽
 * - 2:3 海报、gap 12/16、行间距含标题区
 * - 骨架数量 = 首屏可见数量（默认 6）
 * - REV-11：条目超过 `VIRTUALIZE_MIN_ROWS` 行时启用窗口化渲染（见
 *   `useVirtualGrid`），把 DOM 节点数限制在视口附近；小列表仍全量渲染
 * - G-B01：`flip` 打开后，同一批卡片换顺序会以 transform 位移过去（色相墙重排）。
 *   默认关闭——不传这个 prop 的调用方行为与之前逐字节一致。
 */
import { useTemplateRef } from 'vue';

import type { MediaItem } from '@/types';

import PosterCard from '@/components/media/PosterCard.vue';
import SkeletonPoster from '@/components/media/SkeletonPoster.vue';
import { useVirtualGrid } from '@/components/media/useVirtualGrid';
import { useFlipReorder } from '@/composables/useFlipReorder';
import type { PeekRequest } from '@/services/peekPreviewService';

const props = withDefaults(
  defineProps<{
    items: MediaItem[];
    loading?: boolean;
    /** 骨架数量 */
    skeletonCount?: number;
    /** 每项进度（mediaId → 0~1） */
    progressMap?: Record<string, number>;
    /** 已下载的 mediaId 集合 */
    downloadedIds?: string[];
    /** 是否显示副标题 */
    showMeta?: boolean;
    /** 关闭虚拟化（默认开启；测试与降级用） */
    virtual?: boolean;
    /**
     * 卡片入场动画（默认开启）。KeepAlive 页面回到前台时子树被重新插回文档，
     * CSS 动画会整批从头重播，转场里看起来就是「先空一屏再逐张弹出来」。
     */
    enterAnimation?: boolean;
    /** G-B01：顺序变化时做 FLIP 位移（只在同一批卡片重排时开启） */
    flip?: boolean;
    /** G-B02：长按走「原位放映」而不是长按菜单（透传给 PosterCard） */
    peek?: boolean;
  }>(),
  {
    loading: false,
    skeletonCount: 6,
    progressMap: () => ({}),
    downloadedIds: () => [],
    showMeta: true,
    virtual: true,
    enterAnimation: true,
    flip: false,
    peek: false,
  },
);

const emit = defineEmits<{
  (e: 'select', item: MediaItem): void;
  (e: 'longpress', item: MediaItem): void;
  (e: 'peek', payload: PeekRequest): void;
}>();

const gridEl = useTemplateRef<HTMLElement>('grid');

const { visibleItems, active, padTop, padBottom } = useVirtualGrid(() => gridEl.value ?? null, {
  items: () => props.items,
  columns: () => 2,
  paddingX: () => 0,
  showMeta: () => props.showMeta,
  enabled: () => props.virtual,
});

useFlipReorder({
  root: () => gridEl.value ?? null,
  source: () => props.items,
  enabled: () => props.flip,
});

function isDownloaded(id: string, list: string[]): boolean {
  return list.includes(id);
}
</script>

<template>
  <div ref="grid" class="poster-grid" :class="{ 'poster-grid--no-enter': !enterAnimation }" role="list">
    <template v-if="loading && items.length === 0">
      <SkeletonPoster v-for="n in skeletonCount" :key="`sk-${n}`" />
    </template>

    <!-- 虚拟化：上下两段占位撑开滚动高度，只渲染窗口内行（撑高走 padding，见样式段注释） -->
    <template v-else-if="active">
      <div
        class="poster-grid__viewport"
        :style="{ paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` }"
      >
        <div class="poster-grid__inner">
          <div
            v-for="(item, idx) in visibleItems"
            :key="item.id"
            class="poster-grid__cell"
            :data-flip-key="item.id"
            :style="{ '--i': idx }"
            role="listitem"
          >
            <PosterCard
              :item="item"
              :progress="progressMap[item.id] ?? 0"
              :downloaded="item.isDemo ? false : isDownloaded(item.id, downloadedIds)"
              :demo="item.isDemo"
              :show-meta="showMeta"
              :peek="peek"
              @select="emit('select', $event)"
              @longpress="emit('longpress', $event)"
              @peek="emit('peek', $event)"
            />
          </div>
        </div>
      </div>
    </template>

    <template v-else>
      <div
        v-for="(item, idx) in items"
        :key="item.id"
        class="poster-grid__cell"
        :data-flip-key="item.id"
        :style="{ '--i': idx }"
        role="listitem"
      >
        <PosterCard
          :item="item"
          :progress="progressMap[item.id] ?? 0"
          :downloaded="item.isDemo ? false : isDownloaded(item.id, downloadedIds)"
          :demo="item.isDemo"
          :show-meta="showMeta"
          :peek="peek"
          @select="emit('select', $event)"
          @longpress="emit('longpress', $event)"
          @peek="emit('peek', $event)"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.poster-grid {
  display: grid;
  grid-template-columns: repeat(var(--layout-grid-columns), minmax(0, 1fr));
  column-gap: var(--layout-grid-gap);
  row-gap: var(--space-4);
  padding-top: var(--space-3);
}

.poster-grid__cell {
  min-width: 0;
  animation: cell-enter 250ms var(--ease-decelerate) both;
  animation-delay: calc(var(--i, 0) * 40ms);
}

@keyframes cell-enter {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/* 从详情/别的 Tab 回来：卡片保持最终态，别让整屏重播入场 */
.poster-grid--no-enter .poster-grid__cell {
  animation: none;
}

/*
 * 虚拟化模式：外层只负责占位（高度 = 上方 + 窗口 + 下方），
 * 内层才是真正的网格。二者列数/间距一致，视觉与非虚拟化无差别。
 * 上撑段只能走 padding-top：`box-sizing: border-box` 下用 `height` 表达它，
 * 会被下撑的 padding-bottom 吞掉，窗口就钉在容器开头（真机实证见计划文档 §A10 实况）。
 */
.poster-grid__viewport {
  grid-column: 1 / -1;
  box-sizing: border-box;
}

.poster-grid__inner {
  display: grid;
  grid-template-columns: repeat(var(--layout-grid-columns), minmax(0, 1fr));
  column-gap: var(--layout-grid-gap);
  row-gap: var(--space-4);
}

@media (min-width: 600px) {
  .poster-grid {
    row-gap: var(--space-5);
  }

  .poster-grid__inner {
    row-gap: var(--space-5);
  }
}

@media (prefers-reduced-motion: reduce) {
  .poster-grid__cell {
    animation: none;
  }
}
</style>
