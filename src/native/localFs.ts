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

import { LOCAL_ROOT_PROBE_LIMIT, LOCAL_SCAN_CHILD_LIMIT, LOCAL_SCAN_SAMPLE_HEAD_BYTES, LOCAL_SCAN_SAMPLE_TAIL_BYTES, LOCAL_POSTER_MAX_EDGE, LOCAL_POSTER_MAX_SOURCE_BYTES, LOCAL_SUBTITLE_MAX_BYTES } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import type {
  LocalDirectoryHandle,
  LocalEntry,
  LocalFileSample,
  LocalFsCapability,
  LocalImageFile,
  LocalListResult,
  LocalPlayableUri,
  LocalPermissionDecision,
  LocalRootPersistedEntry,
  LocalRootPickResult,
  LocalRootProbeResult,
  LocalSampleFile,
  LocalScanCursorDir,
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
   * 枚举一个目录的直接子项（IM-02 批次 B）。
   *
   * 与 `probe` 的分工要说清：probe 只回答「授权能用吗」，listChildren 才是扫描的取数面。
   * `dir.documentId` 为 null 表示根目录，由各端自己解析（原生 = `getTreeDocumentId(uri)`，
   * Web = 根句柄）；返回的 `nextOffset` 为 null 即该目录已到底。
   * 失败一律走 reject/throw 由服务层归一，不在桥层编错误码。
   */
  listChildren(
    target: LocalRootTarget,
    dir: LocalScanCursorDir,
    opts?: { offset?: number | null; limit?: number },
  ): Promise<LocalListResult>;
  /**
   * 读一个文件的首尾采样（IM-03 批次 B，决策 W2 的取数面）。
   *
   * 这是扫描链路里唯一**按原字节读内容**的方法，代价比 `listChildren` 高一到两个数量级：一次
   * `openInputStream` 加最多 head+tail 字节。所以预算（200 次/轮）归服务层管，桥只管
   * 「给定的这一段取不取得到」，并且必须留在事务外调用（同 `listChildren` 的规矩）。
   * 失败一律 throw，消息以 `E_PERMISSION_REQUIRED:` / `E_ROOT_UNAVAILABLE:` 开头，
   * 由服务层归一——桥层不编状态、也不把「读不到」谎报成「这个文件是空的」。
   */
  readSample(
    target: LocalRootTarget,
    file: LocalSampleFile,
    opts?: { headBytes?: number; tailBytes?: number },
  ): Promise<LocalFileSample>;
  /**
   * 读目录里的一张图片并缩到 `maxEdge` 长边，用于本地封面（MD-03 批次 B 的取数面）。
   *
   * 与 `readSample` 的分工要说清：那一个要的是**内容的前后两段字节**（同一份内容读几次都
   * 一样，所以能拿来配对改名），这一个要的是**能显示的图**（重编码成 JPEG，两端产物不逐字节
   * 相同，也不需要相同）。两者都是「一次 IO、量有上限」，都不许整文件进内存。
   *
   * 返回 `null` = 这张图当封面用不了：解不开、原图超过 `maxBytes`、该端压根没有读图能力。
   * 三种在界面上是同一个动作（退占位），差别只留在日志里，所以不再多开一格原因字段。
   * 授权失效 / 根不可达仍然 throw 并带 `E_PERMISSION_REQUIRED:` / `E_ROOT_UNAVAILABLE:`
   * 前缀——那是「重新授权就有」的事，不能和「这张图本来就不行」混成一格（口径同 `readSample`）。
   */
  readImage(
    target: LocalRootTarget,
    file: LocalImageFile,
    opts?: { maxEdge?: number; maxBytes?: number },
  ): Promise<Uint8Array | null>;
  /**
   * 读一个**小文件**的全部字节（MD-04 批次 B：侧车字幕的取数面）。
   *
   * 与 `readSample` 的分工不是「一个读头尾、一个读全部」这么简单：采样是**可以退化**的
   * （读不到尾部就只比头部），字幕内容不能——截断一半的 SRT 会解出半截 cue 并照样显示，
   * 那比挂载失败更难解释。所以超限一律 **throw `E_TOO_LARGE:`** 而不是回一段截断的字节，
   * 并且 `maxBytes` 在上限内才是硬约束（原生侧多读 1 字节用于判定，绝不吸进内存再丢）。
   *
   * 失败前缀与 `readSample` 同一套：`E_PERMISSION_REQUIRED:` / `E_ROOT_UNAVAILABLE:` /
   * `E_TOO_LARGE:<字节数>`，由服务层归一，桥层不编状态。空文件回长度为 0 的字节，
   * 不与「读不到」混为一谈（口径同 `readSample` 的 head/tail 用 null 表示缺失）。
   */
  readFileBytes(
    target: LocalRootTarget,
    file: LocalSampleFile,
    opts?: { maxBytes?: number },
  ): Promise<Uint8Array>;
  /**
   * PL-01：把一个索引文件变成可播地址。只做定位与授权校验，不读文件内容。
   * Web 侧返回 blob URL 与撤销句柄，调用方必须在切集/销毁时调用 `revoke`。
   */
  resolvePlayableUri(target: LocalRootTarget, file: LocalSampleFile): Promise<LocalPlayableUri>;
  /**
   * 用户手势下重新要到授权（IM-01「重新授权」按钮的落点）。
   *
   * 只能由点击触发：Web 端 `requestPermission` 在非手势里必定返回 denied，原生端会拉起系统目录
   * 选择器（两端下一步不同：Web 是在已有句柄上追问，原生是重新指认目录）。
   * 返回最终决策，调用方紧接着再 probe 一次定状态。
   */
  requestAccess(target: LocalRootTarget): Promise<LocalPermissionDecision>;
  /**
   * MX-02：`requestAccess` 追问无用时的第二条路——在用户手势里重新指认**同一个目录**，
   * 换回一枚可用的新句柄。
   *
   * 只有 Web 端实现（可选方法）：浏览器的撤销是「站点权限没了」，旧句柄永久作废，
   * `requestPermission` 问不出任何东西，只能重新挑一次。而根的 `id` 与 `uri` 在这里
   * **保持不变**——索引、扫描台账、作品投影、用户手里的深链全挂在 id 上，换 id 等于把
   * 用户的片库清掉重登记（这也是原生端不做改绑的原因：SAF 换 tree 就是换 uri，见
   * `LocalRootsPlugin.requestAccess` 的注释与方案 MX-02 的决策 C1）。
   * 服务层拿到句柄后必须自己抽检重合度再决定接不接，桥只负责「挑到了什么」。
   */
  rebindHandle?(target: LocalRootTarget): Promise<LocalRebindResult>;
  /** 放开授权。失败只记日志：记录已经要删了，不能因为撤销失败把删除卡住 */
  release(target: LocalRootTarget): Promise<void>;
}

