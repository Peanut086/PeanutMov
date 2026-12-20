import { flushPromises, shallowMount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CleanupUndoEntry, SessionCacheCaps } from '@/types';
import DownloadsView from '@/views/DownloadsView.vue';
import SettingsView from '@/views/SettingsView.vue';
import SettingsRow from '@/components/settings/SettingsRow.vue';
import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import { AppError } from '@/shared/errors';
import { useSettingsStore } from '@/stores/settingsStore';

const h = vi.hoisted(() => ({
  entries: [] as unknown[],
  listCleaned: vi.fn(),
  restore: vi.fn(),
  handlers: {} as Record<string, (payload: never) => void>,
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn(), action: vi.fn() },
  load: vi.fn(async (): Promise<void> => undefined),
  tasks: null as unknown,
}));

vi.mock('@/services/autoCleanupService', () => ({
  listCleanedEntries: () => h.listCleaned(),
  restoreCleaned: (taskId: string) => h.restore(taskId),
}));
vi.mock('@/services/events', () => ({
  appEvents: {
    on: vi.fn((name: string, cb: (payload: never) => void) => {
      h.handlers[name] = cb;
      return () => {
        delete h.handlers[name];
      };
    }),
  },
}));
vi.mock('@/services/sparkField', () => ({ attachSparkCanvas: vi.fn() }));
vi.mock('@/services/offlineRemuxMigration', () => ({
  getOfflineOptimizeState: () => ({ active: false, done: 0, total: 0, percent: 0, title: null }),
}));
vi.mock('@/services/downloadService', () => ({
  downloadService: {
    getSpeedLimit: () => ({ limit: 'unlimited' }),
    getCurrentSpeed: () => ({ totalBps: 0 }),
    bringToFront: vi.fn(),
    retryBatch: vi.fn(),
    redownload: vi.fn(),
  },
}));
vi.mock('@/services/storageHeadroom', () => ({
  readHeadroom: () => Promise.resolve({ measured: false, freeBytes: 0, minFreeBytes: 0, enough: true, checkedAt: 0 }),
}));
vi.mock('@/services/storagePersistence', () => ({
  peekStoragePersistence: () => null,
  readStoragePersistence: () => Promise.resolve(null),
  requestStoragePersistence: () => Promise.resolve(null),
}));
vi.mock('@/native/logs', () => ({
  logApi: {
    getStatus: vi.fn(async () => ({ enabled: false, sizeBytes: 0, lines: 0 })),
    setEnabled: vi.fn(async () => undefined),
    clean: vi.fn(async () => ({ removed: 0 })),
    export: vi.fn(async () => ({ path: null })),
  },
}));
vi.mock('@capacitor/share', () => ({ Share: { share: vi.fn(async () => ({})) } }));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useRoute: () => ({ query: {} }),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => h.toast }));
vi.mock('@/composables/useOnlineStatus', () => ({ useOnlineStatus: () => ({ isOffline: false }) }));
vi.mock('@/composables/useHaptic', () => ({ useHaptic: () => ({ haptic: vi.fn() }) }));
vi.mock('@/composables/useCompletionCeremony', () => ({
  useCompletionCeremony: () => ({ celebrateId: null, celebrateSummary: false, observe: vi.fn(() => ({ fresh: [] })) }),
}));
vi.mock('@/composables/useDebounce', () => ({
  useDebounce: (fn: () => void) => Object.assign(fn, { flush: vi.fn(), cancel: vi.fn() }),
}));
/**
 * HM-03 批次 2：设置页那行念的是媒体库会话缓存的现场读数。
 * 给一份定死的账，是为了能断言「淘汰总数怎么汇总」和「读数是不是打开时重拍的」——
 * 真实的触顶行为由 `tests/unit/librarySessionCacheCap.spec.ts` 覆盖。
 */
