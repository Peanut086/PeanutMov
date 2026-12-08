/**
 * 目录级 NFO 的读取与解码（MD-02 批次 A）
 *
 * 职责边界：`localMetadata.ts` 已经是**纯解析层**（给字符串，出结构化元数据），它不碰网络也不碰桥。
 * 从 IndexedDB 里的一条 `.nfo` 记录走到那个字符串，中间有三件事一直没人在做——
 * 该不该读、怎么读回字节、字节是什么编码。本文件只做这三件事，不含任何库写入与调度。
 *
 * 为什么必须单独有这一层，而不是让 `localMetadataService` 直接调桥：真机上这两类失败混在
 * 一起时表现完全相同（年代没填上），但处置方式相反（一个是「这份 nfo 确实没写年份」，
 * 一个是「编码没认出来，得改解码器」）。分开发音，日志才分得开。
 *
 * 三条硬口径：
 *
 * 1. **不猜编码，认不出就明说**。顺序是 BOM → UTF-8 严格校验 → GB18030 兜底。
 *    国内片源的 `.nfo` 大量是 GBK/GB18030 存的（Windows 上 Kodi 默认跟随系统区域设置），
 *    按 UTF-8 硬解会得到 `骞冲嚕涓栫晫` 这类合法但全错的字符串——它会**顺利写进库**并在
 *    片库里念出来，比读不到更难发现。所以 UTF-8 用 `fatal: true`，解不动才转 GB18030，
 *    两者都不行就返回 `unreadable`（宁可这一格空着）。
 * 2. **「没有元数据」必须是有资格的结论**。只有确定把整份文件读回来了（体积已知且字节数够），
 *    解析失败才是权威结论 `absent`；体积未知或只读到前缀时，失败可能只是截断，
 *    退回 `unreadable`。区别对待是因为 `absent` 允许服务层清掉旧的元数据行，
 *    `unreadable` 只允许保留——把「这次没读到」执行成「这份 nfo 被删了」就是无中生有的删数据。
 * 3. **一次调用最多一个桥请求**，且预算由调用方记账（决策 V2 的独立 200 次/轮）。
 *    本层看见的是单文件，看不见轮，所以只负责「按 `MAX_NFO_BYTES` 截断请求」，不判断额度。
 */
import { MAX_NFO_BYTES, parseLocalNfo, shouldReadNfo } from '@/sources/mapping/localMetadata';
import type { LocalShowMeta } from '@/sources/mapping/localMetadata';
import type { LocalFsProvider, LocalRootTarget } from '@/native/localFs';
import type { LocalFileSample, LocalSampleFile } from '@/types';

/** 读回来的结论。`absent` 与 `unreadable` 的差别见文件头第 2 条，调用方必须分开处理 */
export type NfoReadOutcome =
  /** 解析成功：`meta` 里的字段仍可能是 null（nfo 里没写就是没写） */
  | { status: 'parsed'; meta: LocalShowMeta; bytesRead: number }
  /** 权威结论：整份文件读回来了，里面没有可用的目录级元数据（可据此清掉旧行） */
  | { status: 'absent'; bytesRead: number }
  /** 这次拿不到结论：桥失败、权限不足、编码不认，或只读到前缀无法判定 */
  | { status: 'unreadable'; reason: NfoUnreadableReason; message?: string };

export type NfoUnreadableReason =
  /** 文件名不是目录级 nfo 候选，或体积超过 `MAX_NFO_BYTES` */
  | 'not_candidate'
  | 'bridge_failed'
  | 'permission_required'
  /** `head` 为 null：桥说这段取不到（与「取回来是空文件」是两回事） */
  | 'no_bytes'
  | 'undecodable'
  /** 解析不出根元素，但只拿到前缀，无法断定是截断还是文件本身没有 */
  | 'truncated';

/* ---------- 解码（纯函数，无桥） ---------- */

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (bytes[i] !== prefix[i]) return false;
  return true;
}

function decodeWith(label: string, bytes: Uint8Array, fatal = false): string | null {
  if (typeof TextDecoder === 'undefined') return null;
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    // fatal 解不动（不是 UTF-8）或该环境没有这个编码标签（RangeError）——都交给调用方降级
    return null;
  }
}

