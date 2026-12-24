/**
 * 离线片单服务单测（F04）
 *
 * 钉的是界面与隐私会直接依赖的四条口径，不是各复用服务的内部行为：
 * 1. **未确认不入队**：`buildDraft` 全程只读，`createBatch` 只在 `confirmPlan` 里被调；
 * 2. **预算收口在取址之前**：集数 / 时长 / 队列余数任一命中就停，之后只为选中的集付取址；
 * 3. **估不出要说估不出**：`estimatedBytes` 为 `null` 而不是 0，未知集单列计数并披露；
 * 4. **地址不落库、不进日志**：草稿与台账行、`lastError` 里都不出现 `https://`（同 F05 的单点抹址）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  online: true,
  getItem: vi.fn(),
  ensureEpisodes: vi.fn(),
  toDownloadInputs: vi.fn(),
  preflight: vi.fn(),
  createBatch: vi.fn(),
  getSeriesProgress: vi.fn(),
  listMarks: vi.fn(),
}));

vi.mock('@/native/network', () => ({ isOnline: () => h.online }));
vi.mock('@/services/libraryService', () => ({
  libraryService: {
    getItem: h.getItem,
    ensureEpisodes: h.ensureEpisodes,
    toDownloadInputs: h.toDownloadInputs,
  },
}));
vi.mock('@/services/downloadPreflight', () => ({ downloadPreflight: { preflight: h.preflight } }));
// 只换 `createBatch`：`helpers.resetAll()` 要调真 `__resetQueue`，整体替身会让每个用例先炸
vi.mock('@/services/downloadService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/downloadService')>();
  return { ...actual, downloadService: { ...actual.downloadService, createBatch: h.createBatch } };
});
vi.mock('@/services/historyService', () => ({
  historyService: { getSeriesProgress: h.getSeriesProgress },
}));
vi.mock('@/services/playbackProgressService', () => ({
  listEpisodeProgressMarks: h.listMarks,
  showKeyOf: (input: { sourceId: string; mediaId: string }) => `${input.sourceId}:${input.mediaId}`,
}));

import { downloadRepo } from '@/db/repositories/downloadRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { offlinePlanRepo } from '@/db/repositories/offlinePlanRepo';
import { appEvents } from '@/services/events';
import { lineQualityService } from '@/services/lineQualityService';
import { offlinePlanService } from '@/services/offlinePlanService';
import { settingsService } from '@/services/settingsService';
import { DOWNLOAD_BATCH_MAX, OFFLINE_PLAN_MAX_HOURS, OFFLINE_PLAN_MAX_PLANS } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { resetAll } from '../unit/helpers';
import type { DownloadTask, Episode, MediaItem } from '@/types';

const ITEM = {
  id: 'src-a:m1',
  sourceId: 'src-a',
  sourceItemId: 'm1',
  title: '山那边的城市',
  type: 'series',
  durationSec: null,
} as unknown as MediaItem;

function episodeOf(number: number, durationSec: number | null = 2_400): Episode {
  return {
    id: `src-a:m1:e${number}`,
    mediaId: ITEM.id,
    number,
    title: `第${number}集`,
    durationSec,
  } as unknown as Episode;
}

/** 预检桩：按取到的 inputs 逐条回体积，`ok:false` 的走「格式不支持」分支 */
function wireHappy(opts: {
  bytes?: (episodeId: string) => number | null;
  resolveFail?: string[];
  preflightFail?: string[];
} = {}) {
  h.toDownloadInputs.mockImplementation(async ({ episodeIds }: { episodeIds: string[] }) => ({
    inputs: episodeIds
      .filter((id) => !opts.resolveFail?.includes(id))
      .map((episodeId) => ({ episodeId, mediaId: ITEM.id })),
    failed: (opts.resolveFail ?? []).map((episodeId) => ({
      episodeId,
      error: new AppError('E_NETWORK', '取址失败 https://play.example.com/x.m3u8?token=abc'),
    })),
  }));
  h.preflight.mockImplementation(async (inputs: Array<{ episodeId: string }>) => ({
    items: inputs.map((input) => ({
      episodeId: input.episodeId,
      ok: !opts.preflightFail?.includes(input.episodeId),
      estimatedBytes: opts.bytes ? opts.bytes(input.episodeId) : 3_000_000_000,
      variants: [],
      notes: opts.preflightFail?.includes(input.episodeId) ? ['unsupported-format'] : [],
    })),
    storage: { freeBytes: 60_000_000_000, requiredBytes: 1, enough: true, reserveBytes: 2_000_000_000 },
    network: { type: 'wifi', wifiOnlyBlocked: false },
  }));
}

