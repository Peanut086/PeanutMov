package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.fail;

import org.junit.Test;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

public class LocalProxyPluginTest {

    @Test
    public void parseHeadersKeepsAllLinesCoalescedInOneBuffer() throws Exception {
        String request = "GET /p/token HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                + "Range: bytes=0-1023\r\nCookie: ignored\r\n\r\n";
        BufferedReader reader = reader(request);

        assertEquals("GET /p/token HTTP/1.1",
                LocalProxyPlugin.readBoundedLine(reader, 8 * 1024));
        LocalProxyPlugin.HttpReq req = LocalProxyPlugin.parseHeaders(reader, "/p/token", 200);

        assertNotNull(req);
        assertEquals("bytes=0-1023", req.range);
        assertEquals("p", req.kind);
    }

    @Test
    public void parseHeadersAcceptsLfAndEmptyHeaderBlocks() throws Exception {
        BufferedReader lfReader = reader("GET /p/token HTTP/1.1\nRange: bytes=2-\n\n");
        assertEquals("GET /p/token HTTP/1.1",
                LocalProxyPlugin.readBoundedLine(lfReader, 8 * 1024));
        LocalProxyPlugin.HttpReq lfReq = LocalProxyPlugin.parseHeaders(lfReader, "/p/token", 200);
        assertNotNull(lfReq);
        assertEquals("bytes=2-", lfReq.range);

        BufferedReader emptyReader = reader("HEAD /hls-m3u8 HTTP/1.1\r\n\r\n");
        assertEquals("HEAD /hls-m3u8 HTTP/1.1",
                LocalProxyPlugin.readBoundedLine(emptyReader, 8 * 1024));
        LocalProxyPlugin.HttpReq emptyReq = LocalProxyPlugin.parseHeaders(emptyReader, "/hls-m3u8", 200);
        assertNotNull(emptyReq);
        assertNull(emptyReq.range);
        assertEquals("hls-m3u8", emptyReq.kind);
    }

    @Test
    public void readBoundedLineRejectsOversizedLine() throws Exception {
        BufferedReader reader = reader(repeat('a', 8 * 1024 + 1));

        try {
            LocalProxyPlugin.readBoundedLine(reader, 8 * 1024);
            fail("expected oversized HTTP line to be rejected");
        } catch (IOException expected) {
            assertEquals("http line exceeds 8192 bytes", expected.getMessage());
        }
    }

    @Test
    public void readBoundedLineDistinguishesCleanEofFromMidLineEof() throws Exception {
        assertNull(LocalProxyPlugin.readBoundedLine(reader(""), 8 * 1024));

        try {
            LocalProxyPlugin.readBoundedLine(reader("partial"), 8 * 1024);
            fail("expected EOF in the middle of an HTTP line to be rejected");
        } catch (IOException expected) {
            assertEquals("client closed mid-line after 7 bytes", expected.getMessage());
        }
    }

    @Test
    public void parseHeadersRejectsTooManyLines() throws Exception {
        String headers = repeat("X-Test: ignored\r\n", 200) + "\r\n";
        LocalProxyPlugin.HttpReq req = LocalProxyPlugin.parseHeaders(reader(headers), "/p/token", 200);

        assertNull(req);
    }

    private static BufferedReader reader(String value) {
        return new BufferedReader(
                new InputStreamReader(
                        new ByteArrayInputStream(value.getBytes(StandardCharsets.ISO_8859_1)),
                        StandardCharsets.ISO_8859_1),
                8 * 1024);
    }

    private static String repeat(char value, int count) {
        char[] chars = new char[count];
        java.util.Arrays.fill(chars, value);
        return new String(chars);
    }

    private static String repeat(String value, int count) {
        StringBuilder builder = new StringBuilder(value.length() * count);
        for (int i = 0; i < count; i++) {
            builder.append(value);
        }
        return builder.toString();
    }
}
