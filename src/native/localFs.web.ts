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
 * 4. **授权是"句柄"级别的，且可以在用户不经意的时刻没掉**（关掉浏览器 / 站点设置里撤销）。
 *    MX-02 因此定了两条：每个读取面动手前先 `queryPermission`（能问出 `prompt` 还是 `denied`，
 *    对应界面的"点一下就好"与"得重选目录"），以及旧句柄作废后走 `rebindHandle` 重新指认——
 *    换绑只换句柄，根的 `id` / `uri` 一律不动，动了就等于清空用户的片库索引。
 */
import { logger } from '@/shared/logger';
import { newId } from '@/shared/id';
import {
  LOCAL_ROOT_PROBE_LIMIT,
  LOCAL_SCAN_CHILD_LIMIT,
  LOCAL_SCAN_SAMPLE_HEAD_BYTES,
  LOCAL_SCAN_SAMPLE_TAIL_BYTES,
  LOCAL_SUBTITLE_MAX_BYTES,
  LOCAL_POSTER_JPEG_QUALITY,
  LOCAL_POSTER_MAX_EDGE,
  LOCAL_POSTER_MAX_SOURCE_BYTES,
} from '@/shared/constants';
import { normalizeList, type LocalFsProvider, type LocalRebindResult } from '@/native/localFs';
import { mimeOfName } from '@/shared/mediaMime';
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

/** 低于这条边长就不算「要一张能看的图」，按默认值走（防外部把上限调成 1px） */
const MIN_POSTER_EDGE = 32;

/**
 * 缩放目标（MD-03 批次 B）：长边封顶 `maxEdge`，**绝不放大**。
 *
 * 这条口径必须与原生 `LocalRootsPlugin.readImage` 一致——原生用 `inSampleSize` 先做 2 的幂
 * 降采样、再用矩阵精确收到同一边长，两端最后给出的宽高相同。差一点不要紧，差得多就会让
 * 「同一张海报在手机和桌面上看起来清晰度不一样」变成一条说不清来源的反馈。
 */
function posterTargetSize(width: number, height: number, maxEdge: number): { width: number; height: number } | null {
  const long = Math.max(width, height);
  if (!Number.isFinite(long) || long <= 0) return null;
  const edge =
    Number.isFinite(maxEdge) && maxEdge >= MIN_POSTER_EDGE ? Math.trunc(maxEdge) : LOCAL_POSTER_MAX_EDGE;
  if (long <= edge) return { width: Math.trunc(width), height: Math.trunc(height) };
  const ratio = edge / long;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/** 画布：优先 `OffscreenCanvas`（不必挂进文档），没有就退 DOM canvas；都没有就是这一端画不出图 */
function createCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement | null {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const element = document.createElement('canvas');
  if (typeof element.getContext !== 'function') return null;
  element.width = width;
  element.height = height;
  return element;
}

async function toJpegBlob(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Blob | null> {
  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob({ type: 'image/jpeg', quality: LOCAL_POSTER_JPEG_QUALITY });
  }
  // 只剩 DOM canvas 这一种可能：`in` 判据是给鸭子类型的桩留的，所以这里只能靠断言收窄
  const element = canvas as HTMLCanvasElement;
  if (typeof element.toBlob !== 'function') return null;
  return new Promise<Blob | null>((resolve) => {
    element.toBlob((blob) => resolve(blob), 'image/jpeg', LOCAL_POSTER_JPEG_QUALITY);
  });
}

/** 位图 → 目标尺寸 JPEG 字节。画不出/编不出都回 null（「这张图用不了」），不抛 */
async function encodeJpeg(
  bitmap: ImageBitmap,
  width: number,
  height: number,
): Promise<Uint8Array | null> {
  const canvas = createCanvas(width, height);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx || typeof ctx.drawImage !== 'function') return null;
  ctx.drawImage(bitmap, 0, 0, width, height);
  const blob = await toJpegBlob(canvas);
  if (!blob || typeof blob.arrayBuffer !== 'function') return null;
  const buffer = await blob.arrayBuffer();
  return buffer.byteLength > 0 ? new Uint8Array(buffer) : null;
}

