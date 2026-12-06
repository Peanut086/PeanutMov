package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * #89 崩溃现场章与归因单选测。
 *
 * <p>用例来自真机读数而非构造场景：12-04 17:03:39 PID 2267 的 {@code NoClassDefFoundError}
 * （导出件 {@code .tmp/a8-acceptance/crash-buffer-1204.txt}）。当时下次启动把 30 分钟冷却罚在
 * {@code csp_Guanying}（jarMd5 562b836d…）头上，而异常链明写的真凶构件是 {@code a7fff367…}。
 * 改判定表时必须同步改这里：罚错一个源的代价和漏罚一个坏构件不对等。
 */
public class SpiderCrashAttributionTest {

    /** 崩溃栈里 DexPathList 明写的 hash = md5(下载 URL) */
    private static final String CULPRIT_FILE_HASH = "a7fff367784bbee104d79e5adf6ff813";
    /** 隔离签名命名空间 = md5(文件内容)，与文件名 hash 通常不相等 */
    private static final String CULPRIT_CONTENT_MD5 = "b13ad3f0c1e04e5e9a1f7c2d8e6b4a09";
    private static final String INNOCENT_JAR_MD5 = "562b836d6f3251ee108a34f91987f3e4";
    private static final int CRASH_PID = 2267;

    /** 按真机原文重建异常链（栈帧用 setStackTrace 注入，测试进程里没有 catvod 类） */
    private static Throwable realFatal1204() {
        java.lang.ClassNotFoundException cause = new java.lang.ClassNotFoundException(
                "Didn't find class \"com.google.zxing.EncodeHintType\" on path: DexPathList[[zip file"
                        + " \"/data/user/0/com.qoder.cinema/files/spider-jars/" + CULPRIT_FILE_HASH
                        + ".jar\"],nativeLibraryDirectories=[/system/lib64, /system/system_ext/lib64]]");
        cause.setStackTrace(new StackTraceElement[]{
                frame("dalvik.system.BaseDexClassLoader", "findClass", 218),
                frame("java.lang.ClassLoader", "loadClass", 379),
        });
        NoClassDefFoundError error = new NoClassDefFoundError(
                "Failed resolution of: Lcom/google/zxing/EncodeHintType;");
        error.initCause(cause);
        error.setStackTrace(new StackTraceElement[]{
                frame("com.github.catvod.parser.merge.g0", "z.c", 2),
                frame("com.github.catvod.spider.Bili", "D", 35),
                frame("com.github.catvod.parser.merge.B.n", "run", 740),
                frame("android.os.Handler", "handleCallback", 938),
                frame("android.os.Looper", "loop", 288),
        });
        return error;
    }

    private static StackTraceElement frame(String cls, String method, int line) {
        return new StackTraceElement(cls, method, "SourceFile", line);
    }

    private static JSONObject sentinel(String action, String jarMd5, int pid, long tid) throws Exception {
        JSONObject obj = new JSONObject();
        obj.put("action", action);
        obj.put("jarMd5", jarMd5);
        obj.put("api", INNOCENT_JAR_MD5.equals(jarMd5) ? "csp_Guanying" : "csp_Bili");
        obj.put("pid", pid);
        obj.put("threadId", tid);
        obj.put("threadName", tid == 2 ? "main" : "spider-worker-3");
        return obj;
    }

    private static JSONObject fatalStamp(String jarMd5, int pid, long tid) throws Exception {
        JSONObject stamp = sentinel(SpiderCrashAttribution.FATAL_ACTION, jarMd5, pid, tid);
        stamp.put("jarFileHash", CULPRIT_FILE_HASH);
        stamp.put("fatalClass", "java.lang.NoClassDefFoundError");
        stamp.put("missingClass", "com.google.zxing.EncodeHintType");
        return stamp;
    }

    // ---- 异常链分析 ----

    @Test
    public void readsCulpritJarHashFromDexPathListInCauseMessage() {
        assertEquals(CULPRIT_FILE_HASH, SpiderCrashAttribution.messageJarFileHash(realFatal1204()));
    }

