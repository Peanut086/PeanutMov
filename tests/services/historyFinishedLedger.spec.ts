import { beforeEach, describe, expect, it } from 'vitest';

import { historyRepo } from '@/db/repositories/historyRepo';
import { historyService } from '@/services/historyService';
import { settingsService } from '@/services/settingsService';
import type { SaveProgressInput } from '@/types';

import { resetAll } from '../unit/helpers';

/**
 * B6 的记账点：逐集完播台账。
 *
 * `history` 每剧只有一条（主键 `sourceId:mediaId`），`finished` / `progress` 描述的是
 * **最后看的那一集**——只看这一列，「第 3 集看完了」这件事在第 4 集开始播的瞬间就消失了，
 * 而「看完自动清理」要的正是逐集判定。所以完播时在 `finishedEpisodes` 里留一份「集号 → 时刻」。
 * 这里钉三条口径：只有真完播才记、重看刷新倒计时、没有集号就不记（无法与下载记录对齐）。
 */

function input(overrides: Partial<SaveProgressInput> = {}): SaveProgressInput {
  return {
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:line1:3',
    episodeNumber: 3,
    episodeTitle: '第 3 集',
    title: '士兵突击',
    posterUrl: null,
    positionSec: 960,
    durationSec: 1000,
    totalEpisodes: 30,
    ...overrides,
  };
}

describe('B6 逐集完播台账', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('看到 95% 以上 → 记下该集完播时刻', async () => {
    const record = await historyService.saveProgress(input());

    expect(record.finished).toBe(true);
    expect(record.finishedEpisodes).toEqual({ 3: record.updatedAt });
    expect((await historyRepo.get(record.id))?.finishedEpisodes).toEqual({ 3: record.updatedAt });
  });

  it('播放器归零位置但显式判完播 → 台账照记（12-03 真机断的就是这一环）', async () => {
    // `ProgressReporter` 按 AC-51 在完播时写 `positionSec = 0`，此处只按进度反推会得到 0%
    const record = await historyService.saveProgress(input({ positionSec: 0, finished: true }));

    expect(record.finished).toBe(true);
    expect(record.progress).toBe(1);
    expect(record.positionSec).toBe(0);
    expect(record.finishedEpisodes).toEqual({ 3: record.updatedAt });
    expect((await historyRepo.get(record.id))?.finishedEpisodes).toEqual({ 3: record.updatedAt });
  });

  it('显式 finished: false 不推翻进度判定（中途退出仍是看完以外的那一侧）', async () => {
    const record = await historyService.saveProgress(input({ finished: false }));

    expect(record.finished).toBe(true);
  });

  it('没看完（< 95%）→ 不写台账，也不会凭空产生空对象', async () => {
    const record = await historyService.saveProgress(input({ positionSec: 300 }));

    expect(record.finished).toBe(false);
    expect(record.finishedEpisodes).toBeUndefined();
  });

  it('换到下一集不会抹掉上一集的完播记录（这正是整剧一条列不够用的地方）', async () => {
    await historyService.saveProgress(input({ episodeNumber: 3, episodeId: 'demo:m1:line1:3' }));
    const next = await historyService.saveProgress(
      input({ episodeNumber: 4, episodeId: 'demo:m1:line1:4', positionSec: 200 }),
    );

    expect(next.finished).toBe(false);
    expect(Object.keys(next.finishedEpisodes ?? {})).toEqual(['3']);
  });

  it('重看把该集时刻刷新到最近一次看完（否则刚重看完就被上一轮的旧时间戳删掉）', async () => {
    const first = await historyService.saveProgress(input());
    const later = await historyService.saveProgress(input({ positionSec: 999 }));

    expect(Number(later.finishedEpisodes?.[3])).toBeGreaterThanOrEqual(Number(first.finishedEpisodes?.[3]));
    expect(Object.keys(later.finishedEpisodes ?? {})).toEqual(['3']);
  });

  it('集号为 null 的记录不参与台账：没有能与下载记录对齐的键', async () => {
    const record = await historyService.saveProgress(input({ episodeNumber: null, episodeId: null }));

    expect(record.finished).toBe(true);
    expect(record.finishedEpisodes).toBeUndefined();
  });

  it('「暂停记录」开启时既不写库也不记账（隐私开关必须同时关掉清理依据）', async () => {
    await settingsService.update({ pauseHistoryRecording: true });

    const record = await historyService.saveProgress(input());

    expect(record.finished).toBe(false);
    expect(record.finishedEpisodes).toBeUndefined();
    expect(await historyRepo.get(record.id)).toBeNull();
  });
});
