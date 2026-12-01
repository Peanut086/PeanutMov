import { describe, expect, it } from 'vitest';

import type { DownloadTask } from '@/types';
import {
  INTEGRITY_PEER_MIN_PEERS,
  INTEGRITY_PEER_RATIO,
  INTEGRITY_SHORT_RATIO,
  integrityLabelOf,
  isSameVerdict,
  isSuspectTask,
  judgeArtifactBytes,
  markOf,
  medianOf,
  recordedBytesOf,
  siblingBytesOf,
  type IntegrityJudgement,
} from '@/shared/downloadIntegrity';

/**
 * B5 判定层：只吃「记录自称字节」和「同作品兄弟中位」两个基准。
 *
 * 关键边界都在这儿钉住——0.7 / 0.4 是「小于」不是「小于等于」（等号放行），
 * 兄弟样本不足 3 个一律不判，记录字节 <1 KiB 视为没有估算。误报的代价是用户
 * 看到一条无谓的「疑似不完整」，所以宁漏不错。
 */

const MB = 1024 * 1024;

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 't1',
    mediaId: 'demo:m1',
    // 自检只扫已完成行，夹具保持同口径（`isSuspectTask` 依赖这个字段）
    status: 'completed',
    totalBytes: 1000,
    downloadedBytes: 1000,
    ...overrides,
  } as DownloadTask;
}

function reasonOf(judgement: IntegrityJudgement): string {
  return judgement.kind === 'suspect' ? judgement.reason : 'ok';
}

describe('recordedBytesOf / siblingBytesOf / medianOf', () => {
  it('取 totalBytes 与 downloadedBytes 的较大者，缺字段按 0 算', () => {
    expect(recordedBytesOf(task({ totalBytes: 1000, downloadedBytes: 800 }))).toBe(1000);
    expect(recordedBytesOf(task({ totalBytes: null, downloadedBytes: 800 }))).toBe(800);
    expect(recordedBytesOf(task({ totalBytes: null, downloadedBytes: 0 }))).toBe(0);
  });

  it('兄弟只取同作品、排除自己、排除没记录字节的', () => {
    const peers = [
      task({ id: 't1' }),
      task({ id: 't2', totalBytes: 2000, downloadedBytes: 2000 }),
      task({ id: 't3', mediaId: 'demo:m2', totalBytes: 9000, downloadedBytes: 9000 }),
      task({ id: 't4', totalBytes: 500, downloadedBytes: 500 }),
      task({ id: 't5', totalBytes: null, downloadedBytes: 0 }),
    ];
    // t3 是别的作品、t4 低于 1 KiB、t5 没记账，都不算样本
    expect(siblingBytesOf(peers[0], peers)).toEqual([2000]);
  });

  it('中位数：奇数取中间、偶数取中间两者均值（四舍五入）、空数组为 0', () => {
    expect(medianOf([300, 100, 200])).toBe(200);
    expect(medianOf([100, 201])).toBe(151);
    expect(medianOf([])).toBe(0);
  });
});

describe('judgeArtifactBytes', () => {
  it('产物量为 null → artifact-missing，基准用记录字节', () => {
    const judgement = judgeArtifactBytes(task({ totalBytes: 5000, downloadedBytes: 5000 }), null, []);
    expect(judgement).toEqual({
      kind: 'suspect',
      reason: 'artifact-missing',
      artifactBytes: 0,
      expectedBytes: 5000,
      ratio: 0,
    });
  });

  it('产物短于记录字节的 0.7 → artifact-short；等于阈值放行', () => {
    const self = task({ totalBytes: 20_000, downloadedBytes: 20_000 });
    const threshold = 20_000 * INTEGRITY_SHORT_RATIO;
    expect(reasonOf(judgeArtifactBytes(self, threshold - 1, []))).toBe('artifact-short');
    expect(reasonOf(judgeArtifactBytes(self, threshold, []))).toBe('ok');
  });

  it('记录字节 <1 KiB 不做自检对比（老数据没记账，避免大面积假报）', () => {
    expect(reasonOf(judgeArtifactBytes(task({ totalBytes: 512, downloadedBytes: 512 }), 1, []))).toBe('ok');
  });

  it('兄弟中位对比：≥3 样本且短于中位的 0.4 才判 peer-outlier', () => {
    // 自身没记账，只有兄弟基准可用
    const self = task({ id: 'short', totalBytes: null, downloadedBytes: 0 });
    const siblings = [10_000, 10_000, 10_000];
    expect(INTEGRITY_PEER_MIN_PEERS).toBe(3);
    expect(10_000 * INTEGRITY_PEER_RATIO).toBe(4000);
    expect(reasonOf(judgeArtifactBytes(self, 3999, siblings))).toBe('peer-outlier');
    expect(reasonOf(judgeArtifactBytes(self, 4000, siblings))).toBe('ok');
    expect(reasonOf(judgeArtifactBytes(self, 10, siblings.slice(0, 2)))).toBe('ok');
  });

  it('D8 那类假完成：记录跟着短产物落库、单条永远自洽，只有比兄弟才露馅', () => {
    const fake = task({ id: 'fake', totalBytes: 3.5 * MB, downloadedBytes: 3.5 * MB });
    const siblings = [10 * MB, 10 * MB, 10 * MB];
    expect(reasonOf(judgeArtifactBytes(fake, 3.5 * MB, []))).toBe('ok');
    expect(reasonOf(judgeArtifactBytes(fake, 3.5 * MB, siblings))).toBe('peer-outlier');
  });

  it('自检对比优先于兄弟对比（两个基准都命中时报更贴近的那条）', () => {
    const self = task({ id: 'both', totalBytes: 20_000, downloadedBytes: 20_000 });
    expect(reasonOf(judgeArtifactBytes(self, 1_000, [50_000, 50_000, 50_000]))).toBe('artifact-short');
  });

  it('ratio 保留两位，供日志与文案直接展示', () => {
    const judgement = judgeArtifactBytes(task({ totalBytes: 10_000, downloadedBytes: 10_000 }), 3_330, []);
    expect(judgement.kind === 'suspect' && judgement.ratio).toBe(0.33);
  });
});

