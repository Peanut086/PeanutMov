/**
 * HM-01 批次 B：本地片库概览读模型
 *
 * 这套用例锁的是三条口径，而不是实现细节：
 * 1. **没跑完的轮次不读游标**——`no_run` / `running` 的断言全部围绕「游标调用次数为 0」，
 *    因为一旦在扫描中途读数，首页就会把「扫到一半」念成「片库就这么大」；
 * 2. **一轮只读一次**——缓存键是轮次戳，同一轮反复回到首页不该重跑整根游标；
 * 3. **读不到就说读不到**——游标抛异常时回 `failed` 且**不进缓存**，下一次触发还会再试，
 *    界面据此写「暂不可用」，绝不把失败折算成 0。
 *
 * 上限替身（`LOCAL_OVERVIEW_SUBTITLE_CAP`）在 `localLibraryOverviewCap.spec.ts` 单独跑，
 * 理由与 `localScanServiceCap.spec.ts` 相同：真值 4000 条不可能在主用例里铺。
 */
import { beforeEach, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { LOCAL_OVERVIEW_RECENT_LIMIT } from '@/shared/constants';
import { localLibraryOverviewService, __resetLocalLibraryOverview } from '@/services/localLibraryOverviewService';
import { __resetLocalScanService } from '@/services/localScanService';
import type { LocalEntryKind, LocalFileEntry, LocalScanRun } from '@/types';

import { resetAll } from './helpers';

const ROOT = 'lr:local-fs:Movies';
const OTHER = 'lr:local-fs:Download';

function makeRun(overrides: Partial<LocalScanRun> = {}): LocalScanRun {
  return {
    id: 'run-1',
    rootId: ROOT,
    generation: 1,
    state: 'completed',
    trigger: 'manual',
    cursor: { pendingDirs: [], offset: null },
    stats: {
      seen: 0,
      written: 0,
      skippedByExt: 0,
      dirs: 1,
      failedDirs: 0,
      skippedByDepth: 0,
    },
    currentDir: null,
    startedAt: 100,
    updatedAt: 200,
    finishedAt: 200,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

function makeFile(
  rootId: string,
  relativePath: string,
  kind: LocalEntryKind,
  overrides: Partial<LocalFileEntry> = {},
): LocalFileEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return {
    id: `${rootId}/${relativePath}`,
    rootId,
    relativePath,
    name,
    ext: dot > 0 ? name.slice(dot + 1).toLowerCase() : '',
    kind,
    documentId: null,
    mimeType: null,
    size: 1_500_000_000,
    mtimeMs: 500,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 'run-1',
    ...overrides,
  };
}

/** 游标读了几次：口径 1/2 全靠这个计数说话 */
function spyScan() {
  const spy = vi.spyOn(localFileRepo, 'scanEntries');
  return {
    calls: () => spy.mock.calls.length,
    restore: () => spy.mockRestore(),
  };
}

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  __resetLocalLibraryOverview();
});

it('没有台账：回 no_run，一次游标都不碰', async () => {
  const s = spyScan();
  const overview = await localLibraryOverviewService.overviewOf(ROOT);

  expect(overview.status).toBe('no_run');
  expect(overview.total).toBe(0);
  expect(overview.recent).toEqual([]);
  expect(s.calls()).toBe(0);
  s.restore();
});

it('轮次在跑（queued / running）：回 running，一次游标都不碰', async () => {
  const s = spyScan();
  const states = ['queued', 'running'] as const;
  for (const [i, state] of states.entries()) {
    __resetLocalScanService();
    // `startedAt` 必须递增：`latestByRoot` 在同值时按主键序取，两轮同戳会让断言测错对象
    await scanRunRepo.save(
      makeRun({ id: `run-${state}`, state, startedAt: 100 + i, finishedAt: null }),
    );
    const overview = await localLibraryOverviewService.overviewOf(ROOT);
    expect(overview.status).toBe('running');
  }
  expect(s.calls()).toBe(0);
  s.restore();
});

it('一轮跑完：整根计数、可用性分档与耗时都读数', async () => {
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch([
    makeFile(ROOT, 'a.mp4', 'video'),
    makeFile(ROOT, 'b.mkv', 'video', { availability: 'missing' }),
    makeFile(ROOT, 'sub/b.srt', 'subtitle', { availability: 'permission_required' }),
    makeFile(ROOT, 'a.nfo', 'nfo'),
    makeFile(ROOT, 'poster.jpg', 'image'),
  ]);

  const overview = await localLibraryOverviewService.overviewOf(ROOT);

  expect(overview.status).toBe('ready');
  expect(overview.total).toBe(5);
  expect(overview.scanned).toBe(5);
  expect(overview.kindCounts).toEqual({ video: 2, subtitle: 1, nfo: 1, image: 1 });
  // 可用性缺省按 available 读：没写这格的两条视频/字幕不能凭空算进异常
  expect(overview.missing).toBe(1);
  expect(overview.permissionRequired).toBe(1);
  expect(overview.durationMs).toBeGreaterThanOrEqual(0);
});

