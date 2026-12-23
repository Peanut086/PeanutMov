package com.qoder.cinema;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.Arrays;
import java.util.List;

/**
 * F08 DLNA 的 JVM 单测：只测纯函数（报文、解析、脱敏、边界），不碰真 socket 与 Context。
 * 三条安全口径各有一组用例钉住：不给公网发 SOAP、不把地址写进给用户看的文案、标题不能伪造 XML。
 */
public class DlnaPluginTest {

    private static final String RENDERER_XML = "<?xml version=\"1.0\"?>\n"
            + "<root xmlns=\"urn:schemas-upnp-org:device-1-0\">\n"
            + "  <device>\n"
            + "    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>\n"
            + "    <friendlyName>客厅电视</friendlyName>\n"
            + "    <UDN>uuid:0f1e2d3c-4b5a-6789-abcd-ef0112233445</UDN>\n"
            + "    <serviceList>\n"
            + "      <service>\n"
            + "        <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>\n"
            + "        <controlURL>/upnp/control/cm</controlURL>\n"
            + "      </service>\n"
            + "      <service>\n"
            + "        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>\n"
            + "        <controlURL>upnp/control/rc</controlURL>\n"
            + "      </service>\n"
            + "      <service>\n"
            + "        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>\n"
            + "        <controlURL>/upnp/control/av</controlURL>\n"
            + "      </service>\n"
            + "    </serviceList>\n"
            + "  </device>\n"
            + "</root>";

    @Test
    public void discoveryPacketCarriesTheMandatorySsdpHeaders() {
        String packet = DlnaPlugin.msearchPacket(DlnaPlugin.RENDERER_TARGET, 3);

        assertTrue(packet.startsWith("M-SEARCH * HTTP/1.1\r\n"));
        assertTrue(packet.contains("HOST: 239.255.255.250:1900\r\n"));
        assertTrue(packet.contains("MAN: \"ssdp:discover\"\r\n"));
        assertTrue(packet.contains("MX: 3\r\n"));
        assertTrue(packet.contains("ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n"));
        assertTrue(packet.endsWith("\r\n\r\n"));
    }

    @Test
    public void locationsComeFromHeaderLinesNotXmlTags() {
        // SSDP 回包是 HTTP 头形态，按 XML 标签取 LOCATION 会一条都收不到
        assertEquals("http://192.168.77.31:49152/desc.xml",
                DlnaPlugin.ssdpLocation("HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\n"
                        + "LOCATION: http://192.168.77.31:49152/desc.xml\r\nST: uuid:abc::1\r\n\r\n"));
        assertEquals("http://192.168.1.9:49152/d.xml",
                DlnaPlugin.ssdpLocation("HTTP/1.1 200 OK\r\nlocation:\thttp://192.168.1.9:49152/d.xml\r\n\r\n"));
        assertEquals("http://192.168.1.9/d.xml",
                DlnaPlugin.ssdpLocation("NOTIFY * HTTP/1.1\r\nLOCATION: http://192.168.1.9/d.xml\r\n\r\n"));
        assertNull(DlnaPlugin.ssdpLocation("HTTP/1.1 200 OK\r\nSERVER: Linux UPnP/1.0\r\n\r\n"));
        assertNull(DlnaPlugin.ssdpLocation("HTTP/1.1 200 OK\r\nLOCATION:\r\n\r\n"));
        assertNull(DlnaPlugin.ssdpLocation(null));
    }

    @Test
    public void onlyPrivateHttpLocationsSurviveDiscovery() {
        List<String> raw = Arrays.asList(
                "HTTP/1.1 200 OK\r\nLOCATION: http://192.168.77.1:1900/desc.xml\r\n\r\n",
                "HTTP/1.1 200 OK\r\nLOCATION: http://192.168.77.1:1900/desc.xml\r\n\r\n",
                "HTTP/1.1 200 OK\r\nLOCATION: http://8.8.8.8/desc.xml\r\n\r\n",
                "HTTP/1.1 200 OK\r\nLOCATION: ftp://192.168.1.9/desc.xml\r\n\r\n",
                "HTTP/1.1 200 OK\r\nSERVER: no-location-here\r\n\r\n");

        List<String> locations = DlnaPlugin.locationsOf(raw);

        assertEquals(1, locations.size());
        assertEquals("http://192.168.77.1:1900/desc.xml", locations.get(0));
    }