    @Test
    public void readsMissingClassNameFromBothArtMessageShapes() {
        // 外层是 "Failed resolution of: L...;"，内层是 "Didn't find class \"...\""
        assertEquals("com.google.zxing.EncodeHintType",
                SpiderCrashAttribution.missingClass(realFatal1204()));
        Throwable onlyCause = new RuntimeException("boom",
                new ClassNotFoundException("Didn't find class \"com.foo.Bar\" on path: DexPathList[[]]"));
        assertEquals("com.foo.Bar", SpiderCrashAttribution.missingClass(onlyCause));
        assertEquals("", SpiderCrashAttribution.missingClass(new IllegalStateException("无缺类信息")));
    }

    @Test
    public void jarCodeFrameDetectionIgnoresFrameworkAndHostFrames() {
        assertTrue(SpiderCrashAttribution.stackNamesJarCode(realFatal1204()));
        Throwable uiOnly = new IllegalStateException("视图炸了");
        uiOnly.setStackTrace(new StackTraceElement[]{
                frame("com.qoder.cinema.MainApplication", "checkLastExit", 80),
                frame("android.app.ActivityThread", "main", 8085),
        });
        assertFalse(SpiderCrashAttribution.stackNamesJarCode(uiOnly));
    }

    @Test
    public void hashExtractionNeedsThirtyTwoHexFollowedByJarSuffix() {
        assertEquals("", SpiderCrashAttribution.jarFileHashInText(
                "on path: DexPathList[[zip file \".../spider-jars/short.jar\"]]"));
        assertEquals("", SpiderCrashAttribution.jarFileHashInText(
                "on path: DexPathList[[zip file \".../spider-jars/" + CULPRIT_FILE_HASH + ".zip\"]]"));
        // 31 位（截断）不能误判成命中的构件
        assertEquals("", SpiderCrashAttribution.jarFileHashInText(
                "spider-jars/" + CULPRIT_FILE_HASH.substring(0, 31) + ".jar"));
        // 宿主 PathClassLoader 失败时路径里只有 base.apk，不该归因到任何构件
        assertEquals("", SpiderCrashAttribution.jarFileHashInText(
                "on path: DexPathList[[zip file \"/data/app/com.qoder.cinema/base.apk\"]]"));
    }

    @Test
    public void stackHeadReportsTheThrowingFrame() {
        assertEquals("com.github.catvod.parser.merge.g0.z.c(SourceFile:2)",
                SpiderCrashAttribution.stackHead(realFatal1204()));
    }

    // ---- 现场章 → 归因目标 ----

    @Test
    public void stampWithContentMd5AttributesTheCulpritJarNotTheNewestSentinel() throws Exception {
        // 12-04 现场：章排第一（startedAt 最大），在途的是无关源的 invoke 哨兵
        List<JSONObject> uncleared = Arrays.asList(
                fatalStamp(CULPRIT_CONTENT_MD5, CRASH_PID, 2L),
                sentinel("spider.invoke:search", INNOCENT_JAR_MD5, CRASH_PID, 41L));

        SpiderCrashAttribution.Outcome outcome = SpiderCrashAttribution.resolve(uncleared);

        assertEquals(CULPRIT_CONTENT_MD5, outcome.jarMd5);
        assertTrue("dex 路径是实锤，直接按 jar 级隔离", outcome.jarQuarantine);
        assertTrue(outcome.stampFound);
        assertEquals("fatal-dex-path", outcome.evidence);
        assertSame(uncleared.get(0), outcome.sentinel);
        assertEquals("真凶不是被隔离的那个源", CULPRIT_CONTENT_MD5,
                outcome.sentinel.optString("jarMd5", ""));
        assertNotEqualsSentinel(uncleared.get(1), outcome.sentinel);
    }

