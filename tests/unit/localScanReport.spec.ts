/**
 * IM-04 批次 A：扫描报告与修复队列的读模型
 *
 * 这批的定位是「把已有证据念成清单」，所以用例锁的四条都是**它凭什么开口**：
 * 1. **不读数的时候一次游标都不碰**——`no_run` / `running` 的断言围绕游标调用次数，
 *    扫描中途读数会把「扫到一半」念成「本轮就这样」；
 * 2. **数字与首页统计同源**——`missing` / `permission` 直接继承概览的结果，且整根
 *    `localFiles` 游标只跑一次（验收标准里「报告数量与文件统计一致」靠的是这个构造）；
 * 3. **没有证据的类是 `null`，不是 0**——字幕编码本轮不探测，写 0 等于对用户说「没有问题」；
 * 4. **明细只到证据给得起的粒度、且有上限**——批次 B 之前 `skippedByExt` / 非权限的
 *    `failedDirs` 台账里只有计数，所以那两类是 `count_only` / 部分明细；有了
 *    `localScanIssues` 之后给得出文件与目录路径，但**分母仍取台账**：样本被上限裁掉时
 *    数量不能跟着变小，超出上限必须打 `truncated`，不许编文件名。
 *
 * 批次 B 的用例在后半段（`有证据行时…` / `老台账…`）：新读到的证据优先，
 * v17 之前的老台账必须退回批次 A 那套说法，否则老轮次会被念成「本轮一个坏文件都没有」。
 *
 * 批次 C 的用例在末段：忽略清单（kv）只藏明细与提示，**台账真值与总数不减**——
 * `count` 照念、`ignored` 单独说、「待处理」按 `count - ignored` 判定。忽略集合读失败时
 * 按空集处理（宁可多提醒，不可悄悄藏掉）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { withTx } from '@/db/index';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { ignore, unignore } from '@/services/localScanIgnoreService';
import { localLibraryOverviewService, __resetLocalLibraryOverview } from '@/services/localLibraryOverviewService';
import { localScanReportService, __resetLocalScanReport } from '@/services/localScanReportService';
import { __resetLocalScanService } from '@/services/localScanService';
import {
  localWorkProjectionService,
  type LocalWorkRootState,
  type LocalWorkRootStatus,
} from '@/services/localWorkProjectionService';
import { LOCAL_REPORT_ITEM_LIMIT } from '@/shared/constants';
import {
  LOCAL_REPORT_ISSUE_META,
  LOCAL_REPORT_ISSUE_ORDER,
  reportQueueHeadline,
} from '@/shared/localScanLabels';
import { stableId } from '@/shared/id';
import type {
  LocalEntryKind,
  LocalFileEntry,
  LocalReportIssueKind,
  LocalScanIssue,
  LocalScanRun,
  LocalWorkRecord,
} from '@/types';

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
    size: 1_500,
    mtimeMs: 500,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 'run-1',
    ...overrides,
  };
}

function makeWork(dirPath: string, over: Partial<LocalWorkRecord> = {}): LocalWorkRecord {
  return {
    workId: stableId('lw', ROOT, dirPath),
    rootId: ROOT,
    dirPath,
    title: dirPath ? dirPath.slice(dirPath.lastIndexOf('/') + 1) : 'Movies',
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: 100,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: 1_000,
    ...over,
  };
}

/**
 * 投影状态替身。
 *
 * 只替 `stateOf` 这一格：报告要的是「索引建没建起来」这个门，不是重建过程本身
 * （重建链路由 `localWorksProjection.spec.ts` 钉），真跑一遍重建会让每个用例都付整根扫描的代价。
 */
function stubProjection(state: LocalWorkRootState, over: Partial<LocalWorkRootStatus> = {}) {
  const status: LocalWorkRootStatus = {
    rootId: ROOT,
    state,
    works: 1,
    builtAt: 1_000,
    lastSkipped: null,
    lastError: null,
    durationMs: 0,
    ...over,
  };
  vi.spyOn(localWorkProjectionService, 'stateOf').mockReturnValue(status);
  return status;
}

/** 投影游标 + 条目游标各跑了几次：口径 1/2 全靠这两个计数说话 */
function spyCursors() {
  const works = vi.spyOn(localWorksRepo, 'scanWorks');
  const files = vi.spyOn(localFileRepo, 'scanEntries');
  return {
    works: () => works.mock.calls.length,
    files: () => files.mock.calls.length,
    restore: () => {
      works.mockRestore();
      files.mockRestore();
    },
  };
}

/**
 * 批次 B 的逐条证据行（`localScanIssues`）。
 *
 * 主键按生产口径由路径派生（`stableId('lsi', …)`），这样"同一路径再撞一次"在用例里
 * 也是覆盖写，与真机一致。写库必须带事务：证据与文件写入同批落是本表的纪律。
 */
