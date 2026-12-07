package com.qoder.cinema;

import android.app.Application;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.widget.ProgressBar;
import android.widget.TextView;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.github.catvod.crawler.Spider;
import com.github.catvod.crawler.SpiderApi;
import com.github.catvod.crawler.SpiderDebug;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import com.google.gson.Gson;
import org.json.JSONObject;

/**
 * Spider —— TVBox jar 爬虫运行时
 *
 * 职责：
 * 1. 下载 jar（带 `;md5;hash` 时校验），缓存到 `filesDir/spider-jars`；
 * 2. `DexClassLoader` 加载 jar，按类名 `com.github.catvod.spider.{api}` 实例化；
 * 3. 依次调用 `init(Context, ext)` / `initApi(SpiderApi)`；
 * 4. 反射调用 `homeContent` / `categoryContent` / `detailContent` /
 *    `searchContent` / `playerContent`，把返回的 JSON 字符串交给 JS 侧。
 *
 * 设计约束：
 * - 爬虫方法签名在不同 jar 间有差异（`List` / `ArrayList`、`String` / `Object`），
 *   统一按"方法名 + 参数个数 + 参数可赋值"匹配，避免 `NoSuchMethodError`；
 * - 实例句柄是字符串 id，JS 侧持有；`unload` 释放 classloader；
 * - 同一 jar 只下载一次，多源共用（缓存目录按 md5 命名）。
 */
@CapacitorPlugin(name = "Spider")
public class SpiderPlugin extends Plugin {

    private static final String TAG = "SpiderPlugin";
    
    /** Gson 实例用于 JSON 序列化 */
    private static final Gson GSON = new Gson();
    private static final String SPIDER_PACKAGE = "com.github.catvod.spider.";
    private static final int CONNECT_TIMEOUT_MS = 20000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final long MAX_JAR_BYTES = 8L * 1024 * 1024;
    /** jar 下载尝试次数（含首次）：慢/抖动主机（z.wiki、kstore 系）单次失败很常见 */
    private static final int JAR_DOWNLOAD_ATTEMPTS = 3;
    /** 重试退避基数，第 n 次重试等 n × 该值 */
    private static final long JAR_RETRY_BACKOFF_MS = 800;

