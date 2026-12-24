import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P1-4：后台线路探测的成功口径
 *
 * 旧口径「resolvePlay 有答 = 线路可播」在真机上永远停在第一条死线路（那个域名连 DNS
 * 都解析不了）。现在补第二种证据：地址空读。判死要换下一条继续探，判不出来则维持原样，
 * 免得把「探测方式受限」写成「线路挂了」。
 *
 * P0-1：探测是后台活动，必须给真实点播让路、且可被取消——
 * 否则它与用户那次点播抢同一个爬虫串行闸门，用户看到的就是「该源正忙」。
 */

const h = vi.hoisted(() => {
  const verdicts: string[] = [];
  const healthLog: Array<Record<string, unknown>> = [];
  const probe = vi.fn(async () => {
    const verdict = verdicts.shift() ?? 'alive';
    return { verdict, latencyMs: 320, status: verdict === 'dead' ? null : 206, viaProxy: true };
  });
  const resolvePlay = vi.fn(async ({ episodeId, lineId }: { episodeId: string; lineId: string }) => ({
    url: episodeId === 'demo:m1:local' ? 'file:///sdcard/x.mp4' : 'https://cdn.example.com/a.m3u8',
    isLocal: episodeId === 'demo:m1:local',
    headers: {},
    format: 'hls',
    subtitles: [],
    lineId,
    quality: null,
    expiresAt: null,
  }));
  // W4：探通之后顺手读清单拿高度，桩只回「有 1080 这一档」
  const manifestHeights: number[] = [];
  const probePlaylist = vi.fn(async () => ({
    variants: manifestHeights.map((height) => ({ resolution: { width: 1920, height }, bandwidth: 4_000_000 })),
    selected: null,
    container: 'ts',
    drmProtected: false,
    durationSec: 2700,
    segmentUrl: null,
    notes: [],
    reachable: true,
  }));
  return { verdicts, healthLog, probe, resolvePlay, manifestHeights, probePlaylist };
});

vi.mock('@/native/network', () => ({ isOnline: () => true }));

vi.mock('@/services/lineRanking', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/lineRanking')>();
  return { ...actual, rankLines: ({ lines }: { lines: unknown[] }): unknown[] => lines };
});

vi.mock('@/services/urlLivenessProbe', () => ({ probeUrlLiveness: h.probe }));

vi.mock('@/services/lineHealthService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/lineHealthService')>();
  return {
    ...actual,
    lineHealthService: {
      ...actual.lineHealthService,
      recordSuccess: (key: string): void => {
        h.healthLog.push({ kind: 'ok', key });
      },
      recordFail: (key: string, errorCode: string, opts?: { immediate?: boolean }): void => {
        h.healthLog.push({ kind: 'fail', key, errorCode, immediate: opts?.immediate });
      },
    },
  };
});

vi.mock('@/services/libraryService', () => ({ libraryService: { resolvePlay: h.resolvePlay } }));

vi.mock('@/services/downloadPreflight', () => ({ probePlaylist: h.probePlaylist }));

const { probeLines } = await import('@/services/lineProbeService');
const { lineQualityService } = await import('@/services/lineQualityService');
const { beginPlaybackDemand, endPlaybackDemand } = await import('@/services/prewarmState');

function makeCtx(episodeId = 'demo:m1:e1') {
  const lines = [
    { id: 'src-a:m1:0', mediaId: 'src-a:m1', sourceId: 'src-a', name: '线路 1', quality: null, format: 'mp4', index: 0 },
    { id: 'src-a:m1:1', mediaId: 'src-a:m1', sourceId: 'src-a', name: '线路 2', quality: null, format: 'mp4', index: 1 },
  ];
  return {
    item: { id: 'src-a:m1', sourceId: 'src-a', sourceItemId: 'm1' } as never,
    lines: lines as never,
    targetEpisode: { id: episodeId, lineId: lines[0]!.id, mediaId: 'src-a:m1' } as never,
    historyEpisodeId: null,
  };
}

describe('probeLines 的地址级证据', () => {
  beforeEach(() => {
    h.verdicts.length = 0;
    h.healthLog.length = 0;
    h.probe.mockClear();
    h.resolvePlay.mockClear();
  });

  it('首条探活判死 → 单次沉底并继续探下一条，成功落到第二条', async () => {
    h.verdicts.push('dead', 'alive');

    const result = await probeLines(makeCtx());

    expect(result).toEqual({ probedCount: 2, successLineId: 'src-a:m1:1', allFailed: false });
    expect(h.healthLog).toEqual([
      { kind: 'fail', key: 'src-a|m1|线路 1', errorCode: 'E_SOURCE_UNAVAILABLE', immediate: true },
      { kind: 'ok', key: 'src-a|m1|线路 2' },
    ]);
  });

  it('探活判不出来（unknown）仍算通过，也不给线路记失败', async () => {
    h.verdicts.push('unknown');

    const result = await probeLines(makeCtx());

    expect(result.successLineId).toBe('src-a:m1:0');
    expect(h.healthLog).toEqual([{ kind: 'ok', key: 'src-a|m1|线路 1' }]);
  });

  it('全部线路探活判死 → allFailed，且每条都单独沉底', async () => {
    h.verdicts.push('dead', 'dead');

    const result = await probeLines(makeCtx());

    expect(result).toEqual({ probedCount: 2, successLineId: null, allFailed: true });
    expect(h.healthLog.filter((r) => r.kind === 'fail')).toHaveLength(2);
  });

  it('本地已下载的地址不探活，直接算可播（零流量）', async () => {
    const result = await probeLines(makeCtx('demo:m1:local'));

    expect(result.successLineId).toBe('src-a:m1:0');
    expect(h.probe).not.toHaveBeenCalled();
    expect(h.healthLog).toEqual([{ kind: 'ok', key: 'src-a|m1|线路 1' }]);
  });
});

