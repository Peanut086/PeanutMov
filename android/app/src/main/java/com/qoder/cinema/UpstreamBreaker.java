package com.qoder.cinema;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * P2-6：按上游主机的短时熔断表。
 *
 * <p>真机 12-07 那份日志里，代理侧的上游失败是「同一台主机反复失败」的形态：
 * {@code video.cqwqq.com} 25 次、{@code g.xlzyd.com} 6 次；唯一带耗时的一条是 30014ms，
 * 即一次失败最多能把一个 proxy-io 线程占满 30 秒，而线程池只有 4~8 个——
 * 死主机的重试风暴会把健康源的请求一起挤掉。
 * 所以同一主机在窗口内攒满阈值就短时拒绝回源（立即 503，不占线程），到期自动放行。
 *
 * <p>阈值与时长都取一分钟而不是更长：报告只给了按主机的次数，没有逐次的恢复节奏，
 * 按「一天的反复失败」判死刑证据不够；且任何一次可用响应都会把该主机的计数清零（{@link #clear}）——
 * 熔断是给「这一分钟别再敲这家的门」用的，不是判这个源死刑。
 *
 * <p>刻意不跨进程落盘：重启后设备网络状况已经变了，把上一次的判定带进新进程只会凭空扣掉
 * 一条可用线路。
 *
 * <p>时刻一律由调用方传入（{@code elapsedRealtime} 口径），本类不读时钟，便于把判定表钉成单测。
 */
final class UpstreamBreaker {
    private static final class Stat {
        long lastFailureAt;
        int failures;
        long breakUntil;
    }

    private final int tripCount;
    private final long windowMs;
    private final long breakMs;
    private final int hostCap;

    /** accessOrder=true 的 LRU：所有读写都在 {@link #stats} 上同步（get 也会改链表顺序） */
    private final Map<String, Stat> stats;

    UpstreamBreaker(final int tripCount, final long windowMs, final long breakMs, final int hostCap) {
        this.tripCount = Math.max(1, tripCount);
        this.windowMs = windowMs;
        this.breakMs = breakMs;
        this.hostCap = Math.max(1, hostCap);
        this.stats = Collections.synchronizedMap(new LinkedHashMap<String, Stat>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<String, Stat> eldest) {
                return size() > UpstreamBreaker.this.hostCap;
            }
        });
    }

    /**
     * 记一次上游失败（连不上 / 读不到 / 5xx）。
     *
     * @return 本次是否刚好触发熔断（同一轮熔断只报一次，避免每次失败都刷一行日志）
     */
    boolean noteFailure(String host, long now) {
        if (host == null || host.isEmpty()) return false;
        synchronized (stats) {
            Stat stat = stats.get(host);
            if (stat == null) {
                stat = new Stat();
                stats.put(host, stat);
            }
            // 距上次失败超过窗口就从头计：孤立故障攒不满，也就不该被罚
            if (now - stat.lastFailureAt > windowMs) stat.failures = 0;
            stat.lastFailureAt = now;
            stat.failures++;
            if (stat.failures >= tripCount && stat.breakUntil <= now) {
                stat.breakUntil = now + breakMs;
                stat.failures = 0;
                return true;
            }
            return false;
        }
    }

    /** 该主机当前还需不需要立即失败（返回剩余毫秒，0 = 放行） */
    long remainingMs(String host, long now) {
        if (host == null || host.isEmpty()) return 0L;
        synchronized (stats) {
            Stat stat = stats.get(host);
            if (stat == null) return 0L;
            if (stat.breakUntil <= now) {
                // 到期即还给源站一个干净的开始：留着旧计数会让恢复后的第一次抖动直接再次熔断，
                // 等于把一分钟惩罚连成永久
                if (stat.breakUntil != 0L || stat.failures != 0) {
                    stat.breakUntil = 0L;
                    stat.failures = 0;
                }
                return 0L;
            }
            return stat.breakUntil - now;
        }
    }

    /** 一次可用响应（2xx/3xx）即忘掉该主机的失败节奏 */
    void clear(String host) {
        if (host == null || host.isEmpty()) return;
        synchronized (stats) {
            Stat stat = stats.get(host);
            if (stat == null) return;
            stat.failures = 0;
            stat.breakUntil = 0L;
        }
    }
}