function issue(
  kind: LocalScanIssue['kind'],
  relativePath: string,
  code: string | null,
  detail: string,
  at = 1,
  rootId = ROOT,
): LocalScanIssue {
  return {
    id: stableId('lsi', rootId, kind, relativePath),
    rootId,
    runId: 'run-1',
    kind,
    relativePath,
    code,
    detail,
    at,
  };
}

async function seedIssues(rows: LocalScanIssue[]): Promise<void> {
  await withTx(['localScanIssues'], 'readwrite', (tx) => localScanIssueRepo.putBatch(rows, tx));
}

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  __resetLocalLibraryOverview();
  __resetLocalScanReport();
});

it('没有台账：回 no_run，条目与投影游标都不碰', async () => {
  const s = spyCursors();
  const report = await localScanReportService.reportOf(ROOT);

  expect(report.status).toBe('no_run');
  expect(report.runId).toBeNull();
  for (const kind of Object.keys(report.categories) as LocalReportIssueKind[]) {
    expect(report.categories[kind].count, kind).toBeNull();
    expect(report.categories[kind].evidence, kind).toBe('unavailable');
  }
  expect(report.pendingKinds).toEqual([]);
  expect(report.anyUnknown).toBe(true);
  expect(s.works()).toBe(0);
  expect(s.files()).toBe(0);
  s.restore();
});

it('轮次在跑（queued / running）：回 running 且不读数', async () => {
  const s = spyCursors();
  for (const [i, state] of (['queued', 'running'] as const).entries()) {
    __resetLocalScanService();
    __resetLocalLibraryOverview();
    __resetLocalScanReport();
    // startedAt 递增：同戳时 latestByRoot 按主键序取，断言会测错对象
    await scanRunRepo.save(makeRun({ id: `run-${state}`, state, startedAt: 100 + i, finishedAt: null }));
    const report = await localScanReportService.reportOf(ROOT);
    expect(report.status).toBe('running');
    expect(report.categories.missing.count).toBeNull();
  }
  expect(s.works()).toBe(0);
  expect(s.files()).toBe(0);
  s.restore();
});

it('缺失与权限的总数逐字等于首页概览，且整根条目游标只跑一次', async () => {
  const s = spyCursors();
  await scanRunRepo.save(makeRun());
  await localFileRepo.putBatch([
    makeFile(ROOT, 'a.mp4', 'video'),
    makeFile(ROOT, 'b.mkv', 'video', { availability: 'missing' }),
    makeFile(ROOT, 'c.mkv', 'video', { availability: 'missing' }),
    makeFile(ROOT, 'sub/d.mkv', 'video', { availability: 'permission_required' }),
  ]);

  const overview = await localLibraryOverviewService.overviewOf(ROOT);
  const filesAfterOverview = s.files();
  const report = await localScanReportService.reportOf(ROOT);

  expect(report.status).toBe('ready');
  expect(report.categories.missing.count).toBe(overview.missing);
  expect(report.categories.permission.count).toBe(overview.permissionRequired);
  expect(report.categories.missing.count).toBe(2);
  expect(report.categories.permission.count).toBe(1);
  // 同源不是「两处各数一边再祈祷对得上」：报告这一步不该再跑一次整根条目游标
  expect(s.files()).toBe(filesAfterOverview);
  expect(report.failedDirs).toBe(0);
  expect(report.runId).toBe('run-1');
  expect(report.finishedAt).toBe(200);
  s.restore();
});

it('明细来自作品投影：目录粒度、按最近被见过倒序、带上非可用上界', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  await localWorksRepo.replaceRoot(ROOT, [
    makeWork('show/old', { hasMissing: true, fileCount: 5, availableCount: 4, lastScannedAt: 10 }),
    makeWork('show/new', { hasMissing: true, fileCount: 6, availableCount: 2, lastScannedAt: 90 }),
    makeWork('clean'),
  ]);

  const report = await localScanReportService.reportOf(ROOT);
  const missing = report.categories.missing;

  expect(missing.evidence).toBe('items');
  expect(missing.items.map((i) => i.path)).toEqual(['show/new', 'show/old']);
  expect(missing.items[0]?.level).toBe('dir');
  // 6 - 2：这一目录内至少 4 条非可用，是目录级证据的诚实上界，不是条目数
  expect(missing.items[0]?.count).toBe(4);
  expect(missing.items[0]?.total).toBe(6);
  expect(missing.truncated).toBe(false);
  expect(missing.note).toContain('目录粒度');
});

