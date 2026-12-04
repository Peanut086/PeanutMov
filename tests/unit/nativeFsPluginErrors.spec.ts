import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 11-17「本地文件不可用，无法继续下载」排查结论：
 * Capacitor 7 的 Filesystem 在 Android 侧 reject 的是 `{code, message}` **普通对象**
 * （`OS-PLUG-FILE-00NN`），不是 Error。旧分类器只认 `e instanceof Error`，于是
 * - `mkdir` 的「目录已存在」(0010) 没被咽掉 → 抛错；
 * - 任何一次写盘/删除抖动都落到兜底 `E_FILE_MISSING`；
 * - `stat` 把配额/权限故障一律当成「文件不存在」。
 * 用户看到的就是与真因无关的一句「本地文件不可用，请重新下载」。
 */
vi.mock('@/shared/platform', () => ({
  isNative: vi.fn(() => true),
}));

const fs = vi.hoisted(() => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  appendFile: vi.fn(),
  deleteFile: vi.fn(),
  stat: vi.fn(),
  rename: vi.fn(),
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: fs,
}));

/** 原生目录通道（§B12 尾巴 / §B6 噪音）：用例自行决定「这条通道可用吗」 */
const dirTool = vi.hoisted(() => ({
  nativeEnsureDir: vi.fn(async (): Promise<boolean> => false),
  nativeDeleteEmptyDir: vi.fn(async (): Promise<boolean> => false),
}));

vi.mock('@/native/mediaToolPlugin', () => dirTool);

import { deleteEmptyDir, deleteFile, ensureDir, normalizeFsPath, renameFile, stat } from '@/native/fs';

/** Capacitor 7 的真实拒绝形态：普通对象，没有 Error 原型 */
function pluginRejection(code: string, message: string): unknown {
  return { code, message };
}

describe('原生文件系统异常分类（Capacitor 7 plain object）', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fs.mkdir.mockResolvedValue(undefined);
    fs.deleteFile.mockResolvedValue(undefined);
    fs.stat.mockResolvedValue({ type: 'file', size: 10, mtime: 1 });
  });

  it('mkdir「目录已存在」按幂等吞掉，不再冒泡成错误', async () => {
    fs.mkdir.mockRejectedValue(pluginRejection('OS-PLUG-FILE-0010', 'Directory Exists'));
    await expect(ensureDir('downloads/media-1')).resolves.toBeUndefined();
  });

  it('删除不存在的文件仍视为成功', async () => {
    fs.deleteFile.mockRejectedValue(pluginRejection('OS-PLUG-FILE-0008', 'File does not exist'));
    await expect(deleteFile('downloads/media-1/ep-1.ts.part')).resolves.toBeUndefined();
  });

  it('stat 的「不存在」返回 exists:false，其它故障原样抛出', async () => {
    fs.stat.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0008', 'File does not exist'));
    await expect(stat('downloads/media-1/ep-1.ts.part')).resolves.toEqual({
      exists: false,
      size: 0,
      mtime: null,
    });

    fs.stat.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0012', 'No space left on device'));
    await expect(stat('downloads/media-1/ep-1.ts.part')).rejects.toMatchObject({
      code: 'E_STORAGE_QUOTA',
    });
  });

  it('删除写盘失败不再谎报「本地文件不可用」', async () => {
    fs.deleteFile.mockRejectedValue(pluginRejection('OS-PLUG-FILE-0011', 'Permission denied'));
    await expect(deleteFile('downloads/media-1/ep-1.ts.part')).rejects.toMatchObject({
      code: 'E_UNKNOWN',
      detail: 'Permission denied',
    });
  });

  it('旧形态（Error 实例 / 字符串）依然能分类，保证非原生回退可用', async () => {
    fs.mkdir.mockRejectedValue(new Error('Directory Exists'));
    await expect(ensureDir('downloads/media-1')).resolves.toBeUndefined();

    fs.mkdir.mockRejectedValue('something broke');
    await expect(ensureDir('downloads/media-1')).rejects.toMatchObject({ code: 'E_UNKNOWN' });
  });

  /**
   * 真机日志里的第二个现场：Android 的 rename 不覆盖已存在目标（0010），
   * 而下载完成正是 `.part` → 最终文件改名。上一次会话留下过最终文件的任务，
   * 于是每次都在最后一步撞墙，被写成「本地文件不可用，请重新下载」——重下再撞一次。
   */
  it('改名遇到「目标已存在」：清掉旧产物后重试一次，任务照常完成', async () => {
    fs.rename
      .mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0010', 'Destination already exists'))
      .mockResolvedValueOnce(undefined);

    await expect(renameFile('downloads/media-1/ep-1.ts.part', 'downloads/media-1/ep-1.ts')).resolves.toBeUndefined();

    expect(fs.deleteFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'downloads/media-1/ep-1.ts' }),
    );
    expect(fs.rename).toHaveBeenCalledTimes(2);
  });

  it('改名重试仍失败时按真因抛出，不把原始对象漏给调用方', async () => {
    fs.rename.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0010', 'Destination already exists'));
    fs.rename.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0011', 'Permission denied'));

    await expect(renameFile('downloads/media-1/ep-1.ts.part', 'downloads/media-1/ep-1.ts')).rejects.toMatchObject({
      code: 'E_UNKNOWN',
      detail: 'Permission denied',
    });
  });

  it('.part 确实不在时仍按文件缺失上报（这句是真话）', async () => {
    fs.rename.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0008', 'File does not exist'));

    await expect(renameFile('downloads/media-1/ep-1.ts.part', 'downloads/media-1/ep-1.ts')).rejects.toMatchObject({
      code: 'E_FILE_MISSING',
    });
    expect(fs.deleteFile).not.toHaveBeenCalled();
  });
});

