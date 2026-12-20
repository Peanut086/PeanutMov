<script setup lang="ts">
/**
 * 本地作品列表（HM-02B 批次 D + MD-01 批次 C/D + MD-03 批次 B/C）
 *
 * 用列表而不是海报墙：这一批的封面仍然只是「目录里那张小图」，一部剧的目录有没有图、
 * 图是不是剧照，质量参差到不足以撑起一面墙；列表恰好能把这一批真说得清的事实
 * （目录名、文件数、字幕、可用性、扫描时间、识别结果）平铺出来。
 *
 * 封面位三种状态，占位方块只有一个（MD-03 批次 B）：有地址 → 图；有身份但还在读 → 同一块
 * 占位（不闪骨架屏，也不闪一张生成的片名海报）；没有身份或确实读不出 → 还是这块占位。
 * 「等着」与「没有」在列表上给同一个视觉，差别只在**不重复发请求**：负账由
 * `localPosterCache` 记，翻页回来不会重新读一遍。
 *
 * 整行不冒泡点击（识别确认 / 换封面两个按钮的落点要清楚）：PL-01 起标题是可点按钮，
 * 打开「选集 + 选版本」面板，由面板决定是给出一个具体文件还是直接起播。
 *
 * 「收进片单」是第三个按钮（HI-02 批次 D），借同一套外观但语义不同：它不要面板参数，弹层要的是
 * 作品快照本身，所以 `collect` 把整行 `item` 原样交出去，线索由调用方拼——`workId` 是本机身份，
 * 只在当前设备的路由里有效，跨设备由备份导出侧剥掉（决策 U1）。
 *
 * 缺字段就说缺：`mediaKind` / `year` / `episodeCount` / `versionCount` 为 `null` 时
 * 不猜默认值——`0` 或 `'其它'` 会把「没接入」渲染成「这片子没有集数/不是任何类型」。
 *
 * B2：这一列按窗口渲染。行数由游标续页累积（每页 30，扫描上限 2 万行），翻到几十页就是
 * 上千行 DOM；行高又不等（徽标会折行），所以走测量式虚拟滚动 `useMeasuredRows`。
 * 决策 Y5 要的两件事都在这里落地：量级边界由 `rows.length` 与滚动条真实反映，行高不定由
 * 逐行测量兜住——不再依赖「行高可公式推导」。
 */
import { computed } from 'vue';
import PosterImage from '@/components/common/PosterImage.vue';
import { MEDIA_TYPE_LABELS } from '@/components/common/format';
import { useMeasuredRows } from '@/components/media/useMeasuredRows';
import { useLocalPosterUrls } from '@/composables/useLocalPosters';
import { formatRelativeTime } from '@/shared/time';
import type { LocalParseReviewTarget, LocalPosterTarget, LocalWorkListItem } from '@/types/libraryQuery';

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
  (e: 'poster', target: LocalPosterTarget): void;
  (e: 'versions', target: { workId: string; title: string }): void;
  (e: 'collect', item: LocalWorkListItem): void;
}>();

/** 没有可用封面时的字形：与「这一格没有图」这件事对齐，不放假海报 */
const POSTER_MARK = '—';

const localPosters = useLocalPosterUrls(computed(() => props.items));

/** 估高 = 封面位 108（72 宽、2:3）+ 上下内边距 24；行间距是 `.work-list` 的 8px gap */
const { listRef, rows: windowedItems, padTop, padBottom } = useMeasuredRows(
  computed(() => props.items),
  { keyOf: (item) => item.workId, estimate: 132, gap: 8 },
);

const rows = computed(() =>
  windowedItems.value.map((item) => ({
    item,
    rootName: props.rootNames?.[item.rootIds[0] ?? ''] ?? null,
    kindLabel: item.mediaKind ? MEDIA_TYPE_LABELS[item.mediaKind] : null,
    scanLabel: formatRelativeTime(item.lastScannedAt) || null,
    /** 用户确认过的那几格才打标：`medium` 是推断出来的，不是谁认定的，不占位置 */
    confirmed: item.parseConfidence === 'user',
    /** 封面是你指定的（不是同名图/第一张推出来的）：徽标文案与「改」这个动作都要跟着变 */
    posterManual: item.poster?.source === 'user',
  })),
);
// `posterUrl` 刻意不在上面这个 computed 里取：地址是逐张异步结算的，塞进 `rows` 就等于
// 「每结算一张图 → 整表重算一遍」，行数越多越亏。模板逐行读 `posterUrlOf` 后，一次结算
// 只让渲染这条的 effect 重跑（`rows` 不动），与 LocalPosterSheet 的读法保持一致。
// 同理，`rows` 现在只覆盖窗口内的行：整表映射这件事在窗口之后才发生。
</script>

