package com.qoder.cinema;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.math.BigInteger;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;

public final class NetdiskAuthService {
    private static final String USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private static final String QUARK_MEMBER_API =
            "https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc&uc_param_str="
                    + "&fetch_subscribe=true&_ch=home&fetch_identity=true";
    private static final String QUARK_ACCOUNT_API =
            "https://pan.quark.cn/account/info?fr=pc&platform=pc";
    private static final int TIMEOUT_MS = 12_000;
    private static final int MAX_RESPONSE_CHARS = 64 * 1024;

    private NetdiskAuthService() {
    }

    public static final class AuthResult {
        public final JSONObject content;
        public final String rawContent;
        public final boolean verified;
        public final String nickname;
        public final String memberType;
        public final String note;

        private AuthResult(JSONObject content, String rawContent, boolean verified, String nickname,
                           String memberType, String note) {
            this.content = content;
            this.rawContent = rawContent;
            this.verified = verified;
            this.nickname = nickname;
            this.memberType = memberType;
            this.note = note;
        }

        private AuthResult(JSONObject content, boolean verified, String nickname,
                           String memberType, String note) {
            this(content, null, verified, nickname, memberType, note);
        }

        public static AuthResult raw(String content, String note) {
            return new AuthResult(null, content, false, "", "", note);
        }
    }

    public static final class AuthException extends Exception {
        public AuthException(String message) {
            super(message);
        }
    }

    public static AuthResult build(NetdiskPlatform platform, String cookie,
                                   JSONObject storage) throws AuthException {
        try {
            switch (platform.key) {
                case "quark":
                    return buildQuark(cookie);
                case "uc":
                    requireCookie(cookie);
                    return AuthResult.raw(cookie, "UC Cookie 已保存（账号信息未验证）");
                case "baidu":
                    return buildBaidu(cookie);
                case "tianyi":
                    return buildTianyi(cookie);
                case "123":
                    return build123(platform, storage);
                case "ali":
                    return buildAli(platform, storage);
                case "xunlei":
                case "guangya":
                    return buildXunleiLike(platform, storage);
                default:
                    throw new AuthException("不支持的网盘平台");
            }
        } catch (JSONException e) {
            throw new AuthException("登录态响应格式无法解析");
        } catch (IllegalArgumentException e) {
            throw new AuthException(e.getMessage());
        } catch (IOException e) {
            throw new AuthException("登录态接口请求失败，请检查网络后重试");
        }
    }

    private static AuthResult buildQuark(String cookie) throws AuthException, IOException, JSONException {
        requireCookie(cookie);
        Map<String, String> headers = cookieHeaders(cookie, "https://pan.quark.cn/");
        String memberBody = get(QUARK_MEMBER_API, headers);
        JSONObject member = parseJson(memberBody, "会员接口响应不是 JSON，登录状态无法确认");

        int status = member.optInt("status", -1);
        boolean hasCode = member.has("code");
        int code = member.optInt("code", 0);
        if (status != 200 || (hasCode && code != 0)) {
            throw new AuthException("未登录或登录已失效（status=" + status + ", code=" + code + "）");
        }
        JSONObject data = member.optJSONObject("data");
        if (data == null) throw new AuthException("会员接口缺少 data 字段，登录状态无法确认");

        String memberType = stringValue(data.opt("member_type"), "0");
        String nickname = firstNonEmpty(data, "nickname", "nick_name", "user_name");
        if (nickname.isEmpty()) {
            String accountBody = get(QUARK_ACCOUNT_API, headers);
            if (accountBody != null) {
                try {
                    JSONObject account = new JSONObject(accountBody);
                    boolean accountOk = account.optBoolean("success", false)
                            || "ok".equalsIgnoreCase(account.optString("code", ""))
                            || account.optInt("status", -1) == 200;
                    JSONObject accountData = account.optJSONObject("data");
                    if (accountOk && accountData != null) {
                        nickname = firstNonEmpty(accountData, "nickname", "nick_name", "user_name");
                    }
                } catch (JSONException ignored) {
                }
            }
        }
        if (nickname.isEmpty()) nickname = "未知账号";

        JSONObject content = new JSONObject();
        content.put("nickname", nickname);
        content.put("member_type", memberType);
        content.put("cookie", cookie);
        content.put("a", nickname);
        content.put("b", memberType);
        content.put("c", cookie);
        return new AuthResult(content, true, nickname, memberType, "夸克账号校验通过");
    }

    private static AuthResult buildBaidu(String cookie) throws AuthException, IOException, JSONException {
        requireCookie(cookie);
        String userId = "";
        String username = "";
        Map<String, String> headers = cookieHeaders(cookie, "https://pan.baidu.com/");
        try {
            JSONObject response = parseJson(
                    get("https://pan.baidu.com/api/user/getinfo?method=userinfo", headers),
                    "百度用户信息响应格式错误");
            JSONObject user = response.optJSONObject("userInfo");
            if (user == null) user = response.optJSONObject("data");
            if (user == null) user = response;
            userId = firstNonEmpty(user, "uk", "userId", "user_id");
            username = firstNonEmpty(user, "username", "nickname", "name");
        } catch (AuthException | IOException ignored) {
        }

        JSONObject content = new JSONObject();
        content.put("cookie", cookie);
        content.put("userId", userId);
        content.put("username", username);
        return new AuthResult(content, false, username, "", "百度登录态已保存（账号信息未验证）");
    }

