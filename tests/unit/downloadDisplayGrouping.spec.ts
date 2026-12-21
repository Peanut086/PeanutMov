import { describe, expect, it } from 'vitest';

import {
  buildDownloadRecordGroups,
  countDownloadRecords,
  downloadBatchLabel,
  downloadRecordGroupKey,
  downloadTaskQuality,
  groupCompletedByMedia,
  matchesRecordStatus,
  parseDownloadRecordFilter,
  summarizeDownloadQueue,
} from '@/services/downloadBatch';
import { isSuspectTask } from '@/shared/downloadIntegrity';
import type { DownloadTask } from '@/types';

const NOW = 1_700_000_000_000;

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
    quality: null,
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

describe('groupCompletedByMedia', () => {
  it('跨批次按集号数值排序，空集号置后', () => {
    const groups = groupCompletedByMedia([
      task({ id: 'e16', episodeNumber: 16, batchId: 'batch-new', priority: 1 }),
      task({ id: 'e10', episodeNumber: 10, batchId: 'batch-old', priority: 2 }),
      task({ id: 'e2', episodeNumber: 2, batchId: 'batch-old', priority: 3 }),
      task({ id: 'movie', episodeNumber: null, episodeTitle: null, batchId: 'batch-new' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0].tasks.map((row) => row.id)).toEqual(['e2', 'e10', 'e16', 'movie']);
  });

  it('媒体按剧名排序，同名不同媒体不合并', () => {
    const groups = groupCompletedByMedia([
      task({ id: 'soldier-b', mediaId: 'demo:b', title: '士兵突击' }),
      task({ id: 'breaking-bad', mediaId: 'demo:c', title: '绝命毒师' }),
      task({ id: 'soldier-a', mediaId: 'demo:a', title: '士兵突击' }),
    ]);

    expect(groups.map((group) => group.mediaId)).toEqual(['demo:c', 'demo:a', 'demo:b']);
  });

  it('同集多线路记录保留，并按完成时间稳定排序', () => {
    const groups = groupCompletedByMedia([
      task({ id: 'new', episodeId: 'e1-new', lineId: 'line-b', completedAt: NOW + 2 }),
      task({ id: 'old', episodeId: 'e1-old', lineId: 'line-a', completedAt: NOW + 1 }),
    ]);

    expect(groups[0].tasks.map((row) => row.id)).toEqual(['old', 'new']);
  });

  it('只展示已完成任务', () => {
    const groups = groupCompletedByMedia([
      task({ id: 'done' }),
      task({ id: 'active', status: 'downloading' }),
    ]);

    expect(groups[0].tasks.map((row) => row.id)).toEqual(['done']);
  });
});

describe('buildDownloadRecordGroups', () => {
  it('同一媒体跨批次、跨状态只生成一个总组', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'active', episodeNumber: 1, status: 'downloading', batchId: 'batch-a' }),
      task({ id: 'failed', episodeNumber: 2, status: 'failed', batchId: 'batch-b' }),
      task({ id: 'canceled', episodeNumber: 3, status: 'canceled', batchId: 'batch-b' }),
      task({ id: 'done-4', episodeNumber: 4, batchId: 'batch-a' }),
      task({ id: 'done-5', episodeNumber: 5, batchId: 'batch-b' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      mediaId: 'demo:m1',
      totalCount: 5,
      visibleCount: 5,
      completedCount: 2,
      activeCount: 1,
      attentionCount: 2,
      progress: 0.4,
      sizeBytes: 2000,
    });
    expect(groups[0].activeBatches).toHaveLength(1);
    expect(groups[0].attentionBatches).toHaveLength(1);
    expect(groups[0].completedTasks.map((row) => row.id)).toEqual(['done-4', 'done-5']);
  });

  it('同剧跨 mediaId、线路和批次只生成一个展示组，原任务身份保留', () => {
    const rows = [
      task({ id: 'a', mediaId: 'demo:a', episodeId: 'demo:a:e1', lineId: 'line-a', batchId: 'batch-a' }),
      task({ id: 'b', mediaId: 'demo:b', episodeId: 'demo:b:e1', lineId: 'line-b', batchId: 'batch-b', completedAt: NOW + 1 }),
      task({ id: 'active', mediaId: 'demo:c', episodeId: 'demo:c:e2', episodeNumber: 2, status: 'downloading', batchId: 'batch-c' }),
      task({ id: 'failed', mediaId: 'demo:c', episodeId: 'demo:c:e3', episodeNumber: 3, status: 'failed', batchId: 'batch-c' }),
    ];
    const groups = buildDownloadRecordGroups(rows);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      key: downloadRecordGroupKey(rows[0]),
      mediaId: 'demo:a',
      totalCount: 4,
      visibleCount: 4,
      completedCount: 2,
      activeCount: 1,
      attentionCount: 1,
    });
    expect(groups[0].completedTasks.map((row) => row.id)).toEqual(['a', 'b']);
    const rendered = [
      ...groups[0].activeBatches.flatMap((batch) => batch.tasks),
      ...groups[0].attentionBatches.flatMap((batch) => batch.tasks),
      ...groups[0].completedTasks,
    ];
    for (const row of rows) expect(rendered).toContain(row);
    expect(rows.map((row) => row.mediaId)).toEqual(['demo:a', 'demo:b', 'demo:c', 'demo:c']);
  });

  it('不同剧与不同季保持独立展示组', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 's3-a', mediaId: 'demo:a', title: '绝命毒师 第三季' }),
      task({ id: 's3-b', mediaId: 'demo:b', title: '绝命毒师 S03' }),
      task({ id: 's4', mediaId: 'demo:c', title: '绝命毒师 第四季' }),
      task({ id: 'other', mediaId: 'demo:d', title: '士兵突击' }),
    ]);

    expect(groups).toHaveLength(3);
    expect(groups.find((group) => group.completedTasks.some((row) => row.id === 's3-a'))?.completedTasks.map((row) => row.id))
      .toEqual(['s3-a', 's3-b']);
    expect(groups.find((group) => group.completedTasks.some((row) => row.id === 's4'))?.completedTasks.map((row) => row.id))
      .toEqual(['s4']);
  });

  it('空标题按原 mediaId 隔离，避免误合并', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'a', mediaId: 'demo:a', title: '   ' }),
      task({ id: 'b', mediaId: 'demo:b', title: '' }),
    ]);

    expect(groups.map((group) => group.key)).toEqual(['media:demo:a', 'media:demo:b']);
    expect(groups.map((group) => group.title)).toEqual(['未命名内容', '未命名内容']);
  });

  it('搜索与状态筛选仍作用于跨线路合并后的组内任务', () => {
    const rows = [
      task({ id: 'done', mediaId: 'demo:a', episodeNumber: 1 }),
      task({ id: 'active', mediaId: 'demo:b', episodeNumber: 2, status: 'downloading' }),
      task({ id: 'failed', mediaId: 'demo:c', episodeNumber: 3, status: 'failed' }),
    ];

    const active = buildDownloadRecordGroups(rows, { filter: 'active' });
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ totalCount: 3, visibleCount: 1, activeCount: 1, completedCount: 1 });
    expect(active[0].activeBatches.flatMap((batch) => batch.tasks.map((row) => row.id))).toEqual(['active']);

    const searched = buildDownloadRecordGroups(rows, { query: '第2集' });
    expect(searched).toHaveLength(1);
    expect(searched[0].visibleCount).toBe(1);
    expect(searched[0].activeBatches.flatMap((batch) => batch.tasks.map((row) => row.id))).toEqual(['active']);
  });

  it('进行中跨批次按最小 priority 排序，批内保持队列次序', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'old-2', episodeNumber: 2, status: 'queued', priority: 6, batchId: 'batch_100_old' }),
      task({ id: 'new-2', episodeNumber: 2, status: 'paused', priority: 2, batchId: 'batch_200_new' }),
      task({ id: 'old-1', episodeNumber: 1, status: 'downloading', priority: 5, batchId: 'batch_100_old' }),
      task({ id: 'new-1', episodeNumber: 1, status: 'queued', priority: 1, batchId: 'batch_200_new' }),
    ]);

    expect(groups[0].activeBatches.map((batch) => batch.batchId)).toEqual(['batch_200_new', 'batch_100_old']);
    expect(groups[0].activeBatches.flatMap((batch) => batch.tasks.map((row) => row.id))).toEqual([
      'new-1', 'new-2', 'old-1', 'old-2',
    ]);
  });

  it('状态筛选不混入其它状态，「需处理」含已取消（UI-D-A）', () => {
    const rows = [
      task({ id: 'active', status: 'downloading' }),
      task({ id: 'paused', episodeNumber: 2, status: 'paused' }),
      task({ id: 'failed', episodeNumber: 3, status: 'failed' }),
      task({ id: 'canceled', episodeNumber: 4, status: 'canceled' }),
      task({ id: 'done', episodeNumber: 5 }),
    ];
    const idsFor = (filter: 'all' | 'active' | 'completed' | 'failed') =>
      buildDownloadRecordGroups(rows, { filter }).flatMap((group) => [
        ...group.activeBatches.flatMap((batch) => batch.tasks),
        ...group.attentionBatches.flatMap((batch) => batch.tasks),
        ...group.completedTasks,
      ]).map((row) => row.id);

    expect(idsFor('active')).toEqual(['active', 'paused']);
    // 断言的是成员关系（需处理含已取消），批次顺序由时间戳决定，不在本条口径内
    expect(idsFor('failed').slice().sort()).toEqual(['canceled', 'failed']);
    expect(idsFor('completed')).toEqual(['done']);
    expect(idsFor('all')).toEqual(['active', 'paused', 'canceled', 'failed', 'done']);
  });

  it('页签计数与筛选共用同一口径，已暂停单列（UI-D-A）', () => {
    const rows = [
      task({ id: 'active', status: 'downloading' }),
      task({ id: 'paused', episodeNumber: 2, status: 'paused' }),
      task({ id: 'failed', episodeNumber: 3, status: 'failed' }),
      task({ id: 'canceled', episodeNumber: 4, status: 'canceled' }),
      task({ id: 'done', episodeNumber: 5 }),
    ];
    expect(countDownloadRecords(rows)).toMatchObject({
      all: 5,
      active: 2,
      completed: 1,
      // 需处理 = failed + canceled，与组内 attentionCount 同数
      failed: 2,
      paused: 1,
    });
    expect(countDownloadRecords([])).toMatchObject({ all: 0, active: 0, completed: 0, failed: 0, paused: 0 });
  });

  it('搜索匹配剧名、集数、分集标题、批次日期、批次 ID 与清晰度', () => {
    const timestamp = new Date(2026, 10, 30, 9, 5).getTime();
    const batchId = `batch_${timestamp}_abc`;
    const rows = [task({
      id: 'match',
      episodeNumber: 2,
      episodeTitle: '开局',
      batchId,
      selectedHeight: 1080,
      createdAt: timestamp,
    })];

    for (const query of ['士兵突击', '第2集', '开局', '11月30日', '2026-11-30', batchId, '1080P']) {
      const groups = buildDownloadRecordGroups(rows, { query, now: timestamp });
      expect(groups, query).toHaveLength(1);
      expect(groups[0].visibleCount, query).toBe(1);
    }
    expect(buildDownloadRecordGroups(rows, { query: '不存在的剧名' })).toEqual([]);
  });

  it('搜索后 visibleCount 缩小，但媒体头的完整统计保持不变', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'e1', episodeNumber: 1 }),
      task({ id: 'e2', episodeNumber: 2 }),
      task({ id: 'e3', episodeNumber: 3 }),
    ], { query: '第2集' });

    expect(groups[0]).toMatchObject({ totalCount: 3, visibleCount: 1, completedCount: 3, progress: 1 });
    expect(groups[0].completedTasks.map((row) => row.id)).toEqual(['e2']);
  });

  it('无批次任务各自成批，不会被当成可整批重试的一组', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'a', episodeNumber: 1, status: 'failed', batchId: undefined }),
      task({ id: 'b', episodeNumber: 2, status: 'failed', batchId: undefined }),
    ]);

    expect(groups[0].attentionBatches.map((batch) => batch.key)).toEqual(['solo:a', 'solo:b']);
    expect(groups[0].attentionBatches.every((batch) => batch.batchId === '')).toBe(true);
  });

  it('已完成按集号数值排序，同集多线路记录保留', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'e16', episodeNumber: 16 }),
      task({ id: 'new', episodeNumber: 2, lineId: 'line-b', completedAt: NOW + 2 }),
      task({ id: 'e10', episodeNumber: 10 }),
      task({ id: 'old', episodeNumber: 2, lineId: 'line-a', completedAt: NOW + 1 }),
    ]);

    expect(groups[0].completedTasks.map((row) => row.id)).toEqual(['old', 'new', 'e10', 'e16']);
  });

  it('批次展示集数范围与主导清晰度', () => {
    const groups = buildDownloadRecordGroups([
      task({ id: 'e1', episodeNumber: 1, status: 'failed', batchId: 'batch-a', selectedHeight: 1080 }),
      task({ id: 'e2', episodeNumber: 2, status: 'failed', batchId: 'batch-a', selectedHeight: 1080 }),
      task({ id: 'e4', episodeNumber: 4, status: 'failed', batchId: 'batch-a', quality: '720p' }),
    ]);

    expect(groups[0].attentionBatches[0]).toMatchObject({
      range: '第 1、2、4 集',
      quality: '1080P',
    });
  });

  it('支持最近活动与剧名排序', () => {
    const rows = [
      task({ id: 'a', mediaId: 'demo:a', title: 'A 剧', updatedAt: NOW }),
      task({ id: 'b', mediaId: 'demo:b', title: 'B 剧', updatedAt: NOW + 10 }),
    ];

    expect(buildDownloadRecordGroups(rows, { sort: 'recent' }).map((group) => group.mediaId)).toEqual(['demo:b', 'demo:a']);
    expect(buildDownloadRecordGroups(rows, { sort: 'title' }).map((group) => group.mediaId)).toEqual(['demo:a', 'demo:b']);
  });
});

