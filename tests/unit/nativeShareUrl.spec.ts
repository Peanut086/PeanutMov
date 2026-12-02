/**
 * 分享 URL 与播放 URL 必须是两种形态（真机 12-02：备份分享「没有任何推荐的分享对象」）
 *
 * `convertFileSrc` 的产物 `https://localhost/_capacitor_file_/…` 只有本应用的 WebView 认得：
 * `@capacitor/share` 对 `http` 开头的 url 走 `Intent.EXTRA_TEXT`（把地址当一段纯文本），
 * 只有 `file:` 开头才会进 `FileProvider.getUriForFile` 变成真正的附件（SharePlugin.java:105/108）。
 * 所以播放通道继续用虚拟主机，分享通道必须交出 `file://` 绝对地址——两者一旦混用，
 * 轻则对端拿到打不开的链接，重则像这次一样连可接收的应用都列不出来。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/shared/platform', () => ({ isNative: vi.fn(() => true) }));

const fs = vi.hoisted(() => ({ getUri: vi.fn() }));
vi.mock('@capacitor/filesystem', () => ({ Directory: { Data: 'DATA' }, Filesystem: fs }));

import { Capacitor } from '@capacitor/core';

import { toPlayableUrl, toShareUrl } from '@/native/fs';

const DATA_ROOT = '/data/user/0/com.qoder.cinema/files';

beforeEach(() => {
  vi.resetAllMocks();
  // 复刻 Android 侧 convertFileSrc 的形态（happy-dom 下真实实现会原样返回）
  vi.spyOn(Capacitor, 'convertFileSrc').mockImplementation((uri: string) =>
    uri.replace(/^file:\/\//, 'https://localhost/_capacitor_file_/'),
  );
  fs.getUri.mockImplementation(async ({ path }: { path: string }) => ({ uri: `file://${DATA_ROOT}/${path}` }));
});

describe('toShareUrl / toPlayableUrl 两条通道', () => {
  it('分享通道给 file:// 绝对地址，且不含 WebView 虚拟主机', async () => {
    const url = await toShareUrl('backup/peanutmov-backup-20261202.json');

    expect(url).toBe(`file://${DATA_ROOT}/backup/peanutmov-backup-20261202.json`);
    expect(url).not.toContain('localhost');
  });

  it('播放通道仍是 convertFileSrc 的虚拟主机（两条通道各走各的）', async () => {
    expect(await toPlayableUrl('downloads/demo/x.mp4')).toBe(
      `https://localhost/_capacitor_file_/${DATA_ROOT}/downloads/demo/x.mp4`,
    );
  });

  /** 原生桥回传的是 getFilesDir() 下的绝对路径（B12 同一根因），分享侧也得先归一 */
  it('绝对 filePath 归一后取到同一实际文件', async () => {
    await toShareUrl(`${DATA_ROOT}/downloads/demo/x.mp4`);

    expect(fs.getUri).toHaveBeenCalledWith({
      path: 'downloads/demo/x.mp4',
      directory: 'DATA',
    });
  });

  /** 手拼 'file://' + path 会在中文/空格的库文件名上算错路径，getUri 已按 URI 规则编码 */
  it('getUri 编好码的 uri 原样透出，不做二次编码', async () => {
    fs.getUri.mockResolvedValueOnce({ uri: `file://${DATA_ROOT}/downloads/%E7%AC%AC%201%20%E9%9B%86.mp4` });

    expect(await toShareUrl('downloads/第 1 集.mp4')).toBe(
      `file://${DATA_ROOT}/downloads/%E7%AC%AC%201%20%E9%9B%86.mp4`,
    );
  });
});