/**
 * 读一张目录里的图片并缩到 `maxEdge` 长边（MD-03 批次 B 的 Web 侧）。
 *
 * 与原生同一套分工：**解不开 / 超过体积上限 → `null`**（界面上退占位，不是故障），
 * **句柄到不了 → throw**（`E_PERMISSION_REQUIRED` / `E_ROOT_UNAVAILABLE`，由导出层翻译）。
 * 整文件不进 JS 内存：把 `File` 直接交给 `createImageBitmap` 让浏览器自己流式解码，
 * 只有编完的 JPEG（几十 KB）才变成字节回到调用方——这正是 `readSample` 那条纪律的同一件事。
 */
async function readImage(
  handle: LocalDirectoryHandle,
  file: LocalImageFile,
  opts?: { maxEdge?: number; maxBytes?: number },
): Promise<Uint8Array | null> {
  if (typeof createImageBitmap !== 'function') {
    logger.info('当前浏览器不能解码图片，封面退回占位');
    return null;
  }
  // 根句柄本身不会下钻 = 这是一枚被 JSON 往返削空的记录，解法是重新授权（与 `probe` 里
  // `handle_not_iterable` 同一判定）。子目录句柄不会下钻才是「这个目录现在到不了」，走下面。
  if (typeof handle.getFileHandle !== 'function') throw new Error('E_PERMISSION_REQUIRED:handle_not_readable');
  const dirHandle = await resolveDir(handle, parentPath(file.relativePath));
  if (typeof dirHandle.getFileHandle !== 'function') throw new Error('handle_not_readable');
  const fileHandle = await dirHandle.getFileHandle(baseName(file.relativePath), { mode: 'read' });
  if (typeof fileHandle?.getFile !== 'function') throw new Error('handle_not_readable');
  const meta = await fileHandle.getFile();
  const maxBytes = opts?.maxBytes ?? LOCAL_POSTER_MAX_SOURCE_BYTES;
  if (typeof meta?.size === 'number' && meta.size > maxBytes) {
    // 超限与解不开都是 null，但原因值得分开写：前者是「这目录里塞了张原始 TIFF」
    logger.info('封面原图超过体积上限，跳过解码', { relativePath: file.relativePath, size: meta.size });
    return null;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(meta as unknown as Blob);
  } catch (e) {
    logger.info('图片解码失败，封面退回占位', {
      relativePath: file.relativePath,
      error: String((e as { name?: string })?.name ?? e ?? ''),
    });
    return null;
  }
  try {
    const target = posterTargetSize(bitmap.width, bitmap.height, opts?.maxEdge ?? LOCAL_POSTER_MAX_EDGE);
    if (!target) return null;
    return await encodeJpeg(bitmap, target.width, target.height);
  } finally {
    // 位图不 close 就一直占着解码内存，而这份内存是浏览器按原始尺寸算的（512 边长只是显示尺寸）
    if (typeof bitmap.close === 'function') bitmap.close();
  }
}

/**
 * 整文件读取（MD-04 批次 B，侧车字幕的 Web 侧）。
 *
 * 与原生 `readBytes` 同一条硬口径：**超限就拒绝，绝不截断**。这里比原生多一道 `size` 预检
 * （`getFile()` 拿到的长度就是当下实况，不用像原生那样"多读一字节"才知道越界）。
 * 空文件回长度为 0 的字节而不是 null：`readSample` 用 null 表示「这一段没读到」，而整文件
 * 读取没有「段」的概念，0 字节就是 0 字节，由服务层去说「这个字幕是空的」。
 */
