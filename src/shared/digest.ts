/**
 * 字节摘要（IM-03 / 决策 W2 的采样指纹）
 *
 * 为什么不复用 `services/backupEncryption.ts` 里的 `sha256Hex`：那个入参是字符串、语义属于
 * 备份链路，而算指纹的是「本地文件采样」——让扫描服务或 `@/native` 为了算个 hash 去依赖备份
 * 加密，等于把两条无关的链路焊在一起。放 `shared` 是因为它是这条链路里唯一谁都能用、
 * 谁都不依赖的底层。
 *
 * 只有 `crypto.subtle` 一条路，与仓内既有口径一致（`backupEncryption.subtle()` 在没有
 * Web Crypto 时同样直接抛 `E_INVALID_STATE`，不做纯 JS 兜底）。非安全上下文确实没有 subtle，
 * 所以这里额外给一个 {@link hasDigest} 让调用方**先问再算**：`localScanService` 据此把整轮
 * 退化成只按 stat 判定并计 `stats.hashSkipped`，而不是对着 200 个文件重复抛同一个异常，
 * 更不是假装算过。
 */
import { AppError } from '@/shared/errors';

/** 摘要的一段：字节原样参与，字符串按 UTF-8 参与（`size` 就是这么进摘要的），null 段跳过 */
export type DigestChunk = Uint8Array | string | null | undefined;

/** 当前环境能不能算摘要。false 时 `sha256HexOfBytes` 必定抛，调用方应先问 */
export function hasDigest(): boolean {
  return typeof globalThis.crypto?.subtle?.digest === 'function';
}

/**
 * 多段拼接后取 SHA-256，返回小写十六进制。
 *
 * WebCrypto 没有增量摘要，所以必须真拷一份连续缓冲：采样最多 head+tail（默认 512KB），
 * 单轮上限 `LOCAL_SCAN_HASH_BUDGET_PER_RUN` 次，代价被这两道闸一起钉住，不会铺满整库。
 *
 * 「null 段跳过」是口径的一部分，不是容错便利：两端拼法必须逐字一致，否则同一份内容算出
 * 两个指纹，改名配对就会把每次跨端扫描都看成「内容变了」。拼法见
 * `src/services/localFingerprint.ts`。
 */
export async function sha256HexOfBytes(chunks: DigestChunk[]): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new AppError('E_INVALID_STATE', '当前环境不支持计算指纹（缺少 Web Crypto）');
  }
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const chunk of chunks) {
    if (chunk == null) continue;
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    if (bytes.length === 0) continue;
    parts.push(bytes);
    total += bytes.length;
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    buffer.set(part, offset);
    offset += part.length;
  }
  const digest = await subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