describe('下载记录展示标签', () => {
  it('清晰度优先使用 HLS 档位、其次高度、最后原始值', () => {
    expect(downloadTaskQuality(task({ hlsQuality: 'max' }))).toBe('最高画质');
    expect(downloadTaskQuality(task({ hlsQuality: '1080p' }))).toBe('1080P');
    expect(downloadTaskQuality(task({ selectedHeight: 720 }))).toBe('720P');
    expect(downloadTaskQuality(task({ quality: '4K' }))).toBe('4K');
    expect(downloadTaskQuality(task({ quality: null }))).toBe('—');
  });

  it('批次标签区分今天、同年与跨年日期', () => {
    const today = new Date(2026, 10, 30, 9, 5).getTime();
    const sameYear = new Date(2026, 10, 29, 9, 5).getTime();
    const lastYear = new Date(2025, 10, 30, 9, 5).getTime();
    const labelAt = (timestamp: number) => downloadBatchLabel(task({ batchId: `batch_${timestamp}_x` }), today);

    expect(labelAt(today)).toBe('今天 09:05');
    expect(labelAt(sameYear)).toBe('11 月 29 日');
    expect(labelAt(lastYear)).toBe('2025 年 11 月 30 日');
    expect(downloadBatchLabel(task({ batchId: undefined }), today)).toBe('单独下载');
  });
});

