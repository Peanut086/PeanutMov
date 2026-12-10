/**
 * IM-02 批次 D：本地扫描页（ScanView）单测
 *
 * 服务层整体替掉，只验界面这一层的契约：
 * 1. 状态与统计一律现读服务快照，页面自己不存状态机（`get` 走 ref，和真服务同形）；
 * 2. 按钮档位与状态严格对应——在跑只给「暂停/取消」，可续才给「继续」，跑完才给「重新扫描」；
 * 3. 没有可靠总数就不出百分比（断言页面上找不到 `%`）；
 * 4. 索引条数来自库里真实计数，一轮落定后重取；
 * 5. 未授权的根不给可点的扫描按钮，只给去目录管理的解释。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { LocalRootRecord, LocalScanRun, LocalScanState } from '@/types';

const h = vi.hoisted(() => ({
  rootsRef: null as unknown as { value: LocalRootRecord[] },
  runsRef: null as unknown as { value: Record<string, LocalScanRun | null> },
  supported: true,
  counts: {} as Record<string, number>,
  ledger: [] as LocalScanRun[],
  calls: { scan: [] as string[], resume: [] as string[], pause: [] as string[], cancel: [] as string[] },
  scanDelayMs: 0,
}));

vi.mock('@/services/localRootService', async () => {
  const { shallowRef } = await import('vue');
  h.rootsRef = shallowRef<LocalRootRecord[]>([]);
  return {
    isCheckStale: () => false,
    localRootIdOf: (uri: string) => `lr:${uri}`,
    localRootService: {
      roots: h.rootsRef,
      capability: () =>
        Promise.resolve({
          supported: h.supported,
          mode: h.supported ? 'fs-access' : 'none',
          reason: h.supported ? null : 'fs_access_api_missing',
        }),
      list: () => Promise.resolve(h.rootsRef.value),
    },
  };
});

vi.mock('@/services/localScanService', async () => {
  const { shallowRef } = await import('vue');
  h.runsRef = shallowRef<Record<string, LocalScanRun | null>>({});
  return {
    localScanService: {
      runs: h.runsRef,
      // 与真服务同形：读 ref，界面才追得到变化
      get: (rootId: string) => h.runsRef.value[rootId] ?? null,
      loadLatest: async (ids: string[]) => {
        for (const id of ids) if (!(id in h.runsRef.value)) h.runsRef.value[id] = null;
        return h.runsRef.value;
      },
      history: async () => h.ledger,
      countFiles: async (rootId: string) => h.counts[rootId] ?? 0,
      scan: async (rootId: string) => {
        h.calls.scan.push(rootId);
        return null;
      },
      resume: async (rootId: string) => {
        h.calls.resume.push(rootId);
        return null;
      },
      pause: async (rootId: string) => {
        h.calls.pause.push(rootId);
        return null;
      },
      cancel: async (rootId: string) => {
        h.calls.cancel.push(rootId);
        return null;
      },
    },
  };
});

const routerPush = vi.hoisted(() => vi.fn());
vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/settings/local-scan', query: {} }),
  useRouter: () => ({ push: routerPush, back: vi.fn() }),
  RouterLink: defineComponent({
    name: 'RouterLink',
    props: { to: { type: [String, Object], default: '' } },
    template: '<a><slot /></a>',
  }),
}));

import ScanView from '@/views/ScanView.vue';
import { appEvents } from '@/services/events';


const NOOP_SHEET = defineComponent({
  name: 'LocalRootSheet',
  props: { modelValue: { type: Boolean, default: false } },
  template: '<div class="sheet-stub" />',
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

function runOf(
  rootId: string,
  state: LocalScanState,
  over: Partial<LocalScanRun> = {},
): LocalScanRun {
  return {
    id: `run-${rootId}-${state}`,
    rootId,
    generation: 2,
    state,
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: { seen: 120, written: 88, skippedByExt: 32, dirs: 6, failedDirs: 0, skippedByDepth: 0 },
    currentDir: null,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    finishedAt: 1_700_000_002_000,
    errorCode: null,
    errorMessage: null,
    ...over,
  };
}

const wrappers: VueWrapper[] = [];

async function mountView(): Promise<VueWrapper> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(ScanView, { global: { plugins: [pinia], stubs: { LocalRootSheet: NOOP_SHEET, LoadingSpinner: true } } });
  wrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

function setRuns(map: Record<string, LocalScanRun | null>): void {
  h.runsRef.value = { ...map };
}

beforeEach(() => {
  h.rootsRef.value = [];
  h.runsRef.value = {};
  h.supported = true;
  h.counts = {};
  h.ledger = [];
  h.calls = { scan: [], resume: [], pause: [], cancel: [] };
  routerPush.mockReset();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
  appEvents.clear();
});

describe('ScanView（IM-02 批次 D）', () => {
  it('没有目录时给引导，并允许就地打开目录面板', async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('还没有可扫描的目录');
    expect(wrapper.find('.scan-view__card').exists()).toBe(false);

    await wrapper.get('.empty-state__action').trigger('click');
    await flushPromises();
    expect(wrapper.find('.sheet-stub').exists()).toBe(true);
  });

  it('能力缺失是一段解释，不是报错，也不给可点的扫描按钮', async () => {
    h.supported = false;
    h.rootsRef.value = [rootOf('Movies')];
    const wrapper = await mountView();

    expect(wrapper.text()).toContain('这台设备暂时不能扫描');
    expect(wrapper.find('.scan-view__error').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('开始扫描');
  });

  it('未扫描的根：念真实索引计数，点「开始扫描」落到服务', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.counts['lr:Movies'] = 12_345;
    const wrapper = await mountView();
    const card = wrapper.get('.scan-view__card');

    expect(card.text()).toContain('未扫描');
    expect(card.text()).toContain('12,345 条');
    expect(card.text()).toContain('尚无完成的扫描');

    await card.get('button.btn--primary').trigger('click');
    await flushPromises();
    expect(h.calls.scan).toEqual(['lr:Movies']);
  });

  it('在跑的根：只给暂停与取消，且绝不画百分比假进度', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    setRuns({ 'lr:Movies': runOf('lr:Movies', 'running', { finishedAt: null, currentDir: 'Season 2' }) });
    const wrapper = await mountView();
    const card = wrapper.get('.scan-view__card');

    expect(card.text()).toContain('扫描中');
    expect(card.text()).toContain('正在读取：Season 2');
    expect(card.text()).toContain('已入库 88');
    expect(card.text()).toContain('忽略格式 32');
    expect(card.text()).not.toContain('%');
    expect(card.text()).not.toContain('重新扫描');
    expect(card.findAll('button').map((b) => b.text())).toEqual(
      expect.arrayContaining(['暂停', '取消', '扫描台账']),
    );

    await card.findAll('button')[0]!.trigger('click');
    await flushPromises();
    expect(h.calls.pause).toEqual(['lr:Movies']);
    // 暂停在批边界才生效：服务仍报在跑时按钮写「暂停中…」，不假装已经停下
    expect(card.text()).toContain('暂停中…');
  });

  it('中断的根给「继续」并继承游标口径；完成的根给「重新扫描」', async () => {
    h.rootsRef.value = [rootOf('Movies'), { ...rootOf('Anime'), lastScanAt: 1_700_000_002_000 }];
    setRuns({
      'lr:Movies': runOf('lr:Movies', 'interrupted', {
        cursor: { pendingDirs: [{ documentId: null, path: 'Season 3' }], offset: 200 },
      }),
      'lr:Anime': runOf('lr:Anime', 'completed', {
        finishedAt: 1_700_000_002_000,
        // written=88（累计写入）而 added=3（本轮增量）：卡片必须取 added
        stats: { seen: 120, written: 88, added: 3, skippedByExt: 32, dirs: 6, failedDirs: 0, skippedByDepth: 0 },
      }),
    });
    const wrapper = await mountView();
    const cards = wrapper.findAll('.scan-view__card');

    expect(cards[0]!.text()).toContain('已中断');
    expect(cards[0]!.text()).toContain('游标还在：1 个目录待处理');
    expect(cards[0]!.text()).toContain('第 200 条');
    await cards[0]!.get('button.btn--primary').trigger('click');
    await flushPromises();
    expect(h.calls.resume).toEqual(['lr:Movies']);
    expect(h.calls.scan).toEqual([]);

    expect(cards[1]!.text()).toContain('已完成');
    // MuMu 验收 D4：完成轮的「本次入库」报本轮增量（added），不是累计写入（written）
    expect(cards[1]!.text()).toContain('本次入库 3');
    expect(cards[1]!.text()).not.toContain('本次入库 88');
    expect(cards[1]!.text()).toContain('上次完成');
  });

  it('失败轮把可读原因原样说出来，超深与失败目录各自记账', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    setRuns({
      'lr:Movies': runOf('lr:Movies', 'failed', {
        errorCode: 'E_ABORTED',
        errorMessage: '条目数达到上限（200,000），已停止本轮',
        stats: { seen: 200, written: 200, skippedByExt: 0, dirs: 9, failedDirs: 2, skippedByDepth: 3 },
        cursor: { pendingDirs: [{ documentId: null, path: 'x' }], offset: 0 },
      }),
    });
    const wrapper = await mountView();
    const card = wrapper.get('.scan-view__card');

    expect(card.get('.scan-view__reason').text()).toContain('条目数达到上限');
    expect(wrapper.text()).toContain('最深 32 层');
    expect(card.text()).toContain('失败目录 2');
    expect(card.text()).toContain('超深目录 3');
    expect(card.text()).toContain('继续');
  });

  it('未授权的根不给可点的扫描按钮，只给去目录管理的解释', async () => {
    h.rootsRef.value = [rootOf('Movies', 'revoked')];
    const wrapper = await mountView();
    const card = wrapper.get('.scan-view__card');

    expect(card.text()).toContain('授权已失效');
    expect(card.text()).toContain('这个目录当前不能扫描');
    expect(card.get('button.btn--primary').attributes('disabled')).toBeDefined();

    await card.get('.scan-view__link').trigger('click');
    await flushPromises();
    expect(wrapper.find('.sheet-stub').exists()).toBe(true);
  });

  it('台账按需展开，并在扫描落定后重取索引计数', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.counts['lr:Movies'] = 10;
    h.ledger = [runOf('lr:Movies', 'completed'), runOf('lr:Movies', 'canceled')];
    const wrapper = await mountView();
    const card = wrapper.get('.scan-view__card');

    expect(wrapper.find('.scan-view__ledger').exists()).toBe(false);
    await card.findAll('button').find((b) => b.text() === '扫描台账')!.trigger('click');
    await flushPromises();
    expect(wrapper.find('.scan-view__ledger').exists()).toBe(true);
    expect(wrapper.text()).toContain('已取消');
    expect(card.text()).toContain('索引 10 条');

    // 一轮在跑 → 落定：计数要跟着重取，否则首页显示的是开跑前的数
    setRuns({ 'lr:Movies': runOf('lr:Movies', 'running', { finishedAt: null }) });
    appEvents.emit('localScan:progress', {
      rootId: 'lr:Movies',
      runId: 'run-lr:Movies-running',
      state: 'running',
      stats: runOf('lr:Movies', 'running').stats,
      currentDir: 'Season 1',
    });
    await flushPromises();
    expect(wrapper.get('.scan-view__card').text()).toContain('扫描中');

    h.counts['lr:Movies'] = 4_321;
    setRuns({ 'lr:Movies': runOf('lr:Movies', 'completed') });
    appEvents.emit('localScan:changed', { rootId: 'lr:Movies', runId: 'r2', state: 'completed' });
    await flushPromises();
    expect(wrapper.get('.scan-view__card').text()).toContain('4,321 条');
  });

  it('顶栏「目录管理」开面板，页脚回设置页走路由', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    const wrapper = await mountView();

    await wrapper.get('.scan-view__head-btn').trigger('click');
    expect(wrapper.find('.sheet-stub').exists()).toBe(true);

    const links = wrapper.findAll('.scan-view__link');
    await links[links.length - 1]!.trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings');
  });
});

describe('扫描页四类账（IM-03 批次 D / 决策 W8）', () => {
  /** 展开台账并返回其文本 */
  async function openLedger(wrapper: VueWrapper): Promise<string> {
    const card = wrapper.get('.scan-view__card');
    await card.findAll('button').find((b) => b.text() === '扫描台账')!.trigger('click');
    await flushPromises();
    return wrapper.get('.scan-view__ledger').text();
  }

  it('卡片只在缺失或需权限非零时占行，零与未核算都不显示', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    setRuns({
      'lr:Movies': runOf('lr:Movies', 'completed', {
        stats: {
          seen: 100,
          written: 90,
          skippedByExt: 10,
          dirs: 3,
          failedDirs: 0,
          skippedByDepth: 0,
          missing: 3,
          permissionMarked: 1,
        },
      }),
    });
    const wrapper = await mountView();
    expect(wrapper.get('.scan-view__card').text()).toContain('缺失 3');
    expect(wrapper.get('.scan-view__card').text()).toContain('需权限 1');

    // 核算过但确实一条没缺：卡片不再唠叨（细节看台账）
    setRuns({
      'lr:Movies': runOf('lr:Movies', 'completed', {
        stats: {
          seen: 100,
          written: 90,
          skippedByExt: 10,
          dirs: 3,
          failedDirs: 0,
          skippedByDepth: 0,
          missing: 0,
          permissionMarked: 0,
        },
      }),
    });
    await flushPromises();
    expect(wrapper.get('.scan-view__card').text()).not.toContain('缺失');
  });

  it('台账行念出新增 / 变化 / 缺失 / 改名配对，并把未配对与待补指纹也带上', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.ledger = [
      runOf('lr:Movies', 'completed', {
        stats: {
          seen: 100,
          written: 90,
          skippedByExt: 10,
          dirs: 3,
          failedDirs: 0,
          skippedByDepth: 0,
          added: 2,
          changed: 1,
          missing: 3,
          rematched: 1,
          unmatched: 2,
          permissionMarked: 4,
          hashSkipped: 5,
        },
      }),
    ];
    const wrapper = await mountView();
    const text = await openLedger(wrapper);
    expect(text).toContain('新增 2');
    expect(text).toContain('变化 1');
    expect(text).toContain('缺失 3');
    expect(text).toContain('改名配对 1');
    expect(text).toContain('需权限 4');
    expect(text).toContain('未配对 2');
    expect(text).toContain('指纹待补 5');
  });

  it('取消 / 失败的台账行写「未核算」，不写成缺失 0（决策 W3 的界面后果）', async () => {
    h.rootsRef.value = [rootOf('Movies')];
    h.ledger = [
      runOf('lr:Movies', 'canceled', {
        stats: {
          seen: 40,
          written: 20,
          skippedByExt: 0,
          dirs: 1,
          failedDirs: 0,
          skippedByDepth: 0,
          added: 20,
          changed: 0,
        },
      }),
    ];
    const wrapper = await mountView();
    const text = await openLedger(wrapper);
    expect(text).toContain('缺失 未核算');
    expect(text).toContain('改名配对 未核算');
    expect(text).toContain('新增 20');
    expect(text).not.toContain('缺失 0');
  });
});
