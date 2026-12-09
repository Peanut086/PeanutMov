/**
 * 能力注册表（MX-01）
 *
 * 只回答一件事：**这件事在当前端能不能做、走哪条通道、做不了是因为什么**。
 *
 * 为什么需要它：批次前全仓 98 处「是不是原生」的判定把容器当成了能力（服务层与表现层占 69 处），
 * 而这两件事在真机上是分开的——旧 APK 里插件没编进去时平台判定仍为真，
 * 浏览器里 `Notification` / `navigator.storage.estimate()` / File System Access 又确实存在。
 * 通知那条最能说明代价：旧 `notificationScheduler` 一句「非原生就返回 null」
 * 把「排期」和「即时通知」一起否了，`downloadService` 于是在完成通知里自己长出第二套
 * Web 判定（含 `new Notification`）——同一能力两处给出相反答案。MX-01 之后两边都问同一张表。
 *
 * 三条硬规矩（本文件与调用方都必须守住）：
 * 1. **探针唯一出处**：注册表不复制判定逻辑，逐项委托给域内已有探针
 *    （`localFs.capability()` / `getExoPlayerStatus()` / `isCastShareAvailable()` / 桥注册表），
 *    免得「注册表说有、桥说没有」变成新的两处真相。
 * 2. **平台原语只在探针内部用来选分支**（该问桥还是该问浏览器），
 *    不许用来宣称能力有无——那是被替代的那个错误，不是解决方案。
 * 3. **未探测 ≠ 不支持**：`peek()` 在探测完成前回 `null`，要结论就 `resolve()`。
 *    把「还没问」渲染成「这台设备不行」，是比原状更糟的缺陷。
 *
 * 落位在服务层而不是 `@/shared`：探针必须摸 `@/native` 与浏览器 API，而 shared 是零依赖的
 * SCF 冻结层（`platform.ts` 头部自证：不 import `@capacitor/core`，免得 Node 测试引原生桥）。
 */
import { Capacitor } from '@capacitor/core';

import { appEvents } from '@/services/events';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import type { CapabilityMode, CapabilityName, CapabilityStatus } from '@/types';

/** 登记的全部能力名（探针集是全量映射，漏一项类型检查即红） */
export const CAPABILITY_NAMES = [
  'selectDirectory',
  'persistPermission',
  'fileSystemAccess',
  'scanInBackground',
  'nativePlayback',
  'shareFile',
  'notifications',
  'quota',
  'spiderRuntime',
] as const satisfies readonly CapabilityName[];

/** 探针自己出错（抛异常 / 返回脏形状）时的原因；调用方只能按「未知偏不可用」处理 */
export const CAPABILITY_REASON_PROBE_FAILED = 'probe_failed';

export type CapabilityProbe = () => CapabilityStatus | Promise<CapabilityStatus>;

export interface CapabilityService {
  /** 探测全部能力并写入缓存；并发调用合并在途任务，不会重复打桥 */
  init(): Promise<void>;
  /** 重新探测（回前台时调用）；只有读数翻转才广播 `capabilities:changed` */
  refresh(): Promise<void>;
  /** 同步读缓存；未探测过回 `null`（**不得**当成不支持） */
  peek(name: CapabilityName): CapabilityStatus | null;
  /** 异步取结论：缓存为空时先跑一轮，首屏还没装配完也能拿到真话 */
  resolve(name: CapabilityName): Promise<CapabilityStatus>;
  /** 已探测出的读数，未探测的项不在表内 */
  snapshot(): Partial<Record<CapabilityName, CapabilityStatus>>;
  /** 测试辅助：清空缓存（口径同 bootstrap 的 `__resetLocalRootsBinding`），让单例可重复验证 */
  __clear(): void;
}

/** `supported=true` 时不留原因（能做的事不需要借口），形状归一在这一处 */
function status(supported: boolean, mode: CapabilityMode, reason: string | null): CapabilityStatus {
  return { supported, mode, reason: supported ? null : reason };
}

