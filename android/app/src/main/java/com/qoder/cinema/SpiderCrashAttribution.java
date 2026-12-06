package com.qoder.cinema;

import org.json.JSONObject;

import java.util.List;

/**
 * #89：Java FATAL 的构件归因（纯计算，JVM 可测）。
 *
 * <p>逼出这个类的真机读数（12-04 17:03:39，PID 2267，导出件 {@code crash-buffer-1204.txt}）：
 * <pre>
 * FATAL EXCEPTION: main
 * java.lang.NoClassDefFoundError: Failed resolution of: Lcom/google/zxing/EncodeHintType;
 *     at com.github.catvod.parser.merge.g0.z.c(SourceFile:2)
 *     at com.github.catvod.spider.Bili.D(Unknown Source:35)
 *     at com.github.catvod.parser.merge.B.n.run(SourceFile:740)   ← jar 自己 post 到 main looper
 * Caused by: java.lang.ClassNotFoundException: Didn't find class "com.google.zxing.EncodeHintType"
 *     on path: DexPathList[[zip file ".../spider-jars/a7fff367784bbee104d79e5adf6ff813.jar"], ...]
 * </pre>
 * 而下次启动的处置是「{@code csp_Guanying}（另一个 jar {@code 562b836d…}）30 分钟冷却」——因为
 * {@link MainApplication#checkLastExit} 只能拿 {@code startedAt} 最大的在途哨兵当凶手，而真凶那个
 * jar 从没进过哨兵集（它没在跑任何调用，只是它 post 的回调在 main 线程炸了）。缺依赖的那一半由
 * {@code build.gradle} 补 zxing，误罚的这一半由本类收口。
 *
 * <p>证据强度分三档，从高到低：
 * <ol>
 *   <li><b>{@code fatal-dex-path}</b>：异常链的 {@code DexPathList} 明写了是哪个 jar 文件的类加载器
 *       找不到类。这是 ART 直接给的，不是推断，所以可以直接按 jar 级隔离（同 {@code applyJarLevelQuarantine}
 *       对待 tombstone 的口径）。</li>
 *   <li><b>{@code fatal-thread}</b>：崩溃线程自己有一个在途爬虫哨兵（同 pid 同 threadId）。
 *       这比「全场最新哨兵」强得多——它把因果限定在实际死亡的那根线程上。</li>
 *   <li><b>{@code fatal-unattributed}</b>：章有了（确实是 Java FATAL 且栈里有构件代码）但既没有
 *       构件指纹、死亡线程也没有在途哨兵。这一档<b>不处置</b>：宁可漏罚，不再拿时间戳最近的好源顶罪。</li>
 * </ol>
 *
 * <p>命名空间陷阱（改动时必须记住）：{@code spider-jars/<hash>.jar} 的文件名是
 * {@code md5(下载 URL)}（{@code SpiderPlugin.ensureJarFile}），而隔离签名里的 {@code jarMd5} 是
 * {@code md5(文件内容)}（{@code loadSpider}）。二者通常不相等，所以栈里读到的 hash 必须换算成内容
 * md5 才能进 {@link CrashSentinel#quarantineJar}，否则隔离键与 {@code spiderBlockReason} 永远对不上，
 * 修复会变成"日志好看但照样放行"。换算在写章时做（{@code MainApplication.writeFatalStamp}），
 * 本类只消费已经换算好的 {@code jarMd5} 字段。
 */
final class SpiderCrashAttribution {

    /** 崩溃现场章的哨兵 action；{@code CrashSentinel.begin} 按 startedAt 命名，天然排在最前 */
    static final String FATAL_ACTION = "spider.fatal";

    /** 构件代码的包名前缀：TVBox/dracma 系 jar 的 spider、parser、misc 都在这个命名空间下 */
    private static final String JAR_PACKAGE_PREFIX = "com.github.catvod.";

    /** jar 落盘目录名，与 {@code SpiderPlugin} 的 "spider-jars" 保持一致 */
    private static final String JAR_DIR = "spider-jars/";

    private SpiderCrashAttribution() {
    }

    /** 归因结论 */
    static final class Outcome {
        /** 本轮读取现场要用的哨兵（无章 = 最新在途哨兵，保持旧行为） */
        final JSONObject sentinel;
        /** 章是否存在；存在即证明上次进程是被未捕获的 Java 异常打死的，优先于 AEI 读数 */
        final boolean stampFound;
        /** 是否允许按既有档位隔离/冷却。{@code false} = 只留证据不处置 */
        final boolean penalize;
        /** true = 直接按 jar 级隔离（跳过 sameApi/otherApi 递进，缺类是确定性故障） */
        final boolean jarQuarantine;
        /** jar 内容 md5（隔离签名命名空间），仅 {@code jarQuarantine} 时有值 */
        final String jarMd5;
        /** 单行读数用的证据档位名 */
        final String evidence;