    private static AuthResult buildTianyi(String cookie) throws AuthException, IOException, JSONException {
        requireCookie(cookie);
        Map<String, String> headers = cookieHeaders(cookie, "https://cloud.189.cn/");
        JSONObject brief = parseJson(
                get("https://cloud.189.cn/api/portal/v2/getUserBriefInfo.action", headers),
                "天翼用户信息响应格式错误");
        String sessionKey = firstNonEmpty(brief, "sessionKey");
        if (sessionKey.isEmpty()) throw new AuthException("未获取到天翼 sessionKey，请确认已登录");

        String timestamp = String.valueOf(System.currentTimeMillis());
        String signature = md5("AppKey=600100422&Timestamp=" + timestamp + "&sessionKey=" + sessionKey);
        Map<String, String> tokenHeaders = cookieHeaders(cookie, "https://cloud.189.cn/");
        tokenHeaders.put("appkey", "600100422");
        tokenHeaders.put("timestamp", timestamp);
        tokenHeaders.put("sign-type", "1");
        tokenHeaders.put("signature", signature);
        JSONObject token = parseJson(
                get("https://api.cloud.189.cn/open/oauth2/getAccessTokenBySsKey.action?sessionKey="
                        + sessionKey, tokenHeaders),
                "天翼 Token 响应格式错误");
        String accessToken = firstNonEmpty(token, "accessToken");
        if (accessToken.isEmpty()) throw new AuthException("未获取到天翼 accessToken，请确认登录是否有效");

        JSONObject content = new JSONObject();
        content.put("Cookie", cookie);
        content.put("sessionKey", sessionKey);
        content.put("nickName", firstNonEmpty(brief, "nickname", "nickName"));
        content.put("userAccount", firstNonEmpty(brief, "userAccount"));
        content.put("accessToken", accessToken);
        content.put("expiresIn", token.optLong("expiresIn", 0));
        content.put("userName", "");
        content.put("passWord", "");
        return new AuthResult(content, false, firstNonEmpty(brief, "nickname", "nickName"), "",
                "天翼登录态已保存（账号信息未验证）");
    }

    private static AuthResult build123(NetdiskPlatform platform, JSONObject storage)
            throws AuthException, IOException, JSONException {
        JSONObject extracted = NetdiskCredentials.extract(storage);
        JSONObject content = NetdiskCredentials.buildTokenFile(platform, extracted, "");
        String accessToken = content.optString("AccessToken", "");
        if (accessToken.isEmpty()) throw new AuthException("未检测到 123 登录 Token，请完成登录后重试");

        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Referer", "https://yun.123pan.com/");
        headers.put("Origin", "https://yun.123pan.com");
        headers.put("Platform", "web");
        headers.put("Authorization", "Bearer " + accessToken);
        try {
            JSONObject response = parseJson(
                    get("https://open-api.123pan.com/api/v1/user/info", headers),
                    "123 用户信息响应格式错误");
            JSONObject data = response.optJSONObject("data");
            if (data != null) {
                JSONObject enriched = new JSONObject(data.toString());
                enriched.put("AccessToken", accessToken);
                enriched.put("userName", content.optString("userName", ""));
                enriched.put("passWord", "");
                enriched.put("expire", content.optString("expire", ""));
                enriched.put("refresh_token_expire_time", content.optLong("refresh_token_expire_time", 0));
                content = enriched;
            }
        } catch (AuthException | IOException ignored) {
        }
        return new AuthResult(content, false, content.optString("username", ""), "",
                "123 登录态已保存（账号信息未验证）");
    }

