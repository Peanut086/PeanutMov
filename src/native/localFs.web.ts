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
import {
  LOCAL_ROOT_PROBE_LIMIT,
  LOCAL_SCAN_CHILD_LIMIT,
  LOCAL_SCAN_SAMPLE_HEAD_BYTES,
  LOCAL_SCAN_SAMPLE_TAIL_BYTES,
} from '@/shared/constants';
import { normalizeList, type LocalFsProvider } from '@/native/localFs';
import type {
  LocalDirectoryHandle,
  LocalEntry,
  LocalFileSample,
  LocalFsCapability,
  LocalListResult,
  LocalPermissionDecision,
  LocalRootPersistedEntry,
  LocalRootPickResult,
  LocalRootProbeResult,
  LocalSampleFile,
  LocalScanCursorDir,
} from '@/types';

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

/**
 * 按相对路径下钻到目录句柄。`path` 为空串 = 根。
 *
 * Web 端没有 SAF 那种不透明 documentId，路径本身就是定位符（`documentId` 因此直接取路径）。
 * 任一段拿不到句柄都如实抛错，由调用方归一成 `E_ROOT_UNAVAILABLE`——「目录在枚举中途没了」
 * 是这个功能里最常见也最难自证的一种状态，不能吞成"这个目录是空的"。
 */
async function resolveDir(
  root: LocalDirectoryHandle,
  path: string,
): Promise<LocalDirectoryHandle> {
  if (!path) return root;
  let current = root;
  for (const segment of path.split('/').filter(Boolean)) {
    if (typeof current.getDirectoryHandle !== 'function') throw new Error('handle_not_descendable');
    current = await current.getDirectoryHandle(segment, { mode: 'read' });
  }
  return current;
}

/**
 * 枚举一个目录的直接子项（IM-02 批次 B 的 Web 侧）。
 *
 * 两条与原生不同的取舍：
 * - **元数据要逐条问**：`values()` 只给 kind 与 name，size/mtime 得靠 `getFile()`。
 *   这只读元数据不读内容，单条代价可接受；但单条失败（如符号链接断掉）不能拖垮整目录，
 *   所以每条各自兜底成 null，而不是让 `Promise.all` 一颗炸全批。
 * - **不做递归**：递归深度、取消、游标都在服务层，桥只负责"这一层有什么"。
 */
async function listChildren(
  handle: LocalDirectoryHandle,
  dir: LocalScanCursorDir,
  opts?: { offset?: number | null; limit?: number },
): Promise<LocalListResult> {
  const limit = opts?.limit ?? LOCAL_SCAN_CHILD_LIMIT;
  const offset = opts?.offset ?? 0;
  const dirHandle = await resolveDir(handle, dir.path);
  const values = dirHandle.values?.();
  if (!values) throw new Error('handle_not_iterable');

  const picked: Array<{ kind: 'file' | 'directory'; name: string }> = [];
  // 手写迭代而不是 for-await + break：break 会调用迭代器的 return() 关掉枚举，
  // 之后想「多看一条判断有没有下一页」只能重开一次遍历（目录大时等于白扫一遍）。
  const iterator = values[Symbol.asyncIterator]();
  let index = 0;
  let more = false;
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    const entry = next.value;
    if (!entry?.name) continue;
    if (index++ < offset) continue;
    if (picked.length >= limit) {
      more = true;
      break;
    }
    picked.push({ kind: entry.kind, name: entry.name });
  }

  const childPath = (name: string): string => (dir.path ? `${dir.path}/${name}` : name);
  const entries: Array<Partial<LocalEntry>> = [];
  for (const item of picked) {
    const base = {
      documentId: childPath(item.name),
      name: item.name,
      isDirectory: item.kind === 'directory',
      mimeType: null as string | null,
      size: null as number | null,
      mtimeMs: null as number | null,
    };
    if (item.kind === 'directory' || typeof dirHandle.getFileHandle !== 'function') {
      entries.push(base);
      continue;
    }
    try {
      const fileHandle = await dirHandle.getFileHandle(item.name, { mode: 'read' });
      const meta = typeof fileHandle?.getFile === 'function' ? await fileHandle.getFile() : null;
      entries.push({
        ...base,
        mimeType: typeof meta?.type === 'string' && meta.type ? meta.type : null,
        size: typeof meta?.size === 'number' ? meta.size : null,
        mtimeMs: typeof meta?.lastModified === 'number' ? meta.lastModified : null,
      });
    } catch (e) {
      logger.warn('读取本地文件元数据失败，该条按未知处理', item.name, e);
      entries.push(base);
    }
  }
  return normalizeList(entries, more ? offset + picked.length : null);
}

/** 父目录路径（`a/b/c.mp4` → `a/b`，`c.mp4` → 空串 = 根） */
function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

