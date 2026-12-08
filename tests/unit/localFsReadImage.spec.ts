import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOCAL_POSTER_MAX_EDGE } from '@/shared/constants';
import { webLocalFsProvider } from '@/native/localFs.web';
import type { LocalDirectoryHandle } from '@/types';

/**
 * MD-03 批次 B：Web 侧读封面图。
 *
 * 钉的是那条**必须与原生一致**的口径：长边封顶、绝不放大、解不开回 `null`（而不是抛），
 * 句柄到不了才 throw 带错误码前缀。原生半（`LocalRootsPlugin.readImage`）在真机上验，
 * 这里能验的是算式与分流——两端最后一步都是同一个 `posterTargetSize` 形状。
 */

interface DecodeCall {
  width: number;
  height: number;
}

let decodeCalls: DecodeCall[] = [];
let closed = 0;
let drawCalls: Array<{ width: number; height: number }> = [];
let decodeThrows = false;

class FakeCanvas {
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext(): unknown {
    return {
      drawImage: (_source: unknown, _x: number, _y: number, w: number, h: number) => {
        drawCalls.push({ width: w, height: h });
      },
    };
  }

  async convertToBlob(): Promise<Blob> {
    return new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'image/jpeg' });
  }
}

function webHandle(files: Array<{ name: string; size?: number | null; missing?: boolean }>): LocalDirectoryHandle {
  return {
    name: 'Movies',
    queryPermission: async () => 'granted',
    getFileHandle: async (name: string) => {
      const file = files.find((item) => item.name === name);
      if (!file || file.missing) throw Object.assign(new Error('NotFoundError'), { name: 'NotFoundError' });
      return {
        name: file.name,
        getFile: async () => {
          const meta: Record<string, unknown> = {};
          // 「句柄压根不报 size」与「报了 null」在读侧是同一件事：没有可信长度可挡
          if (typeof file.size === 'number') meta.size = file.size;
          return meta;
        },
      };
    },
  };
}

function target(files: Array<{ name: string; size?: number | null; missing?: boolean }>) {
  return { uri: 'local-fs:Movies#1', handle: webHandle(files) };
}

beforeEach(() => {
  decodeCalls = [];
  drawCalls = [];
  closed = 0;
  decodeThrows = false;
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const size = (source as { size?: number })?.size ?? null;
    // 让测试能按「这张图多大」指定解码结果：1000 字节当作 4000×3000 的大图
    if (decodeThrows) throw new Error('EncodingError');
    const bitmap = size === 2000 ? { width: 200, height: 100 } : { width: 4000, height: 3000 };
    decodeCalls.push({ width: bitmap.width, height: bitmap.height });
    return { ...bitmap, close: () => { closed += 1; } };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('缩放到 maxEdge（与原生同一条算式）', () => {
  it('横图 4000×3000 收到 512×384：长边封顶、短边等比，绝不放大', async () => {
    const bytes = await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: 1000 }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
    );
    expect(drawCalls).toEqual([{ width: 512, height: 384 }]);
    expect(bytes?.length).toBe(5);
  });

  it('本来就比上限小 → 原样给回，不放大（放大只会糊，还多花一次重编码）', async () => {
    await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: 2000 }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
    );
    expect(drawCalls).toEqual([{ width: 200, height: 100 }]);
  });

  it('显式给 maxEdge 就按给定的算（详情页将来要大一些）', async () => {
    await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: 1000 }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
      { maxEdge: 256 },
    );
    expect(drawCalls).toEqual([{ width: 256, height: 192 }]);
  });

  it('maxEdge 给成 1px 这种不可能的值时退回默认，而不是产出一张没法看的图', async () => {
    await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: 1000 }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
      { maxEdge: 1 },
    );
    expect(drawCalls).toEqual([{ width: LOCAL_POSTER_MAX_EDGE, height: 384 }]);
  });

  it('解完必 close 位图：不 close 的话浏览器按原始尺寸占着解码内存', async () => {
    await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: 1000 }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
    );
    expect(closed).toBe(1);
  });
});

describe('「这张图用不了」与「这个根到不了」要分开', () => {
  it('原图超过体积上限 → null，且不解码（几十 MB 的 TIFF 不该为一个封面进解码器）', async () => {
    const bytes = await webLocalFsProvider.readImage(
      target([{ name: 'huge.tif', size: 20 * 1024 * 1024 }]),
      { documentId: 'huge.tif', relativePath: 'huge.tif' },
      { maxBytes: 8 * 1024 * 1024 },
    );
    expect(bytes).toBeNull();
    expect(decodeCalls).toHaveLength(0);
  });

  it('大小未知就无从判超限：照常尝试解码', async () => {
    await webLocalFsProvider.readImage(
      target([{ name: 'poster.jpg', size: null }]),
      { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
    );
    expect(decodeCalls).toHaveLength(1);
  });

  it('浏览器解不开这张图 → null（不是 throw：封面取不到不该让页面报错）', async () => {
    decodeThrows = true;
    await expect(
      webLocalFsProvider.readImage(
        target([{ name: 'broken.png', size: 1000 }]),
        { documentId: 'broken.png', relativePath: 'broken.png' },
      ),
    ).resolves.toBeNull();
  });

  it('这一端没有 createImageBitmap → null，能力缺失也不算故障', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    await expect(
      webLocalFsProvider.readImage(
        target([{ name: 'poster.jpg', size: 1000 }]),
        { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
      ),
    ).resolves.toBeNull();
  });

  it('文件不在了 → throw 带 E_ROOT_UNAVAILABLE：那是「这条路径到不了」，要参与条目判活', async () => {
    await expect(
      webLocalFsProvider.readImage(
        target([{ name: 'gone.jpg', size: 1000, missing: true }]),
        { documentId: 'gone.jpg', relativePath: 'gone.jpg' },
      ),
    ).rejects.toThrow(/^E_(ROOT_UNAVAILABLE|PERMISSION_REQUIRED):/);
  });

  it('句柄被削空（JSON 往返 / 换机搬来的记录）→ E_PERMISSION_REQUIRED，解法是重新授权', async () => {
    await expect(
      webLocalFsProvider.readImage(
        { uri: 'local-fs:Movies#1', handle: { name: 'Movies' } },
        { documentId: 'poster.jpg', relativePath: 'poster.jpg' },
      ),
    ).rejects.toThrow(/^E_PERMISSION_REQUIRED:/);
  });

  it('目录里的子路径照 relativePath 下钻：根级与子目录同一套定位', async () => {
    const handle = webHandle([{ name: 'poster.jpg', size: 1000 }]);
    handle.getDirectoryHandle = async (name: string) => {
      if (name !== 'album') throw Object.assign(new Error('NotFoundError'), { name: 'NotFoundError' });
      return { name, getFileHandle: handle.getFileHandle };
    };
    const bytes = await webLocalFsProvider.readImage(
      { uri: 'local-fs:Movies#1', handle },
      { documentId: null, relativePath: 'album/poster.jpg' },
    );
    expect(bytes?.length).toBe(5);
  });
});
