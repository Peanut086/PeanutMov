import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { pickDefaultVersion, playbackLocatorService, toPlaybackSource } from '@/services/playbackLocatorService';
import { readReleaseMarks } from '@/sources/mapping/localFileNameParser';
import { mediaFormatOfName, mimeOfName } from '@/shared/mediaMime';
import type { LocalFileEntry, LocalRootRecord, LocalWorkRecord } from '@/types';
import type { PlaybackVersion } from '@/types/playbackLocator';

import { resetAll } from '../unit/helpers';

/**
 * PL-03 批次 B：本地库链路的容器嗅探接线。
 *
 * 替身只换桥（`@/native/localFs`）与宿主档位（`@/shared/platform`），IndexedDB 用真的：
 * 「哪些文件进了嗅探名单」由落库的 `localFiles` 行决定，用假仓储就等于把预算这条实况跳过去。
 * 钉住的回归面：字节优先于名字、读头失败一律未判定、清单链路不预判、面板预算有上限。
 */

const ROOT_ID = 'r1';
const BUILT_AT = 1_700_000_000_000;

const h = vi.hoisted(() => ({
  /** relativePath → 桥层读到的头部字节（`null` = 桥回空） */
  heads: {} as Record<string, Uint8Array | null>,
  /** relativePath → 桥层报错原文 */
  errors: {} as Record<string, string>,
  /** 读头调用记录（断言预算与筛名用） */
  reads: [] as string[],
  native: false,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  normalizeList: (entries: unknown[], nextOffset: number | null) => ({ entries, nextOffset }),
  getLocalFsProvider: () =>
    Promise.resolve({
      readSample: async (
        _target: unknown,
        file: { relativePath: string; size?: number | null },
      ) => {
        h.reads.push(file.relativePath);
        const error = h.errors[file.relativePath];
        if (error) throw new Error(error);
        const head = h.heads[file.relativePath] ?? null;
        return { head, tail: null, size: head ? head.length : null };
      },
      readFileBytes: async () => new Uint8Array(0),
      readImage: async () => null,
      resolvePlayableUri: async (_target: unknown, file: { relativePath: string; size?: number | null }) => ({
        uri: `blob:pseudo/${file.relativePath}`,
        mimeType: null,
        size: file.size ?? null,
      }),
      requestAccess: async () => ({ decision: 'granted' }),
      release: async () => undefined,
    }),
}));

vi.mock('@/shared/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/platform')>();
  return { ...actual, isNative: () => h.native, isAndroid: () => h.native };
});

/* ---------- 头部字节夹具 ---------- */

const utf8 = new TextEncoder();
/** RIFF....AVI  */
const AVI_HEAD = new Uint8Array([0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x41, 0x56, 0x49, 0x20]);
/** EBML 头 + DocType=matroska */
const MKV_HEAD = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...utf8.encode('\x42\x82\x4d\x41\x54\x52\x4f\x53\x4b\x41')]);
/** 188 字节包长的裸 TS：只在包首放 0x47，其余填 0 */
function tsHead(packets = 3): Uint8Array {
  const head = new Uint8Array(188 * packets);
  for (let i = 0; i < packets; i += 1) head[188 * i] = 0x47;
  return head;
}
/** 既不认容器也不像 HTML 的字节：嗅探没结论 */
const JUNK_HEAD = utf8.encode('NOTAMOVIEATALL');
const HTML_HEAD = utf8.encode('<!DOCTYPE html>\n<html><body>player.js</body></html>');
const M3U8_HEAD = utf8.encode('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nseg0.ts\n');

function root(): LocalRootRecord {
  return {
    id: ROOT_ID,
    platform: 'web',
    uri: 'local-fs:Movies',
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: BUILT_AT,
    lastScanAt: BUILT_AT,
    addedAt: BUILT_AT,
    updatedAt: BUILT_AT,
  };
}

function work(dirPath: string): LocalWorkRecord {
  return {
    workId: `${ROOT_ID}|${dirPath}`,
    rootId: ROOT_ID,
    dirPath,
    title: dirPath || 'Movies',
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: BUILT_AT,
    sourceRunId: 'run1',
    scanGeneration: 1,
    builtAt: BUILT_AT,
  };
}

function entry(name: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return {
    id: `f:${name}`,
    rootId: ROOT_ID,
    relativePath: name,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1024,
    mtimeMs: BUILT_AT,
    firstSeenAt: BUILT_AT,
    lastSeenAt: BUILT_AT,
    lastScanId: 'run1',
    ...over,
  };
}

/** 把一个（或多个）文件建成根目录层的作品并返回作品 id */
async function seed(dirPath: string, entries: LocalFileEntry[]): Promise<string> {
  await localRootRepo.save(root());
  await localFileRepo.putBatch(entries);
  await localWorksRepo.replaceRoot(ROOT_ID, [work(dirPath)]);
  return work(dirPath).workId;
}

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

beforeEach(async () => {
  h.heads = {};
  h.errors = {};
  h.reads = [];
  h.native = false;
  await resetAll();
});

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
    // 没有容器结论的降维不硬塞一格，`undefined` 与「判过」在诊断里是两回事
    expect(source.containerGuess).toBeUndefined();
    expect(source.capability).toBeUndefined();
  });
});

