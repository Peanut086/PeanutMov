/**
 * 本地目录根能力的 Web 实现（IM-01 / D2）
 *
 * 走 File System Access API（Chromium 系；Firefox / Safari 无 `showDirectoryPicker`）。
 * 与原生实现的关键差异决定了这里几处看起来很怪的写法：
 *
 * 1. **句柄不可序列化但可结构化克隆**。目录句柄只能随记录一起进 IndexedDB，
 *    JSON 一律削成 `{}`——所以 `localRootRepo.toStorable` 不走 JSON 往返。
 * 2. **权限必须用户手势才能要到**。`requestPermission` 在非交互调用里必定失败，
 *    所以探针只 `queryPermission`，问出 `prompt` 就如实标成「需要重新授权」，
 *    由界面上的按钮去触发点击（不能替用户点，也不能后台偷偷问）。
 * 3. **系统没有"已持久化授权清单"这个概念**。Web 侧的真相就是我们存过的那条记录，
 *    `listPersisted()` 因此返回空表，由服务层用自己的记录补齐。
 */
import { logger } from '@/shared/logger';
import { newId } from '@/shared/id';
import { LOCAL_ROOT_PROBE_LIMIT } from '@/shared/constants';
import type {
  LocalDirectoryHandle,
  LocalFsCapability,
  LocalPermissionDecision,
  LocalRootPersistedEntry,
  LocalRootPickResult,
  LocalRootProbeResult,
} from '@/types';
import type { LocalFsProvider } from '@/native/localFs';

/** Web 侧 uri 的前缀。句柄没有跨会话稳定 id，所以名字之外再带一个本地生成的 nonce */
const WEB_URI_PREFIX = 'local-fs:';

/**
 * `showDirectoryPicker` 的最小声明。
 *
 * 不假定 DOM lib 里有 `FileSystemDirectoryHandle`：本应用只用名字、权限问答和条目迭代，
 * 收窄成 `LocalDirectoryHandle` 后，任何想多用一个方法（如 `getFileHandle`）的改动
 * 都必须回到 `@/types` 里显式扩接口——IM-02 的枚举正是要从这里长出去的。
 */
interface DirectoryPickerWindow {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<LocalDirectoryHandle>;
}

function pickerWindow(): DirectoryPickerWindow | null {
  return typeof window === 'undefined' ? null : (window as unknown as DirectoryPickerWindow);
}

/** 给句柄造一个稳定的 uri：同名不同目录（/a/Movies 与 /b/Movies）不能撞在同一个根 id 上 */
function uriOfHandle(handle: LocalDirectoryHandle): string {
  return `${WEB_URI_PREFIX}${handle.name}#${newId()}`;
}

async function webCapability(): Promise<LocalFsCapability> {
  const supported = typeof pickerWindow()?.showDirectoryPicker === 'function';
  return {
    supported,
    mode: supported ? 'fs-access' : 'none',
    reason: supported ? null : 'fs_access_api_missing',
  };
}

/**
 * 枚举前 N 个条目。
 *
 * 计数即止，不把列表带回去：探针的语义是"授权能用"，把条目带回去等于提前做一个
 * 没有游标、没有取消、没有落库的假扫描（那是 IM-02 的职责）。
 */
async function countEntries(handle: LocalDirectoryHandle): Promise<number> {
  const values = handle.values?.();
  if (!values) throw new Error('handle_not_iterable');
  let count = 0;
  for await (const entry of values) {
    if (entry?.name) count += 1;
    if (count >= LOCAL_ROOT_PROBE_LIMIT) break;
  }
  return count;
}

export const webLocalFsProvider: LocalFsProvider = {
  capability: webCapability,

  async pickRoot(_options): Promise<LocalRootPickResult | null> {
    const win = pickerWindow();
    if (typeof win?.showDirectoryPicker !== 'function') return null;
    try {
      // 必须以 window 为接收者调用：脱离 this 直接调抽出来的函数引用会被浏览器判成非法调用
      const handle = await win.showDirectoryPicker({ id: 'peanutmov-local-root', mode: 'read' });
      if (!handle?.name) return null;
      return { uri: uriOfHandle(handle), displayName: handle.name, handle };
    } catch (e) {
      // AbortError = 用户按了取消；NotAllowedError = 没有用户手势。两者都不是故障，
      // 也不能当成"目录坏了"落进状态机——归一成 null，由调用方按"没选"处理。
      const name = (e as { name?: string })?.name ?? '';
      if (name !== 'AbortError' && name !== 'NotAllowedError') {
        logger.warn('选择本地目录失败', e);
      }
      return null;
    }
  },

  async listPersisted(): Promise<LocalRootPersistedEntry[]> {
    return [];
  },

  async probe(target): Promise<LocalRootProbeResult> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') {
      // 记录从备份/别处搬来，或 JSON 往返把句柄削空了：只能重新授权
      return { ok: false, code: 'E_PERMISSION_REQUIRED', reason: 'handle_invalid', decision: null };
    }
    let decision: LocalPermissionDecision = 'granted';
    if (typeof handle.queryPermission === 'function') {
      try {
        decision = await handle.queryPermission({ mode: 'read' });
      } catch (e) {
        return { ok: false, code: 'E_PERMISSION_REQUIRED', reason: String(e), decision: null };
      }
    }
    if (decision !== 'granted') {
      return {
        ok: false,
        code: 'E_PERMISSION_REQUIRED',
        reason: `permission_${decision}`,
        decision,
      };
    }
    if (typeof handle.values !== 'function') {
      // 权限问答说「有」但句柄不能列目录：这是一枚失效/被削空的句柄，重新授权才有解
      return { ok: false, code: 'E_PERMISSION_REQUIRED', reason: 'handle_not_iterable', decision: null };
    }
    try {
      return { ok: true, sampleCount: await countEntries(handle) };
    } catch (e) {
      // 权限没问题但读不出内容：目录被删 / 可移动卷被拔 / 枚举中途炸掉，
      // 三种都是「这个根现在到不了」，不是「要你重新点授权」
      const err = e as { name?: string; message?: string };
      const detail = String(err?.name ?? err?.message ?? e ?? '');
      return { ok: false, code: 'E_ROOT_UNAVAILABLE', reason: detail, decision: null };
    }
  },

  async requestAccess(target): Promise<LocalPermissionDecision> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.requestPermission !== 'function') return 'denied';
    try {
      return await handle.requestPermission({ mode: 'read' });
    } catch (e) {
      logger.warn('Web 端申请目录权限失败', e);
      return 'denied';
    }
  },

  async release(_target) {
    // Web 端没有"释放授权"这条系统调用：删掉记录（含句柄）即为撤销
    return Promise.resolve();
  },
};
