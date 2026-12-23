/**
 * 离线片单确认面板（F04）单测
 *
 * 面板的价值全在时序上，这里钉四条：
 * 1. **生成 ≠ 入队**：点「生成片单」只算计划并落一张未入队的台账行，`confirm` 一次都不能被调；
 * 2. 生成阶段可取消，取消是静默的（不弹错、不留在「生成中」）；
 * 3. 估不出的东西要在确认页说出来（体积未知 / 空间不足 / 队列截断）；
 * 4. 确认之后给回执并带上被拒原因；关面板只丢面板内的读数，已落的那一张留在台账里。
 *
 * 服务与 store 全部 mock：本文件不触网、不读写 IndexedDB。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  buildDraft: vi.fn(),
  save: vi.fn(),
  confirm: vi.fn(),
  abort: vi.fn(),
}));

vi.mock('@/services/offlinePlanService', () => ({ offlinePlanService: { buildDraft: h.buildDraft } }));
vi.mock('@/stores/offlinePlanStore', () => ({
  useOfflinePlanStore: () => ({ plans: { value: [] }, load: vi.fn(), save: h.save, confirm: h.confirm }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import OfflinePlanSheet from '@/components/download/OfflinePlanSheet.vue';
import { AppError } from '@/shared/errors';
import type { OfflinePlanDraft } from '@/types';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

function draftOf(over: Partial<OfflinePlanDraft> = {}): OfflinePlanDraft {
  return {
    id: 'plan-1',
    mediaId: 'src-a:m1',
    sourceId: 'src-a',
    workKey: 'w-1',
    title: '山那边的城市',
    mode: 'next-episodes',
    targetHours: null,
    requestedCount: 3,
    quality: 'max',
    maxBytes: null,
    items: [1, 2, 3].map((n) => ({
      episodeId: `src-a:m1:e${n}`,
      episodeNumber: n + 3,
      title: `第${n + 3}集`,
      durationSec: 2_400,
      durationGuessed: false,
      estimatedBytes: 3_000_000_000,
      bytesUnknown: false,
    })),
    misses: [],
    totalDurationSec: 7_200,
    estimatedBytes: 9_000_000_000,
    unknownBytesCount: 0,
    guessedDurationCount: 0,
    storage: { freeBytes: 60_000_000_000, requiredBytes: 9_000_000_000, enough: true, reserveBytes: 2_000_000_000 },
    wifiOnlyBlocked: false,
    truncatedByQueue: 0,
    elapsedMs: 1_200,
    ...over,
  };
}

function mountSheet(): VueWrapper {
  return mount(OfflinePlanSheet, {
    props: { modelValue: true, mediaId: 'src-a:m1', title: '山那边的城市' },
    global: { stubs: { BottomSheet: { props: ['modelValue', 'title'], template: '<div class="sheet"><slot /></div>' } } },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.buildDraft.mockResolvedValue(draftOf());
  h.save.mockResolvedValue({ id: 'plan-1', status: 'draft' });
  h.confirm.mockResolvedValue({
    planId: 'plan-1',
    batchId: 'b1',
    created: 3,
    skipped: 0,
    rejected: 0,
    rejectedMessage: null,
    status: 'queued',
  });
});

describe('OfflinePlanSheet', () => {
  it('默认停在表单段：不显示清单，也不生成', async () => {
    const wrapper = mountSheet();
    await settle();
    expect(wrapper.find('.ops-intro').exists()).toBe(true);
    expect(wrapper.find('.ops-items').exists()).toBe(false);
    expect(h.buildDraft).not.toHaveBeenCalled();
  });

  it('生成只调 buildDraft，绝不入队（未确认不下载）', async () => {
    const wrapper = mountSheet();
    await settle();
    await wrapper.findAll('.ops-mode')[0].trigger('click');
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    expect(h.buildDraft).toHaveBeenCalledTimes(1);
    // 生成即落一张未入队的台账行——没有这一步，下载页的「离线片单」一节永远是空的
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0][0]).toMatchObject({ id: 'plan-1', mode: 'next-episodes' });
    expect(h.buildDraft.mock.calls[0][0]).toMatchObject({
      mediaId: 'src-a:m1',
      mode: 'next-episodes',
      requestedCount: expect.any(Number),
    });
    expect(h.confirm).not.toHaveBeenCalled();
    expect(wrapper.findAll('.ops-item')).toHaveLength(3);
    expect(wrapper.find('.ops-summary').text()).toContain('3 集');
  });

  it('切到时长模式后传的是 targetHours，并说明上限', async () => {
    const wrapper = mountSheet();
    await settle();
    await wrapper.findAll('.ops-mode')[1].trigger('click');
    expect(wrapper.find('.ops-hint').text()).toContain('小时');
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    expect(h.buildDraft.mock.calls[0][0]).toMatchObject({ mode: 'hours', targetHours: expect.any(Number) });
    expect(h.buildDraft.mock.calls[0][0].requestedCount).toBeUndefined();
  });

  it('确认页把估不出与不够用的情况说出来', async () => {
    h.buildDraft.mockResolvedValue(
      draftOf({
        estimatedBytes: null,
        unknownBytesCount: 2,
        truncatedByQueue: 4,
        wifiOnlyBlocked: true,
        storage: { freeBytes: 4_000_000_000, requiredBytes: 9_000_000_000, enough: false, reserveBytes: 2_000_000_000 },
      }),
    );
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    const notes = wrapper.find('.ops-notes').text();
    expect(notes).toContain('2 集没能估出体积');
    expect(notes).toContain('少排了 4 集');
    expect(notes).toContain('仅 Wi-Fi');
    expect(notes).toContain('剩余空间不足');
    expect(wrapper.find('.ops-summary').text()).toContain('体积待复检');
    expect(wrapper.find('.ops-storage').classes()).toContain('ops-storage--tight');
  });

  it('缺集与失败原因如实列出，含未纳入的计数', async () => {
    h.buildDraft.mockResolvedValue(
      draftOf({
        misses: [1, 2, 3, 4].map((n) => ({
          episodeId: `x${n}`,
          episodeNumber: n,
          message: `取址失败（第${n}集）`,
        })),
      }),
    );
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    expect(wrapper.find('.ops-miss').text()).toContain('另有 1 集未纳入');
  });

  it('点确认才入队，回执里带上被拒数与成因', async () => {
    h.confirm.mockResolvedValue({
      planId: 'plan-1',
      batchId: 'b1',
      created: 2,
      skipped: 0,
      rejected: 1,
      rejectedMessage: '下载队列已满',
      status: 'queued',
    });
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    await wrapper.find('.ops-actions .btn--primary').trigger('click');
    await settle();
    expect(h.confirm).toHaveBeenCalledWith('plan-1');
    // 回执落在面板自己身上（不再有对外事件：宿主没有要处置的东西，留一个没人听的 emit 就是第二个接口）
    expect(wrapper.find('.ops-hint').exists()).toBe(true);
    expect(wrapper.text()).toContain('已排入 2 集');
    expect(wrapper.text()).toContain('1 集被拒');
    expect(wrapper.text()).toContain('下载队列已满');
  });

  it('返回调整丢弃草稿，再点生成是第二次全新计算（不复用上次的地址）', async () => {
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    await wrapper.find('.ops-actions .btn--secondary').trigger('click');
    await settle();
    expect(wrapper.find('.ops-intro').exists()).toBe(true);
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    expect(h.buildDraft).toHaveBeenCalledTimes(2);
  });

  it('取消生成走 abort 且不弹错', async () => {
    const captor: { reject?: (e: unknown) => void } = {};
    h.buildDraft.mockImplementation(
      (_params: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          captor.reject = reject;
        }),
    );
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    const cancel = wrapper.findAll('.ops-actions .btn--secondary')[0];
    expect(wrapper.text()).toContain('取分集');
    await cancel.trigger('click');
    await settle();
    captor.reject?.(new AppError('E_ABORTED', '已取消'));
    await settle();
    expect(wrapper.find('.ops-error').exists()).toBe(false);
    expect(wrapper.find('.ops-intro').exists()).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it('生成失败时把成因显示在原位，并允许重新生成', async () => {
    h.buildDraft.mockRejectedValue(new AppError('E_NOT_FOUND', '这部剧没有需要新下载的集（已下完或已看完）'));
    const wrapper = mountSheet();
    await settle();
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    expect(wrapper.find('.ops-error').text()).toContain('没有需要新下载的集');
    // 算不出来就没有可落的行：台账不会被塞进一张空计划
    expect(h.save).not.toHaveBeenCalled();
    // 失败后仍停在表单段，「生成片单」可再点
    expect(wrapper.find('.ops-items').exists()).toBe(false);
    expect((wrapper.find('.btn--primary').element as HTMLButtonElement).disabled).toBe(false);
  });

  it('关掉面板会掐掉在飞的生成', async () => {
    // 生成必须真的还在飞：否则组件早已把 controller 置空，关面板无从掐断（用例会变成永真）
    const captor: { reject?: (e: unknown) => void } = {};
    h.buildDraft.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          captor.reject = reject;
        }),
    );
    const wrapper = mountSheet();
    await settle();
    const spy = vi.spyOn(AbortController.prototype, 'abort');
    await wrapper.find('.btn--primary').trigger('click');
    await settle();
    await wrapper.setProps({ modelValue: false });
    await settle();
    expect(spy).toHaveBeenCalled();
    captor.reject?.(new AppError('E_ABORTED', '已取消'));
    await settle();
    spy.mockRestore();
  });
});
