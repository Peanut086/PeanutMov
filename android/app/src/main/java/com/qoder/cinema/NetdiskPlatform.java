package com.qoder.cinema;

import java.net.MalformedURLException;
import java.net.URL;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class NetdiskPlatform {
    public static final String CONFIG_KEY = "__netdisk_config__";
    public static final String CONFIG_FILE = "netdisk_config.json";

    public final String key;
    public final String fileName;
    public final String loginUrl;
    public final List<String> cookieOrigins;
    public final boolean requiresAccountCheck;
    public final boolean requiresWebToken;

    private final List<String> ownedHosts;
    private final String[] quarkSuccessPaths;

    private NetdiskPlatform(String key, String fileName, String loginUrl,
                            List<String> cookieOrigins, List<String> ownedHosts,
                            boolean requiresAccountCheck, boolean requiresWebToken,
                            String[] quarkSuccessPaths) {
        this.key = key;
        this.fileName = fileName;
        this.loginUrl = loginUrl;
        this.cookieOrigins = cookieOrigins;
        this.ownedHosts = ownedHosts;
        this.requiresAccountCheck = requiresAccountCheck;
        this.requiresWebToken = requiresWebToken;
        this.quarkSuccessPaths = quarkSuccessPaths;
    }

    private static final Map<String, NetdiskPlatform> PLATFORMS = new HashMap<>();

    private static NetdiskPlatform register(NetdiskPlatform platform) {
        PLATFORMS.put(platform.key, platform);
        return platform;
    }

    static {
        register(new NetdiskPlatform("quark", "quark_cookie.txt", "https://pan.quark.cn",
                Arrays.asList("https://pan.quark.cn", "https://drive-pc.quark.cn"),
                Arrays.asList("quark.cn"), true, false,
                new String[]{"/list", "/main"}));
        register(new NetdiskPlatform("uc", "uc_cookie.txt", "https://drive.uc.cn",
                Collections.singletonList("https://drive.uc.cn"),
                Collections.singletonList("drive.uc.cn"), false, false, null));
        register(new NetdiskPlatform("123", "cloud123.txt", "https://yun.123pan.cn",
                Arrays.asList("https://yun.123pan.cn", "https://www.123pan.cn",
                        "https://123pan.cn", "https://www.123pan.com"),
                Arrays.asList("123pan.cn", "123pan.com"), false, true, null));
        register(new NetdiskPlatform("tianyi", "cloud189.txt", "https://cloud.189.cn",
                Arrays.asList("https://cloud.189.cn", "https://m.cloud.189.cn", "https://open.e.189.cn"),
                Arrays.asList("cloud.189.cn", "e.189.cn"), false, false, null));
        register(new NetdiskPlatform("ali", "aliyun.txt", "https://www.alipan.com",
                Arrays.asList("https://www.alipan.com", "https://alipan.com",
                        "https://passport.alipan.com", "https://www.aliyundrive.com",
                        "https://aliyundrive.com"),
                Arrays.asList("alipan.com", "aliyundrive.com"), false, true, null));
        register(new NetdiskPlatform("baidu", "baidu.txt", "https://pan.baidu.com",
                Arrays.asList("https://pan.baidu.com", "https://passport.baidu.com"),
                Collections.singletonList("baidu.com"), false, false, null));
        register(new NetdiskPlatform("xunlei", "xunlei.txt", "https://pan.xunlei.com",
                Arrays.asList("https://pan.xunlei.com", "https://xluser-ssl.xunlei.com"),
                Arrays.asList("xunlei.com"), false, true, null));
        register(new NetdiskPlatform("guangya", "guangya.txt", "https://www.guangyapan.com",
                Arrays.asList("https://www.guangyapan.com", "https://account.guangyapan.com"),
                Arrays.asList("guangyapan.com"), false, true, null));
    }

    public static NetdiskPlatform of(String platform) {
        if (platform == null) throw new IllegalArgumentException("缺少平台名");
        String key = platform.trim().toLowerCase(Locale.ROOT);
        if ("cloud123".equals(key)) key = "123";
        if ("cloud189".equals(key) || "189".equals(key)) key = "tianyi";
        if ("alipan".equals(key) || "aliyun".equals(key)) key = "ali";
        NetdiskPlatform result = PLATFORMS.get(key);
        if (result == null) throw new IllegalArgumentException("不支持的网盘平台");
        return result;
    }

    public static String fileNameFor(String platform) {
        if (platform == null) throw new IllegalArgumentException("缺少平台名");
        if (CONFIG_KEY.equals(platform)) return CONFIG_FILE;
        return of(platform).fileName;
    }

    public boolean matchesAutoSuccess(String url) {
        URL parsed = parse(url);
        if (parsed == null || !ownsHost(parsed.getHost())
                || isLoginPage(parsed.getPath(), parsed.getQuery())) {
            return false;
        }
        if ("quark".equals(key)) {
            for (String path : quarkSuccessPaths) {
                if (parsed.getPath().startsWith(path)) return true;
            }
            return false;
        }
        return true;
    }

    private boolean ownsHost(String host) {
        if (host == null) return false;
        host = host.toLowerCase(Locale.ROOT);
        for (String owned : ownedHosts) {
            if (host.equals(owned) || host.endsWith("." + owned)) return true;
        }
        return false;
    }

    private static boolean isLoginPage(String path, String query) {
        if (path == null) path = "";
        if (query == null) query = "";
        String lower = (path + "?" + query).toLowerCase(Locale.ROOT);
        return lower.contains("login") || lower.contains("passport")
                || lower.contains("oauth") || lower.contains("signin")
                || lower.contains("sign_in") || lower.contains("/auth");
    }

    public static String originOf(String value) {
        URL url = parse(value);
        if (url == null) return value;
        String host = url.getHost();
        if (host == null) return value;
        int port = url.getPort();
        return url.getProtocol() + "://" + host + (port > 0 ? ":" + port : "");
    }

    private static URL parse(String value) {
        if (value == null) return null;
        try {
            return new URL(value);
        } catch (MalformedURLException e) {
            return null;
        }
    }
}
