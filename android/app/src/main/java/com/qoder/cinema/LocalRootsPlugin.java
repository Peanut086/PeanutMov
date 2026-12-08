package com.qoder.cinema;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.UriPermission;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;

/**
 * 本地目录根的 SAF 桥（IM-01 批次 B）。
 *
 * <h3>为什么必须自写插件</h3>
 * 已装的 {@code @capacitor/filesystem} 7.1.9 能读 / stat / 删单个 {@code content://} 文件，
 * 但 {@code readdir()} 的 Android 实现只有 {@code Resolved$Local → java.io.File} 一条通路，
 * 传目录树 uri 直接抛 {@code NotSupportedForContentScheme}；目录选择与
 * {@code takePersistableUriPermission} 也不在它的能力面内。所以「枚举用户选的目录」只能自己拿
 * {@link DocumentsContract} 做（前端契约见 {@code src/native/localFs.ts} 的 LocalRootsBridge）。
 *
 * <p>IM-03 的采样指纹也不能交给它：它的 readFile 把整个文件读成 base64 一次性回 JS，
 * 本地片库的一个视频是 GB 量级，那是一条必然 OOM 的路径。所以 {@code readSample} 自己拿
 * {@code openInputStream} + skip 只取头尾两段。
 *
 * <h3>权限口径</h3>
 * SAF 不需要任何 {@code uses-permission}，本类也不碰
 * {@code MANAGE_EXTERNAL_STORAGE}（那条继续只服务网盘 cookie 写文件）与
 * {@code READ_MEDIA_VIDEO}：用户选哪个目录就只拿到哪个目录及其子树的读取授权，且只申请
 * {@link Intent#FLAG_GRANT_READ_URI_PERMISSION}，不申请写。
 *
 * <h3>为什么 probe 先查持久授权再列举</h3>
 * Android 没有「持久授权被用户撤销」的广播，{@code query()} 在授权没了时抛
 * {@code SecurityException}、在目录本身没了时抛别的异常，两者都可能被 ROM 混着报。
 * 先照 {@code getPersistedUriPermissions()} 这份台账判定，才能把「要重新授权」
 * （{@code E_PERMISSION_REQUIRED}）和「目录不在了」（{@code E_ROOT_UNAVAILABLE}）分开——
 * 前端按这两个码分别给「重新授权」和「换目录」两种动作，混成一个就只剩一种。
 *
 * <h3>取消与失败的边界</h3>
 * 用户在系统选择器里返回 → {@code pickRoot}  resolve 空对象（前端归一为 {@code null}，不写记录、
 * 不报错）；授权拿不住（{@code takePersistableUriPermission} 被拒）→ {@code reject}，
 * 因为登记一条「重启后必然失效」的根比不登记更糟。
 */
@CapacitorPlugin(name = "LocalRoots")
public class LocalRootsPlugin extends Plugin {

    private static final String TAG = "LocalRoots";

    /** 前端靠这三个前缀分流错误码（见 {@code localFs.ts} 的 probe 兜底归一），改动要同步 */
    private static final String ERR_PERMISSION = "E_PERMISSION_REQUIRED";
    private static final String ERR_ROOT_UNAVAILABLE = "E_ROOT_UNAVAILABLE";
    /** {@code readBytes} 专用：超限是「这个文件不该挂」，不是「目录到不了」，混在一起会把拒绝说成故障 */
    private static final String ERR_TOO_LARGE = "E_TOO_LARGE";

    /** probe 的兜底列举上限，与前端 {@code LOCAL_ROOT_PROBE_LIMIT} 同值；前端总会显式传 */
    private static final int DEFAULT_PROBE_LIMIT = 200;

    /** {@code listChildren} 的默认页大小，与前端 {@code LOCAL_SCAN_CHILD_LIMIT} 同值 */
    private static final int DEFAULT_CHILD_LIMIT = 2000;

    /** 单次调用的硬上限：一次桥调用回太多条目会把 WebView 的 JSON 解析变成大块同步耗时 */
    private static final int MAX_CHILD_LIMIT = 5000;

    /** 采样默认字节数（与前端 `LOCAL_SCAN_SAMPLE_HEAD_BYTES` 同值，任一侧缺参时用这个） */
    private static final int DEFAULT_SAMPLE_BYTES = 256 * 1024;
    /** 单段上限：前端要更多也只给这么多，避免一次调用把几 MB 塞进 JSBridge 的 JSON */
    private static final int MAX_SAMPLE_BYTES = 1024 * 1024;

    /** 封面长边默认上限，与前端 {@code LOCAL_POSTER_MAX_EDGE} 同值 */
    private static final int DEFAULT_POSTER_EDGE = 512;
    /** 低于这条边长不算「要一张能看的图」，按默认值走（防外部把上限调成 1px 而白读一次） */
    private static final int MIN_POSTER_EDGE = 32;
    /** 封面长边硬上限：再大就不是列表封面了，也不该让一次调用占着几 MB base64 */
    private static final int MAX_POSTER_EDGE = 1024;
    /** 允许尝试解码的原图体积上限，与前端 {@code LOCAL_POSTER_MAX_SOURCE_BYTES} 同值 */
    private static final int DEFAULT_POSTER_BYTES = 8 * 1024 * 1024;
    /** JPEG 质量，与前端 {@code LOCAL_POSTER_JPEG_QUALITY}（0.82）同值；改一侧要改另一侧 */
    private static final int POSTER_JPEG_QUALITY = 82;

