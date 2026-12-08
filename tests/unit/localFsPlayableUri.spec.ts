import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getLocalFsProvider } from '@/native/localFs';
import { webLocalFsProvider } from '@/native/localFs.web';

/**
 * PL-01：可播 URI 的两端契约。
 *
 * 只验三件会被真实播放打脸的事：原生必须把 tree uri + documentId 交给同一个桥方法并交回
 * content URI；Web 必须返回 blob URL 与撤销句柄；授权失效的错误不能被改写成「文件不存在」。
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
    resolvePlayableUri: (options: Record<string, unknown>) => {
      env.calls.push(options);
      if (env.error) return Promise.reject(env.error);
      return Promise.resolve(env.payload ?? {});
    },
  }),
}));

describe('localFs 原生半：resolvePlayableUri', () => {
  beforeEach(() => {
    env.native = true;
    env.registered = true;
    env.payload = null;
    env.error = null;
    env.calls = [];
  });

  it('把索引里的定位信息交给桥，交回 content URI 与 MIME', async () => {
    env.payload = { uri: 'content://media/tree/x/document/y', mimeType: 'video/x-matroska', size: 42 };
    const provider = await getLocalFsProvider();
    const result = await provider.resolvePlayableUri(
      { uri: 'content://media/tree/x' },
      { documentId: 'primary:Movies/a.mkv', relativePath: 'Movies/a.mkv', size: 42 },
    );
    expect(result).toEqual({
      scheme: 'content',
      uri: 'content://media/tree/x/document/y',
      mimeType: 'video/x-matroska',
    });
    expect(env.calls[0]).toMatchObject({
      uri: 'content://media/tree/x',
      documentId: 'primary:Movies/a.mkv',
      relativePath: 'Movies/a.mkv',
      size: 42,
    });
  });

  it('桥没编进安装包 / 授权失效都按权限问题上报，不谎报成文件不存在', async () => {
    const provider = await getLocalFsProvider();
    env.registered = false;
    await expect(provider.resolvePlayableUri(
      { uri: 'content://tree/x' },
      { documentId: null, relativePath: 'a.mkv' },
    )).rejects.toThrow('E_PERMISSION_REQUIRED');

    env.registered = true;
    env.error = new Error('E_PERMISSION_REQUIRED：目录授权已失效');
    await expect(provider.resolvePlayableUri(
      { uri: 'content://tree/x' },
      { documentId: null, relativePath: 'a.mkv' },
    )).rejects.toThrow('E_PERMISSION_REQUIRED');
  });
});

describe('localFs Web 半：resolvePlayableUri', () => {
  it('交回 blob URL 与撤销句柄，切集时调用方能真正释放', async () => {
    const create = vi.fn(() => 'blob:local-file');
    const revoke = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL: create, revokeObjectURL: revoke });
    const fileHandle = {
      name: 'a.mkv',
      getFile: async () => ({ type: 'video/x-matroska', size: 10 }),
    };
    const dirHandle = {
      name: 'Movies',
      getFileHandle: async () => fileHandle,
    };
    const handle = {
      name: 'root',
      getDirectoryHandle: async () => dirHandle,
    };

    const result = await webLocalFsProvider.resolvePlayableUri(
      { uri: 'local-fs:root', handle },
      { documentId: null, relativePath: 'Movies/a.mkv', size: 10 },
    );
    expect(result.scheme).toBe('blob');
    expect(result.uri).toBe('blob:local-file');
    expect(result.mimeType).toBe('video/x-matroska');
    result.revoke?.();
    expect(revoke).toHaveBeenCalledWith('blob:local-file');
    vi.unstubAllGlobals();
  });
});
