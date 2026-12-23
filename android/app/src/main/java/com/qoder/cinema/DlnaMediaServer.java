package com.qoder.cinema;

import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * F08 DLNA 投屏用的局域网媒体服务器。
 *
 * 为什么必须有它：电视拿不到手机的回环地址（{@code SpiderProxyServer} 固定 127.0.0.1:9978、
 * {@code LocalProxyPlugin} 固定 127.0.0.1:随机端口），也带不上源站要求的 Referer/Cookie，
 * 更读不到 App 私有目录里的下载产物。所以由手机在局域网里开一个**只读、短命、带 token** 的
 * HTTP 端点，电视只看到一个 {@code http://<手机IP>:<端口>/m/<token>}。
 *
 * 三条硬口径：
 * 1. **客户端给不出路径**：URL 里只有 token，token → 资源登记在内存表里（本机文件或上游中转），
 *    因此不存在目录遍历；未知 token 一律 404，不解释原因。
 * 2. **只服务当前投屏会话**：{@link #stop()} 关掉监听并清空全部 token，退出播放/停止投屏即失效。
 * 3. **不记地址**：日志只出端口与计数，token、上游 URL、请求头都不落日志（同 {@code LogRedactor} 口径）。
 *
 * {@link #start()} 与 {@link #stop()} 自身不打日志：{@code android.util.Log} 在 JVM 单测里是抛异常的桩，
 * 生命周期读数由调用方 {@link DlnaPlugin} 记录，这两条方法才能被单测直接跑。
 *
 * Range 是必需的：DLNA 渲染器普遍先发 {@code Range: bytes=0-} 再拖动进度，不支持分段的实现
 * 在电视上表现为「能出画面但拖不动」或干脆拒绝。
 */
public final class DlnaMediaServer {

    private static final String TAG = "DlnaMediaServer";
    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final int MAX_SESSIONS = 8;

    /** 一个可投给电视的资源：本机文件，或需要带请求头中转的上游流 */
    static final class Entry {
        final File file;
        final String upstreamUrl;
        final Map<String, String> headers;
        final String mime;

        Entry(File file, String upstreamUrl, Map<String, String> headers, String mime) {
            this.file = file;
            this.upstreamUrl = upstreamUrl;
            this.headers = headers == null ? new HashMap<>() : headers;
            this.mime = mime == null || mime.isEmpty() ? "application/octet-stream" : mime;
        }
    }

    private final Map<String, Entry> entries = new ConcurrentHashMap<>();
    private volatile ServerSocket socket;
    private volatile boolean running;
    private ThreadPoolExecutor pool;
    private Thread acceptThread;

    /** 登记资源并返回只在本会话内有效的 token 路径段 */
    String register(Entry entry) {
        if (entries.size() >= MAX_SESSIONS) {
            // 表里没有时序信息，摘到哪条算哪条：能腾出一格就够，不假装 FIFO
            String victim = null;
            for (String key : entries.keySet()) {
                victim = key;
                break;
            }
            if (victim != null) entries.remove(victim);
        }
        String token = UUID.randomUUID().toString().replace("-", "");
        entries.put(token, entry);
        return token;
    }

    void revoke(String token) {
        if (token != null) entries.remove(token);
    }

    int openTokens() {
        return entries.size();
    }

    int boundPort() {
        ServerSocket local = socket;
        return local == null ? -1 : local.getLocalPort();
    }

    /** 幂等启动：绑 0 端口由系统分配，监听全部接口（电视连的是局域网地址，不是回环） */
    public synchronized void start() throws IOException {
        if (running && socket != null && !socket.isClosed()) return;
        ServerSocket created = new ServerSocket(0, 32);
        created.setReuseAddress(true);
        socket = created;
        running = true;
        pool = new ThreadPoolExecutor(
                2, 8, 60L, TimeUnit.SECONDS,
                new LinkedBlockingQueue<>(32),
                r -> {
                    Thread t = new Thread(r, "dlna-media-worker");
                    t.setDaemon(true);
                    return t;
                },
                new ThreadPoolExecutor.AbortPolicy()
        );
        acceptThread = new Thread(this::acceptLoop, "dlna-media-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        entries.clear();
        ServerSocket local = socket;
        socket = null;
        if (local != null) {
            try {
                local.close();
            } catch (IOException ignored) {
                // 关闭失败无意义，端口随进程走
            }
        }
        if (pool != null) {
            pool.shutdownNow();
            pool = null;
        }
        acceptThread = null;
    }

    private void acceptLoop() {
        while (running) {
            ServerSocket local = socket;
            if (local == null || local.isClosed()) return;
            try {
                Socket client = local.accept();
                if (pool != null) pool.execute(() -> handle(client));
                else closeQuietly(client);
            } catch (IOException e) {
                if (running) Log.w(TAG, "accept failed: " + e.getClass().getSimpleName());
                return;
            }
        }
    }

    /** 包级可见，便于 JVM 单测直接喂构造好的地址与 Range */
    void handle(Socket client) {
        try (Socket sock = client) {
            Map<String, String> request = readRequestHead(sock);
            if (request == null) return;
            String method = request.getOrDefault("__method", "GET");
            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeHead(sock, 405, 0, null, false);
                return;
            }
            if (!isSiteLocal(sock.getInetAddress())) {
                Log.w(TAG, "rejected non-LAN peer");
                writeHead(sock, 403, 0, null, false);
                return;
            }
            String token = tokenOf(request.getOrDefault("__path", ""));
            Entry entry = token == null ? null : entries.get(token);
            if (entry == null) {
                writeHead(sock, 404, 0, null, false);
                return;
            }
            if (entry.file != null) serveFile(sock, entry, request.get("range"), "HEAD".equals(method));
            else serveUpstream(sock, entry, request.get("range"), "HEAD".equals(method));
        } catch (Exception e) {
            Log.w(TAG, "media request failed: " + e.getClass().getSimpleName());
        }
    }

    /** 只认 {@code /m/<token>}：路径里没有文件语义，越界写法自然拿不到东西 */
    static String tokenOf(String path) {
        if (path == null) return null;
        if (!path.startsWith("/m/")) return null;
        String token = path.substring(3);
        int slash = token.indexOf('/');
        if (slash >= 0) token = token.substring(0, slash);
        int query = token.indexOf('?');
        if (query >= 0) token = token.substring(0, query);
        if (token.length() != 32) return null;
        for (int i = 0; i < token.length(); i++) {
            char c = token.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!hex) return null;
        }
        return token;
    }

    /**
     * 只接受来自局域网/链路本地的对端。电视本来就得和手机同网段，公网请求也路由不到这里，
     * 这一层是把「token 泄漏」的爆炸半径从全网压到同网段。
     */
    static boolean isSiteLocal(InetAddress address) {
        return address != null
                && (address.isSiteLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress());
    }

    private Map<String, String> readRequestHead(Socket sock) throws IOException {
        InputStream in = sock.getInputStream();
        StringBuilder head = new StringBuilder();
        int spent = 0;
        int prev = -1;
        while (true) {
            int b = in.read();
            if (b < 0) return null;
            spent++;
            head.append((char) b);
            if (spent > MAX_HEADER_BYTES) return null;
            if (prev == '\r' && b == '\n' && head.length() >= 4) {
                String tail = head.substring(head.length() - 4);
                if (tail.endsWith("\r\n\r\n")) break;
            }
            prev = b;
        }
        String[] lines = head.toString().split("\r\n");
        if (lines.length == 0) return null;
        String[] requestLine = lines[0].split(" ");
        if (requestLine.length < 2) return null;
        Map<String, String> out = new HashMap<>();
        out.put("__method", requestLine[0].toUpperCase());
        out.put("__path", requestLine[1]);
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            out.putIfAbsent(lines[i].substring(0, colon).trim().toLowerCase(),
                    lines[i].substring(colon + 1).trim());
        }
        return out;
    }

    private void serveFile(Socket sock, Entry entry, String rangeHeader, boolean headOnly) throws IOException {
        File file = entry.file;
        long total = file.length();
        if (!file.isFile() || total <= 0) {
            writeHead(sock, 404, 0, null, false);
            return;
        }
        long[] span = rangeSpan(rangeHeader, total);
        if (span == null) {
            // 416 只回头不发体：这里写 Content-Length 会让电视等一段永远不来的正文
            writeHead(sock, 416, -1, null, true);
            return;
        }
        long start = span[0];
        long end = span[1];
        long length = end - start + 1;
        boolean partial = start > 0 || end < total - 1;
        try (InputStream raw = new FileInputStream(file)) {
            if (start > 0) {
                long skipped = 0;
                while (skipped < start) {
                    long step = raw.skip(start - skipped);
                    if (step <= 0) break;
                    skipped += step;
                }
            }
            InputStream body = new BoundedInputStream(raw, length);
            writeHead(sock, partial ? 206 : 200, length,
                    partial ? "bytes " + start + "-" + end + "/" + total : null, true,
                    entry.mime, headOnly ? null : body);
        }
    }

    /** 上游中转：把源站要求的请求头带回去，电视看到的仍然只是手机的 LAN 地址 */
    private void serveUpstream(Socket sock, Entry entry, String rangeHeader, boolean headOnly) throws IOException {
        java.net.HttpURLConnection conn = null;
        try {
            java.net.URL url = new java.net.URL(entry.upstreamUrl);
            conn = (java.net.HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(20000);
            conn.setRequestMethod("GET");
            for (Map.Entry<String, String> h : entry.headers.entrySet()) {
                conn.setRequestProperty(h.getKey(), h.getValue());
            }
            if (rangeHeader != null && !rangeHeader.isEmpty()) {
                conn.setRequestProperty("Range", rangeHeader);
            }
            int status = conn.getResponseCode();
            long declared = conn.getContentLengthLong();
            String remoteRange = conn.getHeaderField("Content-Range");
            String type = conn.getContentType() == null ? entry.mime : conn.getContentType();
            InputStream body = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (body == null) {
                writeHead(sock, status <= 0 ? 502 : status, -1, null, false, entry.mime, null);
                return;
            }
            int outStatus = headOnly ? 200 : (status == 206 ? 206 : 200);
            writeHead(sock, outStatus, declared, remoteRange, true, type, headOnly ? null : body);
        } catch (Exception e) {
            Log.w(TAG, "upstream relay failed: " + e.getClass().getSimpleName());
            writeHead(sock, 502, 0, null, false, entry.mime, null);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /**
     * Range → [start, end]（闭区间）。null = 不可满足。
     * 只支持单区间：电视端不会发多区间，多区间当整段处理比假装支持更安全。
     */
    static long[] rangeSpan(String header, long total) {
        if (header == null || total <= 0) return new long[]{0, Math.max(0, total - 1)};
        String value = header.trim();
        if (!value.regionMatches(true, 0, "bytes=", 0, 6)) return new long[]{0, total - 1};
        String spec = value.substring(6).split(",", 2)[0].trim();
        int dash = spec.indexOf('-');
        if (dash < 0) return new long[]{0, total - 1};
        String from = spec.substring(0, dash).trim();
        String to = spec.substring(dash + 1).trim();
        try {
            if (from.isEmpty()) {
                if (to.isEmpty()) return new long[]{0, total - 1};
                long suffix = Long.parseLong(to);
                if (suffix <= 0) return null;
                long start = Math.max(0, total - suffix);
                return new long[]{start, total - 1};
            }
            long start = Long.parseLong(from);
            if (start >= total || start < 0) return null;
            long end = to.isEmpty() ? total - 1 : Math.min(Long.parseLong(to), total - 1);
            if (end < start) return null;
            return new long[]{start, end};
        } catch (NumberFormatException ignored) {
            return new long[]{0, total - 1};
        }
    }

    private static void writeHead(Socket sock, int status, long length, String contentRange, boolean acceptRanges)
            throws IOException {
        writeHead(sock, status, length, contentRange, acceptRanges, "application/octet-stream", null);
    }

    /**
     * 复用 {@link SpiderProxyServer#respondStreaming} 的头写法，差别在这里要支持 HEAD（不发实体）
     * 和 416/405 这类空体响应。
     */
    private static void writeHead(Socket sock, int status, long length, String contentRange, boolean acceptRanges,
                                 String mime, InputStream body) throws IOException {
        if (body == null) {
            StringBuilder head = new StringBuilder();
            head.append("HTTP/1.1 ").append(status).append(' ').append(reasonOf(status)).append("\r\n");
            head.append("Content-Type: ").append(mime).append("\r\n");
            if (length >= 0) head.append("Content-Length: ").append(Math.max(0, length)).append("\r\n");
            if (contentRange != null) head.append("Content-Range: ").append(contentRange).append("\r\n");
            if (acceptRanges) head.append("Accept-Ranges: bytes\r\n");
            head.append("Connection: close\r\n\r\n");
            sock.getOutputStream().write(head.toString().getBytes(java.nio.charset.StandardCharsets.ISO_8859_1));
            sock.getOutputStream().flush();
            return;
        }
        SpiderProxyServer.respondStreaming(sock, status, mime, body, length, contentRange, acceptRanges);
    }

    static String reasonOf(int status) {
        if (status == 200) return "OK";
        if (status == 206) return "Partial Content";
        if (status == 404) return "Not Found";
        if (status == 403) return "Forbidden";
        if (status == 405) return "Method Not Allowed";
        if (status == 416) return "Requested Range Not Satisfiable";
        return "Error";
    }

    private static void closeQuietly(Socket sock) {
        try {
            sock.close();
        } catch (IOException ignored) {
            // 无意义
        }
    }

    /** 只读 N 字节就断，保证 Content-Length 与实际写出一致（电视对长度不符会直接放弃缓冲） */
    static final class BoundedInputStream extends InputStream {
        private final InputStream delegate;
        private long remaining;

        BoundedInputStream(InputStream delegate, long limit) {
            this.delegate = delegate;
            this.remaining = Math.max(0, limit);
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int value = delegate.read();
            if (value >= 0) remaining--;
            return value;
        }

        @Override
        public int read(byte[] buffer, int offset, int count) throws IOException {
            if (remaining <= 0) return -1;
            int want = (int) Math.min(count, remaining);
            int got = delegate.read(buffer, offset, want);
            if (got > 0) remaining -= got;
            return got;
        }

        @Override
        public void close() throws IOException {
            delegate.close();
        }
    }
}
