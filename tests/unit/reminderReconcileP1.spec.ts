import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reminderRepo } from '@/db/repositories/reminderRepo';
import { nativeIdOf, reminderService } from '@/services/reminderService';
import type { Reminder, ReminderState } from '@/types';

import { resetAll } from './helpers';

/**
 * EXT-06 P1 复审整改（REV-10 / REV-20）
 *
 * - REV-10：`reconcile` 必须比对原生排期时刻（`|pendingAt - notifyAt| > 60s` 才重排）；
 *   `startAutoReconcile` 返回的清理函数必须真正移除监听；
 *   `firedReminders` 通过回调交给 UI 做页内提示；
 * - REV-20：`leadMinutes = 0` 时 `notifyAt === startAt`（开播时刻提醒）。
 *
 * 这里把原生通知层整体 mock 成「已授权 + 可控待触发列表」，
 * web 环境的 `unsupported` 降级路径由 `reminderService.spec.ts` 覆盖。
 */

const { schedulerMock } = vi.hoisted(() => {
  const state = {
    pendingSchedules: [] as Array<{ nativeId: number; at: number | null }>,
  };
  return {
    schedulerMock: {
      state,
      ensurePermission: vi.fn(async () => 'granted' as const),
      peekPermission: vi.fn(async () => 'granted' as const),
      // P2-2：排期路径会读投递快照，桩里给一个「全绿」状态，档位判成 exact
      getDeliveryState: vi.fn(async () => ({
        notificationsEnabled: true,
        channelExists: true,
        channelImportance: 4,
        exactAlarmsAllowed: true,
        batteryOptimizationIgnored: true,
      })),
      schedule: vi.fn(async () => ({ scheduled: true })),
      getPendingIds: vi.fn(async () => state.pendingSchedules.map((item) => item.nativeId)),
      getPendingSchedules: vi.fn(async () => state.pendingSchedules),
      onReceived: vi.fn(
        (_cb: (payload: { id: number; extra?: Record<string, unknown> }) => void) => () => undefined,
      ),
      onAction: vi.fn(
        (_cb: (payload: { id: number; extra?: Record<string, unknown> }) => void) => () => undefined,
      ),
      cancel: vi.fn(async (_ids: number[]) => ({ canceled: 0 })),
    },
  };
});

vi.mock('@/native/notificationScheduler', () => ({ notificationScheduler: schedulerMock }));

const MINUTE = 60_000;
const CHANNEL_KEY = 'id:cctv1.hd';