const cacheReadout = vi.hoisted(() => ({
  value: {
    aggregate: { entries: 6, entryCap: 20, bytes: 2 * 1024 * 1024, byteCap: 8 * 1024 * 1024, evictions: 12 },
    candidate: { entries: 50, entryCap: 50, bytes: 4 * 1024, inflight: 1, evictions: 88 },
    resolvedPlay: { entries: 180, entryCap: 200, bytes: 8 * 1024, evictions: 20 },
  } as Record<string, Record<string, number>>,
}));
vi.mock('@/services/libraryService', async (importOriginal) => ({
  // 每拍一次给一份新副本，否则用例里改数字会连旧快照一起改掉，「重拍」就验不出来
  ...(await importOriginal<typeof import('@/services/libraryService')>()),
  sessionCacheStats: () => structuredClone(cacheReadout.value),
}));
/** IM-01：设置页那行只念服务层缓存，测试直接喂缓存内容（探针与落库由 service/sheet 两处 spec 覆盖） */
const localRoots = vi.hoisted(() => ({
  rootsRef: null as unknown as { value: Array<Record<string, unknown>> },
}));
vi.mock('@/services/localRootService', async () => {
  const { shallowRef } = await import('vue');
  const roots = shallowRef<Array<Record<string, unknown>>>([]);
  localRoots.rootsRef = roots;
  return {
    isCheckStale: () => false,
    localRootIdOf: (uri: string) => `lr:${uri}`,
    localRootService: {
      roots,
      capability: async () => ({ supported: true, mode: 'saf-tree', reason: null }),
      list: async () => roots.value,
      add: vi.fn(),
      refresh: vi.fn(),
      refreshAll: vi.fn(),
      ensureRootAccess: vi.fn(),
      remove: vi.fn(),
    },
  };
});
vi.mock('@/stores/downloadStore', async () => {
  const { ref } = await import('vue');
  const tasks = ref<Array<Record<string, unknown>>>([]);
  h.tasks = tasks;
  return {
    useDownloadStore: () => ({
      state: 'ready',
      get tasks() {
        return tasks.value;
      },
      summary: {},
      error: null,
      postprocess: {},
      load: h.load,
      calculateStorageUsage: vi.fn(async () => ({ totalBytes: 0, fileCount: 0, partialBytes: 0 })),
      removeMany: vi.fn(),
      remove: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      retry: vi.fn(),
      pauseAll: vi.fn(),
      resumeAll: vi.fn(),
      clearFailed: vi.fn(),
      clearCompleted: vi.fn(),
    }),
  };
});