async function readFileBytes(
  handle: LocalDirectoryHandle,
  file: LocalSampleFile,
  opts?: { maxBytes?: number },
): Promise<Uint8Array> {
  const maxBytes = opts?.maxBytes ?? LOCAL_SUBTITLE_MAX_BYTES;
  if (typeof file.size === 'number' && file.size > maxBytes) throw new Error(`E_TOO_LARGE:${file.size}`);
  const dirHandle = await resolveDir(handle, parentPath(file.relativePath));
  if (typeof dirHandle.getFileHandle !== 'function') throw new Error('handle_not_readable');
  const fileHandle = await dirHandle.getFileHandle(baseName(file.relativePath), { mode: 'read' });
  if (typeof fileHandle?.getFile !== 'function') throw new Error('handle_not_readable');
  const meta = await fileHandle.getFile();
  const size = typeof meta?.size === 'number' ? meta.size : null;
  if (size != null && size > maxBytes) throw new Error(`E_TOO_LARGE:${size}`);
  if (typeof meta?.arrayBuffer !== 'function') throw new Error('handle_not_readable');
  const buffer = await meta.arrayBuffer();
  const bytes = buffer ? new Uint8Array(buffer) : new Uint8Array(0);
  // 长度格不可信（中途被换过 / provider 少给）时，按实际读到的字节再判一次
  if (bytes.length > maxBytes) throw new Error(`E_TOO_LARGE:${bytes.length}`);
  return bytes;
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

/**
 * 读取面的错误归一，五个面（枚举 / 采样 / 读图 / 整读 / 起播）共用同一套。
 *
 * 已经自带错误码前缀的原样透传，只有浏览器抛的 `DOMException` 才翻译：`NotAllowedError` 是
 * 授权问题（重新授权有解），`NotFoundError` / `PathExistsError` 是「这个路径现在到不了」
 * （重新授权没解）。分错档的代价不是难看一条日志，而是界面把「重选目录」的用户按在
 * 「重新授权」按钮上反复试——MX-02 要收的就是这个。
 */
function rethrowAsCode(e: unknown): never {
  const message = String((e as { message?: string })?.message ?? e ?? '');
  if (
    message.startsWith('E_PERMISSION_REQUIRED:')
    || message.startsWith('E_ROOT_UNAVAILABLE:')
    || message.startsWith('E_TOO_LARGE:')
  ) {
    throw e;
  }
  // DOMException 的 `name` 才是有用信息（NotFoundError / NotAllowedError），自造的哨兵错误
  // 只有 message（handle_not_readable），而普通 Error 的 name 恒为 'Error'、毫无信息量。
  const name = String((e as { name?: string })?.name ?? '');
  throw new Error(`${sampleErrorCode(e)}:${name && name !== 'Error' ? name : message}`);
}

/**
 * MX-02 具体修改 ③：**动手读之前先问一次权限**，而不是等浏览器报错再反推。
 *
 * 报错反推只能给出「有/没有」，问一次能给出 `prompt` 还是 `denied`——前者点一下就回来，
 * 后者必须重新指认目录。这两档在 `LocalRootState` 里是 `needs_action` 与 `revoked`，
 * 差别就是界面上那颗按钮能不能救回用户，所以值得每个读取面多付一次 `queryPermission`
 * （纯内存问答，不碰磁盘）。
 *
 * 句柄没有 `queryPermission` 时**照常放行**：桩句柄与只带名字的残缺记录由各自的
 * `handle_invalid` / 后续 IO 报错去管，这里不能因为问不动就把能读的目录挡死。
 */
async function assertReadable(handle: LocalDirectoryHandle): Promise<void> {
  if (typeof handle.queryPermission !== 'function') return;
  let decision: LocalPermissionDecision;
  try {
    decision = await handle.queryPermission({ mode: 'read' });
  } catch (e) {
    logger.warn('Web 端查询目录权限失败，按需要重新授权处理', e);
    throw new Error('E_PERMISSION_REQUIRED:permission_query_failed');
  }
  if (decision !== 'granted') throw new Error(`E_PERMISSION_REQUIRED:permission_${decision}`);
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
    await assertReadable(handle);
    // 根句柄自己缺方法 = 这枚记录被削空了，重新指认才有解（口径同 `probe`）；
    // 子目录到不了才是「这条路现在走不通」，交给下面的归一。
    if (typeof handle.values !== 'function') throw new Error('E_PERMISSION_REQUIRED:handle_not_iterable');
    if (dir.path && typeof handle.getDirectoryHandle !== 'function') {
      throw new Error('E_PERMISSION_REQUIRED:handle_not_descendable');
    }
    try {
      return await listChildren(handle, dir, opts);
    } catch (e) {
      // 改前这里是五个读取面里唯一没有错误归一的：浏览器抛的 `NotFoundError`（目录中途没了）
      // 带着原文回到服务层，撞上 `classifyScanError`「认不出就按缺权限」的兜底，于是「这个目录
      // 没了」被报成「你去重新授权」——用户在错的按钮上反复点，就是这个格子的来历。
      rethrowAsCode(e);
    }
  },

  async readSample(target, file, opts): Promise<LocalFileSample> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    await assertReadable(handle);
    try {
      return await readSample(handle, file, opts);
    } catch (e) {
      // 「目录中途没了」与「授权掉了」必须分开报：前者该标条目缺失，后者该问用户重新授权。
      rethrowAsCode(e);
    }
  },

  async readImage(target, file, opts): Promise<Uint8Array | null> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    await assertReadable(handle);
    try {
      return await readImage(handle, file, opts);
    } catch (e) {
      rethrowAsCode(e);
    }
  },

  async readFileBytes(target, file, opts): Promise<Uint8Array> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    await assertReadable(handle);
    try {
      return await readFileBytes(handle, file, opts);
    } catch (e) {
      rethrowAsCode(e);
    }
  },

  async resolvePlayableUri(target, file): Promise<LocalPlayableUri> {
    const handle = target.handle ?? null;
    if (!handle || typeof handle.name !== 'string') throw new Error('E_PERMISSION_REQUIRED:handle_invalid');
    await assertReadable(handle);
    try {
      const dirHandle = await resolveDir(handle, parentPath(file.relativePath));
      if (typeof dirHandle.getFileHandle !== 'function') throw new Error('handle_not_readable');
      const fileHandle = await dirHandle.getFileHandle(baseName(file.relativePath), { mode: 'read' });
      if (typeof fileHandle?.getFile !== 'function') throw new Error('handle_not_readable');
      const fileBlob = await fileHandle.getFile();
      // blob URL 只引用文件，不复制字节；但浏览器不会替我们回收，撤销句柄必须一路交回调用方。
      // 运行时的 getFile() 就是 File（extends Blob），这里的窄化接口为了跨 TS lib 版本不带 name。
      const url = URL.createObjectURL(fileBlob as unknown as Blob);
      return {
        scheme: 'blob',
        uri: url,
        mimeType: fileBlob.type || mimeOfName(file.relativePath) || null,
        revoke: () => URL.revokeObjectURL(url),
      };
    } catch (e) {
      rethrowAsCode(e);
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

  /**
   * MX-02 具体修改 ③ 的另一半：站点权限被撤销后，旧句柄永久作废，`requestPermission`
   * 问不出任何东西——唯一走得通的动作是在用户的点击里重新指认同一个目录。
   *
   * 这里刻意**不生成新 uri**：`uriOfHandle` 带 nonce，重新挑一次同一个目录会得到一个新根 id，
   * 于是该根的索引、扫描台账、作品投影、用户手里的深链全部变成孤儿。换绑只换句柄，
   * 「挑到的到底是不是原来那个目录」由服务层的重合度抽检定（见 `localRootService.ensureRootAccess`）。
   */
  async rebindHandle(): Promise<LocalRebindResult> {
    const win = pickerWindow();
    if (typeof win?.showDirectoryPicker !== 'function') return { decision: 'denied', handle: null };
    try {
      const handle = await win.showDirectoryPicker({ id: 'peanutmov-local-root', mode: 'read' });
      if (!handle?.name) return { decision: 'denied', handle: null };
      // 选择器本身就是授权：能返回句柄说明用户刚刚当场指认过，不再追问 `requestPermission`
      // （临时激活额度已经消耗在这次点击上，再问一次是白要一个可能弹不出来的框）。
      return { decision: 'granted', handle };
    } catch (e) {
      // AbortError = 用户取消，NotAllowedError = 不在手势里；两者都不是故障，照实回 denied
      const name = (e as { name?: string })?.name ?? '';
      if (name !== 'AbortError' && name !== 'NotAllowedError') logger.warn('Web 端重新指认目录失败', e);
      return { decision: 'denied', handle: null };
    }
  },

  async release(_target) {
    // Web 端没有"释放授权"这条系统调用：删掉记录（含句柄）即为撤销
    return Promise.resolve();
  },
};
