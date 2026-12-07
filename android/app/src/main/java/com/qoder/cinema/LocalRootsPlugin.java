package com.qoder.cinema;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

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

    /** 前端靠这两个前缀分流错误码（见 {@code localFs.ts} 的 probe 兜底归一），改动要同步 */
    private static final String ERR_PERMISSION = "E_PERMISSION_REQUIRED";
    private static final String ERR_ROOT_UNAVAILABLE = "E_ROOT_UNAVAILABLE";

    /** probe 的兜底列举上限，与前端 {@code LOCAL_ROOT_PROBE_LIMIT} 同值；前端总会显式传 */
    private static final int DEFAULT_PROBE_LIMIT = 200;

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

    /* ---------- 内部工具 ---------- */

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
