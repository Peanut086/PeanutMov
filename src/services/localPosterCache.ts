/**
 * 本地封面的取字节与 `blob:` 缓存（MD-03 批次 B + 批次 D 的落盘层）
 *
 * 投影里那一格只有**身份**（`LocalPosterRef = fileId + revision + source`），没有地址：
 * `blob:` 是会话级产物，要等图片字节读回来才存在，写进库就是下次启动一个死链。这个服务
 * 负责把身份变成 `<img>` 能用的地址，并让同一张图在列表翻页、切筛选、重进页面时只读一次。
 *
 * 批次 D 起，读字节的路变成三级：**内存 → 应用私有目录（`localPosterDisk`）→ SAF 实时读图**。
 * 落盘那一级只在原生端存在，Web 端整套退回批次 B 的两级（`localPosterDisk` 自己判平台）。
 *
 * 为什么不复用 `authedPosterService`（远端鉴权封面那一份）：那一份每一步都要先问「这个源
 * 出头吗」，而本地根本没有源与 URL；两套失效规则挤进一个缓存，最后只能变成谁也说不清的键。
 *
 * 五条纪律：
 * - **键是 `fileId + revision`（决策 W7），不含路径**：用户整理目录不该让几百张封面重读一遍。
 *   键取自投影记下的那一代，字节读的是当前行——所以「内容已换、投影还没重建」这一小段时间里
 *   显示的是**新图**挂在旧键上，重建后键翻到 `r+1` 再读一次。宁可多读一次，不可显示一张过期的。
 * - **任何失败回 `null`，绝不抛**：封面是装饰级资源，取不到就退占位图。失败原因（文件已不在
 *   索引 / 授权没了 / 这张图解不开）各记一条日志，真机排查要分得开是哪一种。
 * - **失败也记账**（`unusable`）：一张解不开的图在一屏里会被反复重排触发，不做负缓存就是
 *   每帧一次 IO。它是会话级的，**不落库**——「这次读不到」不等于「永远读不到」（授权恢复、
 *   文件换回来都可能让它下次成功），而界面本来就没有「已确认没有封面」这种永久结论。
 * - **淘汰即撤销**：`blob:` 不留着，否则整屏位图会一直占着内存；条数与字节两条上限取先到者。
 * - **内存与盘是两笔账**：「界面别占着内存」和「把缓存文件删了」是用户能分辨的两件事，
 *   所以 `clearMemory()` 与 `clearDisk()` 分开，移除某个根时用 `forgetRoot()` 一起收。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localPosterDisk } from '@/services/localPosterDisk';
import { getLocalFsProvider } from '@/native/localFs';
import { localRootService } from '@/services/localRootService';
import { localFileCacheKey, revisionOf } from '@/services/localFingerprint';
import {
  LOCAL_POSTER_BLOB_MAX_BYTES,
  LOCAL_POSTER_BLOB_MAX_ENTRIES,
  LOCAL_POSTER_MAX_CONCURRENCY,
  LOCAL_POSTER_MAX_EDGE,
  LOCAL_POSTER_MAX_SOURCE_BYTES,
  LOCAL_POSTER_READ_TIMEOUT_MS,
} from '@/shared/constants';
import { logger } from '@/shared/logger';
import type { LocalPosterRef } from '@/types';

/**
 * 缓存键 → 已流转出的 `blob:` 地址、它的字节数，以及它属于哪个根。
 *
 * `rootId` 是为了「移除根时把这根的内存条目一起撤掉」——内存键只有 `fileId + revision`，
 * 事后从键里反推不出根，只能在记账时顺手留下线索。
 */
const blobUrls = new Map<string, { objectUrl: string; bytes: number; rootId: string }>();
const flights = new Map<string, Promise<string | null>>();
/** 本会话内已确认「这一张当封面用不了」的键，省掉重复 IO */
const unusable = new Set<string>();

let stats = { loads: 0, bytes: 0, failures: 0, missingFile: 0 };

/**
 * 读图并发闸门。一页 100 行会一次派 100 个请求，而 SAF 背后可能是 MTP 或挂载的网盘：
 * 那种时候并发不是快，是把 IO 队列占满，代价落在正在播放的视频上（见常量注释）。
 */