/**
 * D-F：`?filter=` 是外部可控输入（通知、回执、手敲地址都可能送来），
 * 解析只认得档位、不认得就交回 null 让调用方「什么都不改」。
 */
describe('parseDownloadRecordFilter（?filter= 解析）', () => {
  it('五档全认，且与列表谓词同源', () => {
    for (const value of ['all', 'active', 'completed', 'failed', 'suspect'] as const) {
      expect(parseDownloadRecordFilter(value)).toBe(value);
    }
  });

  it('认不得的值、非字符串、数组形态的重复参数都交回 null', () => {
    expect(parseDownloadRecordFilter('downloaded')).toBeNull();
    expect(parseDownloadRecordFilter('ACTIVE')).toBeNull();
    expect(parseDownloadRecordFilter('')).toBeNull();
    expect(parseDownloadRecordFilter(undefined)).toBeNull();
    expect(parseDownloadRecordFilter(['active', 'failed'])).toBeNull();
  });

  it('「进行中」档与页签计数共用同一个谓词（角标与列表不会两套口径）', () => {
    expect(matchesRecordStatus(task({ status: 'downloading' }), 'active')).toBe(true);
    expect(matchesRecordStatus(task({ status: 'queued' }), 'active')).toBe(true);
    expect(matchesRecordStatus(task({ status: 'paused' }), 'active')).toBe(true);
    expect(matchesRecordStatus(task({ status: 'completed' }), 'active')).toBe(false);
    expect(matchesRecordStatus(task({ status: 'failed' }), 'active')).toBe(false);
  });
});

