/**
 * 通知口径统一（MX-01 / 决策 U5）
 *
 * 旧现状：同一件「能不能发通知」在三个文件里各判一次——`notificationScheduler` 一句
 * 「非原生就返回 null」把 Web 的即时通知一起否了，`downloadService` 于是自己长了第二套
 * Web 判定，`backupScheduler` 再算第三套。本批把通道与权限问答收进 `notificationScheduler`，
 * 这里锁住收口后的四条口径，并给每条留出「旧写法会怎样」的反例：
 *
 * 1. 通道（`immediateChannelStatus`）与授权（`ensure/peekImmediatePermission`）分家——
 *    权限缓存过一次就再也反映不了用户去系统设置里的改动（BUG-01 那一类）；
 * 2. 老 APK 缺 `LocalNotifications` 桥时，即时通知不该被判成「这台设备不行」；
 * 3. 弹框每会话一次（OPT-18），拒绝后只静默复查；
 * 4. 只读口（`peek*`）任何一端都不许把用户推进授权框。
 *
 * 排期通道（`canScheduleNotifications` / `schedule`）刻意仍只有原生成立：插件的 Web 实现是
 * `setTimeout` + `new Notification`，页面一关排期就没了——把它说成 Web 能力是谎报（U5 里
 * 「Web 排期提醒不在本批开」的同一条理由）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  native: false,
  pluginAvailable: true,
  /** 原生 `checkPermissions` 回显 */
  display: 'prompt',
  /** 原生 `requestPermissions` 回显 */
  requestResult: 'prompt',
  nativeCheckCalls: 0,
  nativeRequestCalls: 0,
  scheduled: [] as Array<Record<string, unknown>>,
  /** 让桥的 schedule 直接 reject（模拟插件崩） */
  throwOnSchedule: false,
  /** Web `Notification.permission` */
  webPermission: 'default',
  /** Web `Notification.requestPermission()` 回显 */
  webRequestResult: 'denied',
  webRequestCalls: 0,
  webShown: [] as Array<{ title: string; body?: string }>,
}));

vi.mock('@/shared/platform', () => ({ isNative: () => env.native }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => env.pluginAvailable },
  registerPlugin: () => ({
    getDeliveryState: async () => ({
      notificationsEnabled: true,
      channelExists: true,
      channelImportance: 4,
      exactAlarmsAllowed: true,
      batteryOptimizationIgnored: false,
    }),
    openSettings: async () => undefined,
  }),
}));

vi.mock('@capacitor/local-notifications', () => ({
  LocalNotifications: {
    checkPermissions: async () => {
      env.nativeCheckCalls += 1;
      return { display: env.display };
    },
    requestPermissions: async () => {
      env.nativeRequestCalls += 1;
      return { display: env.requestResult };
    },
    schedule: async (options: { notifications: Array<Record<string, unknown>> }) => {
      if (env.throwOnSchedule) throw new Error('plugin blew up');
      env.scheduled.push(...options.notifications);
    },
  },
}));

/** 浏览器 `Notification` 替身：只记调用，不真弹 */
function installWebNotification(): void {
  class StubNotification {
    static permission = env.webPermission;
    static async requestPermission(): Promise<string> {
      env.webRequestCalls += 1;
      return env.webRequestResult;
    }
    constructor(title: string, options?: { body?: string }) {
      env.webShown.push({ title, body: options?.body });
    }
  }
  Object.defineProperty(StubNotification, 'permission', {
    configurable: true,
    get: () => env.webPermission,
  });
  vi.stubGlobal('Notification', StubNotification);
}

async function freshScheduler() {
  vi.resetModules();
  return import('@/native/notificationScheduler');
}

