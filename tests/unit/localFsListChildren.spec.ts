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
 *
 * MX-02 批次 A/D 在这个面上补了两条：
 * - **每个读取面先问权限、并且拦在任何 IO 之前**，失败一律带 `CODE:reason` 前缀，
 *   因为服务层 `classifyScanError` 认不出的错误会兜底成「缺权限」，裸抛 `NotFoundError`
 *   就是把「目录没了」谎报成「你去重新授权」；
 * - **名字照原样走**：`documentId` 用原名拼，索引里的路径必须还能找回盘上的文件。
 */

interface FakeNode {
  name: string;
  kind: 'file' | 'directory';
  children?: FakeNode[];
  meta?: { size?: number; lastModified?: number; type?: string };
  /** 让 getFile() 抛错，模拟符号链接断掉 / 单条读取失败 */
  fileThrows?: boolean;
}

/** 观测「枚举/取文件到底有没有真的开始」：MX-02 的权限前置必须在任何 IO 之前拦住 */
const stats = { valuesCalls: 0, fileHandleCalls: 0 };

function toHandle(
  node: FakeNode,
  opts: { descendable?: boolean; iterable?: boolean; permission?: 'granted' | 'prompt' | 'denied' | 'throw' } = {},
): LocalDirectoryHandle {
  const handle: LocalDirectoryHandle = {
    name: node.name,
    queryPermission: async () => {
      if (opts.permission === 'throw') throw new Error('boom');
      return opts.permission ?? 'granted';
    },
  };
  if (opts.iterable !== false) {
    handle.values = () => {
      stats.valuesCalls += 1;
      return iterable((node.children ?? []).map((child) => ({ kind: child.kind, name: child.name })));
    };
  }
  if (opts.descendable !== false) {
    handle.getDirectoryHandle = async (name: string) => {
      const child = (node.children ?? []).find((c) => c.name === name && c.kind === 'directory');
      if (!child) throw namedError('NotFoundError');
      return toHandle(child);
    };
    handle.getFileHandle = async (name: string) => {
      stats.fileHandleCalls += 1;
      const child = (node.children ?? []).find((c) => c.name === name && c.kind === 'file');
      if (!child) throw namedError('NotFoundError');
      return {
        name: child.name,
        getFile: async () => {
          if (child.fileThrows) throw namedError('ReadBlockedError');
          return child.meta ?? {};
        },
      };
    };
  }
  return handle;
}

