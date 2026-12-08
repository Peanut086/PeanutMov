/**
 * 本地封面的落盘缓存层（MD-03 批次 D，决策 U4）
 *
 * 批次 B 那份内存 LRU 只能救「同一次会话里翻回来」；冷启动进片库仍然要为每张图片跑一趟
 * SAF 开流 + 降采样解码。这一层把降采样后的 JPEG 字节存到应用私有目录
 * （`Directory.Data`/`posters/`），让第二次启动的第一屏只花一次 `readdir`。
 *
 * **只在原生端生效**：Web 端没有 `Directory.Data` 这一层（`fs.ts` 的写盘全是 no-op 或抛错），
 * 而给 Web 造一个二进制缓存需要新增 store 与备份口径，属另一件事。所以这里所有入口先问
 * `isFsAvailable()`，Web 上整套退化为「没有落盘这一层」，行为与批次 B 完全一致。
 *
 * 四条口径：
 *
 * 1. **文件名自己就是账**：`p<root哈希>-w<写入毫秒>-s<字节>-<URL 编码的缓存键>.jpg`。
 *    一次 `readdir` 就能同时得到条数、体积、年龄，不必为 300 张图发 300 次 `stat`——而
 *    `readdir` 回来的条目形状在不同实现里并不可靠（有的只给名字），所以干脆不依赖它的元数据。
 *    缓存键沿用批次 B 的 `localFileCacheKey(fileId, revision)`（决策 W7）：**不含路径**，
 *    用户整理目录不该让几百张封面重读一遍；`revision` 变了键就变，旧文件成孤儿，由上限回收。
 * 2. **真相在盘上，不在这里**。内存里那份清单是一次会话的快照；文件被系统清掉、或上一轮没删净，
 *    下一次 `readdir` 自动对齐。绝不出现「以为有但读不到」之外的状态：读不到就按未命中走 SAF。
 * 3. **淘汰序 = 会话内用过的时间，其次文件名里的写入时间**。严格说跨会话是「最久没写入」而不是
 *    「最久没看到」——读命中不会回写文件（一次回写要 base64 过桥，比省下的那次 SAF 读还贵）。
 *    代价只是热图可能提前出去、下次重读一遍，不影响正确性，所以不值得为它加一条落盘写。
 * 4. **任何失败都不冒到调用方**。封面是装饰级资源：写盘失败（配额、只读卷）就本次不落盘，
 *    删失败就从清单里忘掉它。内存层负责界面不卡，这一层负责少跑 IO，谁都不该把报错送到片库页。
 */
import { djb2 } from '@/shared/id';
import {
  bytesToBase64,
  deleteFile,
  ensureDir,
  isFsAvailable,
  listDataFileNames,
  readBinary,
  writeBase64,
} from '@/native/fs';
import {
  LOCAL_POSTER_DISK_DIR,
  LOCAL_POSTER_DISK_MAX_BYTES,
  LOCAL_POSTER_DISK_MAX_ENTRIES,
} from '@/shared/constants';
import { logger } from '@/shared/logger';

interface DiskEntry {
  name: string;
  /** 文件名里抄下来的字节数（写的时候是准的；文件后来被动过就只当线索） */
  bytes: number;
  /** 写入时刻，毫秒；文件名里带着，所以重启后还在 */
  writtenAt: number;
}

/** 缓存键 → 盘上那一条（同名键只留最后写的那份） */
const entries = new Map<string, DiskEntry>();
/** 会话内的使用时刻（真正的 LRU 序）：读命中与写落盘都记一笔 */
const usedAt = new Map<string, number>();
/** `null` = 还没扫过盘；空表 = 扫过了，目录里没有可用条目 */
let scanned: Promise<void> | null = null;
let dirReady = false;
/** 配额类失败只念一次：写不进就是写不进，每张图刷一行日志会把真故障埋掉 */
let quotaWarned = false;

let stats = {
  hits: 0,
  misses: 0,
  writes: 0,
  writeFailures: 0,
  evictions: 0,
  /** 清单上有、盘上已经没有了（被系统清掉或手工删了）：自愈掉，不报错 */
  vanished: 0,
};

function rootHashOf(rootId: string): string {
  return djb2(rootId);
}

function buildName(rootId: string, cacheKey: string, bytes: number, writtenAt: number): string {
  return `p${rootHashOf(rootId)}-w${writtenAt}-s${bytes}-${encodeURIComponent(cacheKey)}.jpg`;
}

/**
 * 从文件名还原条目；形状不对就当作「这不是本层写的文件」直接跳过。
 *
 * 缓存键放在最后一段并且 URL 编码过（`fileId` 是 uuid，本身带 `-`），所以前三段用 `-` 切是
 * 无歧义的，最后一段里再多的 `-` 由 `slice` 拼回来。
 */