/**
 * B6 的两个界面落点。
 *
 * 清理发生在启动后 20 秒，用户基本不在页面上，所以这里刻意不用 toast 报"我删了东西"——
 * 界面上要的是一条能挂满 7 天撤销期的入口：告诉你删了几集、腾了多少，以及怎么找回来。
 * 设置侧反过来：开关本身要能把「按集判定 / 进度保留 / 可撤销」讲清楚，否则用户不敢开。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

function entry(overrides: Partial<CleanupUndoEntry> = {}): CleanupUndoEntry {
  return {
    taskId: 'task-1',
    input: {
      sourceId: 'demo',
      mediaId: 'demo:m1',
      episodeId: 'demo:m1:e1',
      episodeNumber: 1,
      title: '士兵突击',
      url: 'https://cdn.example.com/a.mp4',
    } as CleanupUndoEntry['input'],
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    finishedAt: Date.now() - 3 * DAY_MS,
    removedAt: Date.now() - 60_000,
    freedBytes: 12 * MB,
    fileDeleted: true,
    ...overrides,
  };
}

function mountDownloads() {
  return shallowMount(DownloadsView, {
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        PullToRefresh: { template: '<div><slot /></div>' },
        BottomSheet: {
          props: ['title', 'modelValue'],
          emits: ['update:modelValue'],
          template: `<div class="sheet" :data-title="title" :data-open="String(Boolean(modelValue))">
            <button class="sheet__close" type="button" @click="$emit('update:modelValue', false)">关闭</button>
            <slot />
          </div>`,
        },
        DownloadItem: { props: ['task'], template: '<article />' },
        DownloadSummary: { template: '<div />' },
        EmptyState: { template: '<div>empty</div>' },
      },
    },
  });
}

describe('DownloadsView B6 自动清理撤销入口', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    h.entries = [];
    // 列表非空才走成功分支（空列表会整页换成 EmptyState，横幅所在区块根本不渲染）
    (h.tasks as { value: Array<Record<string, unknown>> }).value = [
      { id: 'keep-1', status: 'completed', title: '仍然在库的一集', episodeNumber: 5, episodeTitle: '第 5 集' },
    ];
    h.load.mockResolvedValue(undefined);
    h.listCleaned.mockImplementation(() => Promise.resolve([...h.entries]));
    h.restore.mockResolvedValue(undefined);
    h.toast.success.mockReset();
    h.toast.error.mockReset();
  });

  it('没有清理记录时不出现横幅', async () => {
    const wrapper = mountDownloads();
    await flushPromises();

    expect(wrapper.find('.cleanup-hint').exists()).toBe(false);
  });

  it('有记录时给条数与释放体积，并显示每条的剧名与「看完于」', async () => {
    h.entries = [entry(), entry({ taskId: 'task-2', episodeTitle: '第 2 集', freedBytes: 4 * MB })];
    const wrapper = mountDownloads();
    await flushPromises();

    const hint = wrapper.get('.cleanup-hint').text();
    expect(hint).toContain('已清理 2 集');
    expect(hint).toContain('16.0 MB');

    const sheet = wrapper.get('[data-title="自动清理记录"]').text();
    expect(sheet).toContain('士兵突击');
    expect(sheet).toContain('第 2 集');
    expect(sheet).toContain('看完于 3 天前');
  });

  it('文件没删掉的条目单独说明：只清了记录', async () => {
    h.entries = [entry({ fileDeleted: false })];
    const wrapper = mountDownloads();
    await flushPromises();

    expect(wrapper.get('.cleanup-item__warn').text()).toContain('文件未能删除');
  });

  it('撤销按 taskId 调服务，成功后刷新台账与列表', async () => {
    h.entries = [entry()];
    const wrapper = mountDownloads();
    await flushPromises();
    h.listCleaned.mockResolvedValue([]);

    wrapper.get('.cleanup-item button').trigger('click');
    await flushPromises();

    expect(h.restore).toHaveBeenCalledWith('task-1');
    expect(h.listCleaned).toHaveBeenCalledTimes(2);
    expect(h.load).toHaveBeenCalledTimes(2);
    expect(h.toast.success).toHaveBeenCalledWith('已重新加入下载队列');
  });

  it('撤销失败（源已下线）把原因说出来，不假装成功', async () => {
    h.entries = [entry()];
    const wrapper = mountDownloads();
    await flushPromises();
    // 真实服务在台账过期 / 重建被拒时抛的就是带 code 的 AppError，界面原话转述
    h.restore.mockRejectedValueOnce(new AppError('E_NOT_FOUND', '该清理记录已过期'));

    wrapper.get('.cleanup-item button').trigger('click');
    await flushPromises();

    expect(h.toast.error).toHaveBeenCalledWith('该清理记录已过期');
    expect(h.toast.success).not.toHaveBeenCalled();
  });

  it('cleanup:auto 到账时重捞台账并刷新列表', async () => {
    const wrapper = mountDownloads();
    await flushPromises();
    expect(wrapper.find('.cleanup-hint').exists()).toBe(false);

    h.entries = [entry()];
    h.handlers['cleanup:auto']({ removed: 1, freedBytes: 12 * MB } as never);
    await flushPromises();

    expect(wrapper.get('.cleanup-hint').text()).toContain('已清理 1 集');
    expect(h.load).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('D-E：撤销成功后这一行留在台账里改口「已撤销」，而不是凭空消失', async () => {
    // 台账真值：撤销后 service 只剩 task-2，UI 侧的留行不进来
    const ledger: CleanupUndoEntry[] = [entry({ taskId: 'task-2', episodeTitle: '第 2 集' })];
    h.entries = [entry(), ...ledger];
    const wrapper = mountDownloads();
    await flushPromises();
    h.listCleaned.mockImplementation(() => Promise.resolve([...ledger]));

    wrapper.get('.cleanup-item button').trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.cleanup-item');
    expect(rows).toHaveLength(2);
    expect(rows[0].classes()).toContain('cleanup-item--restored');
    expect(rows[0].get('[data-test="cleanup-restored"]').text()).toBe('已撤销 · 已重新排队');
    expect(rows[0].find('button').text()).toBe('已撤销');
    expect(rows[0].find('button').attributes('disabled')).toBeDefined();
    expect(rows[1].find('button').text()).toBe('撤销');

    // 已成事实的行不该再按得动（否则同集二次入队）
    h.restore.mockClear();
    rows[0].find('button').trigger('click');
    await flushPromises();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('D-E：关掉台账后留行收回，重开只剩台账真值，不长期冒充可撤销项', async () => {
    // 台账真值：撤销后 service 只剩 task-2，UI 侧的留行不进来
    const ledger: CleanupUndoEntry[] = [entry({ taskId: 'task-2', episodeTitle: '第 2 集' })];
    h.entries = [entry(), ...ledger];
    const wrapper = mountDownloads();
    await flushPromises();
    h.listCleaned.mockImplementation(() => Promise.resolve([...ledger]));

    // 先看门是否真的开着：stub 恒渲染插槽，开合只能靠 modelValue 读
    wrapper.get('.cleanup-hint button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-title="自动清理记录"]').attributes('data-open')).toBe('true');

    wrapper.get('.cleanup-item button').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.cleanup-item')).toHaveLength(2);

    wrapper.get('[data-title="自动清理记录"] .sheet__close').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-title="自动清理记录"]').attributes('data-open')).toBe('false');

    wrapper.get('.cleanup-hint button').trigger('click');
    await flushPromises();

    const rows = wrapper.findAll('.cleanup-item');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('第 2 集');
    expect(rows[0].find('button').text()).toBe('撤销');
    expect(wrapper.find('[data-test="cleanup-restored"]').exists()).toBe(false);
  });
});

/**
 * 设置页整具壳（B6 与 IM-01 两段共用）。
 *
 * 行、面板都是 stub：要验的是"视图把什么值交给行、点了之后开哪个面板"，
 * 不是面板内部的排版——那部分由 `tests/components/LocalRootSheet.spec.ts` 覆盖。
 */
