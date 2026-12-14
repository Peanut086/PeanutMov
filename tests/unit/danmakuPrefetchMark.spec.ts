import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAll } from './helpers';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import DownloadItem from '@/components/download/DownloadItem.vue';
import { danmakuService } from '@/services/danmakuService';
import { downloadService, type DownloadEvent } from '@/services/downloadService';
import { logger } from '@/shared/logger';
import type { CreateDownloadInput, DanmakuMatch, DownloadTask } from '@/types';

/**
 * D-H（U4）：「弹幕已存」从日志里的一条 debug 变成任务上的字段，再变成行内角标。
 *
 * 预取早就在下载完成时跑了，但结果只进日志——于是界面无从取值，用户下载完一整季也不知道
 * 离线到底有没有弹幕。这一批改的是三处，缺一条角标就不诚实：
 * ① `prefetch` 得把「存下了几条、来自哪个源」交回来（原来的 `void` + 外层那句「已预取」
 *    并不能证明缓存里真有东西）；
 * ② 落账闸门要认弹幕这一路，且**只在真存下时写键**——写 null 会让「从未预取」与
 *    「预取过但没命中」混成一件事，也会把旧数据的缺键语义冲掉；
 * ③ 读取侧缺字段一律不渲染角标（红线 8）：历史任务不能因为没这个键被说成「预取失败」。
 */

vi.mock('@/services/sparkField', () => ({ burstSparks: vi.fn(() => 16) }));

const NOW = 1_700_000_000_000;
/** 设计稿 `#i-danmaku` 的字面形态，角标必须用它，别换成随手挑的对话泡 */
const GLYPH = 'M4 6h16v9.5H9.5L5.5 19.5V15.5H4z';

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.ts',
    headers: {},
    format: 'hls',
    quality: '1080p',
    status: 'completed',
    priority: NOW,
    totalBytes: 1000,
    downloadedBytes: 1000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/task-1.ts',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

function attachmentInput(overrides: Partial<CreateDownloadInput> = {}): CreateDownloadInput {
  return {
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '士兵突击',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.ts',
    format: 'hls',
    ...overrides,
  };
}

function hit(count: number, provider: DanmakuMatch['provider'] = 'bilibili'): DanmakuMatch {
  return {
    provider,
    matchedTitle: '士兵突击',
    offsetSec: 0,
    comments: Array.from({ length: count }, (_, index) => ({
      time: index,
      mode: 'scroll' as const,
      color: 0xffffff,
      text: `c${index}`,
    })),
  };
}

describe('danmakuService.prefetch 把预取结果交回来', () => {
  afterEach(() => vi.restoreAllMocks());

  it('存下了就给条数与来路（调用方要落进任务记录）', async () => {
    vi.spyOn(danmakuService, 'match').mockResolvedValue({
      match: hit(120),
      via: 'provider',
      missReason: null,
      attempts: [],
    });
    expect(await danmakuService.prefetch('士兵突击', 2006, 1)).toEqual({ count: 120, provider: 'bilibili' });
  });

  it('没命中交回 null，而不是「预取过了」', async () => {
    vi.spyOn(danmakuService, 'match').mockResolvedValue({
      match: null,
      via: null,
      missReason: 'no_result',
      attempts: [],
    });
    expect(await danmakuService.prefetch('士兵突击', 2006, 2)).toBeNull();
  });

  it('命中但零条不算已存：空数组撑不起「弹幕已存」这句话', async () => {
    vi.spyOn(danmakuService, 'match').mockResolvedValue({
      match: hit(0),
      via: 'cache',
      missReason: null,
      attempts: [],
    });
    expect(await danmakuService.prefetch('士兵突击', 2006, 3)).toBeNull();
  });

  it('预取依旧静默失败：抛错只吞不传（下载流程不能被弹幕带崩）', async () => {
    vi.spyOn(danmakuService, 'match').mockRejectedValue(new Error('桥断了'));
    await expect(danmakuService.prefetch('士兵突击', 2006, 4)).resolves.toBeNull();
  });
});