it('待确认按目录数倒序累计，投影没建起来时整类未知而不是 0', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  await localWorksRepo.replaceRoot(ROOT, [
    makeWork('a', { needsReviewCount: 3 }),
    makeWork('b', { needsReviewCount: 7 }),
    makeWork('c'),
  ]);

  const report = await localScanReportService.reportOf(ROOT);

  expect(report.categories.unparsed.count).toBe(10);
  expect(report.categories.unparsed.items.map((i) => [i.path, i.count])).toEqual([
    ['b', 7],
    ['a', 3],
  ]);
  expect(report.pendingKinds).toContain('unparsed');

  // 换一根：没有投影行 + 状态不是 ready ⇒ 未知（写 0 就是「这个根没有待确认」的假保证）
  __resetLocalLibraryOverview();
  __resetLocalScanReport();
  vi.spyOn(localWorkProjectionService, 'stateOf').mockReturnValue(null);
  await scanRunRepo.save(makeRun({ id: 'run-other', rootId: OTHER }));
  const other = await localScanReportService.reportOf(OTHER);

  expect(other.categories.unparsed.count).toBeNull();
  expect(other.categories.unparsed.evidence).toBe('unavailable');
  expect(other.categories.unparsed.note).toContain('还没有建立作品索引');
});

it('作品索引正在重建时待确认说「还没算出来」，且如实带上数字来自上一轮', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('pending');
  await localWorksRepo.replaceRoot(ROOT, [makeWork('a', { needsReviewCount: 2 })]);

  const report = await localScanReportService.reportOf(ROOT);

  expect(report.categories.unparsed.count).toBe(2);
  expect(report.categories.unparsed.note).toContain('取自上一轮');
});

it('老台账（v17 之前跑完的轮次）没有证据行：扩展名退回 count_only，非权限的目录失败也一样', async () => {
  await scanRunRepo.save(
    makeRun({
      stats: { seen: 9, written: 4, skippedByExt: 150, dirs: 3, failedDirs: 3, skippedByDepth: 0 },
      permissionDirs: ['/Movies/x'],
    }),
  );
  stubProjection('ready');

  const report = await localScanReportService.reportOf(ROOT);
  const ext = report.categories.ext_skipped;
  const dir = report.categories.dir_failed;

  expect(ext).toMatchObject({ evidence: 'count_only', count: 150, truncated: false });
  expect(ext.items).toEqual([]);
  expect(ext.note).toContain('没记下具体文件名');

  expect(dir.count).toBe(3);
  // permissionDirs 给得出路径，剩下 2 个只给得出数量
  expect(dir.evidence).toBe('items');
  expect(dir.items.map((i) => [i.path, i.note])).toEqual([['/Movies/x', '授权问题']]);
  expect(dir.truncated).toBe(true);
  expect(dir.note).toContain('另有 2 个目录');
});

it('有证据行时扩展名给得出具体文件，分母仍是台账而不是样本条数', async () => {
  await scanRunRepo.save(
    makeRun({ stats: { seen: 9, written: 4, skippedByExt: 150, dirs: 3, failedDirs: 0, skippedByDepth: 0 } }),
  );
  stubProjection('ready');
  await seedIssues([
    issue('ext_skipped', 'sub/readme.md', null, 'md', 200),
    issue('ext_skipped', 'Movies/notes.txt', null, 'txt', 300),
  ]);

  const ext = (await localScanReportService.reportOf(ROOT)).categories.ext_skipped;

  expect(ext).toMatchObject({ evidence: 'items', count: 150, truncated: true });
  // 明细是文件粒度：修复动作是「忽略它」，不是「重新授权整个目录」
  expect(ext.items.map((i) => [i.level, i.path, i.name, i.note])).toEqual([
    ['file', 'Movies/notes.txt', 'notes.txt', '.txt'],
    ['file', 'sub/readme.md', 'readme.md', '.md'],
  ]);
  expect(ext.items[0]?.count).toBeNull();
  expect(ext.truncated).toBe(true);
  expect(ext.note).toContain('另有 148 条');
  expect(ext.note).toContain(`每类最多列 ${LOCAL_REPORT_ITEM_LIMIT} 条`);
});

it('目录失败明细优先取证据行：授权问题与读不动在说明里分得开', async () => {
  await scanRunRepo.save(
    makeRun({
      stats: { seen: 1, written: 1, skippedByExt: 0, dirs: 4, failedDirs: 3, skippedByDepth: 0 },
      permissionDirs: ['/Movies/x'],
    }),
  );
  stubProjection('ready');
  await seedIssues([
    issue('dir_failed', 'a', 'E_PERMISSION_REQUIRED', 'SecurityError：grant first', 100),
    issue('dir_failed', 'b', 'E_ROOT_UNAVAILABLE', 'NotFoundError：E_ROOT_UNAVAILABLE：gone', 200),
  ]);

  const dir = (await localScanReportService.reportOf(ROOT)).categories.dir_failed;

  expect(dir).toMatchObject({ evidence: 'items', count: 3, truncated: true });
  // 按「最后一次撞见」倒序；permissionDirs 那条没证据支撑，不再冒充本轮明细
  expect(dir.items.map((i) => [i.level, i.path, i.note])).toEqual([
    ['dir', 'b', 'NotFoundError：E_ROOT_UNAVAILABLE：gone'],
    ['dir', 'a', '授权问题'],
  ]);
  expect(dir.items.map((i) => i.path)).not.toContain('/Movies/x');
  expect(dir.note).toContain('另有 1 个目录');
});