/** 同 `episodeId` 重复写会覆盖同一行，便于把一集的状态往前推 */
async function taskOf(episodeId: string, status: DownloadTask['status']): Promise<void> {
  await downloadRepo.save({
    id: `task:${episodeId}`,
    mediaId: ITEM.id,
    episodeId,
    title: episodeId,
    status,
    progress: status === 'completed' ? 1 : 0,
    createdAt: Date.now(),
  } as unknown as DownloadTask);
}

/** 队列上限最小 50，要造「余量不足」只能拿别的作品的在飞任务填满 */
async function occupy(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await downloadRepo.save({
      id: `filler:${i}`,
      mediaId: 'src-b:other',
      episodeId: `src-b:other:e${i}`,
      title: `占位${i}`,
      status: 'downloading',
      progress: 0,
      createdAt: Date.now(),
    } as unknown as DownloadTask);
  }
}

beforeEach(async () => {
  await resetAll();
  lineQualityService.__reset();
  vi.clearAllMocks();
  h.online = true;
  h.getItem.mockResolvedValue(ITEM);
  h.ensureEpisodes.mockResolvedValue(Array.from({ length: 12 }, (_, i) => episodeOf(i + 1)));
  h.getSeriesProgress.mockResolvedValue({ episodeNumber: 3 });
  h.listMarks.mockResolvedValue([]);
  wireHappy();
});

describe('只读边界', () => {
  it('离线时直接报错，一次集都不取', async () => {
    h.online = false;
    await expect(offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes' })).rejects.toMatchObject({
      code: 'E_NETWORK',
    });
    expect(h.ensureEpisodes).not.toHaveBeenCalled();
    expect(h.createBatch).not.toHaveBeenCalled();
  });

  it('生成草稿既不建任务也不落库', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 });
    expect(draft.items).toHaveLength(3);
    expect(h.createBatch).not.toHaveBeenCalled();
    expect(await offlinePlanRepo.list()).toHaveLength(0);
  });
});

describe('预算收口', () => {
  it('集数模式从续播锚点之后排，并跳过已下完与已看完的集', async () => {
    await taskOf('src-a:m1:e4', 'completed');
    h.listMarks.mockResolvedValue([{ episodeNumber: 5, finished: true }]);
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 });
    expect(draft.items.map((row) => row.episodeNumber)).toEqual([6, 7, 8]);
  });

  it('时长模式累计达标即收口，不许多排一集', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'hours', targetHours: 2 });
    expect(draft.items.map((row) => row.episodeNumber)).toEqual([4, 5, 6]);
    expect(draft.targetHours).toBe(2);
  });

  it('小时数超上限时夹到上限，非法值回落默认', async () => {
    const over = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'hours', targetHours: 9_999 });
    expect(over.targetHours).toBe(OFFLINE_PLAN_MAX_HOURS);
    const bad = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'hours', targetHours: 0 });
    expect(bad.targetHours).toBeGreaterThan(0);
    expect(bad.targetHours).toBeLessThanOrEqual(OFFLINE_PLAN_MAX_HOURS);
  });

  it('队列余量不足时截断，并把少排的集数记下来', async () => {
    await settingsService.update({ download: { maxQueueTasks: 50 } });
    await occupy(48);
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 6 });
    expect(draft.items).toHaveLength(2);
    expect(draft.truncatedByQueue).toBeGreaterThan(0);
  });

  it('队列已满时报结构化成因，不静默出空单', async () => {
    await settingsService.update({ download: { maxQueueTasks: 50 } });
    await occupy(50);
    await expect(
      offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 }),
    ).rejects.toMatchObject({ code: 'E_INVALID_STATE' });
  });

  it('集数请求超过单次批量上限时按上限收口', async () => {
    h.ensureEpisodes.mockResolvedValue(Array.from({ length: 80 }, (_, i) => episodeOf(i + 1)));
    const draft = await offlinePlanService.buildDraft({
      mediaId: ITEM.id,
      mode: 'next-episodes',
      requestedCount: DOWNLOAD_BATCH_MAX + 50,
    });
    expect(draft.items.length).toBeLessThanOrEqual(DOWNLOAD_BATCH_MAX);
    expect(draft.items.length).toBeGreaterThan(0);
  });

  it('进度读失败只退回集号序，不让整张单出不来', async () => {
    h.getSeriesProgress.mockRejectedValue(new AppError('E_DB', '历史表读失败'));
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 });
    expect(draft.items.map((row) => row.episodeNumber)).toEqual([1, 2, 3]);
  });
});

