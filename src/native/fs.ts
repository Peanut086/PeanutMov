/**
 * 文件系统封装（`@capacitor/filesystem` + Web 回退）
 *
 * Android：写入应用私有目录 `Directory.Data`，相对路径形如 `downloads/{mediaId}/{episodeId}.mp4`。
 * Web：无真实文件系统，sink 会走 `IdbBlobSink`（IndexedDB blobs 表），本模块仅提供
 *      "把 Blob 读成 ArrayBuffer / 释放对象 URL" 等辅助。
 *
 * 所有失败统一抛 `AppError`：文件不存在 → `E_FILE_MISSING`，配额 → `E_STORAGE_QUOTA`。
 */
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Capacitor } from '@capacitor/core';

import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import { nativeDownloadTruncatePart } from '@/native/downloadPlugin';
import { nativeDeleteEmptyDir, nativeEnsureDir } from '@/native/mediaToolPlugin';

export const FS_ROOT = 'downloads';

export interface FsStat {
  exists: boolean;
  size: number;
  mtime: number | null;
}

/**
 * 插件异常的 `code` 与 `message`。
 *
 * Capacitor 7 的 Filesystem 在 Android 侧 reject 的是 `{code, message}` 普通对象
 * （`OS-PLUG-FILE-00NN`），不是 Error 实例；对它取 `message` 或 `String(e)` 只会得到
 * 空串 / `[object Object]`，于是所有正则判断全部落空，任何一次写盘抖动都被兜底成
 * `E_FILE_MISSING`，用户看到的就是一句假话「本地文件不可用，请重新下载」。
 */
function describeRejection(e: unknown): { code: string; message: string } {
  if (e instanceof Error) return { code: '', message: e.message };
  if (e && typeof e === 'object') {
    const raw = e as { code?: unknown; message?: unknown };
    return { code: String(raw.code ?? ''), message: String(raw.message ?? '') };
  }
  return { code: '', message: typeof e === 'string' ? e : '' };
}

/** 目录/文件已存在（OS-PLUG-FILE-0010 覆盖 mkdir 与 rename 两种「已存在」） */
function isAlreadyExists({ code, message }: { code: string; message: string }): boolean {
  // 「does not exist」里也含 "exist"：不排除掉就会把缺失当成已存在，rename 会去删目标、
  // mkdir 会把真故障咽成成功。
  if (isDoesNotExist({ code, message })) return false;
  return code === 'OS-PLUG-FILE-0010' || /already exist|cannot be overwritten|exists/i.test(message);
}

/** 目标不存在（OS-PLUG-FILE-0008） */
function isDoesNotExist({ code, message }: { code: string; message: string }): boolean {
  return code === 'OS-PLUG-FILE-0008' || /does not exist|not exist|no such file|ENOENT|not found/i.test(message);
}

function isQuota({ code, message }: { code: string; message: string }): boolean {
  return /quota|space|ENOSPC|No space left/i.test(`${code} ${message}`);
}

/**
 * 文件名/路径超出上限（OS-PLUG-FILE-0013 / ENAMETOOLONG）。
 *
 * 单列一类是因为它跟「暂时写坏一下」完全不同：路径由 mediaId/episodeId 决定，
 * 同一条任务每次算出来的路径都一样，退避重试只是把同一个失败重复两遍。
 * 归成可重试的 E_UNKNOWN，用户看到的就是「操作失败，请重试」然后一直重试下去。
 */
function isNameTooLong({ code, message }: { code: string; message: string }): boolean {
  return code === 'OS-PLUG-FILE-0013' || /name too long|ENAMETOOLONG|File name too long/i.test(message);
}

function mapFsError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const info = describeRejection(e);
  if (isDoesNotExist(info)) return new AppError('E_FILE_MISSING', undefined, { detail: info.message, cause: e });
  if (isQuota(info)) return new AppError('E_STORAGE_QUOTA', undefined, { detail: info.message, cause: e });
  if (isNameTooLong(info)) {
    return new AppError('E_NAME_TOO_LONG', undefined, {
      detail: info.message || info.code,
      retryable: false,
      cause: e,
    });
  }
  // 归不了类的文件系统故障（权限、插件未实现、已存在……）不能谎报成"文件不可用"：
  // 判成可重试的 E_UNKNOWN，交给上层的重试/续传，而不是把用户推向「重新下载」。
  return new AppError('E_UNKNOWN', undefined, {
    detail: info.message || info.code || (e instanceof Error ? e.message : String(e)),
    cause: e,
  });
}

