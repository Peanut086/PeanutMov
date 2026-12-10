<script setup lang="ts">
/**
 * 修复队列卡（IM-04 批次 A）
 *
 * 只把读模型念成人话：**它不读库、不发起扫描、也不执行修复**。数据一律由父级给
 * （`localScanReportService` 的产出），这样批次 D 的报告页能原样复用这一块。
 *
 * 三条呈现纪律：
 *
 * 1. **每类都标出处**。`整根现算` / `本轮台账` / `未探测` 三种来源的可信度不同：
 *    台账的 `skippedByExt` 是扫描当场记的，整根现算是读索引算的，未探测就是没证据。
 *    混在一句话里念，用户分不清「库里真没有」和「今天没去看」，而这两件事的处置完全不同。
 * 2. **没有的类不占行，未知的类必须占行**。计数为 0 的类不摆出来（不然六行里有四行在说
 *    「没事」，真正的 12 条反而被冲淡）；计数为 `null` 的类摆出来写「未知」——
 *    这是「已核对的部分没有问题」与「没有问题」的区别，不能省。
 * 3. **全 0 时整块收起**。首页那张卡已经有五行状态，没有待处理就别再占一块版面；
 *    父级按 `hasNothingToDo` 决定行内文字，本组件自己 `v-if` 收起。
 *
 * 批次 C：被用户标「不再提醒」的条目在行内单独念一句「已忽略 N …」（量词按类，
 * 条与目录不混加），明细与建议动作都不再为它们摆出来；有任何忽略时给一个
 * 「查看已忽略 · 恢复」的入口，上抛 `open-ignored` 由父级跳转——本卡仍然不读库。
 */
import { computed } from 'vue';

import {
  LOCAL_REPORT_ISSUE_META,
  LOCAL_REPORT_ISSUE_ORDER,
  reportQueueHeadline,
  reportQueueTone,
} from '@/shared/localScanLabels';
import type { ScanStateTone } from '@/shared/localScanLabels';
import type {
  LocalReportIssueKind,
  LocalReportItem,
  LocalReportSummary,
  LocalRootReport,
} from '@/types';

const props = withDefaults(
  defineProps<{
    /** 跨根合并后的数字（`summarize` 的产出）；还没跑过时给 null */
    summary: LocalReportSummary | null;
    /** rootId → 单根报告，明细取样用 */
    reports: Record<string, LocalRootReport>;
    /** rootId → 展示名；缺省时念根路径末段都不猜，直接不标根名 */
    names?: Record<string, string>;
    loading?: boolean;
  }>(),
  { names: () => ({}), loading: false },
);

const emit = defineEmits<{
  /** 打开报告（批次 A 由父级跳扫描页，批次 D 改跳报告页） */
  (e: 'open'): void;
  /** 批次 C：打开已忽略清单（恢复入口）；批次 D 起跳报告页的已忽略区 */
  (e: 'open-ignored'): void;
}>();

/** `localScanLabels` 的五档色调落到本卡的四档 class（与就绪卡同一张映射表） */
const TONE_CLASS: Record<ScanStateTone, 'ok' | 'warn' | 'bad' | 'pending'> = {
  ok: 'ok',
  warn: 'warn',
  bad: 'bad',
  busy: 'pending',
  idle: 'pending',
};

/** 一块里最多取样几条目录名：再多就把「有几个、是哪几个」压成一堵字墙 */
const SAMPLE_LIMIT = 2;

/** 只有一根时不重复标根名，两根以上才需要说明「这条来自哪个根」 */
const showRootName = computed(() => Object.keys(props.reports).length > 1);

function firstSamples(kind: LocalReportIssueKind): { items: LocalReportItem[]; rootId: string } {
  for (const [rootId, report] of Object.entries(props.reports)) {
    if (report.status !== 'ready') continue;
    const items = report.categories[kind]?.items ?? [];
    if (items.length > 0) return { items: items.slice(0, SAMPLE_LIMIT), rootId };
  }
  return { items: [], rootId: '' };
}

interface QueueRow {
  kind: LocalReportIssueKind;
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'pending';
  source: string;
  /** 计数文案：`未知` 而不是 0 */
  value: string;
  sentence: string;
  samples: string;
  /** 明细只到目录粒度时的说明 */
  truncated: boolean;
  /** 已忽略的数量（`summarize` 按类合并）；0 = 这一类没有忽略 */
  ignored: number;
  /** 「已忽略 N …，不再列出」一行文案；没有忽略时为 null */
  ignoredText: string | null;
}

/**
 * 有话说才占行：计数为 0 跳过，`null`（没证据）保留。
 * `sentence` 取服务层给的 `note`（为什么只有计数 / 明细是什么粒度），
 * 没有保留意见时才退到标签表里的建议动作——「怎么修」不该盖掉「这条数据是怎么来的」。
 * 被忽略的条目：服务层已经把它们从明细与 note 里减掉了，这里只念一句剩下的量。
 */
