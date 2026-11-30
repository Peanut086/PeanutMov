package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class NetdiskCredentialsTest {
    @Test
    public void extractsTokensFromNestedAndStringifiedStorage() throws Exception {
        JSONObject storage = new JSONObject();
        storage.put("token", "{\"refresh_token\":\"refresh-123\",\"user_id\":\"user-1\"}");
        storage.put("profile", new JSONObject()
                .put("access_token", "access-123")
                .put("device_id", "device-1")
                .put("default_drive_id", "drive-1"));

        JSONObject extracted = NetdiskCredentials.extract(storage);
        assertEquals("access-123", extracted.getString("access_token"));
        assertEquals("refresh-123", extracted.getString("refresh_token"));
        assertEquals("user-1", extracted.getString("sub"));
        assertEquals("device-1", extracted.getString("device_id"));
        assertEquals("drive-1", extracted.getString("default_drive_id"));
    }

    @Test
    public void buildsAliFileWithUserOauthAndDrive() throws Exception {
        JSONObject storage = new JSONObject().put("token", new JSONObject()
                .put("access_token", "access-123")
                .put("refresh_token", "refresh-123")
                .put("default_drive_id", "drive-1")
                .put("user_id", "user-1"));
        JSONObject file = NetdiskCredentials.buildTokenFile(
                NetdiskPlatform.of("ali"), NetdiskCredentials.extract(storage), "");

        assertEquals("access-123", file.getJSONObject("user").getString("access_token"));
        assertEquals("refresh-123", file.getJSONObject("oauth").getString("refresh_token"));
        assertEquals("drive-1", file.getJSONObject("drive").getString("default_drive_id"));
    }

    @Test
    public void extracts123AuthorTokenFromWebViewStorage() throws Exception {
        JSONObject storage = new JSONObject().put("local", new JSONObject()
                .put("authorToken", "token-123"));

        JSONObject extracted = NetdiskCredentials.extract(storage);
        assertEquals("token-123", extracted.getString("access_token"));

        JSONObject file = NetdiskCredentials.buildTokenFile(
                NetdiskPlatform.of("123"), extracted, "");
        assertEquals("token-123", file.getString("AccessToken"));
    }

    @Test
    public void builds123AndXunleiFiles() throws Exception {
        JSONObject pan123Storage = new JSONObject().put("AccessToken", "token-123");
        JSONObject pan123 = NetdiskCredentials.buildTokenFile(
                NetdiskPlatform.of("123"), NetdiskCredentials.extract(pan123Storage), "");
        assertEquals("token-123", pan123.getString("AccessToken"));

        JSONObject xunleiStorage = new JSONObject()
                .put("access_token", "token-456")
                .put("refresh_token", "refresh-456")
                .put("deviceid", "device-456");
        JSONObject xunlei = NetdiskCredentials.buildTokenFile(
                NetdiskPlatform.of("xunlei"), NetdiskCredentials.extract(xunleiStorage), "fallback");
        assertEquals("token-456", xunlei.getJSONObject("token_resp").getString("access_token"));
        assertEquals("device-456", xunlei.getString("deviceid"));
        assertTrue(xunlei.getJSONObject("token_resp").getString("token_type").equals("Bearer"));
    }

    @Test(expected = IllegalArgumentException.class)
    public void missingTokenIsRejected() throws Exception {
        NetdiskCredentials.buildTokenFile(NetdiskPlatform.of("xunlei"), new JSONObject(), "");
    }

    @Test(expected = IllegalArgumentException.class)
    public void htmlErrorBodyIsNotAcceptedAsToken() throws Exception {
        JSONObject storage = new JSONObject().put("token",
                "<html><head><title>404 Not Found</title></head></html>");
        NetdiskCredentials.buildTokenFile(NetdiskPlatform.of("xunlei"),
                NetdiskCredentials.extract(storage), "");
    }
}