/**
 * B3｜队列表：一趟遍历给全所有整表读数。
 *
 * 合并的前提是「同数」，所以逐条与既有谓词对齐，而不是只看它跑得快：
 * 页签计数原样复用（UI-D-A），失败两项必须分开（`clearFailed` 只删 failed，混了已取消就是假账），
 * 释放量按 `onDiskBytesOf` 的尺（完成项算总大小，未完成算已落盘）。
 */
describe('summarizeDownloadQueue 的整表读数（B3）', () => {
  it('页签计数与 countDownloadRecords 逐字段同数，媒体数按组键归并', () => {
    const rows = [
      task({ id: 'a', status: 'downloading', mediaId: 'demo:m1' }),
      task({ id: 'b', status: 'paused', pausedBy: 'user', mediaId: 'demo:m1' }),
      task({ id: 'c', status: 'canceled', mediaId: 'demo:m2' }),
      task({ id: 'd', status: 'failed', mediaId: 'demo:m2' }),
      task({ id: 'e', mediaId: 'demo:m2', totalBytes: 5000, downloadedBytes: 5000 }),
    ];
    const summary = summarizeDownloadQueue(rows);
    expect(summary).toMatchObject(countDownloadRecords(rows));
    // 同标题同季：m1 两条并一张卡，m2 三条并一张卡
    expect(summary.mediaCount).toBe(new Set(rows.map(downloadRecordGroupKey)).size);
  });

  it('在飞/手动暂停/失败清单各按状态原样数，不并页签口径', () => {
    const rows = [
      task({ id: 'a', status: 'downloading' }),
      task({ id: 'b', status: 'queued' }),
      task({ id: 'c', status: 'paused', pausedBy: 'user' }),
      task({ id: 'd', status: 'paused', pausedBy: 'network' }),
      task({ id: 'e', status: 'failed' }),
      task({ id: 'f', status: 'canceled' }),
    ];
    const summary = summarizeDownloadQueue(rows);
    expect(summary.downloading).toBe(1);
    expect(summary.manualPaused).toBe(1);
    expect(summary.failedOnly).toBe(1);
    expect(summary.failedTasks.map((row) => row.id)).toEqual(['e']);
    expect(summary.failed).toBe(2); // 页签「需处理」含已取消
  });

  it('释放量两把尺：完成项按总大小，失败项按已落盘', () => {
    const rows = [
      task({ id: 'done', totalBytes: 8000, downloadedBytes: 3000 }),
      task({ id: 'half', status: 'downloading', totalBytes: 9000, downloadedBytes: 4000 }),
      task({ id: 'bad', status: 'failed', totalBytes: 7000, downloadedBytes: 1500 }),
    ];
    const summary = summarizeDownloadQueue(rows);
    expect(summary.completedBytes).toBe(8000);
    expect(summary.failedBytes).toBe(1500);
  });

  it('正控制：空表什么都不算，可疑计数与 isSuspectTask 同数', () => {
    expect(summarizeDownloadQueue([])).toMatchObject({
      all: 0, active: 0, completed: 0, failed: 0, suspect: 0, paused: 0,
      downloading: 0, manualPaused: 0, failedOnly: 0, mediaCount: 0,
      completedBytes: 0, failedBytes: 0, failedTasks: [],
    });
    const rows = [
      task({ id: 'sus', integrity: { state: 'suspect', reason: 'artifact-missing', checkedAt: NOW } }),
      task({ id: 'clean', integrity: { state: 'ok', ratio: 1, checkedAt: NOW } }),
    ];
    const summary = summarizeDownloadQueue(rows);
    expect(summary.suspect).toBe(1);
    expect(summary.suspect).toBe(rows.filter(isSuspectTask).length);
  });
});