function mountSettings() {
  return shallowMount(SettingsView, {
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        SafeArea: { template: '<div><slot /></div>' },
        AppHeader: { template: '<header><slot name="actions" /></header>' },
        BottomSheet: {
          props: ['title', 'modelValue'],
          template: '<div class="sheet" :data-title="title"><slot /></div>',
        },
        SettingsRow: {
          props: ['label', 'value', 'description', 'chevron', 'danger', 'switchValue'],
          emits: ['click', 'update:switchValue'],
          template: '<button class="row" type="button" @click="$emit(\'click\')"></button>',
        },
        SettingsGroup: { props: ['title'], template: '<section><slot /></section>' },
        SourceManageSection: { template: '<div />' },
        DanmakuSettingsSheet: { template: '<div />' },
        ErrorState: { template: '<div>error</div>' },
        LoadingSpinner: { template: '<div />' },
      },
    },
  });
}

describe('SettingsView B6 看完自动清理开关', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    await settings.load();
    vi.spyOn(settings, 'update').mockResolvedValue(undefined as never);
  });

  /** 行本身是 stub，按组件 props 定位才不依赖 DOM 顺序与文案 */
  function cleanupRow(wrapper: ReturnType<typeof mountSettings>) {
    return wrapper.findAllComponents(SettingsRow).find((row) => row.props('label') === '看完自动清理');
  }

  it('默认关闭，并写明「进度保留」', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    const row = cleanupRow(wrapper);
    expect(row?.props('value')).toBe('关闭');
    expect(row?.props('description')).toContain('进度保留');
  });

  it('面板给 4 档，选择后按离散天数写设置并说明可撤销', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    cleanupRow(wrapper)?.trigger('click');
    await flushPromises();

    const sheet = wrapper.get('[data-title="看完自动清理"]');
    expect(sheet.findAll('.sheet-list__item').map((b) => b.text().trim().split(' ')[0])).toEqual([
      '关闭',
      '看完',
      '看完',
      '看完',
    ]);
    const seven = sheet.findAll('button').find((b) => b.text().includes('看完 7 天后'));
    seven?.trigger('click');
    await flushPromises();

    expect(useSettingsStore().update).toHaveBeenCalledWith({ download: { autoCleanupAfterDays: 7 } });
    expect(h.toast.success.mock.calls.map(([text]) => text).join('|')).toContain('7 天内可撤销');
  });

  it('写设置失败不谎报已开启', async () => {
    const settings = useSettingsStore();
    vi.mocked(settings.update).mockRejectedValueOnce(
      new AppError('E_STORAGE_QUOTA', '存储空间不足，设置未能保存'),
    );
    const wrapper = mountSettings();
    await flushPromises();

    cleanupRow(wrapper)?.trigger('click');
    await flushPromises();
    const seven = wrapper
      .get('[data-title="看完自动清理"]')
      .findAll('button')
      .find((b) => b.text().includes('看完 7 天后'));
    seven?.trigger('click');
    await flushPromises();

    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('存储空间不足，设置未能保存');
  });
});

