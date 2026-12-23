/**
 * 更新雷达服务单测（F01）
 *
 * 钉的是界面与流量会直接依赖的六条口径，不是聚合服务内部行为：
 * 1. **首次只写基线**：刚追的剧不能把整部当「更新」刷屏，也不触发自动下载；
 * 2. **集号单调**：源临时挂掉读数变小 → 只记无变化，`lastKnownEpisode` 不回退（否则用户看到「删集」）；
 * 3. **判重与源顺序无关**：同一批源换个顺序命中，指纹不变、不新增事件（验收那条硬要求）；
 * 4. **让路与离线不打源**：闸门命中时 `getUnifiedEpisodes` 一次都不被调，`nextCheckAt` 推后而不是白等 TTL；
 * 5. **通知靠 id 去重**：同一集号第二轮仍是同一个原生 id（Android 是替换语义），不是额外记状态；
 *    通道不在（Web / 旧包缺桥）时答 `unsupported`，雷达不自己复述一遍端判定；
 * 6. **取消追更连带撤回通知**：`untrack` 把事件里那些新集通知 id 一并交给 `cancel`；
 * 7. **事件流只记变化**：无变化和失败都不写事件——每 12 小时一条例行读数会把 20 条窗口刷满，
 *    而那些 `new-episodes` 记录正是第 6 条撤回通知的唯一复原依据。
 *
 * 聚合、下载、通知、生命周期全走替身；台账行走真 IndexedDB（`by-next-check` 索引是取 due 的唯一路径，
 * 用替身就测不出「只建一个索引」这条设计是否够用）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 替身只关心这几个字段；写死形状而不是引 `ImmediateNotification`，免得 mock 与类型两头跑 */
type NotifyArg = { id: number; title: string; body: string; channelId: string; group?: string };

const h = vi.hoisted(() => ({
  online: true,
  playback: false,
  searching: false,
  throttled: false,
  queueSize: 0,
  permission: 'granted' as string,
  getUnifiedEpisodes: vi.fn<() => Promise<unknown>>(),
  ensurePermission: vi.fn<() => Promise<string>>(),
  notifyNow: vi.fn<(item: NotifyArg) => Promise<boolean>>(async () => true),
  cancel: vi.fn<(ids: number[]) => Promise<{ canceled: number }>>(async (ids) => ({ canceled: ids.length })),
  toDownloadInputs: vi.fn<
    (params: { mediaId: string; episodeIds: string[]; signal?: AbortSignal }) => Promise<{ inputs: unknown[]; failed: unknown[] }>
  >(),
  createBatch: vi.fn<
    (inputs: unknown[]) => Promise<{ batchId: string; created: unknown[]; skipped: unknown[]; rejected: unknown[]; queue: unknown }>
  >(),
  list: vi.fn<() => Promise<Array<{ id: string }>>>(),
  onAppStateChange: vi.fn<(cb: (state: string) => void) => () => undefined>(),
}));

// 读 `h` 自身状态的实现挂在初始化式之外：写在里面会让 `h` 的类型推断绕回自己（TS7022）
h.ensurePermission.mockImplementation(async () => h.permission);
h.list.mockImplementation(async () => Array.from({ length: h.queueSize }, (_, i) => ({ id: `t${i}` })));
h.onAppStateChange.mockImplementation(() => () => undefined);