describe('B3｜分组键的标题备忘', () => {
  it('正控制：洗不出根标题时退回 mediaId，且不同条目不被同一备忘串味', () => {
    const a = task({ id: 'x1', title: '第2季', mediaId: 'demo:ma' });
    const b = task({ id: 'x2', title: '第2季', mediaId: 'demo:mb' });
    expect(downloadRecordGroupKey(a)).toBe('media:demo:ma');
    expect(downloadRecordGroupKey(b)).toBe('media:demo:mb');
    // 再取一次仍然各自退回自己的 mediaId（备忘存的是「算不出根」这个事实，不是某个键）
    expect(downloadRecordGroupKey(a)).toBe('media:demo:ma');
  });

  it('空标题同样退回 mediaId', () => {
    expect(downloadRecordGroupKey(task({ title: '   ', mediaId: 'demo:mc' }))).toBe('media:demo:mc');
  });

  it('同一标题的不同条目共用一个键（备忘命中后仍然同数）', () => {
    const rows = [
      task({ id: 'e1', title: '士兵突击 第1季', mediaId: 'demo:m1' }),
      task({ id: 'e2', title: '士兵突击 第1季', mediaId: 'demo:m2' }),
    ];
    expect(downloadRecordGroupKey(rows[0]!)).toBe(downloadRecordGroupKey(rows[1]!));
  });

  it('越过备忘上限后老标题仍然算得对（淘汰只是重算，不改口径）', () => {
    const first = task({ id: 'k0', title: '第一部作品', mediaId: 'demo:k0' });
    const before = downloadRecordGroupKey(first);
    for (let i = 0; i < 4_200; i += 1) {
      downloadRecordGroupKey(task({ id: `fill${i}`, title: `填充作品 ${i}`, mediaId: `demo:fill${i}` }));
    }
    expect(downloadRecordGroupKey(first)).toBe(before);
  });
});
