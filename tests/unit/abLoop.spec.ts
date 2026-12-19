/**
 * A-B 复读区间的纯判据（X9）
 *
 * 验收口径「设定 A=10s / B=20s 后播放落点恒在区间内」的**前半段**在这儿：
 * 什么样的两点算一个合法区间。运行时那一段（越 B 回 A、不叠 seek、换线路撤循环）
 * 在 `tests/player/abLoopController.spec.ts`。
 *
 * 最要紧的是上界：越过完播线的循环等于每轮替用户记一次「看完这一集」，顺带触发连播与
 * 自动清理删本机成品。所以 `AB_FINISH_RATIO` 必须与进度层的阈值同源，而不是各写一个 0.95。
 */
import { describe, expect, it } from 'vitest';

import {
  AB_FINISH_MARGIN_SEC,
  AB_FINISH_RATIO,
  AB_MIN_SPAN_SEC,
  AB_REJECT_TEXT,
  abBreaksFinishLine,
  abCeilingSec,
  abPointOf,
  abSpanText,
  checkAbRange,
} from '@/player/abLoop';
import { PROGRESS_FINISHED_THRESHOLD } from '@/shared/constants';

const DURATION = 600;
/** 600 × 0.95 − 1 */
const CEILING = 569;

describe('abPointOf 打点', () => {
  it('收在 0.1s：显示按整秒念，落点留住小数', () => {
    expect(abPointOf(12.34)).toBe(12.3);
    expect(abPointOf(12.37)).toBe(12.4);
    expect(abPointOf(0)).toBe(0);
  });

  it('浮点表示误差与累加误差都不许改动落点', () => {
    // 播放头是浮点累加来的：`0.3 + 0.35` 得到 0.6499999999999999，`× 10` 再四舍五入会少进一位，
    // 跳回去的位置比用户定的早 0.1s。先归到毫秒再进位。
    expect(0.3 + 0.35).toBeLessThan(0.65);
    expect(abPointOf(0.3 + 0.35)).toBe(0.7);
    // 反过来也不能抖多：0.30000000000000004 仍念 0.3
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(abPointOf(0.1 + 0.2)).toBe(0.3);
  });

  it('非有限值落回 0，不把 NaN 带进区间', () => {
    expect(abPointOf(Number.NaN)).toBe(0);
    expect(abPointOf(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('abCeilingSec 上界', () => {
  it('与完播阈值同源，且比阈值再早一秒', () => {
    expect(AB_FINISH_RATIO).toBe(PROGRESS_FINISHED_THRESHOLD);
    expect(AB_FINISH_MARGIN_SEC).toBeGreaterThan(0);
    expect(abCeilingSec(DURATION)).toBeCloseTo(DURATION * PROGRESS_FINISHED_THRESHOLD - AB_FINISH_MARGIN_SEC, 6);
    expect(abCeilingSec(DURATION)).toBe(CEILING);
  });

  it('时长未知（0 / 负 / 非有限）就是「还定不了」', () => {
    expect(abCeilingSec(0)).toBe(0);
    expect(abCeilingSec(-30)).toBe(0);
    expect(abCeilingSec(Number.NaN)).toBe(0);
    expect(abCeilingSec(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('短到夹不出余量的片子给 0，而不是负数', () => {
    expect(abCeilingSec(1)).toBe(0);
    expect(abCeilingSec(0.5)).toBe(0);
  });
});

describe('checkAbRange 判据', () => {
  it('合格区间原样交出去', () => {
    expect(checkAbRange(10, 20, DURATION)).toEqual({ ok: true, range: { startSec: 10, endSec: 20 } });
    // 正好压在完播线上仍算合格：越过才算不合格
    expect(checkAbRange(500, CEILING, DURATION).ok).toBe(true);
  });

  it('时长没到先说时长，不去猜用户点了什么', () => {
    expect(checkAbRange(null, null, 0)).toEqual({ ok: false, reject: 'no-duration' });
    expect(checkAbRange(10, 20, Number.NaN)).toEqual({ ok: false, reject: 'no-duration' });
  });

  it('只定了一个点时说清缺哪一个', () => {
    expect(checkAbRange(null, 20, DURATION)).toEqual({ ok: false, reject: 'no-a' });
    expect(checkAbRange(10, null, DURATION)).toEqual({ ok: false, reject: 'no-b' });
    expect(checkAbRange(Number.NaN, 20, DURATION)).toEqual({ ok: false, reject: 'no-a' });
  });

  it('B 在 A 之前算倒置，不算「跨度不够」', () => {
    expect(checkAbRange(20, 10, DURATION)).toEqual({ ok: false, reject: 'reversed' });
    expect(checkAbRange(20, 20, DURATION)).toEqual({ ok: false, reject: 'reversed' });
  });

  it('跨度不足最小值会被引擎的定位死区吞掉，直接拒', () => {
    expect(checkAbRange(10, 10 + AB_MIN_SPAN_SEC - 0.1, DURATION)).toEqual({ ok: false, reject: 'too-short' });
    expect(checkAbRange(10, 10 + AB_MIN_SPAN_SEC, DURATION).ok).toBe(true);
  });

  it('越过完播线是唯一要拦到底的情形', () => {
    expect(checkAbRange(500, CEILING + 0.1, DURATION)).toEqual({ ok: false, reject: 'past-finish' });
    // 短到夹不出上界的片子，任何区间都算越线（没有安全的地方可循环）
    expect(checkAbRange(0, 2, 1)).toEqual({ ok: false, reject: 'past-finish' });
  });

  it('每条拒因都有一句能直接念给用户的话', () => {
    for (const text of Object.values(AB_REJECT_TEXT)) expect(text.length).toBeGreaterThan(0);
    expect(AB_REJECT_TEXT['past-finish']).toContain('完播');
  });
});

describe('abBreaksFinishLine 换线路复查', () => {
  it('时长未知不判越线（没有分母，撤循环没有依据）', () => {
    expect(abBreaksFinishLine({ startSec: 500, endSec: 560 }, 0)).toBe(false);
    expect(abBreaksFinishLine({ startSec: 500, endSec: 560 }, Number.NaN)).toBe(false);
  });

  it('新时长把线拉到区间之内才算越线', () => {
    expect(abBreaksFinishLine({ startSec: 10, endSec: 20 }, DURATION)).toBe(false);
    // 换了条线路，同一集只剩 20s：区间立刻压过完播线
    expect(abBreaksFinishLine({ startSec: 10, endSec: 20 }, 20)).toBe(true);
    expect(abBreaksFinishLine({ startSec: 10, endSec: CEILING }, DURATION)).toBe(false);
    expect(abBreaksFinishLine({ startSec: 10, endSec: CEILING + 0.1 }, DURATION)).toBe(true);
  });
});

describe('abSpanText 区间长度念法', () => {
  it('不足一分钟带小数，够一分钟换成「几分几秒」', () => {
    expect(abSpanText({ startSec: 10, endSec: 20 })).toBe('10.0 秒');
    expect(abSpanText({ startSec: 10, endSec: 12.5 })).toBe('2.5 秒');
    expect(abSpanText({ startSec: 10, endSec: 80 })).toBe('1 分 10 秒');
    expect(abSpanText({ startSec: 0, endSec: 125 })).toBe('2 分 5 秒');
  });

  it('倒挂的区间念 0，不念负数', () => {
    expect(abSpanText({ startSec: 20, endSec: 10 })).toBe('0.0 秒');
  });
});