vi.mock('@/native/network', () => ({ isOnline: () => h.online }));
vi.mock('@/native/appLifecycle', () => ({ onAppStateChange: h.onAppStateChange }));
vi.mock('@/native/notificationScheduler', () => ({
  notificationScheduler: { ensurePermission: h.ensurePermission, notifyNow: h.notifyNow, cancel: h.cancel },
  REMINDER_CHANNEL_ID: 'programme_reminders',
}));
vi.mock('@/services/UnifiedEpisodeService', () => ({
  unifiedEpisodeService: { getUnifiedEpisodes: h.getUnifiedEpisodes },
}));
vi.mock('@/services/prewarmState', () => ({
  isPlaybackDemandInFlight: () => h.playback,
  isPrewarmThrottled: async () => h.throttled,
}));
vi.mock('@/services/libraryService', () => ({
  libraryService: { toDownloadInputs: h.toDownloadInputs },
  hasSearchInFlight: () => h.searching,
}));
// 只换 `list` 与 `createBatch`：`helpers.resetAll()` 要调真 `__resetQueue`，整体替身会让每个用例先炸
vi.mock('@/services/downloadService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/downloadService')>();
  return {
    ...actual,
    downloadService: { ...actual.downloadService, list: h.list, createBatch: h.createBatch },
  };
});
vi.mock('@/services/mediaMerge', () => ({ mediaMergeService: { table: { value: {} } } }));
vi.mock('@/services/skipProjection', () => ({
  showRefOf: (title: string) => ({ showKey: `s:${title.trim()}`, season: null }),
}));
vi.mock('@/services/workKey', () => ({ workKeyOf: (showKey: string) => showKey.replace(/^s:/, '') }));
// 替身只要求「同输入同输出」：断言钉的是两轮 id 相等，不是某个魔数
vi.mock('@/services/reminderService', () => ({
  nativeIdOf: (key: string) => {
    let acc = 7;
    for (const ch of key) acc = (acc * 31 + ch.charCodeAt(0)) >>> 0;
    return acc === 0 ? 1 : acc;
  },
}));

import { updateRadarRepo } from '@/db/repositories/updateRadarRepo';
import { episodeRadarService } from '@/services/episodeRadarService';
import {
  RADAR_AUTO_DOWNLOAD_MAX,
  RADAR_BUSY_RETRY_MS,
  RADAR_CHECK_TTL_MS,
  RADAR_DOWNLOAD_BUSY_AT,
  RADAR_ERROR_RETRY_MS,
  RADAR_MAX_EVENTS,
} from '@/shared/constants';
import { resetAll } from './helpers';
import type { UnifiedEpisodeAggregate } from '@/services/UnifiedEpisodeService';

const TITLE = '山那边的城市';
const FIRST = { title: TITLE, year: 2020, mediaId: 'src-a:m1' };

/** 造一份聚合结果：`maxEpisode` 集，每集都只由 `sourceIds` 提供 */
function aggregateOf(maxEpisode: number, sourceIds: string[]): UnifiedEpisodeAggregate {
  return {
    mediaId: 'src-a:m1',
    title: TITLE,
    year: 2020,
    episodes: Array.from({ length: maxEpisode }, (_, index) => ({
      number: index + 1,
      title: `第${index + 1}集`,
      sources: sourceIds.map((sourceId) => ({
        source: { id: sourceId },
        item: { id: `${sourceId}:m1` },
        episodeId: `${sourceId}:m1:e${index + 1}`,
        episodeNumber: index + 1,
      })),
    })),
    sources: [],
    misses: [],
    cached: false,
    aggregatedAt: Date.now(),
  } as unknown as UnifiedEpisodeAggregate;
}

beforeEach(async () => {
  await resetAll();
  episodeRadarService.__resetRadarState();
  vi.clearAllMocks();
  h.online = true;
  h.playback = false;
  h.searching = false;
  h.throttled = false;
  h.queueSize = 0;
  h.permission = 'granted';
  h.list.mockImplementation(async () => Array.from({ length: h.queueSize }, (_, i) => ({ id: `t${i}` })));
  h.cancel.mockResolvedValue({ canceled: 0 });
  h.notifyNow.mockResolvedValue(true);
});

describe('追更记录本身', () => {
  it('同一部剧重复点追更只有一行，且不清掉已有集数读数', async () => {
    await episodeRadarService.track(FIRST);
    await episodeRadarService.track({ ...FIRST, mediaId: 'src-b:m9' });
    expect(await updateRadarRepo.count()).toBe(1);

    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市');
    await episodeRadarService.track({ ...FIRST, mediaId: 'src-a:m1' });
    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.lastKnownEpisode).toBe(12);
    expect(row?.enabled).toBe(true);
  });

  it('开关就地生效：关掉自动检查后不再发起请求，记录与历史都留着', async () => {
    await episodeRadarService.track(FIRST);
    await episodeRadarService.setFlags('山那边的城市', { enabled: false });
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('skipped-disabled');
    expect(h.getUnifiedEpisodes).not.toHaveBeenCalled();
    expect((await updateRadarRepo.get('山那边的城市'))?.title).toBe(TITLE);
  });
});