/**
 * 原生文件桥是否真的可用（MX-01：容器在不在是一回事，插件编没编进包是另一回事）。
 *
 * 旧口径只判 `isNative()`：老 APK 缺 `Filesystem` 时这里仍回 true，于是每条下载都在
 * 第一次写盘处撞 `not implemented`，海报缓存与明信片同理——调用方拿到的是「失败」而不是
 * 「换条能走的路」。Web 仍回 false：本模块所有读写都围着 `Directory.Data`，
 * 浏览器侧该走 IndexedDB blobs（见 `downloadSink`）。
 */
export function isFsAvailable(): boolean {
  if (!isNative()) return false;
  try {
    return Capacitor.isPluginAvailable('Filesystem');
  } catch {
    return false;
  }
}

/**
 * 应用私有目录的绝对前缀（`getFilesDir()`）：Android 上是 `/data/user/<n>/<pkg>/files/`
 * 或 `/data/data/<pkg>/files/`，`file://` 形态同样命中。
 */
const ABS_DATA_ROOT_RE = /^(?:file:\/\/)?\/(?:data|storage)\/[^/]+(?:\/\d+)?\/[^/]+\/files\//;

/**
 * 绝对/相对路径归一化为 Filesystem 使用的相对路径。
 *
 * 必须削掉数据根前缀：原生下载桥（`RangeDownloader.buildFilePath`）回传的是
 * `getFilesDir()` 下的**绝对**路径，而这里所有调用都配 `Directory.Data`，只去掉开头
 * 斜杠会得到二次拼接的路径，插件一律回「不存在」——离线直链因此播不了、分享抛
 * E_FILE_MISSING、删任务留孤儿文件、字节自检把完好产物判成「文件丢失」。
 */
export function normalizeFsPath(path: string): string {
  return path.replace(ABS_DATA_ROOT_RE, '').replace(/^\/+/, '');
}

/** 确保目录存在（原生端递归创建） */
export async function ensureDir(path: string): Promise<void> {
  if (!isNative()) return;
  const normalized = normalizeFsPath(path);
  // 原生优先走 MediaTool：`Filesystem.mkdir` 把「目录已存在」当错误 reject，而桥对每个被拒
  // 调用都会打一行 `W/JS:bridge`——每次重下同一部剧、每次导出明信片都留下一句看着像故障的 W
  // （§B6 噪音，真机 12-03 日志 1289 行）。原生通道不可用时仍回退 mkdir，真故障照旧报错。
  if (await nativeEnsureDir(normalized)) return;
  try {
    await Filesystem.mkdir({
      path: normalized,
      directory: Directory.Data,
      recursive: true,
    });
  } catch (e) {
    // 已存在会被插件报错，忽略即可
    if (isAlreadyExists(describeRejection(e))) return;
    throw mapFsError(e);
  }
}

/**
 * §B12 尾巴：删掉空目录（产物所在的 `downloads/{mediaId}/`）。
 *
 * `Filesystem` 没有 rmdir，所以只删文件会把空壳留在盘上；这里走原生 `MediaTool.deleteEmptyDir`，
 * 语义是「只在空的时候删」——同目录里住着兄弟集的产物，递归删除不能做。
 * Web 侧没有目录概念（产物是 IndexedDB blob），恒为 `false`。
 */
export async function deleteEmptyDir(path: string): Promise<boolean> {
  if (!isNative() || !path) return false;
  return nativeDeleteEmptyDir(normalizeFsPath(path));
}

/** 写入文本（备份导出用） */
export async function writeTextFile(path: string, data: string): Promise<void> {
  try {
    await Filesystem.writeFile({
      path: normalizeFsPath(path),
      data,
      directory: Directory.Data,
      encoding: 'utf8' as never,
      recursive: true,
    });
  } catch (e) {
    throw mapFsError(e);
  }
}

