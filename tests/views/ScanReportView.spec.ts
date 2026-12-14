/**
 * IM-04 批次 D：扫描报告页（ScanReportView）单测
 *
 * 服务层整体替掉，只验界面这一层的契约（口径同 ScanView.spec）：
 * 1. 类别的标签、出处、建议动作必须与 `LOCAL_REPORT_ISSUE_META` 同源，计数为 0 的类不占行，
 *    「未知」的类必须占行（v-show 隐藏，元素仍在——不能把不知道念成没有）；
 * 2. 动作按类接线：权限受限「重新授权」→授权落定才整根重扫；文件不存在 / 目录失败给
 *    「重新扫描」；扩展名逐条「忽略」；目录失败逐条「复制路径」（根名+相对路径）；
 *    待确认逐条「核对」打开 `LocalParseReviewSheet`；
 * 3. 忽略区逐条列出并给「恢复」，恢复落到 `unignore`；
 * 4. 非 ready 的根只念状态（running / no_run / failed），不出类别；
 * 5. 刷新只走事件，不打定时器。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import { LOCAL_REPORT_ISSUE_ORDER } from '@/shared/localScanLabels';
import type { LocalReportIssueKind } from '@/types';
import type {
  LocalReportCategory,
  LocalReportItem,
  LocalReportStatus,
  LocalRootRecord,
  LocalRootReport,
} from '@/types';

const h = vi.hoisted(() => ({
  rootsRef: null as unknown as { value: LocalRootRecord[] },
  runsRef: null as unknown as { value: Record<string, unknown> },
  reports: {} as Record<string, LocalRootReport>,
  ignored: {} as Record<string, Array<{ relativePath: string; reason: string; ignoredAt: number }>>,
  ensureResult: null as LocalRootRecord | null,
  calls: {
    scan: [] as string[],
    ensureRootAccess: [] as string[],
    ignore: [] as Array<[string, string]>,
    unignore: [] as Array<[string, string]>,
    invalidate: [] as Array<string | null>,
    reportOfAll: [] as string[][],
  },
}));

const toastSpies = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

const probeSpies = vi.hoisted(() => ({
  probeRootSubtitles: vi.fn(),
}));

vi.mock('@/services/localSubtitleProbeService', () => ({
  probeRootSubtitles: probeSpies.probeRootSubtitles,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => toastSpies,
}));

vi.mock('@/services/localRootService', async () => {
  const { shallowRef } = await import('vue');
  h.rootsRef = shallowRef<LocalRootRecord[]>([]);
  return {
    localRootService: {
      roots: h.rootsRef,
      capability: async () => ({ supported: true, mode: 'fs-access', reason: null }),
      list: async () => h.rootsRef.value,
      ensureRootAccess: async (id: string) => {
        h.calls.ensureRootAccess.push(id);
        return h.ensureResult;
      },
    },
  };
});

vi.mock('@/services/localScanService', async () => {
  const { shallowRef } = await import('vue');
  h.runsRef = shallowRef<Record<string, unknown>>({});
  return {
    localScanService: {
      runs: h.runsRef,
      get: () => null,
      loadLatest: async (ids: string[]) => {
        for (const id of ids) if (!(id in h.runsRef.value)) h.runsRef.value[id] = null;
        return h.runsRef.value;
      },
      history: async () => [],
      scan: async (rootId: string) => {
        h.calls.scan.push(rootId);
        return null;
      },
      resume: async () => null,
      pause: async () => null,
      cancel: async () => null,
    },
  };
});

vi.mock('@/services/localScanReportService', async () => {
  const { LOCAL_REPORT_ISSUE_ORDER } = await import('@/shared/localScanLabels');
  const blank = (rootId: string): LocalRootReport => {
    const categories = {} as Record<LocalReportIssueKind, LocalReportCategory>;
    for (const kind of LOCAL_REPORT_ISSUE_ORDER) {
      categories[kind] = {
        kind,
        evidence: 'unavailable',
        count: null,
        ignored: 0,
        items: [],
        truncated: false,
        note: null,
      };
    }
    return {
      rootId,
      status: 'no_run',
      runId: null,
      runState: null,
      finishedAt: null,
      categories,
      pendingKinds: [],
      anyUnknown: true,
      failedDirs: null,
      mergeNote: null,
      durationMs: 0,
    };
  };
  return {
    localScanReportService: {
      reportOfAll: async (ids: readonly string[]) => {
        h.calls.reportOfAll.push([...ids]);
        const out: Record<string, LocalRootReport> = {};
        for (const id of ids) out[id] = h.reports[id] ?? blank(id);
        return out;
      },
      invalidate: (rootId?: string) => {
        h.calls.invalidate.push(rootId ?? null);
      },
    },
  };
});

vi.mock('@/services/localScanIgnoreService', async () => {
  return {
    listByRoot: async (rootId: string) => h.ignored[rootId] ?? [],
    ignoredPathsOf: async (rootId: string) =>
      new Set((h.ignored[rootId] ?? []).map((entry) => entry.relativePath)),
    isIgnored: async () => false,
    ignore: async (rootId: string, relativePath: string) => {
      h.calls.ignore.push([rootId, relativePath]);
    },
    unignore: async (rootId: string, relativePath: string) => {
      h.calls.unignore.push([rootId, relativePath]);
    },
    purgeRoot: async () => 0,
  };
});

const routerPush = vi.hoisted(() => vi.fn());
vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/settings/local-scan/report', query: {} }),
  useRouter: () => ({ push: routerPush, back: vi.fn() }),
  RouterLink: defineComponent({
    name: 'RouterLink',
    props: { to: { type: [String, Object], default: '' } },
    template: '<a><slot /></a>',
  }),
}));

import ScanReportView from '@/views/ScanReportView.vue';
import { appEvents } from '@/services/events';
import type { LocalSubtitleProbeState } from '@/services/localSubtitleProbeService';

const REVIEW_STUB = defineComponent({
  name: 'LocalParseReviewSheet',
  props: {
    modelValue: { type: Boolean, default: false },
    target: { type: Object, default: null },
    rootName: { type: String, default: null },
  },
  template:
    '<div v-if="modelValue" class="review-stub" :data-dir="target?.dirPath" :data-title="target?.title" />',
});

function rootOf(name: string, state: LocalRootRecord['state'] = 'granted'): LocalRootRecord {
  return {
    id: `lr:${name}`,
    platform: 'web',
    uri: `local-fs:${name}`,
    displayName: name,
    state,
    stateReason: state === 'granted' ? null : 'permission_denied',
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
  };
}

function cat(kind: LocalReportIssueKind, over: Partial<LocalReportCategory> = {}): LocalReportCategory {
  return { kind, evidence: 'items', count: 0, ignored: 0, items: [], truncated: false, note: null, ...over };
}

function readyReport(
  rootId: string,
  cats: Partial<Record<LocalReportIssueKind, LocalReportCategory>> = {},
  base: Partial<LocalRootReport> = {},
): LocalRootReport {
  const categories = {} as Record<LocalReportIssueKind, LocalReportCategory>;
  for (const kind of LOCAL_REPORT_ISSUE_ORDER) categories[kind] = cat(kind, cats[kind] ?? {});
  return {
    rootId,
    status: 'ready',
    runId: `run-${rootId}`,
    runState: 'completed',
    finishedAt: 1_700_000_000_000,
    categories,
    pendingKinds: [],
    anyUnknown: false,
    failedDirs: 0,
    mergeNote: null,
    durationMs: 5,
    ...base,
  };
}

function item(kind: LocalReportItem['kind'], path: string, over: Partial<LocalReportItem> = {}): LocalReportItem {
  return {
    kind,
    level: kind === 'ext_skipped' ? 'file' : 'dir',
    path,
    name: path,
    count: null,
    total: null,
    at: null,
    note: null,
    ...over,
  };
}

const wrappers: VueWrapper[] = [];

async function mountView(): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(ScanReportView, {
    global: { plugins: [pinia], stubs: { LocalParseReviewSheet: REVIEW_STUB, LoadingSpinner: true } },
  });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

function stubClipboard(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

beforeEach(() => {
  h.rootsRef.value = [];
  h.runsRef.value = {};
  h.reports = {};
  h.ignored = {};
  h.ensureResult = null;
  h.calls = {
    scan: [],
    ensureRootAccess: [],
    ignore: [],
    unignore: [],
    invalidate: [],
    reportOfAll: [],
  };
  toastSpies.success.mockClear();
  toastSpies.error.mockClear();
  probeSpies.probeRootSubtitles.mockReset();
  routerPush.mockReset();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  appEvents.clear();
});

describe('ScanReportView（IM-04 批次 D）', () => {
  it('没有目录给引导，动作落到本地扫描页', async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('还没有可核对的目录');

    await wrapper.get('.empty-state__action').trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings/local-scan');
    expect(wrapper.find('.report-view__card').exists()).toBe(false);
  });

  it('ready 根按固定顺序逐类念出：0 不占行（隐藏）、未知占行、出处与建议动作同源', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      permission: cat('permission', {
        count: 3,
        items: [item('permission', '剧集 A', { count: 2, total: 5 })],
        note: '明细是目录粒度：这些目录里至少一条视频读不到，具体是哪几条本轮不列。',
      }),
      ext_skipped: cat('ext_skipped', {
        count: 2,
        items: [item('ext_skipped', '花絮.jpg', { note: '.jpg' }), item('ext_skipped', '样片.txt')],
      }),
      dir_failed: cat('dir_failed', {
        count: 1,
        items: [item('dir_failed', '丢失目录', { note: '授权问题' })],
      }),
      // 字幕编码扫描期不探测，ready 报告里它只能是「未知」档（count null），不是 0
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    const wrapper = await mountView();

    // 没话说的类不渲染（v-if），不是藏着；「未知」的类必须渲染——不能把不知道念成没有
    expect(wrapper.find('[data-cat="missing"]').exists()).toBe(false);
    expect(wrapper.find('[data-cat="unparsed"]').exists()).toBe(false);
    expect(wrapper.find('[data-cat="permission"]').exists()).toBe(true);
    expect(wrapper.find('[data-cat="ext_skipped"]').exists()).toBe(true);
    expect(wrapper.find('[data-cat="dir_failed"]').exists()).toBe(true);
    expect(wrapper.find('[data-cat="subtitle_codec"]').exists()).toBe(true);

    const permission = wrapper.get('[data-cat="permission"]');
    expect(permission.text()).toContain('权限受限');
    expect(permission.text()).toContain('3 条');
    expect(permission.text()).toContain('整根现算');
    expect(permission.text()).toContain('重新授权这个目录，然后整根重扫一次');
    expect(permission.text()).toContain('剧集 A');
    expect(permission.text()).toContain('2 不可用');

    expect(wrapper.get('[data-cat="ext_skipped"]').text()).toContain('2 条');
    // 目录失败的量词是「个目录」，与条目类不混加
    expect(wrapper.get('[data-cat="dir_failed"]').text()).toContain('1 个目录');
    // 没探测的类必须占行写「未知」，不能折成 0
    const subtitle = wrapper.get('[data-cat="subtitle_codec"]');
    expect(subtitle.text()).toContain('未知');
    expect(subtitle.text()).toContain('未探测');
  });

  it('权限受限的「重新授权」：授权落定才整根重扫', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.ensureResult = rootOf('Movies');
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      permission: cat('permission', { count: 1, items: [item('permission', '剧集 A')] }),
    });
    const wrapper = await mountView();

    await wrapper.get('[data-cat="permission"] .btn--primary').trigger('click');
    await flushPromises();
    expect(h.calls.ensureRootAccess).toEqual(['lr:Movies']);
    expect(h.calls.scan).toEqual(['lr:Movies']);
  });

  it('授权没有生效时不重扫，把失败如实说出口', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.ensureResult = rootOf('Movies', 'revoked');
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      permission: cat('permission', { count: 1, items: [item('permission', '剧集 A')] }),
    });
    const wrapper = await mountView();

    await wrapper.get('[data-cat="permission"] .btn--primary').trigger('click');
    await flushPromises();
    expect(h.calls.ensureRootAccess).toEqual(['lr:Movies']);
    expect(h.calls.scan).toEqual([]);
    expect(toastSpies.error).toHaveBeenCalled();
  });

  it('文件不存在与目录失败给整根「重新扫描」', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      missing: cat('missing', { count: 2, items: [item('missing', '剧集 B')] }),
      dir_failed: cat('dir_failed', { count: 1, items: [item('dir_failed', '丢失目录')] }),
    });
    const wrapper = await mountView();

    await wrapper.get('[data-cat="missing"] .btn--primary').trigger('click');
    await wrapper.get('[data-cat="dir_failed"] .btn--primary').trigger('click');
    await flushPromises();
    expect(h.calls.scan).toEqual(['lr:Movies', 'lr:Movies']);
    expect(h.calls.ensureRootAccess).toEqual([]);
  });

  it('扩展名明细逐条「忽略」，落到忽略服务并给出回执', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      ext_skipped: cat('ext_skipped', {
        count: 2,
        items: [item('ext_skipped', '花絮.jpg', { note: '.jpg' }), item('ext_skipped', '样片.txt')],
      }),
    });
    const wrapper = await mountView();

    const buttons = wrapper.findAll('[data-cat="ext_skipped"] .report-view__item button');
    expect(buttons.map((b) => b.text())).toEqual(['忽略', '忽略']);
    await buttons[0]!.trigger('click');
    await flushPromises();
    expect(h.calls.ignore).toEqual([['lr:Movies', '花絮.jpg']]);
    expect(toastSpies.success).toHaveBeenCalled();
  });

  it('目录失败明细逐条「复制路径」：根名 + 相对路径，SAF uri 不上台面', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      dir_failed: cat('dir_failed', {
        count: 1,
        items: [item('dir_failed', '丢失目录', { note: '授权问题' })],
      }),
    });
    const writeText = stubClipboard();
    const wrapper = await mountView();

    await wrapper.get('[data-cat="dir_failed"] .report-view__item button').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('Movies/丢失目录');
    expect(toastSpies.success).toHaveBeenCalled();
  });

  it('待确认明细「核对」打开待确认面板，目录与标题按明细行传', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      unparsed: cat('unparsed', {
        count: 2,
        items: [item('unparsed', 'Season 1', { name: '第一季', count: 2, total: 3 })],
      }),
    });
    const wrapper = await mountView();

    expect(wrapper.find('.review-stub').exists()).toBe(false);
    await wrapper.get('[data-cat="unparsed"] .report-view__item button').trigger('click');
    await flushPromises();
    const stub = wrapper.get('.review-stub');
    expect(stub.attributes('data-dir')).toBe('Season 1');
    expect(stub.attributes('data-title')).toBe('第一季');
  });

  it('忽略区逐条列出已忽略的记录，「恢复」落到 unignore', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.ignored['lr:Movies'] = [
      { relativePath: '花絮.jpg', reason: '', ignoredAt: 1_700_000_000_000 },
      { relativePath: '丢失目录', reason: '', ignoredAt: 1_700_000_000_000 },
    ];
    h.reports['lr:Movies'] = readyReport('lr:Movies');
    const wrapper = await mountView();

    expect(wrapper.text()).toContain('已忽略 2 条记录');
    expect(wrapper.text()).toContain('花絮.jpg');
    const restore = wrapper.findAll('.report-view__ignored-row button');
    expect(restore.length).toBe(2);
    await restore[0]!.trigger('click');
    await flushPromises();
    expect(h.calls.unignore).toEqual([['lr:Movies', '花絮.jpg']]);
    expect(toastSpies.success).toHaveBeenCalled();
  });

  it('明细被上限截断时必须写「可能还有未列出的」', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      permission: cat('permission', {
        count: 9,
        items: [item('permission', '剧集 A')],
        truncated: true,
        note: '明细是目录粒度：这些目录里至少一条视频读不到，具体是哪几条本轮不列。',
      }),
    });
    const wrapper = await mountView();

    expect(wrapper.get('[data-cat="permission"]').text()).toContain('可能还有未列出的');
  });

  it('非 ready 的根只念状态，不出类别与徽章', async () => {
    h.rootsRef.value = [rootOf('Movies'), rootOf('Anime')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    h.reports['lr:Anime'] = {
      ...readyReport('lr:Anime'),
      status: 'running' as LocalReportStatus,
      runId: null,
      runState: null,
      finishedAt: null,
      anyUnknown: true,
    };
    const wrapper = await mountView();
    const cards = wrapper.findAll('.report-view__card');

    expect(cards[0]!.find('[data-cat]').exists()).toBe(true);
    expect(cards[0]!.text()).toContain('已完成');
    expect(cards[1]!.find('[data-cat]').exists()).toBe(false);
    expect(cards[1]!.text()).toContain('扫描进行中，本轮不读数');
    expect(cards[1]!.text()).not.toContain('已完成');
  });

  it('还没有扫描记录的根给出去扫描页的引导', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = {
      ...readyReport('lr:Movies'),
      status: 'no_run' as LocalReportStatus,
      runId: null,
      runState: null,
      finishedAt: null,
      anyUnknown: true,
    };
    const wrapper = await mountView();

    expect(wrapper.text()).toContain('这个根还没有扫描记录');
    expect(wrapper.find('[data-cat]').exists()).toBe(false);
  });

  it('刷新只走事件：忽略变化丢对应根的缓存并重取', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies');
    await mountView();
    const firstCount = h.calls.reportOfAll.length;

    appEvents.emit('localScanIgnore:changed', { rootId: 'lr:Movies' });
    await flushPromises();
    expect(h.calls.invalidate).toEqual(['lr:Movies']);
    expect(h.calls.reportOfAll.length).toBe(firstCount + 1);
    expect(h.calls.reportOfAll[1]).toEqual(['lr:Movies']);
  });

  it('扫描落定后重取报告（localScan:changed）', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies');
    await mountView();
    const firstCount = h.calls.reportOfAll.length;

    appEvents.emit('localScan:changed', { rootId: 'lr:Movies', runId: 'r2', state: 'completed' });
    await flushPromises();
    expect(h.calls.reportOfAll.length).toBe(firstCount + 1);
  });

  /* ---------------- 批次 E：字幕编码按需校验 ---------------- */

  function probeResult(over: Partial<LocalSubtitleProbeState['results'][number]>) {
    return {
      fileId: 'f1',
      rootId: 'lr:Movies',
      relativePath: 'a.srt',
      name: 'a.srt',
      revision: 1,
      size: 10,
      outcome: 'ok',
      charset: 'utf-8',
      confident: true,
      probedAt: 1,
      ...over,
    };
  }

  it('字幕编码默认不跑：点击才校验，四档分开念，可疑的逐条列', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    probeSpies.probeRootSubtitles.mockResolvedValue({
      results: [
        probeResult({ fileId: 'f1', relativePath: 'a.srt', outcome: 'ok', charset: 'utf-8', confident: true }),
        probeResult({
          fileId: 'f2',
          relativePath: 'b.ass',
          outcome: 'uncertain',
          charset: 'gb18030',
          confident: false,
        }),
        probeResult({
          fileId: 'f3',
          relativePath: 'c.srt',
          outcome: 'too_large',
          charset: null,
          confident: false,
          size: 9_000_000,
        }),
        probeResult({
          fileId: 'f4',
          relativePath: 'd.srt',
          outcome: 'read_failed',
          charset: null,
          confident: false,
          size: null,
        }),
      ],
      total: 6,
      remaining: 2,
    });
    const wrapper = await mountView();

    // 按钮默认不跑：挂载完不许有探测发生（批次 B 定的口径，扫描期不读字幕字节）
    expect(probeSpies.probeRootSubtitles).not.toHaveBeenCalled();
    await wrapper.get('[data-action="probe-subtitles"]').trigger('click');
    await flushPromises();

    expect(probeSpies.probeRootSubtitles).toHaveBeenCalledTimes(1);
    expect(probeSpies.probeRootSubtitles).toHaveBeenCalledWith(
      'lr:Movies',
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
    const probe = wrapper.get('[data-probe]');
    expect(probe.text()).toContain('已校验 4 / 6 条');
    expect(probe.text()).toContain('编码已确认 1');
    expect(probe.text()).toContain('未能确认 1');
    expect(probe.text()).toContain('超限未读 1');
    expect(probe.text()).toContain('读不到 1');
    // ok 的只报数不逐条；可疑的逐条给出处与去处
    expect(probe.text()).not.toContain('a.srt');
    expect(probe.text()).toContain('b.ass');
    expect(probe.text()).toContain('播放时可在字幕面板手动指定');
    expect(probe.text()).toContain('超过 4 MB 上限');
    expect(probe.text()).toContain('还有 2 条没校验');
  });

  it('校验进行中按钮禁用，跑完恢复；没得校验时如实说', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    let release!: (state: LocalSubtitleProbeState) => void;
    probeSpies.probeRootSubtitles.mockImplementation(
      () =>
        new Promise<LocalSubtitleProbeState>((resolve) => {
          release = resolve;
        }),
    );
    const wrapper = await mountView();
    const button = wrapper.get('[data-action="probe-subtitles"]');
    await button.trigger('click');
    await flushPromises();
    expect(button.attributes('disabled')).toBeDefined();

    release({ results: [], total: 0, remaining: 0 });
    await flushPromises();
    expect(wrapper.get('[data-action="probe-subtitles"]').attributes('disabled')).toBeUndefined();
    expect(wrapper.get('[data-probe]').text()).toContain('索引里没有可校验的字幕');
  });

  it('校验跑不成时把失败说出口，不留空结论', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    probeSpies.probeRootSubtitles.mockRejectedValue(new Error('E_ROOT_UNAVAILABLE:这个本地目录已移除'));
    const wrapper = await mountView();
    await wrapper.get('[data-action="probe-subtitles"]').trigger('click');
    await flushPromises();
    expect(toastSpies.error).toHaveBeenCalled();
    expect(wrapper.find('[data-probe]').exists()).toBe(false);
  });

  it('扫描落定清掉校验结论：它只对当时的 revision 成立', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {
      subtitle_codec: cat('subtitle_codec', { evidence: 'unavailable', count: null }),
    });
    probeSpies.probeRootSubtitles.mockResolvedValue({
      results: [probeResult({ outcome: 'uncertain', confident: false })],
      total: 1,
      remaining: 0,
    });
    const wrapper = await mountView();
    await wrapper.get('[data-action="probe-subtitles"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-probe]').exists()).toBe(true);

    appEvents.emit('localScan:changed', { rootId: 'lr:Movies', runId: 'r2', state: 'completed' });
    await flushPromises();
    expect(wrapper.find('[data-probe]').exists()).toBe(false);
  });

  it('归并读数只在真合并过的那一轮占一行，null 时整句不渲染', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.reports['lr:Movies'] = readyReport('lr:Movies', {}, {
      mergeNote: '本轮合并 3 条同路径重复行，其中 1 项挂在旧行上的用户数据已改到新行。',
    });
    const merged = await mountView();
    expect(merged.text()).toContain('本轮合并 3 条同路径重复行');

    h.reports['lr:Movies'] = readyReport('lr:Movies');
    const quiet = await mountView();
    // 没合并过的轮次不占行：念「合并 0 条」等于把一轮正常扫描说成出过事
    expect(quiet.text()).not.toContain('同路径重复行');
  });
});
