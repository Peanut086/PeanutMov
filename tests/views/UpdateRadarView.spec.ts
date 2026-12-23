/**
 * 更新雷达页（F01）装配单测
 *
 * 服务层整体 mock，走真实的 `updateRadarStore`——这一层要钉的是只有页面才会犯的错：
 * 1. **进页顺序**：`load → markSeen → check`。反过来清红点会跑在旧快照上，用户刚进页
 *    红点还在（这是本页唯一会被当成 bug 的时序）；
 * 2. **让路必须念人话**：一轮被离线/让路挡下时顶部显示原因，而不是列表静止假装在跑；
 * 3. **强制整轮之后要再清一次红点**：`全部检查` 会在后台写新事件，不重清就留下「看完了还亮着」；
 * 4. **卡片那枚「立即检查」不许放大成整轮**：用户点一张卡，不该把别的剧一起打到源上；
 * 5. **写库失败要念出来**：开关显示拨过去了、库里没落，就是两张脸。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const svc = vi.hoisted(() => ({
  listRecords: vi.fn(),
  markSeen: vi.fn(),
  checkDue: vi.fn(),
  checkOne: vi.fn(),
  setFlags: vi.fn(),
  untrack: vi.fn(),
}));
const h = vi.hoisted(() => ({
  calls: [] as string[],
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  push: vi.fn(),
}));

vi.mock('@/services/episodeRadarService', () => ({
  episodeRadarService: {
    listRecords: svc.listRecords,
    markSeen: svc.markSeen,
    checkDue: svc.checkDue,
    checkOne: svc.checkOne,
    setFlags: svc.setFlags,
    untrack: svc.untrack,
  },
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: h.success, info: h.info, error: h.error }),
}));
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: {} }),
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: vi.fn() }),
}));

import RadarCard from '@/components/radar/RadarCard.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import StateView from '@/components/common/StateView.vue';
import UpdateRadarView from '@/views/UpdateRadarView.vue';
import { RADAR_MAX_WORKS } from '@/shared/constants';
import type { RadarCheckResult, RadarRoundResult, UpdateRadarRecord } from '@/types';

function recordOf(over: Partial<UpdateRadarRecord> = {}): UpdateRadarRecord {
  return {
    workKey: '山那边的城市',
    title: '山那边的城市',
    year: 2020,
    season: null,
    mediaId: 'src-a:m1',
    sourceIds: ['src-a'],
    enabled: true,
    notify: true,
    autoDownload: false,
    lastKnownEpisode: 12,
    lastFingerprint: '-:12:src-a',
    nextCheckAt: 2_000_000,
    lastCheckedAt: 1_000_000,
    lastError: null,
    seenAt: 1_000_000,
    events: [{ at: 1_200_000, kind: 'new-episodes', episode: 18, text: '更新 6 集（至第 18 集）', batchId: null }],
    createdAt: 1,
    updatedAt: 1_000_000,
    ...over,
  };
}

function roundOf(over: Partial<RadarRoundResult> = {}): RadarRoundResult {
  return { checked: 1, updated: 0, failed: 0, deferred: 0, skipped: null, results: [], ...over };
}

function checkResultOf(over: Partial<RadarCheckResult> = {}): RadarCheckResult {
  return { workKey: '山那边的城市', outcome: 'updated', episode: 18, added: 6, notified: false, batchId: null, detail: null, ...over };
}

/** 顶栏具名插槽在 `AppHeader: true` 下不渲染，「全部检查」就没法点——桩里把 actions 透出来 */
async function mountView(): Promise<VueWrapper> {
  return mount(UpdateRadarView, {
    global: {
      plugins: [createPinia()],
      stubs: { AppHeader: { template: '<header><slot name="actions" /></header>' } },
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.calls.length = 0;
  svc.listRecords.mockImplementation(async () => {
    h.calls.push('load');
    return [recordOf()];
  });
  svc.markSeen.mockImplementation(async () => {
    h.calls.push('markSeen');
    return 1;
  });
  svc.checkDue.mockImplementation(async () => {
    h.calls.push('check');
    return roundOf();
  });
  svc.checkOne.mockResolvedValue(checkResultOf());
  svc.setFlags.mockResolvedValue(recordOf());
  svc.untrack.mockResolvedValue({ removed: true, canceled: 2 });
});

describe('进页时序', () => {
  it('顺序是 load → markSeen → 检查：清红点不能跑在旧快照上', async () => {
    await mountView();
    await flushPromises();
    // 夹在中间的 load 是 store 的写后刷新：服务是替身、不会 emit，所以它退回自己读一遍
    expect(h.calls).toEqual(['load', 'markSeen', 'load', 'check', 'load']);
  });

  it('发现更新才报喜，没更新不占屏', async () => {
    svc.checkDue.mockResolvedValue(roundOf({ updated: 2 }));
    await mountView();
    await flushPromises();
    expect(h.success).toHaveBeenCalledWith('发现 2 部有更新');
    expect(h.info).not.toHaveBeenCalled();
  });
});

describe('让路要说人话', () => {
  it('整轮被前台挡下时顶部念原因，而不是让列表静止', async () => {
    svc.checkDue.mockResolvedValue(roundOf({ skipped: 'busy', deferred: 3 }));
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.get('.radar-skip').text()).toContain('前台正忙');
  });

  it('都没到点时念「都还没到检查时间」，不该被念成失败', async () => {
    svc.checkDue.mockResolvedValue(roundOf({ skipped: 'ttl' }));
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.get('.radar-skip').text()).toContain('都还没到检查时间');
    expect(h.error).not.toHaveBeenCalled();
  });

  it('空态只说明去哪儿追，不假装在检查', async () => {
    svc.listRecords.mockResolvedValue([]);
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.text()).toContain('还没有追的剧');
    expect(wrapper.text()).toContain('详情页点「追这部剧」');
    expect(wrapper.find('.radar-list').exists()).toBe(false);
  });
});

