/**
 * 逐集完播台账（X5 从 `autoCleanupService` 搬来的那份）与集数计数。
 *
 * 并表行为本身由 `tests/unit/autoCleanupService.spec.ts` 逐条钉着（老记录兜底、同集取最晚、
 * 台账优先于 `updatedAt`）——那些是 B6 敢删文件的依据，不在这儿重抄一遍。这里只补两件
 * 搬动之后必须仍然成立的事：搬到 `shared` 后函数还是同一个函数（同一模块导出），
 * 以及 `countFinishedEpisodes` 这个新读法怎么数数。
 */
import { describe, expect, it } from 'vitest';

import { countFinishedEpisodes, mergeFinishedLedger } from '@/shared/watchLedger';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = 1_700_000_000_000;

describe('countFinishedEpisodes', () => {
  it('空台账是 0，不是 undefined', () => {
    expect(countFinishedEpisodes(mergeFinishedLedger([]))).toBe(0);
  });

  it('跨剧累加', () => {
    const ledger = mergeFinishedLedger([
      { mediaId: 'm1', finishedEpisodes: { 1: T0, 2: T0 + DAY_MS } },
      { mediaId: 'm2', finishedEpisodes: { 1: T0 } },
    ]);
    expect(countFinishedEpisodes(ledger)).toBe(3);
  });

  it('同一部剧在两个源各记一次也只数一集（并表已经去过重）', () => {
    const ledger = mergeFinishedLedger([
      { mediaId: 'm1', finishedEpisodes: { 1: T0, 2: T0 } },
      { mediaId: 'm1', finishedEpisodes: { 1: T0 + DAY_MS } },
      { mediaId: 'm1', finished: true, episodeNumber: 2, updatedAt: T0 + 2 * DAY_MS },
    ]);
    expect(countFinishedEpisodes(ledger)).toBe(2);
  });

  it('脏台账（非有限集号 / 非有限时刻）不进账，不会把计数顶成 NaN', () => {
    // 库里的历史行是外部数据：键面写着 `Record<number, number>`，脏数据仍可能塞进非数字键
    const dirty = { 1: Number.NaN, 2: T0, three: T0 } as unknown as Record<number, number>;
    const ledger = mergeFinishedLedger([{ mediaId: 'm1', finishedEpisodes: dirty }]);
    expect(countFinishedEpisodes(ledger)).toBe(1);
  });
});