/**
 * 字节 → 文本；认不出编码返回 null（**不返回猜测结果**）。
 *
 * UTF-16 的两个 BOM 也在这里处理：不处理的话 UTF-16 文件会走 GB18030，解出一串
 * 「每个 ASCII 字母后面跟一个空白」的合法乱码，同样会写进库。识别成本是三行，值得。
 *
 * GB18030 也走 `fatal: true`：非 fatal 时它对 `0xFF` 这类字节产出替换字符（合法字符串），
 * 于是「二进制冒充 .nfo」会被判成 `absent`——那是「整份读回、确实没有元数据」的权威结论，
 * 服务层据此删行。真解不动时应当停在 `unreadable`（只保留旧行），所以这里宁缺勿猜。
 */
export function decodeNfoBytes(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return '';
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) return decodeWith('utf-8', bytes.subarray(3));
  if (startsWith(bytes, [0xff, 0xfe])) return decodeWith('utf-16le', bytes.subarray(2));
  if (startsWith(bytes, [0xfe, 0xff])) return decodeWith('utf-16be', bytes.subarray(2));
  const strict = decodeWith('utf-8', bytes, true);
  if (strict !== null) return strict;
  return decodeWith('gb18030', bytes, true);
}

/* ---------- 采样结果 → 字节 ---------- */

/**
 * 只要头，不要尾（`tailBytes: 0`），所以这里不碰 `sample.tail`。
 * 桥在 `head` 取不到时给 null，明确不许用空数组冒充（见 `LocalFileSample` 的注释）。
 */
function headBytesOf(sample: LocalFileSample | null): Uint8Array | null {
  const head = sample?.head ?? null;
  return head && head.length > 0 ? head : null;
}

/** 是否确定读到了整份文件：体积可信，且读回字节数不小于它 */
function isCompleteRead(sizeHint: number | null | undefined, got: number): boolean {
  if (sizeHint === null || sizeHint === undefined) return false;
  return got >= sizeHint;
}

/* ---------- 桥层封装（单次 readSample） ---------- */

/** 桥抛出的错误码归一：口径与 `localScanService.classifyScanError` 一致，只分两类 */
function classifyBridgeError(e: unknown): NfoUnreadableReason {
  const message = String((e as Error)?.message ?? e ?? '');
  return message.includes('E_ROOT_UNAVAILABLE') ? 'permission_required' : 'bridge_failed';
}

function messageOf(e: unknown): string {
  return String((e as Error)?.message ?? e ?? '读取本地 nfo 失败').slice(0, 300);
}

/**
 * 读一条 nfo 并解析。`file` 用 `localFiles` 行原样投影（`documentId` 为 null 时由
 * provider 自己按相对路径寻址，与指纹采样同一口径）。
 *
 * 调用前置条件由本函数自己把关（`shouldReadNfo`）：把闸门放在离桥最近的地方，
 * 才不会有人新加一个调用点就绕过体积上限。返回 `not_candidate` 而不是抛——
 * 「这个文件名不值得读」是正常分支，不是错误。
 */
export async function readLocalNfo(
  provider: LocalFsProvider,
  target: LocalRootTarget,
  file: LocalSampleFile,
): Promise<NfoReadOutcome> {
  const leaf = file.relativePath.slice(file.relativePath.lastIndexOf('/') + 1);
  if (!shouldReadNfo(leaf, file.size ?? 0)) return { status: 'unreadable', reason: 'not_candidate' };

  const knownSize = file.size ?? null;
  const want = knownSize === null ? MAX_NFO_BYTES : Math.min(knownSize, MAX_NFO_BYTES);
  let sample: LocalFileSample;
  try {
    sample = await provider.readSample(target, file, { headBytes: want, tailBytes: 0 });
  } catch (e) {
    return { status: 'unreadable', reason: classifyBridgeError(e), message: messageOf(e) };
  }
  const bytes = headBytesOf(sample);
  if (bytes === null) return { status: 'unreadable', reason: 'no_bytes' };

  const text = decodeNfoBytes(bytes);
  if (text === null) return { status: 'unreadable', reason: 'undecodable' };

  const meta = parseLocalNfo(text);
  if (meta) return { status: 'parsed', meta, bytesRead: bytes.length };
  // 读全了还解不出，才是「这份文件没有目录级元数据」；否则只能算这次没结论
  const complete = isCompleteRead(knownSize ?? sample.size, bytes.length);
  return complete ? { status: 'absent', bytesRead: bytes.length } : { status: 'unreadable', reason: 'truncated' };
}
