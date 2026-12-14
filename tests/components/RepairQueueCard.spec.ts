/**
 * IM-04 批次 A：修复队列卡（RepairQueueCard）单测
 *
 * 本卡是纯呈现组件（读库、扫描、修复都不在这里），所以用例全部围绕**它把数字念成了什么**：
 * - 计数为 0 的类不占行、为 `null` 的类必须占行写「未知」——「已核对的部分没问题」≠「没问题」；
 * - 每类都标出处（整根现算 / 本轮台账 / 未探测），可信度不同的东西不能混在一句话里念；
 * - 服务层给了保留意见（`note`）时优先念它，「怎么修」不许盖掉「这条数据怎么来的」；
 * - 明细只取样两条、超出如实写「未列全」，多根时才标根名；
 * - 全 0 且各类都有证据 → 整块收起，不占首页版面。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import RepairQueueCard from '@/components/library/RepairQueueCard.vue';
import { LOCAL_REPORT_ISSUE_ORDER } from '@/shared/localScanLabels';
import type {
  LocalReportCategory,
  LocalReportEvidence,
  LocalReportIssueKind,
  LocalReportItem,
  LocalReportSummary,
  LocalRootReport,
} from '@/types';

const ROOT_A = 'lr:a';
const ROOT_B = 'lr:b';

function item(path: string, over: Partial<LocalReportItem> = {}): LocalReportItem {
  return {
    kind: 'missing',
    level: 'dir',
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    count: 1,
    total: 3,
    at: 100,
    note: null,
    ...over,
  };
}

function cat(
  kind: LocalReportIssueKind,
  evidence: LocalReportEvidence,
  count: number | null,
  items: LocalReportItem[] = [],
  truncated = false,
  note: string | null = null,
  ignored = 0,
): LocalReportCategory {
  return { kind, evidence, count, items, truncated, note, ignored };
}

function blankCategories(): Record<LocalReportIssueKind, LocalReportCategory> {
  const out = {} as Record<LocalReportIssueKind, LocalReportCategory>;
  for (const kind of LOCAL_REPORT_ISSUE_ORDER) out[kind] = cat(kind, 'unavailable', null);
  return out;
}

function makeReport(over: Partial<LocalRootReport> = {}): LocalRootReport {
  const categories = blankCategories();
  for (const kind of LOCAL_REPORT_ISSUE_ORDER) {
    if (kind !== 'subtitle_codec') categories[kind] = cat(kind, 'items', 0);
  }
  return {
    rootId: ROOT_A,
    status: 'ready',
    runId: 'run-1',
    runState: 'completed',
    finishedAt: 200,
    categories,
    pendingKinds: [],
    anyUnknown: true,
    failedDirs: 0,
    mergeNote: null,
    durationMs: 5,
    ...over,
  };
}

function makeSummary(over: Partial<LocalReportSummary> = {}): LocalReportSummary {
  const counts = {} as Record<LocalReportIssueKind, number | null>;
  const ignored = {} as Record<LocalReportIssueKind, number>;
  for (const kind of LOCAL_REPORT_ISSUE_ORDER) {
    counts[kind] = 0;
    ignored[kind] = 0;
  }
  counts.subtitle_codec = null;
  return {
    ready: true,
    anyFailed: false,
    anyRunning: false,
    anyNoRun: false,
    counts,
    ignored,
    pendingKinds: [],
    anyUnknown: true,
    ...over,
  };
}

function render(
  summary: LocalReportSummary | null,
  reports: Record<string, LocalRootReport>,
  props: Record<string, unknown> = {},
) {
  return mount(RepairQueueCard, { props: { summary, reports, ...props } });
}

describe('行的取舍', () => {
  it('计数为 0 的类不占行，为 null 的类占行并写「未知」', () => {
    const report = makeReport({
      categories: {
        ...blankCategories(),
        missing: cat('missing', 'items', 3, [item('show/s01')]),
        permission: cat('permission', 'items', 0),
        unparsed: cat('unparsed', 'items', null),
        ext_skipped: cat('ext_skipped', 'count_only', 0),
        dir_failed: cat('dir_failed', 'items', 0),
        subtitle_codec: cat('subtitle_codec', 'unavailable', null, [], false, '本轮没有探测。'),
      },
    });
    const wrapper = render(
      makeSummary({ counts: { ...makeSummary().counts, missing: 3, permission: 0, unparsed: null } }),
      { [ROOT_A]: report },
    );

    const labels = wrapper.findAll('.repair-queue__label').map((n) => n.text());
    expect(labels).toEqual(['文件不存在', '识别待确认（含元数据冲突）', '字幕编码异常']);
    expect(wrapper.findAll('.repair-queue__count').map((n) => n.text())).toEqual(['3 条', '未知', '未知']);
    // 三行为 0 的类整行不出现，而不是带着「0 条」占版面
    expect(wrapper.text()).not.toContain('权限受限');
    expect(wrapper.text()).not.toContain('不支持的扩展名');
    expect(wrapper.text()).not.toContain('目录读取失败');
  });

  it('全 0 且各类都有证据时整块收起，仍有未知的类就不收起', () => {
    const known = makeSummary({
      anyUnknown: false,
      counts: { ...makeSummary().counts, subtitle_codec: 0 },
    });
    expect(render(known, { [ROOT_A]: makeReport() }).find('[data-repair-queue]').exists()).toBe(false);

    const unknownLeft = makeSummary({ anyUnknown: true });
    expect(render(unknownLeft, { [ROOT_A]: makeReport() }).find('[data-repair-queue]').exists()).toBe(true);
  });

  it('summary 为 null 或非 ready 时给解释性空态，不摆数字', () => {
    for (const summary of [
      null,
      makeSummary({ ready: false, anyFailed: true }),
      makeSummary({ ready: false, anyRunning: true }),
    ]) {
      const wrapper = render(summary, {});
      expect(wrapper.find('.repair-queue__list').exists()).toBe(false);
      expect(wrapper.find('.repair-queue__empty').exists()).toBe(true);
    }
  });
});

describe('出处与判词', () => {
  it('每类都标出处，取值来自标签表', () => {
    const report = makeReport({
      categories: {
        ...blankCategories(),
        missing: cat('missing', 'items', 2, [item('a')]),
        ext_skipped: cat('ext_skipped', 'count_only', 150, [], false, '本轮没记下具体文件名。'),
        subtitle_codec: cat('subtitle_codec', 'unavailable', null),
      },
    });
    const wrapper = render(
      makeSummary({
        counts: { ...makeSummary().counts, missing: 2, ext_skipped: 150 },
        pendingKinds: ['missing', 'ext_skipped'],
      }),
      { [ROOT_A]: report },
    );

    expect(wrapper.findAll('.repair-queue__source').map((n) => n.text())).toEqual([
      '整根现算',
      '本轮台账',
      '未探测',
    ]);
  });

  it('服务层的保留意见优先于标签表里的建议动作', () => {
    const report = makeReport({
      categories: {
        ...blankCategories(),
        dir_failed: cat('dir_failed', 'items', 3, [], true, '另有 2 个目录的失败原因不是权限。'),
      },
    });
    const wrapper = render(
      makeSummary({ counts: { ...makeSummary().counts, dir_failed: 3 }, pendingKinds: ['dir_failed'] }),
      { [ROOT_A]: report },
    );

    const sentence = wrapper.findAll('.repair-queue__sentence')[0]?.text();
    expect(sentence).toContain('另有 2 个目录');
    expect(sentence).not.toContain('复制目录路径');
  });

  it('没有保留意见时才念标签表的处置建议', () => {
    const report = makeReport({
      categories: { ...blankCategories(), permission: cat('permission', 'items', 1, [item('x')]) },
    });
    const wrapper = render(
      makeSummary({ counts: { ...makeSummary().counts, permission: 1 }, pendingKinds: ['permission'] }),
      { [ROOT_A]: report },
    );

    expect(wrapper.findAll('.repair-queue__sentence')[0]?.text()).toContain('重新授权这个目录');
  });
});

describe('明细取样', () => {
  it('最多两条、超出写「未列全」，没有明细就不摆例如行', () => {
    const report = makeReport({
      categories: {
        ...blankCategories(),
        missing: cat('missing', 'items', 4, [item('a'), item('b'), item('c')], true),
        ext_skipped: cat('ext_skipped', 'count_only', 9),
      },
    });
    const wrapper = render(
      makeSummary({ counts: { ...makeSummary().counts, missing: 4, ext_skipped: 9 }, pendingKinds: ['missing'] }),
      { [ROOT_A]: report },
    );

    const samples = wrapper.findAll('.repair-queue__samples').map((n) => n.text());
    expect(samples).toHaveLength(1);
    expect(samples[0]).toBe('例如：a、b（未列全）');
  });

  it('单根不标根名，多根才说明这条来自哪个根', () => {
    const summary = makeSummary({ counts: { ...makeSummary().counts, missing: 5 }, pendingKinds: ['missing'] });
    const reports = {
      [ROOT_A]: makeReport({ categories: { ...blankCategories(), missing: cat('missing', 'items', 2, [item('片库/a')]) } }),
      [ROOT_B]: makeReport({
        rootId: ROOT_B,
        categories: { ...blankCategories(), missing: cat('missing', 'items', 3, [item('下载/b')]) },
      }),
    };

    const single = render(summary, { [ROOT_A]: reports[ROOT_A] }, { names: { [ROOT_A]: '片库' } });
    expect(single.findAll('.repair-queue__samples')[0]?.text()).toBe('例如：片库/a');

    const both = render(summary, reports, { names: { [ROOT_A]: '片库', [ROOT_B]: '下载' } });
    expect(both.findAll('.repair-queue__samples')[0]?.text()).toBe('例如：片库 · 片库/a');
  });

  it('非 ready 的根不参与取样（它没有读数）', () => {
    const summary = makeSummary({ counts: { ...makeSummary().counts, missing: 4 }, pendingKinds: ['missing'] });
    const wrapper = render(summary, {
      [ROOT_A]: makeReport({ status: 'failed' }),
      [ROOT_B]: makeReport({
        rootId: ROOT_B,
        categories: { ...blankCategories(), missing: cat('missing', 'items', 4, [item('好/b')]) },
      }),
    });

    expect(wrapper.findAll('.repair-queue__samples')[0]?.text()).toContain('好/b');
  });
});

describe('标题与入口', () => {
  it('标题句与首页行内文字同源，按 summary 的状态给', () => {
    expect(render(makeSummary(), {}).find('.repair-queue__state')?.text()).toBe(
      '已核对的部分没有待处理',
    );
    expect(
      render(makeSummary({ ready: false, anyRunning: true }), {}).find('.repair-queue__state')?.text(),
    ).toBe('扫描进行中，本轮不读数');
    expect(render(null, {}, { loading: true }).find('.repair-queue__state')?.text()).toBe('正在核对');
  });

  it('入口按钮只上抛事件，跳转交给父级', async () => {
    const wrapper = render(makeSummary(), { [ROOT_A]: makeReport() });
    await wrapper.find('.repair-queue__open').trigger('click');
    expect(wrapper.emitted('open')).toHaveLength(1);
  });
});

describe('已忽略的条目（批次 C）', () => {
  it('有忽略的类单独念一行「已忽略 N …」，量词按类给（条 / 个目录不混）', () => {
    const report = makeReport({
      categories: {
        ...blankCategories(),
        ext_skipped: cat('ext_skipped', 'items', 9, [], false, '已忽略 4 条，不再列出。', 4),
        dir_failed: cat('dir_failed', 'items', 2, [], false, '已忽略 1 个目录，不再列出。', 1),
      },
    });
    const wrapper = render(
      makeSummary({
        counts: { ...makeSummary().counts, ext_skipped: 9, dir_failed: 2 },
        ignored: { ...makeSummary().ignored, ext_skipped: 4, dir_failed: 1 },
        pendingKinds: ['ext_skipped', 'dir_failed'],
      }),
      { [ROOT_A]: report },
    );

    const lines = wrapper.findAll('.repair-queue__ignored').map((n) => n.text());
    // 行序沿 LOCAL_REPORT_ISSUE_ORDER：dir_failed 在 ext_skipped 前面
    expect(lines).toEqual(['已忽略 1 个目录，不再列出', '已忽略 4 条，不再列出']);
  });

  it('明细被忽略清空时不再摆「例如」行，但计数行照旧占着', () => {
    const report = makeReport({
      categories: { ...blankCategories(), ext_skipped: cat('ext_skipped', 'items', 1, [], false, '已忽略 1 条，不再列出。', 1) },
    });
    const wrapper = render(
      makeSummary({ counts: { ...makeSummary().counts, ext_skipped: 1 }, ignored: { ...makeSummary().ignored, ext_skipped: 1 } }),
      { [ROOT_A]: report },
    );

    const row = wrapper.findAll('.repair-queue__item')[0];
    expect(row?.find('.repair-queue__count').text()).toBe('1 条');
    expect(row?.text()).not.toContain('例如：');
  });

  it('有任何忽略时给「查看已忽略 · 恢复」入口并上抛 open-ignored；没有就不给', async () => {
    const withIgnored = render(
      makeSummary({ counts: { ...makeSummary().counts, ext_skipped: 2 }, ignored: { ...makeSummary().ignored, ext_skipped: 2 } }),
      { [ROOT_A]: makeReport({ categories: { ...blankCategories(), ext_skipped: cat('ext_skipped', 'items', 2, [], false, null, 2) } }) },
    );
    const btn = withIgnored.find('.repair-queue__ignored-open');
    expect(btn.exists()).toBe(true);
    await btn.trigger('click');
    expect(withIgnored.emitted('open-ignored')).toHaveLength(1);
    // 主入口不受影响，两个按钮并存
    expect(withIgnored.find('.repair-queue__open').exists()).toBe(true);

    const without = render(makeSummary(), { [ROOT_A]: makeReport() });
    expect(without.find('.repair-queue__ignored-open').exists()).toBe(false);
    expect(without.emitted('open-ignored')).toBeUndefined();
  });
});