describe('体积与未知项的诚实口径', () => {
  it('一条体积都没估出来时总额是 null，不是 0', async () => {
    wireHappy({ bytes: () => null });
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    expect(draft.estimatedBytes).toBeNull();
    expect(draft.unknownBytesCount).toBe(2);
    expect(draft.items.every((row) => row.bytesUnknown)).toBe(true);
  });

  it('体积上限命中即裁尾，并把「未纳入」写进缺集说明', async () => {
    wireHappy({ bytes: () => 4_000_000_000 });
    const draft = await offlinePlanService.buildDraft({
      mediaId: ITEM.id,
      mode: 'next-episodes',
      requestedCount: 6,
      maxBytes: 9_000_000_000,
    });
    expect(draft.items).toHaveLength(2);
    expect(draft.misses.some((miss) => miss.message.includes('体积上限'))).toBe(true);
  });

  it('源时长缺失退回整剧时长并标成估算', async () => {
    h.getItem.mockResolvedValue({ ...ITEM, durationSec: 1_800 });
    h.ensureEpisodes.mockResolvedValue([episodeOf(4, null), episodeOf(5, null)]);
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    expect(draft.guessedDurationCount).toBe(2);
    expect(draft.items[0].durationGuessed).toBe(true);
  });

  it('取址失败的集进缺集清单，文案只留成因不留地址', async () => {
    wireHappy({ resolveFail: ['src-a:m1:e4'] });
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 });
    const miss = draft.misses.find((row) => row.episodeNumber === 4);
    expect(miss?.message).toContain('取址失败');
    expect(miss?.message).not.toContain('https://');
    // 预算在取址之前收口：坏掉的集记进缺集，不回头补排（补排等于为一集多付一次取址）
    expect(draft.items.map((row) => row.episodeNumber)).toEqual([5, 6]);
  });

  it('预检判不支持的集不混进计划', async () => {
    wireHappy({ preflightFail: ['src-a:m1:e5'] });
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 });
    expect(draft.items.map((row) => row.episodeNumber)).toEqual([4, 6]);
    expect(draft.misses.some((row) => row.message.includes('格式不支持'))).toBe(true);
  });

  it('取址全失败时报不可用，且原因里没有地址', async () => {
    wireHappy({ resolveFail: ['src-a:m1:e4', 'src-a:m1:e5', 'src-a:m1:e6'] });
    const error = await offlinePlanService
      .buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 3 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('E_SOURCE_UNAVAILABLE');
    expect(JSON.stringify((error as AppError).detail ?? '')).not.toContain('https://');
  });
});

