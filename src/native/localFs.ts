/**
 * 本地目录根的原生/浏览器能力桥（IM-01）
 *
 * 只管「能不能选目录、这个授权还活着吗」，不碰 IndexedDB、不持有状态——
 * 状态机与持久化在 `@/services/localRootService`。桥层反向依赖数据层会让
 * 「谁持有 roots」重新变成两处（分层守卫 `tests/arch/layerBoundaries.spec.ts` 同源的问题）。
 *
 * 为什么必须自建原生插件，而不是复用已装的 `@capacitor/filesystem`（v7.1.9 实测口径）：
 * - `Filesystem.readdir()` 在 Android 上走 `IONFILEController.listDirectory`，该方法只有
 *   `Resolved$Local → java.io.File` 一条通路，content URI 分支直接抛
 *   `IONFILEExceptions$NotSupportedForContentScheme`；官方 README 也只承诺
 *   "reading `content://` **files**"。
 * - 所以单文件读写与元数据它能干（IM-03 的 size+mtime 指纹可直接用 `stat`），
 *   但「枚举用户选的目录树」干不了，只能自己拿 `DocumentsContract` 做。
 * - 目录选择与 `takePersistableUriPermission` 同样不在该插件的能力面内。
 *
 * Android 侧权限模型刻意与既有 `MANAGE_EXTERNAL_STORAGE`（网盘 cookie 写 /sdcard/TVBox）互不相干：
 * SAF 不需要任何 `uses-permission`，本地扫描也不借那条权限（IM-01 决策 U1/U5）。
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

import { LOCAL_ROOT_PROBE_LIMIT } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import type {
  LocalDirectoryHandle,
  LocalFsCapability,
  LocalPermissionDecision,
  LocalRootPersistedEntry,
  LocalRootPickResult,
  LocalRootProbeResult,
} from '@/types';

/** 原生插件名。批次 B 落 `LocalRootsPlugin.java` 前，桥在原生端不可用（见 {@link nativeCapability}） */
export const LOCAL_ROOTS_PLUGIN = 'LocalRoots';

/** 探针与授权的目标：原生只需 uri，Web 还需句柄 */
export interface LocalRootTarget {
  uri: string;
  handle?: LocalDirectoryHandle | null;
}

/**
 * 目录根能力提供者。两个实现：原生桥（批次 B）与 File System Access API（本批）。
 * 约定：任何"用户取消"都归一成 `null` 或 `ok=false`，不许抛——抛给界面就是崩溃面。
 */
export interface LocalFsProvider {
  capability(): Promise<LocalFsCapability>;
  /** 拉起系统目录选择器；用户取消返回 null */
  pickRoot(options?: { initialUri?: string | null }): Promise<LocalRootPickResult | null>;
  /** 系统侧当前已持久化的授权（原生 = persistedUriPermissions；Web 无此概念，返回空表） */
  listPersisted(): Promise<LocalRootPersistedEntry[]>;
  /** 列举前 LOCAL_ROOT_PROBE_LIMIT 个条目，验证授权真能用；只回条数，不做扫描 */
  probe(target: LocalRootTarget): Promise<LocalRootProbeResult>;
  /**
   * 用户手势下重新要到授权（IM-01「重新授权」按钮的落点）。
   *
   * 只能由点击触发：Web 端 `requestPermission` 在非手势里必定返回 denied，
   * 原生端会拉起系统目录选择器。返回最终决策，调用方紧接着再 probe 一次定状态。
   */
  requestAccess(target: LocalRootTarget): Promise<LocalPermissionDecision>;
  /** 放开授权。失败只记日志：记录已经要删了，不能因为撤销失败把删除卡住 */
  release(target: LocalRootTarget): Promise<void>;
}

/* ---------- 原生桥接口（批次 B 的 Java 侧契约） ---------- */

interface LocalRootsBridge {
  capability(): Promise<LocalFsCapability>;
  pickRoot(options: { initialUri?: string }): Promise<{ uri: string; displayName: string }>;
  listPersisted(): Promise<{ entries: LocalRootPersistedEntry[] }>;
  probe(options: { uri: string; limit: number }): Promise<{ count: number }>;
  requestAccess(options: { uri: string }): Promise<{ decision: LocalPermissionDecision }>;
  release(options: { uri: string }): Promise<void>;
}

const LocalRootsBridge = registerPlugin<LocalRootsBridge>(LOCAL_ROOTS_PLUGIN);

/** 原生端是否已接入桥（`Capacitor.isPluginAvailable` 认 Android 注册与 web 实现两种来源） */
function bridgeAvailable(): boolean {
  try {
    return Capacitor.isPluginAvailable(LOCAL_ROOTS_PLUGIN);
  } catch {
    return false;
  }
}

