package com.qoder.cinema;

import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.Map;

/**
 * P1-4：「同一构件连续以同样方式失败」的进程内滑动窗口。
 *
 * <p>真机 12-07 导出日志：同一个 {@code jarHash=6fb0aaec…} 的 {@code csp_XBPQ} 在
 * 12:56:46–13:25:41 抛了 137 次一模一样的
 * {@code getJSONArray(java.lang.String)' on a null object reference}，波及挂在这份 jar 上的
 * 7 个以上源（FREEOK / 金曼TV / 哆咪 / 思古影视1 / 熊猫影视 / 朴樱影视 / 6080）。
 * 上游页面结构改了之后这类异常是确定性的——同样的输入每次都在同一行倒下去，但
 * {@link SpiderExitLedger} 的构件级名单刻意不含空指针（那份口径说得很明白：源站脚本 NPE
 * 隔离掉会误杀健康站点），于是它一次都不隔离，每次调用都照跑完「反射进 jar → jar 打上游
 * → 解析炸掉」的整条链路，137 次就是 137 份白烧的原生线程与超时预算。
 *
 * <p>这里的口径与崩溃处置分开：
 * <ul>
 *   <li><b>不写隔离名单。</b>7 天那张表只留给构件级故障与实锤崩溃；上游改结构是可以自己好的，
 *       把它写成七天隔离等于用一次故障惩罚用户一周。</li>
 *   <li><b>只给短时冷却</b>，且复用崩溃冷却的同一张表与同一个时长（{@link
 *       CrashResponse#SPIDER_COOLDOWN_MS}）——健康中心的「冷却中」能看到它，也能手动放行，
 *       修复入口不会被它要解释的问题挡住。</li>
 *   <li><b>按 {@code jar+api+异常类} 计数</b>，不是按源：一份 jar 挂在 20 个源上时，
 *       按源计数要烧掉 20 次完整调用才能得出结论。</li>
 * </ul>
 *
 * <p>纯计算、不碰 Android API，可以在 JVM 单测里跑全（与 {@link CrashResponse} 同理由）。
 * 计数只活在进程内：重启后给源一次重新证明自己的机会，这正是冷却该有的语义。
 */
final class DeterministicFailureWindow {

    private final int threshold;
    private final long windowMs;
    /** key = {@code jarHash|api|exitReason}，值 = 窗口内各次失败的时刻（升序） */
    private final Map<String, ArrayDeque<Long>> hits = new HashMap<>();

    DeterministicFailureWindow(int threshold, long windowMs) {
        this.threshold = Math.max(1, threshold);
        this.windowMs = windowMs;
    }

    /**
     * 记一次失败。
     *
     * @param key    构件签名（{@code jarHash|api|exitReason}），空键不参与计数
     * @param nowMs  本次失败的时刻（epoch ms）
     * @return true 表示刚达到阈值——调用方据此下处置，并且本键的计数已被清空，
     *         下一轮要重新攒满阈值才会再触发（冷却到期后源站若已恢复，就不会再被压）
     */
    synchronized boolean record(String key, long nowMs) {
        if (key == null || key.isEmpty()) return false;
        ArrayDeque<Long> stamps = hits.computeIfAbsent(key, k -> new ArrayDeque<>());
        while (!stamps.isEmpty() && nowMs - stamps.peekFirst() > windowMs) {
            stamps.pollFirst();
        }
        stamps.addLast(nowMs);
        if (stamps.size() < threshold) return false;
        hits.remove(key);
        return true;
    }
}
