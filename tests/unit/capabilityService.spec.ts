/**
 * MX-01 批次 A：能力注册表本体。
 *
 * 用桩探针验注册表的四条纪律（缓存 / 合并在途 / 只在翻转时广播 / 未探测不等于不支持），
 * 再验生产探针的委托关系——生产探针必须落在各域已有的判定源上，不能变成第二套真相。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CAPABILITY_NAMES,
  CAPABILITY_REASON_PROBE_FAILED,
  createCapabilityService,
  defaultCapabilityProbes,
} from '@/services/capabilityService';
import { appEvents } from '@/services/events';
import type { CapabilityName, CapabilityStatus } from '@/types';

/** 生产探针的动态 import 替身：只换桥，验的是「有没有委托」而不是桥自己 */
const h = vi.hoisted(() => ({
  localFsCapability: { supported: false, mode: 'none', reason: 'fs_access_api_missing' } as {
    supported: boolean;
    mode: 'saf-tree' | 'fs-access' | 'none';
    reason: string | null;
  },
  capabilityCalls: 0,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_ROOTS_PLUGIN: 'LocalRoots',
  LOCAL_FS_CAPABILITY_HINT: {},
  getLocalFsProvider: () =>
    Promise.resolve({
      capability: async () => {
        h.capabilityCalls += 1;
        return h.localFsCapability;
      },
    }),
}));

function ok(mode: CapabilityStatus['mode']): CapabilityStatus {
  return { supported: true, mode, reason: null };
}

function no(mode: CapabilityStatus['mode'], reason: string): CapabilityStatus {
  return { supported: false, mode, reason };
}

/** 每项能力一个桩：默认全关，用例按需覆盖 */
function stubProbes(overrides: Partial<Record<CapabilityName, CapabilityStatus>> = {}) {
  const probes = {} as Record<CapabilityName, () => CapabilityStatus>;
  for (const name of CAPABILITY_NAMES) {
    probes[name] = vi.fn(() => overrides[name] ?? no('none', 'stub_off'));
  }
  return probes;
}