const PROBE_FAILED = status(false, 'none', CAPABILITY_REASON_PROBE_FAILED);

/**
 * 用给定探针集造一个注册表。
 *
 * 工厂形态是为了让测试直接注入桩探针（不碰 `@/native`，也不动存量 32 个
 * `vi.mock('@/shared/platform')` 的 spec）；生产用下面的 `capabilityService` 单例。
 */
export function createCapabilityService(
  probes: Record<CapabilityName, CapabilityProbe>,
): CapabilityService {
  const cache = new Map<CapabilityName, CapabilityStatus>();
  let running: Promise<void> | null = null;

  async function probeOne(name: CapabilityName): Promise<CapabilityStatus> {
    let raw: CapabilityStatus;
    try {
      raw = await probes[name]();
    } catch (e) {
      logger.debug('能力探测失败', name, e);
      return PROBE_FAILED;
    }
    if (typeof raw?.supported !== 'boolean') {
      logger.debug('能力探针返回脏形状，按探测失败处理', name, raw);
      return PROBE_FAILED;
    }
    return status(raw.supported, raw.mode ?? 'none', raw.reason ?? 'capability_missing');
  }

  function run(): Promise<void> {
    if (running) return running;
    const settled = (async () => {
      const entries = await Promise.all(
        CAPABILITY_NAMES.map(async (name) => [name, await probeOne(name)] as const),
      );
      const changed: Array<[CapabilityName, CapabilityStatus]> = [];
      for (const [name, next] of entries) {
        const prev = cache.get(name);
        const flipped =
          !prev ||
          prev.supported !== next.supported ||
          prev.mode !== next.mode ||
          prev.reason !== next.reason;
        if (flipped) changed.push([name, next]);
        cache.set(name, next);
      }
      // 只在真的翻转时发（口径同 `localRoots:changed`）：订阅方自己刷新自己，不拦就会互相刷爆
      for (const [name, next] of changed) {
        appEvents.emit('capabilities:changed', {
          name,
          supported: next.supported,
          mode: next.mode,
          reason: next.reason,
        });
      }
    })().finally(() => {
      running = null;
    });
    running = settled;
    return settled;
  }

  return {
    init: run,
    refresh: run,
    peek: (name) => cache.get(name) ?? null,
    async resolve(name) {
      const cached = cache.get(name);
      if (cached) return cached;
      await run();
      return cache.get(name) ?? PROBE_FAILED;
    },
    snapshot() {
      return Object.fromEntries([...cache.entries()]) as Partial<
        Record<CapabilityName, CapabilityStatus>
      >;
    },
    __clear() {
      cache.clear();
      running = null;
    },
  };
}

/**
 * 原生桥是否真有该插件。
 *
 * 用 `Capacitor.isPluginAvailable` 而不是 `platform.ts` 的 `hasNativePlugin()`：后者读
 * `cap.Plugins[name]`，而那个对象只是「JS 侧 registerPlugin 过」的登记表，插件没编进 APK
 * 时照样有值——这正是它定义了却全仓零调用的原因。
 */
function nativePluginAvailable(name: string): boolean {
  try {
    return Capacitor.isPluginAvailable(name);
  } catch {
    return false;
  }
}

