package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * P2-6：上游主机熔断的判定表。
 *
 * <p>阈值口径取自真机 2026-12-07 日志分析里的两类节奏：{@code video.cqwqq.com} 25 次、
 * {@code g.xlzyd.com} 6 次的集中失败（该收），与「一段失败一段正常」的自愈型 503（不该收死）。
 * 具体间隔是本机没有留下逐条时刻记录，因此这里的时刻是构造的等距点，用来锁住窗口算术，
 * 不是从日志抄来的读数。
 */
public class UpstreamBreakerTest {

    private static final int TRIP = 3;
    private static final long WINDOW_MS = 60_000L;
    private static final long BREAK_MS = 60_000L;
    private static final int CAP = 64;

    private static final long T0 = 1_000_000L;

    private static UpstreamBreaker breaker() {
        return new UpstreamBreaker(TRIP, WINDOW_MS, BREAK_MS, CAP);
    }

    @Test
    public void firstTwoFailuresLeaveTheHostAlone() {
        // 单次抖动不许熔断：真机日志里 broken pipe、切集中断这类都只出现一两次就过去了
        UpstreamBreaker b = breaker();
        assertFalse(b.noteFailure("video.cqwqq.com", T0));
        assertFalse(b.noteFailure("video.cqwqq.com", T0 + 1_000));
        assertEquals(0L, b.remainingMs("video.cqwqq.com", T0 + 1_000));
    }

    @Test
    public void thirdFailureWithinTheWindowBreaksTheHost() {
        UpstreamBreaker b = breaker();
        b.noteFailure("video.cqwqq.com", T0);
        b.noteFailure("video.cqwqq.com", T0 + 10_000);
        assertTrue(b.noteFailure("video.cqwqq.com", T0 + 20_000));
        assertEquals(BREAK_MS, b.remainingMs("video.cqwqq.com", T0 + 20_000));
    }

    @Test
    public void theBreakExpiresAndStartsFromClean() {
        // 放行必须是干净的开始：留着旧计数的话，恢复后的第一次抖动就会立刻再次熔断，
        // 一分钟惩罚被连成永久——那正是 wefbicdn 那种自愈型源会被误伤的方式
        UpstreamBreaker b = breaker();
        b.noteFailure("h", T0);
        b.noteFailure("h", T0 + 1_000);
        assertTrue(b.noteFailure("h", T0 + 2_000));
        assertEquals(BREAK_MS, b.remainingMs("h", T0 + 2_000));
        assertEquals(0L, b.remainingMs("h", T0 + 2_000 + BREAK_MS));
        assertFalse(b.noteFailure("h", T0 + 2_000 + BREAK_MS + 1));
        assertFalse(b.noteFailure("h", T0 + 2_000 + BREAK_MS + 2));
        assertEquals(0L, b.remainingMs("h", T0 + 2_000 + BREAK_MS + 2));
    }

    @Test
    public void failuresSpreadPastTheWindowNeverStack() {
        // 反例：每 2 分钟失败一次，窗口装不下三次 → 一次都不该熔断
        UpstreamBreaker b = breaker();
        assertFalse(b.noteFailure("h", T0));
        assertFalse(b.noteFailure("h", T0 + 2 * 60_000L));
        assertFalse(b.noteFailure("h", T0 + 4 * 60_000L));
        assertFalse(b.noteFailure("h", T0 + 6 * 60_000L));
        assertEquals(0L, b.remainingMs("h", T0 + 6 * 60_000L));
    }

    @Test
    public void successClearsTheFailureRhythm() {
        UpstreamBreaker b = breaker();
        b.noteFailure("h", T0);
        b.noteFailure("h", T0 + 1_000);
        b.clear("h");
        assertFalse(b.noteFailure("h", T0 + 2_000));
        assertFalse(b.noteFailure("h", T0 + 3_000));
        assertTrue(b.noteFailure("h", T0 + 4_000));
    }

    @Test
    public void hostsAreJudgedSeparately() {
        // 一条坏线路不能把同一次播放里的其它线路一起压掉
        UpstreamBreaker b = breaker();
        b.noteFailure("video.cqwqq.com", T0);
        b.noteFailure("video.cqwqq.com", T0 + 1_000);
        b.noteFailure("g.xlzyd.com", T0 + 2_000);
        assertTrue(b.noteFailure("video.cqwqq.com", T0 + 3_000));
        assertEquals(0L, b.remainingMs("g.xlzyd.com", T0 + 3_000));
    }

    @Test
    public void blankHostIsNeverTracked() {
        // 解析不出主机（unparsed / 空）时一律不判定：说不出是谁坏了的熔断只会挡住所有源
        UpstreamBreaker b = breaker();
        assertFalse(b.noteFailure(null, T0));
        assertFalse(b.noteFailure("", T0 + 1_000));
        assertFalse(b.noteFailure("", T0 + 2_000));
        assertFalse(b.noteFailure("", T0 + 3_000));
        assertEquals(0L, b.remainingMs("", T0 + 3_000));
    }

    @Test
    public void thresholdOfOneBreaksOnTheFirstHitAndZeroIsClamped() {
        // 构造函数把 <1 的阈值夹到 1：配成 0 等于每次失败都熔断，闸门就变成常闭
        assertTrue(new UpstreamBreaker(1, WINDOW_MS, BREAK_MS, CAP).noteFailure("h", T0));
        assertTrue(new UpstreamBreaker(0, WINDOW_MS, BREAK_MS, CAP).noteFailure("h", T0));
    }

    @Test
    public void failuresExactlyOneWindowApartStillCountTogether() {
        // 窗口边界用「超过」而非「达到」，与 P1-4 的 jar 窗口同口径：恰好相隔一个窗口的两次失败
        // 仍算在同一窗口内。两处判定共用一种约定，读日志时不必先问「这边的窗口含不含端点」
        UpstreamBreaker b = breaker();
        assertFalse(b.noteFailure("h", T0));
        assertFalse(b.noteFailure("h", T0 + 30_000));
        assertTrue(b.noteFailure("h", T0 + WINDOW_MS));
        assertEquals(BREAK_MS, b.remainingMs("h", T0 + WINDOW_MS));
    }

    @Test
    public void failuresDuringAnActiveBreakDoNotExtendIt() {
        // 一轮集中失败只换一分钟，不是每条失败各续一分钟：否则 25 次失败就是 25 分钟起跳，
        // 而这条线路真正需要的只是"别再来占线程"，不是一整天不进
        UpstreamBreaker b = breaker();
        b.noteFailure("h", T0);
        b.noteFailure("h", T0 + 1_000);
        assertTrue(b.noteFailure("h", T0 + 2_000));
        assertFalse(b.noteFailure("h", T0 + 3_000));
        assertFalse(b.noteFailure("h", T0 + 4_000));
        assertFalse(b.noteFailure("h", T0 + 5_000));
        // 到期时刻仍从第一次触发算起
        assertEquals(BREAK_MS - 3_000, b.remainingMs("h", T0 + 5_000));
    }

    @Test
    public void hostTableStaysBounded() {
        // 上限是给畸形输入兜底的：本机一轮播放涉及不到几十台主机
        UpstreamBreaker b = new UpstreamBreaker(3, WINDOW_MS, BREAK_MS, 4);
        for (int i = 0; i < 40; i++) {
            b.noteFailure("h" + i + ".com", T0 + i);
        }
        // 最早那台已被挤掉：重新出现时从零计
        assertFalse(b.noteFailure("h0.com", T0 + 100));
        assertFalse(b.noteFailure("h0.com", T0 + 101));
        assertTrue(b.noteFailure("h0.com", T0 + 102));
    }
}
