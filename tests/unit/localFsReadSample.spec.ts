import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCAL_SCAN_SAMPLE_HEAD_BYTES, LOCAL_SCAN_SAMPLE_TAIL_BYTES } from '@/shared/constants';
import { getLocalFsProvider } from '@/native/localFs';
import { webLocalFsProvider } from '@/native/localFs.web';
import { hasDigest, sha256HexOfBytes } from '@/shared/digest';
import type { LocalDirectoryHandle } from '@/types';

/**
 * IM-03 批次 B：采样取字节能力（两端）+ 摘要口径。
 *
 * 这批要钉死的不是「能不能读到字节」，而是**两端的读法必须逐字一致**：指纹一旦因为
 * head/tail 的取法不同而算出两个值，IM-03 的改名配对就会把每次扫描都看成「内容变了」，
 * 表现为「明明没动过的片子一直在涨 revision」。所以：
 * - 原生半验 base64 → 字节的还原与「桥回来的 size 才算数」；
 * - Web 半验切片区间（头覆盖到尾时不重复读、尾不越过头）；
 * - 摘要半验「null 段跳过」这条拼法口径。
 */

const env = vi.hoisted(() => ({
  native: true,
  registered: true,
  sample: null as Record<string, unknown> | null,
  error: null as Error | null,
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/shared/platform', () => ({ isNative: () => env.native }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => env.registered },
  registerPlugin: () => ({
    readSample: (options: Record<string, unknown>) => {
      env.calls.push(options);
      if (env.error) return Promise.reject(env.error);
      return Promise.resolve(env.sample ?? {});
    },
  }),
}));

/** 真实 base64：用 node 编，免得测试自己写一遍解码再把 bug 抄进断言 */
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function sequence(length: number, start = 0): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (start + i) % 251;
  return out;
}