it('最近入库只列视频、按首次入库倒序，字幕按同目录主干配对', async () => {
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch([
    makeFile(ROOT, 'old.mp4', 'video', { firstSeenAt: 10 }),
    makeFile(ROOT, 'new.mp4', 'video', { firstSeenAt: 30 }),
    makeFile(ROOT, 'mid.mp4', 'video', { firstSeenAt: 20 }),
    // 多语言命名算同一集的字幕；主干不同、目录不同都不算
    makeFile(ROOT, 'new.zh.srt', 'subtitle', { firstSeenAt: 30 }),
    makeFile(ROOT, 'old.srt', 'subtitle', { firstSeenAt: 10 }),
    makeFile(ROOT, 'other/unpaired.srt', 'subtitle', { firstSeenAt: 30 }),
    makeFile(ROOT, 'mid.srt', 'subtitle', { firstSeenAt: 30 }),
  ]);

  const { recent } = await localLibraryOverviewService.overviewOf(ROOT);

  expect(recent.map((f) => f.name)).toEqual(['new.mp4', 'mid.mp4', 'old.mp4']);
  expect(recent.map((f) => f.hasSubtitle)).toEqual([true, true, true]);
  // 字幕条目本身不进「最近入库（视频）」列表，即使它更新
  expect(recent.some((f) => f.name.endsWith('.srt'))).toBe(false);
});

it('主干只是前缀相同（movie.mp4 vs mov.mp4 那种）不误配；同目录无字幕给 false', async () => {
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch([
    makeFile(ROOT, 'd/mov.mp4', 'video'),
    makeFile(ROOT, 'd/movie.srt', 'subtitle'),
    makeFile(ROOT, 'd/alone.mkv', 'video'),
  ]);

  const { recent } = await localLibraryOverviewService.overviewOf(ROOT);
  const byName = Object.fromEntries(recent.map((f) => [f.name, f.hasSubtitle]));

  // `movie` 不以 `mov.` 开头：不是这一集的字幕
  expect(byName['mov.mp4']).toBe(false);
  expect(byName['alone.mkv']).toBe(false);
});

it('stat 拿不到的条目保留 null，不折算成 0 体积 / 0 时间', async () => {
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch([
    makeFile(ROOT, 'unknown.mkv', 'video', { size: null, mtimeMs: null }),
  ]);

  const { recent } = await localLibraryOverviewService.overviewOf(ROOT);

  expect(recent[0]?.size).toBeNull();
  expect(recent[0]?.mtimeMs).toBeNull();
});

it('同一轮命中缓存不重跑游标；换一轮（新 runId / 新 updatedAt）才重算', async () => {
  const s = spyScan();
  await scanRunRepo.save(makeRun());

  await localLibraryOverviewService.overviewOf(ROOT);
  await localLibraryOverviewService.overviewOf(ROOT);
  expect(s.calls()).toBe(1);

  // 新一轮落定：台账戳变了，缓存必须失效，否则首页会一直念上一轮的规模
  __resetLocalScanService();
  await scanRunRepo.save(
    makeRun({ id: 'run-2', generation: 2, startedAt: 300, updatedAt: 400, finishedAt: 400 }),
  );
  await localLibraryOverviewService.overviewOf(ROOT);
  expect(s.calls()).toBe(2);
  s.restore();
});

it('invalidate 只丢缓存不打断在途，指定根不影响别的根', async () => {
  const s = spyScan();
  await scanRunRepo.save(makeRun());
  await scanRunRepo.save(makeRun({ id: 'run-other', rootId: OTHER }));

  await localLibraryOverviewService.overviewOfAll([ROOT, OTHER]);
  expect(s.calls()).toBe(2);

  localLibraryOverviewService.invalidate(ROOT);
  await localLibraryOverviewService.overviewOfAll([ROOT, OTHER]);
  // 只有被点名失效的那根重读
  expect(s.calls()).toBe(3);
  s.restore();
});

it('游标读失败：回 failed、不进缓存，下一次触发还会再试', async () => {
  await scanRunRepo.save(makeRun());
  const spy = vi.spyOn(localFileRepo, 'scanEntries').mockRejectedValueOnce(
    new Error('transaction-abort'),
  );

  const first = await localLibraryOverviewService.overviewOf(ROOT);
  expect(first.status).toBe('failed');
  expect(first.total).toBe(0);
  expect(first.recent).toEqual([]);
  expect(spy).toHaveBeenCalledTimes(1);

  // 失败不写缓存：再调一次会重新发起游标（而不是把 failed 永久钉住）
  spy.mockRestore();
  const second = await localLibraryOverviewService.overviewOf(ROOT);
  expect(second.status).toBe('ready');
});

