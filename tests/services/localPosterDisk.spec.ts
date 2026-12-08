/**
 * 本地封面的落盘缓存层（MD-03 批次 D）
 *
 * 这一层的存在理由只有一句：冷启动进片库不该为每张封面重跑一趟「跨进程开流 + 解码 + base64 过桥」。
 * 所以这里钉的是**账目形状**，不是文件系统本身：
 * - **文件名就是账**（口径 1）：清掉会话清单后，只靠一次目录列举就得能重新命中；
 * - **盘上是真相**（口径 2）：文件凭空没了就自愈成未命中，读失败（与「没读到」是两件事）则条目留着；
 * - **两条上限取先到者**：超了就从「最久没用」开始删，且永不抛；
 * - **Web 端整套退场**（口径首段）：`isFsAvailable()` 为假时一个文件都不碰。
 *
 * `@/native/fs` 换成内存假盘（测试环境没有真私有目录），容量上限也调小——用生产值意味着一个用例
 * 要写 301 张图，而淘汰逻辑的正确性与上限大小无关。假盘里 `bytesToBase64` 是**直通**：
 * 存取的字节两端都由本文件给出，中间那层编码不是被测对象。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localPosterDisk } from '@/services/localPosterDisk';
import { LOCAL_POSTER_DISK_DIR } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { djb2 } from '@/shared/id';

const fsH = vi.hoisted(() => ({
  native: true,
  /** 私有目录里的文件：路径 → 字节 */
  files: new Map<string, Uint8Array>(),
  /** 让 `readBinary` 对这个路径抛错（权限/IO 故障，与「文件不在」是两件事） */
  readThrows: new Set<string>(),
  /** 让 `writeBase64` 抛这段文案（配额判定靠 message） */
  writeError: null as string | null,
  /** 让 `deleteFile` 对这个路径抛错 */
  deleteFails: new Set<string>(),
  ensureDirs: [] as string[],
  deletes: [] as string[],
  reads: [] as string[],
}));

vi.mock('@/native/fs', () => ({
  isFsAvailable: () => fsH.native,
  ensureDir: (path: string) => {
    fsH.ensureDirs.push(path);
    return Promise.resolve();
  },
  bytesToBase64: (bytes: Uint8Array) => bytes,
  writeBase64: (path: string, data: Uint8Array) => {
    if (fsH.writeError) return Promise.reject(new Error(fsH.writeError));
    fsH.files.set(path, data);
    return Promise.resolve();
  },
  readBinary: (path: string) => {
    fsH.reads.push(path);
    if (fsH.readThrows.has(path)) return Promise.reject(new Error('E_PERMISSION'));
    return Promise.resolve(fsH.files.get(path) ?? null);
  },
  listDataFileNames: (dir: string) => {
    const prefix = `${dir}/`;
    return Promise.resolve(
      [...fsH.files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)),
    );
  },
  deleteFile: (path: string) => {
    fsH.deletes.push(path);
    if (fsH.deleteFails.has(path)) return Promise.reject(new Error('EBUSY'));
    fsH.files.delete(path);
    return Promise.resolve();
  },
}));

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// 上限调小只为让淘汰可跑；目录名等其余口径沿用生产值
vi.mock('@/shared/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/constants')>()),
  LOCAL_POSTER_DISK_MAX_ENTRIES: 3,
  LOCAL_POSTER_DISK_MAX_BYTES: 100,
}));

const ROOT_A = 'lr-a';
const ROOT_B = 'lr-b';
const KEY = 'local:lf-1:r1';
let clock = 1_700_000_000_000;

function payload(size: number, seed = 0xff): Uint8Array {
  return new Uint8Array(size).fill(seed);
}

/** 时钟往前走一格：淘汰序按使用时刻比，用例需要「谁更老」是明确的 */
function advance(): void {
  clock += 1;
}