    @Test
    public void descriptionYieldsAbsoluteControlUrlsResolvedAgainstTheLocation() {
        DlnaPlugin.Device device =
                DlnaPlugin.parseDescription(RENDERER_XML, "http://192.168.77.31:49152/desc.xml");

        assertEquals("客厅电视", device.name);
        assertEquals("uuid:0f1e2d3c-4b5a-6789-abcd-ef0112233445", device.udn);
        assertEquals("http://192.168.77.31:49152/upnp/control/av", device.controlUrl);
        assertEquals("http://192.168.77.31:49152/upnp/control/rc", device.rcControlUrl);
    }

    @Test
    public void aRendererWithoutAvTransportParsesButHasNoControlUrl() {
        String noAv = "<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>"
                + "<friendlyName>音箱</friendlyName></device></root>";

        DlnaPlugin.Device device = DlnaPlugin.parseDescription(noAv, "http://192.168.77.40:8080/desc.xml");

        assertEquals("音箱", device.name);
        assertNull(device.controlUrl);
    }

    @Test
    public void aDeviceThatIsNotAMediaRendererIsIgnored() {
        String router = "<root><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1"
                + "</deviceType><friendlyName>路由器</friendlyName></device></root>";

        assertNull(DlnaPlugin.parseDescription(router, "http://192.168.77.1/upnpdev.xml"));
        assertNull(DlnaPlugin.parseDescription(null, "http://192.168.77.1/upnpdev.xml"));
    }

    @Test
    public void controlTargetsMustBePrivateHttpSoWeNeverPostSoapToTheInternet() {
        assertTrue(DlnaPlugin.isPrivateHttp("http://10.1.2.3:49152/upnp/control/av"));
        assertTrue(DlnaPlugin.isPrivateHttp("http://172.20.1.5/control"));
        assertTrue(DlnaPlugin.isPrivateHttp("http://televisions.local:8080/control"));
        assertFalse(DlnaPlugin.isPrivateHttp("http://172.32.1.5/control"));
        assertFalse(DlnaPlugin.isPrivateHttp("http://8.8.8.8/control"));
        assertFalse(DlnaPlugin.isPrivateHttp("file:///system/etc/hosts"));
        assertFalse(DlnaPlugin.isPrivateHttp(""));
        assertFalse(DlnaPlugin.isPrivateHttp(null));
    }

    @Test
    public void privateIpv4CoversTheDocumentedRangesAndRejectsLookalikes() {
        assertTrue(DlnaPlugin.isPrivateIpv4("192.168.100.2"));
        assertTrue(DlnaPlugin.isPrivateIpv4("172.16.0.1"));
        assertTrue(DlnaPlugin.isPrivateIpv4("172.31.255.255"));
        assertTrue(DlnaPlugin.isPrivateIpv4("127.0.0.1"));
        assertFalse(DlnaPlugin.isPrivateIpv4("172.32.0.1"));
        assertFalse(DlnaPlugin.isPrivateIpv4("192.169.1.1"));
        assertFalse(DlnaPlugin.isPrivateIpv4("8.8.8.8"));
        assertFalse(DlnaPlugin.isPrivateIpv4("10.0.0"));
        assertFalse(DlnaPlugin.isPrivateIpv4("10.0.0.256"));
        assertFalse(DlnaPlugin.isPrivateIpv4("tv.example"));
    }

    @Test
    public void onlyTheFiveDocumentedTransportActionsAreAccepted() {
        assertTrue(DlnaPlugin.isAllowedAction("SetAVTransportURI"));
        assertTrue(DlnaPlugin.isAllowedAction("Play"));
        assertTrue(DlnaPlugin.isAllowedAction("Pause"));
        assertTrue(DlnaPlugin.isAllowedAction("Seek"));
        assertTrue(DlnaPlugin.isAllowedAction("Stop"));
        assertFalse(DlnaPlugin.isAllowedAction("GetContentIndependentProperties"));
        assertFalse(DlnaPlugin.isAllowedAction("Browse"));
        assertFalse(DlnaPlugin.isAllowedAction(null));
    }

    @Test
    public void uriAndMetadataAreEscapedSoATitleCannotForgeSoapElements() {
        String body = DlnaPlugin.bodyFor("SetAVTransportURI",
                "http://192.168.1.5:9/m/abc</CurrentURI><Evil>x",
                "<d></d>", null, null);

        assertFalse(body.contains("</CurrentURI><Evil>"));
        assertTrue(body.contains("&lt;/CurrentURI&gt;&lt;Evil&gt;"));
        assertTrue(body.startsWith("<InstanceID>0</InstanceID><CurrentURI>"));
    }

