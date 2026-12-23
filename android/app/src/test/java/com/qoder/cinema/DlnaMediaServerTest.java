package com.qoder.cinema;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * F08 局域网媒体服务器的 JVM 单测。
 * 覆盖三条口径的机器可验部分：路径只有 token 没有文件语义、只服务私网对端、Range 分段语义正确。
 * 403（非局域网对端）要伪造远端连接，JVM 侧测不了，留到真机取证。
 */
public class DlnaMediaServerTest {

    private static final String TOKEN = "0f1e2d3c4b5a6789abcdef0112233445";

    @Test
    public void onlyTheDocumentedTokenPathIsRecognised() {
        assertEquals(TOKEN, DlnaMediaServer.tokenOf("/m/" + TOKEN));
        assertEquals(TOKEN, DlnaMediaServer.tokenOf("/m/" + TOKEN + "?t=17"));
        assertEquals(TOKEN, DlnaMediaServer.tokenOf("/m/" + TOKEN + "/extra"));
        assertNull(DlnaMediaServer.tokenOf("/p/" + TOKEN));
        assertNull(DlnaMediaServer.tokenOf("/m/" + TOKEN.toUpperCase()));
        assertNull(DlnaMediaServer.tokenOf("/m/" + TOKEN.substring(1)));
        assertNull(DlnaMediaServer.tokenOf("/m/"));
        assertNull(DlnaMediaServer.tokenOf("/"));
        assertNull(DlnaMediaServer.tokenOf(null));
    }

    @Test
    public void traversalSyntaxChangesNothingBecauseThePathOnlyCarriesAToken() {
        assertNull(DlnaMediaServer.tokenOf("/m/../../etc/passwd"));
        assertNull(DlnaMediaServer.tokenOf("/m/%2e%2e%2f%2e%2e%2fetc"));
        assertNull(DlnaMediaServer.tokenOf("file:///m/" + TOKEN));
        // token 之后的内容一律丢弃：URL 里没有文件语义，后缀再花也换不到第二个资源
        assertEquals(TOKEN, DlnaMediaServer.tokenOf("/m/" + TOKEN + "/../../windows/system32"));
    }

    @Test
    public void tokensAreIssuedPerResourceAndTheTableStaysBounded() {
        DlnaMediaServer server = new DlnaMediaServer();
        List<String> issued = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            issued.add(server.register(entry("payload".getBytes(StandardCharsets.UTF_8))));
        }