describe('全部检查', () => {
  it('强制整轮，并在写完之后重清一次红点', async () => {
    const wrapper = await mountView();
    await flushPromises();
    h.calls.length = 0;
    await wrapper.get('.radar-check').trigger('click');
    await flushPromises();
    expect(svc.checkDue).toHaveBeenLastCalledWith('page', { force: true });
    expect(h.calls).toEqual(['check', 'load', 'markSeen', 'load']);
  });

  it('整轮没发起时把原因念成提示，不静默', async () => {
    const wrapper = await mountView();
    await flushPromises();
    svc.checkDue.mockImplementation(async () => {
      h.calls.push('check');
      return roundOf({ skipped: 'offline' });
    });
    h.calls.length = 0;
    await wrapper.get('.radar-check').trigger('click');
    await flushPromises();
    expect(h.info).toHaveBeenCalledWith('当前离线，没有发起请求');
  });

  it('检查在飞时顶部按钮禁用并改文案，卡片一并置灰', async () => {
    let release!: () => void;
    const gate = new Promise<RadarRoundResult>((resolve) => {
      release = () => resolve(roundOf());
    });
    svc.checkDue.mockReturnValue(gate);
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.get('.radar-check').attributes('disabled')).toBeDefined();
    expect(wrapper.get('.radar-check').text()).toContain('检查中');
    expect(wrapper.findAll('.switch--disabled')).toHaveLength(3);
    release();
    await flushPromises();
    expect(wrapper.findAll('.switch--disabled')).toHaveLength(0);
  });
});

describe('单部动作', () => {
  it('卡片上的「立即检查」只打这一部，不发起整轮', async () => {
    const wrapper = await mountView();
    await flushPromises();
    h.calls.length = 0;
    await wrapper.get('.btn--secondary').trigger('click');
    await flushPromises();
    expect(svc.checkOne).toHaveBeenCalledWith('山那边的城市', { force: true });
    expect(svc.checkDue).not.toHaveBeenCalledWith('page', { force: true });
  });

  it('单部读不出结果时念服务给的成因，没有成因才说「没有新集」', async () => {
    svc.checkOne.mockResolvedValue(checkResultOf({ outcome: 'skipped-busy', added: 0, detail: '搜索在途' }));
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.get('.btn--secondary').trigger('click');
    await flushPromises();
    expect(h.info).toHaveBeenCalledWith('搜索在途');
    expect(h.success).not.toHaveBeenCalled();
  });

  it('取消追更真的撤回了通知时要在文案里报数，一条没撤就别提', async () => {
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.get('.radar-card__remove').trigger('click');
    await flushPromises();
    expect(h.success).toHaveBeenCalledWith('已取消追更《山那边的城市》，相关通知一并撤回');

    svc.untrack.mockResolvedValue({ removed: true, canceled: 0 });
    await wrapper.get('.radar-card__remove').trigger('click');
    await flushPromises();
    expect(h.success).toHaveBeenLastCalledWith('已取消追更《山那边的城市》');
  });

  it('标题点进去带的是这条记录自己的条目 id', async () => {
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.get('.radar-card__title').trigger('click');
    expect(h.push).toHaveBeenCalledWith('/detail/src-a%3Am1');
  });
});

describe('开关', () => {
  it('开关只写自己那一格，成功后重取整表', async () => {
    const wrapper = await mountView();
    await flushPromises();
    h.calls.length = 0;
    await wrapper.findAll('.switch')[2].trigger('click');
    await flushPromises();
    expect(svc.setFlags).toHaveBeenCalledWith('山那边的城市', { autoDownload: true });
    expect(h.calls).toEqual(['load']);
  });

  it('写库失败要报错，不能让界面停在「已开启」', async () => {
    svc.setFlags.mockRejectedValue({ code: 'E_DB', message: '写入失败', detail: null, retryable: true, httpStatus: null });
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.findAll('.switch')[0].trigger('click');
    await flushPromises();
    expect(h.error).toHaveBeenCalledWith('写入失败');
  });
});

describe('台账口径', () => {
  it('顶部只报「多少部 + 什么时候会查」，不承诺常驻轮询', async () => {
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.get('.radar-cap').text()).toBe(`1/${RADAR_MAX_WORKS} 部 · 只在启动、回前台、进本页时检查`);
  });

  it('读取失败给可重试的错误态，且不在未知状态上继续写', async () => {
    svc.listRecords.mockRejectedValueOnce({ code: 'E_DB', message: '追更记录读取失败' });
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.findComponent(StateView).props('state')).toBe('error');
    // 台账没读出来就不清红点、不打源：否则一次读失败会变成两笔脏账
    expect(svc.markSeen).not.toHaveBeenCalled();
    expect(svc.checkDue).not.toHaveBeenCalled();

    h.calls.length = 0;
    await wrapper.findComponent(ErrorState).vm.$emit('retry');
    await flushPromises();
    // 重试是重走一遍进页时序：红点该在用户真看到列表的那一刻清
    expect(h.calls).toEqual(['load', 'markSeen', 'load', 'check', 'load']);
    expect(wrapper.findComponent(RadarCard).exists()).toBe(true);
  });
});
