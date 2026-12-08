import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getLocalFsProvider } from '@/native/localFs';
import { webLocalFsProvider } from '@/native/localFs.web';
import { LOCAL_SUBTITLE_MAX_BYTES } from '@/shared/constants';
import type { LocalDirectoryHandle } from '@/types';

/**
 * MD-04 批次 B：整文件取字节的两端实现（`readFileBytes` / 原生 `readBytes`）。
 *
 * 与 `localFsReadSample.spec.ts` 对称，但钉死的东西不一样：采样**允许退化**（读不到尾就只比头），
 * 字幕内容不允许——截断一半的 SRT 会解出半截 cue 并照样显示，比挂载失败更难解释。所以这批只验三件事：
 * - **超限必拒**，且拒绝要发生在字节进内存之前（预检 / 原生多读 1 字节判定 / 长度复核三道都在）；
 * - **空文件与读不到是两回事**：0 字节回长度 0 的字节，桥形态不对要抛，不能都当成"读到了空"；
 * - 错误前缀不被改写：`E_PERMISSION_REQUIRED` / `E_ROOT_UNAVAILABLE` / `E_TOO_LARGE` 三档
 *   由服务层分流成不同文案，桥层一旦把它们合并，界面就只能说一句「字幕加载失败」。
 */

const env = vi.hoisted(() => ({
  native: true,
  registered: true,
  payload: null as Record<string, unknown> | null,
  error: null as Error | null,
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/shared/platform', () => ({ isNative: () => env.native }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => env.registered },
  registerPlugin: () => ({
    readBytes: (options: Record<string, unknown>) => {
      env.calls.push(options);
      if (env.error) return Promise.reject(env.error);
      return Promise.resolve(env.payload ?? {});
    },
  }),
}));

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function sequence(length: number, start = 0): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (start + i) % 251;
  return out;
}

describe('localFs 原生半：readFileBytes', () => {
  beforeEach(() => {
    env.native = true;
    env.registered = true;
    env.payload = null;
    env.error = null;
    env.calls = [];
  });

  it('base64 还原成完整字节，桥参数带的是索引里的定位信息与上限', async () => {
    env.payload = { data: b64(sequence(6)), size: 6 };
    const provider = await getLocalFsProvider();
    const bytes = await provider.readFileBytes(
      { uri: 'content://tree/primary:Movies' },
      { documentId: 'primary:Movies/a.srt', relativePath: 'a.srt', size: 6 },
    );
    expect(Array.from(bytes)).toEqual(Array.from(sequence(6)));
    expect(env.calls[0]).toMatchObject({
      uri: 'content://tree/primary:Movies',
      documentId: 'primary:Movies/a.srt',
      relativePath: 'a.srt',
      size: 6,
      maxBytes: LOCAL_SUBTITLE_MAX_BYTES,
    });
  });

  it('maxBytes 可以显式收窄（手动选择器要更小的闸门时不必改常量）', async () => {
    env.payload = { data: b64(sequence(4)), size: 4 };
    const provider = await getLocalFsProvider();
    await provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: null, relativePath: 'a.srt' }, { maxBytes: 4 });
    expect(env.calls[0]).toMatchObject({ documentId: null, size: null, maxBytes: 4 });
  });

  it('索引里已知超限就挡下：一次桥都不调（省一次注定失败的 base64 往返）', async () => {
    const provider = await getLocalFsProvider();
    await expect(
      provider.readFileBytes(
        { uri: 'content://tree/x' },
        { documentId: 'd', relativePath: 'a.srt', size: LOCAL_SUBTITLE_MAX_BYTES + 1 },
      ),
    ).rejects.toThrow(`E_TOO_LARGE:${LOCAL_SUBTITLE_MAX_BYTES + 1}`);
    expect(env.calls).toHaveLength(0);
  });

  it('桥回来的字节超过上限也拒（stat 会过期，不能信传进去的那个 size）', async () => {
    env.payload = { data: b64(sequence(10)), size: 10 };
    const provider = await getLocalFsProvider();
    await expect(
      provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.srt', size: 4 }, { maxBytes: 6 }),
    ).rejects.toThrow('E_TOO_LARGE:10');
  });

  it('0 字节回长度 0 的字节；声明非 0 却没有载荷算「读不到」，两者不互相冒充', async () => {
    const provider = await getLocalFsProvider();
    env.payload = { data: null, size: 0 };
    expect(await provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.srt', size: 0 })).toHaveLength(0);

    env.payload = { data: null, size: null };
    expect(await provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'b.srt' })).toHaveLength(0);

    env.payload = { data: null, size: 5_000 };
    await expect(
      provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'c.srt', size: 5_000 }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:empty_bridge_payload');
  });

  it('桥未编入 APK 按「要重新授权」抛，不静默回空字节（空字节会被上层读成「这是个空字幕」）', async () => {
    env.registered = false;
    const provider = await getLocalFsProvider();
    await expect(
      provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.srt' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:native_bridge_missing');
  });

  it('原生按错误码 reject 时原文透传，桥层不改写分档', async () => {
    env.error = new Error('E_ROOT_UNAVAILABLE：没有打开这个文件');
    const provider = await getLocalFsProvider();
    await expect(
      provider.readFileBytes({ uri: 'content://tree/x' }, { documentId: 'd', relativePath: 'a.srt' }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE');
  });
});