it('证据行的原文过长时截断，不把整串桥错误堆进界面', async () => {
  await scanRunRepo.save(
    makeRun({ stats: { seen: 1, written: 1, skippedByExt: 0, dirs: 2, failedDirs: 1, skippedByDepth: 0 } }),
  );
  stubProjection('ready');
  await seedIssues([issue('dir_failed', 'deep/sub', 'E_ROOT_UNAVAILABLE', 'x'.repeat(200), 100)]);

  const dir = (await localScanReportService.reportOf(ROOT)).categories.dir_failed;

  expect(dir.items).toHaveLength(1);
  expect(dir.items[0]?.note).toBe(`${'x'.repeat(60)}…`);
  expect(dir.truncated).toBe(false);
  expect(dir.note).toBeNull();
});

it('证据行超过明细上限：只留最近的上限条，数量仍按台账算差额', async () => {
  const total = LOCAL_REPORT_ITEM_LIMIT + 2;
  await scanRunRepo.save(
    makeRun({ stats: { seen: total, written: 0, skippedByExt: total, dirs: 1, failedDirs: 0, skippedByDepth: 0 } }),
  );
  stubProjection('ready');
  await seedIssues(
    Array.from({ length: total }, (_, i) => issue('ext_skipped', `d${i}/x${i}.bin`, null, 'bin', 1_000 + i)),
  );

  const ext = (await localScanReportService.reportOf(ROOT)).categories.ext_skipped;

  expect(ext.items).toHaveLength(LOCAL_REPORT_ITEM_LIMIT);
  expect(ext.items[0]?.path).toBe(`d${total - 1}/x${total - 1}.bin`);
  expect(ext.count).toBe(total);
  expect(ext.truncated).toBe(true);
  expect(ext.note).toContain('另有 2 条');
});

it('同一路径的证据只算一条明细，且读证据不再多跑一次整根条目游标', async () => {
  const s = spyCursors();
  await scanRunRepo.save(
    makeRun({ stats: { seen: 3, written: 1, skippedByExt: 1, dirs: 2, failedDirs: 1, skippedByDepth: 0 } }),
  );
  stubProjection('ready');
  // 续扫重撞同一个坏目录：主键由路径派生，落库是覆盖，明细因此不会翻倍
  await seedIssues([issue('dir_failed', 'MovieA', 'E_PERMISSION_REQUIRED', 'SecurityError：grant', 100)]);
  await seedIssues([issue('dir_failed', 'MovieA', 'E_PERMISSION_REQUIRED', 'SecurityError：grant again', 260)]);

  const report = await localScanReportService.reportOf(ROOT);

  expect(report.categories.dir_failed.items).toHaveLength(1);
  expect(report.categories.dir_failed.items[0]).toMatchObject({ at: 260, note: '授权问题' });
  // 证据按族过滤：目录那两行不该混进「扩展名跳过」的明细里，那一族仍只有计数
  expect(report.categories.ext_skipped).toMatchObject({ evidence: 'count_only', count: 1, items: [] });
  expect(s.files()).toBe(1);
  s.restore();
});

it('一轮目录都没失败时 dir_failed 是 0 而不是「未知」，权限明细也不虚报', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');

  const report = await localScanReportService.reportOf(ROOT);

  expect(report.categories.dir_failed).toMatchObject({ evidence: 'items', count: 0, truncated: false });
  expect(report.categories.dir_failed.note).toBeNull();
});

it('字幕编码本轮不探测：恒为未知，并把 anyUnknown 抬起来', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');

  const report = await localScanReportService.reportOf(ROOT);

  expect(report.categories.subtitle_codec).toMatchObject({
    evidence: 'unavailable',
    count: null,
    items: [],
  });
  expect(report.categories.subtitle_codec.note).toContain('没有探测');
  expect(report.anyUnknown).toBe(true);
  expect(report.pendingKinds).not.toContain('subtitle_codec');
});

it('明细有上限：超过 LOCAL_REPORT_ITEM_LIMIT 个目录只留上限条并打 truncated', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  const rows = Array.from({ length: LOCAL_REPORT_ITEM_LIMIT + 3 }, (_, i) =>
    makeWork(`d${String(i).padStart(2, '0')}`, {
      hasPermissionIssue: true,
      fileCount: 2,
      availableCount: 0,
      lastScannedAt: i,
    }),
  );
  await localWorksRepo.replaceRoot(ROOT, rows);

  const report = await localScanReportService.reportOf(ROOT);
  const permission = report.categories.permission;

  expect(permission.items).toHaveLength(LOCAL_REPORT_ITEM_LIMIT);
  expect(permission.truncated).toBe(true);
  // 留下的是最近被见到的那批（i 最大的 d22…d03）
  expect(permission.items[0]?.path).toBe('d22');
});

