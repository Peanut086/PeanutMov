/**
 * 离线片单台账（F04）单测
 *
 * 钉三条界面口径：
 * 1. 状态跟着下载任务表说人话，`draft` 行才给「入队」，已下完的行不再给按钮；
 * 2. 上一次入队的失败原因要留在行上（用户回来时得知道为什么没动）；
 * 3. 删除只删片单，不碰已建的任务——文案必须这么说。
 *
 * store 全部 mock：本文件不读写 IndexedDB。
 */
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  plans: [] as unknown[],
  load: vi.fn(),
  read: vi.fn(),
  confirm: vi.fn(),
  remove: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/stores/offlinePlanStore', () => ({
  useOfflinePlanStore: () => ({ plans: h.plans, load: h.load, read: h.read, confirm: h.confirm, remove: h.remove }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: h.success, error: h.error, info: vi.fn() }),
}));

import OfflinePlanLedger from '@/components/download/OfflinePlanLedger.vue';
import type { OfflinePlanRecord } from '@/types';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

function rowOf(over: Partial<OfflinePlanRecord> = {}): OfflinePlanRecord {
  return {
    id: 'plan-1',
    workKey: 'w-1',
    mediaId: 'src-a:m1',
    sourceId: 'src-a',
    title: '山那边的城市',
    mode: 'next-episodes',
    targetHours: null,
    requestedCount: 6,
    quality: 'max',
    maxBytes: null,
    episodeIds: ['e1', 'e2', 'e3'],
    estimatedBytes: 9_000_000_000,
    unknownBytesCount: 0,
    batchIds: [],
    status: 'draft',
    lastError: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
  };
}

async function mountWith(rows: OfflinePlanRecord[]) {
  h.plans.length = 0;
  h.plans.push(...rows);
  const wrapper = mount(OfflinePlanLedger);
  await settle();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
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

describe('OfflinePlanLedger', () => {
  it('每行念得出：标题、状态、集数与预算、体积', async () => {
    const wrapper = await mountWith([rowOf()]);
    const rows = wrapper.findAll('.ops-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('山那边的城市');
    expect(rows[0].text()).toContain('未入队');
    expect(rows[0].text()).toContain('3 集');
    expect(rows[0].text()).toContain('6 集预算');
    expect(rows[0].text()).toContain('8.4 GB');
  });

  it('估不出体积时不报 0，改说待复检', async () => {
    const wrapper = await mountWith([rowOf({ estimatedBytes: null })]);
    expect(wrapper.find('.ops-row').text()).toContain('体积待复检');
  });

  it('时长预算的片单按小时说，小时数缺失也不冒充集数', async () => {
    const wrapper = await mountWith([rowOf({ mode: 'hours', targetHours: 6, requestedCount: null })]);
    expect(wrapper.find('.ops-row').text()).toContain('6 小时预算');
  });

  it('只有未入队与入队失败的行给「入队」按钮', async () => {
    const wrapper = await mountWith([
      rowOf({ id: 'a', status: 'draft' }),
      rowOf({ id: 'b', status: 'failed' }),
      rowOf({ id: 'c', status: 'queued' }),
      rowOf({ id: 'd', status: 'completed' }),
      rowOf({ id: 'e', status: 'partial' }),
    ]);
    expect(wrapper.findAll('.ops-row')).toHaveLength(5);
    expect(wrapper.findAll('.ops-row__actions .btn--secondary')).toHaveLength(2);
  });

  it('点入队走一次确认，成功后回报集数', async () => {
    const wrapper = await mountWith([rowOf()]);
    await wrapper.find('.ops-row__actions .btn--secondary').trigger('click');
    await settle();
    expect(h.confirm).toHaveBeenCalledWith('plan-1');
    expect(h.success).toHaveBeenCalledWith(expect.stringContaining('已排入 3 集'));
  });

  it('整批被拒时报失败原因而不是假称成功', async () => {
    h.confirm.mockResolvedValue({
      planId: 'plan-1',
      batchId: null,
      created: 0,
      skipped: 0,
      rejected: 3,
      rejectedMessage: '下载队列已满(200)，先清理再试',
      status: 'failed',
    });
    const wrapper = await mountWith([rowOf()]);
    await wrapper.find('.ops-row__actions .btn--secondary').trigger('click');
    await settle();
    expect(h.error).toHaveBeenCalledWith(expect.stringContaining('队列已满'));
    expect(h.success).not.toHaveBeenCalled();
  });

  it('上一次的失败原因留在行上', async () => {
    const wrapper = await mountWith([rowOf({ status: 'failed', lastError: '所选剧集暂无可用的播放地址' })]);
    expect(wrapper.find('.ops-row__error').text()).toContain('暂无可用的播放地址');
    expect(wrapper.find('.ops-row__status--failed').exists()).toBe(true);
  });

  it('删除只删片单行，明说任务不受影响', async () => {
    const wrapper = await mountWith([rowOf()]);
    await wrapper.find('.ops-row__delete').trigger('click');
    await settle();
    expect(h.remove).toHaveBeenCalledWith('plan-1');
    expect(h.success).toHaveBeenCalledWith(expect.stringContaining('下载任务不受影响'));
  });

  it('一行处理期间按钮置灰，连点不重复提交', async () => {
    const captor: { release?: (value: unknown) => void } = {};
    h.confirm.mockImplementation(
      () =>
        new Promise((resolve) => {
          captor.release = resolve;
        }),
    );
    const wrapper = await mountWith([rowOf(), rowOf({ id: 'plan-2' })]);
    const buttons = wrapper.findAll('.ops-row__actions .btn--secondary');
    await buttons[0].trigger('click');
    await flush();
    expect((buttons[1].element as HTMLButtonElement).disabled).toBe(true);
    captor.release?.({ planId: 'plan-1', batchId: 'b1', created: 1, skipped: 0, rejected: 0, rejectedMessage: null, status: 'queued' });
    await settle();
  });
});