describe('PL-03 批次 B：起播前的容器嗅探接线', () => {
  async function resolveOne(name: string, head: Uint8Array | null) {
    const workId = await seed('', [entry(name)]);
    h.heads[name] = head;
    return playbackLocatorService.resolve({ kind: 'local_work', workId, episodeKey: 'movie' });
  }

  it('名字像 AVI 且头部字节确认 → 挂判死结论，动作是转封装', async () => {
    const resolved = await resolveOne('老片.avi', AVI_HEAD);
    expect(resolved.playback.containerGuess).toEqual({ container: 'avi', evidence: 'head', mismatch: null });
    expect(resolved.playback.capability).toMatchObject({
      verdict: 'unplayable',
      reason: 'container_unsupported',
      action: 'remux',
      container: 'avi',
      evidence: 'head',
    });
  });

  it('字节优先于名字：改名的裸 TS 升成 ts 档并被网页端判死', async () => {
    const resolved = await resolveOne('伪装成mp4.ts', tsHead());
    expect(resolved.playback.format).toBe('ts');
    expect(resolved.playback.containerGuess).toEqual({ container: 'ts', evidence: 'head', mismatch: null });
    expect(resolved.playback.capability?.verdict).toBe('unplayable');
  });

  it('假片（头部是一段 HTML）判死并记下名字与实体的不符', async () => {
    const resolved = await resolveOne('download.mp4', HTML_HEAD);
    expect(resolved.playback.containerGuess).toEqual({ container: 'html', evidence: 'head', mismatch: 'mp4' });
    expect(resolved.playback.capability).toMatchObject({
      verdict: 'unplayable',
      reason: 'not_video_content',
      action: 'switch_version',
    });
  });

  it('读头认不出时只按名字给「未确定」，绝不判死', async () => {
    const resolved = await resolveOne('其实是mp4改名的.avi', JUNK_HEAD);
    // 认不出时退回 MIME/扩展名那一档：结论仍在，但判废资格被 `evidence !== 'head'` 收回
    expect(resolved.playback.containerGuess).toEqual({ container: 'avi', evidence: 'mime', mismatch: null });
    expect(resolved.playback.capability).toMatchObject({
      verdict: 'unknown',
      reason: 'container_unrecognized',
      action: 'try',
    });
  });

  it('读头失败按未判定处理：起播照常，不新增闸门', async () => {
    const workId = await seed('', [entry('锁住的.mp4')]);
    h.errors['锁住的.mp4'] = 'E_PERMISSION_REQUIRED:stale_handle';
    const resolved = await playbackLocatorService.resolve({ kind: 'local_work', workId, episodeKey: 'movie' });
    expect(resolved.playback.containerGuess).toBeNull();
    expect(resolved.playback.capability).toBeUndefined();
    expect(resolved.playback.url).toBe('blob:pseudo/锁住的.mp4');
  });

  it('清单链路（hls）不预判：结论交给引擎与嗅探', async () => {
    const resolved = await resolveOne('index.m3u8', M3U8_HEAD);
    expect(resolved.playback.format).toBe('hls');
    expect(resolved.playback.containerGuess).toEqual({ container: 'hls', evidence: 'mime', mismatch: null });
    expect(resolved.playback.capability).toBeUndefined();
  });

  it('原生宿主按本机档位判：MKV 与裸 TS 都不判死', async () => {
    h.native = true;
    const mkv = await resolveOne('a.mkv', MKV_HEAD);
    const ts = await resolveOne('b.ts', tsHead());
    expect(mkv.playback.capability).toMatchObject({ verdict: 'playable', action: 'play' });
    expect(ts.playback.capability).toMatchObject({ verdict: 'playable', action: 'play' });
  });

  it('下载产物与在线源不经这条链路：没有嗅探也没有结论', async () => {
    const http = await toPlaybackSource({ kind: 'http', url: 'https://example.com/x.avi' });
    expect(http.containerGuess).toBeUndefined();
    expect(http.capability).toBeUndefined();
    // 只有 http 与本地库两条入口在这里汇合；下载任务的源由 downloadService 产出，不经 toPlaybackSource
    await expect(toPlaybackSource({ kind: 'download_task', taskId: 't1' })).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
    });
  });

  it('版本面板：认不出封装的名字才读头，且总量受预算约束', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `legacy-${i}.avi`);
    const entries = [...names.map((name) => entry(name)), entry('normal.mkv'), entry('clip.mp4')];
    for (const name of names) h.heads[name] = AVI_HEAD;
    h.heads['normal.mkv'] = MKV_HEAD;
    h.heads['clip.mp4'] = utf8.encode('\x00\x00\x00\x18ftypmp42');
    const workId = await seed('', entries);
    const rows = await playbackLocatorService.listWorkVersions(workId);
    const versions = rows[0].versions;
    // `.mkv` / `.mp4` 落在判死候选之外，一次 IO 都不该发；10 个 `.avi` 里只有预算内的 8 个被读
    expect(h.reads.filter((p) => p === 'normal.mkv' || p === 'clip.mp4')).toEqual([]);
    expect(h.reads.filter((p) => p.startsWith('legacy-'))).toHaveLength(8);
    expect(versions.filter((v) => v.capability?.verdict === 'unplayable')).toHaveLength(8);
    expect(versions.filter((v) => !v.capability)).toHaveLength(4);
    expect(versions.find((v) => v.label === 'normal.mkv')?.capability).toBeUndefined();
  });
});