describe('localFs 原生半：readSample', () => {
  beforeEach(() => {
    env.native = true;
    env.registered = true;
    env.sample = null;
    env.error = null;
    env.calls = [];
  });

  it('base64 头尾还原成字节，缺的段仍是 null 而不是空数组', async () => {
    env.sample = { head: b64(sequence(4)), tail: null, size: 9_999 };
    const provider = await getLocalFsProvider();
    const sample = await provider.readSample(
      { uri: 'content://tree/primary:Movies' },
      { documentId: 'primary:Movies/a.mp4', relativePath: 'a.mp4', size: 9_999 },
    );
    expect(Array.from(sample.head ?? [])).toEqual(Array.from(sequence(4)));
    expect(sample.tail).toBeNull();
    expect(sample.size).toBe(9_999);
  });

  it('默认取数量取自常量，显式给 0 表示「只要头」不会被常量盖掉', async () => {
    const provider = await getLocalFsProvider();
    await provider.readSample({ uri: 'content://tree/x' }, { documentId: null, relativePath: 'a/b.mkv' });
    expect(env.calls[0]).toMatchObject({
      uri: 'content://tree/x',
      documentId: null,
      relativePath: 'a/b.mkv',
      size: null,
      headBytes: LOCAL_SCAN_SAMPLE_HEAD_BYTES,
      tailBytes: LOCAL_SCAN_SAMPLE_TAIL_BYTES,
    });

    env.calls = [];
    await provider.readSample(
      { uri: 'content://tree/x' },
      { documentId: 'd', relativePath: 'a.mkv', size: 10 },
      { headBytes: 8, tailBytes: 0 },
    );
    expect(env.calls[0]).toMatchObject({ documentId: 'd', size: 10, headBytes: 8, tailBytes: 0 });
  });

  it('桥回来的 size 才算数：非有限值归 null，不信传进去的那个', async () => {
    env.sample = { head: b64(sequence(2)), tail: null, size: Number.NaN };
    const provider = await getLocalFsProvider();
    const sample = await provider.readSample(
      { uri: 'content://tree/x' },
      { documentId: 'd', relativePath: 'a.mkv', size: 12_345 },
    );
    expect(sample.size).toBeNull();
  });

  it('桥未编入 APK / 探测本身炸掉，都按「要重新授权」抛，不静默回空采样', async () => {
    env.registered = false;
    const provider = await getLocalFsProvider();
    await expect(
      provider.readSample({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.mkv' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:native_bridge_missing');
  });

  it('原生按错误码 reject：原文透传给服务层归一，桥层不改写', async () => {
    env.error = new Error('E_ROOT_UNAVAILABLE：没有打开这个文件');
    const provider = await getLocalFsProvider();
    await expect(
      provider.readSample({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.mkv' }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE');
  });
});

/* ---------- Web 半：File System Access 的切片 ---------- */

interface FakeFile {
  name: string;
  bytes: Uint8Array | null;
  /** 不给 size 模拟 provider 少给元数据 */
  hideSize?: boolean;
  /** 不给 slice/arrayBuffer 模拟桩对象与旧句柄 */
  notReadable?: boolean;
  throws?: string;
}

function domError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

function webHandle(files: FakeFile[], opts: { descendable?: boolean } = {}): LocalDirectoryHandle {
  const handle: LocalDirectoryHandle = { name: 'Movies', queryPermission: async () => 'granted' };
  if (opts.descendable === false) return handle;
  handle.getDirectoryHandle = async () => {
    throw domError('NotFoundError');
  };
  handle.getFileHandle = async (name: string) => {
    const file = files.find((f) => f.name === name);
    if (!file) throw domError('NotFoundError');
    return {
      name: file.name,
      getFile: async () => {
        if (file.throws) throw domError(file.throws);
        const bytes = file.bytes ?? new Uint8Array(0);
        const meta: Record<string, unknown> = { name: file.name };
        if (!file.hideSize) meta.size = bytes.length;
        if (!file.notReadable) {
          meta.slice = (from?: number, to?: number) => {
            const part = bytes.subarray(from ?? 0, to ?? bytes.length);
            return {
              size: part.length,
              arrayBuffer: async () =>
                part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength) as ArrayBuffer,
            };
          };
          meta.arrayBuffer = async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        }
        return meta;
      },
    };
  };
  return handle;
}

function target(files: FakeFile[], opts: { descendable?: boolean } = {}) {
  return { uri: 'local-fs:Movies#1', handle: webHandle(files, opts) };
}

describe('localFs.web：readSample 切片', () => {
  it('大文件：头取满 headBytes，尾取末 tailBytes，两段不重叠', async () => {
    const bytes = sequence(10_000);
    const sample = await webLocalFsProvider.readSample(
      target([{ name: 'a.mp4', bytes }]),
      { documentId: 'a.mp4', relativePath: 'a.mp4', size: bytes.length },
      { headBytes: 100, tailBytes: 100 },
    );
    expect(Array.from(sample.head ?? [])).toEqual(Array.from(bytes.subarray(0, 100)));
    expect(Array.from(sample.tail ?? [])).toEqual(Array.from(bytes.subarray(9_900, 10_000)));
    expect(sample.size).toBe(10_000);
  });

  it('比头还短的文件：整份都在 head 里，tail 为 null（不去重复读一遍）', async () => {
    const bytes = sequence(50);
    const sample = await webLocalFsProvider.readSample(
      target([{ name: 'a.mp4', bytes }]),
      { documentId: 'a.mp4', relativePath: 'a.mp4', size: bytes.length },
      { headBytes: 100, tailBytes: 100 },
    );
    expect(sample.head?.length).toBe(50);
    expect(sample.tail).toBeNull();
  });

  it('大小未知也要把头读回来（原生同规），尾因为无长度而回 null', async () => {
    const bytes = sequence(500);
    const sample = await webLocalFsProvider.readSample(
      target([{ name: 'a.mp4', bytes, hideSize: true }]),
      { documentId: 'a.mp4', relativePath: 'a.mp4' },
      { headBytes: 100, tailBytes: 100 },
    );
    expect(sample.head?.length).toBe(100);
    expect(sample.tail).toBeNull();
    expect(sample.size).toBeNull();
  });

  it('下钻路径按 relativePath 定位，父目录缺失如实报不可用', async () => {
    await expect(
      webLocalFsProvider.readSample(
        target([{ name: 'a.mp4', bytes: sequence(300) }]),
        { documentId: 'sub/a.mp4', relativePath: 'sub/a.mp4' },
        { headBytes: 10, tailBytes: 0 },
      ),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:NotFoundError');
  });

  it('句柄失效、目录没了、授权掉了，三种错误码不互相冒充', async () => {
    await expect(
      webLocalFsProvider.readSample({ uri: 'local-fs:x' }, { documentId: null, relativePath: 'a.mp4' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_invalid');

    // 句柄不会读文件（桩对象 / 旧记录里的残缺句柄）不是「授权掉了」，重新授权也治不好，
    // 所以和 notReadable 一样归到不可用那一档。
    const notDescendable = target([{ name: 'a.mp4', bytes: sequence(10) }], { descendable: false });
    await expect(
      webLocalFsProvider.readSample(notDescendable, { documentId: null, relativePath: 'a.mp4' }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:handle_not_readable');

    await expect(
      webLocalFsProvider.readSample(
        target([{ name: 'a.mp4', bytes: sequence(10), throws: 'NotAllowedError' }]),
        { documentId: 'a.mp4', relativePath: 'a.mp4' },
      ),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:NotAllowedError');

    await expect(
      webLocalFsProvider.readSample(
        target([{ name: 'a.mp4', bytes: sequence(10), notReadable: true }]),
        { documentId: 'a.mp4', relativePath: 'a.mp4' },
      ),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:handle_not_readable');
  });
});

/* ---------- 摘要口径 ---------- */

describe('sha256HexOfBytes', () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  beforeEach(() => {
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
  });

  it('当前测试环境有 Web Crypto（没有的话下面的口径断言全是空跑）', () => {
    expect(hasDigest()).toBe(true);
  });

  it('与 node 的 SHA-256 逐字节一致，字节段与字符串段按同一顺序拼接', async () => {
    const head = sequence(64);
    const tail = sequence(32, 7);
    const expected = createHash('sha256')
      .update(head)
      .update(tail)
      .update(Buffer.from('12345', 'utf8'))
      .digest('hex');
    await expect(sha256HexOfBytes([head, tail, '12345'])).resolves.toBe(expected);
  });

  it('null / 空段跳过：缺尾文件与「尾部是零字节」算出同一个指纹', async () => {
    const head = sequence(16);
    const withNull = await sha256HexOfBytes([head, null, undefined, new Uint8Array(0), '9']);
    const without = await sha256HexOfBytes([head, '9']);
    expect(withNull).toBe(without);
    expect(withNull).toBe(createHash('sha256').update(Buffer.concat([Buffer.from(head), Buffer.from('9', 'utf8')])).digest('hex'));
  });

  it('没有 Web Crypto 时抛 E_INVALID_STATE，并由 hasDigest 提前问出来', async () => {
    Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true, writable: true });
    expect(hasDigest()).toBe(false);
    await expect(sha256HexOfBytes([sequence(4)])).rejects.toMatchObject({ code: 'E_INVALID_STATE' });
  });
});
