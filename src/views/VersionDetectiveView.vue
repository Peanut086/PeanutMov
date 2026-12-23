<script setup lang="ts">
/**
 * 版本侦探（F10）
 *
 * 这一页只回答一个问题：同一集的这几个版本，**凭什么选这个**。所以它不是一张海报墙，也不是
 * 换源面板——一列一个版本，摊开五个维度的分数、成因和证据档，让人看得见"这次凭什么"。
 *
 * 三条口径写在界面上，不只写在代码里：
 * 1. **进来不发请求**。默认只读本机已经落库的事实（片库版本、下载产物、详情缓存的线路与分集、
 *    线路健康记忆、F05 体检结论）。要看全部源得点「把所有源都摆出来」，那一步会走聚合自己的
 *    网络路径，且限到 `DETECTIVE_MAX_SOURCES` 个源。
 * 2. **没探到 ≠ 不合格**。档案不全的版本照样列出，读数以「实测 / 推断 / 未探到」三档标出，
 *    页面顶部的说明区常驻，把"这台设备没抽帧能力""样本太少"这类降级讲明白。
 * 3. **推荐 ≠ 处置**。本页不删、不覆盖、不改写任何版本；要清理文件请回片库那边做。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import VersionCompareCard from '@/components/detail/VersionCompareCard.vue';
import { versionDetectiveService } from '@/services/versionDetectiveService';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { DetectiveReport } from '@/types';

const route = useRoute();
const router = useRouter();

const report = ref<DetectiveReport | null>(null);
const loading = ref(true);
const errorText = ref<string | null>(null);
const busy = ref(false);
let controller: AbortController | null = null;

/** 查询参数是详情页 / 版本面板带过来的：`workId` 与 `mediaId` 至少一个，集号两种口径都收 */
const target = computed(() => ({
  workId: text('workId'),
  mediaId: text('mediaId'),
  title: text('title'),
  year: number('year'),
  episodeNumber: number('ep'),
  episodeKey: text('episodeKey'),
}));

const hasTarget = computed(() => !!target.value.workId || !!target.value.mediaId);
const rows = computed(() => report.value?.rows ?? []);
const bestId = computed(() => report.value?.best ?? null);
const cacheNote = computed(() => {
  const rep = report.value;
  if (!rep) return null;
  return rep.fromCache
    ? `这是${sinceText(rep.probedAt)}的比较结果，判据没变就不重探一次`
    : '刚重新看过一遍本机记录';
});
const permissionHint = computed(() =>
  rows.value.some((row) => row.profile.availability === 'permission_required')
    ? '有文件在但读不到：这个目录的访问授权掉了，去「设置 → 存储与片库」重新授权后回来点「重新比较」。'
    : null,
);
const emptyHint = computed(() => {
  const rep = report.value;
  if (!rep || rows.value.length > 0) return null;
  if (!rep.hasLibrary && !rep.hasDownload && !rep.hasOnline) {
    return '这一集没有可比的东西：片库里没有文件、没有下载产物，本机也没存下任何在线线路的详情。先在详情页打开一次这一集，再回来看。';
  }
  return '没凑出可比较的版本。';
});

onMounted(() => {
  void load({});
});

onBeforeUnmount(() => {
  controller?.abort();
  controller = null;
});