/**
 * §B12 尾巴 / §B6 噪音：目录这两个动作原生桥都做不好——`Filesystem` 根本没有 rmdir，
 * 而 `mkdir` 把「已存在」当错误 reject（桥为每次拒绝打一行 `W/JS:bridge`）。
 * 这里锁的是 JS 侧接线：原生通道能用就用、不能用回退，且回退路径的错误分类口径不变。
 */
describe('目录通道（空目录回收 / mkdir 噪音）', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fs.mkdir.mockResolvedValue(undefined);
    dirTool.nativeEnsureDir.mockResolvedValue(false);
    dirTool.nativeDeleteEmptyDir.mockResolvedValue(false);
  });

  it('原生通道接管时一次 mkdir 都不发（每次重下一行 W 的来源）', async () => {
    dirTool.nativeEnsureDir.mockResolvedValue(true);

    await expect(ensureDir('/data/user/0/com.qoder.cinema/files/downloads/demo_m1')).resolves.toBeUndefined();

    expect(dirTool.nativeEnsureDir).toHaveBeenCalledWith('downloads/demo_m1');
    expect(fs.mkdir).not.toHaveBeenCalled();
  });

  it('原生通道不可用：回退 mkdir，「已存在」仍按幂等吞掉', async () => {
    fs.mkdir.mockRejectedValueOnce(pluginRejection('OS-PLUG-FILE-0010', 'Directory Exists'));

    await expect(ensureDir('downloads/demo_m1')).resolves.toBeUndefined();

    expect(fs.mkdir).toHaveBeenCalledTimes(1);
  });

  it('deleteEmptyDir 交出归一化后的目录并原样回报结果', async () => {
    dirTool.nativeDeleteEmptyDir.mockResolvedValueOnce(true);

    await expect(deleteEmptyDir('/data/user/0/com.qoder.cinema/files/downloads/demo_m1')).resolves.toBe(true);

    expect(dirTool.nativeDeleteEmptyDir).toHaveBeenCalledWith('downloads/demo_m1');
    await expect(deleteEmptyDir('downloads/demo_m1')).resolves.toBe(false);
  });

  it('空路径不碰任何通道', async () => {
    await expect(deleteEmptyDir('')).resolves.toBe(false);
    expect(dirTool.nativeDeleteEmptyDir).not.toHaveBeenCalled();
  });
});

/**
 * 真机 12-02 现场：原生下载桥回传 `getFilesDir()` 下的**绝对**路径并直接落库，
 * 而所有 Filesystem 调用都配 `Directory.Data`，只去开头斜杠就会二次拼成
 * `/data/user/0/com.qoder.cinema/files/data/user/0/com.qoder.cinema/files/downloads/…`
 * → 插件回 0008「不存在」。后果是离线直链播不了、分享抛 E_FILE_MISSING、
 * 删任务留孤儿文件、字节自检把 4,720,325 B 的完好产物判成「文件丢失」。
 */
describe('数据根绝对路径归一化（原生桥回传绝对 filePath）', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fs.stat.mockResolvedValue({ type: 'file', size: 4720325, mtime: 1 });
    fs.deleteFile.mockResolvedValue(undefined);
  });

  it.each([
    ['/data/user/0/com.qoder.cinema/files/downloads/demo/x.mp4', 'downloads/demo/x.mp4'],
    ['/data/user/10/com.qoder.cinema/files/downloads/demo/x.mp4', 'downloads/demo/x.mp4'],
    ['/data/data/com.qoder.cinema/files/downloads/demo/x.mp4', 'downloads/demo/x.mp4'],
    ['file:///data/user/0/com.qoder.cinema/files/downloads/demo/x.mp4', 'downloads/demo/x.mp4'],
  ])('%s 交给插件的是相对路径', (input, expected) => {
    expect(normalizeFsPath(input)).toBe(expected);
  });

  it('已是相对路径时逐字不变，纯斜杠前缀仍照旧去掉', () => {
    expect(normalizeFsPath('downloads/demo/x.mp4')).toBe('downloads/demo/x.mp4');
    expect(normalizeFsPath('/downloads/demo/x.mp4')).toBe('downloads/demo/x.mp4');
  });

  it('数据根之外的绝对路径不猜、不吞，维持原口径', () => {
    expect(normalizeFsPath('/sdcard/TVBox/x.mp4')).toBe('sdcard/TVBox/x.mp4');
  });

  it('stat 与 deleteFile 用绝对 filePath 也命中同一实际文件', async () => {
    const abs = '/data/user/0/com.qoder.cinema/files/downloads/demo/x.mp4';

    await expect(stat(abs)).resolves.toEqual({ exists: true, size: 4720325, mtime: 1 });
    await deleteFile(abs);

    expect(fs.stat).toHaveBeenCalledWith({ path: 'downloads/demo/x.mp4', directory: 'DATA' });
    expect(fs.deleteFile).toHaveBeenCalledWith({ path: 'downloads/demo/x.mp4', directory: 'DATA' });
  });
});