/** 末段文件名。Web 端 `documentId` 就是路径，所以取样按名字取句柄时用它 */
function baseName(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? path : path.slice(index + 1);
}

/**
 * 读首尾采样（IM-03 批次 B 的 Web 侧）。
 *
 * 切片规则必须与原生 `LocalRootsPlugin.readSample` **逐字一致**，否则同一份内容在两端算出
 * 两个指纹，「改名配对」就会把每次跨端扫描都看成内容变了：
 * - `head` = 前 `headBytes` 字节；
 * - `tail` 只在 `size > head.length` 时读，起点 `max(head.length, size - tailBytes)`——
 *   也就是说头已经覆盖到文件尾时不重复读，尾部区间不会与头部重叠。
 * 摘要由调用方按「head + tail + size 十进制」拼，这里只给字节。
 */
async function readSample(
  handle: LocalDirectoryHandle,
  file: LocalSampleFile,
  opts?: { headBytes?: number; tailBytes?: number },
): Promise<LocalFileSample> {
  const headWant = opts?.headBytes ?? LOCAL_SCAN_SAMPLE_HEAD_BYTES;
  const tailWant = opts?.tailBytes ?? LOCAL_SCAN_SAMPLE_TAIL_BYTES;
  const dirHandle = await resolveDir(handle, parentPath(file.relativePath));
  if (typeof dirHandle.getFileHandle !== 'function') throw new Error('handle_not_readable');
  const fileHandle = await dirHandle.getFileHandle(baseName(file.relativePath), { mode: 'read' });
  if (typeof fileHandle?.getFile !== 'function') throw new Error('handle_not_readable');
  const meta = await fileHandle.getFile();
  const size = typeof meta?.size === 'number' ? meta.size : null;
  const bytesOf = async (from: number, to: number): Promise<Uint8Array | null> => {
    if (typeof meta.slice !== 'function' || typeof meta.arrayBuffer !== 'function') {
      throw new Error('handle_not_readable');
    }
    if (to <= from) return null;
    // 切片结果再判一次 `arrayBuffer`：返回类型仍是「方法都可选」的 LocalFileMeta，
    // 链式直调过不了类型检查，也不该假想任何实现一定给（桩对象就可能只给 slice）。
    const part = meta.slice(from, to);
    if (typeof part.arrayBuffer !== 'function') throw new Error('handle_not_readable');
    const buffer = await part.arrayBuffer();
    return buffer && buffer.byteLength > 0 ? new Uint8Array(buffer) : null;
  };
  // 头部照读：大小未知时也能拿到前 headBytes（`slice` 不传上界即到文件尾），
  // 与原生「先读头再谈尾」的行为对齐，不能让 provider 少给一格就把头部也丢掉。
  const head = await bytesOf(0, size == null ? headWant : Math.min(headWant, size));
  const headLen = head?.length ?? 0;
  const tail =
    size != null && tailWant > 0 && size > headLen
      ? await bytesOf(Math.max(headLen, size - tailWant), size)
      : null;
  return { head, tail, size };
}

/**
 * 浏览器抛的 DOMException 名字 → 桥的错误码前缀。
 *
 * 只有两类需要区分得起来：`NotAllowedError` 是授权问题（重新授权有解），
 * `NotFoundError` / `PathExistsError` 是「这个路径现在到不了」（重新授权也没用）。
 * 其它一律照原文带上，让服务层的归函数去判，不在这里猜。
 */
function sampleErrorCode(e: unknown): string {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'E_PERMISSION_REQUIRED';
  return 'E_ROOT_UNAVAILABLE';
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

  async listChildren(target, dir, opts): Promise<LocalListResult> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    return listChildren(handle, dir, opts);
  },

  async readSample(target, file, opts): Promise<LocalFileSample> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    try {
      return await readSample(handle, file, opts);
    } catch (e) {
      // 已经在下面几个 throw 里带了错误码前缀的原样透传，浏览器抛的 DOMException 才翻译。
      // 「目录中途没了」与「授权掉了」必须分开报：前者该标条目缺失，后者该问用户重新授权。
      const message = String((e as { message?: string })?.message ?? e ?? '');
      if (message.startsWith('E_PERMISSION_REQUIRED:') || message.startsWith('E_ROOT_UNAVAILABLE:')) {
        throw e;
      }
      // DOMException 的 `name` 才是有用信息（NotFoundError / NotAllowedError），自造的哨兵错误
      // 只有 message（handle_not_readable），而普通 Error 的 name 恒为 'Error'、毫无信息量。
      const name = String((e as { name?: string })?.name ?? '');
      throw new Error(`${sampleErrorCode(e)}:${name && name !== 'Error' ? name : message}`);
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