it('同一轮命中缓存不重跑游标；轮次戳或投影 builtAt 变化才重算', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  await localWorksRepo.replaceRoot(ROOT, [makeWork('a', { needsReviewCount: 1 })]);

  const s1 = spyCursors();
  await localScanReportService.reportOf(ROOT);
  await localScanReportService.reportOf(ROOT);
  expect(s1.works()).toBe(1);
  expect(s1.files()).toBe(1);
  s1.restore();

  // 投影重建完成（builtAt 变化）：待确认数可能整个变掉，缓存必须作废
  __resetLocalLibraryOverview();
  const p2 = stubProjection('ready', { builtAt: 2_000 });
  const s2 = spyCursors();
  await localScanReportService.reportOf(ROOT);
  expect(s2.works()).toBe(1);
  s2.restore();

  // 新一轮落定：轮次戳变了
  __resetLocalScanService();
  __resetLocalLibraryOverview();
  stubProjection('ready', { builtAt: p2.builtAt });
  await scanRunRepo.save(
    makeRun({ id: 'run-2', generation: 2, startedAt: 300, updatedAt: 400, finishedAt: 400 }),
  );
  const s3 = spyCursors();
  const second = await localScanReportService.reportOf(ROOT);
  expect(s3.works()).toBe(1);
  expect(second.runId).toBe('run-2');
  s3.restore();
});

it('invalidate 只丢缓存不打断在途，指定根不影响别的根', async () => {
  await scanRunRepo.save(makeRun());
  await scanRunRepo.save(makeRun({ id: 'run-other', rootId: OTHER }));
  stubProjection('ready');
  const s = spyCursors();

  await localScanReportService.reportOfAll([ROOT, OTHER]);
  expect(s.works()).toBe(2);

  localScanReportService.invalidate(ROOT);
  await localScanReportService.reportOfAll([ROOT, OTHER]);
  expect(s.works()).toBe(3);
  s.restore();
});

it('条目游标读失败：报告镜像概览的 failed，各类全 null 且不进缓存', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  const spy = vi.spyOn(localFileRepo, 'scanEntries').mockRejectedValueOnce(new Error('transaction-abort'));

  const first = await localScanReportService.reportOf(ROOT);

  expect(first.status).toBe('failed');
  expect(first.categories.missing.count).toBeNull();
  expect(first.pendingKinds).toEqual([]);
  expect(first.anyUnknown).toBe(true);
  spy.mockRestore();

  // 失败不写缓存：下一次触发还会真去读
  const second = await localScanReportService.reportOf(ROOT);
  expect(second.status).toBe('ready');
});

it('多根报告串行取数，单根失败不连坐其它根', async () => {
  await scanRunRepo.save(makeRun());
  await scanRunRepo.save(makeRun({ id: 'run-other', rootId: OTHER }));
  stubProjection('ready');
  const order: string[] = [];
  const spy = vi.spyOn(localFileRepo, 'scanEntries').mockImplementation(async (rootId) => {
    order.push(rootId);
    if (rootId === ROOT) throw new Error('boom');
    return { scanned: 0, stoppedEarly: false };
  });

  const map = await localScanReportService.reportOfAll([ROOT, OTHER]);

  expect(order).toEqual([ROOT, OTHER]);
  expect(map[ROOT]?.status).toBe('failed');
  expect(map[OTHER]?.status).toBe('ready');
  spy.mockRestore();
});

it('summarize 跨根相加，某一根某类没证据时该类整体未知', async () => {
  await scanRunRepo.save(makeRun({ id: 'r-a', rootId: ROOT }));
  await localFileRepo.putBatch([
    makeFile(ROOT, 'a.mp4', 'video', { availability: 'missing' }),
    makeFile(ROOT, 'b.mp4', 'video', { availability: 'missing' }),
  ]);
  stubProjection('ready');
  const ready = await localScanReportService.reportOf(ROOT);

  __resetLocalScanService();
  __resetLocalLibraryOverview();
  __resetLocalScanReport();
  await scanRunRepo.save(makeRun({ id: 'r-b', rootId: OTHER }));
  const other = await localScanReportService.reportOf(OTHER);

  const summary = localScanReportService.summarize({ [ROOT]: ready, [OTHER]: other });

  expect(summary.ready).toBe(true);
  expect(summary.counts.missing).toBe(2);
  // 字幕编码在两个根都是未知：合并后不能因为「另一根读到了 0」就变成已知
  expect(summary.counts.subtitle_codec).toBeNull();
  expect(summary.anyUnknown).toBe(true);
  expect(summary.pendingKinds).toEqual(['missing']);
});

