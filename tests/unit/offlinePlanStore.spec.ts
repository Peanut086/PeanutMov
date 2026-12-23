/**
 * 离线片单 Store 的镜子纪律（F04）
 *
 * 服务层那张卡（`offlinePlanService.spec.ts`）钉「库里是什么样」，两张界面卡钉「渲染出什么」。
 * 这个 store 夹在中间，只有它能钉住三条自己的口径：
 *
 * 1. **写一次只重读一遍**：写完等订阅发起的那次刷新，自己不额外再读。读两遍不只是浪费，
 *    还让「哪次读算数」变成 races（HI-02 的片单 store 踩过）。
 * 2. **只认最后一次读取**（`seq` 闸门）：连续删除会连着发事件，两次全量读的完成顺序不确定，
 *    晚到的旧快照会把刚删掉的行盖回台账。
 * 3. **`confirm` 的结论原样透传**：`rejected` 的集数与成因都要交给界面念给用户，store 不吞不改。
 *
 * 真库真服务（只有 `confirmPlan` 用桩，那条链路的取址与建任务由服务层用例负责），
 * 两次读的先后用闸门 Promise 手工控制——不控顺序的话总是新的后完成，正好把要测的缺陷掩盖掉。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { appEvents } from '@/services/events';
import { offlinePlanService } from '@/services/offlinePlanService';
import { useOfflinePlanStore } from '@/stores/offlinePlanStore';
import type { OfflinePlanConfirmResult, OfflinePlanDraft } from '@/types';

import { resetAll } from './helpers';

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 让已排队的微任务与宏任务跑完，用来断言「不会发生」那类性质 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

function draftOf(id: string, over: Partial<OfflinePlanDraft> = {}): OfflinePlanDraft {
  return {
    id,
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
      episodeNumber: n,
      title: `第${n}集`,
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
    storage: null,
    wifiOnlyBlocked: false,
    truncatedByQueue: 0,
    elapsedMs: 1_200,
    ...over,
  };
}

describe('离线片单 store', () => {
  let store: ReturnType<typeof useOfflinePlanStore>;

  beforeEach(async () => {
    await resetAll();
    setActivePinia(createPinia());
    vi.restoreAllMocks();
    store = useOfflinePlanStore();
  });

  it('空库是 empty 而不是 error；生成一张草稿就进台账且状态是未入队', async () => {
    await store.load();
    expect(store.state).toBe('empty');
    expect(store.plans).toEqual([]);
    expect(store.error).toBeNull();

    const record = await store.save(draftOf('p-1'));
    expect(record.status).toBe('draft');
    expect(store.state).toBe('success');
    expect(store.plans.map((row) => row.id)).toEqual(['p-1']);
    // 只写 id 清单：行里没有任何地址可泄（隐私口径由服务层用例逐条钉，这里只钉落库形态）
    expect(store.plans[0].episodeIds).toEqual(['src-a:m1:e1', 'src-a:m1:e2', 'src-a:m1:e3']);
    expect(store.plans[0].batchIds).toEqual([]);
  });

  it('写完靠订阅重取一遍，自己不额外再读', async () => {
    await store.load();
    const list = vi.spyOn(offlinePlanService, 'listPlans');

    await store.save(draftOf('p-1'));
    expect(list).toHaveBeenCalledTimes(1);
    await store.save(draftOf('p-2'));
    expect(list).toHaveBeenCalledTimes(2);

    await store.remove('p-1');
    expect(list).toHaveBeenCalledTimes(3);
    expect(store.plans.map((row) => row.id)).toEqual(['p-2']);
  });

  it('晚到的旧快照不盖新结果（连删两次不会把刚删的那条弹回来）', async () => {
    await store.save(draftOf('p-1'));
    await store.save(draftOf('p-2'));
    await store.load();
    const list = vi.spyOn(offlinePlanService, 'listPlans');
    const first = defer<Awaited<ReturnType<typeof offlinePlanService.listPlans>>>();
    const second = defer<Awaited<ReturnType<typeof offlinePlanService.listPlans>>>();
    // 真实顺序：读 #1 先发但后完成（stale，还带着 p-1），读 #2 先发先完成（fresh）
    list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    appEvents.emit('offline-plans:changed', { id: 'p-1' });
    appEvents.emit('offline-plans:changed', { id: 'p-1' });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    const rows = await offlinePlanService.listPlans();
    second.resolve(rows.filter((row) => row.id !== 'p-1'));
    await vi.waitFor(() => expect(store.plans.map((row) => row.id)).toEqual(['p-2']));
    first.resolve(rows);
    await settle();
    expect(store.plans.map((row) => row.id)).toEqual(['p-2']);
  });

  it('confirm 把服务结论原样交回，包括被拒集数与成因', async () => {
    await store.save(draftOf('p-1'));
    await store.load();
    const receipt: OfflinePlanConfirmResult = {
      planId: 'p-1',
      batchId: 'b-1',
      created: 2,
      skipped: 0,
      rejected: 1,
      rejectedMessage: '剩余空间不足，1 集未排入',
      status: 'queued',
    };
    const confirm = vi.spyOn(offlinePlanService, 'confirmPlan').mockResolvedValue(receipt);

    const signal = new AbortController().signal;
    const result = await store.confirm('p-1', { signal });
    expect(confirm).toHaveBeenCalledWith('p-1', { signal });
    expect(result).toBe(receipt);
    // 服务没落库（桩），store 退回自己读一遍——不会因为没有事件就把列表清空
    expect(store.state).toBe('success');
    expect(store.plans.map((row) => row.id)).toEqual(['p-1']);
  });

  it('confirm 失败时行的状态由服务侧决定，store 只如实反映重取结果', async () => {
    await store.save(draftOf('p-1'));
    await store.load();
    vi.spyOn(offlinePlanService, 'confirmPlan').mockRejectedValue(new Error('库写不进去'));

    await expect(store.confirm('p-1')).rejects.toThrow('库写不进去');
    // 抛错时不吞刷新以外的副作用：列表仍是写之前那一张草稿，没被改成半截状态
    expect(store.plans[0].status).toBe('draft');
  });

  it('$dispose 之后事件不再重读，状态清干净', async () => {
    await store.load();
    const list = vi.spyOn(offlinePlanService, 'listPlans');
    store.$dispose();
    expect(store.plans).toEqual([]);
    expect(store.state).toBe('idle');
    expect(store.error).toBeNull();

    list.mockClear();
    appEvents.emit('offline-plans:changed', { id: null });
    await settle();
    expect(list).not.toHaveBeenCalled();
  });
});