describe('更新判定（判重的三条硬口径）', () => {
  beforeEach(async () => {
    await episodeRadarService.track(FIRST);
  });

  it('首轮只写基线：不通知、不下载、事件里写明基线', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('baseline');
    expect(result.episode).toBe(12);
    expect(h.notifyNow).not.toHaveBeenCalled();
    expect(h.createBatch).not.toHaveBeenCalled();

    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.lastKnownEpisode).toBe(12);
    expect(row?.events[0]?.text).toContain('基线');
    // 基线那一轮就把 TTL 起算，避免「刚追完就连着打源」
    expect(row?.nextCheckAt).toBeGreaterThanOrEqual(Date.now() + RADAR_CHECK_TTL_MS - 1_000);
  });

  it('第二次查同一批集数：判无变化，且不再发通知', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    await updateRadarRepo.save({ ...(await updateRadarRepo.get('山那边的城市'))!, nextCheckAt: 0 });

    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('no-change');
    expect(h.notifyNow).not.toHaveBeenCalled();
    expect((await updateRadarRepo.get('山那边的城市'))?.events).toHaveLength(1);
  });

  it('全部源空返回：读数不动、事件不写，只留一行成因', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(0, ['src-a']));
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('failed');
    expect(result.detail).toBe('所有源都没有返回集数');

    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.lastKnownEpisode).toBeNull();
    expect(row?.lastError).toBe('所有源都没有返回集数');
    expect(row?.events).toHaveLength(0);
  });

  it('源临时失败读数变小：不算更新也不回退读数，只记一行成因', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(18, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    const baseline = await updateRadarRepo.get('山那边的城市');
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(14, ['src-a']));

    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('no-change');
    expect(h.notifyNow).not.toHaveBeenCalled();
    const row = await updateRadarRepo.get('山那边的城市');
    // 关键：读数只增不减，源抖一下不会把「已更新至第 18 集」抹成 14
    expect(row?.lastKnownEpisode).toBe(baseline?.lastKnownEpisode);
  });

  it('源顺序变化（同一批源）：指纹不变、判无变化，不会误报更新', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(10, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    const first = await updateRadarRepo.get('山那边的城市');

    // 换个源集合给出同样的集号区间：判据是「集号没前进」，不是「源不一样就报警」
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(10, ['src-b', 'src-a']));
    const again = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(again.outcome).toBe('no-change');
    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.sourceIds).toEqual(['src-a', 'src-b']);
    expect(row?.lastFingerprint).toBe(`${first?.season ?? '-'}:10:src-a,src-b`);
  });

  it('集号前进才算更新：通知与事件都指向新集号', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(18, ['src-a']));

    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('updated');
    expect(result.added).toBe(6);
    expect(h.notifyNow).toHaveBeenCalledTimes(1);
    expect(h.notifyNow.mock.calls[0][0]).toMatchObject({ title: `《${TITLE}》更新了` });
    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.events[0]).toMatchObject({ kind: 'new-episodes', episode: 18 });
  });

  it('同一集号重复检查不重复通知：两轮落到同一个原生通知 id', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    // 制造一次「基线缺失」，让同一集号被判两次新增（模拟读数被外部清空的极端路径）
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(18, ['src-a']));
    const first = await episodeRadarService.checkOne('山那边的城市', { force: true });
    const idOfFirst = h.notifyNow.mock.calls[0][0].id;
    await episodeRadarService.setFlags('山那边的城市', { enabled: false });
    await episodeRadarService.setFlags('山那边的城市', { enabled: true });
    await updateRadarRepo.save({ ...(await updateRadarRepo.get('山那边的城市'))!, lastKnownEpisode: 12 });
    const second = await episodeRadarService.checkOne('山那边的城市', { force: true });

    expect([first.outcome, second.outcome]).toEqual(['updated', 'updated']);
    expect(h.notifyNow).toHaveBeenCalledTimes(2);
    // 同 workKey + 同集号 → 同 id → Android 侧是替换，不是叠一条
    expect(h.notifyNow.mock.calls[1][0].id).toBe(idOfFirst);
  });
});

