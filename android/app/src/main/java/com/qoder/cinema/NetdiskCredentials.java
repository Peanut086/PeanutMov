package com.qoder.cinema;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Iterator;

public final class NetdiskCredentials {
    private NetdiskCredentials() {
    }

    public static JSONObject extract(JSONObject storage) throws JSONException {
        JSONObject result = new JSONObject();
        if (storage != null) scan(storage, result, 0);
        return result;
    }

    private static void scan(JSONObject object, JSONObject result, int depth) throws JSONException {
        if (object == null || depth > 6) return;
        capture(result, object, "access_token", "accessToken", "AccessToken", "authorToken");
        capture(result, object, "refresh_token", "refreshToken", "RefreshToken");
        capture(result, object, "token_type", "tokenType");
        capture(result, object, "expires_in", "expiresIn", "expire");
        capture(result, object, "expires_end", "expiresEnd");
        capture(result, object, "sub", "user_id", "userId");
        capture(result, object, "device_id", "deviceId", "deviceid");
        capture(result, object, "default_drive_id", "defaultDriveId");
        capture(result, object, "resource_drive_id", "resourceDriveId");
        capture(result, object, "nick_name", "nickName", "nickname");
        capture(result, object, "user_name", "userName", "username");
        capture(result, object, "refresh_token_expire_time", "refreshTokenExpireTime");
        capture(result, object, "signature");

        String plainToken = clean(object.optString("token", ""));
        if (plainToken.startsWith("{")) {
            scan(parseObject(plainToken), result, depth + 1);
        } else if (plainToken.length() >= 16 && !plainToken.startsWith("<")
                && !has(result, "access_token")) {
            result.put("access_token", plainToken);
            if (!has(result, "token_type")) result.put("token_type", "Bearer");
        }

        Iterator<String> keys = object.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            Object value = object.opt(key);
            if (value instanceof JSONObject) {
                scan((JSONObject) value, result, depth + 1);
            } else if (value instanceof JSONArray) {
                JSONArray array = (JSONArray) value;
                for (int i = 0; i < array.length(); i++) {
                    Object item = array.opt(i);
                    if (item instanceof JSONObject) scan((JSONObject) item, result, depth + 1);
                }
            } else if (value instanceof String) {
                String text = ((String) value).trim();
                if (text.startsWith("{")) scan(parseObject(text), result, depth + 1);
            }
        }
    }

    public static JSONObject buildTokenFile(NetdiskPlatform platform, JSONObject extracted,
                                            String deviceIdFallback) throws JSONException {
        String accessToken = first(extracted, "access_token", "accessToken", "AccessToken");
        if (accessToken.isEmpty()) {
            throw new IllegalArgumentException("未检测到登录 Token");
        }

        if ("ali".equals(platform.key)) {
            JSONObject user = new JSONObject();
            user.put("token_type", tokenType(extracted));
            user.put("access_token", accessToken);
            user.put("refresh_token", first(extracted, "refresh_token", "refreshToken"));
            user.put("user_id", first(extracted, "user_id", "userId", "sub"));
            user.put("device_id", first(extracted, "device_id", "deviceId", "deviceid"));
            user.put("nick_name", first(extracted, "nick_name", "nickName", "nickname"));
            user.put("user_name", first(extracted, "user_name", "userName", "username"));

            JSONObject oauth = new JSONObject();
            oauth.put("token_type", tokenType(extracted));
            oauth.put("access_token", accessToken);
            oauth.put("refresh_token", first(extracted, "refresh_token", "refreshToken"));

            JSONObject drive = new JSONObject();
            drive.put("default_drive_id", first(extracted, "default_drive_id", "defaultDriveId"));
            drive.put("resource_drive_id", first(extracted, "resource_drive_id", "resourceDriveId"));

            JSONObject file = new JSONObject();
            file.put("user", user);
            file.put("oauth", oauth);
            file.put("drive", drive);
            file.put("signature", first(extracted, "signature"));
            return file;
        }

        if ("123".equals(platform.key)) {
            JSONObject file = new JSONObject();
            file.put("AccessToken", accessToken);
            file.put("userName", first(extracted, "user_name", "userName", "username"));
            file.put("passWord", "");
            file.put("expire", first(extracted, "expire", "expires_in", "expiresIn"));
            file.put("refresh_token_expire_time", first(extracted,
                    "refresh_token_expire_time", "refreshTokenExpireTime", "0"));
            return file;
        }

        if ("xunlei".equals(platform.key) || "guangya".equals(platform.key)) {
            JSONObject token = new JSONObject();
            token.put("token_type", tokenType(extracted));
            token.put("access_token", accessToken);
            token.put("refresh_token", first(extracted, "refresh_token", "refreshToken"));
            token.put("expires_in", first(extracted, "expires_in", "expiresIn", "7200"));
            token.put("sub", first(extracted, "sub", "user_id", "userId"));
            token.put("expires_end", first(extracted, "expires_end", "expiresEnd", "0"));

            JSONObject file = new JSONObject();
            file.put("token_resp", token);
            file.put("deviceid", first(extracted, "device_id", "deviceId", "deviceid", deviceIdFallback));
            file.put("username", first(extracted, "user_name", "userName", "username"));
            return file;
        }

        throw new IllegalArgumentException("该平台不使用 Web Token");
    }

    public static String first(JSONObject object, String... keys) {
        if (object == null) return "";
        for (String key : keys) {
            String value = clean(object.optString(key, ""));
            if (!value.isEmpty()) return value;
        }
        return "";
    }

    private static void capture(JSONObject target, JSONObject source,
                                String... keys) throws JSONException {
        if (has(target, keys[0])) return;
        String value = first(source, keys);
        if (!value.isEmpty()) target.put(keys[0], value);
    }

    private static boolean has(JSONObject object, String key) {
        return !clean(object.optString(key, "")).isEmpty();
    }

    private static String tokenType(JSONObject object) {
        String value = first(object, "token_type", "tokenType");
        return value.isEmpty() ? "Bearer" : value;
    }

    private static String clean(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        return "null".equalsIgnoreCase(trimmed) ? "" : trimmed;
    }

    private static JSONObject parseObject(String value) {
        try {
            return new JSONObject(value);
        } catch (JSONException e) {
            return null;
        }
    }
}