    @Test
    public void seekTargetIsEscapedAndDefaultsToTheZeroClock() {
        String seek = DlnaPlugin.bodyFor("Seek", null, null, "REL_TIME", "00:12:34\"><x/>");

        assertTrue(seek.contains("<Unit>REL_TIME</Unit>"));
        assertFalse(seek.contains("\"><x/>"));
        assertEquals("<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>00:00:00</Target>",
                DlnaPlugin.bodyFor("Seek", null, null, null, null));
        assertEquals("<InstanceID>0</InstanceID><Speed>1</Speed>",
                DlnaPlugin.bodyFor("Play", null, null, null, null));
        assertEquals("", DlnaPlugin.bodyFor("GetTransportInfo", "x", "y", "z", "w"));
    }

    @Test
    public void didlMetadataKeepsTitleAndDurationButNeverAnAddress() {
        String meta = DlnaPlugin.buildMetadata("沙丘 <2021> \"导演剪辑\"", 154.0);

        assertTrue(meta.contains("沙丘 &lt;2021&gt; &quot;导演剪辑&quot;"));
        assertTrue(meta.contains("duration=\"00:02:34\""));
        assertTrue(meta.contains("object.item.videoItem"));
        assertFalse(meta.contains("http://192.168"));
    }

    @Test
    public void soapEnvelopeNamespacesTheActionAndKeepsTheBodyVerbatim() {
        String envelope = DlnaPlugin.soapRequest(DlnaPlugin.AV_SERVICE, "Play", "<InstanceID>0</InstanceID>");

        assertTrue(envelope.startsWith("<?xml version=\"1.0\" encoding=\"utf-8\"?>"));
        assertTrue(envelope.contains("<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"));
        assertTrue(envelope.contains("<InstanceID>0</InstanceID>"));
        assertTrue(envelope.contains("</s:Envelope>"));
    }

    @Test
    public void controlTitlesDropInvisibleCharactersAndAreCapped() {
        StringBuilder noisy = new StringBuilder();
        for (int i = 0; i < 300; i++) noisy.append((char) (33 + (i % 90)));
        noisy.insert(0, "集" + (char) 0 + "数\t2\n");

        String cleaned = DlnaPlugin.onlyPrintable(noisy.toString());

        assertEquals(120, cleaned.length());
        assertTrue(cleaned.indexOf(0) < 0);
        assertTrue(cleaned.indexOf('\n') < 0);
        assertTrue(cleaned.indexOf('\t') < 0);
        assertTrue(cleaned.startsWith("集"));
        assertEquals("", DlnaPlugin.onlyPrintable("" + (char) 7 + (char) 27));
    }

    @Test
    public void clockStringsBecomeSecondsAndUnparseableOnesBecomeZero() {
        assertEquals(754.0, DlnaPlugin.clockToSeconds("00:12:34"), 0.001);
        assertEquals(3723.5, DlnaPlugin.clockToSeconds("1:02:03.5"), 0.001);
        assertEquals(754.0, DlnaPlugin.clockToSeconds("12:34"), 0.001);
        assertEquals(0.0, DlnaPlugin.clockToSeconds("not-a-time"), 0.001);
        assertEquals(0.0, DlnaPlugin.clockToSeconds(null), 0.001);
        assertEquals(0.0, DlnaPlugin.clockToSeconds("1:2:3:4"), 0.001);
        assertEquals(0.0, DlnaPlugin.clockToSeconds("-1:02"), 0.001);
        assertEquals(0.0, DlnaPlugin.clockToSeconds("NaN:00"), 0.001);
        assertEquals("00:02:34", DlnaPlugin.secondsToClock(154));
        assertEquals("01:00:00", DlnaPlugin.secondsToClock(3600.9));
        assertEquals("00:00:00", DlnaPlugin.secondsToClock(-3));
    }

    @Test
    public void soapReaderHandlesNamespacesSelfClosingTagsAndAbsences() {
        String envelope = "<s:Envelope><s:Body><u:GetPositionInfoResponse>"
                + "<RelTime>00:01:02</RelTime><AbsTime/><TrackDuration>01:00:00</TrackDuration>"
                + "</u:GetPositionInfoResponse></s:Body></s:Envelope>";

        assertEquals("00:01:02", DlnaPlugin.Soap.first(envelope, "RelTime"));
        assertEquals("01:00:00", DlnaPlugin.Soap.first(envelope, "TrackDuration"));
        assertEquals("", DlnaPlugin.Soap.first(envelope, "AbsTime"));
        assertNull(DlnaPlugin.Soap.first(envelope, "Nope"));
        assertNull(DlnaPlugin.Soap.first(null, "RelTime"));
    }