    private static AuthResult buildAli(NetdiskPlatform platform, JSONObject storage)
            throws AuthException, IOException, JSONException {
        JSONObject extracted = NetdiskCredentials.extract(storage);
        if (NetdiskCredentials.first(extracted, "access_token", "accessToken", "AccessToken").isEmpty()
                && !NetdiskCredentials.first(extracted, "refresh_token", "refreshToken").isEmpty()) {
            JSONObject body = new JSONObject();
            body.put("grant_type", "refresh_token");
            body.put("refresh_token", NetdiskCredentials.first(extracted, "refresh_token", "refreshToken"));
            JSONObject token = parseJson(postJson("https://auth.aliyundrive.com/v2/account/token",
                    body.toString(), new LinkedHashMap<>()), "阿里 Token 刷新响应格式错误");
            copyIfPresent(extracted, token, "token_type", "access_token", "refresh_token",
                    "user_id", "device_id", "nick_name", "user_name");
        }

        String accessToken = NetdiskCredentials.first(extracted, "access_token", "accessToken", "AccessToken");
        if (accessToken.isEmpty()) throw new AuthException("未检测到阿里云盘登录 Token，请完成登录后重试");

        if (NetdiskCredentials.first(extracted, "default_drive_id", "defaultDriveId").isEmpty()
                || NetdiskCredentials.first(extracted, "resource_drive_id", "resourceDriveId").isEmpty()) {
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("Authorization", authorization(extracted, accessToken));
            JSONObject user = parseJson(postJson("https://user.aliyundrive.com/v2/user/get", "{}", headers),
                    "阿里用户信息响应格式错误");
            copyIfPresent(extracted, user, "default_drive_id", "resource_drive_id", "user_id",
                    "device_id", "nick_name", "user_name");
        }

        JSONObject content = NetdiskCredentials.buildTokenFile(platform, extracted, "");
        JSONObject drive = content.optJSONObject("drive");
        if (drive == null || (drive.optString("default_drive_id", "").isEmpty()
                && drive.optString("resource_drive_id", "").isEmpty())) {
            throw new AuthException("未获取到阿里云盘 drive 信息，请重新登录后重试");
        }
        return new AuthResult(content, false,
                NetdiskCredentials.first(extracted, "nick_name", "nickName", "nickname"), "",
                "阿里云盘登录态已保存（账号信息未验证）");
    }

    private static AuthResult buildXunleiLike(NetdiskPlatform platform, JSONObject storage)
            throws AuthException, JSONException {
        JSONObject extracted = NetdiskCredentials.extract(storage);
        JSONObject content = NetdiskCredentials.buildTokenFile(platform, extracted, "");
        return new AuthResult(content, false, content.optString("username", ""), "",
                platform.key + " 登录态已保存（账号信息未验证）");
    }

    private static Map<String, String> cookieHeaders(String cookie, String referer) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Cookie", cookie);
        headers.put("Referer", referer);
        return headers;
    }

    private static String authorization(JSONObject extracted, String accessToken) {
        String type = NetdiskCredentials.first(extracted, "token_type", "tokenType");
        return (type.isEmpty() ? "Bearer" : type) + " " + accessToken;
    }

    private static void copyIfPresent(JSONObject target, JSONObject source, String... keys)
            throws JSONException {
        for (String key : keys) {
            String value = source.optString(key, "");
            if (!value.isEmpty() && !"null".equals(value)) target.put(key, value);
        }
    }

    private static void requireCookie(String cookie) throws AuthException {
        if (cookie == null || cookie.trim().isEmpty()) {
            throw new AuthException("未获取到 Cookie，请确认已登录后重试");
        }
    }

    private static JSONObject parseJson(String body, String message) throws AuthException, JSONException {
        if (body == null || body.trim().isEmpty()) throw new AuthException(message);
        try {
            return new JSONObject(body);
        } catch (JSONException e) {
            throw new AuthException(message);
        }
    }

    private static String get(String url, Map<String, String> headers) throws IOException {
        return request(url, "GET", null, headers);
    }

    private static String postJson(String url, String body, Map<String, String> headers) throws IOException {
        return request(url, "POST", body, headers);
    }

    private static String request(String url, String method, String body,
                                  Map<String, String> headers) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setRequestMethod(method);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestProperty("User-Agent", USER_AGENT);
            connection.setRequestProperty("Accept", "application/json, text/plain, */*");
            if (headers != null) {
                for (Map.Entry<String, String> entry : headers.entrySet()) {
                    connection.setRequestProperty(entry.getKey(), entry.getValue());
                }
            }
            if (body != null) {
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }

            int code = connection.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("HTTP " + code);
            }
            try (InputStream input = connection.getInputStream();
                 BufferedReader reader = new BufferedReader(
                         new InputStreamReader(input, StandardCharsets.UTF_8))) {
                StringBuilder result = new StringBuilder();
                char[] buffer = new char[4096];
                int read;
                while ((read = reader.read(buffer)) != -1 && result.length() < MAX_RESPONSE_CHARS) {
                    result.append(buffer, 0, read);
                }
                return result.toString();
            }
        } finally {
            connection.disconnect();
        }
    }

    private static String firstNonEmpty(JSONObject object, String... keys) {
        for (String key : keys) {
            String value = object.optString(key, "").trim();
            if (!value.isEmpty() && !"null".equals(value)) return value;
        }
        return "";
    }

    private static String stringValue(Object value, String fallback) {
        if (value == null || value == JSONObject.NULL) return fallback;
        String text = String.valueOf(value);
        return text.isEmpty() ? fallback : text;
    }

    private static String md5(String value) throws IOException {
        try {
            byte[] digest = MessageDigest.getInstance("MD5").digest(value.getBytes(StandardCharsets.UTF_8));
            String hex = new BigInteger(1, digest).toString(16);
            StringBuilder padded = new StringBuilder();
            for (int i = hex.length(); i < 32; i++) padded.append('0');
            return padded.append(hex).toString().toLowerCase();
        } catch (Exception e) {
            throw new IOException("MD5 calculation failed");
        }
    }
}
