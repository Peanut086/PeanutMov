package com.qoder.cinema;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;
import java.util.zip.InflaterInputStream;

/**
 * Dlna —— F08 客厅投屏的原生实现：SSDP 发现 + UPnP AVTransport 控制 + 手机侧 LAN 媒体服务。
 *
 * 与 {@code CastSharePlugin}（系统 ACTION_SEND 选择器）互不影响：那条路把内容丢给别的 App，
 * 这条路是手机当控制器，直接把 URI 推给电视的渲染器，并在投出去之后继续控制播放/暂停/进度。
 *
 * JS 契约（src/native/dlnaPlugin.ts）：
 * - isSupported()                          → { supported: true }
 * - discover({ timeoutMs })                → { devices: [{ udn, name, controlUrl, rcControlUrl, hostLabel }] }
 * - openMedia({ kind, path?, url?, headers?, mime? }) → { url, token, port }
 * - revoke({ token })                      → { revoked: boolean }
 * - control({ controlUrl, action, ... })   → { ok, status }
 * - position({ controlUrl })               → { state, relTimeSec, durationSec }
 * - lanAddress()                           → { address }
 *
 * 依赖边界：不引第三方 UPnP 库（Cloaca/UpnpCore 一类），只用 {@code java.net} + 自带 XML 文本扫描，
 * 一是本仓库已有的原生代理/播放器都是手写 socket 口径，二是协议面很窄（M-SEARCH + 一次 GET + 几个
 * SOAP POST），引库换来的是 APK 体积与一条不可控的依赖链。
 */
@CapacitorPlugin(name = "Dlna")
public class DlnaPlugin extends Plugin {

    private static final String TAG = "DlnaPlugin";
    private static final String MULTICAST = "239.255.255.250";
    private static final int SSDP_PORT = 1900;
    static final String RENDERER_TARGET = "urn:schemas-upnp-org:device:MediaRenderer:1";
    static final String AV_SERVICE = "urn:schemas-upnp-org:service:AVTransport:1";
    private static final int MAX_DEVICES = 12;
    private static final int DESCRIPTION_LIMIT = 256 * 1024;

    private ExecutorService worker;
    private final DlnaMediaServer mediaServer = new DlnaMediaServer();
    private volatile boolean discovering;