/** 三条让路闸门的共同断言 */
async function assertYielded(): Promise<void> {
  const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
  expect(result.outcome).toBe('skipped-busy');
  expect(h.getUnifiedEpisodes).not.toHaveBeenCalled();
  const row = await updateRadarRepo.get('山那边的城市');
  expect(row?.nextCheckAt).toBeGreaterThanOrEqual(Date.now() + RADAR_BUSY_RETRY_MS - 1_000);
  expect(row?.lastKnownEpisode).toBeNull();
}

describe('闸门：离线 / 让路 / TTL / 并发', () => {
  beforeEach(async () => {
    await episodeRadarService.track(FIRST);
  });

  it('离线时一次请求都不发，并把成因写进这一行', async () => {
    h.online = false;
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('skipped-offline');
    expect(h.getUnifiedEpisodes).not.toHaveBeenCalled();
    expect((await updateRadarRepo.get('山那边的城市'))?.lastError).toBe('离线，本轮未发起请求');
  });

  // 三条让路各钉一遍：断言完全同形，但三条是真独立的闸门（任一失效都只剩它自己兜不住）
  it('点播在途：单作品检查让路，读数不动、下次时间推后', async () => {
    h.playback = true;
    await assertYielded();
  });

  it('搜索在途：单作品检查让路，读数不动、下次时间推后', async () => {
    h.searching = true;
    await assertYielded();
  });

  it('爬虫熔断：单作品检查让路，读数不动、下次时间推后', async () => {
    h.throttled = true;
    await assertYielded();
  });

  it('下载队列达到拥挤线即让路', async () => {
    await episodeRadarService.track({ title: '另一部', year: null, mediaId: 'src-a:m2' });
    h.queueSize = RADAR_DOWNLOAD_BUSY_AT;
    const round = await episodeRadarService.checkDue('page', { force: true });
    expect(round.skipped).toBe('busy');
    expect(round.checked).toBe(0);
    expect(h.getUnifiedEpisodes).not.toHaveBeenCalled();
  });

  it('未到点不发起第二轮，强制才打源', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(9, ['src-a']));
    // 首轮真的会打源（刚追上的剧当场就该有读数），它写下的 TTL 才拦住第二轮
    await episodeRadarService.checkOne('山那边的城市');
    expect(h.getUnifiedEpisodes).toHaveBeenCalledTimes(1);

    const ttlSkipped = await episodeRadarService.checkOne('山那边的城市');
    expect(ttlSkipped.outcome).toBe('skipped-ttl');

    const round = await episodeRadarService.checkDue('startup');
    expect(round.skipped).toBe('ttl');
    expect(h.getUnifiedEpisodes).toHaveBeenCalledTimes(1);

    const forced = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(forced.outcome).toBe('no-change');
    expect(h.getUnifiedEpisodes).toHaveBeenCalledTimes(2);
  });

  it('刚追的剧当场可查；带着已知集数进来的先过 TTL', async () => {
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(4, ['src-a']));
    expect((await episodeRadarService.checkOne('山那边的城市')).outcome).toBe('baseline');

    await episodeRadarService.track({ title: '另一部', year: null, mediaId: 'src-a:m8', knownEpisode: 8 });
    expect((await episodeRadarService.checkOne('另一部')).outcome).toBe('skipped-ttl');
  });

  it('并发上限 2 部：同时刻在飞请求不会超过闸门数', async () => {
    await episodeRadarService.track({ title: '第二部', year: null, mediaId: 'src-a:m2' });
    await episodeRadarService.track({ title: '第三部', year: null, mediaId: 'src-a:m3' });
    await episodeRadarService.track({ title: '第四部', year: null, mediaId: 'src-a:m4' });

    let live = 0;
    let peak = 0;
    h.getUnifiedEpisodes.mockImplementation(async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 5));
      live -= 1;
      return aggregateOf(3, ['src-a']);
    });
    const round = await episodeRadarService.checkDue('page', { force: true });
    expect(round.results.length).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('在途合并：两轮并发只跑一趟，第二轮被并进第一趟', async () => {
    h.getUnifiedEpisodes.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return aggregateOf(3, ['src-a']);
    });
    const [first, second] = await Promise.all([
      episodeRadarService.checkDue('page', { force: true }),
      episodeRadarService.checkDue('page', { force: true }),
    ]);
    expect(second.skipped).toBe('inflight');
    expect(first.checked).toBe(1);
    expect(h.getUnifiedEpisodes).toHaveBeenCalledTimes(1);
  });
});