function hasDirectoryPicker(): boolean {
  if (typeof window === 'undefined') return false;
  return typeof (window as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

/**
 * 生产探针集。
 *
 * `@/native` 一律动态导入：静态引会把 ExoPlayer、本地目录桥这些整块原生代理压进首屏 chunk，
 * 同一个理由 `initLocalRoots` 在 bootstrap 里也写过一次。
 */
export const defaultCapabilityProbes: Record<CapabilityName, CapabilityProbe> = {
  // 委托 IM-01 的既有探针，不在这里另判一次（`LOCAL_FS_CAPABILITY_HINT` 是它的文案单源）
  async selectDirectory() {
    const { getLocalFsProvider } = await import('@/native/localFs');
    return await (await getLocalFsProvider()).capability();
  },

  async persistPermission() {
    if (isNative()) {
      const { LOCAL_ROOTS_PLUGIN } = await import('@/native/localFs');
      const ok = nativePluginAvailable(LOCAL_ROOTS_PLUGIN);
      return status(ok, ok ? 'saf-tree' : 'none', 'native_bridge_missing');
    }
    // Web 的「持久」= 目录句柄能进 IndexedDB；即便如此下次读取仍可能要用户点一次确认
    if (hasDirectoryPicker() && typeof indexedDB !== 'undefined') return status(true, 'fs-access', null);
    return status(
      false,
      'none',
      hasDirectoryPicker() ? 'handle_store_missing' : 'fs_access_api_missing',
    );
  },

  async fileSystemAccess() {
    if (isNative()) {
      // 原生不是「没有」这条通道，是不走它：SAF 承担同一职责，界面该读 mode 而不是禁按钮
      return status(false, 'saf-tree', 'native_uses_saf');
    }
    const ok = hasDirectoryPicker();
    return status(ok, ok ? 'fs-access' : 'none', 'fs_access_api_missing');
  },

  /**
   * 两端都如实报「不支持后台扫描」。
   *
   * 现树只有回前台续跑（`localScanService.ts:1205 resumeFromForeground()`），没有扫描侧的
   * 前台服务保活（FGS 只接在下载链路）。把它写成 Android=true 会让 MX-03 的降级 UI
   * 给出假进度——那正是它验收里点名要避免的事。将来接了保活，改这一处即可。
   */
  scanInBackground() {
    return status(false, 'none', 'no_scan_keep_alive');
  },

  async nativePlayback() {
    const { getExoPlayerStatus } = await import('@/native/exoPlayerPlugin');
    const s = await getExoPlayerStatus();
    return status(s.available, s.available ? 'exo-player' : 'none', s.reason ?? 'engine_unavailable');
  },

  async shareFile() {
    if (isNative()) {
      const { isCastShareAvailable } = await import('@/native/castPlugin');
      const ok = await isCastShareAvailable();
      return status(ok, ok ? 'system-share' : 'none', 'system_share_unavailable');
    }
    const ok = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    return status(ok, ok ? 'web-share' : 'none', 'web_share_missing');
  },

  /**
   * 通道判定直接委托 `notificationScheduler.immediateChannelStatus()`，注册表不另判一次：
   * 自己判插件 + `Notification` 就会变成「表说有、发送侧说没有」的第三处真相（MX-01 要收敛的正是它）。
   *
   * 只回答「有没有通道」，**不回答已授权**——授权态留在 `notificationScheduler` 现问现答，
   * 否则注册表会变成一个会缓存权限的第二真相（权限被撤销后读到旧值就是 BUG-01 那一类）。
   */
  async notifications() {
    const { immediateChannelStatus } = await import('@/native/notificationScheduler');
    return immediateChannelStatus();
  },

  async quota() {
    // 通道优先级与 `getStorageInfo`（mediaToolPlugin.ts:111-138）保持一致，免得两处排序漂移
    if (isNative()) {
      const { isMediaToolAvailable } = await import('@/native/mediaToolPlugin');
      if (isMediaToolAvailable()) return status(true, 'native-bridge', null);
    }
    const ok =
      typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function';
    return status(ok, ok ? 'storage-estimate' : 'none', 'quota_api_missing');
  },

  async spiderRuntime() {
    if (!isNative()) return status(false, 'none', 'spider_native_only');
    const ok = nativePluginAvailable('Spider');
    return status(ok, ok ? 'native-bridge' : 'none', 'native_bridge_missing');
  },
};

/** 生产单例 */
export const capabilityService = createCapabilityService(defaultCapabilityProbes);