describe('能力注册表（MX-01 批次 A）', () => {
  beforeEach(() => {
    appEvents.clear();
    vi.unstubAllGlobals();
    h.capabilityCalls = 0;
    h.localFsCapability = { supported: false, mode: 'none', reason: 'fs_access_api_missing' };
  });

  it('探测前 peek 回 null，绝不把「还没问」读成不支持', () => {
    const svc = createCapabilityService(stubProbes());
    expect(svc.peek('notifications')).toBeNull();
    expect(svc.snapshot()).toEqual({});
  });

  it('resolve 在缓存为空时自己补一轮探测（首屏没装配完也拿得到结论）', async () => {
    const probes = stubProbes({ notifications: ok('web-notification') });
    const svc = createCapabilityService(probes);
    await expect(svc.resolve('notifications')).resolves.toEqual(ok('web-notification'));
    // 补的这轮把全表填满，后续 peek 不再触发探测
    const quotaProbe = probes.quota as ReturnType<typeof vi.fn>;
    const before = quotaProbe.mock.calls.length;
    svc.peek('quota');
    expect(quotaProbe.mock.calls.length).toBe(before);
  });

  it('init / refresh 并发只跑一轮（探针不会重复打桥）', async () => {
    const probes = stubProbes();
    const svc = createCapabilityService(probes);
    await Promise.all([svc.init(), svc.init(), svc.refresh()]);
    expect((probes.selectDirectory as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it('supported=true 抹平原因；supported=false 缺原因时补一个稳定值', async () => {
    const svc = createCapabilityService({
      ...stubProbes(),
      quota: () => ({ supported: true, mode: 'storage-estimate', reason: '不该有原因' }),
      nativePlayback: () => ({ supported: false, mode: 'none', reason: null }),
    });
    await svc.init();
    expect(svc.peek('quota')).toEqual({ supported: true, mode: 'storage-estimate', reason: null });
    expect(svc.peek('nativePlayback')?.reason).toBe('capability_missing');
  });

  it('探针抛异常归一成 probe_failed，且不影响其它能力落表', async () => {
    const svc = createCapabilityService({
      ...stubProbes({ shareFile: ok('system-share') }),
      spiderRuntime: () => {
        throw new Error('bridge exploded');
      },
    });
    await svc.init();
    expect(svc.peek('spiderRuntime')).toEqual({
      supported: false,
      mode: 'none',
      reason: CAPABILITY_REASON_PROBE_FAILED,
    });
    expect(svc.peek('shareFile')?.supported).toBe(true);
  });

  it('读数没变不广播，翻转才发一次 capabilities:changed', async () => {
    let notificationProbe = no('none', 'notification_api_missing');
    const svc = createCapabilityService({
      ...stubProbes(),
      notifications: () => notificationProbe,
    });
    const seen: CapabilityName[] = [];
    appEvents.on('capabilities:changed', (p) => seen.push(p.name));

    await svc.init();
    expect(seen.filter((n) => n === 'notifications')).toHaveLength(1);

    await svc.refresh();
    expect(seen.filter((n) => n === 'notifications')).toHaveLength(1);

    notificationProbe = ok('web-notification');
    await svc.refresh();
    expect(seen.filter((n) => n === 'notifications')).toHaveLength(2);
    expect(svc.peek('notifications')?.supported).toBe(true);
  });

  it('每项能力都有探针（漏一项就报不出结论）', () => {
    for (const name of CAPABILITY_NAMES) {
      expect(typeof defaultCapabilityProbes[name]).toBe('function');
    }
  });

  it('selectDirectory 委托 IM-01 的 localFs 探针，不另判一次', async () => {
    h.localFsCapability = { supported: true, mode: 'saf-tree', reason: null };
    expect(await defaultCapabilityProbes.selectDirectory()).toEqual({
      supported: true,
      mode: 'saf-tree',
      reason: null,
    });
    expect(h.capabilityCalls).toBe(1);
  });

  it('scanInBackground 两端都如实报「没有保活」，不给界面假进度的机会', async () => {
    expect(await defaultCapabilityProbes.scanInBackground()).toEqual({
      supported: false,
      mode: 'none',
      reason: 'no_scan_keep_alive',
    });
  });

  it('notifications 只报通道不报授权，权限态仍归 notificationScheduler', async () => {
    vi.stubGlobal('Notification', class StubNotification {});
    expect(await defaultCapabilityProbes.notifications()).toEqual({
      supported: true,
      mode: 'web-notification',
      reason: null,
    });

    vi.unstubAllGlobals();
    expect(await defaultCapabilityProbes.notifications()).toEqual({
      supported: false,
      mode: 'none',
      reason: 'notification_api_missing',
    });
  });

  it('quota 的通道优先级与 getStorageInfo 同序（先桥后 estimate）', async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 100, usage: 1 }) } });
    expect(await defaultCapabilityProbes.quota()).toEqual({
      supported: true,
      mode: 'storage-estimate',
      reason: null,
    });

    vi.unstubAllGlobals();
    expect((await defaultCapabilityProbes.quota()).reason).toBe('quota_api_missing');
  });

  it('persistPermission 在 Web 要求句柄存得住：无 IndexedDB 时报 handle_store_missing', async () => {
    const indexedDBBackup = globalThis.indexedDB;
    try {
      Object.defineProperty(window, 'showDirectoryPicker', {
        value: () => {},
        configurable: true,
      });
      Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true });
      expect(await defaultCapabilityProbes.persistPermission()).toEqual({
        supported: false,
        mode: 'none',
        reason: 'handle_store_missing',
      });

      Object.defineProperty(globalThis, 'indexedDB', {
        value: indexedDBBackup ?? {},
        configurable: true,
      });
      expect(await defaultCapabilityProbes.persistPermission()).toEqual({
        supported: true,
        mode: 'fs-access',
        reason: null,
      });
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: indexedDBBackup,
        configurable: true,
      });
    }
  });

  it('fileSystemAccess 在无 picker 的浏览器报缺 API（原生分支由 mode 说「走 SAF」）', async () => {
    Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });
    expect(await defaultCapabilityProbes.fileSystemAccess()).toEqual({
      supported: false,
      mode: 'none',
      reason: 'fs_access_api_missing',
    });
  });
});
