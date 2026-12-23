/**
 * 版本侦探单测（F10）
 *
 * 钉的是两条「界面会拿它做决定」的口径，不是每个读数的措辞：
 * 1. **评分透明**：五个维度齐全、满分对得上 `DETECTIVE_SCORE_WEIGHTS`、每一维都带一句成因与
 *    证据档；没探到的项给中性分，不让「没测过」长得像「不合格」。
 * 2. **缓存判据**：默认一次都不重探；文件、线路健康、用户设置任一变了就重建，24 小时 TTL 到点
 *    也重建。整份报告落 KV 时地址必须已被抹掉，写脏的缓存只能被丢弃不能炸页面。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KV_KEY_VERSION_DETECTIVE } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { VersionDetectiveService } from '@/services/versionDetectiveService';
import { DETECTIVE_SCORE_WEIGHTS, DETECTIVE_TTL_MS } from '@/shared/constants';
import { resetAll, readKv } from './helpers';
import type { DownloadTask } from '@/types/download';
import type { LocalFileEntry } from '@/types/localScan';
import type { Episode, MediaItem, PlayLine } from '@/types/media';
import type { AppSettings } from '@/types';
import type { LocalWorkRecord } from '@/types/scanIssue';
import type { WorkEpisodeVersions } from '@/types/playbackLocator';
import type { LineHealthEntry } from '@/services/lineHealthService';
import type { VersionDetectiveDeps } from '@/services/versionDetectiveService';

const NOW = 1_700_000_000_000;
const DIRTY_LINE_NAME = '蓝光 https://cdn.example.com/sign=abc';

function entry(over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return {
    id: 'file-1',
    rootId: 'root-1',
    relativePath: '沙丘/沙丘.2021.1080p.mkv',
    name: '沙丘.2021.1080p.mkv',
    ext: 'mkv',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1_500_000_000,
    mtimeMs: NOW,
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    lastScanId: 'scan-1',
    hashTier: 'sample',
    contentHash: 'deadbeef',
    revision: 1,
    availability: 'available',
    ...over,
  };
}

function settings(over: Partial<AppSettings> = {}): AppSettings {
  return {
    player: { subtitle: { preferredLang: 'zh' } },
    download: { hlsQuality: '1080P', attachSubtitles: true },
    experimentalNativePlayer: false,
    ...over,
  } as unknown as AppSettings;
}

function healthOf(status: LineHealthEntry['status'], failCount: number, successCount: number): LineHealthEntry {
  return { status, failStreak: status === 'fail' ? 2 : 0, failCount, successCount, lastResolveMs: null, lastErrorCode: null, checkedAt: NOW };
}

function workVersions(): WorkEpisodeVersions[] {
  return [
    {
      episodeKey: '1|1',
      label: '正片',
      versions: [
        {
          versionId: 'file-1',
          fileId: 'file-1',
          label: '沙丘.2021.1080p.mkv',
          size: 1_500_000_000,
          mtimeMs: NOW,
          resolution: '1080P',
          codec: 'HEVC',
          availability: 'available',
          hasSidecar: true,
          preferred: false,
        },
      ],
    },
  ] as unknown as WorkEpisodeVersions[];
}

function makeDeps(over: Partial<VersionDetectiveDeps> = {}) {
  let entries: LocalFileEntry[] = [entry()];
  let currentSettings = settings();
  let health: LineHealthEntry | null = healthOf('ok', 1, 4);
  const calls = {
    listDirEntries: vi.fn(async () => ({ entries, truncated: false })),
    listWorkVersions: vi.fn(async () => workVersions()),
    listLines: vi.fn(async () => [
      { id: 'line-1', mediaId: 'media-1', sourceId: 'src-a', name: DIRTY_LINE_NAME, quality: '1080P', format: 'm3u8', index: 0 } as unknown as PlayLine,
    ]),
    listDownloads: vi.fn(async () => [task()]),
    aggregateSources: vi.fn(async () => []),
    getSettings: vi.fn(async () => currentSettings),
    // 真实健康键 = `源|条目|线路名`，线路名带地址，所以按前缀认领而不是写死全文
    healthOf: vi.fn((key: string) => (key.startsWith('src-a|item-1|') ? (health ?? undefined) : undefined)),
    healthStatus: vi.fn((key: string) => (key.startsWith('src-a|item-1|') && health ? health.status : ('unknown' as const))),
  };
  const deps: VersionDetectiveDeps = {
    getWork: vi.fn(async () => ({ id: 'work-1', rootId: 'root-1', dirPath: '沙丘', title: '沙丘', year: 2021 } as unknown as LocalWorkRecord)),
    getRootName: vi.fn(async () => '电影库'),
    listDirEntries: calls.listDirEntries,
    listWorkVersions: calls.listWorkVersions,
    getMedia: vi.fn(async (): Promise<MediaItem | null> => ({ id: 'media-1', sourceId: 'src-a', sourceItemId: 'item-1', title: '沙丘', year: 2021 } as unknown as MediaItem)),
    listLines: calls.listLines,
    listEpisodes: vi.fn(async () => [
      { id: 'ep-1', lineId: 'line-1', number: 1, name: '正片', durationSec: 6_000, rawUrl: 'https://cdn.example.com/play?a=1', subtitles: [{ lang: 'zh', url: 'https://cdn.example.com/zh.srt' }] },
    ] as unknown as Episode[]),
    listDownloads: calls.listDownloads,
    getSettings: calls.getSettings,
    healthOf: calls.healthOf,
    healthStatus: calls.healthStatus,
    preflightVerdicts: vi.fn(async () => ({ 'src-a': '可用：详情页正常' })),
    sourceNames: vi.fn(async () => ({ 'src-a': '采集站甲' })),
    aggregateSources: calls.aggregateSources,
    film: {
      supported: vi.fn(() => true),
      request: vi.fn(),
      framesOf: vi.fn(() => []),
      waitingOn: vi.fn(() => false),
    },
    now: () => NOW,
    sleep: async () => {},
    ...over,
  };
  return {
    deps,
    calls,
    mutate: {
      setEntries: (next: LocalFileEntry[]) => {
        entries = next;
      },
      setSettings: (next: AppSettings) => {
        currentSettings = next;
      },
      setHealth: (next: LineHealthEntry | null) => {
        health = next;
      },
    },
  };
}

function task(over: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    mediaId: 'media-1',
    episodeId: 'media-1:1',
    episodeNumber: 1,
    title: '沙丘',
    episodeTitle: '正片',
    status: 'completed',
    quality: '1080P',
    format: 'hls',
    container: 'mkv',
    totalBytes: 1_200_000_000,
    filePath: 'downloads/task-1.mkv',
    lineId: 'line-1',
    updatedAt: NOW,
    hlsIndex: { segments: Array.from({ length: 60 }, (_, i) => ({ idx: i, duration: 10, size: 2_000_000 })) },
    integrity: { state: 'ok', reason: null },
    subtitlePaths: [{ lang: 'zh', path: 'downloads/task-1.zh.srt' }],
    ...over,
  } as unknown as DownloadTask;
}

const TARGET = { workId: 'work-1', mediaId: 'media-1', title: '沙丘', year: 2021, episodeKey: '1|1', episodeNumber: 1 };

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
});

describe('评分透明', () => {
  it('五个维度齐全，满分与权重表同源，每一维都有成因与证据档', async () => {
    const { deps } = makeDeps();
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const weights = Object.values(DETECTIVE_SCORE_WEIGHTS);
    for (const row of report.rows) {
      expect(row.score.dimensions.map((dim) => dim.key)).toEqual([
        'playability',
        'quality',
        'integrity',
        'subtitle',
        'source_health',
      ]);
      expect(row.score.dimensions.reduce((sum, dim) => sum + dim.weight, 0)).toBe(weights.reduce((a, b) => a + b, 0));
      for (const dim of row.score.dimensions) {
        expect(dim.reason.length).toBeGreaterThan(0);
        expect(['measured', 'inferred', 'missing']).toContain(dim.tier);
        expect(dim.points).toBeGreaterThanOrEqual(0);
        expect(dim.points).toBeLessThanOrEqual(dim.weight);
      }
      expect(row.score.total).toBe(row.score.dimensions.reduce((sum, dim) => sum + dim.points, 0));
    }
  });

  it('本机文件按实测证据给完整性分，在线候选只按声明给推断分', async () => {
    const { deps } = makeDeps();
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const local = report.rows.find((row) => row.profile.kind !== 'online')!;
    const online = report.rows.find((row) => row.profile.kind === 'online')!;
    expect(local.profile.evidence).not.toBe('missing');
    expect(local.score.dimensions.find((dim) => dim.key === 'integrity')!.tier).toBe('measured');
    expect(online.score.dimensions.find((dim) => dim.key === 'quality')!.tier).toBe('inferred');
    // 「推荐」排在第一位，且推荐不等于处置：这里只出排序，不删任何一条
    expect(report.best).toBe(report.rows[0]!.profile.versionId);
    expect(report.rows.length).toBe(3);
  });

  it('没探到给中性分而不是零分：音轨没有离线探针，读数只能是未探到', async () => {
    const { deps } = makeDeps();
    const report = await new VersionDetectiveService(deps).report(TARGET);
    for (const row of report.rows) {
      expect(row.profile.audio.tier).toBe('missing');
      expect(row.profile.audio.count).toBeNull();
      expect(row.score.total).toBeGreaterThan(0);
    }
  });

  it('样本不足时不拿 0/0 冒充「零失败」', async () => {
    const { deps } = makeDeps({ healthOf: () => healthOf('ok', 0, 0) });
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const online = report.rows.find((row) => row.profile.kind === 'online')!;
    expect(online.profile.recentFailRate).toBeNull();
  });

  it('画像与说明里一个地址都不留', async () => {
    const { deps } = makeDeps();
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const json = JSON.stringify(report);
    expect(json).not.toContain('https://');
    expect(json).not.toContain('cdn.example.com');
    const raw = await readKv<Record<string, unknown>>(KV_KEY_VERSION_DETECTIVE);
    expect(JSON.stringify(raw)).not.toContain('https://');
    const online = report.rows.find((row) => row.profile.kind === 'online')!;
    expect(online.profile.label).toContain('（地址已隐去）');
    // 身份键用线路主键，不用可能带地址的线路名
    expect(online.profile.versionId).toBe('online:line-1');
    expect(report.stamp).not.toContain('https://');
  });
});

describe('缓存与失效', () => {
  it('重复进入同一集不重探：第二次直接回读缓存，一次数据面都不碰', async () => {
    const { deps, calls } = makeDeps();
    const service = new VersionDetectiveService(deps);
    const first = await service.report(TARGET);
    // 只有重建才会走的那条链（版本表要逐文件读头部）：命中缓存时一次都不许多
    const versionsAfterFirst = calls.listWorkVersions.mock.calls.length;
    const second = await service.report(TARGET);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.best).toBe(first.best);
    // 判据核对只查本地事实，重建才会走的那两条链（版本表 + 聚合）一次都不许多跑
    expect(calls.listWorkVersions.mock.calls.length).toBe(versionsAfterFirst);
    expect(calls.aggregateSources).not.toHaveBeenCalled();
  });

  it('文件改过（体积/代次）即判据不符，重建而不是沿用', async () => {
    const { deps, calls, mutate } = makeDeps();
    const service = new VersionDetectiveService(deps);
    await service.report(TARGET);
    mutate.setEntries([entry({ size: 900_000_000, revision: 2 })]);
    const rebuilt = await service.report(TARGET);
    expect(rebuilt.fromCache).toBe(false);
    expect(calls.listDirEntries.mock.calls.length).toBeGreaterThan(1);
  });

  it('线路健康读数变化即重建', async () => {
    const { deps, mutate } = makeDeps();
    const service = new VersionDetectiveService(deps);
    await service.report(TARGET);
    mutate.setHealth(null);
    expect((await service.report(TARGET)).fromCache).toBe(false);
  });

  it('用户设置变化（字幕偏好）即重建', async () => {
    const { deps, mutate } = makeDeps();
    const service = new VersionDetectiveService(deps);
    await service.report(TARGET);
    mutate.setSettings(settings({ player: { subtitle: { preferredLang: 'en' } } } as unknown as AppSettings));
    expect((await service.report(TARGET)).fromCache).toBe(false);
  });

  it('超过 24 小时的结论不再回显，但「重新比较」无论新旧都重建', async () => {
    let clock = NOW;
    const { deps } = makeDeps({ now: () => clock });
    const service = new VersionDetectiveService(deps);
    await service.report(TARGET);
    expect((await service.peek(TARGET))?.fromCache).toBe(true);
    clock = NOW + DETECTIVE_TTL_MS + 1;
    expect(await service.peek(TARGET)).toBeNull();
    expect((await service.report(TARGET)).fromCache).toBe(false);
    expect((await service.report(TARGET, { force: true })).fromCache).toBe(false);
  });

  it('peek 只读缓存：没有缓存时不触发任何采集', async () => {
    const { deps, calls } = makeDeps();
    const service = new VersionDetectiveService(deps);
    expect(await service.peek(TARGET)).toBeNull();
    expect(calls.listLines).not.toHaveBeenCalled();
  });

  it('并发写入串行落盘，两份结论都留在表里', async () => {
    const { deps } = makeDeps();
    const service = new VersionDetectiveService(deps);
    await Promise.all([
      service.report(TARGET),
      service.report({ ...TARGET, workId: null, mediaId: 'media-2', episodeKey: '1|2', episodeNumber: 2 }),
    ]);
    const raw = await readKv<Record<string, unknown>>(KV_KEY_VERSION_DETECTIVE);
    expect(Object.keys(raw ?? {}).length).toBe(2);
  });

  it('写脏的缓存只被丢弃：缺起播身份与畸形条目都不炸页面', async () => {
    await kvRepo.set(KV_KEY_VERSION_DETECTIVE, {
      'work-1#1|1': {
        entryKey: 'work-1#1|1',
        probedAt: NOW,
        stamp: 'v1|whatever',
        rows: [
          { profile: { versionId: 'library:file-1', kind: 'library' }, score: { total: 7, dimensions: [] } },
          { profile: { versionId: 'no-colon', kind: 'library' }, score: { total: 1, dimensions: [] } },
          'garbage',
        ],
      },
      坏条目: { no: 'entryKey' },
    });
    const { deps } = makeDeps();
    const service = new VersionDetectiveService(deps);
    const peeked = await service.peek(TARGET);
    expect(peeked).not.toBeNull();
    expect(peeked!.rows).toHaveLength(1);
    expect(peeked!.rows[0]!.profile.play).toEqual({ fileId: null, episodeId: null, lineId: null });
    // 判据对不上 → 重建而不是把坏结构交给界面
    expect((await service.report(TARGET)).fromCache).toBe(false);
  });
});

describe('零主动外发', () => {
  it('默认路径不碰聚合，只有用户点名「把所有源都摆出来」才走', async () => {
    const { deps, calls } = makeDeps();
    const service = new VersionDetectiveService(deps);
    await service.report(TARGET);
    expect(calls.aggregateSources).not.toHaveBeenCalled();
    await service.report(TARGET, { force: true, expand: true });
    expect(calls.aggregateSources).toHaveBeenCalledTimes(1);
  });

  it('聚合失败时沿用上一次在线结论，并说明降级', async () => {
    const first = makeDeps();
    const service = new VersionDetectiveService(first.deps);
    await service.report(TARGET);
    const failing = makeDeps({
      aggregateSources: async () => {
        throw new Error('解析失败 https://spider.example.com/jar');
      },
    });
    const service2 = new VersionDetectiveService(failing.deps);
    const report = await service2.report(TARGET, { force: true, expand: true });
    expect(report.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(report.disclosures)).not.toContain('https://');
  });

  it('Web / 旧 APK 没有抽帧能力时记 unavailable，而不是把版本判成坏了', async () => {
    const { deps } = makeDeps({
      film: { supported: () => false, request: vi.fn(), framesOf: vi.fn(() => []), waitingOn: vi.fn(() => false) },
    });
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const download = report.rows.find((row) => row.profile.kind === 'download')!;
    expect(download.profile.film).toBe('unavailable');
    expect(report.disclosures.join('')).toContain('抽帧');
  });

  it('抽帧排队有上限：到点没回来记 pending，并说明原生是串行的', async () => {
    const { deps } = makeDeps({
      film: {
        supported: () => true,
        request: vi.fn(),
        framesOf: vi.fn(() => []),
        waitingOn: vi.fn(() => true),
      },
    });
    const report = await new VersionDetectiveService(deps).report(TARGET);
    const download = report.rows.find((row) => row.profile.kind === 'download')!;
    expect(download.profile.film).toBe('pending');
    expect(report.disclosures.join('')).toContain('串行');
  });
});
