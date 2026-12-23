<script setup lang="ts">
/**
 * 更新雷达（F01）
 *
 * 这一页的主语是「我在追的剧」，不是搜索结果：一卡一部，念的是集数读数、上次检查的结论、
 * 下一次什么时候查，以及三个开关。没有海报墙——海报说不清「停在第 12 集、三天没查到新集」。
 *
 * 三条口径：
 * 1. **触发点只有三个**（冷启动 / 回前台 / 进本页），不做常驻定时器：后台轮询在 Android 上
 *    既会被省电策略杀掉，又会长期占着和点播同一批爬虫实例。进页时补一轮，所以「打开看一眼」
 *    就是用户能拿到的最新鲜度。
 * 2. **红点与通知各算各的**：通知被拒时事件照落库，`markSeen` 只管页内红点。
 *    进页即清红点，因此这里不显示「未读 N」这种会自己变脏的数。
 * 3. **让路要说人话**：一轮被离线/下载高峰/搜索在途挡下时，顶部念原因，而不是让列表静止不动
 *    假装在跑（`lastRound.skipped`）。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';

import AppHeader from '@/components/layout/AppHeader.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import RadarCard from '@/components/radar/RadarCard.vue';
import StateView from '@/components/common/StateView.vue';
import { useUpdateRadarStore } from '@/stores/updateRadarStore';
import { useToast } from '@/composables/useToast';
import { RADAR_MAX_WORKS } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import type { LoadState, UpdateRadarRecord } from '@/types';

const router = useRouter();
const radar = useUpdateRadarStore();
const toast = useToast();

/** 一次只放一张卡的开关写：整表重取会把正在点的卡片位置挪走，连着点会点到邻居 */
const busyKey = ref<string | null>(null);

const rows = computed<UpdateRadarRecord[]>(() => radar.records);
const viewState = computed<LoadState>(() => radar.state);
const capText = computed(() => `${rows.value.length}/${RADAR_MAX_WORKS} 部 · 只在启动、回前台、进本页时检查`);

const SKIP_TEXT: Record<string, string> = {
  offline: '当前离线，没有发起请求',
  busy: '前台正忙（播放 / 搜索 / 下载高峰），这一轮先让路',
  ttl: '都还没到检查时间',
  inflight: '已有一轮在跑，这一次并入它',
};

const skipText = computed(() => {
  const skipped = radar.lastRound?.skipped;
  return skipped && skipped !== 'empty' ? SKIP_TEXT[skipped] ?? null : null;
});

onMounted(() => {
  void boot();
});

/**
 * 进页顺序是 load → markSeen → 检查：先让界面有东西，再清红点，最后才发起后台侧路。
 * 反过来会让「清红点」跑在旧快照上，刚进页红点没清掉。
 * 台账读失败时停在这里：在未知状态上写 `seenAt`、再打一轮源，只会把一次读失败变成两笔脏账。
 */
async function boot(): Promise<void> {
  await radar.load();
  if (radar.state === 'error') return;
  await radar.markSeen();
  const result = await radar.check('page');
  if (result.updated > 0) toast.success(`发现 ${result.updated} 部有更新`);
}

async function checkAll(): Promise<void> {
  const result = await radar.check('page', { force: true });
  if (result.updated > 0) toast.success(`发现 ${result.updated} 部有更新`);
  else if (result.skipped) toast.info(SKIP_TEXT[result.skipped] ?? '这一轮没有发起检查');
  else if (result.failed > 0) toast.error(`${result.failed} 部检查未完成`);
  else toast.info('没有新集');
  // 强制检查会在后台写事件，重新清一次红点，否则刚看完的更新还挂着红点
  await radar.markSeen();
}

async function checkOne(row: UpdateRadarRecord): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = row.workKey;
  try {
    const mine = await radar.checkOne(row.workKey);
    if (mine.outcome === 'updated') toast.success(`《${row.title}》更新 ${mine.added} 集`);
    else if (mine.detail) toast.info(mine.detail);
    else toast.info(`《${row.title}》没有新集`);
  } finally {
    busyKey.value = null;
  }
}