/** 读取文本 */
export async function readTextFile(path: string): Promise<string> {
  try {
    const result = await Filesystem.readFile({
      path: normalizeFsPath(path),
      directory: Directory.Data,
      encoding: 'utf8' as never,
    });
    return typeof result.data === 'string' ? result.data : await result.data.text();
  } catch (e) {
    throw mapFsError(e);
  }
}

/** 追加二进制（下载分块落盘；`data` 为 base64） */
export async function appendBase64(path: string, base64: string): Promise<void> {
  try {
    await Filesystem.appendFile({
      path: normalizeFsPath(path),
      data: base64,
      directory: Directory.Data,
    });
  } catch (e) {
    throw mapFsError(e);
  }
}

/** 写入二进制（覆盖） */
export async function writeBase64(path: string, base64: string): Promise<void> {
  try {
    await Filesystem.writeFile({
      path: normalizeFsPath(path),
      data: base64,
      directory: Directory.Data,
      recursive: true,
    });
  } catch (e) {
    throw mapFsError(e);
  }
}

/**
 * 读取二进制（返回原始字节）。
 *
 * 与 {@link readTextFile} 的差别只有一格：不传 `encoding`，插件就回 base64 字符串。
 * **文件不存在回 `null`** 而不是抛：落盘封面缓存要先问「盘上有没有这一张」，把「没有」
 * 当成故障会让缓存层给一次正常的未命中记一条 warn（真机日志因此会刷出一片假故障）。
 * 其余故障（配额 / 权限）原样抛出，由调用方分得清「没 cached」和「读不动」。
 */
export async function readBinary(path: string): Promise<Uint8Array | null> {
  if (!path) return null;
  try {
    const result = await Filesystem.readFile({
      path: normalizeFsPath(path),
      directory: Directory.Data,
    });
    const data = result.data;
    if (typeof data === 'string') return base64ToBytes(data);
    // Web 端（以及部分实现）回 Blob：归一成字节，调用方不必两端各写一遍
    return new Uint8Array(await (data as Blob).arrayBuffer());
  } catch (e) {
    if (isDoesNotExist(describeRejection(e))) return null;
    throw mapFsError(e);
  }
}

/**
 * 列私有目录下某一层的**文件名**（递归不深，只取直接子项）。
 *
 * 只要名字，不要 `stat`：落盘缓存把体积与写入时间编进了文件名（见 `localPosterDisk`），
 * 所以一次 `readdir` 就能同时算出条数与字节，不必为 300 张图发 300 次 `stat`。
 * 目录不存在、或这一端没有文件系统，回空表——「没有缓存目录」是正常状态，不是故障。
 */
export async function listDataFileNames(path: string): Promise<string[]> {
  if (!isNative() || !path) return [];
  try {
    const result = await Filesystem.readdir({ path: normalizeFsPath(path), directory: Directory.Data });
    return (result.files ?? [])
      .map((f) => (typeof f === 'string' ? f : typeof f?.name === 'string' ? f.name : ''))
      .filter((name) => name !== '' && !name.endsWith('/'));
  } catch (e) {
    const info = describeRejection(e);
    if (isDoesNotExist(info)) return [];
    throw mapFsError(e);
  }
}

/** 删除文件；文件不存在视为成功（幂等） */
export async function deleteFile(path: string): Promise<void> {
  if (!path) return;
  try {
    await Filesystem.deleteFile({ path: normalizeFsPath(path), directory: Directory.Data });
  } catch (e) {
    const info = describeRejection(e);
    if (isDoesNotExist(info)) return;
    logger.debug('删除文件失败', { path, code: info.code, message: info.message });
    throw mapFsError(e);
  }
}

/** 截断应用私有目录内的下载临时文件，禁止扩展文件长度 */
export async function truncatePart(path: string, length: number): Promise<void> {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new AppError('E_INVALID_INPUT', '截断长度必须是非负安全整数');
  }
  try {
    await nativeDownloadTruncatePart(normalizeFsPath(path), length);
  } catch (e) {
    throw mapFsError(e);
  }
}