/** {@link LocalFsProvider.rebindHandle} 的结果。`handle` 只有 Web 端会给 */
export interface LocalRebindResult {
  decision: LocalPermissionDecision;
  handle?: LocalDirectoryHandle | null;
}

/* ---------- 原生桥接口（批次 B 的 Java 侧契约） ---------- */

interface LocalRootsBridge {
  capability(): Promise<LocalFsCapability>;
  pickRoot(options: { initialUri?: string }): Promise<{ uri: string; displayName: string }>;
  listPersisted(): Promise<{ entries: LocalRootPersistedEntry[] }>;
  probe(options: { uri: string; limit: number }): Promise<{ count: number }>;
  listChildren(options: {
    uri: string;
    documentId: string | null;
    offset: number;
    limit: number;
  }): Promise<{ entries: LocalEntry[]; nextOffset: number | null }>;
  /**
   * 原生侧的采样读取。字节在 JSON 桥里只能走 base64（Capacitor 的方法结果没有二进制通道），
   * 所以这一段是桥的传输形态，出了本文件就由 {@link decodeBase64} 归一成字节。
   */
  readSample(options: {
    uri: string;
    documentId: string | null;
    relativePath: string;
    size: number | null;
    headBytes: number;
    tailBytes: number;
  }): Promise<{ head: string | null; tail: string | null; size: number | null }>;
  /**
   * 原生侧的缩略读图（MD-03 批次 B）：解码时降采样 → 重编码 JPEG → base64 过桥。
   *
   * `image` 为 null = 这张图解不开（原生按 `E_IMAGE_UNDECODABLE` 记一条告警后如实回 null），
   * 与「授权没了」是两回事，后者走 reject。
   */
  readImage(options: {
    uri: string;
    documentId: string | null;
    relativePath: string;
    size: number | null;
    maxEdge: number;
    maxBytes: number;
  }): Promise<{ image: string | null }>;
  /**
   * 原生侧的整文件读取（MD-04 批次 B）。同 `readSample`，字节只能走 base64；超限由原生侧
   * 判并 reject `E_TOO_LARGE:`——原生才知道真实长度，让前端判等于信一个可能过期的 stat。
   */
  readBytes(options: {
    uri: string;
    documentId: string | null;
    relativePath: string;
    size: number | null;
    maxBytes: number;
  }): Promise<{ data: string | null; size: number | null }>;
  resolvePlayableUri(options: {
    uri: string;
    documentId: string | null;
    relativePath: string;
    size: number | null;
  }): Promise<{ uri: string; mimeType: string | null; size: number | null }>;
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

/**
 * 把桥/浏览器回来的原始条目归一成 `LocalEntry`。
 *
 * 两端都可能少给字段（provider 不返回 SIZE 列、句柄拿不到元数据），统一在这里补齐成
 * 「可空就是 null」的形状，服务层就不必到处 `?? `；同时把没有名字的条目丢掉——
 * 那种记录既建不了路径也不能落库，留着只会在写库时炸出一条看不出来源的错。
 */
export function normalizeList(
  entries: Array<Partial<LocalEntry> | null>,
  nextOffset: number | null,
): LocalListResult {
  const out: LocalEntry[] = [];
  for (const raw of entries) {
    // MX-02 决策 U6：**名字照原样留，trim 只用来判空**。首尾带空格的真实文件名一旦被削掉，
    // 服务层拼出来的相对路径就跟目录里的名字对不上——「扫得到、读不到」就是这么来的：
    // Web 端的 `documentId` 按原名拼（见 `localFs.web.ts` 的 `childPath`），读取面却拿 trim
    // 过的名字去找句柄，两边必然错开，最后还被归成「要重新授权」。
    const name = typeof raw?.name === 'string' ? raw.name : '';
    if (!name.trim()) continue;
    out.push({
      documentId: typeof raw?.documentId === 'string' && raw.documentId ? raw.documentId : null,
      name,
      isDirectory: raw?.isDirectory === true,
      mimeType: typeof raw?.mimeType === 'string' && raw.mimeType ? raw.mimeType : null,
      size: typeof raw?.size === 'number' && Number.isFinite(raw.size) ? raw.size : null,
      mtimeMs: typeof raw?.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : null,
    });
  }
  return { entries: out, nextOffset: typeof nextOffset === 'number' ? nextOffset : null };
}

/**
 * base64 → 字节，脏数据一律回 null（当作「这一段没拿到」）。
 *
 * 不 import `backupEncryption.base64ToBytes`：那是 `@/services`，被 `@/native` 反向依赖会把
 * 「谁在上面」重新搞混——同一类问题 `tests/arch/layerBoundaries.spec.ts` 一直在防。这里只有
 * 解码、十几行纯函数，值得重复一次也不值得破分层。Java 侧用 `Base64.NO_WRAP`，标准字母表，
 * `atob` 直接吃得下，不需要 URL-safe 变体。
 */
function decodeBase64(value: string | null | undefined): Uint8Array | null {
  if (typeof value !== 'string' || !value) return null;
  if (typeof atob !== 'function') return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch (e) {
    logger.warn('本地文件采样 base64 解码失败，该段按缺失处理', e);
    return null;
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

  async listChildren(target, dir, opts) {
    if (!bridgeAvailable()) throw new Error('E_PERMISSION_REQUIRED:native_bridge_missing');
    const result = await LocalRootsBridge.listChildren({
      uri: target.uri,
      documentId: dir.documentId ?? null,
      offset: opts?.offset ?? 0,
      limit: opts?.limit ?? LOCAL_SCAN_CHILD_LIMIT,
    });
    return normalizeList(result?.entries ?? [], result?.nextOffset ?? null);
  },

  async readSample(target, file, opts): Promise<LocalFileSample> {
    if (!bridgeAvailable()) throw new Error('E_PERMISSION_REQUIRED:native_bridge_missing');
    const result = await LocalRootsBridge.readSample({
      uri: target.uri,
      documentId: file.documentId ?? null,
      relativePath: file.relativePath,
      size: file.size ?? null,
      headBytes: opts?.headBytes ?? LOCAL_SCAN_SAMPLE_HEAD_BYTES,
      tailBytes: opts?.tailBytes ?? LOCAL_SCAN_SAMPLE_TAIL_BYTES,
    });
    // 桥回来的大小才是「这次读到的那份内容」的大小：枚举到取样之间文件可能被换掉，
    // 服务层要拿它和入库的 stat 对，不能继续信自己传进去的那个值。
    return {
      head: decodeBase64(result?.head),
      tail: decodeBase64(result?.tail),
      size: typeof result?.size === 'number' && Number.isFinite(result.size) ? result.size : null,
    };
  },

  async readImage(target, file, opts): Promise<Uint8Array | null> {
    // 桥没编进安装包（老版本 APK）时回「用不了」而不是抛：封面退占位，用户看到的还是列表，
    // 撞一个红 toast 才是不该有的表现。本地片库本身也依赖同一个桥，走不到这条路的概率极低。
    if (!bridgeAvailable()) return null;
    const result = await LocalRootsBridge.readImage({
      uri: target.uri,
      documentId: file.documentId ?? null,
      relativePath: file.relativePath,
      size: file.size ?? null,
      maxEdge: opts?.maxEdge ?? LOCAL_POSTER_MAX_EDGE,
      maxBytes: opts?.maxBytes ?? LOCAL_POSTER_MAX_SOURCE_BYTES,
    });
    return decodeBase64(result?.image);
  },

  async readFileBytes(target, file, opts): Promise<Uint8Array> {
    if (!bridgeAvailable()) throw new Error('E_PERMISSION_REQUIRED:native_bridge_missing');
    const maxBytes = opts?.maxBytes ?? LOCAL_SUBTITLE_MAX_BYTES;
    // 索引里已知超限就先挡一道，省一次注定失败的桥调用；这不能代替原生侧的判定——
    // 枚举到读取之间文件可能被换大，信 stat 就是把截断内容当好内容。
    if (typeof file.size === 'number' && file.size > maxBytes) throw new Error(`E_TOO_LARGE:${file.size}`);
    const result = await LocalRootsBridge.readBytes({
      uri: target.uri,
      documentId: file.documentId ?? null,
      relativePath: file.relativePath,
      size: file.size ?? null,
      maxBytes,
    });
    const size = typeof result?.size === 'number' && Number.isFinite(result.size) ? result.size : null;
    const bytes = decodeBase64(result?.data);
    if (bytes === null) {
      // `data` 为空有两种来源：真的 0 字节，或桥回来的形态不对。只有前者能当成空文件
      if (size === null || size === 0) return new Uint8Array(0);
      throw new Error('E_ROOT_UNAVAILABLE:empty_bridge_payload');
    }
    if (bytes.length > maxBytes) throw new Error(`E_TOO_LARGE:${bytes.length}`);
    return bytes;
  },

  async resolvePlayableUri(target, file): Promise<LocalPlayableUri> {
    if (!bridgeAvailable()) throw new Error('E_PERMISSION_REQUIRED:native_bridge_missing');
    const result = await LocalRootsBridge.resolvePlayableUri({
      uri: target.uri,
      documentId: file.documentId ?? null,
      relativePath: file.relativePath,
      size: file.size ?? null,
    });
    if (!result?.uri) throw new Error('E_ROOT_UNAVAILABLE:empty_playable_uri');
    return { scheme: 'content', uri: result.uri, mimeType: result.mimeType ?? null };
  },

  /**
   * 用户手势下重新要到授权（IM-01「重新授权」按钮的落点）。
   *
   * 只能由点击触发：Web 端 `requestPermission` 在非手势里必定返回 denied，原生端会拉起系统目录
   * 选择器（两端下一步不同：Web 是在已有句柄上追问，原生是重新指认目录）。
   * 返回最终决策，调用方紧接着再 probe 一次定状态。
   */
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