function parseName(name: string): { cacheKey: string; rootHash: string; bytes: number; writtenAt: number } | null {
  const parts = name.split('-');
  if (parts.length < 4) return null;
  const head = parts[0] ?? '';
  const written = parts[1] ?? '';
  const size = parts[2] ?? '';
  const encoded = parts.slice(3).join('-');
  if (!head.startsWith('p') || !written.startsWith('w') || !size.startsWith('s') || !encoded.endsWith('.jpg')) {
    return null;
  }
  const writtenAt = Number(written.slice(1));
  const bytes = Number(size.slice(1));
  if (!Number.isSafeInteger(writtenAt) || !Number.isSafeInteger(bytes)) return null;
  let cacheKey: string;
  try {
    cacheKey = decodeURIComponent(encoded.slice(0, -'.jpg'.length));
  } catch {
    // 脏文件名（别的版本写的、或手工放进去的）：不参与统计也不参与淘汰
    return null;
  }
  return { cacheKey, rootHash: head.slice(1), bytes, writtenAt };
}

function usageOf(entry: DiskEntry): number {
  return usedAt.get(entry.name) ?? entry.writtenAt;
}

function totalBytes(): number {
  let sum = 0;
  for (const entry of entries.values()) sum += entry.bytes;
  return sum;
}

function forget(name: string): void {
  usedAt.delete(name);
  for (const [key, entry] of entries) {
    if (entry.name === name) entries.delete(key);
  }
}

async function rescan(): Promise<void> {
  entries.clear();
  /** 缓存键 → 该键下写得最晚的那份 */
  const newest = new Map<string, DiskEntry>();
  const names = await listDataFileNames(LOCAL_POSTER_DISK_DIR);
  for (const name of names) {
    const parsed = parseName(name);
    if (!parsed) continue;
    const entry: DiskEntry = { name, bytes: parsed.bytes, writtenAt: parsed.writtenAt };
    // 同一键留着两份（旧的那份没删净）：认写入时间最新的那份读，另一份下次淘汰时收掉
    const prev = newest.get(parsed.cacheKey);
    if (!prev || prev.writtenAt <= entry.writtenAt) newest.set(parsed.cacheKey, entry);
  }
  for (const [cacheKey, entry] of newest) entries.set(cacheKey, entry);
}

/** 第一次用到盘时扫一遍目录；失败当作「盘上没有」，本轮不再重试（桥挂了不该每张图片试一次） */
function ensureScanned(): Promise<void> {
  if (!scanned) {
    scanned = (async () => {
      try {
        await rescan();
      } catch (e) {
        entries.clear();
        logger.warn('本地封面落盘清单读取失败，本轮按盘上无缓存处理', {
          error: (e as { message?: string })?.message ?? String(e),
        });
      }
    })();
  }
  return scanned;
}

/** 超上限就从最久没用的开始删。删失败也把条目忘掉：留着会让淘汰循环原地打转，孤儿文件下次扫盘再收 */
async function enforceCaps(): Promise<void> {
  let guard = entries.size + 1;
  while ((entries.size > LOCAL_POSTER_DISK_MAX_ENTRIES || totalBytes() > LOCAL_POSTER_DISK_MAX_BYTES) && guard-- > 0) {
    let oldest: DiskEntry | null = null;
    for (const entry of entries.values()) {
      if (!oldest || usageOf(entry) < usageOf(oldest)) oldest = entry;
    }
    if (!oldest) return;
    try {
      await deleteFile(`${LOCAL_POSTER_DISK_DIR}/${oldest.name}`);
    } catch (e) {
      logger.debug('淘汰本地封面缓存文件失败', { name: oldest.name, error: (e as { message?: string })?.message });
    }
    forget(oldest.name);
    stats.evictions += 1;
  }
}