    /**
     * {@code readBytes} 的整文件上限，与前端 {@code LOCAL_SUBTITLE_MAX_BYTES} 同值（MD-04 批次 B）。
     *
     * <p>比采样段上限大是因为用途不同：采样只要能区分内容，字幕必须拿全。代价是这里的一次调用
     * 峰值内存约等于文件大小的 4 倍（字节数组 + base64 串 + JS 侧解码），所以宁可拒绝也不能放开。
     */
    private static final int MAX_READ_BYTES = 4 * 1024 * 1024;

    /** 正在等用户重新指认的那个目录（同一时刻只可能有一个授权流程在跑） */
    private Uri pendingAuthTarget;

    /**
     * 能力快照。API 29+ 的 {@code ACTION_OPEN_DOCUMENT_TREE} 是标配，这里如实报「支持」；
     * 真有被 ROM 裁掉 DocumentsUI 的机器，失败点在 {@link #pickRoot} 上，由它把原因 reject 出去。
     *
     * <p>刻意不用 {@code queryIntentActivities()} 之类的可见性查询来提前判定：Android 11 起
     * 查询结果受包可见性过滤影响，一旦查空就会把「添加」按钮永久禁掉——那是比弹窗报错
     * 更糟的假阴性（{@code startActivity} 本身不受这条过滤影响）。
     */
    @PluginMethod
    public void capability(PluginCall call) {
        JSObject out = new JSObject();
        out.put("supported", true);
        out.put("mode", "saf-tree");
        out.put("reason", "");
        call.resolve(out);
    }

    /**
     * 拉起系统目录选择器。{@code initialUri} 只用于把选择器开到原目录旁边，
     * 不是「必须选这里」——SAF 没有这种约束。
     */
    @PluginMethod
    public void pickRoot(PluginCall call) {
        String blocker = openDocumentTree(call, call.getString("initialUri"), "onRootPicked");
        if (blocker != null) {
            call.reject(blocker);
        }
    }

    @ActivityCallback
    private void onRootPicked(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Uri tree = pickedTree(result);
        if (tree == null) {
            // 取消不是失败：空对象让前端走 null 分支
            call.resolve(new JSObject());
            return;
        }
        if (!takePersistable(tree)) {
            call.reject("该目录的授权无法长期保留（系统拒绝了持久化），请更换目录后重试");
            return;
        }
        JSObject out = new JSObject();
        out.put("uri", tree.toString());
        out.put("displayName", displayNameOf(tree));
        AppLog.i(TAG, "local root granted: " + tree);
        call.resolve(out);
    }

    /** 系统侧当前还留着的目录授权台账（前端用它对齐「库里有条目但系统没授权」这类漂移） */
    @PluginMethod
    public void listPersisted(PluginCall call) {
        JSArray entries = new JSArray();
        try {
            for (UriPermission permission : persistedPermissions()) {
                Uri uri = permission.getUri();
                if (!permission.isReadPermission() || !isTree(uri)) {
                    continue;
                }
                JSObject item = new JSObject();
                item.put("uri", uri.toString());
                item.put("displayName", displayNameOf(uri));
                item.put("persisted", true);
                entries.put(item);
            }
        } catch (Exception error) {
            // 台账读不到就当没有：这条链路的真相最终由 probe 决定，不能在这里把面板打死
            AppLog.w(TAG, "read persisted uri permissions failed", error);
        }
        JSObject out = new JSObject();
        out.put("entries", entries);
        call.resolve(out);
    }

    /**
     * 权限探针：列举根目录下前 {@code limit} 个条目，只回条数。
     * 空目录返回 {@code count=0} 且算成功——「没有文件」和「进不去」是两件事。
     */
    @PluginMethod
    public void probe(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        Integer limit = call.getInt("limit");
        int max = limit == null || limit <= 0 ? DEFAULT_PROBE_LIMIT : limit;
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(
                    tree, DocumentsContract.getTreeDocumentId(tree));
            try (Cursor cursor = getContext().getContentResolver().query(
                    children,
                    new String[] { DocumentsContract.Document.COLUMN_DOCUMENT_ID },
                    null,
                    null,
                    null)) {
                if (cursor == null) {
                    call.reject(ERR_ROOT_UNAVAILABLE + "：目录枚举没有返回结果");
                    return;
                }
                int count = 0;
                while (count < max && cursor.moveToNext()) {
                    count++;
                }
                JSObject out = new JSObject();
                out.put("count", count);
                call.resolve(out);
            }
        } catch (SecurityException error) {
            // 台账说授权还在但查询被拒：OEM ROM 上确实存在，按「需要重新授权」处理更安全
            AppLog.w(TAG, "probe denied: " + tree, error);
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
        } catch (Exception error) {
            AppLog.w(TAG, "probe failed: " + tree, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
        }
    }

