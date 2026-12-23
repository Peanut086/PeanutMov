/**
 * 源体检单测（F05）
 *
 * 钉的是三条「界面会拿它做决定」的口径，不是各适配器的行为：
 * 1. 断层停在哪层就只报哪层，但**超时 / 探不出只记警告**——写成死源会让搜索候选
 *    （`libraryService.searchCandidate`）误剔一个其实能用的源；
 * 2. 全程按后台活动走：`resolvePlay` 必须 `demand:false`，离线时零请求；
 * 3. 报告里没有地址也没有凭据，结论只进 KV 短期缓存，过期即不再回显。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  online: true,
  checkHealth: vi.fn(),
  browse: vi.fn(),
  getDetail: vi.fn(),
  resolvePlay: vi.fn(),
  liveness: vi.fn(),
  manifest: vi.fn(),
}));

vi.mock('@/native/network', () => ({ isOnline: () => h.online }));
vi.mock('@/services/sourceService', () => ({ sourceService: { checkHealth: h.checkHealth } }));
vi.mock('@/services/libraryService', () => ({
  libraryService: { browse: h.browse, getDetail: h.getDetail, resolvePlay: h.resolvePlay },
}));
vi.mock('@/services/urlLivenessProbe', () => ({ probeUrlLiveness: h.liveness }));
// 格式判定要真跑（DASH / SAMPLE-AES 的规则本身就在这层），只掐掉那次 fetch
vi.mock('@/player/sourceGuard', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/player/sourceGuard');
  return { ...actual, preflightManifest: h.manifest };
});

import { KV_KEY_SOURCE_PREFLIGHT } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { AppError } from '@/shared/errors';
import { sourcePreflightService } from '@/services/sourcePreflightService';
import { resetAll } from './helpers';
import type { Episode, MediaDetail, MediaItem, PlayLine, PlaybackSource, Source } from '@/types';

const NOW = 1_700_000_000_000;
const HLS_URL = 'https://cdn.example.com/a.m3u8';
const CLEAN_MANIFEST = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nseg.ts\n#EXT-X-ENDLIST\n';

function sourceOf(over: Partial<Source> = {}): Source {
  return {
    id: 'src-a',
    key: 'k-a',
    name: '采集站甲',
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: 'https://spider.example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const ITEM = {
  id: 'src-a:m1',
  sourceId: 'src-a',
  sourceItemId: 'm1',
  title: '庆余年 第二季',
  type: 'series',
} as MediaItem;
const LINE = {
  id: 'src-a:m1:0',
  mediaId: 'src-a:m1',
  sourceId: 'src-a',
  name: '线路1',
  quality: '1080P',
  format: 'hls',
  index: 0,
} as PlayLine;
const EPISODE = { id: 'src-a:m1:0:e2', mediaId: 'src-a:m1', lineId: LINE.id, number: 2 } as Episode;

/** 铺一条「五层全通」的通路，个别用例再单独改某一档 */
function happyPath(over: Partial<PlaybackSource> = {}): void {
  h.checkHealth.mockResolvedValue({
    'src-a': { sourceId: 'src-a', health: 'ok', checkedAt: NOW, latencyMs: 120, error: null },
  });
  h.browse.mockResolvedValue({ items: [ITEM], page: 1, pageSize: 5, total: 1, hasMore: false });
  h.getDetail.mockResolvedValue({ item: ITEM, lines: [LINE], episodes: [EPISODE] } as MediaDetail);
  h.resolvePlay.mockResolvedValue({
    url: HLS_URL,
    isLocal: false,
    headers: { Referer: 'https://spider.example.com' },
    format: 'hls',
    subtitles: [],
    lineId: LINE.id,
    quality: '1080P',
    expiresAt: null,
    ...over,
  } as PlaybackSource);
  h.liveness.mockResolvedValue({ verdict: 'alive', latencyMs: 90, status: 206, viaProxy: true });
  h.manifest.mockResolvedValue(CLEAN_MANIFEST);
}

function statusOf(report: Awaited<ReturnType<typeof sourcePreflightService.run>>, level: string) {
  return report.steps.find((row) => row.level === level)?.status;
}