describe('SettingsView IM-01 本地目录入口', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    await settings.load();
    localRoots.rootsRef.value = [];
  });

  /** 与 B6 段同理：按组件 props 定位，别依赖行在 DOM 里的位置 */
  function localRootsRow(wrapper: ReturnType<typeof mountSettings>) {
    return wrapper.findAllComponents(SettingsRow).find((row) => row.props('label') === '本地目录');
  }

  it('一个目录都没有时写「未添加」，不用「0 个可访问」冒充核验结果', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    const row = localRootsRow(wrapper);
    expect(row?.props('value')).toBe('未添加');
    expect(row?.props('description')).toContain('读取状态');
  });

  it('有需处理的目录时把两个数分开说，不混成「N 个可访问」', async () => {
    localRoots.rootsRef.value = [
      { id: 'lr:a', displayName: 'Movies', state: 'granted' },
      { id: 'lr:b', displayName: 'Download', state: 'revoked' },
    ];
    const wrapper = mountSettings();
    await flushPromises();

    expect(localRootsRow(wrapper)?.props('value')).toBe('2 个 · 1 个需处理');
  });

  it('核验在途时如实写「核验中」，不把中间态说成结论', async () => {
    localRoots.rootsRef.value = [
      { id: 'lr:a', displayName: 'Movies', state: 'granted' },
      { id: 'lr:b', displayName: 'Download', state: 'checking' },
    ];
    const wrapper = mountSettings();
    await flushPromises();

    expect(localRootsRow(wrapper)?.props('value')).toBe('2 个 · 核验中');
  });

  it('点行开的是本地目录面板（与首页就绪卡同一个组件）', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    await localRootsRow(wrapper)?.trigger('click');
    expect(wrapper.findComponent(LocalRootSheet).props('modelValue')).toBe(true);
  });
});

/**
 * HM-03 批次 2/3（BK-01 的「缓存策略可查看、修改立即生效」）：会话缓存上限的界面落点。
 *
 * 这个面板存在的意义是「上限从代码里的常量变成用户看得见、调得动的东西」，所以要钉的是：
 * 行上给不给得出当前档、面板里给不给得出此刻的占用与淘汰总数、四组档位是不是都在、
 * 点一下设置是否整份写回并立刻反映到界面，以及**没有关掉上限的档位**。
 */