    @Test
    public void specShapedPositionInfoOmitsTransportStateThatOnlyGetTransportInfoCarries() {
        // 真机实测的前提：合规渲染器在 GetPositionInfo 里不回 CurrentTransportState，
        // 传输态只在 GetTransportInfo 的应答里。position() 因此在前者读不到时补一跳，
        // 这条断言钉住补跳的依据，免得日后又当成一次调用就够。
        String positionInfo = "<s:Envelope><s:Body><u:GetPositionInfoResponse>"
                + "<Track>1</Track><RelTime>00:01:10</RelTime><AbsTime>00:01:10</AbsTime>"
                + "<Duration>01:00:00</Duration><TimeRange>00:00:00</TimeRange>"
                + "<TrackDuration>01:00:00</TrackDuration><TrackMetadata/><TrackURI>http://h/y.mp4</TrackURI>"
                + "</u:GetPositionInfoResponse></s:Body></s:Envelope>";
        String transportInfo = "<s:Envelope><s:Body><u:GetTransportInfoResponse>"
                + "<CurrentTransportState>PLAYING</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus>"
                + "<CurrentSpeed>1</CurrentSpeed></u:GetTransportInfoResponse></s:Body></s:Envelope>";

        assertNull(DlnaPlugin.Soap.first(positionInfo, "CurrentTransportState"));
        assertEquals("PLAYING", DlnaPlugin.Soap.first(transportInfo, "CurrentTransportState"));
    }

    @Test
    public void soapReaderDoesNotMatchATagThatMerelyEndsWithTheName() {
        String xml = "<TrackDuration>01:00:00</TrackDuration>";

        assertNull(DlnaPlugin.Soap.first(xml, "Duration"));
        assertEquals("01:00:00", DlnaPlugin.Soap.first(xml, "TrackDuration"));
    }

    @Test
    public void soapReaderUnescapesEntityRefsFoundInFaultStrings() {
        assertEquals("bad <arg> & more",
                DlnaPlugin.Soap.first("<faultstring>bad &lt;arg&gt; &amp; more</faultstring>", "faultstring"));
    }

    @Test
    public void upstreamErrorTextNeverCarriesAUrlIntoLogsOrUi() {
        String reason = DlnaPlugin.reasonOf(
                new IllegalStateException("连接失败 https://cdn.example.com/sign=abc 以及 http://1.2.3.4/x"));

        assertFalse(reason.contains("https://"));
        assertFalse(reason.contains("http://"));
        assertTrue(reason.contains("（地址已隐去）"));
        assertTrue(reason.startsWith("连接失败 "));
        assertEquals("NullPointerException", DlnaPlugin.reasonOf(new NullPointerException()));
    }

    @Test
    public void lanAddressPrefersTheCommonWifiRanges() {
        assertEquals("192.168.77.74",
                DlnaPlugin.pickLanAddress(Arrays.asList("169.254.1.1", "10.0.2.15", "192.168.77.74")));
        assertEquals("10.0.2.15", DlnaPlugin.pickLanAddress(Arrays.asList("10.0.2.15", "172.16.0.9")));
        assertNull(DlnaPlugin.pickLanAddress(Arrays.asList("8.8.8.8")));
        assertNull(DlnaPlugin.pickLanAddress(Arrays.<String>asList()));
        assertEquals("172.20.0.4", DlnaPlugin.hostLabelOf("http://172.20.0.4:8/desc.xml"));
        assertEquals("", DlnaPlugin.hostLabelOf("not a url"));
    }

    @Test
    public void relativeControlUrlsResolveAgainstTheDescriptionDirectory() {
        assertEquals("http://192.168.1.20:5000/upnp/control/av",
                DlnaPlugin.resolve("http://192.168.1.20:5000/desc/dir/dev.xml", "/upnp/control/av"));
        assertEquals("http://192.168.1.20:5000/desc/dir/av",
                DlnaPlugin.resolve("http://192.168.1.20:5000/desc/dir/dev.xml", "av"));
        assertEquals("http://192.168.1.20:5000/desc/dir/",
                DlnaPlugin.baseOf("http://192.168.1.20:5000/desc/dir/dev.xml"));
        assertEquals("http://192.168.1.20:5000/", DlnaPlugin.baseOf("http://192.168.1.20:5000/dev.xml"));
        assertEquals("http://192.168.1.20:5000/", DlnaPlugin.baseOf("http://192.168.1.20:5000"));
    }

    @Test
    public void textFallsBackWhenTheValueIsBlankOrNull() {
        assertEquals("未知", DlnaPlugin.text(null, "未知"));
        assertEquals("未知", DlnaPlugin.text("   ", "未知"));
        assertEquals("电视", DlnaPlugin.text("  电视 ", "未知"));
    }
}