it('某一根整个没核对成功：抬 anyFailed，已核对的数字仍来自 ready 的根', async () => {
  await scanRunRepo.save(makeRun({ id: 'r-a', rootId: ROOT }));
  await localFileRepo.putBatch([makeFile(ROOT, 'a.mp4', 'video', { availability: 'missing' })]);
  stubProjection('ready');
  const ready = await localScanReportService.reportOf(ROOT);
  const failed = await localScanReportService.reportOf(OTHER);

  expect(failed.status).toBe('no_run');
  const summary = localScanReportService.summarize({ [ROOT]: ready, [OTHER]: failed });

  expect(summary).toMatchObject({ ready: true, anyNoRun: true, anyUnknown: true });
  expect(summary.counts.missing).toBe(1);
});

it('一根都没核对成功时 ready=false，首页因此不会说「没有待处理」', async () => {
  const summary = localScanReportService.summarize({
    [ROOT]: await localScanReportService.reportOf(ROOT),
  });

  expect(summary.ready).toBe(false);
  expect(summary.pendingKinds).toEqual([]);
  expect(reportQueueHeadline(summary, false)).toBe('还没有扫描记录');
});

it('全 0 但字幕没探测时，结论是「已核对的部分没有待处理」而不是「没有问题」', async () => {
  await scanRunRepo.save(makeRun());
  stubProjection('ready');
  await localFileRepo.putBatch([makeFile(ROOT, 'a.mp4', 'video')]);

  const report = await localScanReportService.reportOf(ROOT);
  const summary = localScanReportService.summarize({ [ROOT]: report });

  expect(report.pendingKinds).toEqual([]);
  expect(summary.pendingKinds).toEqual([]);
  expect(summary.anyUnknown).toBe(true);
  expect(reportQueueHeadline(summary, false)).toBe('已核对的部分没有待处理');
});

/* ---------- 批次 C：忽略清单只藏明细与提示，台账真值与总数不减 ---------- */

it('扩展名跳过：被忽略的路径不进明细、不进「另有 N 条」，总数与 ignored 各念各的', async () => {
  await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, skippedByExt: 3 } }));
  await seedIssues([
    issue('ext_skipped', 'a.txt', null, 'txt', 3),
    issue('ext_skipped', 'b.log', null, 'log', 2),
    issue('ext_skipped', 'c.tmp', null, 'tmp', 1),
  ]);
  await ignore(ROOT, 'b.log');
  stubProjection('ready');

  const report = await localScanReportService.reportOf(ROOT);
  const ext = report.categories.ext_skipped;

  expect(ext.count).toBe(3);
  expect(ext.ignored).toBe(1);
  expect(ext.items.map((i) => i.path)).toEqual(['a.txt', 'c.tmp']);
  expect(ext.note).toContain('已忽略 1 条');
  expect(ext.note).not.toContain('另有');
  // 还剩 2 条没处理：pending 照旧在列，只是 b.log 那条不再念
  expect(report.pendingKinds).toContain('ext_skipped');
  // 忽略不越界：投影类的数字一个都不动
  expect(report.categories.missing.count).toBe(0);
  expect(report.categories.unparsed.count).toBe(0);
});

it('整类全被忽略时该类退出 pending，但计数仍如实念 1 并写「已忽略」', async () => {
  await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, skippedByExt: 1 } }));
  await seedIssues([issue('ext_skipped', 'only.txt', null, 'txt', 1)]);
  await ignore(ROOT, 'only.txt');

  const report = await localScanReportService.reportOf(ROOT);
  const ext = report.categories.ext_skipped;

  expect(ext).toMatchObject({ count: 1, ignored: 1, truncated: false });
  expect(ext.items).toEqual([]);
  expect(ext.note).toBe('已忽略 1 条，不再列出。');
  expect(report.pendingKinds).toEqual([]);

  const summary = localScanReportService.summarize({ [ROOT]: report });
  expect(summary.pendingKinds).toEqual([]);
  expect(summary.ignored.ext_skipped).toBe(1);
  expect(summary.counts.ext_skipped).toBe(1);
});

it('目录读失败（证据行）：被忽略的目录退出明细，note 念个数而不是把它算成没列全', async () => {
  await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, failedDirs: 3 } }));
  await seedIssues([
    issue('dir_failed', 'gone1', 'E_PERMISSION_REQUIRED', 'E_PERMISSION_REQUIRED：denied', 3),
    issue('dir_failed', 'gone2', 'E_ROOT_UNAVAILABLE', 'E_ROOT_UNAVAILABLE：gone', 2),
    issue('dir_failed', 'gone3', 'E_PERMISSION_REQUIRED', 'E_PERMISSION_REQUIRED：denied', 1),
  ]);
  await ignore(ROOT, 'gone2');

  const report = await localScanReportService.reportOf(ROOT);
  const dir = report.categories.dir_failed;

  expect(dir.count).toBe(3);
  expect(dir.ignored).toBe(1);
  expect(dir.items.map((i) => i.path)).toEqual(['gone1', 'gone3']);
  expect(dir.note).toContain('已忽略 1 个目录');
  expect(dir.note).not.toContain('另有');
});

