package com.qoder.cinema;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;

public class SpiderProxyServerTest {

    @Test
    public void panRangeHeaderIsForwardedAndTrimmed() {
        Map<String, String> params = new LinkedHashMap<>();
        params.put("do", "pan");

        SpiderProxyServer.applyPanRangeHeader(params, " bytes=1024-2047 ");

        assertEquals("bytes=1024-2047", params.get("Range"));
    }

    @Test
    public void rangeHeaderDoesNotLeakIntoOtherProxyModes() {
        Map<String, String> params = new LinkedHashMap<>();
        params.put("do", "m3u8");

        SpiderProxyServer.applyPanRangeHeader(params, "bytes=0-1023");

        assertFalse(params.containsKey("Range"));
    }

    @Test
    public void panPlaybackHeadersAreForwardedWithoutHopByHopFields() {
        Map<String, String> params = new LinkedHashMap<>();
        params.put("do", "pan");
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Cookie", "opaque-test-value");
        headers.put("Referer", "https://example.test/");
        headers.put("User-Agent", "test-agent");
        headers.put("Host", "127.0.0.1:9978");
        headers.put("Connection", "keep-alive");
        headers.put("Accept-Encoding", "gzip");

        SpiderProxyServer.applyPanRequestHeaders(params, headers);

        assertEquals("opaque-test-value", params.get("Cookie"));
        assertEquals("https://example.test/", params.get("Referer"));
        assertEquals("test-agent", params.get("User-Agent"));
        assertFalse(params.containsKey("Host"));
        assertFalse(params.containsKey("Connection"));
        assertFalse(params.containsKey("Accept-Encoding"));
    }

    @Test
    public void playbackHeadersDoNotLeakIntoOtherProxyModes() {
        Map<String, String> params = new LinkedHashMap<>();
        params.put("do", "m3u8");
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Referer", "https://example.test/");

        SpiderProxyServer.applyPanRequestHeaders(params, headers);

        assertFalse(params.containsKey("Referer"));
    }

    @Test
    public void partialContentGetsRangeHeaderWhenJarOmitsIt() {
        assertEquals("bytes 0-1023/*",
                SpiderProxyServer.panContentRange("bytes=0-1023", 206, -1));
        assertEquals("bytes 1024-2047/*",
                SpiderProxyServer.panContentRange("bytes=1024-2047", 206, -1));
    }

    @Test
    public void openEndedPartialContentUsesKnownStreamLength() {
        assertEquals("bytes 1024-2047/*",
                SpiderProxyServer.panContentRange("bytes=1024-", 206, 1024));
        assertNull(SpiderProxyServer.panContentRange("bytes=1024-", 206, -1));
        assertNull(SpiderProxyServer.panContentRange("bytes=0-1023", 200, -1));
    }

    @Test
    public void shorterPanStreamUsesActualRangeEnd() {
        assertEquals("bytes 0-1020/*",
                SpiderProxyServer.panContentRange("bytes=0-1023", 206, 1021));
        assertNull(SpiderProxyServer.panContentRange("bytes=0-1023", 206, 0));
        assertEquals(1024, SpiderProxyServer.panClosedRangeLength("bytes=1024-2047"));
        assertEquals(-1, SpiderProxyServer.panClosedRangeLength("bytes=1024-"));
    }

    @Test
    public void boundedPanRangeReadStopsAtRequestedLength() throws Exception {
        byte[] payload = "0123456789".getBytes(StandardCharsets.UTF_8);

        assertArrayEquals("0123".getBytes(StandardCharsets.UTF_8),
                SpiderProxyServer.readUpTo(new ByteArrayInputStream(payload), 4));
        assertArrayEquals(payload,
                SpiderProxyServer.readUpTo(new ByteArrayInputStream(payload), 20));
    }

    @Test
    public void streamsPartialContentAndClosesInput() throws Exception {
        byte[] payload = "0123456789".getBytes(StandardCharsets.UTF_8);
        CloseTrackingInputStream input = new CloseTrackingInputStream(payload);

        String response = exchangeResponse(input, 206, "video/mp4", payload.length,
                "bytes 2-5/*", true);

        assertTrue(response.startsWith("HTTP/1.1 206 Partial Content\r\n"));
        assertTrue(response.contains("Content-Type: video/mp4\r\n"));
        assertTrue(response.contains("Content-Range: bytes 2-5/*\r\n"));
        assertTrue(response.contains("Accept-Ranges: bytes\r\n"));
        assertTrue(response.contains("Content-Length: 10\r\n"));
        assertArrayEquals(payload, bodyOf(response));
        assertTrue(input.closed);
    }

    @Test
    public void unknownStreamLengthUsesCloseDelimitedResponse() throws Exception {
        byte[] payload = "stream".getBytes(StandardCharsets.UTF_8);

        String response = exchangeResponse(new ByteArrayInputStream(payload), 200,
                "application/octet-stream", -1, null, true);

        assertTrue(response.startsWith("HTTP/1.1 200 OK\r\n"));
        assertTrue(response.contains("Accept-Ranges: bytes\r\n"));
        assertFalse(response.contains("Content-Length:"));
        assertFalse(response.contains("Content-Range:"));
        assertArrayEquals(payload, bodyOf(response));
    }

    private static String exchangeResponse(InputStream input, int status, String contentType,
                                            long contentLength, String contentRange,
                                            boolean acceptRanges) throws Exception {
        InetAddress loopback = InetAddress.getByName("127.0.0.1");
        try (ServerSocket server = new ServerSocket(0, 1, loopback);
             Socket client = new Socket(loopback, server.getLocalPort())) {
            client.setSoTimeout(2_000);
            try (Socket accepted = server.accept()) {
                SpiderProxyServer.respondStreaming(accepted, status, contentType, input,
                        contentLength, contentRange, acceptRanges);
            }
            return new String(readAll(client.getInputStream()), StandardCharsets.ISO_8859_1);
        }
    }

    private static byte[] bodyOf(String response) {
        int split = response.indexOf("\r\n\r\n");
        return response.substring(split + 4).getBytes(StandardCharsets.ISO_8859_1);
    }

    private static byte[] readAll(InputStream input) throws IOException {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[1024];
        int count;
        while ((count = input.read(buffer)) != -1) {
            output.write(buffer, 0, count);
        }
        return output.toByteArray();
    }

    private static final class CloseTrackingInputStream extends ByteArrayInputStream {
        boolean closed;

        CloseTrackingInputStream(byte[] payload) {
            super(payload);
        }

        @Override
        public void close() throws IOException {
            closed = true;
            super.close();
        }
    }
}