<template>
  <ul
    ref="listRef"
    class="work-list"
    aria-label="本地作品列表"
    :style="{ paddingTop: padTop + 'px', paddingBottom: padBottom + 'px' }"
  >
    <li
      v-for="{ item, rootName, kindLabel, scanLabel, confirmed, posterManual } in rows"
      :key="item.workId"
      class="work-row"
      :data-vrow="item.workId"
    >
      <!-- 地址是会话级的 `blob:`，取不到就是 null；容器 aria-hidden 着，所以不重复念一遍片名 -->
      <div class="work-row__poster" aria-hidden="true">
        <PosterImage
          v-if="localPosters.posterUrlOf(item)"
          :src="localPosters.posterUrlOf(item)"
          :alt="item.title"
          :rounded="false"
        />
        <span v-else class="work-row__poster-mark">{{ POSTER_MARK }}</span>
      </div>

      <div class="work-row__body">
        <div class="work-row__head">
          <button
            class="work-row__title work-row__title--action"
            type="button"
            :aria-label="`为 ${item.title} 选择集数与文件版本`"
            @click="emit('versions', { workId: item.workId, title: item.title })"
          >
            {{ item.title }}
          </button>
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

        <div class="work-row__tags">
          <span v-if="item.hasSubtitle" class="work-tag work-tag--ok">有匹配字幕</span>
          <span v-if="item.hasMissing" class="work-tag work-tag--warn">有缺失文件</span>
          <span v-if="item.hasPermissionIssue" class="work-tag work-tag--bad">需补充授权</span>
          <span v-if="confirmed" class="work-tag work-tag--ok">已按你的确认显示</span>
          <span v-if="posterManual" class="work-tag work-tag--ok">封面由你指定</span>
          <button
            v-if="item.needsReviewCount > 0"
            class="work-tag work-tag--review"
            type="button"
            :aria-label="`有 ${item.needsReviewCount} 个文件的识别结果待确认，打开确认面板`"
            @click="emit('review', { rootId: item.rootIds[0] ?? '', dirPath: item.dirPath, title: item.title })"
          >
            {{ item.needsReviewCount }} 个待确认
          </button>
          <!-- 每行都给入口：目录里没图（或挑错了）正是需要手动指定的那个原因，
               只给「有封面的行」挂按钮会把最需要修的那些留在够不着的地方 -->
          <button
            class="work-tag work-tag--poster"
            type="button"
            :aria-label="`为 ${item.title} 指定封面，打开换封面面板`"
            @click="emit('poster', { rootId: item.rootIds[0] ?? '', dirPath: item.dirPath, title: item.title })"
          >
            {{ posterManual ? '改封面' : '换封面' }}
          </button>
          <!-- 片单入口放这里而不是详情页：这一行才是「本机有这部、我确认它就是我要的」那个现场，
               而本地目录在源侧详情页压根不存在 -->
          <button
            class="work-tag work-tag--collect"
            type="button"
            :aria-label="`把 ${item.title} 收进片单，选择归到哪张单`"
            @click="emit('collect', item)"
          >
            收进片单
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

/* 封面位：2:3，与海报卡同比例。没图时这块底色 + 破折号就是「这一格没有可用的图」 */
.work-row__poster {
  position: relative;
  flex: none;
  width: 72px;
  aspect-ratio: 2 / 3;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  /* 圆角要真的把图切掉：PosterImage 自己不再收圆角，否则方图压在圆块上会露角 */
  overflow: hidden;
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
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.work-row__title--action:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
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

/* 这三个徽标是这一行仅有的可点元素：外观与其它标签同级，但要有按压反馈和 44 的命中区（规范 §12.1） */
.work-tag--review,
.work-tag--poster,
.work-tag--collect {
  position: relative;
  border: 1px solid var(--color-border-strong);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  transition: var(--transition-color);
}

.work-tag--review::after,
.work-tag--poster::after,
.work-tag--collect::after {
  content: '';
  position: absolute;
  inset: -8px 0;
}

.work-tag--review:active,
.work-tag--poster:active,
.work-tag--collect:active {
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