/**
 * 原生端桥未编入 APK 时的能力。
 *
 * 必须在桥层如实返回「不支持」，而不是让 `pickRoot` 撞出一个 `UNIMPLEMENTED_METHOD`：
 * 表现层据此显示"该端尚未接入本地目录"，用户看到一句解释；撞异常则只剩一个红 toast。
 * 批次 B 装上 `LocalRootsPlugin` 后这段自动失效，逻辑无需再改。
 */
const NATIVE_BRIDGE_MISSING: LocalFsCapability = {
  supported: false,
  mode: 'none',
  reason: 'native_bridge_missing',
};

/**
 * 能力缺失原因 → 一句说得出下一步的话。
 *
 * 放在桥层是因为这些 `reason` 字面量由桥自己产生（Web 侧 `fs_access_api_missing`、原生侧
 * `native_bridge_*`），界面只是转述；首页就绪卡与目录面板都要用，抄两份迟早会漂移成
 * 同一个问题在两处给出不同的解释。
 */
export const LOCAL_FS_CAPABILITY_HINT: Record<string, string> = {
  fs_access_api_missing:
    '当前浏览器不支持选择本地目录（需要 File System Access API，Chrome / Edge 可用）。',
  native_bridge_missing: '当前安装包还没有接入本地目录能力，升级到新版本后即可使用。',
  native_bridge_error: '本地目录能力暂时不可用，重启应用后再试。',
};

async function nativeCapability(): Promise<LocalFsCapability> {
  if (!bridgeAvailable()) return NATIVE_BRIDGE_MISSING;
  try {
    return await LocalRootsBridge.capability();
  } catch (e) {
    logger.warn('本地目录桥能力查询失败，按不支持处理', e);
    return { ...NATIVE_BRIDGE_MISSING, reason: 'native_bridge_error' };
  }
}

const nativeProvider: LocalFsProvider = {
  capability: nativeCapability,

  async pickRoot(options) {
    if (!bridgeAvailable()) return null;
    const result = await LocalRootsBridge.pickRoot({ initialUri: options?.initialUri ?? undefined });
    if (!result?.uri) return null;
    return { uri: result.uri, displayName: result.displayName ?? '', handle: null };
  },

  async listPersisted() {
    if (!bridgeAvailable()) return [];
    try {
      const result = await LocalRootsBridge.listPersisted();
      return result?.entries ?? [];
    } catch (e) {
      logger.warn('读取已持久化的目录授权失败', e);
      return [];
    }
  },

  async probe(target) {
    if (!bridgeAvailable()) {
      return {
        ok: false,
        code: 'E_PERMISSION_REQUIRED',
        reason: NATIVE_BRIDGE_MISSING.reason,
        decision: null,
      };
    }
    try {
      const result = await LocalRootsBridge.probe({ uri: target.uri, limit: LOCAL_ROOT_PROBE_LIMIT });
      return { ok: true, sampleCount: Number(result?.count ?? 0) };
    } catch (e) {
      // Java 侧把「授权没了」与「目录本身取不到」分成两个码回传（见 LocalRootsPlugin 注释）；
      // 这里只做兜底归一：认不出的一律按 `E_PERMISSION_REQUIRED` 处理，宁可多问用户授权一次，
      // 也不能把权限问题谎报成"目录不存在"（同 `native/fs.ts` 里 mapFsError 不作弊的原则）。
      const raw = e as { code?: unknown; message?: unknown };
      const detail = String(raw?.message ?? raw?.code ?? e ?? '');
      return {
        ok: false,
        code: detail.includes('E_ROOT_UNAVAILABLE') ? 'E_ROOT_UNAVAILABLE' : 'E_PERMISSION_REQUIRED',
        reason: detail,
        decision: null,
      };
    }
  },

  async requestAccess(target): Promise<LocalPermissionDecision> {
    if (!bridgeAvailable()) return 'denied';
    try {
      const result = await LocalRootsBridge.requestAccess({ uri: target.uri });
      return result?.decision ?? 'denied';
    } catch (e) {
      logger.warn('重新申请目录授权失败', e);
      return 'denied';
    }
  },

  async release(target) {
    if (!bridgeAvailable()) return;
    try {
      await LocalRootsBridge.release({ uri: target.uri });
    } catch (e) {
      logger.warn('释放目录授权失败（记录仍会删除）', e);
    }
  },
};

let cached: LocalFsProvider | null = null;

/**
 * 当前端的提供者。原生走桥（缺桥即"不支持"），Web 用 File System Access API。
 * Web 实现按需动态加载：桌面浏览器与原生包里都不该为这段代码付体积。
 */
export async function getLocalFsProvider(): Promise<LocalFsProvider> {
  if (cached) return cached;
  if (isNative()) {
    cached = nativeProvider;
    return cached;
  }
  const { webLocalFsProvider } = await import('@/native/localFs.web');
  cached = webLocalFsProvider;
  return cached;
}

/** 测试用：清掉平台探测缓存（与仓内其它 `__reset*` 口径一致） */
export function __resetLocalFsProviderCache(): void {
  cached = null;
}