it('目录读失败（permissionDirs 兜底）：同一相对路径空间照样认忽略', async () => {
  await scanRunRepo.save(
    makeRun({ permissionDirs: ['gone'], stats: { ...makeRun().stats, failedDirs: 2 } }),
  );
  await ignore(ROOT, 'gone');

  const report = await localScanReportService.reportOf(ROOT);
  const dir = report.categories.dir_failed;

  expect(dir.count).toBe(2);
  expect(dir.ignored).toBe(1);
  expect(dir.items.map((i) => i.path)).toEqual([]);
  expect(dir.note).toContain('已忽略 1 个目录');
  expect(dir.note).toContain('另有 1 个目录的失败原因不是权限');
});

it('忽略后报告立即变化（事件丢缓存），恢复后原样念回；全程不换轮次', async () => {
  await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, skippedByExt: 1 } }));
  await seedIssues([issue('ext_skipped', 'only.txt', null, 'txt', 1)]);

  const before = await localScanReportService.reportOf(ROOT);
  expect(before.pendingKinds).toEqual(['ext_skipped']);

  await ignore(ROOT, 'only.txt');
  const after = await localScanReportService.reportOf(ROOT);
  expect(after.runId).toBe(before.runId);
  expect(after.categories.ext_skipped.items).toEqual([]);
  expect(after.pendingKinds).toEqual([]);

  await unignore(ROOT, 'only.txt');
  const restored = await localScanReportService.reportOf(ROOT);
  expect(restored.categories.ext_skipped.items.map((i) => i.path)).toEqual(['only.txt']);
  expect(restored.pendingKinds).toEqual(['ext_skipped']);
});

it('没有忽略记录时各类 ignored 为 0，summary 的形状照旧', async () => {
  await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, skippedByExt: 2 } }));
  await seedIssues([issue('ext_skipped', 'a.txt', null, 'txt', 1)]);

  const report = await localScanReportService.reportOf(ROOT);
  for (const kind of Object.keys(report.categories) as LocalReportIssueKind[]) {
    expect(report.categories[kind].ignored, kind).toBe(0);
  }

  const summary = localScanReportService.summarize({ [ROOT]: report });
  expect(summary.counts.ext_skipped).toBe(2);
  expect(summary.ignored.ext_skipped).toBe(0);
  expect(summary.pendingKinds).toEqual(['ext_skipped']);
});

/**
 * BUG-04 批次 C：配对失败（`rematch_unmatched`）进修复队列。
 *
 * 这一族的难点不是「列不列得出文件」，而是**同一个数字在不同台账状态下有没有资格开口**：
 * 脏轮压根没做配对（`stats.unmatched` 缺格）→ 未知；核算过但老台账只留了数字 → `count_only`；
 * 本轮有证据行 → `items`。三档说错任何一档，界面就会把「没核算」念成「一条都没落下」。
 */