function reminderOf(over: Partial<Reminder> & { id: string }): Reminder {
  const now = Date.now();
  return {
    liveSourceId: 'live-a',
    epgSourceId: null,
    channelKey: CHANNEL_KEY,
    channelName: 'CCTV-1 综合',
    programmeKey: 'p1',
    programmeTitle: '新闻联播',
    startAt: now + 60 * MINUTE,
    endAt: now + 90 * MINUTE,
    leadMinutes: 5,
    notifyAt: now + 55 * MINUTE,
    state: 'scheduled' as ReminderState,
    nativeId: nativeIdOf(over.id),
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function sleep(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 让挂起的 promise 链（对账 / 仓储读写）落地 */
async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) await sleep(5);
}

beforeEach(async () => {
  await resetAll();
  schedulerMock.state.pendingSchedules = [];
  schedulerMock.ensurePermission.mockClear();
  schedulerMock.schedule.mockClear();
  schedulerMock.cancel.mockClear();
  schedulerMock.getPendingSchedules.mockClear();
  schedulerMock.onReceived.mockClear();
  schedulerMock.onAction.mockClear();
});

describe('REV-10：reconcile 比对原生排期时刻', () => {
  it('原生排期与 notifyAt 偏差 ≤ 60s → 不重排', async () => {
    const record = reminderOf({ id: 'r_drift_small' });
    await reminderRepo.save(record);
    schedulerMock.state.pendingSchedules = [
      { nativeId: record.nativeId, at: record.notifyAt + 45_000 },
    ];

    const result = await reminderService.reconcile(Date.now());
    expect(result.rescheduled).toBe(0);
    expect(schedulerMock.schedule).not.toHaveBeenCalled();
  });

  it('原生排期与 notifyAt 偏差 > 60s → 取消旧排期后按 notifyAt 重排', async () => {
    const record = reminderOf({ id: 'r_drift_big' });
    await reminderRepo.save(record);
    schedulerMock.state.pendingSchedules = [
      { nativeId: record.nativeId, at: record.notifyAt + 5 * MINUTE },
    ];

    const result = await reminderService.reconcile(Date.now());
    expect(result.rescheduled).toBe(1);
    expect(schedulerMock.schedule).toHaveBeenCalledTimes(1);
    const firstCall = schedulerMock.schedule.mock.calls[0] as unknown[];
    expect(firstCall[0]).toMatchObject({
      nativeId: record.nativeId,
      at: record.notifyAt,
    });
  });

  it('原生排期缺失（无 pending 记录）→ 补排', async () => {
    const record = reminderOf({ id: 'r_missing' });
    await reminderRepo.save(record);
    schedulerMock.state.pendingSchedules = [];

    const result = await reminderService.reconcile(Date.now());
    expect(result.rescheduled).toBe(1);
    expect(schedulerMock.schedule).toHaveBeenCalledTimes(1);
  });

  it('排期时间无法解析（at=null）时不误伤，保持原排期', async () => {
    const record = reminderOf({ id: 'r_unknown_at' });
    await reminderRepo.save(record);
    schedulerMock.state.pendingSchedules = [{ nativeId: record.nativeId, at: null }];

    const result = await reminderService.reconcile(Date.now());
    expect(result.rescheduled).toBe(0);
    expect(schedulerMock.schedule).not.toHaveBeenCalled();
  });
});

describe('REV-10：startAutoReconcile 的接线与清理', () => {
  it('启动即对账，回前台再对账；返回的清理函数移除监听', async () => {
    const off = reminderService.startAutoReconcile();
    await flush();
    const afterStart = schedulerMock.getPendingSchedules.mock.calls.length;
    expect(afterStart).toBeGreaterThan(0);
    expect(schedulerMock.onReceived).toHaveBeenCalledTimes(1);
    expect(schedulerMock.onAction).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    const afterResume = schedulerMock.getPendingSchedules.mock.calls.length;
    expect(afterResume).toBeGreaterThan(afterStart);

    off();
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    expect(schedulerMock.getPendingSchedules.mock.calls.length).toBe(afterResume);
  });

  it('到点提醒通过 onFired 回调交给 UI（页内提示数据源）', async () => {
    const now = Date.now();
    const due = reminderOf({
      id: 'r_due',
      startAt: now + 10 * MINUTE,
      endAt: now + 40 * MINUTE,
      notifyAt: now - 1_000,
      state: 'scheduled',
    });
    await reminderRepo.save(due);

    const fired: Reminder[] = [];
    const off = reminderService.startAutoReconcile((reminders) => fired.push(...reminders));
    await flush();

    expect(fired.map((item) => item.id)).toContain(due.id);
    const stored = await reminderRepo.get(due.id);
    expect(stored?.state).toBe('firing');
    off();
  });
});

describe('REV-20：leadMinutes = 0（开播时刻提醒）', () => {
  it('notifyAt 等于 startAt（不被 5s 兜底改写）', async () => {
    const startAt = Date.now() + 30 * MINUTE;
    const created = await reminderService.upsert({
      liveSourceId: 'live-a',
      channelKey: CHANNEL_KEY,
      channelName: 'CCTV-1 综合',
      programmeKey: `${startAt}:新闻联播`,
      programmeTitle: '新闻联播',
      startAt,
      endAt: startAt + 30 * MINUTE,
      leadMinutes: 0,
    });
    expect(created.leadMinutes).toBe(0);
    expect(created.notifyAt).toBe(startAt);
  });
});

describe('P1-04 / AC-168：前台不重复弹系统通知', () => {
  it('对账到点（firedReminders）→ 先撤销该 nativeId 的系统通知，再交页内提示', async () => {
    const now = Date.now();
    const due = reminderOf({
      id: 'r_due_cancel',
      startAt: now + 10 * MINUTE,
      endAt: now + 40 * MINUTE,
      notifyAt: now - 1_000,
      state: 'scheduled',
    });
    await reminderRepo.save(due);

    const fired: Reminder[] = [];
    const off = reminderService.startAutoReconcile((reminders) => fired.push(...reminders));
    await flush();

    expect(schedulerMock.cancel).toHaveBeenCalled();
    const canceledIds = schedulerMock.cancel.mock.calls.flatMap((call) => call[0] as number[]);
    expect(canceledIds).toContain(due.nativeId);
    expect(fired.map((item) => item.id)).toContain(due.id);
    off();
  });

  it('前台收到原生通知（received）→ 立即撤销该通知，页内提示照常', async () => {
    const record = reminderOf({ id: 'r_received', state: 'scheduled' });
    await reminderRepo.save(record);

    const events: Array<{ kind: string; id: string | null }> = [];
    const off = reminderService.onNativeReceived((event) => {
      events.push({ kind: event.kind, id: event.reminder?.id ?? null });
    });
    const receivedHandler = schedulerMock.onReceived.mock.calls[0]?.[0];
    expect(receivedHandler).toBeTypeOf('function');

    receivedHandler!({ id: record.nativeId });
    await flush();

    const canceledIds = schedulerMock.cancel.mock.calls.flatMap((call) => call[0] as number[]);
    expect(canceledIds).toContain(record.nativeId);
    expect(events).toEqual([{ kind: 'received', id: record.id }]);
    expect((await reminderRepo.get(record.id))?.state).toBe('fired');
    off();
  });

  it('点击通知（action）不额外撤销，仍返回定位路由', async () => {
    const record = reminderOf({ id: 'r_action', state: 'scheduled' });
    await reminderRepo.save(record);

    const routes: Array<string | null> = [];
    const off = reminderService.onNativeReceived((event) => {
      if (event.kind === 'action') routes.push(event.route);
    });
    const actionHandler = schedulerMock.onAction.mock.calls[0]?.[0];
    expect(actionHandler).toBeTypeOf('function');

    schedulerMock.cancel.mockClear();
    actionHandler!({ id: record.nativeId });
    await flush();

    expect(schedulerMock.cancel).not.toHaveBeenCalled();
    expect(routes[0]).toContain('/live?source=live-a');
    // P2-02：深链带上 channelKey，同一直播源内的同名频道才能精确锚定
    expect(routes[0]).toContain(`channelKey=${encodeURIComponent(CHANNEL_KEY)}`);
    // 空格按 %20 编码（不是 URLSearchParams 的 `+`），否则 LiveView 读回的频道名带字面加号
    expect(routes[0]).toContain('channel=CCTV-1%20');
    off();
  });
});
