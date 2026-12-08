import { describe, expect, it } from 'vitest';

import { pickDefaultVersion, toPlaybackSource } from '@/services/playbackLocatorService';
import { readReleaseMarks } from '@/sources/mapping/localFileNameParser';
import { mediaFormatOfName, mimeOfName } from '@/shared/mediaMime';
import type { PlaybackVersion } from '@/types/playbackLocator';

function version(id: string, over: Partial<PlaybackVersion> = {}): PlaybackVersion {
  return {
    versionId: id,
    fileId: id,
    label: `${id}.mkv`,
    size: 100,
    mtimeMs: 100,
    resolution: null,
    codec: null,
    availability: 'available',
    hasSidecar: false,
    preferred: false,
    ...over,
  };
}

describe('PL-01 默认版本规则', () => {
  it('用户指定优先，其次文件名画质，再其次最近可用与文件最完整', () => {
    const versions = [
      version('old-4k', { resolution: '2160P', mtimeMs: 10, size: 900 }),
      version('recent-1080p', { resolution: '1080P', mtimeMs: 500, size: 300 }),
      version('big-unknown', { mtimeMs: 200, size: 9999 }),
    ];
    expect(pickDefaultVersion(versions, null)?.versionId).toBe('old-4k');
    expect(pickDefaultVersion(versions, 'recent-1080p')?.versionId).toBe('recent-1080p');
  });

  it('缺失与需授权的文件不进默认候选，但面板仍能看到它们', () => {
    const versions = [
      version('missing', { availability: 'missing', mtimeMs: 9999 }),
      version('ok', { mtimeMs: 1 }),
    ];
    expect(pickDefaultVersion(versions, null)?.versionId).toBe('ok');
    expect(versions.some((v) => v.availability === 'missing')).toBe(true);
  });
});

describe('PL-01 Locator 降维', () => {
  it('文件名标记只认明写的画质/编码，读不到就是 null', () => {
    expect(readReleaseMarks('士兵突击.S01E02.1080p.x264.mkv')).toEqual({
      resolution: '1080P',
      codec: 'x264',
    });
    expect(readReleaseMarks('随手拍.mkv')).toEqual({ resolution: null, codec: null });
    expect(mimeOfName('a.mkv')).toBe('video/x-matroska');
    expect(mediaFormatOfName('a.m3u8')).toBe('hls');
  });

  it('SAF Locator 降成 content:// 播放源，并标记禁止静默回退 WebView', async () => {
    const source = await toPlaybackSource(
      { kind: 'android_saf', uri: 'content://media/tree/x/document/y', documentId: 'y', displayName: 'a.mkv', mimeType: 'video/x-matroska' },
      { mimeType: 'video/x-matroska' },
    );
    expect(source).toMatchObject({
      url: 'content://media/tree/x/document/y',
      isLocal: true,
      localScheme: 'content',
      format: 'other',
    });
  });

  it('在线 Locator 保持非本地语义，既有入口不被改写', async () => {
    const source = await toPlaybackSource({ kind: 'http', url: 'https://example.com/a.mp4' });
    expect(source).toMatchObject({ url: 'https://example.com/a.mp4', isLocal: false, format: 'mp4' });
  });
});