    @Test
    public void stampWithoutMd5ButSameThreadAttributesThatThreadsSentinel() throws Exception {
        JSONObject stamp = fatalStamp("", CRASH_PID, 41L);
        JSONObject own = sentinel("spider.invoke:playContent", INNOCENT_JAR_MD5, CRASH_PID, 41L);
        List<JSONObject> uncleared = Arrays.asList(stamp, own);

        SpiderCrashAttribution.Outcome outcome = SpiderCrashAttribution.resolve(uncleared);

        assertSame(own, outcome.sentinel);
        assertFalse(outcome.jarQuarantine);
        assertTrue("死亡线程自己有在途哨兵，按既有档位处置", outcome.penalize);
        assertEquals("fatal-thread", outcome.evidence);
    }

    @Test
    public void stampWithoutAnyMatchRefusesToBlameTheNewestSentinel() throws Exception {
        // 章没换算出构件指纹（jar 文件已被清理等），且 main 线程当时并没有在跑爬虫
        List<JSONObject> uncleared = Arrays.asList(
                fatalStamp("", CRASH_PID, 2L),
                sentinel("spider.invoke:search", INNOCENT_JAR_MD5, CRASH_PID, 41L));

        SpiderCrashAttribution.Outcome outcome = SpiderCrashAttribution.resolve(uncleared);

        assertFalse("无匹配时不得按时间戳顶罪", outcome.penalize);
        assertFalse(outcome.jarQuarantine);
        assertTrue(outcome.stampFound);
        assertEquals("fatal-unattributed", outcome.evidence);
        assertSame(uncleared.get(0), outcome.sentinel);
    }

    @Test
    public void sentinelsFromAnotherPidAreNotTreatedAsTheCrashScene() throws Exception {
        List<JSONObject> uncleared = Arrays.asList(
                fatalStamp("", CRASH_PID, 41L),
                sentinel("spider.load", INNOCENT_JAR_MD5, CRASH_PID + 1, 41L));

        SpiderCrashAttribution.Outcome outcome = SpiderCrashAttribution.resolve(uncleared);

        assertFalse(outcome.penalize);
        assertEquals("fatal-unattributed", outcome.evidence);
    }

    @Test
    public void severalSentinelsOnTheCrashingThreadUseTheNewest() throws Exception {
        JSONObject stamp = fatalStamp("", CRASH_PID, 41L);
        JSONObject invoke = sentinel("spider.invoke:playContent", INNOCENT_JAR_MD5, CRASH_PID, 41L);
        JSONObject load = sentinel("spider.load", INNOCENT_JAR_MD5, CRASH_PID, 41L);
        // readUnclearedAll 已按 startedAt 倒序：章 > invoke > load
        SpiderCrashAttribution.Outcome outcome =
                SpiderCrashAttribution.resolve(Arrays.asList(stamp, invoke, load));

        assertSame(invoke, outcome.sentinel);
        assertEquals("fatal-thread(newest-of-2)", outcome.evidence);
    }

    @Test
    public void noStampKeepsLegacyNewestSentinelBehaviour() throws Exception {
        // native 直接杀死进程时来不及写章 —— 必须保持改动前的行为，否则回归面失控
        List<JSONObject> uncleared = new ArrayList<>(Arrays.asList(
                sentinel("spider.invoke:home", INNOCENT_JAR_MD5, CRASH_PID, 41L),
                sentinel("spider.invoke:search", CULPRIT_CONTENT_MD5, CRASH_PID, 42L)));

        SpiderCrashAttribution.Outcome outcome = SpiderCrashAttribution.resolve(uncleared);

        assertFalse(outcome.stampFound);
        assertTrue(outcome.penalize);
        assertFalse(outcome.jarQuarantine);
        assertEquals("legacy", outcome.evidence);
        assertSame(uncleared.get(0), outcome.sentinel);
    }

    @Test
    public void emptySentinelSetYieldsNoOutcome() {
        assertNull(SpiderCrashAttribution.resolve(new ArrayList<>()));
        assertNull(SpiderCrashAttribution.resolve(null));
    }

    private static void assertNotEqualsSentinel(JSONObject other, JSONObject chosen) {
        assertFalse("无辜哨兵被当成了凶手", other == chosen);
    }
}