    /**
     * 条件日志：根据开关决定是否输出详细信息，减少生产环境的日志噪音。
     * 用法：d("key=value", optionalExtraInfo)
     * 
     * 日志写入本地文件（filesDir/logs/），自动清理 3 天前的数据。
     * 关闭开关时仍记录 W/E，保证崩溃可诊断。
     */
    private void d(String message) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store != null) store.log("D", TAG, message);
        else Log.d(TAG, message);
    }

    private void d(String format, Object... args) {
        SpiderLogStore store = SpiderLogStore.get();
        String message = String.format(format, args);
        if (store != null) store.log("D", TAG, message);
        else Log.d(TAG, message);
    }

    /**
     * 爬虫调用（下载 jar / DexClassLoader / 爬虫内部 HTTP）必须跑在独立线程池：
     * Capacitor 的插件方法全部走 bridge 的单一 taskHandler 线程（Bridge.java post 到
     * 同一个 Handler），同步执行会串行阻塞所有 JS→原生调用（搜索、播放、网络派发
     * 全部排队），表现为「搜索极慢 / 播放超时 / 首页永远骨架屏」。
     * OPT-21/E1: 有界线程池（core 8 / max 8）。LinkedBlockingQueue 要队列满才扩线程，
     * core 必须直接对齐 JS 侧搜索并发 8，否则实测退化为 2 线程串行（PERF-0：排队最高 13s）
     *
     * <p>P1-3 换成优先级队列：12-07 真机日志里 135 次「排队超时」+ 99 次「线程池满」集中在
     * 12–13 点，那段时间正在跑批量预热（4 路 jar 加载）叠加搜索扇出（8 路）。痛点不是"跑不完"
     * 而是"排错了人"——用户点播放的 playerContent 能排在一堆预热加载后面 30 秒，轮到执行时
     * JS 侧预算早已过完。现在前台调用先跑，后台（预热 / 线路探测）排队有上限，超了当场拒绝，
     * 而不是占着队列让前台等。
     */
    private final java.util.concurrent.BlockingQueue<Runnable> spiderQueue =
            new java.util.concurrent.PriorityBlockingQueue<>();
    private final ThreadPoolExecutor spiderExecutor = new java.util.concurrent.ThreadPoolExecutor(
            8, 8, 60L, java.util.concurrent.TimeUnit.SECONDS,
            spiderQueue,
            r -> {
                Thread t = new Thread(r, "spider-worker");
                t.setDaemon(true);
                return t;
            },
            // P1-3：队列本身不设容量上限（PriorityBlockingQueue 不支持），上限由提交处的
            // FOREGROUND_QUEUE_CAP / BACKGROUND_QUEUE_CAP 把关；这里只兜"绕过判定的竞态"。
            new java.util.concurrent.ThreadPoolExecutor.AbortPolicy()
    );
    { spiderExecutor.allowCoreThreadTimeOut(true); }
    /** P1-3：前台调用允许的排队深度（与此前 LinkedBlockingQueue(32) 的容量同口径） */
    private static final int FOREGROUND_QUEUE_CAP = 32;
    /**
     * P1-3：后台调用（预热 / 线路探测）允许的排队深度。
     *
     * <p>刻意远小于前台：后台结果本来就是"锦上添花"（预热是为了下一次更快，探测是为了线路排序），
     * 排到 30 秒以上必然被 {@link #MAX_QUEUE_WAIT_MS} 判成僵尸后丢弃——那等于白占一个队列位
     * 并把前台挤出预算。给它们 8 个位置，满了就直接回一句「排队已满」，让 JS 侧把这次放弃
     * 记成本机拥塞而不是源故障。
     */
    private static final int BACKGROUND_QUEUE_CAP = 8;
    /** P1-3：同优先级内保持先进先出（PriorityBlockingQueue 自身不保证顺序） */
    private final java.util.concurrent.atomic.AtomicLong submissionSeq = new java.util.concurrent.atomic.AtomicLong();

    /**
     * P1-3：带优先级与入队序号的任务壳——前台（0）永远排在后台（1）之前，同级按提交顺序。
     *
     * <p>必须是 {@code Comparable}：{@code PriorityBlockingQueue} 出队时按 compareTo 排序，
     * 非 Comparable 的元素会抛 ClassCastException，整个池直接不可用。
     */
    private final class PrioritizedSpiderTask implements Runnable, Comparable<PrioritizedSpiderTask> {
        private final int priority;
        private final long seq;
        private final Runnable body;

        PrioritizedSpiderTask(Runnable body, boolean background) {
            this.body = body;
            this.priority = background ? 1 : 0;
            this.seq = submissionSeq.incrementAndGet();
        }

        @Override
        public void run() {
            body.run();
        }

        @Override
        public int compareTo(PrioritizedSpiderTask other) {
            int byPriority = Integer.compare(this.priority, other.priority);
            return byPriority != 0 ? byPriority : Long.compare(this.seq, other.seq);
        }
    }

    /** 看门狗：超时后先给 JS 侧回错，避免调用方无限等待（任务线程本身无法强中断） */
    private final Handler watchdog = new Handler(Looper.getMainLooper());
    private static final long LOAD_TIMEOUT_MS = 75_000;
    private static final long INVOKE_TIMEOUT_MS = 30_000;
    private static final long PROXY_TIMEOUT_MS = 25_000;
    /** E2：排队等待上限——超过则视为僵尸任务（JS 侧预算早已放弃），不再执行 */
    private static final long MAX_QUEUE_WAIT_MS = 30_000;
    /**
     * P1-3：后台调用（预热 / 线路探测）的排队容忍度。
     *
     * <p>比前台短得多是有意的：预热为了下一次更快、探测为了线路排序，都是可放弃的。
     * 排 30 秒再执行等于把已经没人等的结果算进健康统计，还顺手把前台挤出去。
     */
    private static final long BACKGROUND_QUEUE_WAIT_MS = 8_000;

    /** 后台任务接口（允许抛异常，统一转 call.reject） */
    private interface SpiderTask {
        void run() throws Exception;
    }

    /**
     * P1-3：调用方声明的请求档位。JS 侧（SpiderAdapter）把预热与线路探测标成
     * {@code background}，其余（用户可感知的搜索/详情/播放）留空按前台处理。
     *
     * <p>只有显式的 "background" 才降档：缺省若按后台算，未传该字段的调用方
     * （含 Web 端降级代理）会在不自知的情况下被更小的排队上限误伤。
     */
    private static boolean isBackgroundOrigin(PluginCall call) {
        return "background".equals(call.getString("origin", "foreground"));
    }

    /**
     * 把爬虫任务提交到线程池执行，带看门狗超时。
     *
     * <p>F4：{@code abandoned}（可空）由调用方持有——看门狗超时回执时置位。任务随后完成时
     * 据此判断"回执已发给谁"，丢弃本该成为孤儿的结果（如加载出的新句柄）。
     *
     * <p>P1-3：12-07 日志里「线程池满 99 / 排队超时 135 / 源正忙 152 / 调用超时 103」集中在
     * 同一小时，根因是预热、探活与用户点击的搜索抢同一条 FIFO 队列——用户点播放时前面
     * 可能压着十几个后台预热请求，只能等它们跑完。这里做三件事：
     * <ol>
     *   <li>队列换成优先级队列：前台（用户可感知的搜索/详情/播放）优先，预热与探活靠后，
     *       同优先级按提交顺序，不饿死后台任务；</li>
     *   <li>提交前按调用方给的档位看队列深度，超预算<b>当场拒绝而不是排队</b>——
     *       后台任务排到 30 秒后即使轮到，结果也早没人读了（见 {@code BACKGROUND_QUEUE_WAIT_MS}），
     *       不如立刻让上层知道这次没做；</li>
     *   <li>拒绝文案带上「线程池满 / 排队已满 / 排队超时」三种之一，前端
     *       {@code isNativeSaturatedMessage} 据此把它归成 {@code native_saturated}：
     *       这是本机负载问题，不该扣源的健康分。</li>
     * </ol>
     *
     * <p>成功路径在任务内部 resolve；失败或超时由这里统一 reject（二选一，不重复回调）。
     */
    private void runSpider(PluginCall call, String op, long timeoutMs,
                           AtomicBoolean abandoned, boolean background, SpiderTask task) {
        final AtomicBoolean settled = new AtomicBoolean(false);
        final String label = "爬虫" + op;
        // PERF-0：排队/执行分段计时（纯观测）
        final long submittedAt = android.os.SystemClock.elapsedRealtime();
        final AtomicBoolean started = new AtomicBoolean(false);
        final long queueWaitCap = background ? BACKGROUND_QUEUE_WAIT_MS : MAX_QUEUE_WAIT_MS;

        final Runnable timeoutTask = () -> {
            if (settled.compareAndSet(false, true)) {
                if (abandoned != null) abandoned.set(true);
                Log.w(TAG, op + " timeout after " + timeoutMs + "ms, started=" + started.get()
                        + ", waited=" + (android.os.SystemClock.elapsedRealtime() - submittedAt) + "ms");
                call.reject(label + "超时（" + (timeoutMs / 1000) + " 秒），请重试或更换源");
            }
        };

        // P1-3：优先级队列无界，AbortPolicy 只在池关闭时触发，所以饱和判定必须自己做。
        // 这里在提交前拦截，而不是等任务排到队首才发现"太晚了"——省下一次无用的排队。
        final int queueDepth = spiderQueue.size();
        final int cap = background ? BACKGROUND_QUEUE_CAP : FOREGROUND_QUEUE_CAP;
        if (queueDepth >= cap) {
            if (settled.compareAndSet(false, true)) {
                Log.w(TAG, op + " refused at submit (background=" + background
                        + ", queued=" + queueDepth + "/" + cap + ")");
                call.reject(background
                        ? label + "排队已满（本机并发上限），跳过本轮"
                        : label + "繁忙（线程池满），请稍后重试");
            }
            return;
        }

        // E2：提交时只挂兜底表（防永不执行/线程挂死）；执行表在任务真正开始时重挂
        watchdog.postDelayed(timeoutTask, timeoutMs + queueWaitCap);
        try {
            spiderExecutor.execute(new PrioritizedSpiderTask(() -> {
                started.set(true);
                final long startedAt = android.os.SystemClock.elapsedRealtime();
                if (settled.get()) return;
                if (startedAt - submittedAt > queueWaitCap) {
                    if (settled.compareAndSet(false, true)) {
                        watchdog.removeCallbacks(timeoutTask);
                        Log.w(TAG, op + " queue wait " + (startedAt - submittedAt) + "ms exceeds cap, skip");
                        call.reject(label + "排队超时，请重试");
                    }
                    return;
                }
                watchdog.removeCallbacks(timeoutTask);
                watchdog.postDelayed(timeoutTask, timeoutMs);
                // 爬虫内壳子系（AppTT 等）会同步请求 127.0.0.1:9978，执行前确保本地代理活着
                SpiderProxyServer.ensureAlive();
                try {
                    task.run();
                    if (settled.compareAndSet(false, true)) {
                        watchdog.removeCallbacks(timeoutTask);
                    }
                } catch (Throwable e) {
                    // P0-1：过去这类异常只变成一句"爬虫失败: xxx"给用户，构件级故障
                    // （LinkageError 等）留在原地——进程活着、哨兵被清、下次启动查不到现场，
                    // 于是坏 jar 永远隔离不掉。这里按当前线程的在途现场归因。
                    SpiderExitLedger.noteJavaExitIfInFlight(e, false, getContext());
                    if (settled.compareAndSet(false, true)) {
                        watchdog.removeCallbacks(timeoutTask);
                        Log.w(TAG, op + " failed", e);
                        call.reject(label + "失败: " + describeFailure(e));
                    }
                } finally {
                    SpiderExitLedger.exit();
                    // PERF-0：queue=排队等待 exec=实际执行；E1 后 active 应能到 8、queue≈0
                    long perfNow = android.os.SystemClock.elapsedRealtime();
                    Log.i(TAG, op + " queue=" + (startedAt - submittedAt) + "ms exec=" + (perfNow - startedAt)
                            + "ms pool=" + spiderExecutor.getPoolSize() + " active=" + spiderExecutor.getActiveCount()
                            + " queued=" + spiderExecutor.getQueue().size());
                }
            }, background));
        } catch (java.util.concurrent.RejectedExecutionException rex) {
            // 优先级队列无界，正常饱和已在提交前拦掉；走到这里只剩池已关闭这一种可能
            if (settled.compareAndSet(false, true)) {
                watchdog.removeCallbacks(timeoutTask);
                Log.w(TAG, op + " rejected (pool shut down)", rex);
                call.reject(label + "繁忙（线程池满），请稍后重试");
            }
        }
    }

    /**
     * 把反射/爬虫异常转成可读原因。
     *
     * 反射调用的异常一律包成 `InvocationTargetException`，而它的 `getMessage()` 是 null，
     * 直接拼接会让用户只看到「爬虫调用失败: null」——完全无法判断是源坏了还是 App 不支持。
     * 这里剥掉包装层，给出「类名: 消息」，并对常见形态（缺方法/缺类/ABI 不符）给出定论。
     */
    private static String describeFailure(Throwable e) {
        Throwable cause = e;
        while ((cause instanceof java.lang.reflect.InvocationTargetException
                || cause instanceof ExceptionInInitializerError)
                && cause.getCause() != null) {
            cause = cause.getCause();
        }
        String message = cause.getMessage();
        String type = cause.getClass().getSimpleName();
        if (cause instanceof UnsatisfiedLinkError) {
            // 预检抛出的文案已经说明架构不符；原生加载失败时补一句设备提示
            String detail = message == null ? "" : message;
            if (detail.contains("主架构") || detail.contains("模拟器")) return detail;
            return "该源依赖的原生库无法在当前设备加载（多为 ARM 专有源，模拟器不可用）：" + detail;
        }
        if (cause instanceof NoSuchMethodError) {
            return "爬虫调用了未实现的框架方法（" + message + "），App 版本偏旧";
        }
        if (cause instanceof NoClassDefFoundError || cause instanceof ClassNotFoundException) {
            return "爬虫类缺失（" + message + "），源配置与 jar 不匹配";
        }
        if (cause instanceof OutOfMemoryError) {
            return "内存不足，jar 过大";
        }
        if (message == null || message.isEmpty()) {
            // 至少给类型名，避免用户只看到 null
            StackTraceElement[] stack = cause.getStackTrace();
            String site = stack.length > 0 ? " @ " + stack[0].getClassName() : "";
            return type + site;
        }
        return type + ": " + message;
    }

    /** 已加载实例：handle → 实例上下文 */
    private final Map<String, LoadedSpider> loaded = new ConcurrentHashMap<>();
    /** jar 地址 → 已下载的 jar 文件，避免重复下载 */
    private final Map<String, File> jarCache = new ConcurrentHashMap<>();
    /** jar 文件 → dex 输出目录，避免重复解包 */
    private final Map<String, File> dexCache = new ConcurrentHashMap<>();
    /**
     * F2：jar 文件名 → 下载互斥锁。
     *
     * 多个源常共用同一个 jar（实测一份 fan.txt 被大量源引用），而 `downloadJar` 的临时文件
     * 路径只由 jar 名决定（`<name>.tmp`）。并发下载同一个 URL 会互踩：真机抓到同一 URL 出现
     * 两次 `downloaded jar`，并伴随 `.jar.tmp` 的 ENOENT；交错写入还可能把半截内容
     * rename 成正式 jar 长期缓存。锁按 jar 名加，不同 jar 仍然并行。
     */
    private final Map<String, Object> jarLocks = new ConcurrentHashMap<>();
    /** P0-5: jar 文件 → DexClassLoader 池，复用避免重复加载 */
    private final Map<String, dalvik.system.DexClassLoader> loaderCache = new ConcurrentHashMap<>();
    private int handleSeq = 0;

    /**
     * 本地代理当前归属的爬虫句柄：JS 侧在调用 playerContent 前设置，
     * 9978 代理请求优先路由给该爬虫；避免其它爬虫（如移动•4K）劫持不属于自己的 do。
     * 置空表示无归属，回退到遍历全部已加载爬虫。
     */
    private static volatile String currentOwner = null;

    /**
     * Guard jar 初始化锁：按 jar 文件名加锁。
     *
     * 饭太硬 spider.jar 是 guard 加固类型，多个爬虫源（csp_BiliGuard / csp_AppSxGuard /
     * csp_DouDouGuard 等）共用同一个 jar。JS 侧在导入订阅后会并发 load 所有源，
     * 多个线程同时进入 loadSpider → Init.init() → DexNative.<clinit>()。
     *
     * DexNative 的静态初始化块从 jar assets 提取 ftyguard_v8.so 到 cache/.fty<random>
     * 临时文件再 System.load。并发时第一个线程可能还没写完文件，其他线程的 System.load
     * 就找不到文件 → UnsatisfiedLinkError。虽然 Java <clinit> 理论上只执行一次，但
     * ART 在 <clinit> 抛 Error 后会重试，导致行为不确定：有的线程成功有的失败。
     *
     * 这里用 per-jar-file 的锁保证 Init.init() 串行执行，加上已初始化标记避免重复调用。
     */
    private final Map<String, Object> guardInitLocks = new ConcurrentHashMap<>();
    /** jar 文件名 → 是否已成功完成 guard 初始化 */
    private final Map<String, Boolean> guardInitDone = new ConcurrentHashMap<>();

    /**
     * F1：同一 jar 文件 → 加载串行锁。
     *
     * 多个源共用同一 jar 时，JS 侧会在订阅导入后并发 load；此前只有 guardInitLocks
     * 串行化了 Init.init() 这一步，而真机 tombstone（文件 B 两例同签名 SIGSEGV）显示崩溃
     * 发生在更宽的原生初始化窗口（DexClassLoader → 类实例化 → 构造 → init），且两次
     * 同 jar 加载仅相隔 24ms。这里把「从 ABI 预检到 LoadedSpider 产出」整段按 jar 串行，
     * 纯 Java jar 不受额外影响（它们通常不共享、且无原生状态）。
     */
    private final Map<String, java.util.concurrent.locks.ReentrantLock> jarNativeLocks = new ConcurrentHashMap<>();
    /**
     * F1：带原生库的 jar 全局并发闸门（≤2）。
     *
     * 同 jar 的并发由 jarNativeLocks 消除；跨 jar 的并发仍可能同时压满 ART/JIT 与 guard
     * 原生栈。冷启动预热会一次性拉起十几个不同 jar，闸门把它们削到 2 个并发，避开崩溃窗口。
     */
    private final java.util.concurrent.Semaphore nativeAbiGate = new java.util.concurrent.Semaphore(2);
    private static final long NATIVE_GATE_ACQUIRE_TIMEOUT_MS = 60_000;

    /**
     * TVBox 爬虫类名解析：订阅里的 `api` 形如 `csp_XBPQ` / `py_cctv_full`，
     * jar 内的实际类是 `com.github.catvod.spider.XBPQ`（去掉 `csp_`/`py_` 前缀）。
     * 少数 jar 直接放同名类（`csp_XBPQ` 本身），两种都尝试。
     */
    private static String resolveSpiderClassName(String api, ClassLoader loader, File jarFile) throws ClassNotFoundException {
        String stripped = api.replaceFirst("^(csp|py)_", "");
        String[] candidates = {
                SPIDER_PACKAGE + stripped,
                SPIDER_PACKAGE + api,
                api,
        };
        ClassNotFoundException last = null;
        for (String candidate : candidates) {
            try {
                loader.loadClass(candidate);
                return candidate;
            } catch (ClassNotFoundException e) {
                last = e;
            }
        }
        // 自愈：订阅 api 与 jar 内类名不匹配（如 csp_XPathGuard 但 jar 里是别的名字）。
        // jar 内若唯一一个可加载的 Spider 实现，改用它；多个/零个则保留原错误，不臆测。
        String healed = findSoleSpiderClassName(jarFile, loader);
        if (healed != null) {
            Log.w(TAG, "spider class self-heal: api=" + api + " -> " + healed + " (" + jarFile.getName() + ")");
            return healed;
        }
        throw last != null ? last : new ClassNotFoundException(api);
    }

    /**
     * 配置/jar 类名不匹配自愈：扫描 dex 字符串池里 com.github.catvod.spider 下的顶层类
     * 描述符（`Lcom/github/catvod/spider/XXX;`），逐个 loadClass 校验为可实例化的 Spider
     * 实现。唯一一个 → 返回它；零个或多个 → 返回 null（保留原 ClassNotFound）。
     *
     * TVBox jar 是 dex 格式（classes.dex），没有 .class zip 条目，故按字节扫描字符串池，
     * 与 isGuardJar 的 dex 特征扫描同源。guard jar 的真实爬虫类加密在 .guard 内，
     * 明文 dex 扫不到 → 自然返回 null，不受影响。
     */
    private static String findSoleSpiderClassName(File jarFile, ClassLoader loader) {
        java.util.LinkedHashSet<String> candidates = new java.util.LinkedHashSet<>();
        byte[] marker = "Lcom/github/catvod/spider/".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
        try (java.util.zip.ZipFile zip = new java.util.zip.ZipFile(jarFile)) {
            java.util.Enumeration<? extends java.util.zip.ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                java.util.zip.ZipEntry entry = entries.nextElement();
                if (entry.isDirectory() || !entry.getName().endsWith(".dex")) continue;
                byte[] dex;
                try (InputStream in = zip.getInputStream(entry)) {
                    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[65536];
                    int read;
                    while ((read = in.read(buf)) > 0) out.write(buf, 0, read);
                    dex = out.toByteArray();
                }
                int from = 0;
                while (true) {
                    int idx = indexOf(dex, marker, from);
                    if (idx < 0) break;
                    int start = idx + marker.length;
                    int end = start;
                    while (end < dex.length && dex[end] != ';' && end - start < 200) end++;
                    if (end < dex.length && dex[end] == ';') {
                        String simple = new String(dex, start, end - start, java.nio.charset.StandardCharsets.US_ASCII);
                        // 顶层类：不含 $（内部类）、不含 /（子包）、非空、排除宿主注入辅助类 Init
                        if (!simple.isEmpty() && simple.indexOf('$') < 0 && simple.indexOf('/') < 0
                                && !simple.equals("Init")) {
                            candidates.add(SPIDER_PACKAGE + simple);
                        }
                    }
                    from = end + 1;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "spider class scan failed: " + jarFile.getName() + " -> " + e.getMessage());
            return null;
        }
        String sole = null;
        for (String className : candidates) {
            try {
                Class<?> clazz = loader.loadClass(className);
                if (!Spider.class.isAssignableFrom(clazz)) continue;
                if (clazz.isInterface() || java.lang.reflect.Modifier.isAbstract(clazz.getModifiers())) continue;
                if (sole != null) {
                    Log.w(TAG, "spider self-heal skipped: multiple Spider impls in " + jarFile.getName());
                    return null;
                }
                sole = className;
            } catch (Throwable t) {
                // 加载失败（类未定义/触发 native 异常）忽略，继续看下一个候选
            }
        }
        return sole;
    }

    private static class LoadedSpider {
        final Spider spider;
        final String api;
        final File dexDir;
        final String jarMd5;
        /** F4：该 jar 是否带原生库（native 承载 jar 的预热需在前端错峰） */
        final boolean nativeBearing;
        /**
         * F1：同实例串行锁。看门狗超时只放弃 JS 侧回执，原生任务继续跑（僵尸），
         * 此时重试/再次搜索会并发重入同一 Spider 实例——TVBox 爬虫不保证线程安全，
         * guard jar 内部还有 native 状态，并发进入是偶发 SIGSEGV 的头号嫌疑。
         */
        final java.util.concurrent.locks.ReentrantLock invokeLock =
                new java.util.concurrent.locks.ReentrantLock();

        LoadedSpider(Spider spider, String api, File dexDir, String jarMd5, boolean nativeBearing) {
            this.spider = spider;
            this.api = api;
            this.dexDir = dexDir;
            this.jarMd5 = jarMd5;
            this.nativeBearing = nativeBearing;
        }
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        call.resolve(ret);
    }

    /**
     * 设置详细日志开关（可通过前端调用）
     */
    @PluginMethod
    public void setDebugLog(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", true);
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        store.setEnabled(enabled);
        
        JSObject ret = new JSObject();
        ret.put("enabled", store.isEnabled());
        call.resolve(ret);
    }

    /**
     * 获取当前详细日志开关状态及文件统计
     */
    @PluginMethod
    public void getDebugLogStatus(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        JSObject ret = new JSObject();
        if (store == null) {
            ret.put("enabled", false);
            ret.put("fileCount", 0);
            ret.put("totalBytes", 0);
            ret.put("retentionDays", 0);
            call.resolve(ret);
            return;
        }
        ret.put("enabled", store.isEnabled());
        File[] files = store.listFiles();
        ret.put("fileCount", files.length);
        ret.put("totalBytes", store.totalBytes());
        ret.put("retentionDays", SpiderLogStore.RETENTION_DAYS);
        call.resolve(ret);
    }

    /**
     * 手动清理过期日志（可通过前端调用）
     */
    @PluginMethod
    public void cleanLogs(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        
        SpiderLogStore.CleanResult result = store.cleanOldLogs();
        
        JSObject ret = new JSObject();
        ret.put("cleanedCount", result.cleanedCount);
        ret.put("freedBytes", result.freedBytes);
        call.resolve(ret);
    }

    /**
     * 列出所有日志文件
     */
    @PluginMethod
    public void listLogFiles(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        JSObject ret = new JSObject();
        if (store == null) {
            ret.put("files", new JSArray());
            call.resolve(ret);
            return;
        }
        File[] files = store.listFiles();
        JSArray arr = new JSArray();
        for (File f : files) {
            JSObject obj = new JSObject();
            obj.put("name", f.getName());
            obj.put("size", f.length());
            obj.put("mtime", f.lastModified());
            arr.put(obj);
        }
        ret.put("files", arr);
        call.resolve(ret);
    }

    /**
     * 导出日志：按 scope 合并到单文件，返回 FileProvider URI。
     * scope：all（默认）/ crash / today / recent1h
     */
    @PluginMethod
    public void exportLogs(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("No context available");
            return;
        }
        String scope = call.getString("scope", "all");
        try {
            File exported = store.exportMerged(scope);
            String authority = ctx.getPackageName() + ".fileprovider";
            android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(ctx, authority, exported);
            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            ret.put("path", exported.getAbsolutePath());
            ret.put("size", exported.length());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Export failed: " + e.getMessage());
        }
    }

    /**
     * 增量读取日志文件尾部。
     * 参数：file（可选，文件名）、offset（可选，字节偏移）、maxBytes（可选，默认 256KB）
     */
    @PluginMethod
    public void readLogTail(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        String fileName = call.getString("file", null);
        // getLong 只认 org.json Long，JS 数字是 Integer，会让增量游标静默退回 0（见 ExoPlayerPlugin P0-7）
        long offset = call.getData().optLong("offset", 0L);
        int maxBytes = call.getInt("maxBytes", 256 * 1024);
        try {
            SpiderLogStore.TailResult r = store.readTail(fileName, offset, maxBytes);
            JSObject ret = new JSObject();
            ret.put("file", r.file);
            ret.put("size", r.size);
            ret.put("offset", r.offset);
            ret.put("text", r.text);
            ret.put("reset", r.reset);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Read log tail failed: " + e.getMessage());
        }
    }

    /**
     * 全量读取日志文件（.gz 解压），按 maxBytes 字符分块。
     * 参数：file（可选）、offset（字符偏移）、maxBytes（可选，默认 256K 字符）
     */
    @PluginMethod
    public void readLogRange(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        String fileName = call.getString("file", null);
        // getLong 只认 org.json Long，JS 数字是 Integer，会让增量游标静默退回 0（见 ExoPlayerPlugin P0-7）
        long offset = call.getData().optLong("offset", 0L);
        int maxBytes = call.getInt("maxBytes", 256 * 1024);
        try {
            SpiderLogStore.RangeResult r = store.readRange(fileName, offset, maxBytes);
            JSObject ret = new JSObject();
            ret.put("file", r.file);
            ret.put("size", r.size);
            ret.put("offset", r.offset);
            ret.put("byteOffset", r.byteOffset);
            ret.put("text", r.text);
            ret.put("eof", r.eof);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Read log range failed: " + e.getMessage());
        }
    }

    /**
     * 清空全部日志文件（查看页"清空"按钮用）
     */
    @PluginMethod
    public void clearAllLogs(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        store.clearAll();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /**
     * 批量写入 JS 侧日志。
     * 参数：entries（数组，每条 {level, tag, message, ts}）、source（可选，如 "JS"）
     */
    @PluginMethod
    public void appendLogs(PluginCall call) {
        SpiderLogStore store = SpiderLogStore.get();
        if (store == null) {
            call.reject("Log store not initialized");
            return;
        }
        JSArray entriesArr = call.getArray("entries", new JSArray());
        String source = call.getString("source", "JS");
        try {
            List<Map<String, Object>> entries = new ArrayList<>();
            for (int i = 0; i < entriesArr.length(); i++) {
                Object item = entriesArr.get(i);
                // 桥反序列化交给插件的是 org.json.JSONObject（JSObject 只是它的子类）：
                // 此前只认 JSObject，整批 JS 日志被静默丢弃（written 恒 0，两天日志里
                // 一条 JS 行都没有）。
                if (!(item instanceof JSONObject)) continue;
                JSONObject e = (JSONObject) item;
                Map<String, Object> m = new HashMap<>();
                m.put("level", e.optString("level", "D"));
                m.put("tag", e.optString("tag", "app"));
                m.put("message", e.optString("message", ""));
                m.put("ts", e.optLong("ts", 0));
                entries.add(m);
            }
            store.appendBatch(entries, source);
            JSObject ret = new JSObject();
            ret.put("written", entries.size());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Append logs failed: " + e.getMessage());
        }
    }

    /**
     * 崩溃/退出事件列表（崩溃 tab 卡片，轻量不带全文）
     */
    @PluginMethod
    public void getCrashEvents(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("No context available");
            return;
        }
        try {
            List<CrashEventsCollector.Event> events = CrashEventsCollector.collect(ctx);
            JSArray arr = new JSArray();
            for (CrashEventsCollector.Event e : events) {
                JSObject o = new JSObject();
                o.put("id", e.id);
                o.put("kind", e.kind);
                o.put("ts", e.ts);
                o.put("source", e.source);
                o.put("title", e.title);
                o.put("detail", e.detail);
                arr.put(o);
            }
            JSObject ret = new JSObject();
            ret.put("events", arr);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Get crash events failed: " + e.getMessage());
        }
    }

    /**
     * 单个崩溃事件全文（详情抽屉）。参数：id
     */
    @PluginMethod
    public void getCrashDetail(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("No context available");
            return;
        }
        String id = call.getString("id", "");
        try {
            CrashEventsCollector.Event e = CrashEventsCollector.findDetail(ctx, id);
            if (e == null) {
                call.reject("Event not found: " + id);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("id", e.id);
            ret.put("kind", e.kind);
            ret.put("ts", e.ts);
            ret.put("source", e.source);
            ret.put("title", e.title);
            ret.put("text", e.fullText());
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("Get crash detail failed: " + ex.getMessage());
        }
    }

    /**
     * 单事件取证导出：事件全文 + ±windowMinutes 日志上下文，合成一个分享文件。
     * 参数：id、windowMinutes（可选，默认 5）
     */
    @PluginMethod
    public void exportCrashEvent(PluginCall call) {
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("No context available");
            return;
        }
        String id = call.getString("id", "");
        int windowMinutes = call.getInt("windowMinutes", 5);
        try {
            File exported = CrashEventsCollector.export(ctx, id, windowMinutes);
            String authority = ctx.getPackageName() + ".fileprovider";
            android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(ctx, authority, exported);
            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            ret.put("path", exported.getAbsolutePath());
            ret.put("size", exported.length());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Export crash event failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void load(PluginCall call) {
        String jarUrl = call.getString("jarUrl");
        String api = call.getString("api");
        String initExt = call.getString("initExt", "");
        String userAgent = call.getString("userAgent", null);

        if (jarUrl == null || jarUrl.isEmpty()) {
            call.reject("jarUrl is required");
            return;
        }
        if (api == null || api.isEmpty()) {
            call.reject("api is required");
            return;
        }

        // F4：JS 侧可能已通过 raceNative 超时/取消放弃本调用（原生看门狗兜底回执），
        // 任务照常完成并登记句柄 → 该句柄永远不会被 unload，实例与 jar 状态滞留。
        // 用 abandoned 标记在收尾时丢弃；更常见的 JS 侧迟到回执由前端 unload 兜底。
        final AtomicBoolean abandoned = new AtomicBoolean(false);
        runSpider(call, "加载", LOAD_TIMEOUT_MS, abandoned, isBackgroundOrigin(call), () -> {
            // 首次加载爬虫时拉起 127.0.0.1:9978 本地代理：壳子系爬虫（AppTT 等）在
            // playerContent 内部会同步请求它换直链，晚了就会 ECONNREFUSED 降级
            SpiderProxyServer.start(this::routeProxy);
            LoadedSpider result = loadSpider(getContext(), jarUrl, api, initExt, userAgent);
            String handle = "sp-" + (++handleSeq);
            loaded.put(handle, result);
            if (abandoned.get()) {
                loaded.remove(handle);
                Log.w(TAG, "orphan handle discarded (JS 侧已放弃本次加载): " + handle + " api=" + api);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("handle", handle);
            // F4：告知 JS 侧该源是否带原生库（native 承载 jar 的预热需错峰，见 libraryService）
            ret.put("native", result.nativeBearing);
            call.resolve(ret);
        });
    }

    /**
     * 设置本地代理当前归属的爬虫句柄（方向3：owner 机制）。
     * JS 侧在调用 playerContent 前设置，使后续 9978 代理请求优先路由给该爬虫。
     */
    @PluginMethod
    public void setCurrentOwner(PluginCall call) {
        String handle = call.getString("handle");
        if (handle == null || handle.isEmpty()) {
            currentOwner = null;
            Log.i(TAG, "proxy owner cleared");
        } else if (!loaded.containsKey(handle)) {
            call.reject("spider instance not found: " + handle);
            return;
        } else {
            currentOwner = handle;
            LoadedSpider target = loaded.get(handle);
            Log.i(TAG, "proxy owner set -> " + target.spider.getClass().getSimpleName() + " (" + handle + ")");
        }
        JSObject ret = new JSObject();
        ret.put("owner", currentOwner);
        call.resolve(ret);
    }

    /**
     * 9978 本地代理路由：优先 owner，其次遍历已加载爬虫调 proxy(params)。
     * 代理请求不带 handle，TVBox 原版也是全量遍历（多数爬虫对不认识的 do 立即返回 null）。
     * 方向3：先尝试 currentOwner，避免被其它爬虫（如移动•4K）劫持。
     * P0-2：do=m3u8 只尝试 owner，未认领则交还宿主 passThrough（避免被无关爬虫劫持）。
     */
    private Object[] routeProxy(Map<String, String> params) {
        String doParam = params.get("do");
        int proxyCapable = 0;
        
        // 方向3：优先尝试 currentOwner
        String owner = currentOwner;
        if (owner != null) {
            LoadedSpider target = loaded.get(owner);
            if (target != null) {
                Object[] result = tryProxy(target, params, doParam);
                if (result != null) return result;
                proxyCapable++;
            }
        }
        
        // P0-2：do=m3u8 只尝试 owner，未认领则交还宿主 passThrough 直取上游清单
        if ("m3u8".equals(doParam)) {
            Log.i(TAG, "proxy do=m3u8 not claimed by owner, defer to host passthrough");
            return null;
        }
        
        // 回退：遍历其他已加载爬虫
        for (Map.Entry<String, LoadedSpider> entry : loaded.entrySet()) {
            String handle = entry.getKey();
            if (handle.equals(owner)) continue; // 已尝试过
            LoadedSpider target = entry.getValue();
            Object[] result = tryProxy(target, params, doParam);
            if (result != null) {
                proxyCapable++;
                return result;
            }
            proxyCapable++;
        }
        Log.w(TAG, "proxy do=" + doParam + " -> no spider claimed it ("
                + loaded.size() + " loaded, " + proxyCapable + " with proxy)");
        return null;
    }
    
    /**
     * 尝试调用单个爬虫的 proxy 方法；返回非空表示认领，null 表示未认领或失败。
     */
    private Object[] tryProxy(LoadedSpider target, Map<String, String> params, String doParam) {
        try {
            Method method;
            try {
                method = target.spider.getClass().getMethod("proxy", Map.class);
            } catch (NoSuchMethodException e) {
                return null;
            }
            method.setAccessible(true);
            // F2：代理路径哨兵。播放期 ExoPlayer 哨兵在 prepare 成功即清除，爬虫 proxy()
            // 是当时唯一活跃的 jar 代码——此前 native 崩在这里不留任何归因（无哨兵、
            // 不计隔离、不进安全模式），坏 jar 永远隔离不掉。签名沿用 spider:jarMd5:api，
            // 首崩即隔离（与 load/invoke 同策略）。
            String token = null;
            try {
                JSONObject sentinelDetails = new JSONObject();
                sentinelDetails.put("jarMd5", target.jarMd5 != null ? target.jarMd5 : "");
                sentinelDetails.put("api", target.api);
                sentinelDetails.put("method", "proxy:" + doParam);
                token = CrashSentinel.begin("spider.proxy", sentinelDetails);
            } catch (Exception e) {
                Log.w(TAG, "failed to write proxy sentinel", e);
            }
            // P0-1：proxy 是"弹窗提示→加载 go 服务→退出"链上唯一不留现场的一段，登记在途构件现场
            // 现场里不带 url：do 参数里的链接常带 token，日志会被导出
            SpiderExitLedger.enter("spider.proxy:" + doParam, target.jarMd5, target.api, null);
            Object result;
            try {
                result = method.invoke(target.spider, params);
            } finally {
                CrashSentinel.end(token);
            }
            if (result instanceof Object[]) {
                Object[] arr = (Object[]) result;
                if (arr.length > 0 && arr[0] != null && String.valueOf(arr[0]).trim().length() > 0) {
                    Log.i(TAG, "proxy do=" + doParam + " -> " + target.spider.getClass().getSimpleName());
                    return arr;
                }
            } else if (result instanceof String && !((String) result).trim().isEmpty()) {
                Log.i(TAG, "proxy do=" + doParam + " -> " + target.spider.getClass().getSimpleName());
                return new Object[]{result, null};
            }
        } catch (Throwable ignored) {
            // 该爬虫 proxy 执行失败 → 试下一个
            // P0-1：吞归吞，现场要留下。构件级故障（LinkageError 等）在这里原地消失过，
            // 于是"每次 proxy 都抛同一个异常"的坏 jar 在归因链上完全隐身。
            SpiderExitLedger.noteJavaExitIfInFlight(ignored, true, getContext());
        }
        return null;
    }

    @PluginMethod
    public void invoke(PluginCall call) {
        String handle = call.getString("handle");
        String method = call.getString("method");
        JSArray args = call.getArray("args", new JSArray());
        JSObject arrayArgs = call.getObject("arrayArgs", null);

        LoadedSpider target = handle == null ? null : loaded.get(handle);
        if (target == null) {
            call.reject("spider instance not found");
            return;
        }

        // 参数转换较轻量，先在桥接线程做完，重活（爬虫执行）进线程池
        Object[] javaArgs = toJavaArgs(args, arrayArgs);
        runSpider(call, "调用", INVOKE_TIMEOUT_MS, null, isBackgroundOrigin(call), () -> {
            // P1-4：保护态也要在调用侧看一次。此前这张闸门只装在 load 上（REV-24/F2'），
            // 句柄一旦缓存好就再没人问过——于是 12-07 那种「同一 jar 的 NPE 风暴中途被冷却」
            // 拦不住任何后续调用：已经加载好的 7 个源各自把整条链路重跑一遍才拿到错。
            // 放在线程池里而不是桥接线程：spiderBlockReason 要读 SharedPreferences。
            String blockReason = CrashSentinel.spiderBlockReason(getContext(), target.jarMd5, target.api);
            if (blockReason != null) {
                throw new IllegalStateException(spiderBlockMessage(blockReason, target.jarMd5, target.api));
            }
            // F1：拿不到锁 = 上一次调用（可能已被看门狗放弃）还在跑，直接拒，
            // 让 JS 侧快速失败而不是并发重入。锁由在途任务结束时释放；
            // 若爬虫线程真挂死，该实例持续 busy——宁可对这一个源报错，也不并发重入。
            if (!target.invokeLock.tryLock()) {
                throw new IllegalStateException("源正忙（上一次调用仍在原生线程执行），请稍后重试");
            }
            // REV-24 / B2：哨兵包裹爬虫调用——native crash 时下次启动可检测到
            String token = null;
            try {
                JSONObject sentinelDetails = new JSONObject();
                sentinelDetails.put("jarMd5", target.jarMd5 != null ? target.jarMd5 : "");
                sentinelDetails.put("api", target.api);
                sentinelDetails.put("method", method);
                token = CrashSentinel.begin("spider.invoke", sentinelDetails);
            } catch (Exception e) {
                Log.w(TAG, "failed to write invoke sentinel", e);
            }
            // P0-1：invoke 的异常统一从 runSpider 边界归因，这里只提供构件现场
            SpiderExitLedger.enter("spider.invoke:" + method, target.jarMd5, target.api, null);
            try {
                String json = invokeSpider(target, method, javaArgs);
                CrashSentinel.end(token);
                JSObject ret = new JSObject();
                ret.put("json", json);
                ret.put("logs", new JSArray(Arrays.asList(targetLogs())));
                call.resolve(ret);
            } catch (Throwable t) {
                // P0-1：与 load 同口径——catch 得住的失败不留崩溃标记
                CrashSentinel.end(token);
                if (t instanceof Exception) throw (Exception) t;
                if (t instanceof Error) throw (Error) t;
                throw new IllegalStateException(t);
            } finally {
                target.invokeLock.unlock();
            }
        });
    }

    @PluginMethod
    public void proxy(PluginCall call) {
        String handle = call.getString("handle");
        String url = call.getString("url");

        LoadedSpider target = handle == null ? null : loaded.get(handle);
        if (target == null) {
            call.reject("spider instance not found");
            return;
        }

        runSpider(call, "代理", PROXY_TIMEOUT_MS, null, isBackgroundOrigin(call), () -> {
            Object[] result = callProxy(target, url);
            JSObject ret = new JSObject();
            ret.put("url", result.length > 0 && result[0] != null ? String.valueOf(result[0]) : null);
            Map<String, String> headers = new HashMap<>();
            if (result.length > 1 && result[1] instanceof Map) {
                //noinspection unchecked
                headers.putAll((Map<String, String>) result[1]);
            }
            JSObject headerObj = new JSObject();
            for (Map.Entry<String, String> entry : headers.entrySet()) {
                headerObj.put(entry.getKey(), entry.getValue());
            }
            ret.put("headers", headerObj);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void unload(PluginCall call) {
        String handle = call.getString("handle");
        LoadedSpider target = handle == null ? null : loaded.remove(handle);
        // 方向3：卸载时清除 owner，避免悬空引用
        if (handle != null && handle.equals(currentOwner)) {
            currentOwner = null;
            Log.i(TAG, "proxy owner cleared (unloaded)");
        }
        JSObject ret = new JSObject();
        ret.put("released", target != null);
        call.resolve(ret);
    }

    /**
     * P0-1：拦截原因 → 异常文案。
     *
     * <p JS 侧按关键字分类（`quarantined` / `cooling down`，见
     * {@code src/shared/sourceFailure.ts#classifySourceFailure}），改这里的措辞要同步改那边，
     * 否则冷却会被归成「源侧执行异常」这类可重试错误，自动换源链也跟着判错。
     */
    private static String spiderBlockMessage(String blockReason, String jarMd5, String api) {
        if ("cooldown".equals(blockReason)) {
            // P1-4：冷却有两种成因（崩溃现场在途 / 同一构件连续同类异常），这句话不再替它
            // 声称是哪一种——真凭据在退出台账那一行（exitReason + responseTier），
            // 在这里写死"suspicious crash"会把一次 NPE 风暴说成崩溃。
            return "spider cooling down (auto-release in "
                    + (CrashResponse.SPIDER_COOLDOWN_MS / 60000L) + "min): spider:" + jarMd5 + ":" + api;
        }
        if ("jar-quarantined".equals(blockReason)) {
            // 明确说整 jar：这条 api 自己可能从没崩过，只报 api 级签名会把用户引向错的源
            return "spider quarantined (crash, whole jar): spider:" + jarMd5 + ":*";
        }
        return "spider quarantined (crash): spider:" + jarMd5 + ":" + api;
    }

    /** REV-24：查询当前隔离名单（供前端健康管理页展示） */
    @PluginMethod
    public void getQuarantined(PluginCall call) {
        List<String> list = CrashSentinel.getQuarantined(getContext());
        JSObject ret = new JSObject();
        JSArray arr = new JSArray();
        for (String sig : list) {
            arr.put(sig);
        }
        ret.put("items", arr);
        // P0-1：冷却档不进隔离名单，健康中心必须另列——否则用户看到的是「源打不开，但名单是空的」，
        // 而唯一的排查入口正是这份名单（入口不能被它要解释的问题挡住）。
        JSArray cooldowns = new JSArray();
        JSONObject snapshot = CrashSentinel.cooldownSnapshot(getContext());
        java.util.Iterator<String> keys = snapshot.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSObject item = new JSObject();
            item.put("signature", key);
            item.put("remainMs", snapshot.optLong(key, 0L));
            cooldowns.put(item);
        }
        ret.put("cooldowns", cooldowns);
        call.resolve(ret);
    }

    /**
     * P0-1：把退出现场读数交给 JS——本轮内存台账 + 上次启动写回的 AEI / tombstone 证据。
     *
     * <p>诚实交代覆盖面：原生信号（SIGSEGV/SIGABRT）能直接杀死进程，那一半当场来不及记录，
     * JS 在"退出之前"拉不到；能实时拉走的是被 catch 住的那一半（构件级 LinkageError、
     * proxy 里被吞掉的异常——过去这部分在日志里完全隐身）。上一条进程的死因由启动归因写回台账，
     * 所以恢复入口读到的仍是"这次为什么被拦"。
     */
    @PluginMethod
    public void getRecentExits(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("items", SpiderExitLedger.snapshot(getContext()));
        call.resolve(ret);
    }

    /** REV-24：手动解除某个签名的隔离（供前端健康管理页操作） */
    @PluginMethod
    public void unquarantine(PluginCall call) {
        String signature = call.getString("signature");
        if (signature == null || signature.isEmpty()) {
            call.reject("signature is required");
            return;
        }
        CrashSentinel.unquarantine(getContext(), signature);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** REV-24 P2：查询安全模式状态 */
    @PluginMethod
    public void getSafeMode(PluginCall call) {
        boolean active = MainApplication.isSafeMode(getContext());
        JSObject ret = new JSObject();
        ret.put("active", active);
        call.resolve(ret);
    }

    /** REV-24 P2：手动退出安全模式 */
    @PluginMethod
    public void exitSafeMode(PluginCall call) {
        MainApplication.exitSafeMode(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /**
     * F4：查询预热熔断状态。
     *
     * 当原生崩溃签名在 24h 内复发 ≥2 次（{@link CrashNative#isPrewarmThrottled}），
     * 前端批量预热应降级：延后 / 串行 native 承载 jar，避开冷启动 native 初始化风暴。
     */
    @PluginMethod
    public void getPrewarmState(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("throttled", CrashNative.isPrewarmThrottled(getContext()));
        ret.put("safeMode", MainApplication.isSafeMode(getContext()));
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        watchdog.removeCallbacksAndMessages(null);
        spiderExecutor.shutdownNow();
        SpiderProxyServer.stop();
        loaded.clear();
        jarCache.clear();
        dexCache.clear();
        guardInitLocks.clear();
        guardInitDone.clear();
        currentOwner = null;
    }

    /* ---------------- 内部 ---------------- */

    private String[] targetLogs() {
        return SpiderDebug.drain();
    }

    /**
     * JS 数组 → Java 反射参数（保持位置参数顺序）。
     * `arrayArgs` 的键是参数下标：List 形参（如 detailContent 的 ids）必须走这里，
     * 因为 Capacitor 桥接会把嵌套数组展平成字符串。
     */
    private static Object[] toJavaArgs(JSArray args, JSObject arrayArgs) {
        List<Object> out = new ArrayList<>();
        try {
            for (int i = 0; i < args.length(); i++) {
                // 显式数组参数优先
                if (arrayArgs != null && arrayArgs.has(String.valueOf(i))) {
                    out.add(toJavaListFromJson(arrayArgs.getJSONArray(String.valueOf(i))));
                    continue;
                }
                Object value = args.get(i);
                if (value == null) {
                    out.add("");
                } else if (value instanceof JSObject) {
                    // 对象参数（如 categoryContent 的 HashMap）转成 Java Map
                    out.add(toJavaMap((JSObject) value));
                } else if (value instanceof org.json.JSONObject) {
                    // 桥接层可能给的是原生 JSONObject
                    out.add(toJavaMapFromJson((org.json.JSONObject) value));
                } else if (value instanceof JSArray) {
                    // 数组参数（如 detailContent 的 ids / playerContent 的 vipFlags）转成 Java List
                    out.add(toJavaList((JSArray) value));
                } else if (value instanceof org.json.JSONArray) {
                    out.add(toJavaListFromJson((org.json.JSONArray) value));
                } else if (value instanceof String && ((String) value).startsWith("[") && ((String) value).endsWith("]")) {
                    // 防御：序列化后的 JSON 数组字符串也转成 List
                    out.add(parseJsonArrayString((String) value));
                } else if (value instanceof Boolean) {
                    out.add(value);
                } else if (value instanceof Integer || value instanceof Long || value instanceof Double) {
                    out.add(value);
                } else {
                    out.add(String.valueOf(value));
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "args convert failed", e);
        }
        return out.toArray();
    }

    private static Map<String, String> toJavaMapFromJson(org.json.JSONObject obj) {
        Map<String, String> map = new HashMap<>();
        try {
            java.util.Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object value = obj.get(key);
                map.put(key, value == null ? "" : String.valueOf(value));
            }
        } catch (Exception e) {
            Log.w(TAG, "map convert failed", e);
        }
        return map;
    }

    private static List<String> toJavaListFromJson(org.json.JSONArray arr) {
        List<String> list = new ArrayList<>();
        try {
            for (int i = 0; i < arr.length(); i++) {
                Object value = arr.get(i);
                list.add(value == null ? "" : String.valueOf(value));
            }
        } catch (Exception e) {
            Log.w(TAG, "list convert failed", e);
        }
        return list;
    }

    private static Map<String, String> toJavaMap(JSObject obj) {
        Map<String, String> map = new HashMap<>();
        try {
            // JSObject.keys() 返回 Iterator，直接遍历
            java.util.Iterator<String> keys = obj.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                Object value = obj.get(key);
                map.put(key, value == null ? "" : String.valueOf(value));
            }
        } catch (Exception e) {
            Log.w(TAG, "map convert failed", e);
        }
        return map;
    }

    private static List<String> parseJsonArrayString(String raw) {
        List<String> list = new ArrayList<>();
        try {
            org.json.JSONArray arr = new org.json.JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                Object value = arr.get(i);
                list.add(value == null ? "" : String.valueOf(value));
            }
        } catch (Exception e) {
            Log.w(TAG, "json array parse failed", e);
            list.add(raw);
        }
        return list;
    }

    private static List<String> toJavaList(JSArray arr) {
        List<String> list = new ArrayList<>();
        try {
            for (int i = 0; i < arr.length(); i++) {
                Object value = arr.get(i);
                list.add(value == null ? "" : String.valueOf(value));
            }
        } catch (Exception e) {
            Log.w(TAG, "list convert failed", e);
        }
        return list;
    }

    /**
     * 加载前 ABI 预检：jar 里带 native 库但当前设备架构跑不了时，直接拒绝加载。
     *
     * 为什么必须在加载前做：ftyguard 系 jar 的 `DexNative.getSpider` 是 JNI 实现，
     * 它在 `.so` 加载失败 / ClassLoader 为空时会触发 `JNI DETECTED ERROR` →
     * `SIGABRT`，**整个进程崩溃**（Java 的 try/catch 完全无效）。实测 MuMu（x86_64）
     * 上导入饭太硬后，后台预热直接让 App 闪退。
     *
     * 判定：扫 jar 的 `lib/<abi>/` 与 `assets/*.so`，读 ELF 头取 e_machine；
     * 与 `Build.SUPPORTED_ABIS` 一个都不匹配就抛 `UnsatisfiedLinkError`
     * （由 `describeFailure` 转成「该源依赖 ARM 原生库」的明确文案）。
     */
    private static void assertNativeAbiSupported(File jarFile, java.util.Set<String> jarAbis,
                                                 boolean abiScanOk) throws UnsatisfiedLinkError {
        if (!abiScanOk) {
            // 解析失败不阻断（纯 Java jar 是常态），交给后续加载路径
            Log.w(TAG, "jar abi precheck skipped: scan failed");
            return;
        }
        Log.i(TAG, "jar abi precheck: " + jarFile.getName() + " -> " + jarAbis
                + " device=" + java.util.Arrays.toString(android.os.Build.SUPPORTED_ABIS));
        if (jarAbis.isEmpty()) return;

        // 用**主 ABI**（第一个）判断，而不是 SUPPORTED_ABIS 全集：
        // MuMu 等模拟器带 ARM 转译层，SUPPORTED_ABIS 里会列出 arm64-v8a，
        // 但 ARM .so 在转译下跑 ftyguard 这类反调试/反模拟器 native 代码会直接
        // SIGABRT（实测 JNI DETECTED ERROR → 进程崩溃，catch 不住）。
        String primaryAbi = android.os.Build.SUPPORTED_ABIS.length > 0
                ? android.os.Build.SUPPORTED_ABIS[0]
                : "";
        boolean primaryMatches = primaryAbi.length() > 0 && jarAbis.contains(primaryAbi);
        if (primaryMatches) return;
        String message = "jar 内原生库 " + jarAbis + " 与设备主架构 " + primaryAbi
                + " 不符（模拟器转译层无法运行该源的原生代码）";
        Log.w(TAG, message);
        throw new UnsatisfiedLinkError(message);
    }

    /** 扫描 jar 内 native 库的 ABI 集合（`lib/<abi>/*.so` 与 `assets/*.so` 的 ELF 头） */
    private static java.util.Set<String> nativeAbisOf(File jarFile) throws Exception {
        java.util.Set<String> abis = new java.util.LinkedHashSet<>();
        java.util.zip.ZipFile zip = new java.util.zip.ZipFile(jarFile);
        try {
            java.util.Enumeration<? extends java.util.zip.ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                java.util.zip.ZipEntry entry = entries.nextElement();
                String name = entry.getName();
                if (entry.isDirectory()) continue;
                if (name.startsWith("lib/") && name.endsWith(".so")) {
                    // lib/arm64-v8a/x.so → arm64-v8a
                    String[] parts = name.split("/");
                    if (parts.length >= 3) abis.add(parts[1]);
                    continue;
                }
                // 非标准位置：ftyguard 把 ARM .so 放在 assets/（还有加密的 .guard 载荷，
                // 运行时才解密落盘）。文件名不可靠，只能按 ELF 头判断。
                // 注意：getSize() 对部分压缩条目是 -1，不能用它筛，直接读头。
                String abi = elfAbiOf(zip, entry);
                if (abi != null) abis.add(abi);
            }
        } finally {
            zip.close();
        }
        return abis;
    }

    /** 读 ELF 头（e_machine）→ Android ABI 名；非 ELF 返回 null */
    private static String elfAbiOf(java.util.zip.ZipFile zip, java.util.zip.ZipEntry entry) {
        try (InputStream in = zip.getInputStream(entry)) {
            byte[] header = new byte[20];
            int read = in.read(header);
            if (read < 20) return null;
            // ELF magic
            if (header[0] != 0x7F || header[1] != 'E' || header[2] != 'L' || header[3] != 'F') return null;
            int machine = (header[18] & 0xFF) | ((header[19] & 0xFF) << 8);
            switch (machine) {
                case 0x28:
                    return "armeabi-v7a";
                case 0xB7:
                    return "arm64-v8a";
                case 0x3E:
                    return "x86_64";
                case 0x03:
                    return "x86";
                default:
                    return null;
            }
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * 下载 + 加载 + 初始化爬虫。
     * jar 地址允许 `url;md5;hash` 形式（TVBox 约定）。
     */
    private LoadedSpider loadSpider(
            Context context, String jarUrl, String api, String initExt, String userAgent) throws Exception {
        // REV-24 P2：安全模式下拒绝加载 jar（高频崩溃源）
        if (MainApplication.isSafeMode(context)) {
            throw new IllegalStateException("safe mode active: spider loading disabled");
        }
        String cleanUrl = jarUrl;
        String expectedMd5 = null;
        int sep = jarUrl.indexOf(";md5;");
        if (sep > 0) {
            cleanUrl = jarUrl.substring(0, sep);
            expectedMd5 = jarUrl.substring(sep + 5).trim();
        }

        File jarFile = jarCache.get(cleanUrl);
        if (jarFile == null) {
            purgeCorruptJarCache(context);
            jarFile = ensureJarFile(context, cleanUrl, expectedMd5);
            jarCache.put(cleanUrl, jarFile);
        }

        // REV-24：计算 jar MD5 用于哨兵隔离签名
        String jarMd5 = "";
        try {
            jarMd5 = md5OfFile(jarFile);
        } catch (Exception e) {
            Log.w(TAG, "failed to compute jar md5", e);
        }

        File dexDir = dexCache.get(jarFile.getName());
        if (dexDir == null) {
            dexDir = new File(context.getFilesDir(), "spider-dex/" + jarFile.getName());
            // F1：与 spider-jars 同型的非原子 check-then-act，按同样的容忍口径复查。
            // 说明：四处抓包都没有复现过这一处（0 次），属于防御性收口，不是已证实的故障。
            if (!dexDir.exists() && !dexDir.mkdirs() && !dexDir.exists()) {
                throw new IllegalStateException("cannot create dex dir");
            }
            dexCache.put(jarFile.getName(), dexDir);
        }

        // REV-24：隔离检查——同 jar+api 签名若已崩溃 2 次被隔离，直接拒绝加载
        // F2'：额外认 jar 级通配签名（spider:<md5>:*），原生 tombstone 命中即整 jar 拉黑
        // P0-1：分「隔离 / 短时冷却」两档报原因。旧文案对两种拦截都说成
        // "quarantined (crash): spider:<md5>:<api>"，而日志里出现过 jar 被整体拉黑后，
        // 从未崩过的 api（csp_BpanSoGuard）也被这句提示成"这个 api 崩过"。
        String blockReason = CrashSentinel.spiderBlockReason(context, jarMd5, api);
        if (blockReason != null) {
            throw new IllegalStateException(spiderBlockMessage(blockReason, jarMd5, api));
        }

        // F1：带原生库的 jar 并发初始化是闪退头号触发条件（文件 B 两例同 jar 加载仅隔 24ms）。
        // 同 jar 串行（jarNativeLocks）+ 全局原生闸门（nativeAbiGate ≤2），把冷启动 native 风暴削平。
        String lockKey = jarFile.getAbsolutePath();
        java.util.Set<String> jarAbis;
        boolean abiScanOk = true;
        try {
            jarAbis = nativeAbisOf(jarFile);
        } catch (Exception e) {
            jarAbis = java.util.Collections.emptySet();
            abiScanOk = false;
            Log.w(TAG, "jar abi scan failed (treat as native): " + e.getMessage());
        }
        final boolean nativeBearing = abiScanOk ? !jarAbis.isEmpty() : true;

        java.util.concurrent.locks.ReentrantLock jarLoadLock =
                jarNativeLocks.computeIfAbsent(lockKey, k -> new java.util.concurrent.locks.ReentrantLock());
        jarLoadLock.lock();
        boolean gateAcquired = false;
        try {
            if (nativeBearing) {
                gateAcquired = nativeAbiGate.tryAcquire(
                        NATIVE_GATE_ACQUIRE_TIMEOUT_MS, java.util.concurrent.TimeUnit.MILLISECONDS);
                if (!gateAcquired) {
                    throw new IllegalStateException("原生源加载排队超时，请稍后重试");
                }
            }

            // REV-24 / B2：写哨兵——若后续 DexClassLoader/init 触发 native crash，下次启动可检测到
            String token = null;
            try {
                JSONObject sentinelDetails = new JSONObject();
                sentinelDetails.put("jarMd5", jarMd5);
                sentinelDetails.put("api", api);
                sentinelDetails.put("jarUrl", cleanUrl);
                token = CrashSentinel.begin("spider.load", sentinelDetails);
            } catch (Exception e) {
                Log.w(TAG, "failed to write sentinel", e);
            }
            // P0-1：加载阶段的构件现场（本方法跑在 spider-worker 上，异常由 runSpider 边界统一归因）
            SpiderExitLedger.enter("spider.load", jarMd5, api, null);

            try {
            // 加载前做 ABI 预检：带 native 库的 jar（ftyguard 系列）如果只有 ARM 版本，
            // 在 x86 模拟器上会由 native 代码触发 JNI abort（SIGABRT 杀进程，catch 不住）。
            // 必须在 DexClassLoader 之前拒绝，否则一个后台预热就能把整个 App 打崩。
            assertNativeAbiSupported(jarFile, jarAbis, abiScanOk);

        // P0-5: 复用 DexClassLoader，避免同一 jar 重复加载
        String jarKey = jarFile.getAbsolutePath();
        dalvik.system.DexClassLoader loader = loaderCache.get(jarKey);
        boolean loaderReused = loader != null;
        if (loader == null) {
            // Android 14+（targetSdk>=34）：ART 强制要求 DexClassLoader 加载的文件只读，
            // 违反抛 SecurityException: Writable dex file ... is not allowed。
            // 旧缓存 jar 默认可写，加载前统一补只读；只读不影响目录级删除/rename。
            if (jarFile.canWrite() && !jarFile.setReadOnly()) {
                throw new IllegalStateException("无法置 jar 只读（Android 14+ 必需）: " + jarKey);
            }
            ClassLoader parent = context.getClassLoader();
            loader = new dalvik.system.DexClassLoader(
                    jarFile.getAbsolutePath(),
                    dexDir.getAbsolutePath(),
                    null,
                    parent);
            loaderCache.put(jarKey, loader);
            Log.i(TAG, "created new DexClassLoader for jar: " + jarKey);
        } else {
            Log.i(TAG, "reusing DexClassLoader for jar: " + jarKey);
        }

        // jar 自带 com.github.catvod.spider.Init（静态字段 Application c 由 TVBox 宿主注入）。
        // 不注入时 Init.context() 返回 null，爬虫在 detailContent 等路径里
        // 调 context.getPackageName() 会 NPE（YunDuo 等一大批爬虫的实际失败原因）。
        injectCatvodInit(loader, context);

        // P0-A: Guard Jar 必须在实例化前调用 Init.init(Application)。
        // Guard 类型 jar（BaseSpiderGuard 系）的构造函数会走 Init.getSpider() → Init.loader()，
        // 而 loader 字段只有 Init.init(Context) 才会赋值。我们此前只注入 Application 字段，
        // 导致真机 ARM64 上构造函数读到 null → JNI abort（SIGABRT 杀进程，Java catch 无效）。
        // 非 guard jar 绝不能调用 Init.init()：那会连带拉起 jar 自带的悬浮球/本地代理。
        if (isGuardJar(jarFile, loader)) {
            initGuardJar(loader, context, jarFile, api);
        }

        String className = resolveSpiderClassName(api, loader, jarFile);
        Class<?> clazz = loader.loadClass(className);
        Object instance = clazz.getDeclaredConstructor().newInstance();
        if (!(instance instanceof Spider)) {
            throw new ClassCastException(api + " is not a Spider");
        }
        Spider spider = (Spider) instance;

        // init 失败必须拒绝该源：guard jar 半初始化后继续 invoke 会在 jar 内 native
        // 代码触发 SIGSEGV/SIGABRT，Java 层无法捕获（真机 CrashSentinel 实证）。
        Throwable initFatal = invokeInit(spider, new GuardedSpiderContext(context), initExt, api, loader);
        if (initFatal != null) {
            // 主动清除哨兵：这是可预期的加载失败而非崩溃
            CrashSentinel.end(token);
            throw new IllegalStateException(
                    "爬虫初始化失败（" + api + "）：已禁用该源（"
                            + initFatal.getClass().getSimpleName() + ": " + initFatal.getMessage() + "）",
                    initFatal);
        }
        // 同样按实例类型调用，确保爬虫拿到 SpiderApi（基类 stub 是空实现）
        try {
            Method initApi = spider.getClass().getMethod("initApi", SpiderApi.class);
            initApi.invoke(spider, SpiderApi.get());
        } catch (Exception e) {
            Log.w(TAG, "initApi failed", e);
        }
        if (userAgent != null && !userAgent.isEmpty()) {
            applyUserAgent(spider, userAgent);
        }
        Log.i(TAG, "loaded spider: " + api + (loaderReused ? " (reused loader)" : "")
                + (nativeBearing ? " (native)" : ""));
        CrashSentinel.end(token);
        return new LoadedSpider(spider, api, dexDir, jarMd5, nativeBearing);
        } catch (Throwable t) {
            // P0-1：能被 catch 住就不算崩溃。过去只有 Exception 分支清哨兵，Error
            // （IncompatibleClassChangeError 这类构件级故障）会把哨兵留在原地，
            // 下次启动被当成"上次进程死在这里"——归因链两头都失真。
            CrashSentinel.end(token);
            // C: Android 14+ DCL 限制——把晦涩的 SecurityException 转成用户可读文案，
            // 避免前端显示"该线路已失效"误导用户换源（实际是 App 未适配平台限制）。
            if (t instanceof SecurityException && t.getMessage() != null
                    && t.getMessage().contains("Writable dex")) {
                throw new IllegalStateException(
                        "系统安全限制（Android 14+ 动态加载要求只读），请更新 App 版本", t);
            }
            if (t instanceof Exception) throw (Exception) t;
            if (t instanceof Error) throw (Error) t;
            throw new IllegalStateException(t);
        }
        } finally {
            if (gateAcquired) nativeAbiGate.release();
            jarLoadLock.unlock();
        }
    }

    /**
     * 给 jar 内 `com.github.catvod.spider.Init` 注入宿主 Context。
     *
     * TVBox 宿主在启动时把 Application 写进 Init 的静态字段（不同 jar 混淆后字段名
     * 可能是 `c` / `context` / 其他），`Init.context()` 返回它。我们作为宿主必须做同样的
     * 注入，否则 `Init.context()` 返回 null：
     *   - 爬虫里 `Init.context().getPackageName()` 直接 NPE（YunDuo 等 detailContent）；
     *   - 依赖 context 的缓存/文件路径全部失效。
     *
     * 做法：反射调用 `Init.get()`（存在时）拿到单例，再把所有 `Application`/`Context`
     * 类型的静态字段填上；没有 get() 就逐个静态字段填。任何失败都只记日志——
     * 大多数爬虫不用 context，不能因此阻断加载。
     */
    private static void injectCatvodInit(ClassLoader loader, Context context) {
        try {
            Class<?> initClass = loader.loadClass("com.github.catvod.spider.Init");
            Application app = (Application) context.getApplicationContext();
            if (app == null) app = (Application) context;

            // 先把实例方法 Init.get() 拿到的单例也填一遍（部分 jar 字段是实例级）
            Object instance = null;
            try {
                Method get = initClass.getMethod("get");
                instance = get.invoke(null);
            } catch (Exception ignored) {
                // 没有 get() 的 jar 只填静态字段
            }

            int filled = 0;
            for (Field field : initClass.getDeclaredFields()) {
                Class<?> type = field.getType();
                boolean wantsApp = Application.class.isAssignableFrom(type);
                boolean wantsCtx = Context.class.isAssignableFrom(type);
                if (!wantsApp && !wantsCtx) continue;
                if (java.lang.reflect.Modifier.isStatic(field.getModifiers())) {
                    field.setAccessible(true);
                    field.set(null, app);
                    filled++;
                } else if (instance != null) {
                    field.setAccessible(true);
                    field.set(instance, app);
                    filled++;
                }
            }
            Log.i(TAG, "injected catvod Init context (" + filled + " field(s))");
        } catch (ClassNotFoundException e) {
            // 该 jar 不含 Init，正常
        } catch (Exception e) {
            Log.w(TAG, "inject catvod Init failed", e);
        }
    }

    /**
     * 预创建 guard jar 的工作目录。
     *
     * AiWex/MyCrypto 系 guard jar 在 `Init.init()` 里把 `assets/*guard_v*.so`
     * 解密落到 `files/AiWex/libdec/`，然后 `System.load()` 它。若目录缺失/不可写，
     * jar 内部只抛 `MyCrypto so 未在启动阶段初始化完成: <path>` 且不会重试，
     * 表现为该源永久不可用（实测 8 个 ManJu/Book 系源）。
     *
     * 这里提前建好目录并做一次可写探测，让 jar 的落盘步骤能成功。
     */
    private static void prepareGuardWorkDirs(Context context) {
        File base = context.getFilesDir();
        String[] dirs = {
                "AiWex",
                "AiWex/libdec",
                "AiWex/lib",
        };
        for (String rel : dirs) {
            File dir = new File(base, rel);
            if (dir.exists()) continue;
            if (dir.mkdirs()) {
                Log.i(TAG, "created guard work dir: " + rel);
            } else {
                Log.w(TAG, "cannot create guard work dir: " + rel);
            }
        }
        // 可写探测改为直接尝试写一个临时文件到目标目录，而非依赖 createNewFile 返回值。
        // 部分华为 ROM 的 SELinux 策略会让 createNewFile() 返回 false 即使目录可写，
        // 导致误报警告 "guard work dir not writable"。
        File testDir = new File(base, "AiWex");
        File probe = new File(testDir, ".write-probe-" + System.nanoTime());
        try (java.io.FileOutputStream fos = new java.io.FileOutputStream(probe)) {
            fos.write(0);
            // 写成功 = 可写
        } catch (Exception e) {
            Log.w(TAG, "guard work dir write probe failed: " + e.getMessage());
        } finally {
            if (probe.exists()) {
                //noinspection ResultOfMethodCallIgnored
                probe.delete();
            }
        }
    }

    /**
     * 初始化 guard jar 的 Init 环境，带并发保护和重试。
     *
     * 多线程并发加载同一 jar 时，DexNative.<clinit>() 提取 .so 到 cache 临时文件
     * 存在 race condition。这里用 per-jar-file 锁保证 Init.init() 串行执行，
     * 并用 guardInitDone 标记避免已成功的 jar 重复初始化。
     *
     * 首次 Init.init() 失败时会重试一次：DexNative 的 <clinit> 在首次失败后
     * ART 会清理错误状态允许重试，第二次通常能成功（.so 文件已落盘）。
     */
    private void initGuardJar(ClassLoader loader, Context context, File jarFile, String api) throws Exception {
        String lockKey = jarFile.getName();
        Object lock = guardInitLocks.computeIfAbsent(lockKey, k -> new Object());

        synchronized (lock) {
            Class<?> initClass = loader.loadClass("com.github.catvod.spider.Init");

            // 快速路径：done 标记只说明**某个** DexClassLoader 初始化成功过。
            // loadSpider 每次调用都 new DexClassLoader，Init 单例（Init$Loader.<clinit>）
            // 是 per-classloader 的——当前 loader 的 Init.loader() 未就绪时必须继续
            // 完整 init，否则构造函数里 Init.getSpider() → DexNative.getSpider(null)
            // → SIGABRT（Mate 50 Pro 实证：同 jar 的第二个源必崩 2026-11-03）。
            if (Boolean.TRUE.equals(guardInitDone.get(lockKey))) {
                try {
                    verifyGuardLoader(initClass, api);
                    Log.i(TAG, "guard jar already initialized, skip: " + api);
                    return;
                } catch (Throwable e) {
                    d("guardInitDone stale for fresh classloader, re-init: %s", api);
                    // 落入下方完整 init
                }
            }

            Application app = (Application) context.getApplicationContext();
            if (app == null) app = (Application) context;

            // 预创建 guard 工作目录
            prepareGuardWorkDirs(context);

            // InitOrigin 兼容性预检
            assertInitOriginCompatible(loader, api);

            Method initMethod = findInitMethod(initClass);
            if (initMethod == null) {
                throw new NoSuchMethodException("Init.init(Context/Application) not found");
            }
            initMethod.setAccessible(true);

            // 初始化前快照现有窗口/视图树，之后只处理 init 期间新增的悬浮窗。
            // 不能全量扫描：guard jar 的进度条可能挂在 Activity 的 DecorView 里，
            // 误删 DecorView 会把整个 Activity 窗口摘掉（黑屏 + 下次 resume 崩溃）。
            GuardUiBaseline baseline = captureGuardUiBaseline();

            // 首次尝试
            Throwable firstError = null;
            long initStartedAt = SystemClock.elapsedRealtime();
            try {
                initMethod.invoke(null, app);
                verifyGuardLoader(initClass, api);
                guardInitDone.put(lockKey, Boolean.TRUE);
                suppressGuardJarFloatingUi(context, baseline);
                Log.i(TAG, "guard jar initialized: " + api);
                d("guard jar initialized successfully: %s in %dms",
                        api, SystemClock.elapsedRealtime() - initStartedAt);
                return;
            } catch (Throwable e) {
                firstError = unwrap(e);
                d("guard jar init first attempt failed: %s -> %s", api, describeFailure(firstError));
                Log.w(TAG, "guard jar init first attempt failed: " + api + " -> " + describeFailure(firstError)
                        + ", retrying...");
            }

            // 重试：清理可能的残留状态后重新调用
            // DexNative.<clinit> 首次失败后（如 .so 文件提取不完整），重试时
            // 文件可能已经完整落盘，或者 ART 清理了 erroneous 状态允许重新初始化。
            // 额外等待一小段时间让文件系统稳定。
            try {
                Thread.sleep(200);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }

            try {
                initMethod.invoke(null, app);
                verifyGuardLoader(initClass, api);
                guardInitDone.put(lockKey, Boolean.TRUE);
                suppressGuardJarFloatingUi(context, baseline);
                Log.i(TAG, "guard jar initialized (retry): " + api);
                d("guard jar initialized successfully (retry): %s in %dms",
                        api, SystemClock.elapsedRealtime() - initStartedAt);
                return;
            } catch (Throwable e) {
                Throwable cause = unwrap(e);
                d("guard jar init failed: %s after %dms -> %s",
                        api, SystemClock.elapsedRealtime() - initStartedAt, describeFailure(cause));
                Log.e(TAG, "guard jar init failed (retry): " + api + " -> " + describeFailure(cause), cause);
                throw new IllegalStateException(
                        "guard 类型爬虫初始化失败（" + api + "）：" + describeFailure(cause), cause);
            }
        }
    }

    /**
     * guard 悬浮窗清理基线：Init.init() 之前已存在的顶层窗口与视图树节点。
     *
     * 只清理 init 期间新增的窗口，避免把 Activity 的 DecorView 当成 guard 悬浮窗。
     */
    private static final class GuardUiBaseline {
        final java.util.Set<View> windows =
                java.util.Collections.newSetFromMap(new java.util.IdentityHashMap<View, Boolean>());
        final java.util.Set<View> views =
                java.util.Collections.newSetFromMap(new java.util.IdentityHashMap<View, Boolean>());
        boolean valid;
    }

    /** init 前快照当前所有顶层窗口及其视图树（必须在主线程读 WindowManagerGlobal） */
    private static GuardUiBaseline captureGuardUiBaseline() {
        GuardUiBaseline baseline = new GuardUiBaseline();
        Boolean ok = runOnMainThreadAndWait(() -> {
            Object wmGlobal = getWindowManagerGlobal();
            if (wmGlobal == null) return Boolean.FALSE;
            List<View> roots = readWindowViews(wmGlobal);
            if (roots == null) return Boolean.FALSE;
            for (View root : roots) {
                if (root == null) continue;
                baseline.windows.add(root);
                collectViewTree(root, baseline.views);
            }
            return Boolean.TRUE;
        }, 1500);
        baseline.valid = Boolean.TRUE.equals(ok);
        Log.i(TAG, "guard ui baseline: valid=" + baseline.valid
                + " windows=" + baseline.windows.size() + " views=" + baseline.views.size());
        return baseline;
    }

    /**
     * 清理 guard jar 在 Init.init() 后新增的悬浮窗 UI（进度条/悬浮球/本地代理入口）。
     *
     * 判定规则（全部满足才移除）：
     * 1. 不在 init 前基线里（新增）；
     * 2. 窗口类型是悬浮窗（TYPE_APPLICATION_OVERLAY/TYPE_PHONE/...），
     *    绝不动 TYPE_BASE_APPLICATION/TYPE_APPLICATION 等 Activity 窗口；
     * 3. 类名带 guard 特征，或窗口内含 ProgressBar。
     *
     * 对 Activity 窗口本身只做“隐藏新增的 guard 子控件”，绝不 removeView——
     * 把 DecorView 摘掉会导致黑屏，且下次 resume 时
     * WindowManagerGlobal.updateViewLayout 找不到 view 直接崩溃。
     */
    private static void suppressGuardJarFloatingUi(Context context, GuardUiBaseline baseline) {
        if (baseline == null || !baseline.valid) {
            Log.w(TAG, "suppressGuardJarFloatingUi skipped: baseline unavailable");
            return;
        }
        WindowManager wm = (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
        if (wm == null) {
            Log.w(TAG, "suppressGuardJarFloatingUi skipped: WindowManager is null");
            return;
        }
        Boolean ok = runOnMainThreadAndWait(() -> {
            Object wmGlobal = getWindowManagerGlobal();
            if (wmGlobal == null) return Boolean.FALSE;
            List<View> views = readWindowViews(wmGlobal);
            List<WindowManager.LayoutParams> params = readWindowParams(wmGlobal);
            if (views == null) return Boolean.FALSE;
            Log.i(TAG, "suppress guard ui: scanning " + views.size()
                    + " windows, baseline " + baseline.windows.size());
            for (int i = views.size() - 1; i >= 0; i--) {
                View v = views.get(i);
                if (v == null) continue;
                WindowManager.LayoutParams lp =
                        (params != null && i < params.size()) ? params.get(i) : null;
                String className = v.getClass().getName();
                boolean newSinceInit = !baseline.windows.contains(v);
                boolean activityWindow = isActivityWindow(lp) || isDecorClass(className);
                boolean overlayWindow = isOverlayWindow(lp);
                boolean guardClass = isGuardViewClass(className);
                boolean hasProgressBar = findChildOfType(v, ProgressBar.class) != null;
                Log.i(TAG, "guard ui window: cls=" + className
                        + " type=" + (lp == null ? "?" : String.valueOf(lp.type))
                        + " new=" + newSinceInit + " overlay=" + overlayWindow
                        + " activity=" + activityWindow + " guardCls=" + guardClass
                        + " progress=" + hasProgressBar + " host=" + isHostView(v));
                if (activityWindow) {
                    hideNewGuardChildren(v, baseline.views);
                    continue;
                }
                if (!newSinceInit || !overlayWindow) continue;
                if (isHostView(v) && !guardClass) continue;
                if (!guardClass && !hasProgressBar) continue;
                try {
                    wm.removeView(v);
                    Log.i(TAG, "suppressed guard jar floating view: " + className
                            + " type=" + (lp == null ? "?" : String.valueOf(lp.type)));
                } catch (Exception e) {
                    // 移除失败时退化为隐藏，至少不遮挡播放页
                    try {
                        v.setVisibility(View.GONE);
                    } catch (Exception ignored) {
                    }
                    Log.w(TAG, "failed to remove guard jar view: " + className
                            + " -> " + e.getMessage());
                }
            }
            return Boolean.TRUE;
        }, 2500);
        if (!Boolean.TRUE.equals(ok)) {
            Log.w(TAG, "suppressGuardJarFloatingUi did not run on main thread");
        }
    }

    /** 在宿主窗口中隐藏 init 期间新增的 guard 子控件（进度条/guard 类），不删宿主窗口 */
    private static void hideNewGuardChildren(View root, java.util.Set<View> baselineViews) {
        java.util.ArrayDeque<View> stack = new java.util.ArrayDeque<>();
        stack.push(root);
        int visited = 0;
        int hidden = 0;
        while (!stack.isEmpty() && visited++ < 5000) {
            View node = stack.pop();
            if (node != root && !baselineViews.contains(node)) {
                boolean guardNode = isGuardViewClass(node.getClass().getName());
                boolean progressNode = node instanceof ProgressBar;
                if (guardNode || progressNode) {
                    try {
                        if (node.getVisibility() != View.GONE) {
                            node.setVisibility(View.GONE);
                            hidden++;
                            Log.i(TAG, "hid guard child in host window: "
                                    + node.getClass().getName());
                        }
                    } catch (Exception e) {
                        Log.w(TAG, "failed to hide guard child: " + e.getMessage());
                    }
                }
            }
            if (node instanceof android.view.ViewGroup) {
                android.view.ViewGroup group = (android.view.ViewGroup) node;
                for (int i = 0; i < group.getChildCount(); i++) {
                    View child = group.getChildAt(i);
                    if (child != null) stack.push(child);
                }
            }
        }
        if (hidden > 0) {
            Log.i(TAG, "hid " + hidden + " new guard child view(s) in host window");
        }
    }

    private static void collectViewTree(View root, java.util.Set<View> out) {
        java.util.ArrayDeque<View> stack = new java.util.ArrayDeque<>();
        stack.push(root);
        int visited = 0;
        while (!stack.isEmpty() && visited++ < 5000) {
            View node = stack.pop();
            out.add(node);
            if (node instanceof android.view.ViewGroup) {
                android.view.ViewGroup group = (android.view.ViewGroup) node;
                for (int i = 0; i < group.getChildCount(); i++) {
                    View child = group.getChildAt(i);
                    if (child != null) stack.push(child);
                }
            }
        }
    }

    private static Object getWindowManagerGlobal() {
        try {
            Class<?> cls = Class.forName("android.view.WindowManagerGlobal");
            Method getInstance = cls.getMethod("getInstance");
            return getInstance.invoke(null);
        } catch (Throwable e) {
            Log.w(TAG, "WindowManagerGlobal unavailable: " + e.getMessage());
            return null;
        }
    }

    /** 读取顶层窗口列表副本；必须复制，否则边遍历边 removeView 会索引错位 */
    @SuppressWarnings("unchecked")
    private static List<View> readWindowViews(Object wmGlobal) {
        try {
            Field field = Class.forName("android.view.WindowManagerGlobal").getDeclaredField("mViews");
            field.setAccessible(true);
            Object value = field.get(wmGlobal);
            if (value instanceof List) return new ArrayList<>((List<View>) value);
        } catch (Throwable e) {
            Log.w(TAG, "read WindowManagerGlobal.mViews failed: " + e.getMessage());
        }
        return null;
    }

    /** 读取窗口参数列表副本，与 mViews 顺序一一对应 */
    @SuppressWarnings("unchecked")
    private static List<WindowManager.LayoutParams> readWindowParams(Object wmGlobal) {
        try {
            Field field = Class.forName("android.view.WindowManagerGlobal").getDeclaredField("mParams");
            field.setAccessible(true);
            Object value = field.get(wmGlobal);
            if (value instanceof List) {
                return new ArrayList<>((List<WindowManager.LayoutParams>) value);
            }
        } catch (Throwable e) {
            Log.d(TAG, "read WindowManagerGlobal.mParams failed: " + e.getMessage());
        }
        return null;
    }

    private static boolean isGuardViewClass(String className) {
        return className.contains("AiWex")
                || className.contains("MyCrypto")
                || className.contains("guard")
                || className.contains("Guard")
                || className.contains("Catvod")
                || className.contains("Floating");
    }

    /** Activity 自身窗口类型：绝不允许移除 */
    private static boolean isActivityWindow(WindowManager.LayoutParams lp) {
        if (lp == null) return true;
        return lp.type == WindowManager.LayoutParams.TYPE_BASE_APPLICATION
                || lp.type == WindowManager.LayoutParams.TYPE_APPLICATION
                || lp.type == WindowManager.LayoutParams.TYPE_APPLICATION_STARTING
                || lp.type == WindowManager.LayoutParams.TYPE_APPLICATION_PANEL
                || lp.type == WindowManager.LayoutParams.TYPE_APPLICATION_ATTACHED_DIALOG
                || lp.type == WindowManager.LayoutParams.TYPE_APPLICATION_SUB_PANEL;
    }

    /** 只有真正的悬浮窗类型才可能属于 guard jar（白名单） */
    private static boolean isOverlayWindow(WindowManager.LayoutParams lp) {
        if (lp == null) return false;
        return lp.type == WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY   // 2038
                || lp.type == WindowManager.LayoutParams.TYPE_PHONE             // 2002
                || lp.type == WindowManager.LayoutParams.TYPE_SYSTEM_ALERT      // 2003
                || lp.type == WindowManager.LayoutParams.TYPE_TOAST             // 2005
                || lp.type == WindowManager.LayoutParams.TYPE_SYSTEM_OVERLAY    // 2006
                || lp.type == WindowManager.LayoutParams.TYPE_PRIORITY_PHONE    // 2007
                || lp.type == WindowManager.LayoutParams.TYPE_SYSTEM_ERROR;     // 2010
    }

    private static boolean isDecorClass(String className) {
        return className.contains("DecorView")
                || className.startsWith("com.android.internal.policy.");
    }

    /** 递归查找子视图中的指定类型 */
    private static <T extends View> T findChildOfType(View parent, Class<T> type) {
        if (type.isInstance(parent)) return type.cast(parent);
        if (parent instanceof android.view.ViewGroup) {
            android.view.ViewGroup group = (android.view.ViewGroup) parent;
            for (int i = 0; i < group.getChildCount(); i++) {
                T found = findChildOfType(group.getChildAt(i), type);
                if (found != null) return found;
            }
        }
        return null;
    }

    /** 判断视图是否属于宿主 App 自身（Activity 装饰视图/WebView 宿主/带 tag 的视图） */
    private static boolean isHostView(View v) {
        String className = v.getClass().getName();
        return className.startsWith("com.qoder.cinema.")
                || className.startsWith("com.android.internal.policy.")
                || className.contains("DecorView")
                || v.getTag() != null;
    }

    /** 主线程同步执行；spider-worker 上读 WindowManagerGlobal/removeView 都不安全 */
    private static <T> T runOnMainThreadAndWait(java.util.concurrent.Callable<T> task, long timeoutMs) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                return task.call();
            } catch (Exception e) {
                Log.w(TAG, "main thread task failed: " + e.getMessage(), e);
                return null;
            }
        }
        final Object[] result = new Object[1];
        final java.util.concurrent.CountDownLatch latch = new java.util.concurrent.CountDownLatch(1);
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                result[0] = task.call();
            } catch (Exception e) {
                Log.w(TAG, "main thread task failed: " + e.getMessage(), e);
            } finally {
                latch.countDown();
            }
        });
        try {
            if (!latch.await(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)) {
                Log.w(TAG, "main thread task timeout after " + timeoutMs + "ms");
                return null;
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
        @SuppressWarnings("unchecked")
        T typed = (T) result[0];
        return typed;
    }

    /** 解包 InvocationTargetException / ExceptionInInitializerError 的 cause */
    private static Throwable unwrap(Throwable e) {
        while ((e instanceof java.lang.reflect.InvocationTargetException
                || e instanceof ExceptionInInitializerError)
                && e.getCause() != null) {
            e = e.getCause();
        }
        return e;
    }

    /** 验证 Init.init() 后 loader 是否就绪；loader 为 null 时必须抛异常终止加载 */
    private static void verifyGuardLoader(Class<?> initClass, String api) throws Exception {
        Method loaderMethod = findNoArgMethod(initClass, "loader", "getLoader");
        if (loaderMethod == null) {
            Log.w(TAG, "No loader/getLoader method found for " + api);
            return;
        }
        loaderMethod.setAccessible(true);
        Object loaderObj = loaderMethod.invoke(null);
        if (loaderObj == null) {
            // 不能"continuing anyway"：guard 爬虫构造函数会走 Init.getSpider() →
            // DexNative.getSpider(null, ...)，native 层对 null ClassLoader 调
            // loadClass 触发 JNI DETECTED ERROR → SIGABRT 杀进程（Java catch 无效，
            // Mate 50 Pro / EMUI 14.2 实证 2026-11-03）。必须在此拒绝，让源级
            // 失败由 runSpider 的 catch 转成 reject。
            throw new IllegalStateException(
                    "guard 爬虫 loader 未就绪（Init.init 后 Init.loader() 仍为 null，"
                            + "native DexNative 将崩溃，拒绝加载）: " + api);
        }
        Log.i(TAG, "Init.loader() successful: " + loaderObj.getClass().getName() + " for " + api);
    }

    /** guard 系 jar 的特征字符串（在 classes.dex 字节里出现即认定） */    private static final byte[][] GUARD_DEX_MARKERS = {
            "DexNative".getBytes(java.nio.charset.StandardCharsets.US_ASCII),
            "BaseSpiderGuard".getBytes(java.nio.charset.StandardCharsets.US_ASCII),
    };

    /**
     * 判断 jar 是否 guard 加固类型。
     *
     * 实测（真机缓存取样）guard jar 的 zip 条目只有 5 个：
     * `classes.dex`(37KB) + `assets/{fty,wex}guard_v7/v8.so` + `assets/*shinidie.guard`(加密载荷)。
     * **真实爬虫类名不在 zip 条目里，而在 dex 字符串池中**，所以不能按条目名判断，
     * 必须读 dex 字节找 `DexNative` / `BaseSpiderGuard` 特征串。
     *
     * 判定必须保守：对非 guard jar 误调 `Init.init()` 会连带拉起 jar 自带的
     * 悬浮球与本地代理，反而污染宿主环境。
     */
    private static boolean isGuardJar(File jarFile, ClassLoader loader) {
        try (java.util.zip.ZipFile zip = new java.util.zip.ZipFile(jarFile)) {
            java.util.Enumeration<? extends java.util.zip.ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                java.util.zip.ZipEntry entry = entries.nextElement();
                if (entry.isDirectory() || !entry.getName().endsWith(".dex")) continue;
                byte[] dex;
                try (InputStream in = zip.getInputStream(entry)) {
                    // dex 可能很大（实测普通 jar 达 4.9MB），只需前 512KB 覆盖字符串池
                    byte[] buf = new byte[(int) Math.min(entry.getSize() > 0 ? entry.getSize() : 524288, 524288)];
                    int total = 0;
                    int read;
                    while (total < buf.length && (read = in.read(buf, total, buf.length - total)) > 0) {
                        total += read;
                    }
                    dex = total == buf.length ? buf : java.util.Arrays.copyOf(buf, total);
                }
                for (byte[] marker : GUARD_DEX_MARKERS) {
                    if (indexOf(dex, marker) >= 0) return true;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "guard jar probe failed: " + jarFile.getName() + " -> " + e.getMessage());
        }
        // 兜底：极少数 jar 把 guard 类放在外部（不在 dex 里），再试一次类加载
        for (String marker : new String[]{"com.github.catvod.spider.DexNative",
                "com.github.catvod.spider.BaseSpiderGuard"}) {
            try {
                Class.forName(marker, false, loader);
                return true;
            } catch (Throwable ignored) {
                // 该类不存在，继续看下一个特征
            }
        }
        return false;
    }

    /** 字节数组子串查找（dex 特征串匹配） */
    private static int indexOf(byte[] haystack, byte[] needle) {
        return indexOf(haystack, needle, 0);
    }

    /** 字节数组子串查找（dex 特征串匹配），从 from 偏移开始 */
    private static int indexOf(byte[] haystack, byte[] needle, int from) {
        if (needle.length == 0 || haystack.length < needle.length) return -1;
        outer:
        for (int i = Math.max(0, from); i <= haystack.length - needle.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
    }

    /** 找 `Init.init(Context/Application)` 静态方法（不同 jar 参数类型不同） */
    private static Method findInitMethod(Class<?> initClass) {
        for (Method method : initClass.getDeclaredMethods()) {
            if (!method.getName().equals("init")) continue;
            if (!java.lang.reflect.Modifier.isStatic(method.getModifiers())) continue;
            Class<?>[] params = method.getParameterTypes();
            if (params.length != 1) continue;
            if (Context.class.isAssignableFrom(params[0]) || params[0].isAssignableFrom(Context.class)) {
                return method;
            }
        }
        return null;
    }

    /**
     * P1-7：`InitOrigin` 兼容性预检。
     *
     * 部分 guard jar 编译时依赖较新的 catvod 库，`Init.init()` 里会调用
     * `InitOrigin.setClass(Class)`；而它自己打包的 `InitOrigin` 是旧版，方法不存在 →
     * `NoSuchMethodError`（Error 而非 Exception）在初始化链里被 JNI 升级成 SIGABRT，
     * 整个进程被杀，Java 侧任何 catch 都来不及。
     *
     * 这里在调用 `Init.init` 之前静态确认方法存在；不存在就抛可读错误，
     * 让该源明确「不兼容」而不是拖死 App。没有 `InitOrigin` 的 jar 不受影响。
     */
    private static void assertInitOriginCompatible(ClassLoader loader, String api) {
        Class<?> origin;
        try {
            origin = loader.loadClass("com.github.catvod.spider.InitOrigin");
        } catch (ClassNotFoundException ignored) {
            return; // 不依赖 InitOrigin 的 jar 不走这条链路
        }
        try {
            origin.getMethod("setClass", Class.class);
        } catch (NoSuchMethodException missing) {
            throw new IllegalStateException(
                    "爬虫库版本不兼容（" + api + "）：InitOrigin 缺少 setClass(Class)，该源需要更新版本");
        }
    }

    /** 按候选名找无参静态方法（loader 字段的 getter 命名因混淆而异） */
    private static Method findNoArgMethod(Class<?> clazz, String... names) {        for (String name : names) {
            for (Method method : clazz.getDeclaredMethods()) {
                if (!method.getName().equals(name)) continue;
                if (method.getParameterTypes().length != 0) continue;
                return method;
            }
        }
        return null;
    }

    /**
     * `init(Context, String)` / `init(Context)` 两种签名都兼容。
     * 必须用**实例实际类型**取方法：jar 里的爬虫覆写了 init，
     * 用基类 `Spider.class` 会拿到 stub 的空实现，爬虫配置（分类/嗅探词）就丢了。
     *
     * Guard 系爬虫（BaseSpiderGuard）的 init(Context, String) 内部会调
     * Init.getSpider(api) 获取真正的爬虫实例再委托 init。若 getSpider 返回 null
     * 则 NPE。这里在 init 失败时额外诊断 getSpider 状态，给出可读错误而非吞掉。
     */
    private Throwable invokeInit(Spider spider, Context context, String initExt, String api, ClassLoader loader) {
        Class<?> clazz = spider.getClass();
        try {
            Method method = clazz.getMethod("init", Context.class, String.class);
            method.invoke(spider, context, initExt == null ? "" : initExt);
        } catch (NoSuchMethodException e) {
            try {
                Method method = clazz.getMethod("init", Context.class);
                method.invoke(spider, context);
            } catch (Exception inner) {
                return handleInitFailure(unwrap(inner), api, loader, inner);
            }
        } catch (Exception e) {
            return handleInitFailure(unwrap(e), api, loader, e);
        }
        return null;
    }

    /**
     * init 失败处理：返回非 null 表示致命失败，调用方必须拒绝该源。
     *
     * 任何 init 失败都拒绝——不存在"跳过 init 仍可用"的安全降级。guard jar 带原生
     * .so，init 未完成（依赖不匹配的 LinkageError、内层为 null 的 NPE、缺 ext 配置
     * 的 RuntimeException 等）时对象已创建但内部状态不一致，继续 invoke 会进入 jar
     * 内 native 路径直接 SIGSEGV/SIGABRT 崩进程，Java 层无法捕获（真机实证：
     * csp_SheQuwonAmns / csp_AppTTGuard / csp_AppGet / csp_WexAppV7Guard）。
     * 干净拒绝后该源计入搜索失败明细，健康源不受影响。
     */
    private Throwable handleInitFailure(Throwable cause, String api, ClassLoader loader, Exception raw) {
        // Guard 系 init NPE 的典型表现：BaseSpiderGuard.init 委托内部 Spider 时
        // Spider 为 null（Init.getSpider(api) 返回 null）——仅补充诊断日志，仍拒绝。
        if (cause instanceof NullPointerException) {
            String diag = diagnoseGuardSpiderNull(api, loader);
            Log.e(TAG, "init(Context, String) failed for " + api + ": NPE in guard spider init\n" + diag, cause);
        } else {
            Log.w(TAG, "init(Context, String) failed for " + api, raw);
        }
        return cause;
    }

    /**
     * 诊断 Guard 爬虫 init NPE：检查 Init.getSpider(api) 是否返回 null。
     *
     * BaseSpiderGuard.init(Context, String) 内部调用 Init.getSpider(api) 获取真正的
     * 爬虫实例。getSpider 依赖 Init.loader()（DexClassLoader）解密 .guard 文件加载
     * 真实爬虫类。如果 loader 无效或解密失败，getSpider 返回 null → NPE。
     */
    private String diagnoseGuardSpiderNull(String api, ClassLoader loader) {
        StringBuilder sb = new StringBuilder();
        sb.append("=== Guard Spider NPE Diagnosis for ").append(api).append(" ===\n");
        try {
            Class<?> initClass = loader.loadClass("com.github.catvod.spider.Init");

            // 检查 loader 是否就绪
            Method loaderMethod = findNoArgMethod(initClass, "loader", "getLoader");
            if (loaderMethod != null) {
                loaderMethod.setAccessible(true);
                Object loaderObj = loaderMethod.invoke(null);
                String loaderInfo = loaderObj == null ? "NULL" : loaderObj.getClass().getName();
                sb.append("Init.loader(): ").append(loaderInfo).append("\n");
                
                // 如果不为 NULL，输出详细信息
                if (loaderObj != null) {
                    d("Init.loader() for %s: %s", api, loaderInfo);
                }
                
                // 如果 loader 不为 null，尝试从它加载类
                if (loaderObj instanceof dalvik.system.DexClassLoader) {
                    try {
                        dalvik.system.DexClassLoader dexLoader = (dalvik.system.DexClassLoader) loaderObj;
                        String stripped = api.replaceFirst("^(csp|py)_", "");
                        String internalSpiderName = "com.github.catvod.crawler." + stripped;
                        
                        sb.append("Trying to load internal spider: ").append(internalSpiderName).append("\n");
                        try {
                            Class<?> internalSpiderClass = dexLoader.loadClass(internalSpiderName);
                            sb.append("Loaded successfully: ").append(internalSpiderClass.getName()).append("\n");
                            
                            // 尝试实例化
                            Object instance = internalSpiderClass.getDeclaredConstructor().newInstance();
                            sb.append("Instantiated: ").append(instance.getClass().getName()).append("\n");
                        } catch (Exception e) {
                            sb.append("Failed to load/instantiate: ").append(describeFailure(e)).append("\n");
                        }
                    } catch (Exception e) {
                        sb.append("Error accessing DexClassLoader: ").append(describeFailure(e)).append("\n");
                    }
                }
            } else {
                sb.append("Init.loader() method not found\n");
            }

            // 检查 getSpider(api) 是否返回 null
            Method getSpiderMethod = null;
            for (Method m : initClass.getDeclaredMethods()) {
                if (m.getName().equals("getSpider") && m.getParameterCount() == 1
                        && m.getParameterTypes()[0] == String.class) {
                    getSpiderMethod = m;
                    break;
                }
            }
            if (getSpiderMethod != null) {
                getSpiderMethod.setAccessible(true);
                String stripped = api.replaceFirst("^(csp|py)_", "");
                Object spider = getSpiderMethod.invoke(null, stripped);
                sb.append("Init.getSpider(").append(stripped).append("): ")
                        .append(spider == null ? "NULL" : spider.getClass().getName())
                        .append("\n");
            } else {
                sb.append("Init.getSpider(String) method not found\n");
            }
            
            // 列出所有可用的 getSpider 方法
            sb.append("\nAvailable methods with 'getSpider':\n");
            for (Method m : initClass.getDeclaredMethods()) {
                if (m.getName().equals("getSpider")) {
                    Class<?>[] params = m.getParameterTypes();
                    sb.append("  - ").append(m.getName()).append("(");
                    for (int i = 0; i < params.length; i++) {
                        if (i > 0) sb.append(", ");
                        sb.append(params[i].getSimpleName());
                    }
                    sb.append(")\n");
                }
            }
        } catch (Throwable t) {
            sb.append("diagnosis failed: ").append(describeFailure(t)).append("\n");
        }
        return sb.toString();
    }

    /**
     * 传给 jar 爬虫的 Context 守卫：吞掉爬虫代码发起的系统设置页跳转。
     * 部分 TVBox jar（如 ftyguard 系列）在 init/调用期会自行申请「所有文件访问」等
     * 特殊权限并 startActivity 到 Settings；本应用不需要也不声明这些权限（开关必然置灰），
     * 放行只会打断用户。守卫只拦 `android.settings.*`，其余调用原样透传。
     */
    static final class GuardedSpiderContext extends ContextWrapper {
        private static final String SETTINGS_ACTION_PREFIX = "android.settings.";

        GuardedSpiderContext(Context base) {
            super(base);
        }

        @Override
        public void startActivity(Intent intent) {
            if (blockSettingsJump(intent)) return;
            super.startActivity(intent);
        }

        @Override
        public void startActivity(Intent intent, Bundle options) {
            if (blockSettingsJump(intent)) return;
            super.startActivity(intent, options);
        }

        @Override
        public Context getApplicationContext() {
            // 爬虫常经 getApplicationContext() 再 startActivity；保持守卫链
            return this;
        }

        private boolean blockSettingsJump(Intent intent) {
            String action = intent == null ? null : intent.getAction();
            if (action != null && action.startsWith(SETTINGS_ACTION_PREFIX)) {
                Log.w(TAG, "spider blocked settings jump: " + action);
                return true;
            }
            return false;
        }
    }

    /** 部分爬虫有 `setUserAgent`；没有则忽略 */
    private static void applyUserAgent(Spider spider, String userAgent) {
        try {
            Method method = spider.getClass().getMethod("setUserAgent", String.class);
            method.invoke(spider, userAgent);
        } catch (Exception ignored) {
            // 爬虫不提供 UA 注入点时保持默认
        }
    }

    /** 按方法名 + 参数个数匹配爬虫覆写，参数不匹配时尝试宽松转换 */
    private String invokeSpider(LoadedSpider target, String method, Object[] args) throws Exception {
        Spider spider = target.spider;
        Class<? extends Spider> clazz = spider.getClass();
        Method matched = null;
        for (Method candidate : clazz.getMethods()) {
            if (!candidate.getName().equals(method)) continue;
            if (candidate.getParameterCount() != args.length) continue;
            if (isAssignable(candidate.getParameterTypes(), args)) {
                matched = candidate;
                break;
            }
        }
        if (matched == null) {
            for (Method candidate : clazz.getMethods()) {
                if (candidate.getName().equals(method) && candidate.getParameterCount() == args.length) {
                    matched = candidate;
                    break;
                }
            }
        }
        if (matched == null) {
            throw new NoSuchMethodException(method + "/" + args.length);
        }

        Object[] converted = convertArgs(matched.getParameterTypes(), args);
        Object result = matched.invoke(spider, converted);
        String json = result == null ? null : String.valueOf(result);

        // P2-9：searchContent 兼容——新版 catvod jar（饭太硬/潇洒系 Guard）只覆写了
        // 3 参 searchContent(String, boolean, String)，旧版宿主调 2 参版本时命中基类
        // stub 返回 null。这里在 null 时自动补 pg="1" 重试 3 参重载，避免一大批源
        // 在搜索时全军覆没（实测 21 个失败源里 13 个是这条原因）。
        if (json == null && method.equals("searchContent") && args.length == 2) {
            Method threeArg = null;
            for (Method candidate : clazz.getMethods()) {
                if (!candidate.getName().equals("searchContent")) continue;
                if (candidate.getParameterCount() != 3) continue;
                Class<?>[] params = candidate.getParameterTypes();
                if (params[0] == String.class && (params[1] == boolean.class || params[1] == Boolean.class)
                        && params[2] == String.class) {
                    threeArg = candidate;
                    break;
                }
            }
            if (threeArg != null) {
                threeArg.setAccessible(true);
                Object result2 = threeArg.invoke(spider, converted[0], converted[1], "1");
                json = result2 == null ? null : String.valueOf(result2);
                if (json != null) {
                    Log.i(TAG, "searchContent fallback to 3-arg version succeeded for " + target.api);
                    d("searchContent fallback: %s -> 3-arg successful", target.api);
                }
            }
        }

        return json;
    }
    private Object[] callProxy(LoadedSpider target, String url) throws Exception {
        Map<String, String> params = new HashMap<>();
        params.put("url", url);
        Method method = target.spider.getClass().getMethod("proxy", Map.class);
        Object result = method.invoke(target.spider, params);
        if (result instanceof Object[]) {
            return (Object[]) result;
        }
        return new Object[0];
    }

    private static boolean isAssignable(Class<?>[] types, Object[] args) {
        if (types.length != args.length) return false;
        for (int i = 0; i < types.length; i++) {
            if (args[i] == null) continue;
            Class<?> type = types[i];
            if (type.isPrimitive()) {
                if (type == boolean.class && !(args[i] instanceof Boolean)) return false;
                if (type == int.class && !(args[i] instanceof Integer)) return false;
                if (type == long.class && !(args[i] instanceof Long)) return false;
                if (type == double.class && !(args[i] instanceof Double)) return false;
                continue;
            }
            if (!type.isInstance(args[i])) {
                // Map 形参（如 HashMap）接受 JS 对象转换来的 Map
                if (Map.class.isAssignableFrom(type) && args[i] instanceof Map) continue;
                // List 形参（如 vipFlags）接受 JS 数组转换来的 List
                if (List.class.isAssignableFrom(type) && args[i] instanceof List) continue;
                return false;
            }
        }
        return true;
    }

    /** 宽松转换：把 JS 侧过来的值按目标参数类型装箱 */
    private static Object[] convertArgs(Class<?>[] types, Object[] args) {
        Object[] out = new Object[args.length];
        for (int i = 0; i < args.length; i++) {
            Object arg = args[i];
            Class<?> type = i < types.length ? types[i] : String.class;
            if (arg == null) {
                out[i] = type.isPrimitive() ? defaultOf(type) : null;
                continue;
            }
            if (type.isInstance(arg)) {
                out[i] = arg;
                continue;
            }
            // 目标形参是 Map（如 categoryContent 的 HashMap）：JS 对象直接可用
            if (Map.class.isAssignableFrom(type) && arg instanceof Map) {
                out[i] = arg;
                continue;
            }
            // 目标形参是 List（如 playerContent 的 vipFlags）：JS 数组转换来的 List 直接可用
            if (List.class.isAssignableFrom(type) && arg instanceof List) {
                out[i] = arg;
                continue;
            }
            if (type == boolean.class || type == Boolean.class) {
                out[i] = Boolean.parseBoolean(String.valueOf(arg)) || "1".equals(String.valueOf(arg));
            } else if (type == int.class || type == Integer.class) {
                out[i] = parseIntOr(String.valueOf(arg), 0);
            } else if (type == long.class || type == Long.class) {
                out[i] = parseLongOr(String.valueOf(arg), 0L);
            } else if (type == double.class || type == Double.class) {
                out[i] = parseDoubleOr(String.valueOf(arg), 0d);
            } else {
                out[i] = String.valueOf(arg);
            }
        }
        return out;
    }

    private static Object defaultOf(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class) return 0;
        if (type == long.class) return 0L;
        if (type == double.class) return 0d;
        return null;
    }

    private static int parseIntOr(String value, int fallback) {
        try {
            return Integer.parseInt(value.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    private static long parseLongOr(String value, long fallback) {
        try {
            return Long.parseLong(value.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    private static double parseDoubleOr(String value, double fallback) {
        try {
            return Double.parseDouble(value.trim());
        } catch (Exception e) {
            return fallback;
        }
    }

    /**
     * jar 落盘：`filesDir/spider-jars/{md5}.jar`，已存在则跳过下载。
     *
     * 带重试：实测 z.wiki 首次连接 30s 超时（复测即 200）、kstore 系域名间歇 DNS 失败。
     * 之前一次失败就让整个订阅几十个站全挂（用户感知「导入成功但都播放不了」），
     * 这里对「瞬时错误」重试 {@link #JAR_DOWNLOAD_ATTEMPTS} 次并递增退避。
     * HTTP 4xx（除 408/429）与 md5 不匹配属于确定性失败，不重试。
     */
    private File ensureJarFile(Context context, String url, String expectedMd5) throws Exception {
        String name = md5Of(url) + ".jar";
        File dir = new File(context.getFilesDir(), "spider-jars");
        // F1：`!exists() && !mkdirs()` 是非原子的 check-then-act。并发扇出下另一个线程
        // 可能刚把目录建好，本线程的 mkdirs() 因此返回 false —— 真机实测真首装这里抛出 4 次，
        // 而竞争线程 5.2 秒后成功建好目录。抛出点又在下载重试循环之外，一次竞态就把源判死。
        // 参照 prepareGuardWorkDirs 的容忍口径：mkdirs 失败后复查 exists()，仍不存在才算失败。
        if (!dir.exists() && !dir.mkdirs() && !dir.exists()) {
            throw new IllegalStateException("cannot create spider-jars dir");
        }
        // F2：同一 jar 的「查缓存 → 下载 → rename」整段串行，见 jarLocks 注释
        synchronized (jarLocks.computeIfAbsent(name, key -> new Object())) {
            return ensureJarFileLocked(context, url, expectedMd5, dir, name);
        }
    }

    /** F2：`ensureJarFile` 的临界区（调用方必须已持有该 jar 名的锁） */
    private File ensureJarFileLocked(Context context, String url, String expectedMd5, File dir, String name) throws Exception {
        File jar = new File(dir, name);
        if (jar.exists() && jar.length() > 0) {
            // P0-B: 缓存命中也要验 ZIP magic。死域名常返回 HTML 跳转页（实测 114 字节），
            // 之前会被当 jar 落盘并长期缓存，之后每次加载都失败且错误信息误导。
            if (!hasZipMagic(jar)) {
                Log.w(TAG, "cached jar is not a valid zip, dropping: " + name);
                if (!jar.delete()) Log.w(TAG, "cannot delete invalid cached jar");
            } else if (expectedMd5 == null || expectedMd5.equalsIgnoreCase(md5OfFile(jar))) {
                return jar;
            } else {
                Log.w(TAG, "cached jar md5 mismatch, re-download");
                if (!jar.delete()) {
                    throw new IllegalStateException("cannot delete stale jar");
                }
            }
        }

        Exception lastError = null;
        for (int attempt = 1; attempt <= JAR_DOWNLOAD_ATTEMPTS; attempt++) {
            try {
                downloadJar(url, expectedMd5, dir, name, jar);
                Log.i(TAG, "downloaded jar: " + url + (attempt > 1 ? " (attempt " + attempt + ")" : ""));
                return jar;
            } catch (Exception e) {
                lastError = e;
                if (!isRetriableDownloadError(e) || attempt == JAR_DOWNLOAD_ATTEMPTS) break;
                long backoff = JAR_RETRY_BACKOFF_MS * attempt;
                Log.w(TAG, "jar download failed (attempt " + attempt + "/" + JAR_DOWNLOAD_ATTEMPTS
                        + "), retry in " + backoff + "ms: " + e.getMessage());
                try {
                    Thread.sleep(backoff);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        throw lastError != null ? lastError : new IllegalStateException("jar download failed");
    }

    /** 单次下载尝试；成功后临时文件已 rename 为最终 jar */
    private void downloadJar(String url, String expectedMd5, File dir, String name, File jar) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 13) PeanutMov");
        // F2：temp 名带唯一后缀——即便有锁之外的入口或上一版本的历史残留，也不会互踩同一个文件
        File temp = new File(dir, name + "." + System.nanoTime() + ".tmp");
        try {
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new HttpStatusException(status);
            }
            if (conn.getContentLength() > MAX_JAR_BYTES) {
                throw new IllegalStateException("jar too large");
            }
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(temp)) {
                byte[] buffer = new byte[16384];
                long total = 0;
                int read;
                while ((read = in.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_JAR_BYTES) {
                        throw new IllegalStateException("jar too large");
                    }
                    out.write(buffer, 0, read);
                }
            }
            if (expectedMd5 != null && !expectedMd5.equalsIgnoreCase(md5OfFile(temp))) {
                if (!temp.delete()) {
                    Log.w(TAG, "cannot delete mismatched temp jar");
                }
                throw new SecurityException("jar md5 mismatch");
            }
            // P0-B: 内容必须是 ZIP。死域名/防盗链会返回 HTML 或 200 空页，
            // 不校验就会把垃圾长期缓存成"已下载的 jar"。
            if (!hasZipMagic(temp)) {
                long size = temp.length();
                if (!temp.delete()) Log.w(TAG, "cannot delete non-zip temp jar");
                throw new java.io.IOException("下载内容不是有效 jar（" + size + " 字节，疑似 HTML/跳转页）：" + url);
            }
            if (!temp.renameTo(jar)) {
                throw new IllegalStateException("cannot save jar");
            }
            // 新下载落盘即只读（纵深防御）：失败不阻断，加载前 A 方案会兜底。
            if (!jar.setReadOnly()) {
                Log.w(TAG, "failed to setReadOnly on downloaded jar: " + jar.getAbsolutePath());
            }
        } finally {
            conn.disconnect();
            // F2：rename 成功后 temp 已不在；还存在说明这次尝试中途失败，清掉避免在 filesDir 堆积
            if (temp.exists() && !temp.delete()) {
                Log.w(TAG, "cannot remove leftover temp jar: " + temp.getName());
            }
        }
    }

    /** 一次性清扫标记：历史版本的污染 jar 只需清理一次 */
    private final AtomicBoolean cachePurged = new AtomicBoolean(false);

    /**
     * 清扫历史遗留的污染 jar 缓存。
     *
     * P0-B 只在「该源被重新加载」时才校验，用户设备上已落盘的假 jar / 半截下载
     * 会长期残留（实测真机上有 114 字节 HTML 跳转页和 central-directory 损坏的包）。
     * 首次加载任意源时顺带全量扫一遍 `spider-jars/`，把非 ZIP 的文件删掉——
     * 下次用到该源会自动重新下载。
     *
     * 只删「明显不是 jar」的文件，不动 ABI 不符或内容有效的 jar（那些是源本身的问题）。
     */
    private void purgeCorruptJarCache(Context context) {
        if (!cachePurged.compareAndSet(false, true)) return;
        File dir = new File(context.getFilesDir(), "spider-jars");
        File[] files = dir.listFiles();
        if (files == null) return;
        int removed = 0;
        for (File file : files) {
            String name = file.getName();
            if (!name.endsWith(".jar") || !file.isFile()) continue;
            if (hasZipMagic(file)) continue;
            long size = file.length();
            if (file.delete()) {
                removed++;
                jarCache.values().removeIf(cached -> cached.getName().equals(name));
                Log.w(TAG, "purged corrupt jar cache: " + name + " (" + size + " bytes)");
            } else {
                Log.w(TAG, "cannot delete corrupt jar: " + name);
            }
        }
        if (removed > 0) Log.i(TAG, "purged " + removed + " corrupt jar file(s)");
    }

    /** 校验文件头是否为 ZIP magic（`PK\x03\x04` / 空包 `PK\x05\x06`） */    private static boolean hasZipMagic(File file) {
        if (!file.exists() || file.length() < 4) return false;
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            int b0 = raf.read();
            int b1 = raf.read();
            int b2 = raf.read();
            int b3 = raf.read();
            if (b0 != 'P' || b1 != 'K') return false;
            return (b2 == 3 && b3 == 4) || (b2 == 5 && b3 == 6) || (b2 == 7 && b3 == 8);
        } catch (Exception e) {
            Log.w(TAG, "zip magic check failed: " + file.getName(), e);
            return false;
        }
    }

    /** 瞬时错误（网络/超时/5xx/408/429）可重试；4xx 与 md5 不符是确定性的，重试没意义 */
    private static boolean isRetriableDownloadError(Exception e) {
        if (e instanceof SecurityException) return false; // md5 mismatch
        if (e instanceof HttpStatusException) {
            int status = ((HttpStatusException) e).status;
            return status == 408 || status == 429 || status >= 500;
        }
        String message = e.getMessage();
        if (message != null && message.contains("jar too large")) return false;
        // 内容不是 zip：源站返回的是 HTML/跳转页，重试同样结果，直接判死
        if (message != null && message.contains("不是有效 jar")) return false;
        // IOException / SocketTimeout / UnknownHost / SSLException 等一律按瞬时处理
        return true;
    }

    /** 带 HTTP 状态码的下载失败，供重试策略判断 */
    private static final class HttpStatusException extends java.io.IOException {
        final int status;

        HttpStatusException(int status) {
            super("HTTP " + status);
            this.status = status;
        }
    }

    private static String md5Of(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("MD5");
            byte[] bytes = digest.digest(value.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) {
                sb.append(Character.forDigit((b >> 4) & 0xF, 16));
                sb.append(Character.forDigit(b & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return String.valueOf(value.hashCode());
        }
    }

    /** 隔离签名用的构件指纹（md5 of 文件内容）。#89 的崩溃现场章也要用它把 jar 文件名 hash 换算过来。 */
    static String md5OfFile(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("MD5");
        try (InputStream in = new java.io.FileInputStream(file)) {
            byte[] buffer = new byte[16384];
            int read;
            while ((read = in.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : digest.digest()) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

}