describe('isSuspectTask', () => {
  it('结论只在 completed 行成立：重下/回退后同一行描述的是另一份产物', () => {
    const mark = { state: 'suspect', reason: 'artifact-short', ratio: 0.3, checkedAt: 1 } as const;
    expect(isSuspectTask(task({ integrity: mark }))).toBe(true);
    expect(isSuspectTask(task({ status: 'downloading', integrity: mark }))).toBe(false);
    expect(isSuspectTask(task({ status: 'paused', integrity: mark }))).toBe(false);
    expect(isSuspectTask(task({ integrity: { state: 'ok', checkedAt: 1 } }))).toBe(false);
    expect(isSuspectTask(task())).toBe(false);
  });
});

describe('markOf / isSameVerdict / integrityLabelOf', () => {
  it('ok 判定只留 checkedAt，不带 reason', () => {
    expect(markOf({ kind: 'ok' }, 123)).toEqual({ state: 'ok', checkedAt: 123 });
  });

  it('suspect 判定把 reason 与两个字节数一并落库', () => {
    const mark = markOf(
      { kind: 'suspect', reason: 'artifact-short', artifactBytes: 100, expectedBytes: 1000, ratio: 0.1 },
      123,
    );
    expect(mark).toEqual({
      state: 'suspect',
      reason: 'artifact-short',
      artifactBytes: 100,
      expectedBytes: 1000,
      ratio: 0.1,
      checkedAt: 123,
    });
    expect(integrityLabelOf(mark)).toBe('疑似不完整：仅记录字节的 10%');
  });

  it('未标记 / ok 标记都没有文案（徽标与详情行据此隐藏）', () => {
    expect(integrityLabelOf(undefined)).toBe('');
    expect(integrityLabelOf({ state: 'ok', checkedAt: 1 })).toBe('');
    expect(integrityLabelOf({ state: 'suspect', reason: 'artifact-missing', ratio: 0, checkedAt: 1 }))
      .toBe('疑似不完整：产物文件已丢失');
    expect(integrityLabelOf({ state: 'suspect', reason: 'peer-outlier', ratio: 0.3, checkedAt: 1 }))
      .toBe('疑似不完整：仅同作品其它集的 30%，疑似分片缺失');
  });

  it('同结论不再写库；结论变了才写（ok↔suspect、reason 变化都算变）', () => {
    const ok = markOf({ kind: 'ok' }, 1);
    const short = markOf(
      { kind: 'suspect', reason: 'artifact-short', artifactBytes: 1, expectedBytes: 1000, ratio: 0.001 },
      2,
    );
    const sameVerdictOtherBytes = markOf(
      { kind: 'suspect', reason: 'artifact-short', artifactBytes: 5, expectedBytes: 1000, ratio: 0.005 },
      3,
    );
    const peer = markOf(
      { kind: 'suspect', reason: 'peer-outlier', artifactBytes: 1, expectedBytes: 9000, ratio: 0.001 },
      4,
    );

    // 没被扫过（undefined / null）→ 必须写
    expect(isSameVerdict(undefined, ok)).toBe(false);
    expect(isSameVerdict(null, ok)).toBe(false);
    expect(isSameVerdict(ok, markOf({ kind: 'ok' }, 9))).toBe(true);
    expect(isSameVerdict(ok, short)).toBe(false);
    expect(isSameVerdict(short, ok)).toBe(false);
    // 只是产物又短了一点、结论与基准没变 → 不写，避免每次启动刷 updatedAt
    expect(isSameVerdict(short, sameVerdictOtherBytes)).toBe(true);
    expect(isSameVerdict(short, peer)).toBe(false);
  });
});
