package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class NetdiskPlatformTest {
    @Test
    public void fileNamesMatchSpiderContracts() {
        assertEquals("quark_cookie.txt", NetdiskPlatform.fileNameFor("quark"));
        assertEquals("uc_cookie.txt", NetdiskPlatform.fileNameFor("uc"));
        assertEquals("cloud123.txt", NetdiskPlatform.fileNameFor("123"));
        assertEquals("cloud189.txt", NetdiskPlatform.fileNameFor("tianyi"));
        assertEquals("aliyun.txt", NetdiskPlatform.fileNameFor("ali"));
        assertEquals("baidu.txt", NetdiskPlatform.fileNameFor("baidu"));
        assertEquals("xunlei.txt", NetdiskPlatform.fileNameFor("xunlei"));
        assertEquals("guangya.txt", NetdiskPlatform.fileNameFor("guangya"));
    }

    @Test
    public void configAndLegacyAliasesResolveSafely() {
        assertEquals("netdisk_config.json", NetdiskPlatform.fileNameFor(NetdiskPlatform.CONFIG_KEY));
        assertEquals("cloud123.txt", NetdiskPlatform.fileNameFor("cloud123"));
        assertEquals("cloud189.txt", NetdiskPlatform.fileNameFor("189"));
        assertEquals("aliyun.txt", NetdiskPlatform.fileNameFor("alipan"));
    }

    @Test(expected = IllegalArgumentException.class)
    public void unknownPlatformCannotBecomeAPath() {
        NetdiskPlatform.fileNameFor("../quark_cookie.txt");
    }

    @Test
    public void autoSuccessRequiresOwnNonLoginPage() {
        NetdiskPlatform quark = NetdiskPlatform.of("quark");
        assertTrue(quark.matchesAutoSuccess("https://pan.quark.cn/list"));
        assertFalse(quark.matchesAutoSuccess("https://pan.quark.cn/login"));
        assertFalse(quark.matchesAutoSuccess("https://quark.cn.evil.example/list"));

        NetdiskPlatform ali = NetdiskPlatform.of("ali");
        assertTrue(ali.matchesAutoSuccess("https://www.alipan.com/"));
        assertFalse(ali.matchesAutoSuccess("https://passport.alipan.com/login"));

        NetdiskPlatform baidu = NetdiskPlatform.of("baidu");
        assertTrue(baidu.matchesAutoSuccess("https://pan.baidu.com/disk/main"));
        assertFalse(baidu.matchesAutoSuccess("https://passport.baidu.com/v2/?login"));
    }

    @Test
    public void originKeepsSchemeHostAndPortOnly() {
        assertEquals("https://yun.123pan.cn", NetdiskPlatform.originOf("https://yun.123pan.cn/a?b=c"));
        assertEquals("https://example.com:8443", NetdiskPlatform.originOf("https://example.com:8443/a"));
    }
}
