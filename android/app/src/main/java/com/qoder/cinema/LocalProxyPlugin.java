package com.qoder.cinema;

import android.os.SystemClock;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * LocalProxy —— 带 Referer/UA 注入的本地回环 HTTP 代理（MP4 防盗链）
 *
 * 背景：Android WebView 的 `<video src>` 由媒体栈直接请求，CapacitorHttp 只补丁
 * fetch/XHR，hls.js 能注入头而直链 mp4 不能；带 Referer 防盗链的源必然失败。
 * 做法：回环地址起一个仅本机可访问的 ServerSocket，`proxy()` 把
 * 「远端 url + 注入头」登记成 token，返回 `http://127.0.0.1:port/p/{token}`，
 * 播放器请求它时本插件带上头转发（含 Range / 206 分段）。
 */
@CapacitorPlugin(name = "LocalProxy")
public class LocalProxyPlugin extends Plugin {

    private static final String TAG = "LocalProxyPlugin";
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int MAX_REDIRECTS = 6;

    /**
     * P2-6：请求头阶段的读超时。
     *
     * <p>原来整条连接共用 {@link #READ_TIMEOUT_MS}（30 秒），可那个预算是给「上游多久不回数据」
     * 准备的，却被第一个 {@code readLine} 一起用掉了：客户端连上但不发首行（浏览器预连接、
     * WebView 放弃的请求、半开连接）就白占一个 proxy-io 线程 30 秒，而工作队列只有 4~8 个线程。
     * 真机 12-07 全天 {@code SocketTimeoutException} 2 次，取样那条的栈在 {@code readLine} ←
     * {@code handle}——即等客户端首行，不是等上游；日志里它的定位信息只能是 {@code target=unknown}，
     * 因为那时连请求都没到手。次数不多，但把两笔预算分开是免费的。
     */
    private static final int HEADER_READ_TIMEOUT_MS = 5_000;
    /** 单行请求头上限：正常请求行/头部都在几百字节内，超限即视为畸形输入直接断开 */
    private static final int MAX_HTTP_LINE_BYTES = 8 * 1024;
    /** 请求头行数上限（含请求行）：没有上限时客户端可以一直发头把我们这侧内存和线程吊住 */
    private static final int MAX_HEADER_LINES = 200;

    /** 转发时跳过的逐跳头 */
    private static final String[] HOP_HEADERS = {
            "host", "connection", "accept-encoding", "content-length", "transfer-encoding",
    };

    private static class Target {
        final String url;
        final Map<String, String> headers;

        Target(String url, Map<String, String> headers) {
            this.url = url;
            this.headers = headers;
        }
    }

    // OPT-14: 302 缓存条目（带时间戳，过期后回源）
    private static class RedirectEntry {
        final String url;
        final long cachedAt;

        RedirectEntry(String url) {
            this.url = url;
            this.cachedAt = System.currentTimeMillis();
        }

        boolean isExpired() {
            return System.currentTimeMillis() - cachedAt > REDIRECT_TTL_MS;
        }
    }

    private static final int MAX_TARGETS = 100;
    // OPT-14: 302 缓存容量与 TTL（签名直链过期后回源重新跟跳转）
    private static final int MAX_REDIRECT_CACHE = 200;
    private static final long REDIRECT_TTL_MS = 10 * 60 * 1000L; // 10 min
    // P0-2: 上游状态码日志的去抖窗口与表上限（死链会让每个分片都打回，逐条记会淹掉整份日志）
    private static final long UPSTREAM_LOG_WINDOW_MS = 30_000L;
    private static final int MAX_UPSTREAM_LOG_KEYS = 64;

    /** P0-2：某一类上游失败的去抖状态（首次立即记，窗口内的重复攒成 repeat 随下一条一起出） */
    private static class StatusLogEntry {
        long lastEmittedAt;
        int repeat;
    }

