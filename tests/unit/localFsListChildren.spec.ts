import { describe, expect, it } from 'vitest';

import { normalizeList } from '@/native/localFs';
import { webLocalFsProvider } from '@/native/localFs.web';
import type { LocalDirectoryHandle } from '@/types';

/**
 * IM-02 批次 B：Web 侧目录枚举（File System Access API 的假句柄树）。
 *
 * 这里验的是桥自己的约定，不含扫描策略：
 * - `documentId` 在 Web 端就是相对路径（服务层两端拿到的形状必须一致）；
 * - 目录内分页靠 `offset` / `nextOffset`，判「还有没有下一条」必须多看一步而不重开枚举；
 * - 单条元数据读失败只让那一条变成 null，不能把整个目录炸掉——
 *   否则一个断链的样片就能让一次扫描永远停在同一个目录里重试。
 */

interface FakeNode {
  name: string;
  kind: 'file' | 'directory';
  children?: FakeNode[];
  meta?: { size?: number; lastModified?: number; type?: string };
  /** 让 getFile() 抛错，模拟符号链接断掉 / 单条读取失败 */
  fileThrows?: boolean;
}

function toHandle(node: FakeNode, opts: { descendable?: boolean; iterable?: boolean } = {}): LocalDirectoryHandle {
  const handle: LocalDirectoryHandle = {
    name: node.name,
    queryPermission: async () => 'granted',
  };
  if (opts.iterable !== false) {
    handle.values = () => iterable((node.children ?? []).map((child) => ({ kind: child.kind, name: child.name })));
  }
  if (opts.descendable !== false) {
    handle.getDirectoryHandle = async (name: string) => {
      const child = (node.children ?? []).find((c) => c.name === name && c.kind === 'directory');
      if (!child) throw new Error('NotFoundError');
      return toHandle(child);
    };
    handle.getFileHandle = async (name: string) => {
      const child = (node.children ?? []).find((c) => c.name === name && c.kind === 'file');
      if (!child) throw new Error('NotFoundError');
      return {
        name: child.name,
        getFile: async () => {
          if (child.fileThrows) throw new Error('ReadBlockedError');
          return child.meta ?? {};
        },
      };
    };
  }
  return handle;
}

function iterable<T>(items: T[]): AsyncIterable<T> {
  let i = 0;
  return {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<T>> =>
        i < items.length ? { value: items[i++], done: false } : { value: undefined as never, done: true },
    }),
  };
}

const TREE: FakeNode = {
  name: 'Movies',
  kind: 'directory',
  children: [
    { name: 'a.mp4', kind: 'file', meta: { size: 1_000, lastModified: 1_700_000_000_000, type: 'video/mp4' } },
    {
      name: 'sub',
      kind: 'directory',
      children: [
        { name: 'b.mkv', kind: 'file', meta: { size: 2_000, lastModified: 1_700_000_001_000, type: 'video/x-matroska' } },
        { name: 'broken.srt', kind: 'file', fileThrows: true },
      ],
    },
    { name: 'broken-dir', kind: 'directory', children: [] },
  ],
};

function rootTarget(): { uri: string; handle: LocalDirectoryHandle } {
  return { uri: 'local-fs:Movies#1', handle: toHandle(TREE) };
}

describe('localFs.web.listChildren', () => {
  it('根目录枚举：目录与文件各归其形，documentId 就是相对路径', async () => {
    const result = await webLocalFsProvider.listChildren(rootTarget(), { documentId: null, path: '' });
    expect(result.nextOffset).toBeNull();
    expect(result.entries.map((e) => e.name)).toEqual(['a.mp4', 'sub', 'broken-dir']);
    expect(result.entries[0]).toEqual({
      documentId: 'a.mp4',
      name: 'a.mp4',
      isDirectory: false,
      mimeType: 'video/mp4',
      size: 1_000,
      mtimeMs: 1_700_000_000_000,
    });
    expect(result.entries[1]).toMatchObject({ documentId: 'sub', isDirectory: true, size: null });
  });

  it('下钻一层：路径拼进 documentId，供游标两端共用', async () => {
    const result = await webLocalFsProvider.listChildren(rootTarget(), {
      documentId: 'sub',
      path: 'sub',
    });
    expect(result.entries.map((e) => e.documentId)).toEqual(['sub/b.mkv', 'sub/broken.srt']);
  });

  it('单条元数据读失败只让那一条变 null，整批照常回来', async () => {
    const result = await webLocalFsProvider.listChildren(rootTarget(), { documentId: 'sub', path: 'sub' });
    const broken = result.entries.find((e) => e.name === 'broken.srt');
    expect(broken).toMatchObject({ mimeType: null, size: null, mtimeMs: null, isDirectory: false });
    expect(result.entries).toHaveLength(2);
  });

  it('limit 截断时 nextOffset 指向下一条，续取从该偏移接着走且不重不漏', async () => {
    const first = await webLocalFsProvider.listChildren(
      rootTarget(),
      { documentId: null, path: '' },
      { limit: 2 },
    );
    expect(first.entries.map((e) => e.name)).toEqual(['a.mp4', 'sub']);
    expect(first.nextOffset).toBe(2);

    const second = await webLocalFsProvider.listChildren(
      rootTarget(),
      { documentId: null, path: '' },
      { offset: first.nextOffset, limit: 2 },
    );
    expect(second.entries.map((e) => e.name)).toEqual(['broken-dir']);
    expect(second.nextOffset).toBeNull();
  });

  it('句柄缺下钻能力 / 缺枚举能力 / 句柄本身没了，都如实抛错不静默回空', async () => {
    await expect(
      webLocalFsProvider.listChildren({ uri: 'local-fs:x' }, { documentId: null, path: '' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_invalid');

    const notDescendable = { uri: 'local-fs:x', handle: toHandle(TREE, { descendable: false }) };
    await expect(
      webLocalFsProvider.listChildren(notDescendable, { documentId: 'sub', path: 'sub' }),
    ).rejects.toThrow('handle_not_descendable');

    const notIterable = { uri: 'local-fs:x', handle: toHandle(TREE, { iterable: false }) };
    await expect(
      webLocalFsProvider.listChildren(notIterable, { documentId: null, path: '' }),
    ).rejects.toThrow('handle_not_iterable');
  });

  it('根不存在（中途被删）时按抛错上抛，由服务层归一成 E_ROOT_UNAVAILABLE', async () => {
    await expect(
      webLocalFsProvider.listChildren(rootTarget(), { documentId: 'gone', path: 'gone' }),
    ).rejects.toThrow('NotFoundError');
  });
});

describe('normalizeList', () => {
  it('丢掉无名字条目，非有限数字归 null，缺 nextOffset 归 null', () => {
    const out = normalizeList(
      [
        { name: ' ok.mp4 ', size: Number.NaN, mtimeMs: 5, documentId: '', mimeType: '' },
        { name: '   ' },
        null,
        { name: 'dir', isDirectory: true, size: 12 },
      ],
      undefined as unknown as number | null,
    );
    expect(out.entries.map((e) => e.name)).toEqual(['ok.mp4', 'dir']);
    expect(out.entries[0]).toMatchObject({ documentId: null, mimeType: null, size: null, mtimeMs: 5 });
    expect(out.entries[1]).toMatchObject({ isDirectory: true, size: 12 });
    expect(out.nextOffset).toBeNull();
  });
});