describe('配对失败进修复队列（BUG-04 批次 C）', () => {
  it('这一轮没资格配对：该类未知而不是 0，也不抬 pending', async () => {
    await scanRunRepo.save(makeRun());
    stubProjection('ready');

    const report = await localScanReportService.reportOf(ROOT);
    const cat = report.categories.rematch_unmatched;

    expect(cat).toMatchObject({ evidence: 'unavailable', count: null, items: [] });
    expect(cat.note).toContain('没有可念的数');
    expect(report.pendingKinds).not.toContain('rematch_unmatched');
    expect(report.anyUnknown).toBe(true);
  });

  it('核算过且确实一条没落下：items + 0，与「没核算」分得开', async () => {
    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, unmatched: 0 } }));
    stubProjection('ready');

    const cat = (await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched;
    expect(cat).toMatchObject({ evidence: 'items', count: 0, note: null });
  });

  it('老台账只有数字：退回 count_only，文案承认没记下是哪个文件', async () => {
    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, unmatched: 3 } }));
    stubProjection('ready');

    const cat = (await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched;
    expect(cat).toMatchObject({ evidence: 'count_only', count: 3, items: [] });
    expect(cat.note).toContain('没记下是哪个文件');
  });

  it('有证据行时给得出新文件路径与成因，分母仍是台账而不是样本条数', async () => {
    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, unmatched: 40 } }));
    stubProjection('ready');
    await seedIssues([
      issue('rematch_unmatched', 'Movies/Ep02 [1080p].mp4', 'ambiguous', '同尺寸候选不止一个，且都没有可信指纹，认不出对应哪一条', 300),
      issue('rematch_unmatched', 'Movies/Ep03.mp4', 'sample_failed', '新文件采样读不到，无法用内容指纹对齐', 200),
    ]);

    const cat = (await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched;
    expect(cat).toMatchObject({ evidence: 'items', count: 40, truncated: true });
    // 明细是文件粒度（与 ext_skipped 同档），修复动作是「对一下名字」，不是「重新授权」
    expect(cat.items.map((i) => [i.level, i.path, i.name, i.note])).toEqual([
      ['file', 'Movies/Ep02 [1080p].mp4', 'Ep02 [1080p].mp4', '同尺寸候选不止一个，且都没有可信指纹，认不出对应哪一条'],
      ['file', 'Movies/Ep03.mp4', 'Ep03.mp4', '新文件采样读不到，无法用内容指纹对齐'],
    ]);
    expect(cat.note).toContain('另有 38 条');
    expect(cat.note).toContain(`每类最多列 ${LOCAL_REPORT_ITEM_LIMIT} 条`);
  });

  it('被忽略的配对失败退出明细与 pending，台账真值照念、ignored 单说', async () => {
    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, unmatched: 1 } }));
    stubProjection('ready');
    await seedIssues([issue('rematch_unmatched', 'Ep04.mp4', 'hash_mismatch', '内容指纹与所有候选都对不上', 100)]);
    await ignore(ROOT, 'Ep04.mp4');

    const report = await localScanReportService.reportOf(ROOT);
    const cat = report.categories.rematch_unmatched;

    expect(cat).toMatchObject({ evidence: 'items', count: 1, ignored: 1 });
    expect(cat.items).toEqual([]);
    expect(cat.note).toContain('已忽略 1 条');
    expect(report.pendingKinds).not.toContain('rematch_unmatched');
  });

  it('四种态下这一类都有话可说：no_run / running / failed 未知，ready 才给数', async () => {
    // 没有台账
    expect((await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched.evidence).toBe(
      'unavailable',
    );

    __resetLocalScanService();
    __resetLocalLibraryOverview();
    __resetLocalScanReport();
    await scanRunRepo.save(makeRun({ id: 'run-running', state: 'running', startedAt: 101, finishedAt: null }));
    expect((await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched.count).toBeNull();

    __resetLocalScanService();
    __resetLocalLibraryOverview();
    __resetLocalScanReport();
    await scanRunRepo.save(makeRun({ id: 'run-failed', state: 'failed', errorCode: 'E_LOCAL_SCAN' }));
    expect((await localScanReportService.reportOf(ROOT)).categories.rematch_unmatched.count).toBeNull();

    __resetLocalScanService();
    __resetLocalLibraryOverview();
    __resetLocalScanReport();
    await scanRunRepo.save(
      makeRun({ id: 'run-ready', startedAt: 103, updatedAt: 203, finishedAt: 203, stats: { ...makeRun().stats, unmatched: 2 } }),
    );
    stubProjection('ready');
    const ready = await localScanReportService.reportOf(ROOT);
    expect(ready.categories.rematch_unmatched).toMatchObject({ evidence: 'count_only', count: 2 });
    expect(reportQueueHeadline(localScanReportService.summarize({ [ROOT]: ready }), false)).toContain('1 类待处理');
  });

  it('新类的标签出处唯一，且呈现顺序紧跟「文件不存在」', () => {
    expect(LOCAL_REPORT_ISSUE_ORDER.indexOf('rematch_unmatched')).toBe(
      LOCAL_REPORT_ISSUE_ORDER.indexOf('missing') + 1,
    );
    expect(LOCAL_REPORT_ISSUE_META.rematch_unmatched).toMatchObject({
      label: '改名/移动未确认',
      countLabel: '未接上',
      source: '本轮台账',
      tone: 'warn',
      ignoredUnit: '条',
    });
    // 修复动作必须念得出「怎么做」，不能只说「有问题」
    expect(LOCAL_REPORT_ISSUE_META.rematch_unmatched.repair).toContain('重扫');
  });
});

/* ---------- BUG-03 批次 B：归并读数进报告 ---------- */

describe('同路径重复行的归并读数', () => {
  it('真合并过才念那句，「并了几条」与「搬了几项」各念各的', async () => {
    await scanRunRepo.save(
      makeRun({ stats: { ...makeRun().stats, duplicatesMerged: 3, duplicateDataMoved: 1 } }),
    );
    stubProjection('ready');

    const report = await localScanReportService.reportOf(ROOT);
    expect(report.mergeNote).toBe(
      '本轮合并 3 条同路径重复行，其中 1 项挂在旧行上的用户数据已改到新行。',
    );
  });

  it('一项都没搬时明说「旧行上没有」，不写成「其中 0 项」', async () => {
    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, duplicatesMerged: 2 } }));
    stubProjection('ready');

    expect((await localScanReportService.reportOf(ROOT)).mergeNote).toBe(
      '本轮合并 2 条同路径重复行（旧行上没有需要搬走的用户数据）。',
    );
  });

  it('没合并过就是 null：本轮记 0 与老台账缺格都不摆句子', async () => {
    stubProjection('ready');
    expect((await localScanReportService.reportOf(ROOT)).mergeNote).toBeNull();

    await scanRunRepo.save(makeRun({ stats: { ...makeRun().stats, duplicatesMerged: 0 } }));
    __resetLocalScanReport();
    expect((await localScanReportService.reportOf(ROOT)).mergeNote).toBeNull();
  });
});