it('多根概览串行取数，单根失败不连坐其它根', async () => {
  await scanRunRepo.save(makeRun());
  await scanRunRepo.save(makeRun({ id: 'run-other', rootId: OTHER }));
  await localFileRepo.putBatch([makeFile(ROOT, 'a.mp4', 'video')]);
  await localFileRepo.putBatch([makeFile(OTHER, 'z.mp4', 'video')]);
  const order: string[] = [];
  const spy = vi.spyOn(localFileRepo, 'scanEntries').mockImplementation(async (rootId) => {
    order.push(rootId);
    if (rootId === ROOT) throw new Error('boom');
    return { scanned: 1, stoppedEarly: false };
  });

  const map = await localLibraryOverviewService.overviewOfAll([ROOT, OTHER]);

  expect(order).toEqual([ROOT, OTHER]);
  expect(map[ROOT]?.status).toBe('failed');
  expect(map[OTHER]?.status).toBe('ready');
  spy.mockRestore();
});

it('summarize 只把 ready 的根计入数字，并把最近入库跨根合并截断', async () => {
  await scanRunRepo.save(makeRun({ id: 'r-a', rootId: ROOT }));
  await localFileRepo.putBatch([
    makeFile(ROOT, 'a1.mp4', 'video', { firstSeenAt: 5 }),
    makeFile(ROOT, 'a2.mp4', 'video', { firstSeenAt: 9 }),
  ]);
  const ready = await localLibraryOverviewService.overviewOf(ROOT);

  __resetLocalScanService();
  await scanRunRepo.save(makeRun({ id: 'r-b', rootId: OTHER }));
  await localFileRepo.putBatch([
    makeFile(OTHER, 'b1.mp4', 'video', { firstSeenAt: 7, size: 10 }),
    makeFile(OTHER, 'b1.srt', 'subtitle', { firstSeenAt: 7 }),
    makeFile(OTHER, 'b2.mp4', 'video', { firstSeenAt: 1, availability: 'missing' }),
  ]);
  const other = await localLibraryOverviewService.overviewOf(OTHER);

  const summary = localLibraryOverviewService.summarize({ [ROOT]: ready, [OTHER]: other });

  expect(summary.ready).toBe(true);
  expect(summary.anyFailed).toBe(false);
  expect(summary.total).toBe(5);
  expect(summary.kindCounts).toEqual({ video: 4, subtitle: 1, nfo: 0, image: 0 });
  expect(summary.missing).toBe(1);
  expect(summary.permissionRequired).toBe(0);
  // 跨根合并后仍按首次入库倒序
  expect(summary.recent.map((f) => f.name)).toEqual(['a2.mp4', 'b1.mp4', 'a1.mp4', 'b2.mp4']);
  expect(summary.recent[1]?.hasSubtitle).toBe(true);
});

it('存在非 ready 根时把对应旗标抬起来，数字仍只来自 ready', async () => {
  await scanRunRepo.save(makeRun({ id: 'r-a', rootId: ROOT }));
  await localFileRepo.putBatch([makeFile(ROOT, 'a1.mp4', 'video')]);
  const ready = await localLibraryOverviewService.overviewOf(ROOT);

  const summary = localLibraryOverviewService.summarize({
    [ROOT]: ready,
    [OTHER]: { ...ready, rootId: OTHER, status: 'failed' },
    'lr:third': { ...ready, rootId: 'lr:third', status: 'running' },
    'lr:fourth': { ...ready, rootId: 'lr:fourth', status: 'no_run' },
  });

  expect(summary).toMatchObject({
    ready: true,
    anyFailed: true,
    anyRunning: true,
    anyNoRun: true,
    total: 1,
  });
});

it('一根都没核对成功时 ready=false，界面因此不会说"片库是空的"', async () => {
  const summary = localLibraryOverviewService.summarize({
    [ROOT]: {
      rootId: ROOT,
      status: 'failed',
      total: 0,
      kindCounts: { video: 0, subtitle: 0, nfo: 0, image: 0 },
      missing: 0,
      permissionRequired: 0,
      recent: [],
      scanned: 0,
      durationMs: 1,
    },
  });

  expect(summary.ready).toBe(false);
  expect(summary.anyFailed).toBe(true);
  expect(summary.total).toBe(0);
  expect(summary.recent).toEqual([]);
});

it('最近入库是有界 TopK：整根读，内存只留 LOCAL_OVERVIEW_RECENT_LIMIT 条', async () => {
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch(
    Array.from({ length: 60 }, (_, i) =>
      makeFile(ROOT, `v${String(i).padStart(2, '0')}.mp4`, 'video', { firstSeenAt: i }),
    ),
  );

  const { recent, total } = await localLibraryOverviewService.overviewOf(ROOT);

  expect(total).toBe(60);
  expect(recent).toHaveLength(LOCAL_OVERVIEW_RECENT_LIMIT);
  // 留下的是最新的 K 条，且顺序稳定
  expect(recent[0]?.name).toBe('v59.mp4');
  expect(recent[recent.length - 1]?.name).toBe(
    `v${String(60 - LOCAL_OVERVIEW_RECENT_LIMIT).padStart(2, '0')}.mp4`,
  );
});