const rows = computed<QueueRow[]>(() => {
  const summary = props.summary;
  if (!summary || !summary.ready) return [];
  const out: QueueRow[] = [];
  for (const kind of LOCAL_REPORT_ISSUE_ORDER) {
    const count = summary.counts[kind];
    if (count === 0) continue;
    const meta = LOCAL_REPORT_ISSUE_META[kind];
    const sample = count === null ? { items: [] as LocalReportItem[], rootId: '' } : firstSamples(kind);
    const note = Object.values(props.reports)
      .map((r) => r.categories[kind]?.note ?? null)
      .find((n): n is string => typeof n === 'string' && n.length > 0);
    const truncated = Object.values(props.reports).some(
      (r) => r.categories[kind]?.truncated === true,
    );
    const ignored = summary.ignored[kind] ?? 0;
    out.push({
      kind,
      label: meta.label,
      tone: TONE_CLASS[meta.tone] ?? 'pending',
      source: meta.source,
      value: count === null ? '未知' : `${count.toLocaleString()} 条`,
      sentence: note ?? meta.repair,
      samples:
        sample.items.length > 0
          ? `${showRootName.value && props.names[sample.rootId] ? `${props.names[sample.rootId]} · ` : ''}${sample.items
              .map((i) => i.path || i.name)
              .join('、')}`
          : '',
      truncated,
      ignored,
      ignoredText:
        ignored > 0
          ? `已忽略 ${ignored.toLocaleString()} ${meta.ignoredUnit ?? ''}，不再列出`
          : null,
    });
  }
  return out;
});

/**
 * 状态标题与色调直接取 `localScanLabels`：首页行内那一句与本卡标题必须同源
 * （同一个片库不能在两处念出两种结论），本卡只负责分类明细。
 */
const headline = computed(() => reportQueueHeadline(props.summary, props.loading));
const headlineTone = computed(() => TONE_CLASS[reportQueueTone(props.summary)] ?? 'pending');

/** 全 0 且各类都有证据 → 整块收起，不占首页版面 */
const collapsed = computed(
  () => props.summary?.ready === true && rows.value.length === 0 && !props.summary.anyUnknown,
);

/** 有被忽略的条目才给恢复入口 */
const hasIgnored = computed(() => rows.value.some((row) => row.ignored > 0));
</script>

<template>
  <section
    v-if="!collapsed"
    class="repair-queue"
    aria-labelledby="home-repair-queue"
    data-repair-queue
  >
    <div class="repair-queue__head">
      <h3 id="home-repair-queue" class="repair-queue__title">修复队列</h3>
      <span class="repair-queue__state" :class="`repair-queue__state--${headlineTone}`">
        {{ headline }}
      </span>
    </div>

    <ul v-if="rows.length > 0" class="repair-queue__list">
      <li v-for="row in rows" :key="row.kind" class="repair-queue__item">
        <div class="repair-queue__line">
          <span class="repair-queue__label">{{ row.label }}</span>
          <span class="repair-queue__count" :class="`repair-queue__count--${row.tone}`">
            {{ row.value }}
          </span>
          <span class="repair-queue__source">{{ row.source }}</span>
        </div>
        <p class="repair-queue__sentence">{{ row.sentence }}</p>
        <p v-if="row.samples" class="repair-queue__samples">
          例如：{{ row.samples }}{{ row.truncated ? '（未列全）' : '' }}
        </p>
        <p v-if="row.ignoredText" class="repair-queue__ignored">{{ row.ignoredText }}</p>
      </li>
    </ul>

    <p v-else class="repair-queue__empty">
      这一轮还没有可读的核对结果——下面这个数字要等整根读完才会出现。
    </p>

    <div class="repair-queue__actions">
      <button
        v-if="hasIgnored"
        class="btn btn--ghost btn--md repair-queue__ignored-open"
        type="button"
        @click="emit('open-ignored')"
      >
        查看已忽略 · 恢复
      </button>
      <button class="btn btn--ghost btn--md repair-queue__open" type="button" @click="emit('open')">
        查看扫描详情
      </button>
    </div>
  </section>
</template>

<style scoped>
.repair-queue {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.repair-queue__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.repair-queue__title {
  font: var(--text-label);
  color: var(--color-text-primary);
}

.repair-queue__state {
  font: var(--text-caption);
}

.repair-queue__state--ok {
  color: var(--color-success);
}

.repair-queue__state--warn {
  color: var(--color-warning);
}

.repair-queue__state--bad {
  color: var(--color-danger);
}

.repair-queue__state--pending {
  color: var(--color-text-secondary);
}

.repair-queue__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.repair-queue__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border);
}

.repair-queue__item:first-child {
  padding-top: 0;
  border-top: none;
}

.repair-queue__line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}

.repair-queue__label {
  flex: 1 1 auto;
  min-width: 0;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.repair-queue__count {
  flex: none;
  font: var(--text-label);
}

.repair-queue__count--ok {
  color: var(--color-success);
}

.repair-queue__count--warn {
  color: var(--color-warning);
}

.repair-queue__count--bad {
  color: var(--color-danger);
}

.repair-queue__count--pending {
  color: var(--color-text-secondary);
}

.repair-queue__source {
  flex: none;
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  background-color: var(--color-bg-surface);
  color: var(--color-text-tertiary);
  font: var(--text-caption);
}

.repair-queue__sentence,
.repair-queue__samples,
.repair-queue__ignored,
.repair-queue__empty {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.5;
}

.repair-queue__samples {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.repair-queue__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  align-self: flex-start;
}
</style>
