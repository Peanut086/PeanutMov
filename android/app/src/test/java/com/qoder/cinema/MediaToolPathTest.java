package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.fail;

import java.io.File;
import java.io.IOException;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * §B12：`resolveInData` 的路径口径。
 *
 * 原生下载桥（`RangeDownloader.buildFilePath`）回传的是 `getFilesDir()` 下的**绝对**路径，
 * 那份值进 `task.filePath` 后又被喂回这里做抽帧 / 复检 / TS 扫描。旧实现只认相对路径，
 * 于是直链任务的选集胶片墙、进度条预览、续播帧、存量转封装一律抛 `absolute-path`。
 * 修法是削掉数据根前缀，但「外接存储的绝对路径」与「越界」必须照旧拒绝——
 * 这两半都在安全边界（§8.3.7）上，所以各留用例锁住。
 */
public class MediaToolPathTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private static final String RELATIVE = "downloads/media-1/ep-1.mp4";

    private File dataRoot() throws IOException {
        return folder.newFolder("data", "files");
    }

    @Test
    public void relativePathStillResolvesUnderDataRoot() throws IOException {
        File root = dataRoot();
        assertEquals(new File(root, RELATIVE), MediaToolPlugin.resolveInData(root, RELATIVE));
    }

    /** 真机上出现过的四种绝对形态：数据根不同写法 + `file://` 前缀 */
    @Test
    public void dataRootAbsoluteFormsResolveToTheSameFile() throws IOException {
        File root = dataRoot();
        String[] forms = {
                "/data/user/0/com.qoder.cinema/files/" + RELATIVE,
                "/data/user/10/com.qoder.cinema/files/" + RELATIVE,
                "/data/data/com.qoder.cinema/files/" + RELATIVE,
                "file:///data/user/0/com.qoder.cinema/files/" + RELATIVE,
        };
        for (String form : forms) {
            assertEquals(form, new File(root, RELATIVE), MediaToolPlugin.resolveInData(root, form));
        }
    }

    @Test
    public void surroundingSlashesAndBlankAreStillIdempotent() throws IOException {
        File root = dataRoot();
        assertEquals(new File(root, RELATIVE), MediaToolPlugin.resolveInData(root, "  " + RELATIVE + "  "));
    }

    @Test
    public void foreignAbsolutePathsStayRejected() throws IOException {
        File root = dataRoot();
        assertRejected(root, "/sdcard/TVBox/a.mp4", "absolute-path");
        assertRejected(root, "\\server\\share\\a.mp4", "absolute-path");
        assertRejected(root, "C:/Users/x/a.mp4", "absolute-path");
    }

    @Test
    public void emptyAndTraversalAndEscapeStayRejected() throws IOException {
        File root = dataRoot();
        assertRejected(root, "", "empty-path");
        assertRejected(root, "   ", "empty-path");
        // 整串就是数据根：削完什么都不剩，不能退化成「指向根目录」
        assertRejected(root, "/data/user/0/com.qoder.cinema/files/", "empty-path");
        assertRejected(root, "downloads/../../escape.mp4", "path-traversal");
        assertRejected(root, "..", "path-traversal");
    }

    private void assertRejected(File root, String value, String expected) {
        try {
            MediaToolPlugin.resolveInData(root, value);
            fail("expected " + expected + " for " + value);
        } catch (IllegalArgumentException e) {
            assertEquals(expected, e.getMessage());
        }
    }
}