/** 真实浏览器抛的是 DOMException（`name` 才是分档依据），自造 Error 的 name 恒为 'Error' */
function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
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

  it('根句柄被削空（缺枚举 / 缺下钻）按「重新授权才有解」报，与其它读取面同一档', async () => {
    await expect(
      webLocalFsProvider.listChildren({ uri: 'local-fs:x' }, { documentId: null, path: '' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_invalid');

    const notDescendable = { uri: 'local-fs:x', handle: toHandle(TREE, { descendable: false }) };
    await expect(
      webLocalFsProvider.listChildren(notDescendable, { documentId: 'sub', path: 'sub' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_not_descendable');

    const notIterable = { uri: 'local-fs:x', handle: toHandle(TREE, { iterable: false }) };
    await expect(
      webLocalFsProvider.listChildren(notIterable, { documentId: null, path: '' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:handle_not_iterable');
  });

  it('根不存在（中途被删）归一成 E_ROOT_UNAVAILABLE，不再裸抛 NotFoundError', async () => {
    // 改前：`NotFoundError` 原文回到服务层，classifyScanError 认不出就按「缺权限」兜底，
    // 于是「这个目录没了」被报成「你去重新授权」——用户在错的按钮上反复点。
    await expect(
      webLocalFsProvider.listChildren(rootTarget(), { documentId: 'gone', path: 'gone' }),
    ).rejects.toThrow('E_ROOT_UNAVAILABLE:NotFoundError');
  });
});

describe('localFs.web 权限前置（MX-02 批次 A）', () => {
  /** 每例开始前把计数清零：断言「没发起 IO」靠的是这个计数器而不是调用顺序 */
  function resetStats(): void {
    stats.valuesCalls = 0;
    stats.fileHandleCalls = 0;
  }

  it('queryPermission 不是 granted 时，枚举一次都不会发起', async () => {
    for (const decision of ['prompt', 'denied'] as const) {
      resetStats();
      const target = { uri: 'local-fs:x', handle: toHandle(TREE, { permission: decision }) };
      await expect(
        webLocalFsProvider.listChildren(target, { documentId: null, path: '' }),
      ).rejects.toThrow(`E_PERMISSION_REQUIRED:permission_${decision}`);
      expect(stats.valuesCalls).toBe(0);
    }
  });

  it('其它读取面同样前置：取字节、取 playable uri 都要先问过权限，且不碰句柄', async () => {
    resetStats();
    const target = { uri: 'local-fs:x', handle: toHandle(TREE, { permission: 'prompt' }) };
    const file = { documentId: 'a.mp4', relativePath: 'a.mp4', size: 1_000 };
    await expect(webLocalFsProvider.readFileBytes(target, file, {})).rejects.toThrow(
      'E_PERMISSION_REQUIRED:permission_prompt',
    );
    await expect(webLocalFsProvider.resolvePlayableUri(target, file)).rejects.toThrow(
      'E_PERMISSION_REQUIRED:permission_prompt',
    );
    await expect(
      webLocalFsProvider.readImage(target, { documentId: null, relativePath: 'sub/b.mkv' }, { maxBytes: 10 }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:permission_prompt');
    expect(stats.fileHandleCalls).toBe(0);
  });

  it('queryPermission 自己抛错时按「需要重新授权」收，绝不当成已授权放行', async () => {
    resetStats();
    const target = { uri: 'local-fs:x', handle: toHandle(TREE, { permission: 'throw' }) };
    await expect(
      webLocalFsProvider.listChildren(target, { documentId: null, path: '' }),
    ).rejects.toThrow('E_PERMISSION_REQUIRED:permission_query_failed');
    expect(stats.valuesCalls).toBe(0);
  });

  it('名字首尾的空格照原样留着：拼出来的 documentId 必须还能找回去', async () => {
    const spaced: FakeNode = {
      name: 'Movies',
      kind: 'directory',
      children: [
        { name: ' 异形 01 .mp4', kind: 'file', meta: { size: 10, lastModified: 1, type: 'video/mp4' } },
        { name: '   ', kind: 'file', meta: { size: 1 } },
      ],
    };
    const result = await webLocalFsProvider.listChildren(
      { uri: 'local-fs:x', handle: toHandle(spaced) },
      { documentId: null, path: '' },
    );
    // 改前 normalizeList 把 name.trim() 当输出，于是索引里是 `异形 01`、盘上是 ` 异形 01 .mp4`，
    // 读取面按 trim 过的名字找句柄必然 NotFoundError ——「扫得到、读不到」的来历。
    expect(result.entries.map((e) => e.name)).toEqual([' 异形 01 .mp4']);
    expect(result.entries[0].documentId).toBe(' 异形 01 .mp4');
  });
});

describe('normalizeList', () => {
  it('丢掉纯空白名字，非有限数字归 null，缺 nextOffset 归 null', () => {
    const out = normalizeList(
      [
        { name: ' ok.mp4 ', size: Number.NaN, mtimeMs: 5, documentId: '', mimeType: '' },
        { name: '   ' },
        null,
        { name: 'dir', isDirectory: true, size: 12 },
      ],
      undefined as unknown as number | null,
    );
    // MX-02 决策 U6：首尾空格是名字的一部分，不是脏数据——trim 只用于判空。
    expect(out.entries.map((e) => e.name)).toEqual([' ok.mp4 ', 'dir']);
    expect(out.entries[0]).toMatchObject({ documentId: null, mimeType: null, size: null, mtimeMs: 5 });
    expect(out.entries[1]).toMatchObject({ isDirectory: true, size: 12 });
    expect(out.nextOffset).toBeNull();
  });
});
