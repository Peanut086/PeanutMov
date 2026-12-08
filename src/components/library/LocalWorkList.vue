<script setup lang="ts">
/**
 * 本地作品列表（HM-02B 批次 D + MD-01 批次 C/D）
 *
 * 用列表而不是海报墙：本批的封面来源还没接入（MD-03），`posterUrl` 恒为 `null`，
 * 海报墙只会把「还不知道有没有图」放大成一片骨架屏；列表恰好能把这一批真说得清的事实
 * （目录名、文件数、字幕、可用性、扫描时间、识别结果）平铺出来。
 *
 * 整行刻意不可点（PL-01 未接入）：投影里的目录不是可播通道，点开一个必然报错的播放器
 * 比不给入口更糟。唯一的按钮是「N 个待确认」——它开的是识别确认面板，与播放无关，
 * 所以这行仍然不冒泡点击、不带 `a`。
 *
 * 缺字段就说缺：`mediaKind` / `year` / `episodeCount` / `versionCount` 为 `null` 时
 * 不猜默认值——`0` 或 `'其它'` 会把「没接入」渲染成「这片子没有集数/不是任何类型」。
 */
import { computed } from 'vue';
import { MEDIA_TYPE_LABELS } from '@/components/common/format';
import { formatRelativeTime } from '@/shared/time';
import type { LocalParseReviewTarget, LocalWorkListItem } from '@/types/libraryQuery';

const props = withDefaults(
  defineProps<{
    items: LocalWorkListItem[];
    /** rootId → 目录名，取自 `localRootService`；取不到就不显示归属，不用 id 凑数 */
    rootNames?: Record<string, string> | null;
  }>(),
  { rootNames: null },
);

const emit = defineEmits<{
  (e: 'review', target: LocalParseReviewTarget): void;
}>();

/** 封面占位里的字形：与「还没有封面来源」这件事对齐，不放假海报 */
const POSTER_MARK = '—';

const rows = computed(() =>
  props.items.map((item) => ({
    item,
    rootName: props.rootNames?.[item.rootIds[0] ?? ''] ?? null,
    kindLabel: item.mediaKind ? MEDIA_TYPE_LABELS[item.mediaKind] : null,
    scanLabel: formatRelativeTime(item.lastScannedAt) || null,
    /** 确认徽标只在「用户确实点过某条」时出现：`medium` 是推断出来的，不是谁认定的，不占位置 */
    confirmed: item.parseConfidence === 'user',
  })),
);
</script>

<template>
  <ul class="work-list" aria-label="本地作品列表">
    <li v-for="{ item, rootName, kindLabel, scanLabel, confirmed } in rows" :key="item.workId" class="work-row">
      <div class="work-row__poster" aria-hidden="true">
        <span class="work-row__poster-mark">{{ POSTER_MARK }}</span>
      </div>

      <div class="work-row__body">
        <div class="work-row__head">
          <p class="work-row__title">{{ item.title }}</p>
          <span v-if="rootName" class="work-row__root">{{ rootName }}</span>
        </div>

        <p class="work-row__facts">
          <span>{{ item.fileCount }} 个视频</span>
          <span v-if="kindLabel">{{ kindLabel }}</span>
          <span v-if="item.year">{{ item.year }}</span>
          <span v-if="item.episodeCount !== null">{{ item.episodeCount }} 集</span>
          <span v-if="item.versionCount !== null">{{ item.versionCount }} 个版本</span>
        </p>

        <p class="work-row__meta">
          <span v-if="scanLabel">扫描于 {{ scanLabel }}</span>
        </p>

        <div
          v-if="item.hasSubtitle || item.hasMissing || item.hasPermissionIssue || confirmed || item.needsReviewCount > 0"
          class="work-row__tags"
        >
          <span v-if="item.hasSubtitle" class="work-tag work-tag--ok">有匹配字幕</span>
          <span v-if="item.hasMissing" class="work-tag work-tag--warn">有缺失文件</span>
          <span v-if="item.hasPermissionIssue" class="work-tag work-tag--bad">需补充授权</span>
          <span v-if="confirmed" class="work-tag work-tag--ok">已按你的确认显示</span>
          <button
            v-if="item.needsReviewCount > 0"
            class="work-tag work-tag--review"
            type="button"
            :aria-label="`有 ${item.needsReviewCount} 个文件的识别结果待确认，打开确认面板`"
            @click="emit('review', { rootId: item.rootIds[0] ?? '', dirPath: item.dirPath, title: item.title })"
          >
            {{ item.needsReviewCount }} 个待确认
          </button>
        </div>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.work-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.work-row {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
}

/* 16:9 占位：与海报卡同比例，将来接上 MD-03 只是把块里的占位换成 PosterImage */
.work-row__poster {
  position: relative;
  flex: none;
  width: 72px;
  aspect-ratio: 2 / 3;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-disabled);
}

.work-row__poster-mark {
  font: var(--text-label);
}

.work-row__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.work-row__head {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.work-row__title {
  flex: 1;
  min-width: 0;
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 同名目录跨根是常态（workId 含 rootId），归属名只在旁边轻描一句 */
.work-row__root {
  flex: none;
  max-width: 40%;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.work-row__facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.work-row__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.work-row__tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.work-tag {
  padding: 2px var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

/* 徽标是这一行唯一的可点元素：外观与其它标签同级，但要有按压反馈和 44 的命中区（规范 §12.1） */
.work-tag--review {
  position: relative;
  border: 1px solid var(--color-border-strong);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  transition: var(--transition-color);
}

.work-tag--review::after {
  content: '';
  position: absolute;
  inset: -8px 0;
}

.work-tag--review:active {
  background-color: var(--color-brand-soft);
  border-color: var(--color-brand);
  color: var(--color-brand-text);
}

.work-tag--ok {
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.work-tag--warn {
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
}

.work-tag--bad {
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
}
</style>