    @Override
    public void load() {
        worker = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "dlna-io");
            t.setDaemon(true);
            return t;
        });
    }

    @Override
    protected void handleOnDestroy() {
        discovering = false;
        mediaServer.stop();
        if (worker != null) worker.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void lanAddress(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("address", pickLanAddress(collectCandidateAddresses()));
        call.resolve(ret);
    }

    /**
     * SSDP 发现：一次 M-SEARCH，收 {@code timeoutMs} 内的应答，按 LOCATION 去重后逐个取描述文件。
     * 用临时端口收单播回包（不占 1900），这样即使系统 SSDP 服务在跑也不会抢口。
     */
    @PluginMethod
    public void discover(PluginCall call) {
        int timeoutMs = clamp(call.getInt("timeoutMs", 3000), 500, 8000);
        discovering = true;
        worker.execute(() -> {
            JSObject ret = new JSObject();
            List<JSObject> devices = new ArrayList<>();
            try {
                for (String location : searchRenderers(timeoutMs, acquireMulticastLock())) {
                    if (!discovering) break;
                    Device device = fetchDevice(location);
                    if (device != null && device.controlUrl != null) devices.add(device.toJson());
                    if (devices.size() >= MAX_DEVICES) break;
                }
                ret.put("devices", new JSArray(devices));
                call.resolve(ret);
            } catch (Exception e) {
                // 发现失败不是错误态：界面上表现为"没找到设备 + 一句原因"，不能抛给用户看不懂的栈
                ret.put("devices", new JSArray());
                ret.put("notice", reasonOf(e));
                call.resolve(ret);
            } finally {
                discovering = false;
                releaseMulticastLock();
            }
        });
    }

    @PluginMethod
    public void stopDiscover(PluginCall call) {
        discovering = false;
        call.resolve(new JSObject());
    }

    /** 本机产物：电视拿到的是 http://<手机IP>:<port>/m/<token>，路径里没有文件名 */
    @PluginMethod
    public void openMedia(PluginCall call) {
        String kind = call.getString("kind", "file");
        String mime = call.getString("mime", "video/*");
        worker.execute(() -> {
            try {
                DlnaMediaServer.Entry entry;
                if ("upstream".equals(kind)) {
                    String url = call.getString("url");
                    if (url == null || url.trim().isEmpty()) {
                        call.reject("中转源缺少地址");
                        return;
                    }
                    entry = new DlnaMediaServer.Entry(null, url.trim(),
                            toStringMap(call.getObject("headers", null)), mime);
                } else {
                    File file = resolveInData(call.getString("path"));
                    if (file == null || !file.isFile()) {
                        call.reject("本机文件已不可读，请重新选择这一集");
                        return;
                    }
                    entry = new DlnaMediaServer.Entry(file, null, null, mime);
                }
                mediaServer.start();
                Log.i(TAG, "media server listening on :" + mediaServer.boundPort());
                String token = mediaServer.register(entry);
                String host = lanHost();
                if (host == null) {
                    mediaServer.revoke(token);
                    call.reject("没找到可用的局域网地址，请确认手机已连上 WiFi");
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("url", "http://" + host + ":" + mediaServer.boundPort() + "/m/" + token);
                ret.put("token", token);
                ret.put("port", mediaServer.boundPort());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("投屏服务启动失败：" + reasonOf(e));
            }
        });
    }

    @PluginMethod
    public void revoke(PluginCall call) {
        mediaServer.revoke(call.getString("token"));
        JSObject ret = new JSObject();
        ret.put("revoked", true);
        call.resolve(ret);
    }

    /** 关掉 LAN 服务并作废全部 token（停止投屏 / 退出播放 / 页面销毁都走这里） */
    @PluginMethod
    public void closeSession(PluginCall call) {
        mediaServer.stop();
        Log.i(TAG, "media server closed");
        call.resolve(new JSObject());
    }

    @PluginMethod
    public void control(PluginCall call) {
        String controlUrl = call.getString("controlUrl");
        String action = call.getString("action");
        if (!isAllowedAction(action)) {
            call.reject("不支持的投屏指令");
            return;
        }
        worker.execute(() -> {
            try {
                String metadata = call.getString("metadata");
                if ("SetAVTransportURI".equals(action) && (metadata == null || metadata.isEmpty())) {
                    // 元数据缺省时由标题与时长补：电视的待机画面会写片名，不会只剩一个裸链接
                    metadata = buildMetadata(call.getString("title"), call.getDouble("durationSec", 0d));
                }
                SoapResult result = postSoapBody(controlUrl, AV_SERVICE, action,
                        bodyFor(action, call.getString("uri"), metadata,
                                call.getString("unit"), call.getString("target")));
                JSObject ret = new JSObject();
                ret.put("ok", result.status >= 200 && result.status < 300);
                ret.put("status", result.status);
                call.resolve(ret);
            } catch (Exception e) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("status", 0);
                ret.put("error", reasonOf(e));
                call.resolve(ret);
            }
        });
    }

    /** 进度回读：电视端播放位置只有渲染器知道，手机侧只能轮询这两个动作 */
    @PluginMethod
    public void position(PluginCall call) {
        String controlUrl = call.getString("controlUrl");
        worker.execute(() -> {
            JSObject ret = new JSObject();
            try {
                String info = postSoapBody(controlUrl, AV_SERVICE, "GetPositionInfo", "<InstanceID>0</InstanceID>").body;
                // 规范只把 CurrentTransportState 放进 GetTransportInfo 的应答，合规电视在
                // GetPositionInfo 里根本不带这个字段。不补这一跳，面板永远「状态未知」，
                // 暂停/继续的指令方向与快进的基准位置会一起错位（真机实测：70 秒处点快进 30 秒，
                // 电视被 Seek 到 00:00:30 倒回去）。
                String state = Soap.first(info, "CurrentTransportState");
                if (state == null || state.isEmpty()) {
                    try {
                        String transport = postSoapBody(controlUrl, AV_SERVICE, "GetTransportInfo", "<InstanceID>0</InstanceID>").body;
                        state = Soap.first(transport, "CurrentTransportState");
                    } catch (Exception ignored) {
                        /* 取不到传输态不影响进度读数，按 unknown 报上去，界面保留上一次已知态 */
                    }
                }
                ret.put("state", text(state, "unknown"));
                ret.put("relTimeSec", clockToSeconds(Soap.first(info, "RelTime")));
                ret.put("durationSec", clockToSeconds(Soap.first(info, "TrackDuration")));
                call.resolve(ret);
            } catch (Exception e) {
                ret.put("state", "unknown");
                ret.put("relTimeSec", 0);
                ret.put("durationSec", 0);
                ret.put("error", reasonOf(e));
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void transportState(PluginCall call) {
        String controlUrl = call.getString("controlUrl");
        worker.execute(() -> {
            JSObject ret = new JSObject();
            try {
                String info = postSoapBody(controlUrl, AV_SERVICE, "GetTransportInfo", "<InstanceID>0</InstanceID>").body;
                ret.put("state", text(Soap.first(info, "CurrentTransportState"), "unknown"));
                call.resolve(ret);
            } catch (Exception e) {
                ret.put("state", "unknown");
                ret.put("error", reasonOf(e));
                call.resolve(ret);
            }
        });
    }

    /* ---------- SSDP ---------- */

    static String msearchPacket(String target, int mx) {
        return "M-SEARCH * HTTP/1.1\r\n"
                + "HOST: " + MULTICAST + ":" + SSDP_PORT + "\r\n"
                + "MAN: \"ssdp:discover\"\r\n"
                + "MX: " + mx + "\r\n"
                + "ST: " + target + "\r\n"
                + "\r\n";
    }

    /** 只取 LOCATION，且必须是指向私网 http 的描述文件地址——公网/异常回包一律丢弃 */
    static List<String> locationsOf(List<String> responses) {
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (String raw : responses) {
            String location = ssdpLocation(raw);
            if (location == null) continue;
            String trimmed = location.trim();
            // 只收私网 http：SSDP 应答是任何同网段设备都能发的，公网地址或非 http 一律丢弃
            if (!trimmed.isEmpty() && isPrivateHttp(trimmed)) out.add(trimmed);
        }
        return new ArrayList<>(out);
    }

    /**
     * SSDP 回包是 HTTP 头形态（不是 XML），所以按行取第一个 {@code LOCATION:} 头。
     * 用标签匹配器读它是不行的：真设备的回包里根本没有尖括号。
     */
    static String ssdpLocation(String response) {
        if (response == null) return null;
        String[] lines = response.split("\\r?\\n");
        for (String line : lines) {
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            if (!"location".equalsIgnoreCase(line.substring(0, colon).trim())) continue;
            String value = line.substring(colon + 1).trim();
            if (!value.isEmpty()) return value;
        }
        return null;
    }

    private List<String> searchRenderers(int timeoutMs, boolean multicastReady) throws Exception {
        List<String> responses = new ArrayList<>();
        byte[] payload = msearchPacket(RENDERER_TARGET, Math.max(1, timeoutMs / 1000))
                .getBytes(StandardCharsets.US_ASCII);
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setSoTimeout(Math.max(300, timeoutMs / 3));
            InetAddress group = InetAddress.getByName(MULTICAST);
            for (int round = 0; round < 2 && discovering; round++) {
                socket.send(new DatagramPacket(payload, payload.length, group, SSDP_PORT));
                long deadline = System.currentTimeMillis() + Math.max(300, timeoutMs / 2);
                byte[] buffer = new byte[4096];
                while (discovering && System.currentTimeMillis() < deadline) {
                    DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                    try {
                        socket.receive(packet);
                        responses.add(new String(packet.getData(), 0, packet.getLength(), StandardCharsets.ISO_8859_1));
                    } catch (java.net.SocketTimeoutException ignored) {
                        // 一轮没等到包属正常：继续下一轮，或按时收工
                    }
                }
            }
        } catch (Exception e) {
            if (!multicastReady) Log.w(TAG, "multicast unavailable, discovery relies on broadcast replies");
            throw e;
        }
        return locationsOf(responses);
    }

    /* ---------- device description ---------- */

    static final class Device {
        final String udn;
        final String name;
        final String controlUrl;
        final String rcControlUrl;
        final String location;

        Device(String udn, String name, String controlUrl, String rcControlUrl, String location) {
            this.udn = udn;
            this.name = name;
            this.controlUrl = controlUrl;
            this.rcControlUrl = rcControlUrl;
            this.location = location;
        }

        JSObject toJson() {
            JSObject o = new JSObject();
            o.put("udn", text(udn, ""));
            o.put("name", text(name, "未命名设备"));
            o.put("controlUrl", text(controlUrl, ""));
            o.put("rcControlUrl", text(rcControlUrl, ""));
            o.put("hostLabel", hostLabelOf(controlUrl));
            return o;
        }
    }

    /**
     * 设备描述文件是机器生成的浅层 XML，这里用文本扫描而不是 DOM：
     * 一是不占内存（描述文件可达上百 KB），二是同一套扫描逻辑能在 JVM 单测里跑真样本。
     * 取第一次出现的值即可——根设备排在文档最前。
     */
    static Device parseDescription(String xml, String location) {
        if (xml == null || !xml.contains("MediaRenderer")) return null;
        String base = baseOf(location);
        String av = null;
        String rc = null;
        Matcher services = Pattern.compile("<service[\\s\\S]*?</service>").matcher(xml);
        while (services.find()) {
            String block = services.group();
            String type = Soap.first(block, "serviceType");
            String control = Soap.first(block, "controlURL");
            if (control == null || type == null) continue;
            String resolved = resolve(base, control.trim());
            if (av == null && type.contains("AVTransport")) av = resolved;
            if (rc == null && type.contains("RenderingControl")) rc = resolved;
        }
        return new Device(Soap.first(xml, "UDN"), Soap.first(xml, "friendlyName"), av, rc, location);
    }

    private Device fetchDevice(String location) {
        try {
            if (!isPrivateHttp(location)) return null;
            String xml = readText(new URL(location));
            if (xml == null) return null;
            Device device = parseDescription(xml, location);
            return device == null ? null : new Device(device.udn, device.name,
                    absoluteOrNull(device.controlUrl, location), device.rcControlUrl, location);
        } catch (Exception e) {
            Log.w(TAG, "description failed: " + e.getClass().getSimpleName());
            return null;
        }
    }

    /* ---------- SOAP ---------- */

    static boolean isAllowedAction(String action) {
        return "SetAVTransportURI".equals(action) || "Play".equals(action) || "Pause".equals(action)
                || "Stop".equals(action) || "Seek".equals(action);
    }

    static String bodyFor(String action, String uri, String metadata, String unit, String target) {
        if ("SetAVTransportURI".equals(action)) {
            return "<InstanceID>0</InstanceID><CurrentURI>" + xmlEscape(text(uri, ""))
                    + "</CurrentURI><CurrentURIMetaData>" + xmlEscape(text(metadata, ""))
                    + "</CurrentURIMetaData>";
        }
        if ("Play".equals(action)) return "<InstanceID>0</InstanceID><Speed>1</Speed>";
        if ("Pause".equals(action)) return "<InstanceID>0</InstanceID>";
        if ("Stop".equals(action)) return "<InstanceID>0</InstanceID>";
        if ("Seek".equals(action)) {
            return "<InstanceID>0</InstanceID><Unit>" + xmlEscape(text(unit, "REL_TIME"))
                    + "</Unit><Target>" + xmlEscape(text(target, "00:00:00")) + "</Target>";
        }
        return "";
    }

    /** 投屏元数据：只放标题与时长，任何情况下都不放地址 */
    static String buildMetadata(String title, double durationSec) {
        String safeTitle = xmlEscape(onlyPrintable(text(title, "")));
        return "<DIDL-Lite xmlns:dc=\"http://purl.org/dc/elements/1.1/\""
                + " xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\""
                + " xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\">"
                + "<item id=\"0\" parentID=\"-1\" restricted=\"1\">"
                + "<dc:title>" + safeTitle + "</dc:title>"
                + "<upnp:class>object.item.videoItem</upnp:class>"
                + "<res protocolInfo=\"http-get:*:video/*:*\" duration=\"" + secondsToClock(durationSec) + "\">x</res>"
                + "</item></DIDL-Lite>";
    }

    static String soapRequest(String service, String action, String inner) {
        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
                + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\""
                + " s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body>"
                + "<u:" + action + " xmlns:u=\"" + service + "\">" + inner + "</u:" + action + ">"
                + "</s:Body></s:Envelope>";
    }

    /** 控制地址是设备自己声明的，发出去之前必须过一遍私网校验（别让自己的 SOAP 打到公网） */
    static boolean isPrivateHttp(String value) {
        if (value == null) return false;
        try {
            URL url = new URL(value.trim());
            String scheme = url.getProtocol();
            if (!"http".equals(scheme) && !"https".equals(scheme)) return false;
            String host = url.getHost();
            if (host == null || host.isEmpty()) return false;
            String lower = host.toLowerCase();
            if (lower.endsWith(".local") || lower.equals("localhost")) return true;
            if (!lower.matches("^[0-9.]+$")) return false;
            return isPrivateIpv4(lower);
        } catch (Exception e) {
            return false;
        }
    }

    static boolean isPrivateIpv4(String host) {
        String[] parts = host.split("\\.");
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            try {
                octets[i] = Integer.parseInt(parts[i]);
            } catch (NumberFormatException e) {
                return false;
            }
            if (octets[i] < 0 || octets[i] > 255) return false;
        }
        return octets[0] == 10
                || (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31)
                || (octets[0] == 192 && octets[1] == 168)
                || (octets[0] == 169 && octets[1] == 254)
                || octets[0] == 127;
    }

    /** 状态 + 正文一起回：断连之后连接对象已经不可读，靠字段传状态只会拿到 0 */
    static final class SoapResult {
        final int status;
        final String body;

        SoapResult(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private SoapResult postSoapBody(String controlUrl, String service, String action, String inner) throws Exception {
        if (!isPrivateHttp(controlUrl)) throw new IllegalArgumentException("control url rejected");
        String payload = soapRequest(service, action, inner);
        HttpURLConnection conn = (HttpURLConnection) new URL(controlUrl).openConnection();
        try {
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(6000);
            conn.setDoOutput(true);
            conn.setRequestProperty("SOAPAction", "\"" + service + "#" + action + "\"");
            conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
            byte[] bytes = payload.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(bytes);
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = stream == null ? "" : readAll(stream);
            if (status >= 400) {
                throw new IllegalStateException("soap_" + status + ":" + text(Soap.first(body, "faultString"), "设备拒绝"));
            }
            return new SoapResult(status, body);
        } finally {
            conn.disconnect();
        }
    }

    private String readText(URL url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        try {
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept-Encoding", "gzip");
            if (conn.getResponseCode() >= 400) return null;
            InputStream in = conn.getInputStream();
            String encoding = conn.getContentEncoding();
            if ("gzip".equalsIgnoreCase(encoding)) in = new GZIPInputStream(in);
            else if ("deflate".equalsIgnoreCase(encoding)) in = new InflaterInputStream(in);
            return readAll(in);
        } finally {
            conn.disconnect();
        }
    }

    private static String readAll(InputStream in) throws java.io.IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int total = 0;
        int read;
        while (total < DESCRIPTION_LIMIT && (read = in.read(buffer)) > 0) {
            out.write(buffer, 0, read);
            total += read;
        }
        in.close();
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    /* ---------- 地址与杂项 ---------- */

    /** 电视要能连上，所以必须是站点本地地址；顺序上优先 WiFi 常见的 192.168 / 10 段 */
    static String pickLanAddress(List<String> candidates) {
        String best = null;
        int bestRank = Integer.MAX_VALUE;
        for (String host : candidates) {
            int rank = rankOfLan(host);
            if (rank >= 99) continue;
            if (rank < bestRank) {
                bestRank = rank;
                best = host;
            }
        }
        return best;
    }

    static int rankOfLan(String host) {
        if (host == null || !isPrivateIpv4(host)) return 99;
        if (host.startsWith("192.168.")) return 0;
        if (host.startsWith("10.")) return 1;
        if (host.startsWith("172.")) return 2;
        return 3;
    }

    private List<String> collectCandidateAddresses() {
        List<String> out = new ArrayList<>();
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback() || nif.isVirtual()) continue;
                for (InterfaceAddress addr : nif.getInterfaceAddresses()) {
                    InetAddress inet = addr.getAddress();
                    if (inet == null || inet.getAddress().length != 4) continue;
                    String host = inet.getHostAddress();
                    if (isPrivateIpv4(host)) out.add(host);
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "interface scan failed: " + e.getClass().getSimpleName());
        }
        return out;
    }

    private String lanHost() {
        String picked = pickLanAddress(collectCandidateAddresses());
        return picked == null ? "127.0.0.1" : picked;
    }

    private WifiManager.MulticastLock multicastLock;

    private boolean acquireMulticastLock() {
        try {
            WifiManager wifi = (WifiManager) getContext().getApplicationContext()
                    .getSystemService(Context.WIFI_SERVICE);
            if (wifi == null) return false;
            if (multicastLock == null) {
                multicastLock = wifi.createMulticastLock("peanutmov-dlna");
                multicastLock.setReferenceCounted(false);
            }
            // 这版 SDK 只留了无参 acquire()：锁的释放靠发现流程的 finally，最长就是一轮发现的时长
            if (!multicastLock.isHeld()) multicastLock.acquire();
            return multicastLock.isHeld();
        } catch (Exception e) {
            Log.w(TAG, "multicast lock failed: " + e.getClass().getSimpleName());
            return false;
        }
    }

    private void releaseMulticastLock() {
        try {
            if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
        } catch (Exception e) {
            // 释放失败无意义，锁本身有超时
        }
    }

    private File resolveInData(String path) {
        if (path == null || path.trim().isEmpty()) return null;
        File direct = new File(path.trim());
        if (direct.isAbsolute()) {
            // 只允许 App 自己的数据目录，别把绝对路径变成任意文件读取
            File root = getContext().getFilesDir().getAbsoluteFile();
            return direct.getAbsoluteFile().toPath().startsWith(root.toPath()) ? direct : null;
        }
        File root = getContext().getFilesDir();
        File candidate = new File(root, path.trim());
        if (!candidate.getAbsoluteFile().toPath().startsWith(root.getAbsoluteFile().toPath())) return null;
        return candidate;
    }

    private static Map<String, String> toStringMap(JSObject obj, String... ignore) {
        Map<String, String> out = new HashMap<>();
        if (obj == null) return out;
        List<String> skip = java.util.Arrays.asList(ignore);
        Iterator<String> keys = obj.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            if (skip.contains(key.toLowerCase())) continue;
            String value = obj.optString(key, null);
            if (value != null) out.put(key, value);
        }
        return out;
    }

    static String resolve(String base, String ref) {
        try {
            return new URL(new URL(base), ref).toString();
        } catch (Exception e) {
            return ref;
        }
    }

    static String baseOf(String location) {
        try {
            URL url = new URL(location);
            String path = url.getPath();
            int slash = path.lastIndexOf('/');
            return url.getProtocol() + "://" + url.getHost()
                    + (url.getPort() > 0 ? ":" + url.getPort() : "")
                    + (slash > 0 ? path.substring(0, slash + 1) : "/");
        } catch (Exception e) {
            return location;
        }
    }

    private static String absoluteOrNull(String value, String location) {
        if (value == null || value.isEmpty()) return null;
        if (value.regionMatches(true, 0, "http", 0, 4)) return value;
        return resolve(baseOf(location), value);
    }

    static String hostLabelOf(String url) {
        try {
            return new URL(url).getHost();
        } catch (Exception e) {
            return "";
        }
    }

    /** {@code 00:12:34} / {@code 1:02:03.5} / {@code 12:34} → 秒；拿不到就返回 0，不猜 */
    static double clockToSeconds(String clock) {
        if (clock == null) return 0;
        String[] parts = clock.trim().split(":");
        if (parts.length == 0 || parts.length > 3) return 0;
        double total = 0;
        for (String part : parts) {
            try {
                double value = Double.parseDouble(part.trim());
                if (!Double.isFinite(value) || value < 0) return 0;
                total = total * 60 + value;
            } catch (NumberFormatException e) {
                return 0;
            }
        }
        return total;
    }

    static String secondsToClock(double seconds) {
        long whole = Math.max(0, (long) Math.floor(seconds));
        return String.format("%02d:%02d:%02d", whole / 3600, (whole % 3600) / 60, whole % 60);
    }

    static String xmlEscape(String value) {
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '<': out.append("&lt;"); break;
                case '>': out.append("&gt;"); break;
                case '&': out.append("&amp;"); break;
                case '"': out.append("&quot;"); break;
                case '\'': out.append("&apos;"); break;
                default: out.append(c);
            }
        }
        return out.toString();
    }

    static String onlyPrintable(String value) {
        StringBuilder out = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c >= 0x20 && c != 0x7f) out.append(c);
        }
        return out.length() > 120 ? out.substring(0, 120) : out.toString();
    }

    static String text(String value, String fallback) {
        return value == null || value.trim().isEmpty() ? fallback : value.trim();
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    /** 包级可见：错误文案的脱敏口径要在 JVM 单测里钉住（地址不能进日志与界面） */
    static String reasonOf(Exception e) {
        String message = e.getMessage();
        if (message == null || message.trim().isEmpty()) return e.getClass().getSimpleName();
        // 上游错误文案可能夹带地址，截断前先抹掉 URL 形态的片段
        return message.replaceAll("\\b(?:https?|ftp)://\\S+", "（地址已隐去）");
    }

    /** 描述文件里的枚举值可能带命名空间前缀，这里只按本地名取第一个非空值 */
    static final class Soap {
        static String first(String xml, String name) {
            if (xml == null) return null;
            Matcher open = Pattern.compile("<(?:[A-Za-z0-9_.-]+:)?" + Pattern.quote(name)
                    + "(?:\\s[^>]*)?/?>").matcher(xml);
            if (!open.find()) return null;
            int start = open.end();
            if (xml.charAt(start - 1) == '/') return "";
            int end = xml.indexOf('<', start);
            if (end < 0) return null;
            String value = xml.substring(start, end);
            return unescape(value.trim());
        }

        static String unescape(String value) {
            return value.replace("&lt;", "<").replace("&gt;", ">")
                    .replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&");
        }
    }
}
