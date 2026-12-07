package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * P1-4：确定性异常风暴窗口的判定表。
 *
 * <p>用例的时刻取自真机 2026-12-07 导出日志里那一场真实的 NPE 风暴：同一份
 * {@code jarHash=6fb0aaec35994b1978b5f33646b344dd} 的 {@code csp_XBPQ}，台账里最早的三条
 * 空指针在 12:56:46.198、12:56:46.470、12:56:59.169（13 秒内三条），一直到 13:25:41 累计 137 次，
 * 波及挂在这份 jar 上的 7 个以上源（FREEOK / 金曼TV / 哆咪 / 思古影视1 / 熊猫影视 /
 * 朴樱影视 / 6080）。间隔取自这三次真实读数，不是凭空构造的时间差。
 */
public class DeterministicFailureWindowTest {

    /** 与 {@link SpiderExitLedger} 实际使用的档位保持一致 */
    private static final int THRESHOLD = 3;
    private static final long WINDOW_MS = 10 * 60 * 1000L;

    /** 日志里的第一个现场：12:56:46 取为 0，后续按真实间隔累加 */
    private static final long T0 = 1_770_000_000_000L;

    private static DeterministicFailureWindow window() {
        return new DeterministicFailureWindow(THRESHOLD, WINDOW_MS);
    }

    @Test
    public void firstTwoFailuresOfTheSameJarDoNotTriggerAnything() {
        // 「一次 NPE 不许隔离」这条旧口径要保住：上游偶发返回半截 JSON 不该压掉整个 api
        DeterministicFailureWindow w = window();
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0));
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0 + 272));
    }

    @Test
    public void thirdFailureWithinTheWindowTripsTheBreaker() {
        // 真机前三条：12:56:46.198 → 12:56:46.470 → 12:56:59.169，三连都在 10 分钟窗口里，
        // 第 3 次就该收口——这场风暴因此只烧三条调用，而不是 137 条
        DeterministicFailureWindow w = window();
        String key = "6fb0aaec|csp_XBPQ|java:NullPointerException";
        w.record(key, T0);
        w.record(key, T0 + 272);
        assertTrue(w.record(key, T0 + 12_971));
    }

    @Test
    public void tripClearsTheCounterSoTheNextRoundNeedsThreeFreshHits() {
        // 触发后清零是有意为之：冷却到期放行时若源站已经改回去，不该被上一轮的账继续压着。
        // 同时它也保证「一次风暴只换一次冷却」，而不是第 4、5、6 次各续 30 分钟
        DeterministicFailureWindow w = window();
        String key = "6fb0aaec|csp_XBPQ|java:NullPointerException";
        w.record(key, T0);
        w.record(key, T0 + 1_000);
        assertTrue(w.record(key, T0 + 2_000));
        assertFalse(w.record(key, T0 + 3_000));
        assertFalse(w.record(key, T0 + 4_000));
        assertTrue(w.record(key, T0 + 5_000));
    }

    @Test
    public void failuresSpreadPastTheWindowNeverStack() {
        // 反例：孤立故障每 11 分钟一次，攒满 10 分钟窗口前必被清出去——一次都不该冷却。
        // 少了这条断言，"窗口"就退化成"进程内累计次数"，一个每天失败三次的慢源会被反复压半小时
        DeterministicFailureWindow w = window();
        String key = "6fb0aaec|csp_XBPQ|java:NullPointerException";
        assertFalse(w.record(key, T0));
        assertFalse(w.record(key, T0 + 11 * 60 * 1000L));
        assertFalse(w.record(key, T0 + 22 * 60 * 1000L));
        // 第三与第四次相距 11 分钟，窗口里只有两条 → 仍不触发
        assertFalse(w.record(key, T0 + 33 * 60 * 1000L));
    }

    @Test
    public void boundaryOfTheWindowStillCounts() {
        // 恰好等于窗口长度时仍在窗口内（判定用的是「超过」而非「达到」），
        // 这条锁住的是 off-by-one：改成 >= 会让整点复现的第三次漏掉
        DeterministicFailureWindow w = window();
        String key = "6fb0aaec|csp_XBPQ|java:NullPointerException";
        w.record(key, T0);
        w.record(key, T0 + 5 * 60 * 1000L);
        assertTrue(w.record(key, T0 + WINDOW_MS));
    }

    @Test
    public void differentExitReasonsCountSeparately() {
        // 按「异常类」分桶：同一 jar 的 NPE 与强转失败是两处不同的坏形状，
        // 混在一起计数会把两个各只出现两次的问题凑成"确定性问题"
        DeterministicFailureWindow w = window();
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0));
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0 + 1_000));
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:ClassCastException", T0 + 2_000));
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:ClassCastException", T0 + 3_000));
    }

    @Test
    public void differentApiOnTheSameJarCountsSeparately() {
        // 一份 jar 里可以有多个爬虫类。按 jar 合并会让坏掉的 A 连累同 jar 健康的 B——
        // 处置签名本来就是按 jar+api 落的，计数口径必须和它一致
        DeterministicFailureWindow w = window();
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0));
        assertFalse(w.record("6fb0aaec|csp_XBPQ|java:NullPointerException", T0 + 1_000));
        assertFalse(w.record("6fb0aaec|csp_CMS_5|java:NullPointerException", T0 + 2_000));
    }

    @Test
    public void blankKeyIsNeverCounted() {
        // 构件现场拿不到 jarHash 或 api 时（如未登记现场的 proxy 逐候选尝试）一律不处置：
        // 说不出"是谁坏了"的冷却，用户只能在健康中心看着一排源莫名变红
        DeterministicFailureWindow w = window();
        assertFalse(w.record("", T0));
        assertFalse(w.record("", T0 + 1_000));
        assertFalse(w.record("", T0 + 2_000));
        assertFalse(w.record(null, T0));
    }

    @Test
    public void thresholdOfOneTripsOnTheFirstHitAndZeroIsClamped() {
        // 构造函数把 <1 的阈值夹到 1：配成 0 会让"记一次"立刻等于"每次都触发"，
        // 也就等于把短时冷却变成常闭闸门
        assertTrue(new DeterministicFailureWindow(1, WINDOW_MS)
                .record("k", T0));
        assertTrue(new DeterministicFailureWindow(0, WINDOW_MS)
                .record("k", T0));
    }

    @Test
    public void stormOfTheSameFailureTripsOncePerThreeHits() {
        // 纯窗口算术：137 次全落在一小时内、彼此相隔 12 秒，每满 3 次触发一次。
        // 真机上第一轮触发后 invoke 侧闸门就会把后续调用挡在台账之外（`enter` 在闸门之后），
        // 所以"137 次"实际收敛成"3 次 + 一次 30 分钟冷却"——这里只锁窗口本身的算术
        DeterministicFailureWindow w = window();
        String key = "6fb0aaec|csp_XBPQ|java:NullPointerException";
        int trips = 0;
        for (int i = 0; i < 137; i++) {
            if (w.record(key, T0 + i * 12_000L)) trips++;
        }
        assertEquals(45, trips);
    }
}