async function setFlags(row: UpdateRadarRecord, patch: Partial<Pick<UpdateRadarRecord, 'enabled' | 'notify' | 'autoDownload'>>): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = row.workKey;
  try {
    await radar.setFlags(row.workKey, patch);
    if (patch.autoDownload) toast.info('新集会自动排进下载队列（仅 WiFi 由下载设置统一执法）');
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyKey.value = null;
  }
}

async function remove(row: UpdateRadarRecord): Promise<void> {
  if (busyKey.value) return;
  busyKey.value = row.workKey;
  try {
    const result = await radar.untrack(row.workKey);
    toast.success(`已取消追更《${row.title}》${result.canceled > 0 ? '，相关通知一并撤回' : ''}`);
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busyKey.value = null;
  }
}

function open(id: string): void {
  void router.push(`/detail/${encodeURIComponent(id)}`);
}
</script>

<template>
  <main class="radar-page" data-route="radar">
    <AppHeader title="更新雷达" back>
      <template #actions>
        <button class="radar-check" type="button" :disabled="radar.checking" @click="checkAll">
          {{ radar.checking ? '检查中…' : '全部检查' }}
        </button>
      </template>
    </AppHeader>

    <div class="radar-body" data-scroll="page">
      <StateView :state="viewState">
        <template #loading>
          <div class="radar-loading" role="status">
            <LoadingSpinner :size="24" />
            <span>正在读取追更记录…</span>
          </div>
        </template>

        <template #error>
          <ErrorState
            :error="radar.error ?? { code: 'E_DB', message: '追更记录读取失败', detail: null, retryable: true, httpStatus: null }"
            @retry="boot()"
          />
        </template>

        <template #empty>
          <EmptyState
            variant="favorite"
            title="还没有追的剧"
            description="在剧集详情页点「追这部剧」，App 就会在启动、回前台、进这一页时顺带看看有没有新集"
            action-text="去媒体库逛逛"
            @action="router.push('/library')"
          />
        </template>

        <!-- StateView 的 success 走默认插槽（它只在 loading/empty/error/offline 时渲染覆盖层），
             这里再套 `<template #success>` 会让整页在成功态什么都不渲染 -->
        <p class="radar-cap">{{ capText }}</p>
        <p v-if="skipText" class="radar-skip" role="status">{{ skipText }}</p>
        <ul class="radar-list">
          <RadarCard
            v-for="row in rows"
            :key="row.workKey"
            :record="row"
            :busy="radar.checking || busyKey !== null"
            @flags="(patch) => setFlags(row, patch)"
            @check="checkOne(row)"
            @remove="remove(row)"
            @open="open"
          />
        </ul>
      </StateView>
    </div>
  </main>
</template>

<style scoped>
.radar-page {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--color-bg-base);
}

.radar-check {
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: var(--color-bg-elevated);
  font: var(--text-label);
  color: var(--color-text-secondary);
}

.radar-check:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 2px;
}

.radar-check:disabled {
  opacity: 0.6;
}

.radar-body {
  flex: 1;
  padding: 0 max(var(--layout-page-padding-x), var(--safe-left)) var(--space-6);
}

.radar-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-6) 0;
  font-size: var(--font-size-12);
  color: var(--color-text-tertiary);
}

.radar-cap {
  margin: 0 0 var(--space-3);
  font-size: var(--font-size-11);
  line-height: 1.5;
  color: var(--color-text-tertiary);
}

.radar-skip {
  margin: 0 0 var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-left: 3px solid var(--color-warning);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  /* 浅色主题下 pressed 与 base 同色，页面级提示带会整条消失 */
  background: var(--color-warning-soft);
  font-size: var(--font-size-12);
  line-height: 1.55;
  color: var(--color-text-secondary);
}

.radar-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}
</style>