describe('probeLines 给点播让路 + 可取消（P0-1）', () => {
  beforeEach(() => {
    h.verdicts.length = 0;
    h.healthLog.length = 0;
    h.probe.mockClear();
    h.resolvePlay.mockClear();
  });

  it('探测自身不计入点播计数：以 demand:false 调 resolvePlay，并透传取消信号', async () => {
    const controller = new AbortController();
    await probeLines({ ...makeCtx(), signal: controller.signal });

    // 每条探测都应带上 demand:false（否则探测自己把预热的让路闸门顶开）与本轮 signal
    expect(h.resolvePlay).toHaveBeenCalled();
    for (const [args] of h.resolvePlay.mock.calls) {
      expect(args).toMatchObject({ demand: false, signal: controller.signal });
    }
  });

  it('有真实点播在途 → 整轮探测收手，一条都不探（不再抢爬虫串行闸门）', async () => {
    beginPlaybackDemand();
    try {
      const result = await probeLines(makeCtx());
      expect(result).toEqual({ probedCount: 0, successLineId: null, allFailed: false });
      expect(h.resolvePlay).not.toHaveBeenCalled();
    } finally {
      endPlaybackDemand();
    }
  });

  it('取消信号已置位 → 不再投任何一条，allFailed 保持 false（不误触兜底换源）', async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await probeLines({ ...makeCtx(), signal: controller.signal });

    expect(result).toEqual({ probedCount: 0, successLineId: null, allFailed: false });
    expect(h.resolvePlay).not.toHaveBeenCalled();
  });

  it('探测中途被取消 → 停止探下一条，已探结果不覆盖', async () => {
    const controller = new AbortController();
    // 第一条探活判死，会继续；在第二条前由 signal 掐断
    h.verdicts.push('dead');
    h.resolvePlay.mockImplementationOnce(async (args: { episodeId: string; lineId: string }) => {
      controller.abort();
      return {
        url: 'https://cdn.example.com/a.m3u8',
        isLocal: false,
        headers: {},
        format: 'hls',
        subtitles: [],
        lineId: args.lineId,
        quality: null,
        expiresAt: null,
      };
    });

    const result = await probeLines({ ...makeCtx(), signal: controller.signal });

    // 第一条照常探（判死沉底），第二条因 signal.aborted 不再投
    expect(result.probedCount).toBe(1);
    expect(result.successLineId).toBeNull();
    expect(h.resolvePlay).toHaveBeenCalledTimes(1);
  });
});

/**
 * W4：探通的线路顺手读一次清单，把最高变体高度记进画质记忆。
 * 搜索页的画质角标与排序全靠这些攒出来的证据，所以「探活判死的线路不探清单」和
 * 「清单读不出高度就不写」两条围栏也要钉住——写脏一次，排序会长期信它。
 */
describe('probeLines 顺手记档画质（W4）', () => {
  beforeEach(() => {
    h.verdicts.length = 0;
    h.healthLog.length = 0;
    h.manifestHeights.length = 0;
    h.probe.mockClear();
    h.resolvePlay.mockClear();
    h.probePlaylist.mockClear();
    lineQualityService.__reset();
  });

  it('探通即记档，取清单里的最高变体', async () => {
    h.manifestHeights.push(720, 1080);

    const result = await probeLines(makeCtx());

    expect(result.successLineId).toBe('src-a:m1:0');
    expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 1')).toBe(3);
  });

  it('判死的线路不再花一次清单请求', async () => {
    h.verdicts.push('dead', 'alive');
    h.manifestHeights.push(2160);

    await probeLines(makeCtx());

    expect(h.probePlaylist).toHaveBeenCalledTimes(1);
    expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 1')).toBe(0);
    expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 2')).toBe(4);
  });

  it('清单里读不出高度（非 master / 无 RESOLUTION）不写脏档', async () => {
    h.manifestHeights.length = 0;

    await probeLines(makeCtx());

    expect(h.probePlaylist).toHaveBeenCalledTimes(1);
    expect(lineQualityService.viewOf('src-a', 'm1')).toBeNull();
  });

  it('本地已下载的地址不探清单', async () => {
    await probeLines(makeCtx('demo:m1:local'));

    expect(h.probePlaylist).not.toHaveBeenCalled();
  });
});