/** 读取文件状态 */
export async function stat(path: string): Promise<FsStat> {
  try {
    const info = await Filesystem.stat({ path: normalizeFsPath(path), directory: Directory.Data });
    return { exists: true, size: info.size ?? 0, mtime: info.mtime ?? null };
  } catch (e) {
    const info = describeRejection(e);
    // 只有"确实不存在"才算 exists:false。配额/权限这类故障必须原样抛出去：
    // 把它们咽成"文件不存在"，下载侧会从头重下、播放侧会报「本地文件不可用」，真因全被藏掉。
    if (isDoesNotExist(info)) return { exists: false, size: 0, mtime: null };
    throw mapFsError(e);
  }
}

/** 把本地文件转成 WebView 可播放的 URL（Android 走 convertFileSrc） */
/** 重命名/移动文件（.part → 最终路径） */
export async function renameFile(from: string, to: string): Promise<void> {
  const args = {
    from: normalizeFsPath(from),
    to: normalizeFsPath(to),
    directory: Directory.Data,
  };
  try {
    await Filesystem.rename(args);
  } catch (e) {
    /**
     * Android 的 rename 不覆盖已存在的目标，直接回 OS-PLUG-FILE-0010。
     * 下载侧要的语义是"用 .part 替换最终文件"，而残留的最终文件恰恰是常态
     * （上次会话已 rename、任务被判失败后重下、进度回写没落库……）。
     * 不先清掉旧产物，「完成」这一步就永远失败，用户看到的是假的「本地文件不可用」。
     */
    if (!isAlreadyExists(describeRejection(e))) throw mapFsError(e);
    await deleteFile(to);
    try {
      await Filesystem.rename(args);
    } catch (retryErr) {
      throw mapFsError(retryErr);
    }
  }
}

/** 把本地文件转换成 WebView 可播放的 URL（Android 走 convertFileSrc） */
export async function toPlayableUrl(path: string): Promise<string> {
  const { Capacitor } = await import('@capacitor/core');
  const uri = await Filesystem.getUri({ path: normalizeFsPath(path), directory: Directory.Data });
  return Capacitor.convertFileSrc(uri.uri);
}

/**
 * 把本地文件转成**能交给系统分享**的 URL（`file://` 绝对地址）。
 *
 * 不能用 {@link toPlayableUrl} 的产物：`convertFileSrc` 出来的是 `https://localhost/_capacitor_file_/…`，
 * 那是只属于本应用 WebView 的虚拟主机，对端 App 取不到。`@capacitor/share` 只把 `file:` 开头的 url
 * 送进 `FileProvider`（SharePlugin.java:108 → shareFiles），`http` 开头的会走进 `EXTRA_TEXT`
 * 当成一段纯文本链接（同文件 105 行）。真机读数：备份分享出去后系统面板报「没有任何推荐的分享对象」。
 *
 * 取 `getUri().uri` 而不是手拼 `'file://' + path`：私有目录在外部卷时前缀是
 * `/storage/emulated/0/Android/data/…`，且 `getUri` 已按 URI 规则编好空格与中文，
 * 插件侧 `new File(Uri.parse(file).getPath())` 才能还原出正确路径。
 */
export async function toShareUrl(path: string): Promise<string> {
  const uri = await Filesystem.getUri({ path: normalizeFsPath(path), directory: Directory.Data });
  return uri.uri;
}

/** 本地文件的 MIME（按扩展名） */
export function mimeOfPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.ts')) return 'video/mp2t';
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl';
  return 'video/mp4';
}

/**
 * 字节 → base64（写 `Filesystem` 用）。
 *
 * 分块过 `String.fromCharCode`：一张 512 长边的 JPEG 也有几十 KB，一次性展开成参数会撞调用栈上限。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') return '';
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** ArrayBuffer → base64（分块写入 Filesystem 用） */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(buffer));
}

/**
 * base64 → 字节，脏数据回 `null`（当作「这一段没拿到」）。
 *
 * 与 `localFs.ts:242` 那份同规矩的十几行纯函数，重复而不是共用：那一格服务的是 SAF 采样读，
 * 报错口径是「该段按缺失处理」，这一格是私有目录缓存，两者日志不该串味。
 */
function base64ToBytes(value: string): Uint8Array | null {
  if (!value || typeof atob !== 'function') return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch (e) {
    logger.debug('私有目录缓存 base64 解码失败，该文件按不可用处理', e);
    return null;
  }
}

/** Blob → ArrayBuffer（Web sink 读取） */
export async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return blob.arrayBuffer();
}