describe('落库与确认', () => {
  it('台账行只留本机身份：整行序列化里没有播放地址', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    const record = await offlinePlanService.savePlan(draft);
    expect(JSON.stringify(await offlinePlanRepo.get(record.id))).not.toMatch(/https?:\/\//);
    expect(record.episodeIds).toEqual(draft.items.map((row) => row.episodeId));
    expect(record.status).toBe('draft');
    expect(record.batchIds).toEqual([]);
  });

  it('确认入队会重新取址并带上超限放行开关', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    const record = await offlinePlanService.savePlan(draft);
    h.createBatch.mockResolvedValue({ batchId: 'b1', created: [{ id: 't1' }], skipped: [], rejected: [] });
    const result = await offlinePlanService.confirmPlan(record.id);
    expect(h.toDownloadInputs).toHaveBeenCalledTimes(2);
    expect(h.createBatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowOverCapacity: true }));
    expect(result.batchId).toBe('b1');
    const saved = await offlinePlanRepo.get(record.id);
    expect(saved?.status).toBe('queued');
    expect(saved?.batchIds).toEqual(['b1']);
  });

  it('整批被拒时写结构化原因，同样不含地址', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    const record = await offlinePlanService.savePlan(draft);
    h.createBatch.mockResolvedValue({
      batchId: null,
      created: [],
      skipped: [],
      rejected: [{ episodeId: record.episodeIds[0], message: '队列已满 https://q.example.com' }],
    });
    const result = await offlinePlanService.confirmPlan(record.id);
    expect(result.status).toBe('failed');
    expect(result.rejected).toBe(1);
    const saved = await offlinePlanRepo.get(record.id);
    expect(saved?.lastError).toContain('队列已满');
    expect(saved?.lastError).not.toContain('https://');
  });

  it('离线时确认入队给静默结论，不发一次取址', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    const record = await offlinePlanService.savePlan(draft);
    h.toDownloadInputs.mockClear();
    h.online = false;
    const result = await offlinePlanService.confirmPlan(record.id);
    expect(result.created).toBe(0);
    expect(result.rejectedMessage).toContain('离线');
    expect(h.toDownloadInputs).not.toHaveBeenCalled();
    expect((await offlinePlanRepo.get(record.id))?.status).toBe('draft');
  });

  it('落库才发事件，草稿阶段不发', async () => {
    const spy = vi.fn();
    const off = appEvents.on('offline-plans:changed', spy);
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 1 });
    expect(spy).not.toHaveBeenCalled();
    await offlinePlanService.savePlan(draft);
    expect(spy).toHaveBeenCalledTimes(1);
    off();
  });

  it('台账只留最近若干张，超出的从最旧开始删', async () => {
    for (let i = 0; i < OFFLINE_PLAN_MAX_PLANS + 2; i += 1) {
      await offlinePlanRepo.save({
        id: `p${i}`,
        workKey: `w${i}`,
        mediaId: ITEM.id,
        sourceId: ITEM.sourceId,
        title: `片单${i}`,
        mode: 'next-episodes',
        targetHours: null,
        requestedCount: 3,
        quality: 'max',
        maxBytes: null,
        episodeIds: [],
        estimatedBytes: null,
        unknownBytesCount: 0,
        batchIds: [],
        status: 'draft',
        lastError: null,
        createdAt: 1_700_000_000_000 + i,
        updatedAt: 1_700_000_000_000 + i,
      });
    }
    expect(await offlinePlanService.prunePlans()).toBe(2);
    const left = await offlinePlanRepo.list();
    expect(left).toHaveLength(OFFLINE_PLAN_MAX_PLANS);
    expect(left.some((row) => row.id === 'p0')).toBe(false);
  });

  it('台账状态从下载任务表现算：在飞算 queued，部分完成算 partial', async () => {
    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 2 });
    const record = await offlinePlanService.savePlan(draft);
    h.createBatch.mockResolvedValue({ batchId: 'b1', created: [], skipped: [], rejected: [] });
    await offlinePlanService.confirmPlan(record.id);
    await taskOf(record.episodeIds[0], 'completed');
    await taskOf(record.episodeIds[1], 'downloading');
    expect((await offlinePlanService.listPlans()).find((row) => row.id === record.id)?.status).toBe('queued');
    await taskOf(record.episodeIds[1], 'failed');
    expect((await offlinePlanService.listPlans()).find((row) => row.id === record.id)?.status).toBe('partial');
  });
});