describe('sourcePreflightService 分层结论', () => {
  beforeEach(async () => {
    await resetAll();
    vi.clearAllMocks();
    h.online = true;
  });

  it('五层全通过：给出可用结论并落 KV 缓存', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();

    const report = await sourcePreflightService.run('src-a');

    expect(report.steps.map((row) => row.level)).toEqual(['connect', 'browse', 'detail', 'line', 'format']);
    expect(report.steps.every((row) => row.status === 'pass')).toBe(true);
    expect(report.verdict).toBe('usable');
    expect(report.sampleTitle).toBe('庆余年 第二季');

    const cached = await sourcePreflightService.listCached();
    expect(cached.map((row) => row.sourceId)).toEqual(['src-a']);
    await expect(kvRepo.get<unknown>(KV_KEY_SOURCE_PREFLIGHT)).resolves.toHaveProperty('src-a');
  });

  it('报告里没有地址、没有请求头（外发面只有数量与档位）', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();

    const report = await sourcePreflightService.run('src-a');
    const text = JSON.stringify(report);
    for (const leak of ['cdn.example.com', HLS_URL, 'Referer', 'spider.example.com', 'm3u8', 'seg.ts']) {
      expect(text).not.toContain(leak);
    }
  });

  it('列表跑不出结果（源侧超时）记待复检，不写成死源', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.browse.mockRejectedValue(new AppError('E_TIMEOUT', '源响应超时（75 秒）'));

    const report = await sourcePreflightService.run('src-a');
    const browse = report.steps.find((row) => row.level === 'browse');

    expect(browse?.status).toBe('warn');
    expect(browse?.message).toContain('源响应超时');
    expect(report.verdict).toBe('degraded');
    expect(report.summary).toContain('复检');
    expect(statusOf(report, 'detail')).toBe('skip');
    expect(h.resolvePlay).not.toHaveBeenCalled();
  });

  it('取址时源正忙：线路层记待复检，不当成地址挂了', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.resolvePlay.mockRejectedValue(new AppError('E_SOURCE_BUSY', '该源正忙，上一次请求还没跑完'));

    const report = await sourcePreflightService.run('src-a');
    const line = report.steps.find((row) => row.level === 'line');

    expect(line?.status).toBe('warn');
    expect(report.verdict).toBe('degraded');
    expect(statusOf(report, 'format')).toBe('skip');
  });

  it('上游报错原文带地址时只留成因：签名串与域名都不进报告', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    // 探活侧的 error.message 是结构化的上游原文（实测会把 jar 下载地址整段带出来），
    // 而 toErrorShape 会把普通异常收敛成通用文案——漏点在前者。
    h.checkHealth.mockResolvedValue({
      'src-a': {
        sourceId: 'src-a',
        health: 'unreachable',
        checkedAt: NOW,
        latencyMs: 777,
        error: {
          code: 'E_NETWORK',
          message: '爬虫加载失败: IOException: 下载内容不是有效 jar：https://agit.ai/x/83.jar?token=SECRET777',
          detail: null,
          retryable: true,
          httpStatus: null,
        },
      },
    });

    const report = await sourcePreflightService.run('src-a');
    const text = JSON.stringify(report);
    const connect = report.steps.find((row) => row.level === 'connect');

    expect(connect?.status).toBe('fail');
    expect(connect?.message).toContain('爬虫加载失败');
    expect(connect?.message).toContain('（地址已隐去）');
    for (const leak of ['SECRET777', 'agit.ai', '83.jar', 'token=']) {
      expect(text).not.toContain(leak);
    }
    expect(report.summary).not.toContain('SECRET777');
  });

  it('接口判死：后续四层不试，结论不可用', async () => {
    await sourceRepo.save(sourceOf());
    h.checkHealth.mockResolvedValue({
      'src-a': {
        sourceId: 'src-a',
        health: 'unreachable',
        checkedAt: NOW,
        latencyMs: 3000,
        error: { code: 'E_NETWORK', message: '源站无法连接', detail: null, retryable: true, httpStatus: null },
      },
    });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'connect')).toBe('fail');
    expect(report.verdict).toBe('unusable');
    expect(report.steps.filter((row) => row.status === 'skip')).toHaveLength(4);
    expect(h.browse).not.toHaveBeenCalled();
    expect(h.resolvePlay).not.toHaveBeenCalled();
  });

  it('探活超时只记警告，并且继续往下试', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.checkHealth.mockResolvedValue({
      'src-a': {
        sourceId: 'src-a',
        health: 'timeout',
        checkedAt: NOW,
        latencyMs: 3000,
        error: { code: 'E_TIMEOUT', message: '探活超时', detail: null, retryable: true, httpStatus: null },
      },
    });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'connect')).toBe('warn');
    expect(report.summary).toContain('复检');
    expect(h.browse).toHaveBeenCalled();
    expect(report.verdict).toBe('degraded');
  });

  it('列表空壳：算警告不算不通过，也不谎称有几条', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.browse.mockResolvedValue({ items: [], page: 1, pageSize: 5, total: 0, hasMore: false });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'browse')).toBe('warn');
    expect(report.verdict).toBe('degraded');
    expect(report.sampleTitle).toBeNull();
    expect(statusOf(report, 'detail')).toBe('skip');
    expect(h.getDetail).not.toHaveBeenCalled();
  });

  it('详情解不出集：判不可用并停在断层，不碰取址', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.getDetail.mockResolvedValue({ item: ITEM, lines: [], episodes: [] } as MediaDetail);

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'detail')).toBe('fail');
    expect(report.verdict).toBe('unusable');
    expect(report.steps.find((row) => row.level === 'detail')?.message).toContain('线路 0');
    expect(h.resolvePlay).not.toHaveBeenCalled();
  });

  it('取址成功但地址取不到字节：源本身仍算可用面，只是线路断层', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.liveness.mockResolvedValue({ verdict: 'dead', latencyMs: 400, status: 404, viaProxy: false });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'line')).toBe('fail');
    expect(report.verdict).toBe('degraded');
    expect(report.summary).toContain('线路取字节');
  });

  it('地址探不出（被 CORS 挡）记警告，绝不写成线路挂了', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.liveness.mockResolvedValue({ verdict: 'unknown', latencyMs: 400, status: null, viaProxy: true });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'line')).toBe('warn');
    expect(report.steps.find((row) => row.level === 'line')?.message).toContain('探不出');
  });

  it('取到的是本地产物：线路与格式都不参与在线体检', async () => {
    await sourceRepo.save(sourceOf());
    happyPath({ url: 'file:///sdcard/Movies/1.mp4', isLocal: true });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'line')).toBe('skip');
    expect(statusOf(report, 'format')).toBe('skip');
    expect(h.liveness).not.toHaveBeenCalled();
    expect(report.verdict).toBe('usable');
  });

  it('DASH 清单：格式层判不通过，且不必再去取清单正文', async () => {
    await sourceRepo.save(sourceOf());
    happyPath({ url: 'https://cdn.example.com/manifest.mpd' });

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'format')).toBe('fail');
    expect(report.verdict).toBe('degraded');
    expect(h.manifest).not.toHaveBeenCalled();
  });

  it('清单正文取不回时不判 DRM，只提示未取回', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.manifest.mockResolvedValue(null);

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'format')).toBe('warn');
    expect(report.steps.find((row) => row.level === 'format')?.message).toContain('不当成 DRM');
  });

  it('清单里是 SAMPLE-AES：按受保护内容判不通过', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    h.manifest.mockResolvedValue('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:10,\nseg.ts\n');

    const report = await sourcePreflightService.run('src-a');

    expect(statusOf(report, 'format')).toBe('fail');
    expect(report.steps.find((row) => row.level === 'format')?.message).toContain('保护');
  });

  it('探测一律按后台活动走：resolvePlay 传 demand:false', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();

    await sourcePreflightService.run('src-a');

    expect(h.resolvePlay.mock.calls[0]?.[0]).toMatchObject({
      mediaId: 'src-a:m1',
      episodeId: 'src-a:m1:0:e2',
      lineId: 'src-a:m1:0',
      demand: false,
    });
  });

  it('离线：一份未出结论的报告，零请求', async () => {
    await sourceRepo.save(sourceOf());
    h.online = false;

    const report = await sourcePreflightService.run('src-a');

    expect(report.verdict).toBe('unknown');
    expect(report.steps).toHaveLength(1);
    expect(report.steps[0]?.status).toBe('skip');
    expect(h.checkHealth).not.toHaveBeenCalled();
    expect(h.browse).not.toHaveBeenCalled();
  });

  it('源不存在时报错，不写缓存', async () => {
    await expect(sourcePreflightService.run('nope')).rejects.toMatchObject({ code: 'E_SOURCE_UNAVAILABLE' });
    await expect(sourcePreflightService.listCached()).resolves.toEqual([]);
  });
});

