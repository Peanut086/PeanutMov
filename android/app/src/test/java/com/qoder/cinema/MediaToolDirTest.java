package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * §B12 尾巴 / §B6 噪音：两个目录动作的判定口径。
 *
 * 空目录回收：下载产物落在 `downloads/{mediaId}/`，删任务时 JS 只删文件（`Filesystem` 没有
 * rmdir），整部剧清理完就在盘上留一个用户看得见、App 点不掉的空壳。**只删空目录**是硬约束——
 * 同一目录里住着兄弟集的产物与边车，误删即删数据。
 *
 * 静默建目录：`Filesystem.mkdir` 把「已存在」当错误 reject，桥因此每次打一行 `W/JS:bridge`；
 * 这里把「已存在」收回正常通道（`exists`），同时保证同名占位是文件时不动它。
 *
 * 两者对越界 / 绝对路径一律回 `invalid` 而不是抛：`task.filePath` 历史上存过外接存储的绝对路径
 * （§B12 同源现场），那句「这里没有我们能管的目录」不是故障，不该变成桥级 W。
 */
public class MediaToolDirTest {

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private File dataRoot() throws IOException {
        return folder.newFolder("data", "files");
    }

    @Test
    public void removesOnlyEmptyDirectory() throws IOException {
        File root = dataRoot();
        File dir = new File(root, "downloads/media-1");
        assertTrue(dir.mkdirs());

        assertEquals(MediaToolPlugin.DIR_REMOVED, MediaToolPlugin.deleteEmptyDirUnder(root, "downloads/media-1"));
        assertFalse(dir.exists());
    }

    /** 关键护栏：还有兄弟集产物时一个字都不动 */
    @Test
    public void keepsDirectoryThatStillHoldsSiblingArtifact() throws IOException {
        File root = dataRoot();
        File dir = new File(root, "downloads/media-1");
        assertTrue(dir.mkdirs());
        File sibling = new File(dir, "ep-2.ts");
        assertTrue(sibling.createNewFile());

        assertEquals(MediaToolPlugin.DIR_NOT_EMPTY, MediaToolPlugin.deleteEmptyDirUnder(root, "downloads/media-1"));
        assertTrue(dir.exists());
        assertTrue(sibling.exists());
    }

    @Test
    public void missingDirectoryReportsAbsent() throws IOException {
        File root = dataRoot();
        assertEquals(MediaToolPlugin.DIR_ABSENT, MediaToolPlugin.deleteEmptyDirUnder(root, "downloads/media-1"));
    }

    @Test
    public void foreignAbsolutePathIsInvalidNotAnException() throws IOException {
        File root = dataRoot();
        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.deleteEmptyDirUnder(root, "/sdcard/TVBox/media-1"));
    }

    /** 目录名里出现 `..` 段与「目标其实是文件」都不允许动手 */
    @Test
    public void traversalAndFileTypeTargetsAreInvalid() throws IOException {
        File root = dataRoot();
        File downloads = new File(root, "downloads");
        assertTrue(downloads.mkdirs());
        File artifact = new File(downloads, "ep-1.ts");
        assertTrue(artifact.createNewFile());

        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.deleteEmptyDirUnder(root, "downloads/../downloads"));
        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.deleteEmptyDirUnder(root, "downloads/ep-1.ts"));
        assertTrue(artifact.exists());
    }

    @Test
    public void ensureDirCreatesNestedAndCountsExistingAsSuccess() throws IOException {
        File root = dataRoot();

        assertEquals(MediaToolPlugin.DIR_CREATED, MediaToolPlugin.ensureDirUnder(root, "downloads/media-1"));
        assertTrue(new File(root, "downloads/media-1").isDirectory());
        assertEquals(MediaToolPlugin.DIR_EXISTS, MediaToolPlugin.ensureDirUnder(root, "downloads/media-1"));
    }

    /** 「已存在」只对目录放行：同名占位是文件时不覆盖、不当成目录 */
    @Test
    public void ensureDirRefusesToShadowAnExistingFile() throws IOException {
        File root = dataRoot();
        File downloads = new File(root, "downloads");
        assertTrue(downloads.mkdirs());
        File occupying = new File(downloads, "media-1");
        assertTrue(occupying.createNewFile());

        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.ensureDirUnder(root, "downloads/media-1"));
        assertTrue(occupying.isFile());
    }

    @Test
    public void ensureDirRejectsPathsOutsideDataRoot() throws IOException {
        File root = dataRoot();
        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.ensureDirUnder(root, "/sdcard/TVBox/media-1"));
        assertEquals(MediaToolPlugin.DIR_INVALID, MediaToolPlugin.ensureDirUnder(root, "   "));
    }
}