describe('SettingsView HM-03 会话缓存上限', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    await settings.load();
    cacheReadout.value = {
      aggregate: { entries: 6, entryCap: 20, bytes: 2 * 1024 * 1024, byteCap: 8 * 1024 * 1024, evictions: 12 },
      candidate: { entries: 50, entryCap: 50, bytes: 4 * 1024, inflight: 1, evictions: 88 },
      resolvedPlay: { entries: 180, entryCap: 200, bytes: 8 * 1024, evictions: 20 },
    };
    // 替身按真实语义落库：patch 里的档位写回 store，界面才会跟着换「当前」标记
    vi.spyOn(settings, 'update').mockImplementation(async (patch) => {
      const caps = (patch as { sessionCacheCaps?: SessionCacheCaps }).sessionCacheCaps;
      if (caps && settings.settings) settings.settings.sessionCacheCaps = caps;
    });
    h.toast.success.mockReset();
    h.toast.error.mockReset();
  });

  function capsRow(wrapper: ReturnType<typeof mountSettings>) {
    return wrapper.findAllComponents(SettingsRow).find((row) => row.props('label') === '会话缓存上限');
  }

  function openSheet(wrapper: ReturnType<typeof mountSettings>) {
    return wrapper.get('[data-title="会话缓存上限"]');
  }

  it('行上写出当前三档，摘要不含内存字节（字节随现场变，档位才是设置）', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    expect(capsRow(wrapper)?.props('value')).toBe('20 组 · 50 候选 · 200 地址');
    expect(capsRow(wrapper)?.props('description')).toContain('内存水位');
  });

  it('面板给四组档位 × 三档，并且没有「关闭」这一档', async () => {
    const wrapper = mountSettings();
    await flushPromises();
    capsRow(wrapper)?.trigger('click');
    await flushPromises();

    const sheet = openSheet(wrapper);
    const groups = sheet.findAll('.sheet-group');
    expect(groups).toHaveLength(4);
    expect(groups.map((g) => g.get('.sheet-group-title').text())).toEqual([
      '聚合翻页保留的筛选组合数',
      '聚合缓冲的内存上限',
      '换源候选保留的组合数',
      '播放地址保留的条数',
    ]);
    for (const group of groups) expect(group.findAll('.sheet-list__item')).toHaveLength(3);
    // Y1 口径：上限不可关。出现「关闭 / 不限 / 0」任一措辞，HM-03 第 1 条就白做了
    // 注：当前档的按钮文本带「当前」角标（如 `8 MB 当前`），所以按包含判断而非全等
    const texts = sheet.findAll('.sheet-list__item').map((b) => b.text()).join('|');
    expect(texts).not.toMatch(/关闭|不限|无上限|\b0 (组|条|MB)/);
    expect(texts).toContain('8 MB');
    expect(texts).toContain('200 条');
  });

  it('打开面板才拍读数，淘汰总数是三份相加', async () => {
    const wrapper = mountSettings();
    await flushPromises();
    // 没打开过就不该有读数段落（打开时才取一次，不给设置页挂常驻订阅）
    expect(wrapper.find('[data-title="会话缓存上限"]').find('.sheet-desc').exists()).toBe(false);

    capsRow(wrapper)?.trigger('click');
    await flushPromises();

    const text = openSheet(wrapper).get('.sheet-desc').text();
    expect(text).toContain('聚合翻页 6/20 组');
    expect(text).toContain('换源候选 50/50');
    expect(text).toContain('播放地址 180/200');
    expect(text).toContain('本次会话已淘汰 120 条');
  });

  it('点一档整份写回、立刻反映到行与「当前」标记，并重拍读数', async () => {
    const wrapper = mountSettings();
    await flushPromises();
    capsRow(wrapper)?.trigger('click');
    await flushPromises();

    // 现场先变一下：点完档位应当重拍，而不是继续显示打开面板那一刻的账
    cacheReadout.value.aggregate.entries = 8;
    cacheReadout.value.aggregate.evictions = 40;
    const firstGroup = openSheet(wrapper).findAll('.sheet-group')[0];
    const activeOf = () => firstGroup.findAll('.sheet-list__item--active').map((b) => b.text()).join('|');
    expect(activeOf()).toContain('20 组');
    const ten = firstGroup.findAll('.sheet-list__item').find((b) => b.text().includes('10 组'));
    ten?.trigger('click');
    await flushPromises();

    expect(useSettingsStore().update).toHaveBeenCalledWith({
      sessionCacheCaps: {
        aggregateKeys: 10,
        aggregateBytes: 8 * 1024 * 1024,
        candidateEntries: 50,
        resolvedPlayEntries: 200,
      },
    });
    expect(h.toast.success).toHaveBeenCalledWith(expect.stringContaining('已生效'));
    expect(h.toast.error).not.toHaveBeenCalled();
    // 「当前」标记跟着走，行摘要同步
    expect(activeOf()).toContain('10 组');
    expect(openSheet(wrapper).get('.sheet-desc').text()).toContain('聚合翻页 8/20 组');
    expect(openSheet(wrapper).get('.sheet-desc').text()).toContain('本次会话已淘汰 148 条');
    expect(capsRow(wrapper)?.props('value')).toBe('10 组 · 50 候选 · 200 地址');
  });

  it('写设置失败时不谎报已生效', async () => {
    const settings = useSettingsStore();
    vi.mocked(settings.update).mockRejectedValueOnce(
      new AppError('E_STORAGE_QUOTA', '存储空间不足，设置未能保存'),
    );
    const wrapper = mountSettings();
    await flushPromises();
    capsRow(wrapper)?.trigger('click');
    await flushPromises();

    const firstGroup = openSheet(wrapper).findAll('.sheet-group')[0];
    firstGroup
      .findAll('.sheet-list__item')
      .find((b) => b.text().includes('10 组'))
      ?.trigger('click');
    await flushPromises();

    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('存储空间不足，设置未能保存');
  });
});