/** 本层写的某个文件在假盘里的路径（按缓存键点名，编码后唯一） */
function filePathOf(cacheKey: string): string {
  const needle = encodeURIComponent(cacheKey);
  const hit = [...fsH.files.keys()].find((p) => p.endsWith(needle) || p.includes(`${needle}.jpg`));
  if (!hit) throw new Error(`盘上找不到 ${cacheKey} 的缓存文件`);
  return hit;
}

function namesOnDisk(): string[] {
  return [...fsH.files.keys()].map((p) => p.slice(LOCAL_POSTER_DISK_DIR.length + 1));
}

beforeEach(() => {
  localPosterDisk.__reset();
  fsH.native = true;
  fsH.files.clear();
  fsH.readThrows.clear();
  fsH.deleteFails.clear();
  fsH.writeError = null;
  fsH.ensureDirs = [];
  fsH.deletes = [];
  fsH.reads = [];
  clock = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.debug).mockClear();
});

describe('localPosterDisk', () => {
  it('这一端没有私有目录时整套退场：一个文件都不碰（Web 退回批次 B）', async () => {
    fsH.native = false;
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeNull();
    await localPosterDisk.write(ROOT_A, KEY, payload(10));

    expect(localPosterDisk.available()).toBe(false);
    expect(fsH.files.size).toBe(0);
    expect(fsH.ensureDirs).toHaveLength(0);
    expect(fsH.reads).toHaveLength(0);
    expect(await localPosterDisk.purgeRoot(ROOT_A)).toBe(0);
    expect(await localPosterDisk.clearAll()).toBe(0);
    expect(localPosterDisk.stats()).toMatchObject({ hits: 0, misses: 0, writes: 0, files: 0 });
  });

  it('文件名自己就是账：清掉会话清单后，只靠一次目录列举就能重新命中', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    const written = filePathOf(KEY);
    expect(written.startsWith(`${LOCAL_POSTER_DISK_DIR}/`)).toBe(true);
    // `p<根哈希>-w<毫秒>-s<字节>-<编码键>.jpg`：条数、体积、年龄全在名字里，所以不必 stat
    expect(namesOnDisk()[0]).toMatch(/^p[0-9a-z]+-w\d+-s10-local%3Alf-1%3Ar1\.jpg$/);

    // 模拟重启：会话内的清单与「扫过盘」这件事一起丢掉，只剩目录列举
    localPosterDisk.__reset();
    fsH.reads = [];
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeInstanceOf(Uint8Array);
    expect(localPosterDisk.stats()).toMatchObject({ hits: 1, misses: 0 });
    // 命中只读了那一个文件，没有为每张图各发一次 stat
    expect(fsH.reads).toEqual([written]);
  });

  it('未命中不去空读文件：直接记 miss，交回上层走实时读图', async () => {
    await expect(localPosterDisk.read(ROOT_A, 'local:lf-x:r1')).resolves.toBeNull();
    expect(localPosterDisk.stats()).toMatchObject({ hits: 0, misses: 1 });
    expect(fsH.reads).toHaveLength(0);
  });

  it('清单上有、盘上没了：按未命中自愈并忘掉条目（下次不再空读）', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    // 系统回收 / 手工清理：文件从盘上消失，但本轮清单还是旧的
    fsH.files.delete(filePathOf(KEY));

    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeNull();
    expect(localPosterDisk.stats()).toMatchObject({ vanished: 1, misses: 1 });
    expect(localPosterDisk.stats().files).toBe(0);

    fsH.reads = [];
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeNull();
    expect(fsH.reads).toHaveLength(0);
    expect(localPosterDisk.stats()).toMatchObject({ vanished: 1, misses: 2 });
  });

  it('读失败不等于「没有」：这次退回实时读图，条目留着下次还能命中', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    fsH.readThrows.add(filePathOf(KEY));

    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeNull();
    expect(localPosterDisk.stats()).toMatchObject({ hits: 0, misses: 1, vanished: 0 });
    expect(localPosterDisk.stats().files).toBe(1);

    fsH.readThrows.clear();
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeInstanceOf(Uint8Array);
    expect(localPosterDisk.stats()).toMatchObject({ hits: 1, misses: 1, vanished: 0 });
  });

  it('零字节的图不落盘：省一次过桥，也不占一个条目', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(0));
    expect(fsH.files.size).toBe(0);
    expect(localPosterDisk.stats()).toMatchObject({ writes: 0, writeFailures: 0, files: 0 });
  });

  it('首次落盘才建目录，之后不再重复 mkdir（否则每轮扫描刷一条桥日志）', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10));
    expect(fsH.ensureDirs).toEqual([LOCAL_POSTER_DISK_DIR]);
  });

  it('同键覆盖会删掉旧文件：盘上不会为一张封面留两份', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    const oldPath = filePathOf(KEY);
    advance();
    await localPosterDisk.write(ROOT_A, KEY, payload(40));

    expect(fsH.deletes).toEqual([oldPath]);
    expect(localPosterDisk.stats()).toMatchObject({ writes: 2, files: 1, bytes: 40 });
    expect(fsH.files.size).toBe(1);
  });

  it('条数上限先到：从最久没用的那个开始删，读命中算「用过」', async () => {
    await localPosterDisk.write(ROOT_A, 'local:lf-1:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-3:r1', payload(10));
    advance();
    // lf-1 刚被看过，淘汰该轮到最老的 lf-2
    await localPosterDisk.read(ROOT_A, 'local:lf-1:r1');
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-4:r1', payload(10));

    expect(localPosterDisk.stats()).toMatchObject({ evictions: 1, files: 3 });
    expect(namesOnDisk().some((n) => n.includes(encodeURIComponent('local:lf-2:r1')))).toBe(false);
    expect(namesOnDisk().filter((n) => n.includes('.jpg'))).toHaveLength(3);
  });

  it('字节上限先到时一次写入能连删多条：两条上限取先到者', async () => {
    for (const key of ['local:a:r1', 'local:b:r1', 'local:c:r1']) {
      await localPosterDisk.write(ROOT_A, key, payload(30));
      advance();
    }
    expect(localPosterDisk.stats()).toMatchObject({ evictions: 0, files: 3, bytes: 90 });

    await localPosterDisk.write(ROOT_A, 'local:d:r1', payload(90));
    const s = localPosterDisk.stats();
    expect(s.evictions).toBe(3);
    expect(s.bytes).toBeLessThanOrEqual(100);
    expect(s.files).toBe(1);
    expect(namesOnDisk()[0]).toContain(encodeURIComponent('local:d:r1'));
  });

  it('淘汰时删文件失败也不卡住：忘掉条目继续，孤儿文件下次扫盘再收', async () => {
    const doomed = 'local:lf-1:r1';
    await localPosterDisk.write(ROOT_A, doomed, payload(10));
    advance();
    fsH.deleteFails.add(filePathOf(doomed));
    await localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-3:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-4:r1', payload(10));

    // 上限守住了（内存账不再认它），盘上那份删不掉留给下次扫盘
    expect(localPosterDisk.stats()).toMatchObject({ evictions: 1, files: 3 });
    await expect(localPosterDisk.read(ROOT_A, doomed)).resolves.toBeNull();
  });

  it('移除根只清它自己名下的文件，别的根一张不动', async () => {
    await localPosterDisk.write(ROOT_A, 'local:lf-1:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10));
    advance();
    await localPosterDisk.write(ROOT_B, 'local:lf-3:r1', payload(10));
    const foreign = filePathOf('local:lf-3:r1');

    expect(await localPosterDisk.purgeRoot(ROOT_A)).toBe(2);
    expect(localPosterDisk.stats().files).toBe(1);
    expect([...fsH.files.keys()]).toEqual([foreign]);
  });

  it('clearAll 删干净，并让下一轮重新扫盘（不是把内存账留着自欺）', async () => {
    await localPosterDisk.write(ROOT_A, KEY, payload(10));
    advance();
    await localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10));

    expect(await localPosterDisk.clearAll()).toBe(2);
    expect(fsH.files.size).toBe(0);
    expect(localPosterDisk.stats()).toMatchObject({ files: 0, bytes: 0 });

    // 删完立刻再读：必须重新扫盘后仍未命中，而不是读到刚删掉那条的内存账
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeNull();
    expect(localPosterDisk.stats()).toMatchObject({ hits: 0, misses: 1 });
    // 没有拿刚删掉那条的旧账去读文件：读到的是「盘上确实没有」
    expect(fsH.reads).toHaveLength(0);
  });

  it('写盘失败永不冒到调用方；配额只念一次，其它故障只进 debug', async () => {
    fsH.writeError = 'No space left on device (ENOSPC)';
    await expect(localPosterDisk.write(ROOT_A, KEY, payload(10))).resolves.toBeUndefined();
    advance();
    await expect(localPosterDisk.write(ROOT_A, 'local:lf-2:r1', payload(10))).resolves.toBeUndefined();
    expect(localPosterDisk.stats()).toMatchObject({ writes: 0, writeFailures: 2 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('存储空间不足'), expect.anything());

    vi.mocked(logger.warn).mockClear();
    fsH.writeError = '只读文件系统';
    await localPosterDisk.write(ROOT_A, 'local:lf-3:r1', payload(10));
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('落盘失败'), expect.anything());
  });

  it('目录里不是本层写的文件名：跳过，不计条数也不参与淘汰', async () => {
    fsH.files.set(`${LOCAL_POSTER_DISK_DIR}/readme.txt`, payload(10));
    fsH.files.set(`${LOCAL_POSTER_DISK_DIR}/p1-wabc-sxyz-lf.jpg`, payload(10));
    fsH.files.set(`${LOCAL_POSTER_DISK_DIR}/p1-w2-s3-local%3Alf-9%3Ar1`, payload(10));

    await expect(localPosterDisk.read(ROOT_A, 'local:lf-9:r1')).resolves.toBeNull();
    expect(localPosterDisk.stats()).toMatchObject({ files: 0, misses: 1 });
    // 不认识的条目不该被删：它可能是别的版本写的，或用户自己放进去的
    expect(fsH.deletes).toHaveLength(0);
  });

  it('同键残留两份时认写得最晚的那份', async () => {
    const hash = djb2(ROOT_A);
    fsH.files.set(`${LOCAL_POSTER_DISK_DIR}/p${hash}-w100-s10-${encodeURIComponent(KEY)}.jpg`, payload(1, 0x11));
    fsH.files.set(`${LOCAL_POSTER_DISK_DIR}/p${hash}-w200-s10-${encodeURIComponent(KEY)}.jpg`, payload(2, 0x22));

    const bytes = await localPosterDisk.read(ROOT_A, KEY);
    expect([...(bytes ?? [])]).toEqual([0x22, 0x22]);
    expect(localPosterDisk.stats()).toMatchObject({ files: 1, hits: 1 });
  });

  it('缓存键里的连字符与冒号不破坏解析（`fileId` 是带 `-` 的 uuid）', async () => {
    const hyphenated = 'local:3f2a-1b4c:r2';
    await localPosterDisk.write(ROOT_A, hyphenated, payload(7));
    advance();
    await localPosterDisk.write(ROOT_A, KEY, payload(8));

    await expect(localPosterDisk.read(ROOT_A, hyphenated)).resolves.toBeInstanceOf(Uint8Array);
    await expect(localPosterDisk.read(ROOT_A, KEY)).resolves.toBeInstanceOf(Uint8Array);
    expect(localPosterDisk.stats()).toMatchObject({ hits: 2, files: 2 });
  });
});
