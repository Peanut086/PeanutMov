/**
 * 字幕编码的按需校验（IM-04 批次 E）
 *
 * 扫描期刻意不碰这一步（批次 B 定的口径）：校验要读文件字节，一条根几千条字幕就是
 * 几千次桥往返，塞进扫描会把「清点目录」拖成「读完全库」。这里把它做成报告页上的
 * **手动动作**——按钮点了才读，一次读多少有条数上限，没读完的如实报「还有 N 条没校验」，
 * 再点一次接着读（已判过的走缓存，不重复读）。
 *
 * 结果只进会话内存，不落 IndexedDB：键带 `fileId + revision`（W7 `localFileCacheKey`
 * 契约），扫描重跑发现内容变了键自然失效，不需要失效逻辑；重读的代价只是每条几十毫秒。
 *
 * 四档结论（界面逐档说话，不混成一句「有问题」）：
 * - `ok`：严格解码命中且露出结构锚点，`charset` 是结论；
 * - `uncertain`：解得动但认不出（`confident: false`），`charset` 只是兜底档不是结论；
 * - `too_large`：超过 `LOCAL_SUBTITLE_MAX_BYTES` 被桥层拒了，**没读**；
 * - `read_failed`：授权失效 / 根到不了 / 其他读取失败，同样**没读**。
 * 「没读」的两档绝不伪装成「判过了」——这正是四档分开列的理由。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { decodeSubtitleBytes, subtitleFormatOfName, type SubtitleCharset } from '@/player/subtitleCodec';
import { getLocalFsProvider } from '@/native/localFs';
import { availabilityOf, localFileCacheKey, revisionOf } from '@/services/localFingerprint';
import { localRootService } from '@/services/localRootService';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { LOCAL_SUBTITLE_MAX_BYTES, LOCAL_SUBTITLE_PROBE_LIMIT } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

export type LocalSubtitleProbeOutcome = 'ok' | 'uncertain' | 'too_large' | 'read_failed';

export interface LocalSubtitleProbeResult {
  fileId: string;
  rootId: string;
  relativePath: string;
  name: string;
  revision: number;
  size: number | null;
  outcome: LocalSubtitleProbeOutcome;
  /** `ok` 时是结论；`uncertain` 时只是兜底档；两档「没读」的恒为 null */
  charset: SubtitleCharset | null;
  confident: boolean;
  probedAt: number;
}

export interface LocalSubtitleProbeState {
  /** 本根已判出的条目（按路径序）；只含当前 revision 的结论 */
  results: LocalSubtitleProbeResult[];
  /** 索引里可探测的字幕总数 */
  total: number;
  /** 还没校验的条数（本次上限截断的部分） */
  remaining: number;
}

/** 会话内缓存：rootId → (localFileCacheKey → 结论)。revision 变了键就对不上，见 reconcile */
const registry = new Map<string, Map<string, LocalSubtitleProbeResult>>();

function keyOf(entry: LocalFileEntry): string {
  return localFileCacheKey(entry.id, revisionOf(entry));
}

/**
 * 根里「可校验」的字幕条目：文本字幕、索引认为可用。
 * `.sub`（VobSub 位图）不进——它没有文本编码可判，读出来只会是一句误导性的「认不出」
 * （决策 U6 的口径在扫描与挂载两处都是这个）。
 */
async function subtitleEntriesOf(rootId: string): Promise<LocalFileEntry[]> {
  const out: LocalFileEntry[] = [];
  await localFileRepo.scanEntries(rootId, (batch) => {
    for (const entry of batch) {
      if (entry.kind !== 'subtitle') continue;
      if (availabilityOf(entry) !== 'available') continue;
      const format = subtitleFormatOfName(entry.name);
      if (!format || format === 'sub') continue;
      out.push(entry);
    }
  });
  out.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return out;
}

/** 读一条字幕并归类。刻意不抛：单条失败是结论的一档，不该打断整轮校验 */
async function probeOne(root: LocalRootRecord, entry: LocalFileEntry): Promise<LocalSubtitleProbeResult> {
  const base = {
    fileId: entry.id,
    rootId: entry.rootId,
    relativePath: entry.relativePath,
    name: entry.name,
    revision: revisionOf(entry),
    size: entry.size ?? null,
  };
  try {
    const provider = await getLocalFsProvider();
    const bytes = await provider.readFileBytes(
      { uri: root.uri, handle: root.handle ?? null },
      { documentId: entry.documentId ?? null, relativePath: entry.relativePath, size: entry.size },
      { maxBytes: LOCAL_SUBTITLE_MAX_BYTES },
    );
    const decoded = decodeSubtitleBytes(bytes);
    return {
      ...base,
      outcome: decoded.confident ? 'ok' : 'uncertain',
      charset: decoded.charset,
      confident: decoded.confident,
      probedAt: Date.now(),
    };
  } catch (e) {
    const detail = String((e as { message?: string })?.message ?? e ?? '');
    // debug 而非 warn：失败原文已经是结论里的一档交给界面说话了，再进告警面就是同一件事报两遍（P3-9 口径）
    logger.debug('字幕编码校验读取失败', { file: entry.relativePath, detail });
    return {
      ...base,
      outcome: detail.startsWith('E_TOO_LARGE:') ? 'too_large' : 'read_failed',
      charset: null,
      confident: false,
      probedAt: Date.now(),
    };
  }
}

/**
 * 校验一个根的字幕编码：先把索引里的字幕清点一遍，再只读「还没结论」的那些。
 *
 * 每次点击最多读 `limit` 条（默认 `LOCAL_SUBTITLE_PROBE_LIMIT`），读完交回余量；
 * 结论按 `localFileCacheKey` 记在会话里，内容没变的文件重复点击不再读第二遍。
 * 开头先做一次 reconcile：扫描重跑后 revision 变了或文件没了的旧结论直接丢弃，
 * 界面上留一条「对不上当前索引」的旧结论比没有结论更误导。
 */
export async function probeRootSubtitles(
  rootId: string,
  options?: { limit?: number; onProgress?: (done: number, total: number) => void },
): Promise<LocalSubtitleProbeState> {
  const limit = Math.max(1, options?.limit ?? LOCAL_SUBTITLE_PROBE_LIMIT);
  const root = await localRootService.get(rootId);
  if (!root) throw new AppError('E_ROOT_UNAVAILABLE', '这个本地目录已移除，无法校验字幕编码');

  const entries = await subtitleEntriesOf(rootId);
  let reg = registry.get(rootId);
  if (!reg) {
    reg = new Map();
    registry.set(rootId, reg);
  }
  const currentKeys = new Set(entries.map((entry) => keyOf(entry)));
  for (const key of [...reg.keys()]) {
    if (!currentKeys.has(key)) reg.delete(key);
  }

  const todo = entries.filter((entry) => !reg.has(keyOf(entry))).slice(0, limit);
  let done = 0;
  for (const entry of todo) {
    reg.set(keyOf(entry), await probeOne(root, entry));
    done += 1;
    options?.onProgress?.(done, todo.length);
  }

  const results = [...reg.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { results, total: entries.length, remaining: entries.length - results.length };
}

/** 测试用：清掉会话缓存（口径同仓内其它 `__reset*`） */
export function __resetLocalSubtitleProbeCache(): void {
  registry.clear();
}