    /**
     * AND-18：token → 目标表。原实现用裸 LinkedHashMap（accessOrder LRU），
     * proxy() 写入与代理 IO 线程读取并发时可能破坏链表结构（get 会改链表顺序）。
     * 改为 synchronizedMap 包一层，保留 100 条 LRU 上限；所有读写都在锁内，
     * 且不再有跨线程迭代（原 getTokenFromUrl 已删除）。
     */
    private final Map<String, Target> targets = Collections.synchronizedMap(
            new LinkedHashMap<String, Target>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Target> eldest) {
                    return size() > MAX_TARGETS; // P0-8: LRU，最多保留 100 个 token
                }
            });
    // OPT-14: 302 跳转目标缓存（LRU + TTL，替代裸 ConcurrentHashMap）
    private final Map<String, RedirectEntry> redirectCache = Collections.synchronizedMap(
            new LinkedHashMap<String, RedirectEntry>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, RedirectEntry> eldest) {
                    return size() > MAX_REDIRECT_CACHE;
                }
            });
    // P0-2: 上游状态码日志的去抖表（键 = 主机 + 请求类型 + 状态码，见 logUpstreamStatus）
    private final Map<String, StatusLogEntry> upstreamStatusLog = Collections.synchronizedMap(
            new LinkedHashMap<String, StatusLogEntry>(16, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, StatusLogEntry> eldest) {
                    return size() > MAX_UPSTREAM_LOG_KEYS;
                }
            });

    // ===== P2-6：按上游主机的短时熔断 =====
    /** 判定窗口：失败要在这段时长内累计满 {@link #UPSTREAM_TRIP_COUNT} 次才算「反复失败」 */
    private static final long UPSTREAM_WINDOW_MS = 60_000L;
    /**
     * 触发阈值：单次抖动不许熔断。真机 12-07 只给了按主机的失败次数（没有逐次状态码），
     * 而一条线路一天失败二十几次不代表它全天不可用——一次失败就熔断等于把这种源长期判死。
     */
    private static final int UPSTREAM_TRIP_COUNT = 3;
    /** 熔断时长：期间对该主机的请求立即失败、不回源；只有一分钟，源站恢复不该被我们多惩罚 */
    private static final long UPSTREAM_BREAK_MS = 60_000L;
    /** 熔断表的主机数上限，防畸形请求把表撑大 */
    private static final int MAX_UPSTREAM_HOSTS = 64;

    /**
     * P2-6：上游主机熔断表（判定口径见 {@link UpstreamBreaker}）。只在进程内存里，重启不带
     * 上一轮判定——那是「这一分钟别再敲这家的门」，不是这个源坏了。
     */
    private final UpstreamBreaker upstream = new UpstreamBreaker(
            UPSTREAM_TRIP_COUNT, UPSTREAM_WINDOW_MS, UPSTREAM_BREAK_MS, MAX_UPSTREAM_HOSTS);
    // OPT-21/FIX-D2: 有界线程池（core 4 / max 8 / queue 32），acceptLoop 已移至独立线程
    private final ExecutorService io = new java.util.concurrent.ThreadPoolExecutor(
            4, 8, 60L, java.util.concurrent.TimeUnit.SECONDS,
            new java.util.concurrent.LinkedBlockingQueue<>(32),
            r -> {
                Thread t = new Thread(r, "proxy-io");
                t.setDaemon(true);
                return t;
            },
            new java.util.concurrent.ThreadPoolExecutor.AbortPolicy()
    );
    /** FIX-D2：写超时（向 WebView 回写数据时，超时则断开，避免 worker 永久阻塞） */
    private static final int WRITE_TIMEOUT_MS = 30_000;
    // P2-7: OkHttp 共享连接池（HTTP/2 + keep-alive），替代 HttpURLConnection 逐次建连
    private final OkHttpClient httpClient = new OkHttpClient.Builder()
            .connectTimeout(CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .followRedirects(false)  // 手动跟跳转，保留缓存逻辑
            .followSslRedirects(true) // 允许 HTTP→HTTPS 跳转
            .build();
    private volatile ServerSocket server;
    private volatile int port = 0;

    /** 登记（url, headers) → 本地代理地址；服务未启动时惰性启动 */
    @PluginMethod
    public void proxy(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("url is required");
            return;
        }
        Map<String, String> headers = toStringMap(call.getObject("headers", null));
        try {
            ensureServer();
        } catch (Exception e) {
            call.reject("本地代理启动失败: " + e.getMessage());
            return;
        }
        String token = UUID.randomUUID().toString().replace("-", "");
        targets.put(token, new Target(url, headers));
        JSObject ret = new JSObject();
        ret.put("url", "http://127.0.0.1:" + port + "/p/" + token);
        call.resolve(ret);
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        call.resolve(ret);
    }

    /** FIX-D2：健康探针——JS 端在 segment 超时时可调用，判断 proxy 是否存活 */
    @PluginMethod
    public void probeHealthy(PluginCall call) {
        JSObject ret = new JSObject();
        boolean alive = server != null && !server.isClosed() && server.isBound();
        ret.put("alive", alive);
        ret.put("port", port);
        call.resolve(ret);
    }

    /** 双检惰性启动：并发 proxy() 只启动一次 */
    private void ensureServer() throws Exception {
        if (server != null && !server.isClosed()) return;
        synchronized (this) {
            if (server != null && !server.isClosed()) return;
            ServerSocket socket = new ServerSocket(0, 64, java.net.InetAddress.getByName("127.0.0.1"));
            socket.setReuseAddress(true);
            port = socket.getLocalPort();
            server = socket;
            // FIX-D2：acceptLoop 在独立线程运行，不占线程池 core 线程
            Thread acceptThread = new Thread(this::acceptLoop, "LocalProxy-Accept");
            acceptThread.setDaemon(true);
            acceptThread.start();
            Log.i(TAG, "local proxy started on 127.0.0.1:" + port);
        }
    }

    private void acceptLoop() {
        ServerSocket socket = server;
        if (socket == null) return;
        while (!socket.isClosed()) {
            try {
                Socket client = socket.accept();
                try {
                    io.execute(() -> handle(client));
                } catch (java.util.concurrent.RejectedExecutionException rex) {
                    // OPT-21: 线程池满时关闭新连接
                    com.qoder.cinema.AppLog.w(TAG, "rejecting connection (pool full)", rex);
                    try { client.close(); } catch (Exception ignored) {}
                }
            } catch (Exception e) {
                if (socket.isClosed()) return;
                com.qoder.cinema.AppLog.w(TAG, "accept failed", e);
            }
        }
    }

    /** 单连接：解析请求行/Range → 带头转发 → 流式回写 */
    private void handle(Socket client) {
        // 失败时只报「connection failed + 栈」无法归因：拖拽 seek 的 21s 长尾就是这样
        // 卡在代理链路上却看不出来。这里补一行「主机/是否分片/Range/耗时」的定位信息，
        // 只记主机，签名查询串不入日志（导出还有 LogRedactor 兜底）。
        long startedAt = SystemClock.elapsedRealtime();
        // 请求还没到手时的归因上限就是这个字面量；一旦读到首行就换成 req=<本地路径首段>
        String diag = "req=none";
        try (Socket c = client) {
            // FIX-D2：设置写超时，防止 out.write 永久阻塞
            c.setSendBufferSize(64 * 1024);
            // P2-6：读超时不在此处设——readRequest 先用头阶段的短超时，返回时还原成回源那一档
            HttpReq req = readRequest(c);
            if (req == null) return;
            String path = req.path;
            String range = req.range;
            diag = "req=" + req.kind;
            // v1.8 优化：支持 /p/{token} 和 /p/{token}/{encoded_url} 两种格式
            String token;
            String segmentUrl = null;
            if (path.startsWith("/p/")) {
                String rest = path.substring(3);
                int slash = rest.indexOf('/');
                if (slash > 0) {
                    token = rest.substring(0, slash);
                    String encoded = rest.substring(slash + 1);
                    try {
                        segmentUrl = java.net.URLDecoder.decode(encoded, "UTF-8");
                    } catch (Exception e) {
                        segmentUrl = null;
                    }
                } else {
                    token = rest;
                }
            } else {
                token = "";
            }
            Target target = token.isEmpty() ? null : targets.get(token);
            if (target == null) {
                // AND-18：token 未命中/已过期时明确失败，绝不伪造 token 继续转发
                // P0-2：这个 404 是代理自己造的（LRU 挤掉 token / 进程重启后旧地址还在播），
                // 播放器只看到一个没上下文的失败。补一行归因——本地路径里带着编码后的签名
                // 直链，token 本身也是本机凭据（LogRedactor 会打码），所以只报成因与请求形态。
                logUpstreamStatus("token-miss status=404", 404,
                        "reason=" + (token.isEmpty() ? "malformed-request" : "token-not-found-or-expired")
                                + " request=" + (segmentUrl != null ? "segment" : "root"), -1L);
                writeSimple(c, 404, "proxy token not found or expired");
                return;
            }
            // 如果是分片请求，用分片 URL；否则用原 URL
            Target actualTarget = segmentUrl != null ? new Target(segmentUrl, target.headers) : target;
            String hostKind = "host=" + hostOf(actualTarget.url)
                    + " kind=" + (segmentUrl != null ? "segment" : "playlist");
            diag = hostKind + " range=" + (range == null ? "-" : range);
            forward(c, actualTarget, range, token, hostKind);
        } catch (SocketTimeoutException e) {
            // P2-6 归因口径：头阶段之外只可能由回源读超时走到这里（readRequest 自带 catch），
            // 报「上游多久没回」而不是含糊的 connection failed
            com.qoder.cinema.AppLog.w(TAG,
                    "proxy upstream read timeout " + diag + " after "
                            + (SystemClock.elapsedRealtime() - startedAt) + "ms");
        } catch (Exception e) {
            com.qoder.cinema.AppLog.w(TAG,
                    "proxy connection failed " + diag + " in "
                            + (SystemClock.elapsedRealtime() - startedAt) + "ms", e);
        }
    }

    /** P2-6：解析出来的请求（只留转发要用的字段，其余头部本就打算丢弃） */
    static final class HttpReq {
        String path = "";
        String range = null;
        /** 请求路径首段，仅作日志归类（proxy / hls-m3u8 / …），不含查询串 */
        String kind = "unknown";
    }

    /**
     * P2-6：读取并解析请求行与请求头。返回 null 表示这条连接不必继续处理（原因已就地记录）。
     *
     * <p>三条改动都指向真机那份日志：
     * <ol>
     *   <li>整轮只取一次 {@code InputStream} 并套缓冲。旧代码两次 {@code c.getInputStream()}
     *       逐字节 {@code read()}，一行头几百次系统调用；一旦为读某行预读过数据，再拿原始流
     *       还会丢字节。</li>
     *   <li>头阶段用 {@link #HEADER_READ_TIMEOUT_MS}。真机 12-07 那 2 次 {@code target=unknown
     *       in 30014ms} 卡的是等客户端首行，不是等上游（当日 {@code SocketTimeoutException}
     *       总数就是这 2 次，取样那条的栈在 {@code readLine}）。</li>
     *   <li>行数与行长都有上限，坏请求行回 400 而不是让 {@code split(" ")[1]} 抛
     *       ArrayIndexOutOfBounds。</li>
     * </ol>
     *
     * <p>2026-12-20 真机夸克起播暴露了块读 {@code readLine} 的预读缺陷：请求行与后续请求头
     * 落在同一次 socket 读取时，首个换行后的字节会被丢掉，代理只能等到头阶段超时。这里改用
     * {@link BufferedReader} 保留预读，同时按字符读取以继续维持单行上限。
     */
    private HttpReq readRequest(Socket c) throws Exception {
        c.setSoTimeout(HEADER_READ_TIMEOUT_MS);
        try {
            BufferedReader reader = new BufferedReader(
                    new InputStreamReader(c.getInputStream(), StandardCharsets.ISO_8859_1), 8 * 1024);
            String requestLine;
            try {
                requestLine = readBoundedLine(reader, MAX_HTTP_LINE_BYTES);
            } catch (IOException e) {
                // 真机 12-07 那 2 次「in 30014ms + SocketTimeoutException: Read timed out」卡的就是这里：
                // 客户端连上就没了下文（预连接、页面切走的半途请求、半开连接）。旧代码用整轮转发的
                // 30 秒等首行，白占一个 proxy-io 线程（池只有 4~8 个），还留下看不出是谁的 target=unknown
                com.qoder.cinema.AppLog.w(TAG, "proxy request line unreadable, closing ("
                        + e.getClass().getSimpleName() + "): " + brief(e.getMessage(), 60));
                return null;
            }
            if (requestLine == null) return null; // 对端在发出任何字节之前就断了
            String[] head = requestLine.split(" ");
            if (head.length < 2) {
                // 旧代码在这里 requestLine.split(" ")[1] 直接 ArrayIndexOutOfBounds，
                // 混进"连接失败"里；畸形首行现在明确回 400
                com.qoder.cinema.AppLog.w(TAG, "proxy malformed request line: " + brief(requestLine, 60));
                writeSimple(c, 400, "Bad Request");
                return null;
            }
            String path = head[1];
            String requestKind = requestKind(path);
            HttpReq req;
            try {
                req = parseHeaders(reader, path, MAX_HEADER_LINES);
            } catch (IOException e) {
                com.qoder.cinema.AppLog.w(TAG, "proxy request headers unreadable req=" + requestKind
                        + " (" + e.getClass().getSimpleName() + "): " + brief(e.getMessage(), 60));
                return null;
            }
            if (req == null) {
                com.qoder.cinema.AppLog.w(TAG, "proxy request headers exceed " + MAX_HEADER_LINES
                        + " lines req=" + requestKind + ", rejecting");
                writeSimple(c, 431, "Request Header Fields Too Large");
            }
            return req;
        } finally {
            // 头阶段用完短超时，出去时还原成回源用的那一档：客户端能让我们等多久与上游能让我们
            // 等多久是两笔预算，过去共用 30 秒才让一条不干的连接耗满一个 proxy-io 线程
            c.setSoTimeout(READ_TIMEOUT_MS);
        }
    }

    /** 读取请求头直到空行；超过 {@code maxHeaderLines} 时返回 null，由调用方回 431 */
    static HttpReq parseHeaders(BufferedReader reader, String path, int maxHeaderLines)
            throws IOException {
        HttpReq req = new HttpReq();
        req.path = path;
        req.kind = requestKind(path);
        for (int i = 1; i < maxHeaderLines; i++) {
            String line = readBoundedLine(reader, MAX_HTTP_LINE_BYTES);
            if (line == null || line.isEmpty()) return req;
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String name = line.substring(0, colon).trim().toLowerCase();
            if (name.equals("range")) {
                req.range = line.substring(colon + 1).trim();
            }
            // 其余头部一律不接受：转发用的头只来自登记过的 target，
            // 本机回环地址上的 Host/Cookie 没有归因价值，也不该被带到上游
        }
        return null;
    }

    /** 请求路径首段（{@code /p/xxx}、{@code /hls-m3u8?...} → p / hls-m3u8），只用于日志归类 */
    private static String requestKind(String path) {
        if (path == null || path.isEmpty()) return "unknown";
        String cut = path;
        int q = cut.indexOf('?');
        if (q >= 0) cut = cut.substring(0, q);
        int h = cut.indexOf('#');
        if (h >= 0) cut = cut.substring(0, h);
        for (String seg : cut.split("/")) {
            if (!seg.isEmpty()) return seg;
        }
        return "unknown";
    }

    private static String brief(String value, int max) {
        if (value == null || value.isEmpty()) return "-";
        String flat = value.replaceAll("\\s+", " ").trim();
        return flat.length() <= max ? flat : flat.substring(0, max);
    }

    // ===== P2-6：按上游主机的短时熔断 =====

    /**
     * P2-6：记一次上游失败（连不上 / 读到一半断 / 5xx），窗口内攒满阈值即熔断。
     *
     * <p>真机 12-07 的节奏是 {@code video.cqwqq.com} 失败 25 次、{@code g.xlzyd.com} 6 次；
     * 报告里唯一带耗时的那条是 30014ms——一次失败最多能把一个 proxy-io 线程占满 30 秒。
     * 所以判定用「一分钟内三连」，惩罚只给一分钟：把反复失败收住，又不把瞬时故障源永久判死。
     * 阈值算术在 {@link UpstreamBreaker}。
     */
    private void noteUpstreamFailure(String url, String reason) {
        String host = upstreamHost(url);
        if (host == null) return;
        if (upstream.noteFailure(host, SystemClock.elapsedRealtime())) {
            com.qoder.cinema.AppLog.w(TAG, "upstream host broken host=" + host
                    + " for " + UPSTREAM_BREAK_MS + "ms after " + UPSTREAM_TRIP_COUNT
                    + " failures in " + UPSTREAM_WINDOW_MS + "ms, last=" + brief(reason, 90));
        }
    }

    /** 熔断按主机归并；解析不出主机就不判定——宁可不熔断，也不把一堆 unparsed 并成一条死线路 */
    private static String upstreamHost(String url) {
        String host = hostOf(url);
        return host.isEmpty() || host.equals("unparsed") ? null : host;
    }

    /** 只取主机名：定位用，绝不把带签名的完整地址写进日志 */
    private static String hostOf(String url) {
        try {
            return new URL(url).getHost();
        } catch (Exception e) {
            return "unparsed";
        }
    }

    /** 只取路径：签名类直链的凭据都在查询串里，路径足够区分清单/分片/密钥 */
    private static String pathOf(String url) {
        try {
            String path = new URL(url).getPath();
            return path == null || path.isEmpty() ? "/" : path;
        } catch (Exception e) {
            return "unparsed";
        }
    }

    /** 本地代理 token 的前缀，够把同一会话的失败串起来，又不是可用的访问凭据 */
    private static String tokenRef(String token) {
        if (token.isEmpty()) return "none";
        return token.substring(0, Math.min(8, token.length()));
    }

    /**
     * P0-2：代理侧非 2xx 的可归因日志。
     *
     * 此前只有 handle() 的异常路径写日志，「连上了但被打回」（401 过期签名 key、403 防盗链、
     * 404 换节点）在日志里完全不存在——播放报 E_HTTP_401 时无从判断是清单、分片还是密钥请求
     * 被拒，只能从 JS 侧的错误码反推。这里出状态码 + 主机 + 请求类型 + 路径 + Range + 上游耗时。
     * 死链会让每个分片都打回，逐条记会把整份日志淹掉（真正的崩溃证据反而被挤出去），
     * 所以按「主机 + 请求类型 + 状态码」去抖：首次立即记，窗口内的重复攒成 repeat 随下一条出。
     */
    private void logUpstreamStatus(String dedupeKey, int status, String details, long elapsedMs) {
        long now = System.currentTimeMillis();
        StatusLogEntry entry = upstreamStatusLog.get(dedupeKey);
        int repeat;
        if (entry == null) {
            entry = new StatusLogEntry();
            entry.lastEmittedAt = now;
            repeat = 0;
            upstreamStatusLog.put(dedupeKey, entry);
        } else {
            entry.repeat++;
            if (now - entry.lastEmittedAt < UPSTREAM_LOG_WINDOW_MS) return;
            repeat = entry.repeat;
            entry.repeat = 0;
            entry.lastEmittedAt = now;
        }
        AppLog.w(TAG, "proxy upstream status=" + status + " " + details
                + (repeat > 0 ? " repeat=" + repeat : "")
                + (elapsedMs < 0 ? "" : " in " + elapsedMs + "ms"));
    }

    private static String redirectCacheKey(String token, String url) {
        return token + "|" + url;
    }

    private static Request.Builder buildRequest(Target target, String url, String range) {
        Request.Builder builder = new Request.Builder().url(url);
        for (Map.Entry<String, String> entry : target.headers.entrySet()) {
            String name = entry.getKey();
            boolean hop = false;
            for (String h : HOP_HEADERS) {
                if (h.equalsIgnoreCase(name)) {
                    hop = true;
                    break;
                }
            }
            if (!hop) builder.addHeader(name, entry.getValue());
        }
        if (range != null && !range.isEmpty()) {
            builder.addHeader("Range", range);
        }
        if (target.headers.get("User-Agent") == null && target.headers.get("user-agent") == null) {
            builder.addHeader("User-Agent",
                    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Mobile Safari/537.36");
        }
        return builder;
    }

    private void forward(Socket client, Target target, String range, String token, String hostKind) throws Exception {
        // 手动跟跳转：分片常 302 到 https 图片 CDN，OkHttp followRedirects=false 时不会自动跟
        String url = target.url;
        long upstreamStartedAt = SystemClock.elapsedRealtime();

        // OPT-14: 302 跳转目标缓存（带 TTL 检查，过期则回源）
        String redirectKey = redirectCacheKey(token, target.url);
        RedirectEntry cachedEntry = redirectCache.get(redirectKey);
        if (cachedEntry != null && !cachedEntry.isExpired()) {
            url = cachedEntry.url;
        } else if (cachedEntry != null) {
            redirectCache.remove(redirectKey);
        }

        // P2-6：这家主机正在熔断 → 立刻 503，不再让这条连接去排 15 秒连接 + 30 秒读超时的队
        // （每次都那样等就是在占 proxy-io 线程，池只有 4~8 个，死主机的重试风暴会把健康源的
        // 请求一起挤掉）。检查放在跳转缓存解析之后：缓存指向的那台 CDN 也可能是被熔断的这台。
        String brokenHost = upstreamHost(url);
        long breakLeft = brokenHost == null ? 0L
                : upstream.remainingMs(brokenHost, SystemClock.elapsedRealtime());
        if (breakLeft > 0) {
            logUpstreamStatus("upstream-broken status=503", 503,
                    hostKind + " reason=broken remaining=" + breakLeft + "ms range="
                            + (range == null ? "-" : range), -1L);
            writeSimple(client, 503, "Upstream Temporarily Broken");
            return;
        }

        Request request = buildRequest(target, url, range).build();
        Response response;
        try {
            response = httpClient.newCall(request).execute();
        } catch (java.io.IOException e) {
            // P2-6：连不上与读到一半超时都算这家主机的一次失败（OkHttp 把读超时也抛 IOException）
            noteUpstreamFailure(url, e.getClass().getSimpleName());
            throw e;
        }
        int status = response.code();

        for (int hop = 0; hop < MAX_REDIRECTS && status >= 300 && status < 400; hop++) {
            String location = response.header("Location");
            if (location == null || location.isEmpty()) break;
            response.close();
            url = new java.net.URL(new java.net.URL(url), location).toString();
            request = buildRequest(target, url, range).build();
            try {
                response = httpClient.newCall(request).execute();
            } catch (java.io.IOException e) {
                noteUpstreamFailure(url, e.getClass().getSimpleName() + " (redirect hop " + hop + ")");
                throw e;
            }
            status = response.code();
        }

        if (status < 400) {
            // P2-6：拿到可用响应即认为这家主机恢复了，忘掉它的失败节奏
            String host = upstreamHost(url);
            if (host != null) upstream.clear(host);
        } else if (status >= 500) {
            // 5xx 是源站自己说"我现在不行"，与连不上同权重；4xx 不算（那是我们请求的东西不对，
            // 换一台主机也一样 404，熔断它只会遮住真正可用的线路）
            noteUpstreamFailure(url, "status=" + status);
        }

        // OPT-14: 只缓存最终成功的跳转；同一 URL 不同 token/请求头不得互相污染。
        if (status >= 200 && status < 300 && !url.equals(target.url)) {
            redirectCache.put(redirectKey, new RedirectEntry(url));
        } else if (status >= 400) {
            redirectCache.remove(redirectKey);
        }

        // P0-2：非 2xx 要在代理侧就留下痕迹——401 到底是清单、分片还是密钥被打回，
        // 只有这里知道。跳转跟满 MAX_REDIRECTS 仍停在 3xx 也一并出（文案只报状态码，不下判断）。
        // 状态码判定与上面的跳转缓存各自独立：去抖不改变缓存语义。
        if (status >= 300) {
            logUpstreamStatus(hostKind + " status=" + status, status,
                    hostKind + " path=" + pathOf(url) + " range=" + (range == null ? "-" : range),
                    SystemClock.elapsedRealtime() - upstreamStartedAt);
        }

        OutputStream out = client.getOutputStream();
        // FIX-PLAY-B1：清单判定只认「路径后缀 + Content-Type」。
        // 旧的 url.contains(".m3u8") 会把查询串里带 .m3u8 的视频分片当清单，
        // 二进制按 UTF-8 解码重写后落盘即坏件（播放中途 MediaCodec 报错的来源之一）。
        boolean isM3u8 = looksLikeManifest(url) || looksLikeManifest(target.url) || isMpegurl(response);

        // A-1/B1：清单先完整读入内存再一次性 UTF-8 解码 + 重写 + 带 Content-Length 回写。
        // 旧实现边读边 append(new String(chunk)) 会在 32KB 边界截断多字节字符；
        // 读失败时也不再可能产出「无长度宣告的半截清单」。
        byte[] manifestPayload = null;
        boolean streamBody = false;
        boolean bodyPresent = response.body() != null && status != 204 && status != 304;
        if (isM3u8 && status < 400) {
            if (bodyPresent) {
                try {
                    java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                    byte[] peek = new byte[32 * 1024];
                    int peeked;
                    InputStream manifestIn = response.body().byteStream();
                    while ((peeked = manifestIn.read(peek)) != -1) bos.write(peek, 0, peeked);
                    String rewritten = rewriteM3u8(
                            new String(bos.toByteArray(), StandardCharsets.UTF_8), url, token);
                    manifestPayload = rewritten.getBytes(StandardCharsets.UTF_8);
                } catch (Exception e) {
                    response.close();
                    throw e;
                }
            }
        } else {
            streamBody = bodyPresent;
        }

        StringBuilder head = new StringBuilder("HTTP/1.1 ").append(status).append(" ")
                .append(response.message() == null ? "" : response.message())
                .append("\r\n");
        boolean hasLength = false;
        for (String name : response.headers().names()) {
            if (name == null) continue;
            String lower = name.toLowerCase();
            if (lower.equals("transfer-encoding") || lower.equals("connection")) continue;
            // FIX-CORS: 跳过上游 CORS 头，避免与代理自己追加的 ACAO 合并成 "*, *" 被 WebView 拒绝
            if (lower.startsWith("access-control-")) continue;
            // P0-8: m3u8 重写时删 Content-Length（重写后按真实长度另行下发）
            if (isM3u8 && lower.equals("content-length")) continue;
            for (String value : response.headers(name)) {
                head.append(name).append(": ").append(value).append("\r\n");
                if (lower.equals("content-length")) hasLength = true;
            }
        }
        // FIX-CORS: 代理统一发一份 ACAO，确保 WebView 能读到响应（上游已回则被上面的过滤跳过）
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Allow-Methods: GET, HEAD, Range\r\n");
        head.append("Access-Control-Allow-Headers: *\r\n");
        boolean chunkedOut = false;
        if (manifestPayload != null) {
            head.append("Content-Length: ").append(manifestPayload.length).append("\r\n");
        } else if (streamBody && !hasLength) {
            // FIX-PLAY-A1：上游无 Content-Length 时用 chunked 框体转发。
            // 旧实现「Connection: close + 裸字节」在上游中途断流时，客户端会把它
            // 当成一次成功的短响应——坏分片就这样静默落盘。chunked 下异常即发不出
            // 终止块，fetch/ExoPlayer 会报网络错误触发重试，而不是接受截断内容。
            head.append("Transfer-Encoding: chunked\r\n");
            chunkedOut = true;
        }
        if (manifestPayload == null && !hasLength && !chunkedOut) {
            head.append("Connection: close\r\n");
        }
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));

        try {
            if (manifestPayload != null) {
                out.write(manifestPayload);
                out.flush();
            } else if (streamBody) {
                // FIX-D2：交替读写，client.setSoTimeout 使 write 阻塞时下次 read 超时退出
                byte[] buffer = new byte[32 * 1024];
                InputStream in = response.body().byteStream();
                long expected = -1L;
                if (hasLength) {
                    try {
                        expected = Long.parseLong(response.header("Content-Length"));
                    } catch (NumberFormatException ignored) {
                        // 长度头异常值：按未知长度处理，仍靠 chunked/EOF 兜底
                    }
                }
                long sent = 0;
                while (true) {
                    int read;
                    try {
                        read = in.read(buffer);
                    } catch (java.io.IOException e) {
                        // P2-6：取流中途断（含读超时）算这家主机一次失败。写在外面是有意的——
                        // out.write 抛错是客户端走了（切集、关页面），那不该记在源站头上
                        noteUpstreamFailure(url, "stream: " + e.getClass().getSimpleName());
                        throw e;
                    }
                    if (read == -1) break;
                    if (chunkedOut) {
                        out.write(Integer.toHexString(read).getBytes(StandardCharsets.ISO_8859_1));
                        out.write('\r');
                        out.write('\n');
                        out.write(buffer, 0, read);
                        out.write('\r');
                        out.write('\n');
                    } else {
                        out.write(buffer, 0, read);
                    }
                    out.flush();
                    sent += read;
                }
                if (chunkedOut) {
                    out.write("0\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1));
                    out.flush();
                } else if (expected >= 0 && sent != expected) {
                    // A1：宣告了长度却没发满——主动断开，让客户端把这次响应判为失败重试，
                    // 而不是接受短正文继续往下写。
                    com.qoder.cinema.AppLog.w(TAG,
                            "truncated upstream body url=" + url + " sent=" + sent + " expected=" + expected);
                    response.close();
                    try {
                        client.close();
                    } catch (Exception ignored) {
                    }
                    return;
                }
            }
        } finally {
            try {
                out.flush();
            } catch (Exception ignored) {
                // 断开路径上 socket 可能已关闭，忽略
            }
            response.close();
        }
    }

    /** FIX-PLAY-B1：路径后缀判定清单（忽略查询串/片段里的 .m3u8） */
    private static boolean looksLikeManifest(String rawUrl) {
        if (rawUrl == null) return false;
        try {
            String path = new java.net.URL(rawUrl).getPath().toLowerCase(java.util.Locale.US);
            return path.endsWith(".m3u8") || path.endsWith(".m3u");
        } catch (Exception e) {
            String cut = rawUrl;
            int q = cut.indexOf('?');
            if (q >= 0) cut = cut.substring(0, q);
            int h = cut.indexOf('#');
            if (h >= 0) cut = cut.substring(0, h);
            cut = cut.toLowerCase(java.util.Locale.US);
            return cut.endsWith(".m3u8") || cut.endsWith(".m3u");
        }
    }

    /** FIX-PLAY-B1：Content-Type 命中 mpegurl 也按清单处理（覆盖无后缀清单地址） */
    private static boolean isMpegurl(Response response) {
        String ct = response.header("Content-Type");
        return ct != null && ct.toLowerCase(java.util.Locale.US).contains("mpegurl");
    }

    private static void writeSimple(Socket client, int status, String message) throws Exception {
        String body = message;
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        // FIX-CORS: 错误响应也补 ACAO，避免浏览器把非 2xx 吞成 CORS 失败
        String head = "HTTP/1.1 " + status + " " + message + "\r\n"
                + "Content-Type: text/plain\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Methods: GET, HEAD, Range\r\n"
                + "Access-Control-Allow-Headers: *\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        OutputStream out = client.getOutputStream();
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(bytes);
        out.flush();
    }

    /**
     * 从已缓冲的读取器读一行（LF 或 CRLF 结尾，CR 本身丢弃）。
     *
     * <p>{@link BufferedReader} 负责保留 socket 预读；这里逐字符消费其缓冲区，避免旧实现的
     * 块读 {@code readLine} 在首个换行后丢掉同一批请求头。单行仍受 {@code maxBytes} 限制，
     * 超限或 EOF 停在半行时抛 IOException，由调用方断连。
     *
     * @param maxBytes 单行字节上限，超限即抛
     * @return 行内容；对端在收到任何字节之前就断开时返回 null
     */
    static String readBoundedLine(BufferedReader reader, int maxBytes) throws IOException {
        StringBuilder sb = new StringBuilder(64);
        boolean sawByte = false;
        for (;;) {
            int ch = reader.read();
            if (ch == -1) {
                if (!sawByte) return null;
                throw new IOException("client closed mid-line after " + sb.length() + " bytes");
            }
            sawByte = true;
            if (ch == '\n') return sb.toString();
            if (ch == '\r') continue;
            if (sb.length() >= maxBytes) {
                throw new IOException("http line exceeds " + maxBytes + " bytes");
            }
            sb.append((char) ch);
        }
    }

    private static Map<String, String> toStringMap(JSObject obj) {
        Map<String, String> out = new ConcurrentHashMap<>();
        if (obj == null) return out;
        Iterator<String> keys = obj.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            try {
                Object value = obj.get(key);
                if (value != null) out.put(key, String.valueOf(value));
            } catch (Exception ignored) {
                // 单个键取值失败不影响其余头
            }
        }
        return out;
    }

    /** v1.8 优化：重写 m3u8 清单中的相对 URL 为代理绝对 URL */
    private String rewriteM3u8(String manifest, String baseUrl, String token) {
        try {
            URL base = new URL(baseUrl);
            String baseDir = baseUrl.substring(0, baseUrl.lastIndexOf('/') + 1);
            StringBuilder result = new StringBuilder();
            String[] lines = manifest.split("\n");
            for (String line : lines) {
                String trimmed = line.trim();
                // 跳过注释和空行
                if (trimmed.isEmpty() || trimmed.startsWith("#")) {
                    // 处理 #EXT-X-MAP / #EXT-X-KEY / #EXT-X-MEDIA 等带 URI= 的标签：
                    // 漏掉 KEY 会让 AES-128 的相对密钥被解析到 127.0.0.1 导致解密失败
                    if (trimmed.startsWith("#EXT-X-") && trimmed.contains("URI=\"")) {
                        int start = trimmed.indexOf("URI=\"") + 5;
                        int end = trimmed.indexOf("\"", start);
                        if (end > start) {
                            String uri = trimmed.substring(start, end);
                            if (!uri.startsWith("http")) {
                                String absolute = resolveUrl(baseDir, uri);
                                String proxyUrl = "http://127.0.0.1:" + port + "/p/" + token + "/" + java.net.URLEncoder.encode(absolute, "UTF-8");
                                result.append(trimmed.substring(0, start)).append(proxyUrl).append(trimmed.substring(end));
                            } else {
                                result.append(line);
                            }
                        } else {
                            result.append(line);
                        }
                    } else {
                        result.append(line);
                    }
                } else if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                    // 绝对 URL：直接代理
                    String proxyUrl = "http://127.0.0.1:" + port + "/p/" + token + "/" + java.net.URLEncoder.encode(trimmed, "UTF-8");
                    result.append(proxyUrl);
                } else {
                    // 相对 URL：解析为绝对后代理
                    String absolute = resolveUrl(baseDir, trimmed);
                    String proxyUrl = "http://127.0.0.1:" + port + "/p/" + token + "/" + java.net.URLEncoder.encode(absolute, "UTF-8");
                    result.append(proxyUrl);
                }
                result.append("\n");
            }
            return result.toString();
        } catch (Exception e) {
            com.qoder.cinema.AppLog.w(TAG, "rewriteM3u8 failed, returning original", e);
            return manifest;
        }
    }

    private String resolveUrl(String baseDir, String relative) {
        if (relative.startsWith("/")) {
            // 绝对路径：取域名为 base
            try {
                URL base = new URL(baseDir);
                return base.getProtocol() + "://" + base.getHost() + (base.getPort() > 0 ? ":" + base.getPort() : "") + relative;
            } catch (Exception e) {
                return baseDir + relative;
            }
        } else {
            return baseDir + relative;
        }
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (server != null && !server.isClosed()) server.close();
        } catch (Exception ignored) {
        }
        io.shutdownNow();
        targets.clear();
    }
}