export const localPosterDisk = {
  /** 这一端有没有落盘这一层（Web 没有私有目录，整套退化成批次 B 的纯内存） */
  available(): boolean {
    return isFsAvailable();
  },

  /**
   * 读缓存字节。`cacheKey` 必须是 `localFileCacheKey(fileId, revision)`（决策 W7）。
   *
   * @returns 字节；未命中 / 读不动 / 这一端不支持时为 `null`
   */
  async read(rootId: string, cacheKey: string): Promise<Uint8Array | null> {
    if (!isFsAvailable() || !rootId || !cacheKey) return null;
    await ensureScanned();
    const entry = entries.get(cacheKey);
    if (!entry) {
      stats.misses += 1;
      return null;
    }
    try {
      const bytes = await readBinary(`${LOCAL_POSTER_DISK_DIR}/${entry.name}`);
      if (!bytes || bytes.byteLength === 0) {
        // 清单是会话快照，盘上的文件可能已被清掉：忘掉它，这次按未命中走 SAF
        stats.vanished += 1;
        stats.misses += 1;
        forget(entry.name);
        return null;
      }
      usedAt.set(entry.name, Date.now());
      stats.hits += 1;
      return bytes;
    } catch (e) {
      // 权限/IO 故障不咽成「没有」：这次未命中，条目留着，下一轮扫盘自然对齐
      logger.debug('本地封面缓存文件读失败，退回实时读图', {
        name: entry.name,
        error: (e as { message?: string })?.message,
      });
      stats.misses += 1;
      return null;
    }
  },

  /**
   * 写字节并按上限淘汰。永不抛——写不进去就本次不落盘，实时读图那条路已经给出地址了。
   */
  async write(rootId: string, cacheKey: string, bytes: Uint8Array): Promise<void> {
    if (!isFsAvailable() || !rootId || !cacheKey || bytes.byteLength === 0) return;
    await ensureScanned();
    if (!dirReady) {
      try {
        await ensureDir(LOCAL_POSTER_DISK_DIR);
        dirReady = true;
      } catch (e) {
        logger.debug('本地封面缓存目录创建失败，本轮不再尝试落盘', {
          error: (e as { message?: string })?.message,
        });
        return;
      }
    }
    const previous = entries.get(cacheKey);
    const name = buildName(rootId, cacheKey, bytes.byteLength, Date.now());
    try {
      await writeBase64(`${LOCAL_POSTER_DISK_DIR}/${name}`, bytesToBase64(bytes));
    } catch (e) {
      stats.writeFailures += 1;
      const message = (e as { code?: string; message?: string })?.message ?? String(e);
      if (/quota|space|ENOSPC/i.test(message)) {
        if (!quotaWarned) {
          quotaWarned = true;
          logger.warn('存储空间不足，本地封面不再落盘（界面仍走实时读图）', { error: message });
        }
      } else {
        logger.debug('本地封面落盘失败，本次只留在内存', { name, error: message });
      }
      return;
    }
    if (previous && previous.name !== name) {
      forget(previous.name);
      // 旧那条（尺寸或时间变了）没用了，顺手删；删失败留着下次扫盘收
      try {
        await deleteFile(`${LOCAL_POSTER_DISK_DIR}/${previous.name}`);
      } catch (e) {
        logger.debug('覆盖封面缓存后清理旧文件失败', { name: previous.name, error: (e as { message?: string })?.message });
      }
    }
    const at = Date.now();
    entries.set(cacheKey, { name, bytes: bytes.byteLength, writtenAt: at });
    usedAt.set(name, at);
    stats.writes += 1;
    await enforceCaps();
  },

  /**
   * 根被移除时清掉它名下那些缓存文件（返回删掉的条数）。
   *
   * 认文件名里的根哈希：跨根撞哈希的代价是「顺手删了别的根的缓存」，下次重读即可，
   * 比留一批永远命中不到的孤儿文件好。
   */
  async purgeRoot(rootId: string): Promise<number> {
    if (!isFsAvailable() || !rootId) return 0;
    await ensureScanned();
    const hash = rootHashOf(rootId);
    const doomed = [...entries.entries()].filter(([, entry]) => entry.name.startsWith(`p${hash}-`));
    let removed = 0;
    for (const [cacheKey, entry] of doomed) {
      try {
        await deleteFile(`${LOCAL_POSTER_DISK_DIR}/${entry.name}`);
        removed += 1;
      } catch (e) {
        logger.debug('移除根时删除封面缓存失败', { name: entry.name, error: (e as { message?: string })?.message });
      }
      entries.delete(cacheKey);
      usedAt.delete(entry.name);
    }
    return removed;
  },

  /** 清空整层（设置页「清理缓存」），返回删掉的条数 */
  async clearAll(): Promise<number> {
    if (!isFsAvailable()) return 0;
    await ensureScanned();
    let removed = 0;
    for (const [cacheKey, entry] of [...entries]) {
      try {
        await deleteFile(`${LOCAL_POSTER_DISK_DIR}/${entry.name}`);
        removed += 1;
      } catch (e) {
        logger.debug('清理封面缓存时删除失败', { name: entry.name, error: (e as { message?: string })?.message });
      }
      entries.delete(cacheKey);
      usedAt.delete(entry.name);
    }
    scanned = null;
    return removed;
  },

  /** 当前盘上账（条数 / 字节 / 会话内计数） */
  stats(): typeof stats & { files: number; bytes: number } {
    return { ...stats, files: entries.size, bytes: totalBytes() };
  },

  /** 测试用：丢掉会话内的清单与计数，下一用例重新扫盘 */
  __reset(): void {
    entries.clear();
    usedAt.clear();
    scanned = null;
    dirReady = false;
    quotaWarned = false;
    stats = { hits: 0, misses: 0, writes: 0, writeFailures: 0, evictions: 0, vanished: 0 };
  },
};