function text(key: string): string | null {
  const value = route.query[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function number(key: string): number | null {
  const raw = text(key);
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function sinceText(at: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.round(minutes / 60)} 小时前`;
}

async function load(options: { force?: boolean; expand?: boolean }): Promise<void> {
  controller?.abort();
  controller = new AbortController();
  if (!hasTarget.value) {
    loading.value = false;
    errorText.value = '少了作品标识，这一页不知道该比较哪一集。请从详情页或版本面板进来。';
    return;
  }
  loading.value = true;
  errorText.value = null;
  busy.value = options.force === true || options.expand === true;
  try {
    report.value = await versionDetectiveService.report(target.value, {
      force: options.force,
      expand: options.expand,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller?.signal.aborted) return;
    logger.warn('detective_view_failed', { message: toErrorShape(error).message });
    errorText.value = toErrorShape(error).message;
  } finally {
    busy.value = false;
    loading.value = false;
  }
}

/**
 * 「播这个版本」只把本机身份交回既有起播入口（播放器自己解析地址），
 * 这一页不碰 URL、不碰 cookie——画像里本来也没有它们。
 */
function onPlay(versionId: string): void {
  const rep = report.value;
  const row = rep?.rows.find((item) => item.profile.versionId === versionId);
  if (!rep || !row) return;
  const { kind, play } = row.profile;
  if (kind === 'library') {
    if (!rep.workId || !play.fileId) return;
    void router.push({
      name: 'player',
      params: { mediaId: rep.workId },
      query: { local: '1', work: rep.workId, ep: rep.episodeKey ?? 'movie', file: play.fileId },
    });
    return;
  }
  if (!rep.mediaId || !play.episodeId) return;
  void router.push({
    name: 'player',
    params: { mediaId: rep.mediaId, episodeId: play.episodeId },
    query: kind === 'download' ? { local: '1', ...(play.lineId ? { lineId: play.lineId } : {}) } : {},
  });
}
</script>

<template>
  <main class="det-page" data-route="version-detective">
    <AppHeader title="版本侦探" back>
      <template #actions>
        <button
          class="det-btn"
          type="button"
          data-test="detective-force"
          :disabled="loading || busy || !hasTarget"
          @click="load({ force: true })"
        >
          重新比较
        </button>
      </template>
    </AppHeader>

    <div class="det-body" data-scroll="page">
      <!-- 已有结论时重算不空屏：旧结果留在原处，另起一行说明正在按最新记录重算 -->
      <p v-if="loading && !report" class="det-loading" role="status" data-test="detective-loading">
        正在翻本机记录……
      </p>
      <div
        v-if="errorText"
        class="det-state"
        :class="hasTarget ? 'det-state--error' : 'det-state--guide'"
        role="alert"
        data-test="detective-error"
      >
        <span class="det-state__mark" aria-hidden="true">{{ hasTarget ? '!' : '↩' }}</span>
        <p class="det-state__text">{{ errorText }}</p>
        <button v-if="!hasTarget" class="det-btn" type="button" @click="router.back()">回上一页</button>
      </div>

      <template v-if="report">
        <section class="det-card">
          <h2 class="det-title" data-test="detective-title">
            {{ report?.title || '未命名作品' }}
            <span v-if="report?.episodeLabel" class="det-ep">{{ report.episodeLabel }}</span>
          </h2>
          <p v-if="cacheNote" class="det-sub" data-test="detective-cache">{{ cacheNote }}</p>
          <p v-if="busy" class="det-sub" role="status" data-test="detective-busy">正在按最新的本机记录重算……</p>
          <p class="det-note" data-test="detective-notice">
            这一步只读本机已有记录，<strong>不会去探测任何源</strong>；分数是排序依据，不是处置建议——
            <span class="det-strong">本页不会删除、覆盖或改写任何版本</span>，要清理文件请回片库。
          </p>
          <p v-if="permissionHint" class="det-gate" data-test="detective-permission">{{ permissionHint }}</p>
          <ul v-if="report?.disclosures.length" class="det-disclosures" data-test="detective-disclosures">
            <li v-for="(line, index) in report.disclosures" :key="index">{{ line }}</li>
          </ul>
        </section>

        <div v-if="emptyHint" class="det-empty" data-test="detective-empty">
          <EmptyState
            variant="search"
            title="这一集还没有可比的东西"
            :description="emptyHint"
            action-text="回上一页"
            @action="router.back()"
          />
        </div>

        <ul v-else class="det-list">
          <VersionCompareCard
            v-for="row in rows"
            :key="row.profile.versionId"
            :row="row"
            :best="row.profile.versionId === bestId"
            :busy="busy"
            @play="onPlay"
          />
        </ul>

        <div v-if="rows.length" class="det-foot">
          <button
            class="det-btn det-btn--wide"
            type="button"
            data-test="detective-expand"
            :disabled="busy"
            @click="load({ force: true, expand: true })"
          >
            把所有源都摆出来
          </button>
          <p class="det-foot-note">
            这一条会走跨源聚合（最多 6 个源，每个源最多一次分集请求），慢网下要等几秒；不点它就只用本机记录。
          </p>
        </div>
      </template>
    </div>
  </main>
</template>

<style scoped>
.det-page {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--color-bg-base);
}

.det-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
}

.det-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
}

.det-title {
  margin: 0;
  font: var(--text-title-3);
  letter-spacing: var(--letter-spacing-tight);
  color: var(--color-text-primary);
}

.det-ep {
  margin-left: var(--space-2);
  font: var(--text-caption);
  font-weight: 400;
  color: var(--color-text-secondary);
}

.det-sub {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.det-note {
  margin: 0;
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

/* 一段话里两级强调（粗体 + 品牌色）只会互相抵消：收成一档中性加重 */
.det-note strong,
.det-strong {
  color: var(--color-text-primary);
  font-weight: var(--font-weight-medium);
}

.det-gate {
  margin: 0;
  padding: var(--space-3);
  border-left: 3px solid var(--color-warning);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: var(--color-warning-soft);
  font: var(--text-caption);
  line-height: 1.55;
  color: var(--color-text-secondary);
}

/* reset.css 把 list-style 全清了，只留缩进等于悬空一段话：补一个安静的点 */
.det-disclosures {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  font: var(--text-caption);
  line-height: 1.55;
  color: var(--color-text-tertiary);
}

.det-disclosures li {
  display: flex;
  gap: var(--space-2);
}

.det-disclosures li::before {
  content: '';
  flex: none;
  width: 3px;
  height: 3px;
  margin-top: 0.55em;
  border-radius: 50%;
  background: var(--color-text-disabled);
}

.det-loading {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.det-state {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-card);
  background: var(--color-bg-surface);
}

.det-state__mark {
  flex: none;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-full);
  font-size: var(--font-size-12);
  font-weight: var(--font-weight-semibold);
}

.det-state__text {
  flex: 1;
  min-width: 0;
  margin: 0;
  font: var(--text-body);
  line-height: 1.55;
}

.det-state--error {
  background: var(--color-danger-soft);
}

.det-state--error .det-state__mark {
  background: var(--color-danger);
  color: var(--color-text-on-brand);
}

.det-state--error .det-state__text {
  color: var(--color-danger);
}

.det-state--guide {
  border: 1px solid var(--color-border);
}

.det-state--guide .det-state__mark {
  background: var(--color-bg-pressed);
  color: var(--color-text-secondary);
}

.det-state--guide .det-state__text {
  color: var(--color-text-secondary);
}

.det-empty {
  display: flex;
  justify-content: center;
}

.det-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.det-foot {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.det-foot-note {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 与其他 F 页头部动作按钮同一档：这一页不需要第二个视觉重量 */
.det-btn {
  min-height: 40px;
  align-self: center;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-elevated);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.det-btn:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.det-btn--wide {
  align-self: flex-start;
}

.det-btn:disabled {
  opacity: 0.6;
}
</style>