beforeEach(() => {
  env.native = false;
  env.pluginAvailable = true;
  env.display = 'prompt';
  env.requestResult = 'prompt';
  env.nativeCheckCalls = 0;
  env.nativeRequestCalls = 0;
  env.scheduled = [];
  env.throwOnSchedule = false;
  env.webPermission = 'default';
  env.webRequestResult = 'denied';
  env.webRequestCalls = 0;
  env.webShown = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('通道判定：immediateChannelStatus / canScheduleNotifications', () => {
  it('Web 有 Notification：通道成立且模式是 web-notification', async () => {
    installWebNotification();
    const { canScheduleNotifications, immediateChannelStatus } = await freshScheduler();
    expect(immediateChannelStatus()).toEqual({ supported: true, mode: 'web-notification', reason: null });
    // 系统托管排期在 Web 不成立（页面一关排期就没了）
    expect(canScheduleNotifications()).toBe(false);
  });

  it('无 Notification API：报 none + notification_api_missing，不是含糊的「不支持」', async () => {
    const { immediateChannelStatus } = await freshScheduler();
    expect(immediateChannelStatus()).toEqual({
      supported: false,
      mode: 'none',
      reason: 'notification_api_missing',
    });
  });

  it('原生且插件在包里：通道是 local-notifications，排期通道成立', async () => {
    env.native = true;
    const { canScheduleNotifications, immediateChannelStatus } = await freshScheduler();
    expect(canScheduleNotifications()).toBe(true);
    expect(immediateChannelStatus()).toEqual({
      supported: true,
      mode: 'local-notifications',
      reason: null,
    });
  });

  it('老 APK 缺桥：排期不成立，但即时通知仍按 Web 通道作答（旧写法会把两件事一起否掉）', async () => {
    env.native = true;
    env.pluginAvailable = false;
    installWebNotification();
    const { canScheduleNotifications, immediateChannelStatus } = await freshScheduler();
    expect(canScheduleNotifications()).toBe(false);
    expect(immediateChannelStatus().supported).toBe(true);
  });
});

describe('即时通知权限问答（OPT-18 一次性弹框）', () => {
  it('Web：default 态请求一次，被拒后不再弹，用户在系统里开启后恢复', async () => {
    installWebNotification();
    const { notificationScheduler } = await freshScheduler();

    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('denied');
    expect(env.webRequestCalls).toBe(1);

    // 第二次调用（同会话）不得再弹框
    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('denied');
    expect(env.webRequestCalls).toBe(1);

    // 用户去浏览器设置里放行后，静默复查要能认出来
    env.webPermission = 'granted';
    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('granted');
    expect(env.webRequestCalls).toBe(1);
  });

  it('Web：已授予时直接放行，不请求', async () => {
    env.webPermission = 'granted';
    installWebNotification();
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('granted');
    expect(env.webRequestCalls).toBe(0);
  });

  it('原生：prompt 态请求一次，拒绝后只静默 checkPermissions', async () => {
    env.native = true;
    env.display = 'prompt';
    env.requestResult = 'denied';
    const { notificationScheduler } = await freshScheduler();

    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('denied');
    expect(env.nativeRequestCalls).toBe(1);

    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('denied');
    expect(env.nativeRequestCalls).toBe(1);
    expect(env.nativeCheckCalls).toBeGreaterThan(0);
  });

  it('原生：已授予时不再请求，也不读一次权限', async () => {
    env.native = true;
    env.display = 'granted';
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.ensureImmediatePermission()).resolves.toBe('granted');
    expect(env.nativeRequestCalls).toBe(0);
  });

  it('只读口两端都不弹框（完成回调用它）', async () => {
    installWebNotification();
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.peekImmediatePermission()).resolves.toBe('denied');
    expect(env.webRequestCalls).toBe(0);
  });
});

describe('发送一条即时通知（notifyNow）', () => {
  const ITEM = {
    id: 1234,
    title: '下载完成',
    body: '士兵突击 - 第 1 集',
    channelId: 'download_done',
    group: 'peanutmov.downloads',
    smallIcon: 'ic_stat_peanut',
    iconColor: '#F0A82E',
  };

  it('原生：走 LocalNotifications.schedule，且带上渠道与品牌图标', async () => {
    env.native = true;
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.notifyNow(ITEM)).resolves.toBe(true);
    expect(env.scheduled).toHaveLength(1);
    expect(env.scheduled[0]).toMatchObject({
      id: 1234,
      title: '下载完成',
      channelId: 'download_done',
      group: 'peanutmov.downloads',
      smallIcon: 'ic_stat_peanut',
      iconColor: '#F0A82E',
    });
  });

  it('Web：走 new Notification，渠道参数不参与（Web 没有渠道概念）', async () => {
    installWebNotification();
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.notifyNow(ITEM)).resolves.toBe(true);
    expect(env.webShown).toEqual([{ title: '下载完成', body: '士兵突击 - 第 1 集' }]);
  });

  it('桥 reject 只回 false，不抛：通知不能卡住下载收尾', async () => {
    env.native = true;
    env.throwOnSchedule = true;
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.notifyNow(ITEM)).resolves.toBe(false);
  });

  it('Web 无 Notification API：false，不抛', async () => {
    const { notificationScheduler } = await freshScheduler();
    await expect(notificationScheduler.notifyNow(ITEM)).resolves.toBe(false);
  });
});

describe('系统托管排期只在原生成立（U5：Web 排期不在本批开）', () => {
  it('Web 调用 schedule 直接抛「当前端不可用」，不用 setTimeout 假装有排期', async () => {
    installWebNotification();
    const { notificationScheduler } = await freshScheduler();
    await expect(
      notificationScheduler.schedule({
        nativeId: 1,
        title: 't',
        body: 'b',
        at: Date.now() + 60_000,
        extra: {},
      }),
    ).rejects.toThrow('系统托管排期通知在当前端不可用');
  });

  it('原生排期带上节目提醒渠道（不带就落插件自建的 default 渠道，P2-2 的坑）', async () => {
    env.native = true;
    const { notificationScheduler } = await freshScheduler();
    await expect(
      notificationScheduler.schedule({
        nativeId: 1,
        title: 't',
        body: 'b',
        at: Date.now() + 60_000,
        extra: { reminderId: 'r1' },
      }),
    ).resolves.toEqual({ scheduled: true });
    expect(env.scheduled[0]).toMatchObject({ channelId: 'programme_reminders' });
  });
});