/**
 * X8 外观开关（复用上面那具设置页壳）。
 *
 * 这一格是「默认关」的功能本体：行上必须如实显示关着，说明里要写清关掉时是什么样子，
 * 否则用户不知道该期待什么。写库失败那条同样要出声——开关看着已经拨过去了、实际没落盘，
 * 是这类全局配色开关最容易被忽略的坑。
 */
describe('SettingsView X8 全局强调色开关', () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    const settings = useSettingsStore();
    await settings.load();
    vi.spyOn(settings, 'update').mockResolvedValue(undefined as never);
    h.toast.success.mockReset();
    h.toast.error.mockReset();
  });

  function accentRow(wrapper: ReturnType<typeof mountSettings>) {
    return wrapper
      .findAllComponents(SettingsRow)
      .find((row) => row.props('label') === '全局强调色跟随海报');
  }

  it('默认关，并写明关闭时保持出厂琥珀金', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    expect(accentRow(wrapper)?.props('switchValue')).toBe(false);
    expect(accentRow(wrapper)?.props('description')).toContain('默认琥珀金');
  });

  it('拨到开：整格写设置并说明已生效', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    accentRow(wrapper)?.vm.$emit('update:switchValue', true);
    await flushPromises();

    expect(useSettingsStore().update).toHaveBeenCalledWith({ accentFromPoster: true });
    expect(h.toast.success).toHaveBeenCalledWith('强调色已跟随海报');
    expect(h.toast.error).not.toHaveBeenCalled();
  });

  it('拨回关：改口「已恢复默认强调色」', async () => {
    const wrapper = mountSettings();
    await flushPromises();

    accentRow(wrapper)?.vm.$emit('update:switchValue', false);
    await flushPromises();

    expect(useSettingsStore().update).toHaveBeenCalledWith({ accentFromPoster: false });
    expect(h.toast.success).toHaveBeenCalledWith('已恢复默认强调色');
  });

  it('写库失败不谎报已开启', async () => {
    const settings = useSettingsStore();
    vi.mocked(settings.update).mockRejectedValueOnce(
      new AppError('E_STORAGE_QUOTA', '存储空间不足，设置未能保存'),
    );
    const wrapper = mountSettings();
    await flushPromises();

    accentRow(wrapper)?.vm.$emit('update:switchValue', true);
    await flushPromises();

    expect(h.toast.success).not.toHaveBeenCalled();
    expect(h.toast.error).toHaveBeenCalledWith('存储空间不足，设置未能保存');
  });
});