        assertEquals(8, server.openTokens());
        assertEquals(10, distinct(issued));
        String survivor = issued.get(issued.size() - 1);
        server.revoke(survivor);
        assertEquals(7, server.openTokens());
        server.revoke(survivor);
        assertEquals(7, server.openTokens());
    }

    @Test
    public void stoppingClearsEveryTokenSoALongLivedUrlCannotBeReused() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        String token = server.register(entry("abc".getBytes(StandardCharsets.UTF_8)));
        server.start();
        assertTrue(server.boundPort() > 0);

        server.stop();

        assertEquals(0, server.openTokens());
        assertEquals(-1, server.boundPort());
        // 收口之后同一个 token 再也换不到内容：泄漏出去的 URL 随会话一起作废
        assertTrue(exchange(server, "GET /m/" + token + " HTTP/1.1\r\n\r\n")
                .startsWith("HTTP/1.1 404 Not Found\r\n"));
        server.stop();
    }

    @Test
    public void restartingAfterStopIssuesFreshTokens() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        server.start();
        server.stop();
        server.start();

        assertTrue(server.boundPort() > 0);
        String token = server.register(entry("x".getBytes(StandardCharsets.UTF_8)));
        assertEquals(32, token.length());
        assertEquals(token, DlnaMediaServer.tokenOf("/m/" + token));
        assertEquals(1, server.openTokens());
        server.stop();
    }

    @Test
    public void rangeHeadersBecomeClosedIntervalsAndImpossibleOnesAreRefused() {
        assertArrayEquals(new long[]{0, 99}, DlnaMediaServer.rangeSpan(null, 100));
        assertArrayEquals(new long[]{0, 99}, DlnaMediaServer.rangeSpan("bytes=0-", 100));
        assertArrayEquals(new long[]{2, 4}, DlnaMediaServer.rangeSpan("bytes=2-4", 100));
        assertArrayEquals(new long[]{2, 99}, DlnaMediaServer.rangeSpan("bytes= 2 - ", 100));
        assertArrayEquals(new long[]{90, 99}, DlnaMediaServer.rangeSpan("bytes=-10", 100));
        assertArrayEquals(new long[]{0, 9}, DlnaMediaServer.rangeSpan("BYTES=0-9", 100));
        // 多区间：电视端不会发，按首段处理比假装支持更安全
        assertArrayEquals(new long[]{0, 10}, DlnaMediaServer.rangeSpan("bytes=0-10,20-30", 100));
        // 看不懂的写法退回整段，让电视至少能播，而不是报错
        assertArrayEquals(new long[]{0, 99}, DlnaMediaServer.rangeSpan("items=0-10", 100));
        assertArrayEquals(new long[]{0, 99}, DlnaMediaServer.rangeSpan("bytes=abc-def", 100));
        assertArrayEquals(new long[]{0, 99}, DlnaMediaServer.rangeSpan("bytes=5", 100));
        assertNull(DlnaMediaServer.rangeSpan("bytes=200-", 100));
        assertNull(DlnaMediaServer.rangeSpan("bytes=-0", 100));
        assertNull(DlnaMediaServer.rangeSpan("bytes=60-40", 100));
    }

    @Test
    public void onlyLanLoopbackAndLinkLocalPeersAreServed() throws Exception {
        assertTrue(DlnaMediaServer.isSiteLocal(InetAddress.getByName("127.0.0.1")));
        assertTrue(DlnaMediaServer.isSiteLocal(InetAddress.getByName("192.168.77.31")));
        assertTrue(DlnaMediaServer.isSiteLocal(InetAddress.getByName("10.0.2.15")));
        assertTrue(DlnaMediaServer.isSiteLocal(InetAddress.getByName("169.254.5.5")));
        assertFalse(DlnaMediaServer.isSiteLocal(InetAddress.getByName("8.8.8.8")));
        assertFalse(DlnaMediaServer.isSiteLocal(null));
    }

    @Test
    public void boundedStreamStopsAtTheLimitAndClosesTheDelegate() throws Exception {
        byte[] payload = "0123456789".getBytes(StandardCharsets.UTF_8);
        DlnaMediaServer.BoundedInputStream bounded =
                new DlnaMediaServer.BoundedInputStream(new java.io.ByteArrayInputStream(payload), 3);

        assertEquals('0', bounded.read());
        byte[] bulk = new byte[8];
        int got = bounded.read(bulk, 0, bulk.length);
        assertEquals(2, got);
        assertArrayEquals("12".getBytes(StandardCharsets.UTF_8), java.util.Arrays.copyOf(bulk, got));
        assertEquals(-1, bounded.read());
        assertEquals(-1, bounded.read(bulk, 0, bulk.length));
        bounded.close();

        DlnaMediaServer.BoundedInputStream empty =
                new DlnaMediaServer.BoundedInputStream(new java.io.ByteArrayInputStream(payload), 0);
        assertEquals(-1, empty.read());
    }

    @Test
    public void statusReasonsCoverTheCodesThisServerCanEmit() {
        assertEquals("OK", DlnaMediaServer.reasonOf(200));
        assertEquals("Partial Content", DlnaMediaServer.reasonOf(206));
        assertEquals("Not Found", DlnaMediaServer.reasonOf(404));
        assertEquals("Forbidden", DlnaMediaServer.reasonOf(403));
        assertEquals("Method Not Allowed", DlnaMediaServer.reasonOf(405));
        assertEquals("Requested Range Not Satisfiable", DlnaMediaServer.reasonOf(416));
        assertEquals("Error", DlnaMediaServer.reasonOf(500));
    }

    @Test
    public void aLanFileIsServedWithPartialContentSemantics() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        String token = server.register(entry("0123456789".getBytes(StandardCharsets.UTF_8), "video/mp4"));

        String response = exchange(server, "GET /m/" + token + " HTTP/1.1\r\nHost: x\r\n\r\n");

        assertTrue(response.startsWith("HTTP/1.1 200 OK\r\n"));
        assertTrue(response.contains("Content-Type: video/mp4\r\n"));
        assertTrue(response.contains("Content-Length: 10\r\n"));
        assertTrue(response.contains("Accept-Ranges: bytes\r\n"));
        assertEquals("0123456789", bodyOf(response));
    }

    @Test
    public void aRangeRequestAnswersTwentySixWithTheRequestedSlice() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        String token = server.register(entry("0123456789".getBytes(StandardCharsets.UTF_8)));

        String response = exchange(server, "GET /m/" + token + " HTTP/1.1\r\nRange: bytes=2-4\r\n\r\n");

        assertTrue(response.startsWith("HTTP/1.1 206 Partial Content\r\n"));
        assertTrue(response.contains("Content-Range: bytes 2-4/10\r\n"));
        assertTrue(response.contains("Content-Length: 3\r\n"));
        assertEquals("234", bodyOf(response));
    }

    @Test
    public void anUnsatisfiableRangeIsRefusedWithFourSixteen() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        String token = server.register(entry("0123456789".getBytes(StandardCharsets.UTF_8)));

        String response = exchange(server, "GET /m/" + token + " HTTP/1.1\r\nRange: bytes=900-\r\n\r\n");

        assertTrue(response.startsWith("HTTP/1.1 416 "));
        assertEquals("", bodyOf(response));
    }

    @Test
    public void unknownTokensAnswerFourOhFourWithoutExplaining() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        server.register(entry("secret".getBytes(StandardCharsets.UTF_8)));

        String response = exchange(server, "GET /m/" + TOKEN + " HTTP/1.1\r\n\r\n");

        assertTrue(response.startsWith("HTTP/1.1 404 Not Found\r\n"));
        assertFalse(response.contains("secret"));
        assertEquals("", bodyOf(response));
    }

    @Test
    public void onlyGetAndHeadAreAcceptedAndHeadSendsNoBody() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();
        String token = server.register(entry("0123456789".getBytes(StandardCharsets.UTF_8)));

        String post = exchange(server, "POST /m/" + token + " HTTP/1.1\r\nContent-Length: 0\r\n\r\n");
        String head = exchange(server, "HEAD /m/" + token + " HTTP/1.1\r\n\r\n");

        assertTrue(post.startsWith("HTTP/1.1 405 Method Not Allowed\r\n"));
        assertTrue(head.startsWith("HTTP/1.1 200 OK\r\n"));
        assertTrue(head.contains("Content-Length: 10\r\n"));
        assertEquals("", bodyOf(head));
    }

    @Test
    public void aGarbageConnectionClosesQuietlyInsteadOfThrowing() throws Exception {
        DlnaMediaServer server = new DlnaMediaServer();

        String response = exchange(server, "not-an-http-request\r\n\r\n");

        assertEquals("", response);
    }

    /* ---------- fixtures ---------- */

    private static DlnaMediaServer.Entry entry(byte[] payload) {
        return entry(payload, "application/octet-stream");
    }

    private static DlnaMediaServer.Entry entry(byte[] payload, String mime) {
        try {
            File file = File.createTempFile("dlna-media-", ".bin");
            file.deleteOnExit();
            try (OutputStream out = new java.io.FileOutputStream(file)) {
                out.write(payload);
            }
            return new DlnaMediaServer.Entry(file, null, null, mime);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static int distinct(List<String> values) {
        return new java.util.HashSet<>(values).size();
    }

    /** 走一遍真实的报文解析与响应写出：请求由 client 侧发出，accepted 交给被测 handle，响应从 client 读回 */
    private static String exchange(DlnaMediaServer server, String request) throws Exception {
        InetAddress loop = InetAddress.getByName("127.0.0.1");
        try (ServerSocket listener = new ServerSocket(0, 1, loop);
             Socket client = new Socket(loop, listener.getLocalPort())) {
            client.setSoTimeout(3000);
            client.getOutputStream().write(request.getBytes(StandardCharsets.ISO_8859_1));
            client.getOutputStream().flush();
            try (Socket accepted = listener.accept()) {
                server.handle(accepted);
            }
            return new String(readAll(client.getInputStream()), StandardCharsets.ISO_8859_1);
        }
    }

    private static String bodyOf(String response) {
        int split = response.indexOf("\r\n\r\n");
        return split < 0 ? "" : response.substring(split + 4);
    }

    private static byte[] readAll(InputStream input) throws java.io.IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[1024];
        int count;
        while ((count = input.read(buffer)) != -1) {
            output.write(buffer, 0, count);
        }
        return output.toByteArray();
    }
}