/**
 * W3：预检已经读回来的清单高度要进画质记忆。
 *
 * 键必须用**线路名**（与线路健康同口径），所以线路行反查不到时宁可一份记录都不写——
 * 拿 `lineId` 顶上去只会攒出一条永远读不到的证据。记档是顺手的事，不能挡住草稿返回，
 * 断言因此等反查发生（而不是等某个固定时长）。
 */
describe('预检高度补记画质（W3）', () => {
  const LINE_ID = 'src-a:m1:0';

  function wireHeights(variants: Array<{ height: number | null }>) {
    h.toDownloadInputs.mockImplementation(async ({ episodeIds }: { episodeIds: string[] }) => ({
      inputs: episodeIds.map((episodeId) => ({ episodeId, mediaId: ITEM.id, lineId: LINE_ID })),
      failed: [],
    }));
    h.preflight.mockImplementation(async (inputs: Array<{ episodeId: string }>) => ({
      items: inputs.map((input) => ({
        episodeId: input.episodeId,
        ok: true,
        estimatedBytes: 3_000_000_000,
        notes: [],
        variants,
      })),
      storage: { freeBytes: 60_000_000_000, requiredBytes: 1, enough: true, reserveBytes: 2_000_000_000 },
      network: { type: 'wifi', wifiOnlyBlocked: false },
    }));
  }

  async function seedLine(name: string): Promise<void> {
    await lineRepo.saveMany([
      { id: LINE_ID, mediaId: ITEM.id, sourceId: ITEM.sourceId, name, quality: null, format: 'hls', index: 0 },
    ] as never);
  }

  it('草稿生成即按线路名记档，取该集见过的最高变体', async () => {
    await seedLine('线路 A');
    wireHeights([{ height: 720 }, { height: 1080 }]);
    const listSpy = vi.spyOn(lineRepo, 'listByMedia');

    await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 1 });
    await vi.waitFor(() => expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 A')).toBe(3));

    expect(listSpy).toHaveBeenCalledWith(ITEM.id);
  });

  it('线路行反查不到名字就整批不写（不把 lineId 当线路名）', async () => {
    wireHeights([{ height: 2160 }]);
    const listSpy = vi.spyOn(lineRepo, 'listByMedia');

    await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 1 });
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalled());

    expect(lineQualityService.mediaCount).toBe(0);
  });

  it('预检读不出高度时不发起反查，也不写脏档', async () => {
    await seedLine('线路 A');
    wireHeights([{ height: null }]);
    const listSpy = vi.spyOn(lineRepo, 'listByMedia');

    await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 1 });
    await vi.waitFor(() => expect(h.preflight).toHaveBeenCalled());

    expect(listSpy).not.toHaveBeenCalled();
    expect(lineQualityService.mediaCount).toBe(0);
  });

  it('确认入队这条路也记一次（草稿被复用/重新确认时同样攒到证据）', async () => {
    await seedLine('线路 A');
    wireHeights([{ height: 1080 }]);
    h.createBatch.mockResolvedValue({ batchId: 'b1', created: [], skipped: [], rejected: [] });

    const draft = await offlinePlanService.buildDraft({ mediaId: ITEM.id, mode: 'next-episodes', requestedCount: 1 });
    await vi.waitFor(() => expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 A')).toBe(3));
    lineQualityService.__reset();

    await offlinePlanService.confirmPlan((await offlinePlanService.savePlan(draft)).id);
    await vi.waitFor(() => expect(lineQualityService.rankOfLine('src-a', 'm1', '线路 A')).toBe(3));
  });
});
