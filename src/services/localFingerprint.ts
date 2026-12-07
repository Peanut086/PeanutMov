/**
 * 本地文件指纹与缓存键（IM-03 / 决策 W2、W5、W7）
 *
 * 这个模块只做「拼法」和「读侧归一」，不做取字节、不碰 IndexedDB：
 * 拼法必须单点，否则同一份内容在扫描侧和配对侧各算一遍会得出两个值——
 * 表现是「改个名就把整季的历史观看进度当成新片」。同理，切片规则（头/尾各取多少、
 * 什么时候不重叠）在 `@/native/localFs` 两端各自实现，这里只负责把它们给的字节按
 * **head → tail → size 十进制** 的顺序喂给摘要，两端因此才能互认。
 *
 * `size` 进摘要不是冗余：头尾都取满的两个不同长度文件，光看 512KB 采样可能是同一份内容，
 * 长度一格就把这种巧合排掉了；而 size 本来就在 `localFiles` 里，不要额外代价。
 */
import { hasDigest, sha256HexOfBytes } from '@/shared/digest';
import type { LocalFileAvailability, LocalFileEntry, LocalFileHashTier, LocalFileSample } from '@/types';

/**
 * 采样指纹。算不了就回 null（而不是抛）：
 * - 非安全上下文没有 Web Crypto → 整轮退化成只按 stat 判定（决策 W2 的退化路径）；
 * - 头尾都没读回来（provider 打不开这个文件）→ 没有证据，不能拿「空摘要」冒充指纹，
 *   否则所有读不到的文件共享同一个 hash，配对会把它们看成同一份内容。
 */
export async function hashLocalSample(sample: LocalFileSample): Promise<string | null> {
  if (!hasDigest()) return null;
  if (!sample.head?.length && !sample.tail?.length) return null;
  return sha256HexOfBytes([sample.head, sample.tail, sample.size == null ? null : String(sample.size)]);
}

/**
 * 本地文件的内容缓存键（决策 W7 只定契约，接入在 MD-03 / MD-04）。
 *
 * `fileId/revision` 两段各有职责：`fileId` 只随内容走不随路径走（决策 V2），所以改名/移动
 * 不会让缓存失效；`revision` 只在内容真变时 +1（决策 W5），所以续播帧快照、抽帧缩略图、
 * 字幕转码产物都能靠它判「这份内容还是那份内容」。刻意不含 `relativePath`：
 * 把路径编进键就等于把「用户整理了目录」当成「内容变了」。
 */
export function localFileCacheKey(fileId: string, revision: number): string {
  return `local:${fileId}:r${Math.max(0, Math.trunc(revision || 0))}`;
}

/* ---------- 读侧归一 ---------- */

/**
 * 这四个字段都是 IM-03 之后才加的，v10 存量记录里根本没有（决策 W1 不回填）。
 * 所以「读到 undefined」是常态而不是异常，归一必须只有一个地方做——散在各处 `??` 的话，
 * 漏掉一处就是把「没核算过」当成「可用」或「revision 0」。
 */

/** 可用性；缺省按 `available` 读——新扫到的条目本就没理由被标成缺失 */
export function availabilityOf(entry: Pick<LocalFileEntry, 'availability'>): LocalFileAvailability {
  return entry.availability ?? 'available';
}

/**
 * 内容代次。口径见 `LocalFileEntry.revision`：**首次入库 = 1，老行缺这格也按 1 读**。
 *
 * 不用 0 起算，是为了把「0」空出来当「没这格」的显式值——缓存键里出现
 * `local:xxx:r0` 就说明某处漏走了归一，比和合法代次混在一起好查。
 */
export function revisionOf(entry: Pick<LocalFileEntry, 'revision'>): number {
  const value = entry.revision;
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : 1;
}

/** 指纹档位；缺省 `none` = 这一条还没算过采样摘要 */
export function hashTierOf(entry: Pick<LocalFileEntry, 'hashTier'>): LocalFileHashTier {
  return entry.hashTier ?? 'none';
}

/** 有没有可用的指纹（`full` 档留接口不接默认路径，这里一并按「有摘要」算） */
export function hasContentHash(entry: Pick<LocalFileEntry, 'contentHash'>): boolean {
  return typeof entry.contentHash === 'string' && entry.contentHash.length > 0;
}