describe('downloadAttachments 的弹幕落账', () => {
  let events: DownloadEvent[] = [];
  let off: () => void;

  beforeEach(async () => {
    await resetAll();
    events = [];
    off = downloadService.on('download', (event) => events.push(event));
  });

  afterEach(() => {
    off();
    vi.restoreAllMocks();
  });

  it('只有弹幕存下（无字幕无封面）也写记录，并让列表立刻拿到新行', async () => {
    const row = task({ id: 'dh-only-danmaku' });
    await downloadRepo.save(row);
    vi.spyOn(danmakuService, 'prefetch').mockResolvedValue({ count: 3400, provider: 'bilibili' });

    await downloadService.downloadAttachments(row, attachmentInput());

    const saved = await downloadRepo.get('dh-only-danmaku');
    expect(saved?.danmakuPrefetch).toMatchObject({ count: 3400, provider: 'bilibili' });
    expect(saved?.danmakuPrefetch?.at).toBeTypeOf('number');
    // 状态没变（本来就是 completed），只多了一个标记：靠专用事件上屏，不伪装成状态迁移
    expect(saved?.status).toBe('completed');
    expect(events.filter((event) => event.type === 'danmaku')).toHaveLength(1);
  });

  it('预取无结果时整条记录不动：旧值不能被抹，也不写一个 null 冒充「预取失败」', async () => {
    const previous = { count: 8, provider: 'dandanplay' as const, at: NOW };
    const row = task({ id: 'dh-keep', danmakuPrefetch: previous });
    await downloadRepo.save(row);
    vi.spyOn(danmakuService, 'prefetch').mockResolvedValue(null);

    await downloadService.downloadAttachments(row, attachmentInput());

    const saved = await downloadRepo.get('dh-keep');
    expect(saved?.danmakuPrefetch).toEqual(previous);
    expect(events.filter((event) => event.type === 'danmaku')).toHaveLength(0);
  });

  it('没有分集身份就不预取（无集号谈不上「这一集的弹幕」）', async () => {
    const row = task({ id: 'dh-no-ep', episodeNumber: null, episodeTitle: null });
    await downloadRepo.save(row);
    const prefetch = vi.spyOn(danmakuService, 'prefetch').mockResolvedValue({ count: 1, provider: 'bilibili' });

    await downloadService.downloadAttachments(row, attachmentInput({ episodeNumber: null }));

    expect(prefetch).not.toHaveBeenCalled();
    expect(await downloadRepo.get('dh-no-ep')).not.toHaveProperty(['danmakuPrefetch']);
  });

  it('预取日志保留，且现在带得上真实条数（不是「说一声已预取」）', async () => {
    const row = task({ id: 'dh-log' });
    await downloadRepo.save(row);
    vi.spyOn(danmakuService, 'prefetch').mockResolvedValue({ count: 42, provider: 'tencent' });
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);

    await downloadService.downloadAttachments(row, attachmentInput());
    expect(debug).toHaveBeenCalledWith('弹幕已预取', expect.objectContaining({ count: 42, provider: 'tencent' }));

    vi.mocked(danmakuService.prefetch).mockResolvedValue(null);
    debug.mockClear();
    await downloadService.downloadAttachments(row, attachmentInput());
    expect(debug).toHaveBeenCalledWith('弹幕预取无结果', expect.objectContaining({ episode: 1 }));
  });
});

describe('DownloadItem 的「弹幕已存」角标', () => {
  afterEach(() => vi.restoreAllMocks());

  it('有落账结果才出角标，文案与图标逐字照设计稿', () => {
    const wrapper = mount(DownloadItem, {
      props: { task: task({ danmakuPrefetch: { count: 900, provider: 'bilibili', at: NOW } }) },
    });
    const chip = wrapper.get('[data-test="danmaku-chip"]');
    expect(chip.text()).toBe('弹幕已存');
    expect(chip.get('svg path').attributes('d')).toBe(GLYPH);
  });

  it('历史数据缺这个键 → 什么都不显示（不是「预取失败」，也不是空壳角标）', () => {
    expect(mount(DownloadItem, { props: { task: task() } })
      .find('[data-test="danmaku-chip"]').exists()).toBe(false);
    expect(mount(DownloadItem, { props: { task: task({ danmakuPrefetch: null }) } })
      .find('[data-test="danmaku-chip"]').exists()).toBe(false);
    expect(mount(DownloadItem, { props: { task: task({ danmakuPrefetch: { count: 0, provider: 'bilibili', at: NOW } }) } })
      .find('[data-test="danmaku-chip"]').exists()).toBe(false);
  });

  it('角标是中性信息，不借状态色也不报条数（设计稿那一格只有四个字）', () => {
    const chip = mount(DownloadItem, {
      props: { task: task({ danmakuPrefetch: { count: 900, provider: 'bilibili', at: NOW } }) },
    }).get('[data-test="danmaku-chip"]');
    expect(chip.classes()).toEqual(['danmaku-chip']);
    expect(chip.text()).not.toMatch(/900/);
  });
});