let active = 0;
const waiting: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (active < LOCAL_POSTER_MAX_CONCURRENCY) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    waiting.push(() => {
      active += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  active -= 1;
  const next = waiting.shift();
  if (next) next();
}

/**
 * 给一次读取套上死线。本地 IO 没有 HTTP 那种现成超时（MTP 挂载可以一直挂着不返回也不报错），
 * 而闸门只有 4 个位子——不套这一层，一张卡住的图能把整页封面永久锁死。
 * 超时按 `onTimeout` 记账并回 null；**真实错误照常往上抛**，由调用方分「授权没了」和
 * 「这张图解不开」，不能让死线把两种情况都吸成一次静默 null。
 * 迟到的那次读取不取消：它回来时会照常进缓存，下次同一张直接命中。
 */
async function withTimeout(work: Promise<string | null>, onTimeout: () => void): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve(null);
    }, LOCAL_POSTER_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, guard]);
  } finally {
    clearTimeout(timer);
  }
}

function canCreateObjectUrl(): boolean {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

/** 淘汰：条数或字节任一超上限就从队首撤。撤销后同一张图再进视野会重读一次，这是内存的价钱 */
function evict(): void {
  while (
    blobUrls.size > LOCAL_POSTER_BLOB_MAX_ENTRIES ||
    stats.bytes > LOCAL_POSTER_BLOB_MAX_BYTES
  ) {
    const oldest = blobUrls.keys().next();
    if (oldest.done) return;
    const stale = blobUrls.get(oldest.value);
    blobUrls.delete(oldest.value);
    if (!stale) continue;
    stats.bytes = Math.max(0, stats.bytes - stale.bytes);
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(stale.objectUrl);
    }
  }
}

function remember(key: string, bytes: Uint8Array, rootId: string): string | null {
  const blob = new Blob([bytes as BlobPart], { type: 'image/jpeg' });
  let objectUrl: string;
  try {
    objectUrl = URL.createObjectURL(blob);
  } catch (e) {
    // 创建失败就不记账：这一条既没占内存也没有地址可撤销，写进 `blobUrls` 反而是笔假账
    logger.warn('本地封面 blob 地址创建失败', e);
    return null;
  }
  if (blobUrls.has(key)) blobUrls.delete(key);
  blobUrls.set(key, { objectUrl, bytes: bytes.byteLength, rootId });
  stats.bytes += bytes.byteLength;
  stats.loads += 1;
  evict();
  return objectUrl;
}

/** 命中缓存要顺手把它挪到队尾：LRU 的「用过的不算老」全靠这一步 */
function touch(key: string): string | null {
  const entry = blobUrls.get(key);
  if (!entry) return null;
  blobUrls.delete(key);
  blobUrls.set(key, entry);
  return entry.objectUrl;
}

async function loadUrl(key: string, ref: LocalPosterRef): Promise<string | null> {
  if (!canCreateObjectUrl()) return null;
  const file = await localFileRepo.get(ref.fileId);
  if (!file) {
    // 改名/移动配对成功时 fileId 不变，走到这里基本是「记录已删而投影还没重建」。
    // 计数单独一项：真机日志里它非零就说明投影与索引脱了节，值得追。
    stats.missingFile += 1;
    unusable.add(key);
    logger.warn('封面指向的文件已不在本地索引里（投影待重建）', {
      fileId: ref.fileId,
      source: ref.source,
    });
    return null;
  }
  const root = await localRootService.get(file.rootId);
  if (!root) {
    unusable.add(key);
    logger.warn('封面所属的目录根已不存在', { rootId: file.rootId, relativePath: file.relativePath });
    return null;
  }
  if (root.state !== 'granted') {
    // 授权没了就不必读图：这条的解法是「重新授权」，不是「换一张封面」，所以在日志里点名
    unusable.add(key);
    logger.info('目录根当前不可用，封面退回占位', { rootId: root.id, state: root.state });
    return null;
  }
  // 批次 D：先问盘上有没有这一张。有就省掉一整趟「跨进程开流 + 解码 + base64 过桥」，
  // 这也是冷启动第一屏不再重读全库图片的唯一途径。盘上的字节同样是降采样后的成品，
  // 所以两端（原生/Web）拿到的尺寸口径不会因这条捷径而分叉。
  const fromDisk = await localPosterDisk.read(file.rootId, key);
  if (fromDisk && fromDisk.byteLength > 0) return remember(key, fromDisk, file.rootId);
  const provider = await getLocalFsProvider();
  const bytes = await provider.readImage(
    { uri: root.uri, handle: root.handle },
    { documentId: file.documentId, relativePath: file.relativePath, size: file.size },
    { maxEdge: LOCAL_POSTER_MAX_EDGE, maxBytes: LOCAL_POSTER_MAX_SOURCE_BYTES },
  );
  if (!bytes || bytes.byteLength === 0) {
    unusable.add(key);
    // `revision` 记进日志：盘上那一份按 `fileId + revision` 存，「同一 fileId 的哪一代读不出」是唯一线索
    logger.info('本地封面读不出字节，退回占位', {
      relativePath: file.relativePath,
      revision: revisionOf(file),
    });
    return null;
  }
  // 写完才回地址：落盘失败不该影响这次显示（`write` 自己吞掉所有错误）。
  // 落盘前再确认一次条目还在索引里：跨进程读图这几十毫秒里根可能刚被移除，而 `purgeRoot`
  // 只删得掉「它跑之前已经存在」的文件——不补这一问，被移除的根就会留下一张永远命中不到的孤儿。
  if (await localFileRepo.get(ref.fileId)) {
    await localPosterDisk.write(file.rootId, key, bytes);
  }
  return remember(key, bytes, file.rootId);
}