    /**
     * 「重新授权」在 SAF 语境下能做的事：授权还在就照实回答，不在就把用户带回选择器
     * 让他重新指认**同一个**目录。选到别的目录不算成功——那是另一个根（id 由 uri 派生），
     * 替用户改 uri 等于悄悄换了他选的目录。
     */
    @PluginMethod
    public void requestAccess(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            resolveDecision(call, "denied");
            return;
        }
        if (hasPersistedRead(tree)) {
            // 权限没问题，接着交给前端 probe 定状态（多半是目录本身没了 = missing）
            resolveDecision(call, "granted");
            return;
        }
        pendingAuthTarget = tree;
        String blocker = openDocumentTree(call, tree.toString(), "onReaccessPicked");
        if (blocker != null) {
            pendingAuthTarget = null;
            resolveDecision(call, "denied");
        }
    }

    @ActivityCallback
    private void onReaccessPicked(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        Uri target = pendingAuthTarget;
        pendingAuthTarget = null;
        Uri picked = pickedTree(result);
        if (picked == null || target == null || !picked.equals(target)) {
            if (picked != null && target != null) {
                AppLog.w(TAG, "reauth pointed at another tree, kept out of this root: " + picked);
            }
            resolveDecision(call, "denied");
            return;
        }
        resolveDecision(call, takePersistable(picked) ? "granted" : "denied");
    }

    /** 移除根时尽力放开授权。失败也只记日志：记录已经要删了，不能因撤销失败把删除卡住 */
    @PluginMethod
    public void release(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree != null) {
            try {
                getContext().getContentResolver()
                        .releasePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                AppLog.i(TAG, "local root permission released: " + tree);
            } catch (Exception error) {
                AppLog.w(TAG, "release persistable permission failed: " + tree, error);
            }
        }
        call.resolve();
    }

    /**
     * 枚举一个目录的直接子项（IM-02 批次 B）。
     *
     * <p>{@code documentId} 传空表示根目录，由这里用 {@code getTreeDocumentId(tree)} 解析——
     * 前端不该猜 provider 的根标识。子项则一律回传 provider 给的 {@code document_id}：
     * MediaProvider / MTP / 网盘类 provider 的 id 是不透明值（如 {@code image:12345}），
     * 拼不出「根 id + 相对路径」，续扫必须靠存下来的原值。
     *
     * <p>{@code offset} 是目录内兜底分页（SAF 没有服务端游标）：正常目录一次取完，
     * 只有超大目录才会走到第二次。{@code nextOffset} 为 null 即该目录已到底。
     *
     * <p>排序刻意不指定：{@code sortOrder} 由各 provider 自己解释，跨 provider 不保证一致，
     * 也不保证两次查询稳定；分页稳定性靠「目录粒度游标」而不是序稳定（方案决策 V1）。
     */
    @PluginMethod
    public void listChildren(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        String documentId = call.getString("documentId");
        Integer offsetArg = call.getInt("offset");
        Integer limitArg = call.getInt("limit");
        int offset = offsetArg == null || offsetArg < 0 ? 0 : offsetArg;
        int limit = limitArg == null || limitArg <= 0 ? DEFAULT_CHILD_LIMIT : Math.min(limitArg, MAX_CHILD_LIMIT);
        try {
            String parent = documentId == null || documentId.isEmpty()
                    ? DocumentsContract.getTreeDocumentId(tree)
                    : documentId;
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent);
            try (Cursor cursor = getContext().getContentResolver().query(
                    children, CHILD_COLUMNS, null, null, null)) {
                if (cursor == null) {
                    call.reject(ERR_ROOT_UNAVAILABLE + "：目录枚举没有返回结果");
                    return;
                }
                for (int skipped = 0; skipped < offset && cursor.moveToNext(); skipped++) {
                    // 纯跳过：SAF 没有 offset 参数
                }
                JSArray entries = new JSArray();
                int taken = 0;
                while (taken < limit && cursor.moveToNext()) {
                    entries.put(childEntry(cursor));
                    taken++;
                }
                boolean more = cursor.moveToNext();
                JSObject out = new JSObject();
                out.put("entries", entries);
                out.put("nextOffset", more ? Integer.valueOf(offset + taken) : null);
                call.resolve(out);
            }
        } catch (SecurityException error) {
            AppLog.w(TAG, "listChildren denied: " + tree, error);
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
        } catch (Exception error) {
            AppLog.w(TAG, "listChildren failed: " + tree, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
        }
    }

    /**
     * 取一个文件的头/尾采样字节（IM-03 批次 B）。
     *
     * <p>为什么不让前端用 {@code @capacitor/filesystem} 的 readFile：它把整个文件读成
     * base64 一次性回来。本地片库的「一个视频」是 GB 量级，那是一条必然 OOM 的路径。
     * 这里只按请求量取头尾两段，中间几百 MB 的媒体数据一个字节都不过桥。
     *
     * <p>文件定位优先用枚举时存下来的 {@code documentId}（provider 给的不透明值，拼不出来），
     * 没有才退回「根文档 id + 相对路径」——SAF 的 tree documentId 对本地 provider 就是路径形态，
     * 但对 MTP / 网盘类 provider 不成立，所以那条只作兜底，判不到的按目录不可访问回。
     *
     * <p>错误码与 {@code probe}/{@code listChildren} 同一套：{@code SecurityException} 是授权没了
     * （{@code E_PERMISSION_REQUIRED}），其它一律 {@code E_ROOT_UNAVAILABLE}，前端据此把条目
     * 分成「要重新授权」和「文件不在了」两种处理（决策 W4）。
     */
    @PluginMethod
    public void readSample(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        String relativePath = call.getString("relativePath");
        String documentId = sampleDocumentId(tree, call.getString("documentId"), relativePath);
        if (documentId == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：既没有目录文档标识也无法由相对路径推出");
            return;
        }
        int headWant = clampSample(call.getInt("headBytes"), DEFAULT_SAMPLE_BYTES);
        int tailWant = clampSample(call.getInt("tailBytes"), DEFAULT_SAMPLE_BYTES);
        Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, documentId);
        try (InputStream in = getContext().getContentResolver().openInputStream(file)) {
            if (in == null) {
                call.reject(ERR_ROOT_UNAVAILABLE + "：系统没有打开这个文件");
                return;
            }
            Long size = call.getLong("size");
            if (size == null) {
                size = queryDocumentSize(file);
            }
            JSObject out = new JSObject();
            byte[] head = readUpTo(in, headWant);
            out.put("head", head.length == 0 ? null : Base64.encodeToString(head, Base64.NO_WRAP));
            byte[] tail = null;
            // 知道总长才谈得上「尾部」：SAF 的流不支持 seek，没有 size 就只能顺序读完整个文件，
            // 那正是本方法要避开的代价，所以宁可回 null 让前端按「只比了头部」处理。
            if (tailWant > 0 && size != null && size > head.length) {
                long tailStart = Math.max((long) head.length, size - tailWant);
                skipFully(in, tailStart - head.length);
                byte[] candidate = readUpTo(in, tailWant);
                tail = candidate.length == 0 ? null : candidate;
            }
            out.put("tail", tail == null ? null : Base64.encodeToString(tail, Base64.NO_WRAP));
            out.put("size", size);
            call.resolve(out);
        } catch (SecurityException error) {
            AppLog.w(TAG, "readSample denied: " + file, error);
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
        } catch (Throwable error) {
            // 采样是可选增强：任何异常（含 NoSuchMethodError 这类 Error）都只让这一条退回「只比 stat」，
            // 不能让整条插件线程崩掉应用。
            AppLog.w(TAG, "readSample failed: " + file, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
        }
    }

    /**
     * 读一张目录里的图片当封面（MD-03 批次 B）。
     *
     * <p>与 {@code readSample} 的区别是这一头要的是「能显示的图」而不是「原字节」，所以不能
     * 照抄那段：本地片库的一张海报可能是手机相册导出的 4000×6000 原图，整段过桥（base64 还要
     * ×1.33）既慢又占 WebView 内存。这里在<b>解码时</b>就降采样，只让最终几十 KB 的 JPEG 过桥。
     *
     * <p>三步各有分工，缺一步都会出具体问题：
     * <ol>
     *   <li>{@code inJustDecodeBounds} 先只读尺寸——不解像素就能拿到宽高与 mime，据此决定
     *       要不要开始解（原图体积超上限就干脆不读）；</li>
     *   <li>{@code inSampleSize} 取「仍不小于目标边长」的最大 2 的幂：解码器只对 2 的幂做优化，
     *       取非 2 次幂会退化成整幅解码；这样解出来的图最多是目标的 2 倍大；</li>
     *   <li>矩阵再把那 2 倍缩到精确边长。两端最终宽高一致（Web 侧同一条规则见
     *       {@code localFs.web.ts} 的 {@code posterTargetSize}），且<b>绝不放大</b>。</li>
     * </ol>
     *
     * <p>透明通道：PNG / WebP / GIF 解码后直接压 JPEG 会把透明处变成黑的（JPEG 没有 alpha，
     * 而解码位图带着 alpha 通道），所以这三种先铺一层黑底再合。片库海报多为不透明图，这一步
     * 只是不让「透明 PNG logo 当封面」变成一块黑斑加一条说不清的反馈。
     *
     * <p>{@code image} 回 {@code null} = 这张图当封面用不了（解不开 / 超体积上限），与
     * 「授权没了」是两件事，后者仍然 reject 带 {@code E_PERMISSION_REQUIRED} 前缀：
     * 前端的负缓存按 key 记账，两种原因的日志要分得开。
     */
    @PluginMethod
    public void readImage(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        String relativePath = call.getString("relativePath");
        String documentId = sampleDocumentId(tree, call.getString("documentId"), relativePath);
        if (documentId == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：既没有目录文档标识也无法由相对路径推出");
            return;
        }
        int maxEdge = clampEdge(call.getInt("maxEdge"));
        int maxBytes = clampBytes(call.getInt("maxBytes"));
        Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, documentId);
        JSObject out = new JSObject();
        Long size = call.getLong("size");
        if (size == null) {
            size = queryDocumentSize(file);
        }
        if (size != null && size > maxBytes) {
            AppLog.w(TAG, "readImage skipped (size " + size + " > " + maxBytes + "): " + file);
            out.put("image", null);
            call.resolve(out);
            return;
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        try (InputStream in = getContext().getContentResolver().openInputStream(file)) {
            if (in == null) {
                call.reject(ERR_ROOT_UNAVAILABLE + "：系统没有打开这个文件");
                return;
            }
            BitmapFactory.decodeStream(in, null, bounds);
        } catch (SecurityException error) {
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
            return;
        } catch (Throwable error) {
            AppLog.w(TAG, "readImage bounds failed: " + file, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
            return;
        }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            // 解不出尺寸 = 这不是本机能解的图（HEIC 在部分 ROM 上没有解码器），不是授权问题
            AppLog.w(TAG, "readImage undecodable: " + file + " mime=" + bounds.outMimeType);
            out.put("image", null);
            call.resolve(out);
            return;
        }
        int[] target = posterTargetSize(bounds.outWidth, bounds.outHeight, maxEdge);
        Bitmap bitmap;
        try {
            bitmap = decodeSampled(file, sampleSizeFor(bounds.outWidth, bounds.outHeight, maxEdge));
        } catch (SecurityException error) {
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
            return;
        } catch (Throwable error) {
            AppLog.w(TAG, "readImage decode failed: " + file, error);
            out.put("image", null);
            call.resolve(out);
            return;
        }
        if (bitmap == null) {
            AppLog.w(TAG, "readImage decode returned null: " + file);
            out.put("image", null);
            call.resolve(out);
            return;
        }
        try {
            Bitmap flattened = hasAlpha(bounds.outMimeType) ? flattenOntoBlack(bitmap) : bitmap;
            Bitmap scaled = scaleTo(flattened, target[0], target[1]);
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            scaled.compress(Bitmap.CompressFormat.JPEG, POSTER_JPEG_QUALITY, bytes);
            if (scaled != flattened) scaled.recycle();
            if (flattened != bitmap) flattened.recycle();
            out.put("image", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP));
            call.resolve(out);
        } catch (Throwable error) {
            // 编码失败同样只让这一张退回占位，不能让一个封面崩掉应用
            AppLog.w(TAG, "readImage encode failed: " + file, error);
            out.put("image", null);
            call.resolve(out);
        } finally {
            bitmap.recycle();
        }
    }

    /**
     * 读取一个文件的**全部**字节（MD-04 批次 B，前端契约见 {@code localFs.ts} 的 readFileBytes）。
     *
     * <p>存在的理由不是 {@code readSample} 不能读全文件，而是它**会静默截断**：{@link #clampSample}
     * 把单段压在 {@code MAX_SAMPLE_BYTES}，超出部分根本不回，采样那边这是"只比了头部"，字幕那边
     * 同样的行为就是拿半截内容解出半截 cue 还照样上屏——用户以为字幕只有这么多句。所以本方法
     * 多读 1 字节用于判定，越界一律 reject {@code E_TOO_LARGE}，宁可挂不上也不交半成品。
     *
     * <p>不做的事：不为大文件开分片协议。字幕是文本，超过 {@code MAX_READ_BYTES} 就没有可靠挂载
     * 的意义（{@code .sub} 位图字幕本来也不走这条路），拒绝 + 说明比支持半个更诚实。
     */
    @PluginMethod
    public void readBytes(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        String relativePath = call.getString("relativePath");
        String documentId = sampleDocumentId(tree, call.getString("documentId"), relativePath);
        if (documentId == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：既没有目录文档标识也无法由相对路径推出");
            return;
        }
        int max = clampRead(call.getInt("maxBytes"));
        Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, documentId);
        try (InputStream in = getContext().getContentResolver().openInputStream(file)) {
            if (in == null) {
                call.reject(ERR_ROOT_UNAVAILABLE + "：系统没有打开这个文件");
                return;
            }
            byte[] data = readUpTo(in, max + 1);
            if (data.length > max) {
                call.reject(ERR_TOO_LARGE + "：文件 " + data.length + " 字节，超过上限 " + max);
                return;
            }
            Long size = call.getLong("size");
            if (size == null) {
                size = queryDocumentSize(file);
            }
            JSObject out = new JSObject();
            // 空文件回 null + size 0，前端据此区分"这是空的"与"没读到"（口径同 readSample 的 head）
            out.put("data", data.length == 0 ? null : Base64.encodeToString(data, Base64.NO_WRAP));
            out.put("size", size != null ? size : (long) data.length);
            call.resolve(out);
        } catch (SecurityException error) {
            AppLog.w(TAG, "readBytes denied: " + file, error);
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
        } catch (Throwable error) {
            AppLog.w(TAG, "readBytes failed: " + file, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
        }
    }

    /**
     * PL-01：把一个索引里的文件变成 ExoPlayer 可直接吃的 document URI。
     *
     * <p>只做 URI 转换与授权校验，**不读一个字节**：`DefaultDataSource` 内建 content scheme，
     * 真正的随机读取由系统的 `ContentDataSource` 负责。mime 必须显式交出去——document URI
     * 没有扩展名，ExoPlayer 从 URI 猜不出容器类型。
     */
    @PluginMethod
    public void resolvePlayableUri(PluginCall call) {
        Uri tree = parseTree(call.getString("uri"));
        if (tree == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：记录里的目录标识在当前系统里不成立");
            return;
        }
        if (!hasPersistedRead(tree)) {
            call.reject(ERR_PERMISSION + "：系统已不再保留该目录的持久授权");
            return;
        }
        String relativePath = call.getString("relativePath");
        String documentId = sampleDocumentId(tree, call.getString("documentId"), relativePath);
        if (documentId == null) {
            call.reject(ERR_ROOT_UNAVAILABLE + "：既没有目录文档标识也无法由相对路径推出");
            return;
        }
        Uri file = DocumentsContract.buildDocumentUriUsingTree(tree, documentId);
        try {
            JSObject out = new JSObject();
            out.put("uri", file.toString());
            out.put("mimeType", getContext().getContentResolver().getType(file));
            Long size = call.getLong("size");
            out.put("size", size != null ? size : queryDocumentSize(file));
            call.resolve(out);
        } catch (SecurityException error) {
            AppLog.w(TAG, "resolvePlayableUri denied: " + file, error);
            call.reject(ERR_PERMISSION + "：" + error.getMessage());
        } catch (Throwable error) {
            AppLog.w(TAG, "resolvePlayableUri failed: " + file, error);
            call.reject(ERR_ROOT_UNAVAILABLE + "：" + error.getMessage());
        }
    }

    /* ---------- 内部工具 ---------- */

    /** 整文件读取请求量归一：不传或传得不合法时按上限走，前端永远别想越过 {@link #MAX_READ_BYTES} */
    private int clampRead(Integer requested) {
        if (requested == null || requested <= 0) {
            return MAX_READ_BYTES;
        }
        return Math.min(requested, MAX_READ_BYTES);
    }

    /** 采样请求量归一：前端没给或给得不合法（≤0 / 超上限）时收到安全范围内 */
    private int clampSample(Integer requested, int fallback) {
        if (requested == null || requested < 0) {
            return fallback;
        }
        return Math.min(requested, MAX_SAMPLE_BYTES);
    }

    /** 封面长边归一：没给或不合法时用默认值，并封顶在 {@code MAX_POSTER_EDGE}（列表位用不着更大） */
    private int clampEdge(Integer requested) {
        if (requested == null || requested < MIN_POSTER_EDGE) {
            return DEFAULT_POSTER_EDGE;
        }
        return Math.min(requested, MAX_POSTER_EDGE);
    }

    /** 原图体积上限归一：只允许比默认更严，不允许放宽——那道闸是保护解码内存的，不是给调用方调的 */
    private int clampBytes(Integer requested) {
        if (requested == null || requested <= 0) {
            return DEFAULT_POSTER_BYTES;
        }
        return Math.min(requested, DEFAULT_POSTER_BYTES);
    }

    /**
     * 解码期降采样倍率：取「缩完仍不小于目标长边」的最大 2 的幂。
     *
     * <p>非 2 次幂会让 {@code BitmapFactory} 退化成整幅解码，内存一分都不省，所以宁可多解到
     * 目标的 2 倍以内，剩下的零头由 {@link #scaleTo} 缩掉。
     */
    private int sampleSizeFor(int width, int height, int maxEdge) {
        int longEdge = Math.max(width, height);
        int sample = 1;
        while (longEdge / (sample * 2) >= maxEdge) {
            sample *= 2;
        }
        return sample;
    }

    /** 缩放目标：长边封顶、绝不放大。算式与前端 {@code posterTargetSize} 逐字对应 */
    private int[] posterTargetSize(int width, int height, int maxEdge) {
        int longEdge = Math.max(width, height);
        if (longEdge <= maxEdge) {
            return new int[] { width, height };
        }
        float ratio = (float) maxEdge / (float) longEdge;
        return new int[] { Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio)) };
    }

    /** 带透明通道的容器格式（JPEG 没有 alpha，不铺底就会把透明处压成一块黑斑） */
    private boolean hasAlpha(String mime) {
        if (mime == null) {
            return false;
        }
        String lower = mime.toLowerCase();
        return lower.contains("png") || lower.contains("webp") || lower.contains("gif");
    }

    /** 把带 alpha 的位图铺到黑底上（尺寸不变）。失败回原图：糊一点有封面，抛异常没有封面 */
    private Bitmap flattenOntoBlack(Bitmap source) {
        try {
            Bitmap result = Bitmap.createBitmap(source.getWidth(), source.getHeight(), Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(result);
            canvas.drawColor(Color.BLACK);
            canvas.drawBitmap(source, 0f, 0f, null);
            return result;
        } catch (Throwable error) {
            AppLog.w(TAG, "flatten poster onto black failed", error);
            return source;
        }
    }

    /** 精确收到目标边长；已经是目标尺寸就原样返回（调用方靠引用相等判断要不要回收） */
    private Bitmap scaleTo(Bitmap source, int width, int height) {
        if (source.getWidth() == width && source.getHeight() == height) {
            return source;
        }
        try {
            float sx = (float) width / (float) source.getWidth();
            float sy = (float) height / (float) source.getHeight();
            Matrix matrix = new Matrix();
            matrix.postScale(sx, sy);
            Bitmap scaled = Bitmap.createBitmap(
                    source, 0, 0, source.getWidth(), source.getHeight(), matrix, true);
            return scaled == null ? source : scaled;
        } catch (Throwable error) {
            AppLog.w(TAG, "scale poster failed", error);
            return source;
        }
    }

    /**
     * 按 2 的幂降采样解码一个 SAF 文件。
     *
     * <p>只有 {@code OutOfMemoryError} 才重试（倍率翻倍）：返回 null 是「这台机器解不开这种图」，
     * 再试一次也只是多花一遍时间。低内存 ROM 上解码大图 OOM 是真实存在的，而这一轮后面还有
     * 几十张要读——崩应用和「这块就是占位图」之间没有第二种选择。
     */
    private Bitmap decodeSampled(Uri file, int sampleSize) throws IOException {
        int sample = Math.max(1, sampleSize);
        for (int attempt = 0; attempt < 2; attempt += 1) {
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sample;
            try (InputStream in = getContext().getContentResolver().openInputStream(file)) {
                if (in == null) {
                    return null;
                }
                return BitmapFactory.decodeStream(in, null, options);
            } catch (OutOfMemoryError error) {
                AppLog.w(TAG, "readImage OOM at sample " + sample + "，翻倍重试: " + file);
                sample *= 2;
            }
        }
        return null;
    }

    /**
     * 文件级 documentId：优先用枚举时存下来的原值，其次才试「根文档 id + 相对路径」。
     *
     * <p>第二条只对本地 provider 成立（{@code primary:Movies/a/b.mkv} 这种路径形态）；
     * MTP / 网盘类 provider 的 id 是不透明值，拼出来指向不存在的东西，所以拼不出来就回
     * {@code null} 让调用方按「目录不可访问」处理，而不是拿着一个假 id 去 open。
     */
    private String sampleDocumentId(Uri tree, String documentId, String relativePath) {
        if (documentId != null && !documentId.isEmpty()) {
            return documentId;
        }
        if (relativePath == null || relativePath.isEmpty()) {
            return null;
        }
        String rootDoc = DocumentsContract.getTreeDocumentId(tree);
        if (rootDoc == null || rootDoc.isEmpty()) {
            return null;
        }
        String path = relativePath.replaceAll("^/+", "").replaceAll("^\\./", "");
        return path.isEmpty() ? null : rootDoc + "/" + path;
    }

    /** 查单个文档的字节数；provider 不给这一列就回 null（不猜） */
    private Long queryDocumentSize(Uri file) {
        try (Cursor cursor = getContext().getContentResolver().query(
                file,
                new String[] { DocumentsContract.Document.COLUMN_SIZE },
                null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) {
                return null;
            }
            return longColumn(cursor, DocumentsContract.Document.COLUMN_SIZE);
        } catch (Exception error) {
            AppLog.w(TAG, "query document size failed: " + file, error);
            return null;
        }
    }

    /**
     * 跳过 {@code count} 个字节。
     *
     * <p>{@code InputStream.skip()} 允许少跳（{@code ContentProviderInputStream} 就会），
     * 只调一次会让尾部取到中间内容，所以循环补跳；补不动了就退回逐块丢弃。
     * 遇到 EOF（read 返回 -1）立刻停，不为了凑数把整个文件读完。
     */
    private void skipFully(InputStream in, long count) throws IOException {
        long remaining = count;
        byte[] sink = new byte[64 * 1024];
        while (remaining > 0) {
            long skipped = in.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
                continue;
            }
            int read = in.read(sink, 0, (int) Math.min(remaining, sink.length));
            if (read < 0) {
                return;
            }
            remaining -= read;
        }
    }

    /**
     * 读到 EOF 或读满 max 为止——等价于 {@code InputStream#readNBytes(int)}，但那个方法是
     * Android API 33 才进框架的，在 32 上一调用就 NoSuchMethodError 把进程带走，所以手写成循环。
     */
    private byte[] readUpTo(InputStream in, int max) throws IOException {
        byte[] buf = new byte[Math.max(0, max)];
        int done = 0;
        while (done < buf.length) {
            int read = in.read(buf, done, buf.length - done);
            if (read < 0) {
                break;
            }
            done += read;
        }
        return done == buf.length ? buf : java.util.Arrays.copyOf(buf, done);
    }

    /** 子项查询要的列；provider 少给某一列时 {@link #childEntry} 按缺失处理，不整体失败 */
    private static final String[] CHILD_COLUMNS = new String[] {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    };

    private JSObject childEntry(Cursor cursor) {
        JSObject item = new JSObject();
        item.put("documentId", stringColumn(cursor, DocumentsContract.Document.COLUMN_DOCUMENT_ID));
        item.put("name", stringColumn(cursor, DocumentsContract.Document.COLUMN_DISPLAY_NAME));
        String mime = stringColumn(cursor, DocumentsContract.Document.COLUMN_MIME_TYPE);
        item.put("mimeType", mime);
        item.put("isDirectory", DocumentsContract.Document.MIME_TYPE_DIR.equals(mime));
        Long size = longColumn(cursor, DocumentsContract.Document.COLUMN_SIZE);
        item.put("size", size);
        Long mtime = longColumn(cursor, DocumentsContract.Document.COLUMN_LAST_MODIFIED);
        item.put("mtimeMs", mtime);
        return item;
    }

    private String stringColumn(Cursor cursor, String column) {
        int index = cursor.getColumnIndex(column);
        if (index < 0 || cursor.isNull(index)) {
            return null;
        }
        return cursor.getString(index);
    }

    private Long longColumn(Cursor cursor, String column) {
        int index = cursor.getColumnIndex(column);
        if (index < 0 || cursor.isNull(index)) {
            return null;
        }
        long value = cursor.getLong(index);
        // 部分 provider 用 -1 表示「不知道」，与前端 LocalEntry 的 null 同义，不原样带回去
        return value < 0 ? null : value;
    }

    private void resolveDecision(PluginCall call, String decision) {
        JSObject out = new JSObject();
        out.put("decision", decision);
        call.resolve(out);
    }

    private List<UriPermission> persistedPermissions() {
        List<UriPermission> permissions = getContext().getContentResolver().getPersistedUriPermissions();
        return permissions == null ? java.util.Collections.<UriPermission>emptyList() : permissions;
    }

    /**
     * 台账里是否还留着这条目录树的可读持久授权。
     *
     * <p>{@code UriPermission} 的公开面只有 {@code getUri()} / {@code isReadPermission()} /
     * {@code isWritePermission()} / {@code getPersistedTime()}（后三个 API 19+），flag 位读不到，
     * 所以「有没有读权限」只能问 {@code isReadPermission()}。本应用只以
     * {@link Intent#FLAG_GRANT_READ_URI_PERMISSION} 取过持久授权（全仓唯一调用点在
     * {@link #takePersistable}），台账里出现的条目必然是读授权，写位不参与判定。
     */
    private boolean hasPersistedRead(Uri tree) {
        try {
            for (UriPermission permission : persistedPermissions()) {
                if (tree.equals(permission.getUri()) && permission.isReadPermission()) {
                    return true;
                }
            }
        } catch (Exception error) {
            AppLog.w(TAG, "read persisted permissions failed", error);
        }
        return false;
    }

    private boolean takePersistable(Uri tree) {
        try {
            getContext().getContentResolver()
                    .takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            return true;
        } catch (SecurityException | IllegalArgumentException error) {
            AppLog.w(TAG, "takePersistableUriPermission refused: " + tree, error);
            return false;
        }
    }

    /** 从活动结果里取目录树 uri；取消、失败、非 tree uri 一律 null */
    private Uri pickedTree(ActivityResult result) {
        if (result == null || result.getResultCode() != Activity.RESULT_OK) {
            return null;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        return isTree(uri) ? uri : null;
    }

    /**
     * 拉起系统目录选择器，结果交给 {@code callbackName}。{@code initialUri} 只用于把界面开到
     * 原目录旁边，SAF 没有「必须选这里」这种约束。
     *
     * <p>成功发起返回 {@code null}，未能发起返回一句给用户看得懂的原因。刻意不带
     * {@link Intent#CATEGORY_OPENABLE}：真机实测（华为 NTH_AN00 / API 31）该 action 只有
     * {@code com.android.documentsui/.picker.PickActivity} 以 {@code category.DEFAULT} 响应，
     * {@code query-activities} 加不加 OPENABLE 分别是 1 个和 0 个命中——那个类别是给
     * {@code ACTION_OPEN_DOCUMENT} 挑单个文件用的，加到目录树上就变成「没有 activity 接」的
     * {@link ActivityNotFoundException}。
     *
     * <p>同样刻意不提前用 {@code queryIntentActivities} 预判「这台机器有没有 DocumentsUI」：
     * 一旦据此禁用入口，判错一次用户就永远加不了目录。只在真拉不起来时报一句解释。
     */
    private String openDocumentTree(PluginCall call, String initialUri, String callbackName) {
        if (getActivity() == null) {
            return "当前界面不可用，请稍后重试";
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        Uri initial = parseTree(initialUri);
        if (initial != null) {
            intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, initial);
        }
        try {
            startActivityForResult(call, intent, callbackName);
            return null;
        } catch (ActivityNotFoundException error) {
            AppLog.w(TAG, "no documents ui for " + callbackName, error);
            return "这台设备没有可用的目录选择器（系统文档界面缺失或被停用），请恢复后再试";
        }
    }

    private Uri parseTree(String raw) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        try {
            Uri uri = Uri.parse(raw);
            return isTree(uri) ? uri : null;
        } catch (Exception error) {
            return null;
        }
    }

    private boolean isTree(Uri uri) {
        try {
            return uri != null && DocumentsContract.isTreeUri(uri);
        } catch (Exception error) {
            return false;
        }
    }

    /**
     * 目录显示名：先问 DocumentsProvider（最准，含中文与奇怪转义的原样），问不到再退回
     * 树 uri 的文档 id 尾段（形如 {@code primary:Movies/片库} → {@code 片库}）。
     * 绝不从 {@code getPath()} 造「真实路径」——SAF uri 根本没有路径概念。
     */
    private String displayNameOf(Uri tree) {
        try {
            Uri document = DocumentsContract.buildDocumentUriUsingTree(
                    tree, DocumentsContract.getTreeDocumentId(tree));
            try (Cursor cursor = getContext().getContentResolver().query(
                    document,
                    new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME },
                    null,
                    null,
                    null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    String name = cursor.getString(0);
                    if (name != null && !name.isEmpty()) {
                        return name;
                    }
                }
            }
        } catch (Exception error) {
            AppLog.d(TAG, "display name lookup fell back to uri: " + tree);
        }
        try {
            String documentId = DocumentsContract.getTreeDocumentId(tree);
            String tail = documentId.contains(":")
                    ? documentId.substring(documentId.indexOf(':') + 1)
                    : documentId;
            String[] segments = tail.split("/");
            String leaf = segments.length == 0 ? tail : segments[segments.length - 1];
            return Uri.decode(leaf);
        } catch (Exception error) {
            return "";
        }
    }
}