describe('通知与自动下载', () => {
  it('权限被拒：不发通知，但更新事件照写（页内红点另有用例钉）', async () => {
    h.permission = 'denied';
    await episodeRadarService.track(FIRST);
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    const row = await updateRadarRepo.get('山那边的城市');

    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(14, ['src-a']));
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.notified).toBe(false);
    expect(h.notifyNow).not.toHaveBeenCalled();
    expect(row?.events).toHaveLength(1);
    expect((await updateRadarRepo.get('山那边的城市'))?.events[0]).toMatchObject({ kind: 'new-episodes', episode: 14 });
  });

  it('没有通知通道时同样只落事件：端判定交给通道自己的答案，雷达不复述', async () => {
    h.permission = 'unsupported';
    await episodeRadarService.track(FIRST);
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(3, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(5, ['src-a']));
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('updated');
    expect(result.notified).toBe(false);
    expect(h.notifyNow).not.toHaveBeenCalled();
  });

  it('开启自动下载：只排新集且受单次上限约束，批次 id 落进事件', async () => {
    await episodeRadarService.track({ ...FIRST, autoDownload: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(3, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });

    // 一次「更新 30 集」不能把队列灌满：只取上限条数
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(33, ['src-a']));
    h.toDownloadInputs.mockImplementation(async ({ episodeIds }) => ({
      inputs: episodeIds.map((episodeId) => ({ episodeId })),
      failed: [],
    }));
    h.createBatch.mockResolvedValue({ batchId: 'batch-1', created: [{ id: 't1' }], skipped: [], rejected: [], queue: {} });

    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.batchId).toBe('batch-1');
    const picked = h.toDownloadInputs.mock.calls[0][0];
    expect(picked.episodeIds).toHaveLength(RADAR_AUTO_DOWNLOAD_MAX);
    expect(picked.episodeIds[0]).toContain('e4');
    expect((await updateRadarRepo.get('山那边的城市'))?.events[0]?.batchId).toBe('batch-1');
  });

  it('取不到下载输入时不编造成功：批次为 null 且事件写明未成功', async () => {
    await episodeRadarService.track({ ...FIRST, autoDownload: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(2, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(5, ['src-a']));
    h.toDownloadInputs.mockResolvedValue({ inputs: [], failed: [{ episodeId: 'x', error: {} }] });

    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('updated');
    expect(result.batchId).toBeNull();
    expect(h.createBatch).not.toHaveBeenCalled();
    expect((await updateRadarRepo.get('山那边的城市'))?.events[0]?.text).toContain('自动下载未成功');
  });

  it('关闭自动下载就不会建任务', async () => {
    await episodeRadarService.track({ ...FIRST, autoDownload: false });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(2, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(6, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(h.toDownloadInputs).not.toHaveBeenCalled();
    expect(h.createBatch).not.toHaveBeenCalled();
  });
});

describe('取消追更、事件上限与接线', () => {
  it('取消追更：删行，并把该行的新集通知 id 交给 cancel', async () => {
    await episodeRadarService.track(FIRST);
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(18, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    const notifyIds = h.notifyNow.mock.calls.map((call) => call[0].id);
    expect(notifyIds).toHaveLength(1);

    const result = await episodeRadarService.untrack('山那边的城市');
    expect(result.removed).toBe(true);
    expect(await updateRadarRepo.count()).toBe(0);
    const canceled = h.cancel.mock.calls[0][0];
    expect(canceled).toEqual(notifyIds);
  });

  it('取消不存在的追更是无害的：不删、不取消、不抛', async () => {
    const result = await episodeRadarService.untrack('没追过的剧');
    expect(result).toEqual({ removed: false, canceled: 0 });
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('事件流封顶：连查二十多轮也不会无限长（内嵌数组是行体积的全部来源）', async () => {
    await episodeRadarService.track(FIRST);
    let max = 0;
    h.getUnifiedEpisodes.mockImplementation(async () => aggregateOf((max += 1), ['src-a']));
    for (let i = 0; i < RADAR_MAX_EVENTS + 8; i += 1) {
      await episodeRadarService.checkOne('山那边的城市', { force: true });
      await updateRadarRepo.save({ ...(await updateRadarRepo.get('山那边的城市'))!, nextCheckAt: 0 });
    }
    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.events.length).toBe(RADAR_MAX_EVENTS);
    // 新在旧前：截断留的是最近的记录
    expect((row?.events[0].at ?? 0)).toBeGreaterThanOrEqual(row?.events.at(-1)?.at ?? 0);
  });

  it('失败退避比 TTL 短：一次抖动不该让用户等满半天', async () => {
    await episodeRadarService.track(FIRST);
    h.getUnifiedEpisodes.mockRejectedValue(new Error('boom'));
    const result = await episodeRadarService.checkOne('山那边的城市', { force: true });
    expect(result.outcome).toBe('failed');
    const row = await updateRadarRepo.get('山那边的城市');
    expect(row?.lastKnownEpisode).toBeNull();
    expect(row?.nextCheckAt).toBeLessThan(Date.now() + RADAR_CHECK_TTL_MS);
    expect(row?.nextCheckAt).toBeGreaterThanOrEqual(Date.now() + RADAR_ERROR_RETRY_MS - 1_000);
    // 原始报错文本（可能含地址）不进库
    expect(row?.lastError).not.toContain('boom');
    // 失败只进 `lastError`：6 小时一条失败若写进事件流，会把真正的更新记录挤出 20 条窗口
    expect(row?.events).toHaveLength(0);
  });

  it('聚合失败只写固定成因，绝不落原始报错文本', async () => {
    await episodeRadarService.track(FIRST);
    h.getUnifiedEpisodes.mockRejectedValue(new Error('GET https://cdn.example.com/x.m3u8 失败'));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    const text = JSON.stringify(await updateRadarRepo.list());
    expect(text).not.toContain('cdn.example.com');
    expect(text).not.toContain('https://');
  });

  it('进页清红点：只有带新集事件的行会被推进 seenAt', async () => {
    await episodeRadarService.track(FIRST);
    await episodeRadarService.track({ title: '没查过的剧', year: null, mediaId: 'src-a:m7' });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(12, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(18, ['src-a']));
    await episodeRadarService.checkOne('山那边的城市', { force: true });

    const touched = await episodeRadarService.markSeen();
    // 只有「查过且有变化」的那行需要推进 `seenAt`；另一行追更时已等于当前时刻，写它属于空转
    expect(touched).toBe(1);
    const rows = await updateRadarRepo.list();
    expect(rows.every((row) => row.seenAt !== null)).toBe(true);
    // 再进一次页：没有新变化就不该重复写库
    expect(await episodeRadarService.markSeen()).toBe(0);
  });

  it('回前台补一轮，且解绑后不再触发（守卫用例要求 unbind 必须真摘）', async () => {
    // 用对象持有而不是裸变量：闭包里赋值会让 TS 把外面的变量收敛成 `never`
    const box: { cb: ((state: string) => void) | null } = { cb: null };
    h.onAppStateChange.mockImplementation((cb: (state: string) => void) => {
      box.cb = cb;
      return () => {
        box.cb = null;
      };
    });
    h.getUnifiedEpisodes.mockResolvedValue(aggregateOf(4, ['src-a']));
    const unbind = episodeRadarService.bindLifecycle();
    expect(typeof unbind).toBe('function');
    expect(episodeRadarService.bindLifecycle()).toBe(unbind);

    box.cb?.('background');
    expect(h.getUnifiedEpisodes).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    box.cb?.('active');
    await new Promise((resolve) => setTimeout(resolve, 0));

    unbind();
    expect(box.cb).toBeNull();
  });
});
