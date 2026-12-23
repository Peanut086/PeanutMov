/**
 * 源体检入口（F05）界面接线单测
 *
 * 服务与面板各自有独立用例；这里只钉「用户在源管理区点得到、看见的是真事」这四条：
 * 1. 进页面只回填上次的结论，**不弹窗也不发请求**（打开设置页不该顺手打几百个源）；
 * 2. 「源体检」把目标交给批量入口，并按完成数逐条把结论并进面板；
 * 3. 离线只念一句，绝不发请求；
 * 4. 面板上的「重测」只跑那一个源，批量目标只取启用源且封顶 12 个。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
  runMany: vi.fn(),
  listCached: vi.fn(),
  invalidate: vi.fn(),
  offline: false,
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push, replace: vi.fn() }),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => mocks.toast }));
// 离线判定走 store 注入，桩成开关最稳（组件树里只有本区用它）
vi.mock('@/composables/useOnlineStatus', () => ({
  useOnlineStatus: () => ({
    isOffline: { get value() { return mocks.offline; } },
    isOnline: { get value() { return !mocks.offline; } },
  }),
}));
// 批量入口要按参数逐条上报，用桩最省事；面板依赖的 META 常量保持真实
vi.mock('@/services/sourcePreflightService', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/services/sourcePreflightService');
  return { ...actual, sourcePreflightService: mocks };
});

import SourceManageSection from '@/components/source/SourceManageSection.vue';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { useSourceStore } from '@/stores/sourceStore';
import type { SourcePreflightReport } from '@/services/sourcePreflightService';
import type { Source } from '@/types';

import { resetAll } from '../unit/helpers';

function sourceOf(id: string, over: Partial<Source> = {}): Source {
  const now = Date.now();
  return {
    id,
    key: `k-${id}`,
    name: `采集站-${id}`,
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: `https://${id}.example.com`,
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function reportOf(sourceId: string, checkedAt: number): SourcePreflightReport {
  return {
    sourceId,
    sourceName: `采集站-${sourceId}`,
    verdict: 'usable',
    summary: '五层全通',
    steps: [{ level: 'connect', status: 'pass', message: '接口答话', latencyMs: 120, counts: {} }],
    sampleTitle: null,
    checkedAt,
    totalMs: 800,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountSection(): Promise<VueWrapper> {
  setActivePinia(createPinia());
  const wrapper = mount(SourceManageSection);
  await useSourceStore().load();
  await settle();
  return wrapper;
}

function buttonByText(wrapper: VueWrapper, text: string) {
  return wrapper.findAll('button').find((node) => node.text().replace(/\s+/g, '').includes(text));
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.offline = false;
  await resetAll();
  mocks.listCached.mockResolvedValue([]);
  mocks.runMany.mockResolvedValue([]);
});

describe('源体检入口（F05）', () => {
  it('进页面回填结论但不弹窗、不发请求', async () => {
    await sourceRepo.save(sourceOf('src-a'));
    mocks.listCached.mockResolvedValue([reportOf('src-a', Date.now())]);

    const wrapper = await mountSection();

    expect(wrapper.find('.preflight').exists()).toBe(false);
    expect(mocks.runMany).not.toHaveBeenCalled();
    const toggle = buttonByText(wrapper, '展开体检结论');
    expect(toggle, '有旧结论时必须给展开入口').toBeTruthy();
    await toggle!.trigger('click');
    expect(wrapper.findAll('.preflight__card')).toHaveLength(1);
  });

  it('点「源体检」把目标交给批量入口，并按完成数逐条并进面板', async () => {
    await sourceRepo.save(sourceOf('src-a'));
    await sourceRepo.save(sourceOf('src-b'));
    const now = Date.now();
    mocks.runMany.mockImplementation(
      async ({ sourceIds, onProgress }: { sourceIds: string[]; onProgress: (d: number, t: number, r: SourcePreflightReport | null) => void }) => {
        onProgress(1, sourceIds.length, reportOf('src-a', now));
        onProgress(2, sourceIds.length, reportOf('src-b', now + 1));
        return [];
      },
    );

    const wrapper = await mountSection();
    await buttonByText(wrapper, '源体检')!.trigger('click');
    await settle();

    expect(mocks.runMany.mock.calls[0]?.[0].sourceIds.sort()).toEqual(['src-a', 'src-b']);
    expect(wrapper.find('.preflight').exists()).toBe(true);
    expect(wrapper.findAll('.preflight__card')).toHaveLength(2);
    expect(mocks.toast.success).toHaveBeenCalledWith('已体检 2 个源');
  });

  it('离线只念一句，一个请求都不发', async () => {
    await sourceRepo.save(sourceOf('src-a'));

    const wrapper = await mountSection();
    mocks.offline = true;
    await buttonByText(wrapper, '源体检')!.trigger('click');
    await settle();

    expect(mocks.runMany).not.toHaveBeenCalled();
    expect(mocks.toast.info).toHaveBeenCalledWith('当前离线，源体检不发起请求');
    expect(wrapper.find('.preflight').exists()).toBe(false);
  });

  it('面板上的「重测」只跑那一个源', async () => {
    await sourceRepo.save(sourceOf('src-a'));
    await sourceRepo.save(sourceOf('src-b'));
    const now = Date.now();
    mocks.listCached.mockResolvedValue([reportOf('src-a', now), reportOf('src-b', now + 1)]);

    const wrapper = await mountSection();
    await buttonByText(wrapper, '展开体检结论')!.trigger('click');
    const retest = wrapper.findAll('.preflight__retest');

    expect(retest).toHaveLength(2);
    await retest[1]?.trigger('click');
    await settle();

    const ids = mocks.runMany.mock.calls[0]?.[0].sourceIds;
    expect(ids).toEqual(['src-b']);
  });

  it('批量目标只取启用源并封顶 12 个', async () => {
    for (let i = 0; i < 14; i += 1) await sourceRepo.save(sourceOf(`src-${i}`));
    await sourceRepo.save(sourceOf('src-off', { enabled: false }));

    const wrapper = await mountSection();

    expect(buttonByText(wrapper, '源体检（12）'), '按钮文案得念出这一轮要跑几个').toBeTruthy();
    await buttonByText(wrapper, '源体检')!.trigger('click');
    await settle();

    const ids = mocks.runMany.mock.calls[0]?.[0].sourceIds as string[];
    expect(ids).toHaveLength(12);
    expect(ids).not.toContain('src-off');
  });
});