/* ---------- Web 半 ---------- */

interface FakeFile {
  name: string;
  bytes: Uint8Array | null;
  /** 声明一个与实际不符的 size，模拟 stat 过期 */
  declaredSize?: number;
  throws?: string;
  noGetFile?: boolean;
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
        if (file.noGetFile) return { name: file.name };
        if (file.throws) throw domError(file.throws);
        const bytes = file.bytes ?? new Uint8Array(0);
        return {
          name: file.name,
          size: file.declaredSize ?? bytes.length,
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        };
      },
    };
  };
  return handle;
}

function target(files: FakeFile[], opts: { descendable?: boolean } = {}) {
  return { uri: 'local-fs:Movies#1', handle: webHandle(files, opts) };
}

describe('localFs.web：readFileBytes', () => {
  it('整份读回，不做头尾切片', async () => {
    const bytes = sequence(3_000);
    const out = await webLocalFsProvider.readFileBytes(
      target([{ name: 'a.srt', bytes }]),
      { documentId: 'a.srt', relativePath: 'a.srt', size: bytes.length },
    );
    expect(Array.from(out)).toEqual(Array.from(bytes));
  });

  it('声明 size 撒谎（实际更大）时按实际长度拒：读回来的字节数才是当下的实况', async () => {
    await expect(
      webLocalFsProvider.readFileBytes(
        target([{ name: 'a.srt', bytes: sequence(10), declaredSize: 4 }]),
        { documentId: 'a.srt', relativePath: 'a.srt', size: 4 },
        { maxBytes: 6 },
      ),
    ).rejects.toThrow('E_TOO_LARGE:10');
  });

  it('空文件回长度 0 的字节，不当成读失败', async () => {
    const out = await webLocalFsProvider.readFileBytes(
      target([{ name: 'a.srt', bytes: new Uint8Array(0) }]),
      { documentId: 'a.srt', relativePath: 'a.srt', size: 0 },
    );
    expect(out).toHaveLength(0);
  });

  it('没有句柄是授权问题，父目录到不了是可用性问题，两档不互相冒充', async () => {
    await expect(
      webLocalFsProvider.readFileBytes({ uri: 'local-fs:x' }, { documentId: null, relativePath: 'a.srt' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_invalid');

    await expect(
      webLocalFsProvider.readFileBytes(
        target([{ name: 'a.srt', bytes: sequence(8) }]),
        { documentId: 'sub/a.srt', relativePath: 'sub/a.srt' },
      ),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:NotFoundError');
  });

  it('句柄不会读文件（桩对象 / 残缺旧记录）归不可用：重新授权治不好它', async () => {
    const notDescendable = target([{ name: 'a.srt', bytes: sequence(8) }], { descendable: false });
    await expect(
      webLocalFsProvider.readFileBytes(notDescendable, { documentId: null, relativePath: 'a.srt' }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:handle_not_readable');

    await expect(
      webLocalFsProvider.readFileBytes(
        target([{ name: 'a.srt', bytes: sequence(8), noGetFile: true }]),
        { documentId: 'a.srt', relativePath: 'a.srt' },
      ),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:handle_not_readable');
  });

  it('浏览器说 NotAllowedError 才翻成「要重新授权」', async () => {
    await expect(
      webLocalFsProvider.readFileBytes(
        target([{ name: 'a.srt', bytes: sequence(8), throws: 'NotAllowedError' }]),
        { documentId: 'a.srt', relativePath: 'a.srt' },
      ),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:NotAllowedError');
  });

  it('索引里已知超限直接拒，不去碰句柄（省下必然失败的整份读）', async () => {
    await expect(
      webLocalFsProvider.readFileBytes(
        target([{ name: 'a.srt', bytes: sequence(8) }]),
        { documentId: 'a.srt', relativePath: 'a.srt', size: LOCAL_SUBTITLE_MAX_BYTES + 1 },
      ),
    ).rejects.toThrow(`E_TOO_LARGE:${LOCAL_SUBTITLE_MAX_BYTES + 1}`);
  });
});
