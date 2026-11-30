package com.qoder.cinema;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Environment;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

public class NetdiskLoginActivity extends Activity {
    private static final String TAG = "NetdiskLogin";
    private static final String BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private static final int MAX_RESPONSE_CHARS = 64 * 1024;
    private static final int MAX_AUTO_RETRIES = 8;

    private WebView webView;
    private ProgressBar progressBar;
    private TextView statusText;
    private Button confirmButton;

    private String platform;
    private NetdiskPlatform spec;
    private final AtomicBoolean validating = new AtomicBoolean(false);
    private volatile boolean saved = false;
    private String lastAutoAttemptUrl;
    private int autoRetryCount;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Intent intent = getIntent();
        platform = intent.getStringExtra("platform");
        String loginUrl = intent.getStringExtra("loginUrl");
        if (platform == null || loginUrl == null) {
            setResult(RESULT_CANCELED);
            finish();
            return;
        }
        try {
            spec = NetdiskPlatform.of(platform);
        } catch (IllegalArgumentException e) {
            setResult(RESULT_CANCELED);
            finish();
            return;
        }

        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(16);
        layout.setPadding(padding, padding, padding, padding);

        statusText = new TextView(this);
        statusText.setTextSize(14);
        statusText.setText("正在加载登录页...");
        layout.addView(statusText, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        progressBar = new ProgressBar(this);
        layout.addView(progressBar);

        confirmButton = new Button(this);
        confirmButton.setText(spec.requiresWebToken ? "我已登录，保存登录态" : "我已登录，保存 Cookie");
        confirmButton.setEnabled(false);
        confirmButton.setOnClickListener(v -> startValidation(null));
        layout.addView(confirmButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webView = new WebView(this);
        layout.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        setContentView(layout);

        setupWebView();
        webView.loadUrl(loginUrl);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void setupWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(BROWSER_UA);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
                if (newProgress == 100) {
                    progressBar.setVisibility(ProgressBar.GONE);
                    confirmButton.setEnabled(true);
                    if (!saved && !validating.get()) {
                        statusText.setText(spec.requiresWebToken
                                ? "请完成登录，登录态会自动保存；也可点击下方按钮重试"
                                : "请完成登录（扫码或输入账密）");
                    }
                }
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                confirmButton.setEnabled(true);
                if (saved || validating.get()) return;
                if (!url.equals(lastAutoAttemptUrl)) {
                    lastAutoAttemptUrl = url;
                    autoRetryCount = 0;
                }
                if (spec.matchesAutoSuccess(url)) {
                    statusText.setText(spec.requiresWebToken
                            ? "正在检测登录态..."
                            : "检测到登录跳转，正在保存 Cookie...");
                    if (spec.requiresWebToken) {
                        captureTokenAutomatically(url, 0);
                    } else {
                        startValidation(null);
                    }
                }
            }
        });
    }

    private void captureTokenAutomatically(String url, int delayMs) {
        if (saved || validating.get() || !url.equals(webView.getUrl())) return;
        webView.postDelayed(() -> {
            if (saved || validating.get() || !url.equals(webView.getUrl())) return;
            readWebViewStorage(storage -> {
                if (saved || validating.get()) return;
                if (hasWebToken(storage)) {
                    startValidation(storage);
                } else if (autoRetryCount < MAX_AUTO_RETRIES) {
                    autoRetryCount++;
                    captureTokenAutomatically(url, 1500);
                }
            });
        }, delayMs);
    }

    private void startValidation(JSONObject storage) {
        if (saved || !validating.compareAndSet(false, true)) return;
        final String currentUrl = webView.getUrl();
        runOnUiThread(() -> statusText.setText("正在校验并保存登录态..."));
        if (spec.requiresWebToken && storage == null) {
            readWebViewStorage(result -> runValidation(currentUrl, result));
        } else {
            runValidation(currentUrl, storage);
        }
    }

    private void runValidation(String currentUrl, JSONObject storage) {
        new Thread(() -> {
            try {
                String cookie = collectCookies(currentUrl);
                NetdiskAuthService.AuthResult result = NetdiskAuthService.build(spec, cookie, storage);
                if (isFinishing() || isDestroyed()) return;
                if (!writeCredentialFile(result)) {
                    showMessage("保存登录态失败，请检查 /sdcard/TVBox 写入权限");
                    return;
                }

                if (spec.requiresAccountCheck && !checkJarGate()) {
                    Log.w(TAG, "Jar gate check failed after login; cookie file saved anyway");
                }

                saved = true;
                final String successText = result.verified
                        ? "登录成功（账号：" + result.nickname + "）"
                        : spec.requiresWebToken
                                ? "登录态已保存（账号信息未验证）"
                                : "Cookie 已保存（账号信息未验证）";
                showMessage(successText);
                runOnUiThread(() -> {
                    if (isFinishing()) return;
                    Toast.makeText(getApplicationContext(), successText, Toast.LENGTH_SHORT).show();
                    Intent data = new Intent();
                    data.putExtra("platform", platform);
                    data.putExtra("verified", result.verified);
                    data.putExtra("nickname", result.nickname);
                    data.putExtra("memberType", result.memberType);
                    data.putExtra("note", result.note);
                    setResult(RESULT_OK, data);
                    finish();
                });
            } catch (NetdiskAuthService.AuthException e) {
                showMessage(e.getMessage());
            } catch (Exception e) {
                Log.w(TAG, "Failed to save netdisk credential: " + e.getClass().getSimpleName());
                showMessage("保存登录态失败，请稍后重试");
            } finally {
                validating.set(false);
            }
        }, "netdisk-login-validate").start();
    }

    private boolean hasWebToken(JSONObject storage) {
        try {
            JSONObject extracted = NetdiskCredentials.extract(storage);
            return !NetdiskCredentials.first(extracted, "access_token", "accessToken", "AccessToken").isEmpty()
                    || !NetdiskCredentials.first(extracted, "refresh_token", "refreshToken").isEmpty();
        } catch (JSONException e) {
            return false;
        }
    }

    private void readWebViewStorage(StorageCallback callback) {
        webView.evaluateJavascript(
                "(function(){function dump(s){var o={};for(var i=0;i<s.length;i++){var k=s.key(i);"
                        + "o[k]=s.getItem(k);}return o;}return JSON.stringify({local:dump(localStorage),"
                        + "session:dump(sessionStorage)});})()",
                encoded -> {
                    JSONObject storage = new JSONObject();
                    if (encoded != null) {
                        try {
                            Object decoded = new JSONTokener(encoded).nextValue();
                            String json = decoded instanceof String ? (String) decoded : encoded;
                            storage = new JSONObject(json);
                        } catch (Exception ignored) {
                        }
                    }
                    callback.onResult(storage);
                });
    }

    private interface StorageCallback {
        void onResult(JSONObject storage);
    }

    private String collectCookies(String currentUrl) {
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.flush();

        Set<String> origins = new LinkedHashSet<>(spec.cookieOrigins);
        if (currentUrl != null) origins.add(NetdiskPlatform.originOf(currentUrl));

        Map<String, String> merged = new LinkedHashMap<>();
        for (String origin : origins) {
            String raw = cookieManager.getCookie(origin);
            if (raw == null || raw.isEmpty()) continue;
            for (String pair : raw.split(";")) {
                String item = pair.trim();
                int idx = item.indexOf('=');
                if (idx <= 0) continue;
                String name = item.substring(0, idx).trim();
                String value = item.substring(idx + 1);
                if (!name.isEmpty()) merged.put(name, value);
            }
        }

        StringBuilder result = new StringBuilder();
        for (Map.Entry<String, String> entry : merged.entrySet()) {
            if (result.length() > 0) result.append("; ");
            result.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return result.toString();
    }

    private boolean writeCredentialFile(NetdiskAuthService.AuthResult result) {
        File dir = new File(Environment.getExternalStorageDirectory(), "TVBox");
        if (!dir.exists() && !dir.mkdirs()) return false;

        File target = new File(dir, spec.fileName);
        File tmp = new File(dir, spec.fileName + ".tmp");
        FileOutputStream output = null;
        try {
            String content = result.rawContent != null ? result.rawContent : result.content.toString();
            output = new FileOutputStream(tmp);
            output.write(content.getBytes(StandardCharsets.UTF_8));
            output.flush();
            output.close();
            output = null;
            if (tmp.renameTo(target)) return true;
            return target.exists() && target.delete() && tmp.renameTo(target);
        } catch (Exception e) {
            Log.w(TAG, "Failed to write credential file: " + e.getClass().getSimpleName());
            return false;
        } finally {
            if (output != null) {
                try {
                    output.close();
                } catch (IOException ignored) {
                }
            }
            if (tmp.exists()) tmp.delete();
        }
    }

    private boolean checkJarGate() {
        File target = new File(new File(Environment.getExternalStorageDirectory(), "TVBox"), spec.fileName);
        if (!target.exists()) return false;
        try (InputStream input = new java.io.FileInputStream(target)) {
            byte[] buffer = new byte[(int) Math.min(target.length(), MAX_RESPONSE_CHARS)];
            int read = 0;
            while (read < buffer.length) {
                int count = input.read(buffer, read, buffer.length - read);
                if (count <= 0) break;
                read += count;
            }
            JSONObject json = new JSONObject(new String(buffer, 0, read, StandardCharsets.UTF_8));
            return !json.optString("nickname", "").isEmpty()
                    && !json.optString("member_type", "").isEmpty()
                    && !json.optString("cookie", "").isEmpty();
        } catch (Exception e) {
            Log.w(TAG, "Jar gate self-check failed: " + e.getClass().getSimpleName());
            return false;
        }
    }

    private void showMessage(String message) {
        runOnUiThread(() -> {
            if (!isFinishing()) statusText.setText(message);
        });
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