export const localPosterCache = {
  /**
   * 身份 → 能塞进 `<img src>` 的 `blob:` 地址。
   *
   * @returns `null` = 用不了（没有封面、读不出、授权失效、这一端不支持），界面退占位
   */
  async urlOf(ref: LocalPosterRef | null): Promise<string | null> {
    if (!ref) return null;
    const key = localFileCacheKey(ref.fileId, ref.revision);
    const hit = touch(key);
    if (hit) return hit;
    if (unusable.has(key)) return null;
    const running = flights.get(key);
    if (running) return running;
    const flight = (async (): Promise<string | null> => {
      await acquireSlot();
      try {
        return await withTimeout(loadUrl(key, ref), () => {
          unusable.add(key);
          stats.failures += 1;
          logger.warn('读取本地封面超时，退回占位', { fileId: ref.fileId, revision: ref.revision });
        });
      } catch (e) {
        // 桥的报错（授权 / 根不可达）到这里为止：封面不值得让它冒到界面
        unusable.add(key);
        stats.failures += 1;
        logger.warn('读取本地封面失败，退回占位', {
          fileId: ref.fileId,
          revision: ref.revision,
          error: (e as { message?: string })?.message ?? String(e),
        });
        return null;
      } finally {
        releaseSlot();
      }
    })().finally(() => flights.delete(key));
    flights.set(key, flight);
    return flight;
  },

  /** 缓存里的 `blob:` 条数（测试、「清理缓存」后的核对） */
  cachedCount(): number {
    return blobUrls.size;
  },

  /** 本会话累计：成功读了几张 / 多少字节 / 失败几条 / 指向的文件不见了几个 */
  stats(): typeof stats {
    return { ...stats };
  },

  /** 落盘那一级的账（条数 / 字节 / 命中 / 写入失败）：日志与「清理缓存」后的核对用 */
  diskStats(): ReturnType<typeof localPosterDisk.stats> {
    return localPosterDisk.stats();
  },

  /**
   * 只撤某个根名下的 `blob:`，并清掉它落在盘上的那些文件（根被移除时调）。
   *
   * 负账（`unusable`）不动：它的键是 `fileId + revision`，而 `fileId` 随机生成，根没了以后
   * 这些键再也不会被复用，留着不会让下一次挂载读到错的结论。
   */
  async forgetRoot(rootId: string): Promise<{ blobs: number; files: number }> {
    let blobs = 0;
    for (const [key, entry] of [...blobUrls]) {
      if (entry.rootId !== rootId) continue;
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(entry.objectUrl);
      }
      stats.bytes = Math.max(0, stats.bytes - entry.bytes);
      blobUrls.delete(key);
      blobs += 1;
    }
    return { blobs, files: await localPosterDisk.purgeRoot(rootId) };
  },

  /**
   * 删掉盘上那一份缓存文件（设置页「清理缓存」）。返回删掉的条数。
   *
   * 与 {@link clearMemory} 分开是有意的：前者释放内存，后者真的动应用私有目录，
   * 界面要能把这两件事分别说给用户。
   */
  async clearDisk(): Promise<number> {
    return localPosterDisk.clearAll();
  },

  /**
   * 撤销并清空全部 `blob:` 与失败账。
   *
   * 设置页「清理缓存」、测试隔离，以及批次 C 换根/清库时调用。刻意保留调用方传入的
   * 语义：这里**只清内存**，盘上那份由 {@link clearDisk} 单独负责，
   * 因为「界面别占着内存」和「把缓存文件删了」是用户能分辨的两件事。
   */
  clearMemory(): void {
    for (const entry of blobUrls.values()) {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(entry.objectUrl);
      }
    }
    blobUrls.clear();
    flights.clear();
    unusable.clear();
    stats = { loads: 0, bytes: 0, failures: 0, missingFile: 0 };
  },
};