describe('sourcePreflightService 批量与缓存', () => {
  beforeEach(async () => {
    await resetAll();
    vi.clearAllMocks();
    h.online = true;
  });

  it('批量只跑启用源：单源整体抛飞只影响它那一条，进度按完成数递增', async () => {
    await sourceRepo.save(sourceOf());
    await sourceRepo.save(sourceOf({ id: 'src-b', key: 'k-b', name: '采集站乙' }));
    await sourceRepo.save(sourceOf({ id: 'src-c', key: 'k-c', name: '已禁用站', enabled: false }));
    h.checkHealth.mockImplementation(async (ids?: string[]) => {
      const id = ids?.[0] ?? 'src-a';
      return { [id]: { sourceId: id, health: 'ok', checkedAt: NOW, latencyMs: 120, error: null } };
    });
    h.browse.mockImplementation(async (query: { sourceId: string }) => ({
      items: [{ ...ITEM, id: `${query.sourceId}:m1`, sourceId: query.sourceId }],
      page: 1,
      pageSize: 5,
      total: 1,
      hasMore: false,
    }));
    h.getDetail.mockResolvedValue({ item: ITEM, lines: [LINE], episodes: [EPISODE] } as MediaDetail);
    h.resolvePlay.mockImplementation(async ({ mediaId }: { mediaId: string }) => ({
      url: mediaId === 'src-b:m1' ? 'https://boom.example.com/x.m3u8' : HLS_URL,
      isLocal: false,
      headers: {},
      format: 'hls',
      subtitles: [],
      lineId: LINE.id,
      quality: null,
      expiresAt: null,
    }));
    h.manifest.mockResolvedValue(CLEAN_MANIFEST);
    h.liveness.mockImplementation(async (url: string) => {
      if (url.includes('boom')) throw new Error('探测模块自己炸了');
      return { verdict: 'alive', latencyMs: 90, status: 206, viaProxy: true };
    });

    const seen: Array<{ done: number; total: number }> = [];
    const reports = await sourcePreflightService.runMany({
      onProgress: (done, total) => seen.push({ done, total }),
    });

    expect(reports.map((row) => row.sourceId).sort()).toEqual(['src-a', 'src-b']);
    expect(seen).toHaveLength(2);
    expect(seen.map((row) => row.done).sort()).toEqual([1, 2]);
    expect(seen.every((row) => row.total === 2)).toBe(true);
    // 意外抛错写成这一条的警告（不冒领「源挂了」），且不带走整批
    const broken = reports.find((row) => row.sourceId === 'src-b');
    expect(broken?.verdict).toBe('degraded');
    expect(broken?.steps.map((row) => row.level)).toEqual(['connect']);
    expect(broken?.summary).toContain('复检');
    expect(reports.find((row) => row.sourceId === 'src-a')?.verdict).toBe('usable');
  });

  it('批量取消：抛 E_ABORTED，且不落半截结论', async () => {
    await sourceRepo.save(sourceOf());
    await sourceRepo.save(sourceOf({ id: 'src-b', key: 'k-b', name: '采集站乙' }));
    happyPath();
    const controller = new AbortController();
    h.browse.mockImplementation(async () => {
      controller.abort();
      return { items: [ITEM], page: 1, pageSize: 5, total: 1, hasMore: false };
    });

    await expect(sourcePreflightService.runMany({ signal: controller.signal })).rejects.toMatchObject({
      code: 'E_ABORTED',
    });
    await expect(sourcePreflightService.listCached()).resolves.toEqual([]);
  });

  it('信号已中止时直接抛错，一个请求都不发', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    const controller = new AbortController();
    controller.abort();

    await expect(sourcePreflightService.run('src-a', { signal: controller.signal })).rejects.toMatchObject({
      code: 'E_ABORTED',
    });
    expect(h.checkHealth).not.toHaveBeenCalled();
  });

  it('过期的缓存结论不再回显（10 分钟口径）', async () => {
    await sourceRepo.save(sourceOf());
    happyPath();
    const report = await sourcePreflightService.run('src-a');
    await kvRepo.set(KV_KEY_SOURCE_PREFLIGHT, {
      'src-a': { ...report, checkedAt: Date.now() - 11 * 60 * 1000 },
    });

    await expect(sourcePreflightService.listCached()).resolves.toEqual([]);
  });

  it('缓存里形状不对的旧数据被丢掉而不是让页面炸', async () => {
    await kvRepo.set(KV_KEY_SOURCE_PREFLIGHT, {
      'src-a': { sourceId: 'src-a' },
      'src-b': '不是对象',
      'src-c': { sourceId: 'src-c', checkedAt: Date.now(), verdict: '乱写', steps: [{ level: 'nope' }, null] },
    });

    const rows = await sourcePreflightService.listCached();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.verdict).toBe('unknown');
    expect(rows[0]?.steps).toEqual([]);
  });

  it('重测覆盖同一源的旧结论，单源失效只清那一条', async () => {
    await sourceRepo.save(sourceOf());
    await sourceRepo.save(sourceOf({ id: 'src-b', key: 'k-b', name: '采集站乙' }));
    happyPath();
    await sourcePreflightService.runMany();
    expect((await sourcePreflightService.listCached()).length).toBe(2);

    await sourcePreflightService.invalidate(['src-a']);
    expect((await sourcePreflightService.listCached()).map((row) => row.sourceId)).toEqual(['src-b']);

    await sourcePreflightService.invalidate();
    await expect(sourcePreflightService.listCached()).resolves.toEqual([]);
  });
});