        Outcome(JSONObject sentinel, boolean stampFound, boolean penalize,
                boolean jarQuarantine, String jarMd5, String evidence) {
            this.sentinel = sentinel;
            this.stampFound = stampFound;
            this.penalize = penalize;
            this.jarQuarantine = jarQuarantine;
            this.jarMd5 = jarMd5 == null ? "" : jarMd5;
            this.evidence = evidence;
        }
    }

    /**
     * 从未清除的哨兵里挑归因目标。
     *
     * @param unclearedDesc {@link CrashSentinel#readUnclearedAll()} 的结果（startedAt 倒序），非空
     */
    static Outcome resolve(List<JSONObject> unclearedDesc) {
        if (unclearedDesc == null || unclearedDesc.isEmpty()) return null;
        JSONObject stamp = null;
        for (JSONObject s : unclearedDesc) {
            if (FATAL_ACTION.equals(s.optString("action", ""))) {
                stamp = s;
                break;
            }
        }
        if (stamp == null) {
            // 没有章：保持改动前的行为（按最新在途哨兵），例如 native 直接杀死进程、来不及写章
            return new Outcome(unclearedDesc.get(0), false, true, false, "", "legacy");
        }
        String jarMd5 = stamp.optString("jarMd5", "");
        if (!jarMd5.isEmpty()) {
            return new Outcome(stamp, true, true, true, jarMd5, "fatal-dex-path");
        }
        int pid = stamp.optInt("pid", -1);
        long tid = stamp.optLong("threadId", -1L);
        JSONObject match = null;
        int hits = 0;
        for (JSONObject s : unclearedDesc) {
            if (s == stamp) continue;
            String action = s.optString("action", "");
            // 只认同进程的爬虫哨兵：跨 pid 的残留（旧版本升级、异常清理）不能当作本次现场
            if (!action.startsWith("spider.")) continue;
            if (s.optInt("pid", -2) != pid || s.optLong("threadId", -2L) != tid) continue;
            if (match == null) match = s;
            hits++;
        }
        if (match != null) {
            return new Outcome(match, true, true, false, "",
                    hits > 1 ? "fatal-thread(newest-of-" + hits + ")" : "fatal-thread");
        }
        return new Outcome(stamp, true, false, false, "", "fatal-unattributed");
    }

    /**
     * 从异常链（含 cause，深度受限）里取出 {@code DexPathList} 明写的 jar 文件名 hash。
     *
     * @return md5(下载 URL) 那一段 hash，没找到返回空串
     */
    static String messageJarFileHash(Throwable error) {
        Throwable cur = error;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            String message = cur.getMessage();
            String hash = jarFileHashInText(message);
            if (!hash.isEmpty()) return hash;
            cur = cur.getCause();
        }
        return "";
    }

    /** 文本里第一个 {@code spider-jars/<32hex>.jar} 的 hash，没有则空串 */
    static String jarFileHashInText(String text) {
        if (text == null) return "";
        int from = 0;
        while (true) {
            int dir = text.indexOf(JAR_DIR, from);
            if (dir < 0) return "";
            int start = dir + JAR_DIR.length();
            int end = start;
            while (end < text.length() && isHex(text.charAt(end))) end++;
            if (end - start == 32 && text.regionMatches(end, ".jar", 0, 4)) {
                return text.substring(start, end);
            }
            from = start;
            if (end <= start) return "";
        }
    }

    /** 异常链里没找到的类名（{@code Failed resolution of: Lcom/foo/Bar;} 或 {@code Didn't find class "com.foo.Bar"}） */
    static String missingClass(Throwable error) {
        Throwable cur = error;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            String message = cur.getMessage();
            if (message == null) {
                cur = cur.getCause();
                continue;
            }
            int slash = message.indexOf("Failed resolution of: L");
            if (slash >= 0) {
                int from = slash + "Failed resolution of: L".length();
                int to = message.indexOf(';', from);
                if (to > from) return message.substring(from, to).replace('/', '.');
            }
            int quote = message.indexOf("Didn't find class \"");
            if (quote >= 0) {
                int from = quote + "Didn't find class \"".length();
                int to = message.indexOf('"', from);
                if (to > from) return message.substring(from, to);
            }
            cur = cur.getCause();
        }
        return "";
    }

    /** 栈里是否出现构件自己的类——用来判断「这次 FATAL 值不值得进爬虫归因/安全模式计数」 */
    static boolean stackNamesJarCode(Throwable error) {
        Throwable cur = error;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            StackTraceElement[] frames = cur.getStackTrace();
            if (frames != null) {
                for (StackTraceElement frame : frames) {
                    String cls = frame.getClassName();
                    if (cls != null && cls.startsWith(JAR_PACKAGE_PREFIX)) return true;
                }
            }
            cur = cur.getCause();
        }
        return false;
    }

    /** 栈顶那帧（{@code 类.方法:行号}），写进章里供导出日志人工复核 */
    static String stackHead(Throwable error) {
        if (error == null) return "";
        Throwable cur = error;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            StackTraceElement[] frames = cur.getStackTrace();
            if (frames != null && frames.length > 0) return frames[0].toString();
            cur = cur.getCause();
        }
        return "";
    }

    private static boolean isHex(char c) {
        return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    }
}
