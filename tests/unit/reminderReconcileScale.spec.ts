/**
 * EXT-06 R-06：`reminders` 1000 条时启动 `reconcile` 的耗时用例
 *
 * 验收报告里那条风险的原文是：「提醒上限 50 条为『非终态』计数——用户长期不出门（不做
 * reconcile）时终态记录会持续占用 `reminders` store，虽不占 50 条名额，但 `reconcile` 每次
 * 启动要全表扫描」，并建议「补一条 1000 条时 reconcile 耗时的性能用例」。本用例就是把这句话
 * 变成闸门，三条口径：
 *
 * 1. **全表扫描确实发生**：`checked` 等于表内总行数（含终态），不是只数非终态那 50 条——
 *    如果哪天改成按状态取行，这条会红，逼着把口径写清楚而不是悄悄换掉；
 * 2. **稳态不写库**：排期与原生一致时，1000 行里只有真正发生状态迁移的那些进 `saveMany`，
 *    终态行原样躺着（R-06 担心的正是「每轮都把 1000 行重写一遍」这种形状）；
 * 3. **耗时在预算内**：预算取本机实测的量级上限，够宽松以躲开 CI 抖动，但足以抓住
 *    「把 O(n) 写成 O(n²)」或「每行一次事务」这类真实退化。
 *
 * 造数刻意按长期不出门的形状：七成终态（fired / missed / cancelled）+ 两成半未来排期 +
 * 半成到点。原生排期表填成与 `notifyAt` 一致，否则对账会把「测试没排期」误算成补排开销，
 * 量到的就不是扫描而是排期。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { reminderRepo } from '@/db/repositories/reminderRepo';
import { nativeIdOf, reminderService } from '@/services/reminderService';
import type { Reminder, ReminderState } from '@/types';

import { resetAll } from './helpers';

const { schedulerMock } = vi.hoisted(() => ({
  schedulerMock: {
    pendingSchedules: [] as Array<{ nativeId: number; at: number | null }>,
    ensurePermission: vi.fn(async () => 'granted' as const),
    peekPermission: vi.fn(async () => 'granted' as const),
    getDeliveryState: vi.fn(async () => ({
      notificationsEnabled: true,
      channelExists: true,
      channelImportance: 4,
      exactAlarmsAllowed: true,
      batteryOptimizationIgnored: true,
    })),
    schedule: vi.fn(async () => ({ scheduled: true })),
    getPendingIds: vi.fn(async () => schedulerMock.pendingSchedules.map((item) => item.nativeId)),
    getPendingSchedules: vi.fn(async () => schedulerMock.pendingSchedules),
    onReceived: vi.fn(() => () => undefined),
    onAction: vi.fn(() => () => undefined),
    cancel: vi.fn(async (_ids: number[]) => ({ canceled: 0 })),
  },
}));

vi.mock('@/native/notificationScheduler', () => ({ notificationScheduler: schedulerMock }));

const MINUTE = 60_000;
const TOTAL = 1000;
const TERMINAL = 700;
const FUTURE = 250;
/** 1000 - 700 - 250 = 50 条到点 */
const DUE = TOTAL - TERMINAL - FUTURE;
/** 本机三轮实测：首轮 138 / 139 / 153ms（含 50 行落库），稳态 6 / 7 / 8ms（纯扫描）；
 *  预算取首轮最慢值的 5 倍，够躲 CI 抖动，又拦得住「每行一次事务」这类量级退化 */
const BUDGET_MS = 800;

function reminderOf(index: number, state: ReminderState, at: number, notifyAt: number, now: number): Reminder {
  const id = `r_scale_${index}`;
  return {
    id,
    liveSourceId: 'live-a',
    epgSourceId: null,
    channelKey: `id:ch${index % 40}`,
    channelName: `频道 ${index % 40}`,
    programmeKey: `p${index}`,
    programmeTitle: `节目 ${index}`,
    startAt: at,
    endAt: at + 30 * MINUTE,
    leadMinutes: 5,
    notifyAt,
    state,
    nativeId: nativeIdOf(id),
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** 按「长期没出门」的形状铺 1000 条，并把原生排期表填成与 notifyAt 一致（稳态） */
async function seed(now: number): Promise<void> {
  const rows: Reminder[] = [];
  for (let i = 0; i < TERMINAL; i += 1) {
    const state: ReminderState = i % 3 === 0 ? 'fired' : i % 3 === 1 ? 'missed' : 'cancelled';
    rows.push(reminderOf(i, state, now - (i + 1) * MINUTE, now - (i + 1) * MINUTE - 5 * MINUTE, now));
  }
  for (let i = 0; i < FUTURE; i += 1) {
    const startAt = now + (i + 20) * MINUTE;
    rows.push(reminderOf(TERMINAL + i, 'scheduled', startAt, startAt - 5 * MINUTE, now));
  }
  for (let i = 0; i < DUE; i += 1) {
    rows.push(reminderOf(TERMINAL + FUTURE + i, 'scheduled', now + 10 * MINUTE, now - 1_000, now));
  }
  await reminderRepo.saveMany(rows);
  schedulerMock.pendingSchedules = rows
    .filter((row) => row.state === 'scheduled')
    .map((row) => ({ nativeId: row.nativeId, at: row.notifyAt }));
}

beforeEach(async () => {
  await resetAll();
  schedulerMock.pendingSchedules = [];
  vi.clearAllMocks();
});

describe('EXT-06 R-06：1000 条 reminders 的 reconcile 规模', () => {
  it('全表扫描确实发生，且耗时在预算内', async () => {
    const now = Date.now();
    await seed(now);

    const result = await reminderService.reconcile(now);
    expect(result.checked).toBe(TOTAL);
    expect(result.elapsedMs, `实测 ${result.elapsedMs}ms / 预算 ${BUDGET_MS}ms`).toBeLessThan(BUDGET_MS);
  });

  it('稳态下只写发生迁移的行：50 条到点转 firing，终态行原样不动', async () => {
    const now = Date.now();
    await seed(now);
    const saveMany = vi.spyOn(reminderRepo, 'saveMany');

    const result = await reminderService.reconcile(now);
    expect(result.fired).toBe(DUE);
    expect(result.missed).toBe(0);
    expect(result.rescheduled).toBe(0);
    expect(schedulerMock.schedule).not.toHaveBeenCalled();
    const written = saveMany.mock.calls.flatMap((call) => call[0] as Reminder[]);
    expect(written).toHaveLength(DUE);
    expect(new Set(written.map((row: Reminder) => row.state))).toEqual(new Set(['firing']));

    saveMany.mockRestore();
  });

  it('第二轮（真·稳态）不再产生迁移，耗时同样在预算内', async () => {
    const now = Date.now();
    await seed(now);
    await reminderService.reconcile(now);
    const saveMany = vi.spyOn(reminderRepo, 'saveMany');

    const second = await reminderService.reconcile(now);
    expect(second.checked).toBe(TOTAL);
    expect(second.fired).toBe(0);
    expect(second.missed).toBe(0);
    expect(second.rescheduled).toBe(0);
    expect(saveMany).not.toHaveBeenCalled();
    expect(second.elapsedMs, `实测 ${second.elapsedMs}ms / 预算 ${BUDGET_MS}ms`).toBeLessThan(BUDGET_MS);

    saveMany.mockRestore();
  });
});
